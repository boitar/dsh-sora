/**
 * Symlink-safe, content-addressed, reference-counted persistence store for
 * `@dsh-sora/dsh-prompt-stash`.
 *
 * Layout under `$DSH_HOME/prompt-stash/`:
 * - `index.json` (`0o600`, atomic `O_CREAT|O_EXCL|O_NOFOLLOW` + `fsync` + `rename`)
 * - `blobs/<sha2>/<sha256>` (deduplicated binary blobs with ref-counted GC)
 *
 * Security invariants:
 * - Full-chain `lstat` symlink rejection across `dshHome`, `prompt-stash`, `blobs`, `<sha2>`, and target files
 * - `O_NOFOLLOW` + `bigint (dev, ino)` TOCTOU verification on reads and writes
 * - Strict size/count caps (200 items, 256 KiB text, 12 attachments, 16 MiB/blob, 32 MiB/item)
 * - Safe inline image MIME allowlist (SVG & arbitrary types forced to `application/octet-stream` attachment)
 *
 * @module @dsh-sora/dsh-prompt-stash/store
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const PROMPT_STASH_DIRNAME = 'prompt-stash'
export const PROMPT_STASH_INDEX_FILENAME = 'index.json'
export const PROMPT_STASH_BLOBS_DIRNAME = 'blobs'
export const PROMPT_STASH_SCHEMA_VERSION = 1

export const MAX_STASH_ITEMS = 200
export const MAX_STASH_TEXT_BYTES = 256 * 1024 // 256 KiB
export const MAX_STASH_TITLE_CHARS = 160
export const MAX_STASH_SNAPSHOT_BYTES = 512 * 1024 // 512 KiB
export const MAX_ATTACHMENTS_PER_ITEM = 12
export const MAX_BLOB_BYTES = 16 * 1024 * 1024 // 16 MiB
export const MAX_TOTAL_ATTACHMENTS_BYTES = 32 * 1024 * 1024 // 32 MiB
export const MAX_INDEX_FILE_BYTES = 16 * 1024 * 1024 // 16 MiB

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export const SAFE_INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
])

export interface PromptStashDraftReference {
  readonly source: string
  readonly ref: string
  readonly offset: number
  readonly length: number
  readonly label: string
  readonly clipboardText: string
  readonly appearance?: string
  readonly invalid?: boolean
}

export interface PromptStashDraftSnapshot {
  readonly text: string
  readonly references: readonly PromptStashDraftReference[]
  readonly command?: { readonly token: string }
  readonly quotes?: readonly Readonly<Record<string, unknown>>[]
}

export interface PromptStashAttachment {
  readonly id: string
  readonly sha256: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly size: number
}

export interface PromptStashItem {
  readonly id: string
  readonly title: string
  readonly text: string
  readonly draftSnapshot?: PromptStashDraftSnapshot
  readonly attachments: readonly PromptStashAttachment[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PromptStashIndexFile {
  readonly version: 1
  readonly items: readonly PromptStashItem[]
}

export interface CreatePromptStashInput {
  readonly title?: string
  readonly text?: string
  readonly draftSnapshot?: unknown
  readonly attachments?: unknown
}

export interface UpdatePromptStashInput {
  readonly title?: string
  readonly text?: string
  readonly draftSnapshot?: unknown
  readonly attachments?: unknown
}

export class PromptStashError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PromptStashError'
    this.status = status
    this.code = code
  }
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value)
}

export function normalizeMimeType(raw: unknown): string {
  if (typeof raw !== 'string') return 'application/octet-stream'
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base) || base.length > 128) {
    return 'application/octet-stream'
  }
  return base
}

/**
 * Determine safe HTTP delivery headers for a stored blob:
 * Only explicit non-SVG raster image types may be served inline; everything
 * else (including SVG, HTML, JS, PDF, or unknown types) is forced to
 * `application/octet-stream` with `Content-Disposition: attachment` to prevent XSS.
 */
export function resolveBlobResponsePolicy(mimeType?: string): {
  readonly contentType: string
  readonly attachment: boolean
} {
  const normalized = normalizeMimeType(mimeType)
  if (SAFE_INLINE_IMAGE_MIMES.has(normalized)) {
    return { contentType: normalized, attachment: false }
  }
  return { contentType: 'application/octet-stream', attachment: true }
}

function sanitizeControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      out += input[i]
    }
  }
  return out
}

function sanitizeSingleLine(input: string, maxChars: number): string {
  const cleaned = sanitizeControlChars(input).replace(/[\r\n\t]+/g, ' ').trim()
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trim() : cleaned
}

function deriveTitle(
  explicitTitle: unknown,
  text: string,
  attachments: readonly PromptStashAttachment[],
): string {
  if (typeof explicitTitle === 'string') {
    const clean = sanitizeSingleLine(explicitTitle, MAX_STASH_TITLE_CHARS)
    if (clean.length > 0) return clean
  }
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (firstLine) {
    return sanitizeSingleLine(firstLine, 64)
  }
  if (attachments.length > 0) {
    return sanitizeSingleLine(attachments[0]!.name || 'Attachment', 64) || 'Attachment'
  }
  return 'Untitled'
}

function sanitizeDraftSnapshot(raw: unknown): PromptStashDraftSnapshot | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PromptStashError(400, 'INVALID_SNAPSHOT', 'draftSnapshot must be an object')
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  if (serializedBytes > MAX_STASH_SNAPSHOT_BYTES) {
    throw new PromptStashError(413, 'SNAPSHOT_TOO_LARGE', 'draftSnapshot exceeds maximum allowed size')
  }
  const obj = raw as Record<string, unknown>
  const text = typeof obj.text === 'string' ? obj.text : ''
  if (Buffer.byteLength(text, 'utf8') > MAX_STASH_TEXT_BYTES) {
    throw new PromptStashError(413, 'TEXT_TOO_LARGE', 'Prompt text exceeds 256 KiB limit')
  }

  const references: PromptStashDraftReference[] = []
  if (Array.isArray(obj.references)) {
    for (const r of obj.references.slice(0, 200)) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) continue
      const rec = r as Record<string, unknown>
      if (
        typeof rec.source !== 'string'
        || typeof rec.ref !== 'string'
        || typeof rec.offset !== 'number'
        || !Number.isFinite(rec.offset)
        || typeof rec.length !== 'number'
        || !Number.isFinite(rec.length)
        || typeof rec.label !== 'string'
        || typeof rec.clipboardText !== 'string'
      ) {
        continue
      }
      references.push({
        source: rec.source,
        ref: rec.ref,
        offset: Math.max(0, Math.floor(rec.offset)),
        length: Math.max(0, Math.floor(rec.length)),
        label: rec.label,
        clipboardText: rec.clipboardText,
        ...(typeof rec.appearance === 'string' ? { appearance: rec.appearance } : {}),
        ...(typeof rec.invalid === 'boolean' ? { invalid: rec.invalid } : {}),
      })
    }
  }

  let command: { readonly token: string } | undefined
  if (obj.command && typeof obj.command === 'object' && !Array.isArray(obj.command)) {
    const token = (obj.command as Record<string, unknown>).token
    if (typeof token === 'string' && token.length > 0 && token.length <= 256) {
      command = { token }
    }
  }

  let quotes: readonly Readonly<Record<string, unknown>>[] | undefined
  if (Array.isArray(obj.quotes) && obj.quotes.length > 0) {
    const safeQuotes: Readonly<Record<string, unknown>>[] = []
    for (const q of obj.quotes.slice(0, 50)) {
      if (q && typeof q === 'object' && !Array.isArray(q)) {
        safeQuotes.push({ ...(q as Record<string, unknown>) })
      }
    }
    if (safeQuotes.length > 0) quotes = safeQuotes
  }

  return {
    text,
    references,
    ...(command ? { command } : {}),
    ...(quotes ? { quotes } : {}),
  }
}

function sanitizeAttachments(raw: unknown): readonly PromptStashAttachment[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new PromptStashError(400, 'INVALID_ATTACHMENTS', 'attachments must be an array')
  }
  if (raw.length > MAX_ATTACHMENTS_PER_ITEM) {
    throw new PromptStashError(
      400,
      'TOO_MANY_ATTACHMENTS',
      `At most ${MAX_ATTACHMENTS_PER_ITEM} attachments per prompt item`,
    )
  }

  const out: PromptStashAttachment[] = []
  let totalBytes = 0
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PromptStashError(400, 'INVALID_ATTACHMENT', 'Invalid attachment entry')
    }
    const rec = entry as Record<string, unknown>
    if (!isValidSha256(rec.sha256)) {
      throw new PromptStashError(400, 'INVALID_SHA256', 'Attachment sha256 must be a 64-char lowercase hex string')
    }
    const kind: 'image' | 'file' = rec.kind === 'image' ? 'image' : 'file'
    const rawName = typeof rec.name === 'string' ? rec.name : 'attachment'
    const name = sanitizeSingleLine(rawName.replace(/[/\\]/g, '_'), 180) || 'attachment'
    const mimeType = normalizeMimeType(rec.mimeType)
    const size = typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
      ? Math.floor(rec.size)
      : -1
    if (size < 0 || size > MAX_BLOB_BYTES) {
      throw new PromptStashError(413, 'ATTACHMENT_TOO_LARGE', `Attachment exceeds ${MAX_BLOB_BYTES} bytes limit`)
    }
    totalBytes += size
    if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
      throw new PromptStashError(
        413,
        'TOTAL_ATTACHMENTS_TOO_LARGE',
        `Total attachments exceed ${MAX_TOTAL_ATTACHMENTS_BYTES} bytes limit`,
      )
    }
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 && rec.id.trim().length <= 128
      ? rec.id.trim()
      : randomUUID()
    out.push({ id, sha256: rec.sha256, kind, name, mimeType, size })
  }
  return out
}

const storeLocks = new Map<string, Promise<void>>()

async function withStoreLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = storeLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((res) => {
    release = res
  })
  const tail = prev.then(() => next, () => next)
  storeLocks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (storeLocks.get(key) === tail) {
      storeLocks.delete(key)
    }
  }
}

/**
 * Verify `baseDir` and every descendant segment in `relSegments` with `lstat`
 * (refusing any symlink at any level), creating missing directories cleanly.
 */
async function ensureSafeDirChain(baseDir: string, relSegments: readonly string[]): Promise<string> {
  const resolvedBase = resolve(baseDir)
  try {
    const baseStat = await lstat(resolvedBase)
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${resolvedBase}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      await mkdir(resolvedBase, { recursive: true, mode: 0o700 })
      const created = await lstat(resolvedBase)
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${resolvedBase}`)
      }
    } else {
      throw err
    }
  }

  let current = resolvedBase
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new PromptStashError(400, 'INVALID_PATH', `Invalid path segment: ${seg}`)
    }
    current = join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${current}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        await mkdir(current, { mode: 0o700 })
        const created = await lstat(current)
        if (created.isSymbolicLink() || !created.isDirectory()) {
          throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${current}`)
        }
      } else {
        throw err
      }
    }
  }
  return current
}

/**
 * Verify an existing directory chain read-only without creating missing dirs.
 */
async function assertExistingDirChainNoSymlinks(
  baseDir: string,
  relSegments: readonly string[],
): Promise<string | null> {
  const resolvedBase = resolve(baseDir)
  try {
    const baseStat = await lstat(resolvedBase)
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${resolvedBase}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw err
  }

  let current = resolvedBase
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new PromptStashError(400, 'INVALID_PATH', `Invalid path segment: ${seg}`)
    }
    current = join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${current}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
      throw err
    }
  }
  return current
}

/**
 * Read a regular file with `lstat` + `O_NOFOLLOW` + `bigint (dev, ino)`
 * verification and strict byte ceiling to prevent symlink/TOCTOU/DoS.
 */
async function readRegularFileBoundedNoFollow(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let lst: Awaited<ReturnType<typeof lstat>>
  try {
    lst = await lstat(filePath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw err
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-regular file: ${filePath}`)
  }
  if (lst.size > BigInt(maxBytes)) {
    throw new PromptStashError(413, 'FILE_TOO_LARGE', `Stored file exceeds ${maxBytes} byte ceiling`)
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(filePath, flags)
  try {
    const fst = await handle.stat({ bigint: true })
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new PromptStashError(400, 'TOCTOU_DETECTED', 'File identity changed during open')
    }
    if (fst.size > BigInt(maxBytes)) {
      throw new PromptStashError(413, 'FILE_TOO_LARGE', `Stored file exceeds ${maxBytes} byte ceiling`)
    }
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw new PromptStashError(413, 'FILE_TOO_LARGE', `Stored file exceeds ${maxBytes} byte ceiling`)
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
    }
    return Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

/**
 * Atomic file write with `O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`, `fsync`,
 * `bigint (dev, ino)` verification, target symlink check, and atomic `rename`.
 */
async function atomicWriteFileNoFollow(targetPath: string, data: Buffer): Promise<void> {
  try {
    const existing = await lstat(targetPath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing to overwrite symlink: ${targetPath}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
  }

  const dir = dirname(targetPath)
  const tmpPath = join(dir, `.tmp.${process.pid}.${randomBytes(8).toString('hex')}`)
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tmpPath, flags, 0o600)
    await handle.writeFile(data)
    await handle.sync()
    const fst = await handle.stat({ bigint: true })
    const lst = await lstat(tmpPath, { bigint: true })
    if (lst.isSymbolicLink() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new PromptStashError(400, 'TOCTOU_DETECTED', 'Temp file identity mismatch')
    }
    await handle.close()
    handle = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, targetPath)
  } catch (err) {
    if (handle) {
      try { await handle.close() } catch { /* ignore */ }
    }
    try { await unlink(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

function sanitizeLoadedIndex(raw: unknown): PromptStashIndexFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.items)) {
    return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
  }
  const items: PromptStashItem[] = []
  const seenIds = new Set<string>()
  for (const entry of obj.items) {
    if (items.length >= MAX_STASH_ITEMS) break
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : ''
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)
    const text = typeof rec.text === 'string' ? rec.text : ''
    let attachments: readonly PromptStashAttachment[] = []
    try {
      attachments = sanitizeAttachments(rec.attachments)
    } catch {
      attachments = []
    }
    let draftSnapshot: PromptStashDraftSnapshot | undefined
    try {
      draftSnapshot = sanitizeDraftSnapshot(rec.draftSnapshot)
    } catch {
      draftSnapshot = undefined
    }
    const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString()
    const updatedAt = typeof rec.updatedAt === 'string' ? rec.updatedAt : createdAt
    items.push({
      id,
      title: deriveTitle(rec.title, text, attachments),
      text,
      ...(draftSnapshot ? { draftSnapshot } : {}),
      attachments,
      createdAt,
      updatedAt,
    })
  }
  return { version: PROMPT_STASH_SCHEMA_VERSION, items }
}

export class PromptStashStore {
  readonly dshHome: string
  readonly rootDir: string
  readonly indexPath: string
  readonly blobsDir: string

  constructor(dshHome: string) {
    this.dshHome = resolve(dshHome)
    this.rootDir = join(this.dshHome, PROMPT_STASH_DIRNAME)
    this.indexPath = join(this.rootDir, PROMPT_STASH_INDEX_FILENAME)
    this.blobsDir = join(this.rootDir, PROMPT_STASH_BLOBS_DIRNAME)
  }

  private async readIndexUnlocked(): Promise<PromptStashIndexFile> {
    const dir = await assertExistingDirChainNoSymlinks(this.dshHome, [PROMPT_STASH_DIRNAME])
    if (!dir) return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
    const buf = await readRegularFileBoundedNoFollow(this.indexPath, MAX_INDEX_FILE_BYTES)
    if (!buf) return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
    try {
      return sanitizeLoadedIndex(JSON.parse(buf.toString('utf8')) as unknown)
    } catch {
      return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
    }
  }

  private async writeIndexUnlocked(index: PromptStashIndexFile): Promise<void> {
    await ensureSafeDirChain(this.dshHome, [PROMPT_STASH_DIRNAME])
    const bytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8')
    await atomicWriteFileNoFollow(this.indexPath, bytes)
  }

  async listItems(): Promise<readonly PromptStashItem[]> {
    return withStoreLock(this.rootDir, async () => {
      const idx = await this.readIndexUnlocked()
      return idx.items
    })
  }

  async putBlob(data: Buffer): Promise<{ readonly sha256: string; readonly size: number }> {
    if (!Buffer.isBuffer(data) || data.byteLength === 0) {
      throw new PromptStashError(400, 'EMPTY_BLOB', 'Blob payload must not be empty')
    }
    if (data.byteLength > MAX_BLOB_BYTES) {
      throw new PromptStashError(413, 'BLOB_TOO_LARGE', `Blob exceeds maximum ${MAX_BLOB_BYTES} bytes`)
    }
    const sha256 = createHash('sha256').update(data).digest('hex')
    const prefix = sha256.slice(0, 2)
    return withStoreLock(this.rootDir, async () => {
      const bucketDir = await ensureSafeDirChain(this.dshHome, [
        PROMPT_STASH_DIRNAME,
        PROMPT_STASH_BLOBS_DIRNAME,
        prefix,
      ])
      const targetPath = join(bucketDir, sha256)
      try {
        const st = await lstat(targetPath)
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new PromptStashError(400, 'SYMLINK_REJECTED', 'Refusing symlinked blob file')
        }
        // Content-addressed deduplication: identical sha256 already exists
        if (st.size === data.byteLength) {
          return { sha256, size: data.byteLength }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
      }
      await atomicWriteFileNoFollow(targetPath, data)
      return { sha256, size: data.byteLength }
    })
  }

  async getBlob(sha256: string): Promise<{
    readonly data: Buffer
    readonly mimeType: string
    readonly name?: string
  } | null> {
    if (!isValidSha256(sha256)) {
      throw new PromptStashError(400, 'INVALID_SHA256', 'Invalid blob hash')
    }
    const prefix = sha256.slice(0, 2)
    return withStoreLock(this.rootDir, async () => {
      const bucketDir = await assertExistingDirChainNoSymlinks(this.dshHome, [
        PROMPT_STASH_DIRNAME,
        PROMPT_STASH_BLOBS_DIRNAME,
        prefix,
      ])
      if (!bucketDir) return null
      const filePath = join(bucketDir, sha256)
      const data = await readRegularFileBoundedNoFollow(filePath, MAX_BLOB_BYTES)
      if (!data) return null
      const idx = await this.readIndexUnlocked()
      let mimeType = 'application/octet-stream'
      let name: string | undefined
      for (const item of idx.items) {
        const match = item.attachments.find((a) => a.sha256 === sha256)
        if (match) {
          mimeType = match.mimeType
          name = match.name
          break
        }
      }
      return { data, mimeType, ...(name ? { name } : {}) }
    })
  }

  async createItem(input: CreatePromptStashInput): Promise<PromptStashItem> {
    const snapshot = sanitizeDraftSnapshot(input.draftSnapshot)
    const rawText = typeof input.text === 'string'
      ? input.text
      : (snapshot?.text ?? '')
    if (Buffer.byteLength(rawText, 'utf8') > MAX_STASH_TEXT_BYTES) {
      throw new PromptStashError(413, 'TEXT_TOO_LARGE', 'Prompt text exceeds 256 KiB limit')
    }
    const attachments = sanitizeAttachments(input.attachments)

    const hasText = rawText.trim().length > 0
    const hasRefs = (snapshot?.references?.length ?? 0) > 0
    const hasQuotes = (snapshot?.quotes?.length ?? 0) > 0
    const hasAttachments = attachments.length > 0
    if (!hasText && !hasRefs && !hasQuotes && !hasAttachments) {
      throw new PromptStashError(400, 'EMPTY_ITEM', 'Prompt item must contain text, references, or attachments')
    }

    return withStoreLock(this.rootDir, async () => {
      const idx = await this.readIndexUnlocked()
      if (idx.items.length >= MAX_STASH_ITEMS) {
        throw new PromptStashError(
          400,
          'MAX_ITEMS_REACHED',
          `Maximum of ${MAX_STASH_ITEMS} stashed prompts reached`,
        )
      }

      // Verify all referenced blobs actually exist safely on disk
      for (const att of attachments) {
        const bucketDir = await assertExistingDirChainNoSymlinks(this.dshHome, [
          PROMPT_STASH_DIRNAME,
          PROMPT_STASH_BLOBS_DIRNAME,
          att.sha256.slice(0, 2),
        ])
        if (!bucketDir) {
          throw new PromptStashError(400, 'MISSING_BLOB', `Attachment blob not found: ${att.sha256}`)
        }
        const blobPath = join(bucketDir, att.sha256)
        try {
          const st = await lstat(blobPath)
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new PromptStashError(400, 'SYMLINK_REJECTED', 'Refusing symlinked blob file')
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            throw new PromptStashError(400, 'MISSING_BLOB', `Attachment blob not found: ${att.sha256}`)
          }
          throw err
        }
      }

      const nowIso = new Date().toISOString()
      const item: PromptStashItem = {
        id: randomUUID(),
        title: deriveTitle(input.title, rawText, attachments),
        text: rawText,
        ...(snapshot ? { draftSnapshot: snapshot } : {}),
        attachments,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      const nextIndex: PromptStashIndexFile = {
        version: PROMPT_STASH_SCHEMA_VERSION,
        items: [item, ...idx.items],
      }
      await this.writeIndexUnlocked(nextIndex)
      return item
    })
  }

  private async gcUnreferencedBlobsUnlocked(
    candidateHashes: ReadonlySet<string>,
    remainingItems: readonly PromptStashItem[],
  ): Promise<string[]> {
    if (candidateHashes.size === 0) return []
    const stillReferenced = new Set<string>()
    for (const item of remainingItems) {
      for (const att of item.attachments) {
        stillReferenced.add(att.sha256)
      }
    }
    const deleted: string[] = []
    for (const sha of candidateHashes) {
      if (stillReferenced.has(sha) || !isValidSha256(sha)) continue
      const bucketDir = await assertExistingDirChainNoSymlinks(this.dshHome, [
        PROMPT_STASH_DIRNAME,
        PROMPT_STASH_BLOBS_DIRNAME,
        sha.slice(0, 2),
      ])
      if (!bucketDir) continue
      const blobPath = join(bucketDir, sha)
      try {
        const st = await lstat(blobPath)
        if (!st.isSymbolicLink() && st.isFile()) {
          await unlink(blobPath)
          deleted.push(sha)
        }
      } catch {
        // Ignore ENOENT or transient unlink errors
      }
    }
    return deleted
  }

  async updateItem(id: string, patch: UpdatePromptStashInput): Promise<PromptStashItem> {
    const cleanId = typeof id === 'string' ? id.trim() : ''
    if (!cleanId) {
      throw new PromptStashError(400, 'INVALID_ID', 'Missing item id')
    }
    return withStoreLock(this.rootDir, async () => {
      const idx = await this.readIndexUnlocked()
      const pos = idx.items.findIndex((it) => it.id === cleanId)
      if (pos === -1) {
        throw new PromptStashError(404, 'NOT_FOUND', `Prompt item not found: ${cleanId}`)
      }
      const existing = idx.items[pos]!

      const nextText = patch.text !== undefined
        ? (typeof patch.text === 'string' ? patch.text : existing.text)
        : existing.text
      if (Buffer.byteLength(nextText, 'utf8') > MAX_STASH_TEXT_BYTES) {
        throw new PromptStashError(413, 'TEXT_TOO_LARGE', 'Prompt text exceeds 256 KiB limit')
      }

      const nextAttachments = patch.attachments !== undefined
        ? sanitizeAttachments(patch.attachments)
        : existing.attachments

      // If text was edited without passing a new draftSnapshot, invalidate stale reference offsets
      let nextSnapshot = existing.draftSnapshot
      if (patch.draftSnapshot !== undefined) {
        nextSnapshot = sanitizeDraftSnapshot(patch.draftSnapshot)
      } else if (patch.text !== undefined && patch.text !== existing.text) {
        nextSnapshot = undefined
      }

      const hasText = nextText.trim().length > 0
      const hasRefs = (nextSnapshot?.references?.length ?? 0) > 0
      const hasQuotes = (nextSnapshot?.quotes?.length ?? 0) > 0
      if (!hasText && !hasRefs && !hasQuotes && nextAttachments.length === 0) {
        throw new PromptStashError(400, 'EMPTY_ITEM', 'Prompt item must contain text or attachments')
      }

      const nextTitle = patch.title !== undefined
        ? deriveTitle(patch.title, nextText, nextAttachments)
        : existing.title

      const updated: PromptStashItem = {
        ...existing,
        title: nextTitle,
        text: nextText,
        ...(nextSnapshot ? { draftSnapshot: nextSnapshot } : {}),
        attachments: nextAttachments,
        updatedAt: new Date().toISOString(),
      }
      if (!nextSnapshot) {
        delete (updated as { draftSnapshot?: PromptStashDraftSnapshot }).draftSnapshot
      }

      const nextItems = idx.items.map((it, i) => (i === pos ? updated : it))
      await this.writeIndexUnlocked({
        version: PROMPT_STASH_SCHEMA_VERSION,
        items: nextItems,
      })

      const removedHashes = new Set<string>()
      const keptSet = new Set(nextAttachments.map((a) => a.sha256))
      for (const prevAtt of existing.attachments) {
        if (!keptSet.has(prevAtt.sha256)) removedHashes.add(prevAtt.sha256)
      }
      await this.gcUnreferencedBlobsUnlocked(removedHashes, nextItems)

      return updated
    })
  }

  async deleteItem(id: string): Promise<{ readonly id: string; readonly deletedBlobs: readonly string[] }> {
    const cleanId = typeof id === 'string' ? id.trim() : ''
    if (!cleanId) {
      throw new PromptStashError(400, 'INVALID_ID', 'Missing item id')
    }
    return withStoreLock(this.rootDir, async () => {
      const idx = await this.readIndexUnlocked()
      const target = idx.items.find((it) => it.id === cleanId)
      if (!target) {
        throw new PromptStashError(404, 'NOT_FOUND', `Prompt item not found: ${cleanId}`)
      }
      const nextItems = idx.items.filter((it) => it.id !== cleanId)
      await this.writeIndexUnlocked({
        version: PROMPT_STASH_SCHEMA_VERSION,
        items: nextItems,
      })
      const candidateHashes = new Set(target.attachments.map((a) => a.sha256))
      const deletedBlobs = await this.gcUnreferencedBlobsUnlocked(candidateHashes, nextItems)
      return { id: cleanId, deletedBlobs }
    })
  }
}

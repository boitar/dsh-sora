/**
 * Symlink-safe, content-addressed, reference-counted persistence store for
 * `@dsh-sora/dsh-prompt-stash`.
 *
 * Layout under `$DSH_HOME/prompt-stash/`:
 * - `index.json` (`0o600`, pinned parent dir handle + `O_CREAT|O_EXCL|O_NOFOLLOW` + `fsync` + `rename`)
 * - `blobs/<sha2>/<sha256>` (deduplicated binary blobs with SHA-256 integrity checks & ref-counted GC)
 *
 * Security invariants:
 * - Full-chain `lstat` symlink rejection from filesystem root across every ancestor of `dshHome`,
 *   `dshHome`, `prompt-stash`, `blobs`, `<sha2>`, and target files (only allowing macOS built-in
 *   first-level `/var`, `/tmp`, `/etc` -> `private/...` aliases on darwin)
 * - Pinned parent directory handle (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW` on POSIX) + `bigint (dev, ino)`
 *   + `realpath` TOCTOU verification before & after `rename`
 * - Strict size/count caps (200 items, 256 KiB text, 12 attachments, 16 MiB/blob, 32 MiB/item, 16 MiB index)
 * - SHA-256 verification on both blob deduplication (self-healing overwrite on corruption) and reads (fail-closed)
 * - Safe inline image MIME allowlist (SVG & arbitrary types forced to `application/octet-stream` attachment)
 *
 * @module @dsh-sora/dsh-prompt-stash/store
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readlink, realpath, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { RootFSHelperClient, RootFSProtocolError } from './rootfs-client.ts'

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
  commandToken?: string,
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
  if (typeof commandToken === 'string' && commandToken.trim().length > 0) {
    return sanitizeSingleLine(commandToken, 64) || 'Command'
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

async function isAllowedDarwinSystemSymlink(absPath: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  if (absPath !== '/var' && absPath !== '/tmp' && absPath !== '/etc') return false
  try {
    const target = await readlink(absPath)
    return target === `private${absPath}` || target === `/private${absPath}`
  } catch {
    return false
  }
}

function splitPathFromRoot(absPath: string): { readonly root: string; readonly segments: readonly string[] } {
  const resolved = resolve(absPath)
  const { root } = parse(resolved)
  const remainder = resolved.slice(root.length)
  const segments = remainder.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '.')
  return { root, segments }
}

/**
 * Walk every path component from the filesystem root (`/` or Windows drive root)
 * down to `targetPath` using `lstat`, immediately rejecting any symlink segment
 * (except macOS built-in first-level `/var`, `/tmp`, `/etc` -> `private/...` links).
 *
 * When `expectDirectory` is true, every existing component (including the final one)
 * must be a directory. When false, all existing ancestor components before the final
 * segment must be directories and the final segment (if present) must not be a symlink.
 */
export async function assertNoSymlinkAncestorsAndPath(
  targetPath: string,
  options: { readonly expectDirectory?: boolean; readonly allowMissing?: boolean } = {},
): Promise<{ readonly exists: boolean; readonly resolvedPath: string }> {
  const { expectDirectory = false, allowMissing = true } = options
  if (targetPath.includes('\0')) {
    throw new PromptStashError(400, 'INVALID_PATH', 'Path contains invalid null byte')
  }
  const resolvedPath = resolve(targetPath)
  const { root, segments } = splitPathFromRoot(resolvedPath)

  let current = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    const isLast = i === segments.length - 1
    current = i === 0 ? `${root}${seg}` : join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink()) {
        if (await isAllowedDarwinSystemSymlink(current)) {
          continue
        }
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink in path: ${current}`)
      }
      if ((!isLast || expectDirectory) && !st.isDirectory()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing non-directory path component: ${current}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        if (!allowMissing) throw err
        return { exists: false, resolvedPath }
      }
      throw err
    }
  }
  return { exists: true, resolvedPath }
}

function isWithinCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const normCand = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  if (normCand === normRoot) return true
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCand.startsWith(prefix)
}

interface PinnedDirGuard {
  readonly dirPath: string
  readonly canonicalDir: string
  readonly canonicalRoot: string
  readonly dev: bigint
  readonly ino: bigint
  verify(): Promise<void>
  close(): Promise<void>
}

async function openPinnedDirGuard(
  dirPath: string,
  canonicalRootDir: string,
  deps: {
    readonly lstatFn?: typeof lstat
    readonly realpathFn?: typeof realpath
    readonly openFn?: typeof open
  } = {},
): Promise<PinnedDirGuard> {
  const lstatFn = deps.lstatFn ?? lstat
  const realpathFn = deps.realpathFn ?? realpath
  const openFn = deps.openFn ?? open

  await assertNoSymlinkAncestorsAndPath(dirPath, { expectDirectory: true, allowMissing: false })
  const canonicalDir = await realpathFn(dirPath)
  const canonicalRoot = await realpathFn(canonicalRootDir)
  if (!isWithinCanonicalRoot(canonicalDir, canonicalRoot)) {
    throw new PromptStashError(400, 'SYMLINK_REJECTED', `Directory escapes canonical root: ${dirPath}`)
  }

  let dirHandle: FileHandle | null = null
  let dev: bigint
  let ino: bigint

  if (process.platform !== 'win32' && typeof fsConstants.O_DIRECTORY === 'number') {
    const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | (fsConstants.O_NOFOLLOW ?? 0)
    dirHandle = await openFn(dirPath, flags)
    try {
      const fst = await dirHandle.stat({ bigint: true })
      const lst = await lstatFn(dirPath, { bigint: true })
      if (!fst.isDirectory() || lst.isSymbolicLink() || !lst.isDirectory() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
        throw new PromptStashError(400, 'TOCTOU_DETECTED', `Parent directory identity changed during pin: ${dirPath}`)
      }
      dev = fst.dev
      ino = fst.ino
    } catch (err) {
      await dirHandle.close().catch(() => {})
      throw err
    }
  } else {
    const lst = await lstatFn(dirPath, { bigint: true })
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink or non-directory: ${dirPath}`)
    }
    dev = lst.dev
    ino = lst.ino
  }

  return {
    dirPath,
    canonicalDir,
    canonicalRoot,
    dev,
    ino,
    async verify(): Promise<void> {
      await assertNoSymlinkAncestorsAndPath(dirPath, { expectDirectory: true, allowMissing: false })
      const curLst = await lstatFn(dirPath, { bigint: true })
      if (curLst.isSymbolicLink() || !curLst.isDirectory() || curLst.dev !== dev || curLst.ino !== ino) {
        throw new PromptStashError(400, 'TOCTOU_DETECTED', `Parent directory identity drifted: ${dirPath}`)
      }
      if (dirHandle) {
        const curFst = await dirHandle.stat({ bigint: true })
        if (!curFst.isDirectory() || curFst.dev !== dev || curFst.ino !== ino) {
          throw new PromptStashError(400, 'TOCTOU_DETECTED', `Pinned directory handle mismatch: ${dirPath}`)
        }
      }
      const curReal = await realpathFn(dirPath)
      if (curReal !== canonicalDir || !isWithinCanonicalRoot(curReal, canonicalRoot)) {
        throw new PromptStashError(400, 'TOCTOU_DETECTED', `Parent directory realpath drifted: ${dirPath}`)
      }
    },
    async close(): Promise<void> {
      if (dirHandle) {
        const h = dirHandle
        dirHandle = null
        await h.close().catch(() => {})
      }
    },
  }
}

/**
 * Verify every ancestor from filesystem root down to `baseDir` and every
 * descendant segment in `relSegments` with `lstat` (refusing any symlink at any
 * level), creating missing directories segment-by-segment safely.
 */
async function ensureSafeDirChain(baseDir: string, relSegments: readonly string[]): Promise<string> {
  const resolvedBase = resolve(baseDir)
  // First verify all existing ancestors of resolvedBase contain NO symlinks.
  await assertNoSymlinkAncestorsAndPath(resolvedBase, { expectDirectory: true, allowMissing: true })

  // Create any missing tail segments of resolvedBase segment-by-segment so mkdir never follows a symlink.
  const { root, segments } = splitPathFromRoot(resolvedBase)
  let current = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    current = i === 0 ? `${root}${seg}` : join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink()) {
        if (await isAllowedDarwinSystemSymlink(current)) continue
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing symlink in path: ${current}`)
      }
      if (!st.isDirectory()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing non-directory: ${current}`)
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

  current = resolvedBase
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
 * Verify every ancestor from filesystem root through `baseDir` and `relSegments`
 * read-only without creating missing directories.
 */
async function assertExistingDirChainNoSymlinks(
  baseDir: string,
  relSegments: readonly string[],
): Promise<string | null> {
  const resolvedBase = resolve(baseDir)
  const baseCheck = await assertNoSymlinkAncestorsAndPath(resolvedBase, {
    expectDirectory: true,
    allowMissing: true,
  })
  if (!baseCheck.exists) return null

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
 * Read a regular file with full-chain ancestor check, pinned parent dir handle,
 * `lstat` + `O_NOFOLLOW` + `bigint (dev, ino)` verification, and strict byte ceiling.
 */
async function readRegularFileBoundedNoFollow(
  filePath: string,
  maxBytes: number,
  canonicalRootDir: string,
): Promise<Buffer | null> {
  const dirGuard = await openPinnedDirGuard(dirname(filePath), canonicalRootDir)
  try {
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
      await dirGuard.verify()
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
      await dirGuard.verify()
      return Buffer.concat(chunks, total)
    } finally {
      await handle.close()
    }
  } finally {
    await dirGuard.close()
  }
}

export interface AtomicWriteTestHooks {
  readonly lstatFn?: typeof lstat
  readonly realpathFn?: typeof realpath
  readonly openFn?: typeof open
  readonly renameFn?: typeof rename
  readonly beforeRename?: () => Promise<void>
  readonly afterRename?: () => Promise<void>
}

/**
 * Atomic file write holding a pinned parent directory handle (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW`
 * on POSIX) across temp-file creation (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`), `fsync`,
 * pre-rename & post-rename `(dev, ino)` + `realpath` verification, and atomic `rename`.
 */
export async function atomicWriteFileNoFollow(
  targetPath: string,
  data: Buffer,
  canonicalRootDir: string = dirname(targetPath),
  hooks: AtomicWriteTestHooks = {},
): Promise<void> {
  const lstatFn = hooks.lstatFn ?? lstat
  const openFn = hooks.openFn ?? open
  const renameFn = hooks.renameFn ?? rename

  const dir = dirname(targetPath)
  const dirGuard = await openPinnedDirGuard(dir, canonicalRootDir, {
    lstatFn: hooks.lstatFn,
    realpathFn: hooks.realpathFn,
    openFn: hooks.openFn,
  })

  const tmpPath = join(dir, `.tmp.${process.pid}.${randomBytes(8).toString('hex')}`)
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  let handle: FileHandle | null = null
  let tmpCreated = false

  try {
    await dirGuard.verify()
    try {
      const existing = await lstatFn(targetPath, { bigint: true })
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing to overwrite symlink: ${targetPath}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
    }

    handle = await openFn(tmpPath, flags, 0o600)
    tmpCreated = true
    await handle.writeFile(data)
    await handle.sync()
    const fst = await handle.stat({ bigint: true })
    const lst = await lstatFn(tmpPath, { bigint: true })
    if (lst.isSymbolicLink() || !lst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new PromptStashError(400, 'TOCTOU_DETECTED', 'Temp file identity mismatch')
    }
    await handle.close()
    handle = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }

    if (hooks.beforeRename) {
      await hooks.beforeRename()
    }

    // Re-verify pinned parent directory identity & target path immediately before rename.
    await dirGuard.verify()
    try {
      const existingBeforeRename = await lstatFn(targetPath, { bigint: true })
      if (existingBeforeRename.isSymbolicLink() || !existingBeforeRename.isFile()) {
        throw new PromptStashError(400, 'SYMLINK_REJECTED', `Refusing to overwrite symlink: ${targetPath}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
    }

    await renameFn(tmpPath, targetPath)
    tmpCreated = false

    if (hooks.afterRename) {
      await hooks.afterRename()
    }

    // Post-rename verification: parent directory must not have drifted and final path must match temp inode.
    await dirGuard.verify()
    const finalLst = await lstatFn(targetPath, { bigint: true })
    if (finalLst.isSymbolicLink() || !finalLst.isFile() || finalLst.dev !== fst.dev || finalLst.ino !== fst.ino) {
      throw new PromptStashError(400, 'TOCTOU_DETECTED', 'Final file identity mismatch after rename')
    }
  } catch (err) {
    if (handle) {
      try { await handle.close() } catch { /* ignore */ }
    }
    if (tmpCreated) {
      try { await unlink(tmpPath) } catch { /* ignore */ }
    }
    throw err
  } finally {
    await dirGuard.close()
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
      title: deriveTitle(rec.title, text, attachments, draftSnapshot?.command?.token),
      text,
      ...(draftSnapshot ? { draftSnapshot } : {}),
      attachments,
      createdAt,
      updatedAt,
    })
  }
  return { version: PROMPT_STASH_SCHEMA_VERSION, items }
}

export interface PromptStashStoreOptions {
  /**
   * Path to the `dsh-sora` binary supporting `--internal-rootfs-helper`.
   * Defaults to `process.env.DSH_SORA_ROOTFS_HELPER`.
   */
  readonly rootfsHelperBin?: string
  /**
   * When true (or when `DSH_SORA_REQUIRE_ROOTFS_HELPER=1`), fail-closed with
   * HTTP 503 `ROOTFS_HELPER_UNAVAILABLE` if the Go `os.OpenRoot` helper is not
   * configured or cannot run — never silently downgrade to string-path Node fs.
   */
  readonly requireRootfsHelper?: boolean
  readonly rootfsRequestTimeoutMs?: number
}

function mapRootFSError(err: unknown): never {
  if (err instanceof PromptStashError) throw err
  if (err instanceof RootFSProtocolError) {
    switch (err.code) {
      case 'SYMLINK_REJECTED':
        throw new PromptStashError(400, 'SYMLINK_REJECTED', err.message)
      case 'TOCTOU_DETECTED':
        throw new PromptStashError(400, 'TOCTOU_DETECTED', err.message)
      case 'INVALID_PATH':
        throw new PromptStashError(400, 'INVALID_PATH', err.message)
      case 'FILE_TOO_LARGE':
      case 'FRAME_TOO_LARGE':
        throw new PromptStashError(413, 'FILE_TOO_LARGE', err.message)
      case 'ROOTFS_HELPER_UNAVAILABLE':
        throw new PromptStashError(503, 'ROOTFS_HELPER_UNAVAILABLE', err.message)
      default:
        throw new PromptStashError(500, 'ROOTFS_IO_ERROR', err.message)
    }
  }
  throw err
}

export class PromptStashStore {
  readonly dshHome: string
  readonly rootDir: string
  readonly indexPath: string
  readonly blobsDir: string
  readonly requireRootfsHelper: boolean
  readonly usesRootfsHelper: boolean

  private readonly rootfsClient: RootFSHelperClient | null

  constructor(dshHome: string, options: PromptStashStoreOptions = {}) {
    this.dshHome = resolve(dshHome)
    this.rootDir = join(this.dshHome, PROMPT_STASH_DIRNAME)
    this.indexPath = join(this.rootDir, PROMPT_STASH_INDEX_FILENAME)
    this.blobsDir = join(this.rootDir, PROMPT_STASH_BLOBS_DIRNAME)

    const helperBin = (
      options.rootfsHelperBin !== undefined
        ? options.rootfsHelperBin
        : (process.env.DSH_SORA_ROOTFS_HELPER ?? '')
    ).trim()
    this.requireRootfsHelper =
      options.requireRootfsHelper !== undefined
        ? Boolean(options.requireRootfsHelper)
        : process.env.DSH_SORA_REQUIRE_ROOTFS_HELPER === '1'

    if (helperBin.length > 0) {
      this.rootfsClient = new RootFSHelperClient(helperBin, this.dshHome, PROMPT_STASH_DIRNAME, {
        requestTimeoutMs: options.rootfsRequestTimeoutMs,
      })
      this.usesRootfsHelper = true
    } else {
      this.rootfsClient = null
      this.usesRootfsHelper = false
    }
  }

  get helperPid(): number | null {
    return this.rootfsClient?.pid ?? null
  }

  get lastHelperPid(): number | null {
    return this.rootfsClient?.lastSpawnedPid ?? null
  }

  async close(): Promise<void> {
    if (this.rootfsClient) {
      await this.rootfsClient.close()
    }
  }

  /**
   * Returns the active Go `os.OpenRoot` helper client when enabled; throws
   * fail-closed `503 ROOTFS_HELPER_UNAVAILABLE` if production shell enforcement
   * (`DSH_SORA_REQUIRE_ROOTFS_HELPER=1`) is set without a configured helper.
   *
   * Returns `null` ONLY in standalone pure-Node dev/compat mode (neither
   * `rootfsHelperBin`/`DSH_SORA_ROOTFS_HELPER` nor `DSH_SORA_REQUIRE_ROOTFS_HELPER=1`),
   * where defense-in-depth `assertNoSymlinkAncestorsAndPath` + `openPinnedDirGuard` applies.
   */
  private getRootFSClientOrThrow(): RootFSHelperClient | null {
    if (this.rootfsClient) return this.rootfsClient
    if (this.requireRootfsHelper) {
      throw new PromptStashError(
        503,
        'ROOTFS_HELPER_UNAVAILABLE',
        'Go os.OpenRoot helper is required (DSH_SORA_REQUIRE_ROOTFS_HELPER=1) but DSH_SORA_ROOTFS_HELPER is not configured',
      )
    }
    return null
  }

  private async readIndexUnlocked(): Promise<PromptStashIndexFile> {
    const client = this.getRootFSClientOrThrow()
    let buf: Buffer | null
    if (client) {
      try {
        buf = await client.read(PROMPT_STASH_INDEX_FILENAME, MAX_INDEX_FILE_BYTES)
      } catch (err) {
        mapRootFSError(err)
      }
    } else {
      // Pure-Node dev/compat fallback (production Go shell enforces DSH_SORA_REQUIRE_ROOTFS_HELPER=1).
      const dir = await assertExistingDirChainNoSymlinks(this.dshHome, [PROMPT_STASH_DIRNAME])
      if (!dir) return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
      buf = await readRegularFileBoundedNoFollow(this.indexPath, MAX_INDEX_FILE_BYTES, this.dshHome)
    }
    if (!buf) return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
    try {
      return sanitizeLoadedIndex(JSON.parse(buf.toString('utf8')) as unknown)
    } catch {
      return { version: PROMPT_STASH_SCHEMA_VERSION, items: [] }
    }
  }

  private async writeIndexUnlocked(index: PromptStashIndexFile): Promise<void> {
    const serialized = `${JSON.stringify(index, null, 2)}\n`
    const byteLen = Buffer.byteLength(serialized, 'utf8')
    if (byteLen > MAX_INDEX_FILE_BYTES) {
      throw new PromptStashError(
        413,
        'INDEX_LIMIT_EXCEEDED',
        `Prompt stash index size (${byteLen} bytes) exceeds ${MAX_INDEX_FILE_BYTES} byte limit`,
      )
    }
    const payload = Buffer.from(serialized, 'utf8')
    const client = this.getRootFSClientOrThrow()
    if (client) {
      try {
        await client.writeAtomic('', PROMPT_STASH_INDEX_FILENAME, payload, 0o600, true)
      } catch (err) {
        mapRootFSError(err)
      }
      return
    }
    // Pure-Node dev/compat fallback (production Go shell enforces DSH_SORA_REQUIRE_ROOTFS_HELPER=1).
    await ensureSafeDirChain(this.dshHome, [PROMPT_STASH_DIRNAME])
    await atomicWriteFileNoFollow(this.indexPath, payload, this.dshHome)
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
      const client = this.getRootFSClientOrThrow()
      if (client) {
        const relDir = `${PROMPT_STASH_BLOBS_DIRNAME}/${prefix}`
        const relPath = `${relDir}/${sha256}`
        try {
          const st = await client.stat(relPath)
          if (st.exists) {
            if (st.isSymlink || !st.isRegular) {
              throw new PromptStashError(400, 'SYMLINK_REJECTED', 'Refusing symlinked blob file')
            }
            // Content-addressed deduplication ONLY when on-disk SHA-256 actually matches;
            // same-size corrupted blobs are self-healed via atomic overwrite below.
            if (st.size === data.byteLength) {
              const existing = await client.read(relPath, MAX_BLOB_BYTES)
              if (existing !== null) {
                const existingHash = createHash('sha256').update(existing).digest('hex')
                if (existingHash === sha256) {
                  return { sha256, size: data.byteLength }
                }
              }
            }
          }
          await client.writeAtomic(relDir, sha256, data, 0o600, true)
          return { sha256, size: data.byteLength }
        } catch (err) {
          mapRootFSError(err)
        }
      }

      // Pure-Node dev/compat fallback (production Go shell enforces DSH_SORA_REQUIRE_ROOTFS_HELPER=1).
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
        // Content-addressed deduplication ONLY when on-disk SHA-256 actually matches;
        // same-size corrupted blobs are self-healed via atomic overwrite below.
        if (st.size === data.byteLength) {
          const existing = await readRegularFileBoundedNoFollow(targetPath, MAX_BLOB_BYTES, this.dshHome)
          if (existing !== null) {
            const existingHash = createHash('sha256').update(existing).digest('hex')
            if (existingHash === sha256) {
              return { sha256, size: data.byteLength }
            }
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
      }
      await atomicWriteFileNoFollow(targetPath, data, this.dshHome)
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
      const client = this.getRootFSClientOrThrow()
      let data: Buffer | null
      if (client) {
        try {
          data = await client.read(`${PROMPT_STASH_BLOBS_DIRNAME}/${prefix}/${sha256}`, MAX_BLOB_BYTES)
        } catch (err) {
          mapRootFSError(err)
        }
      } else {
        // Pure-Node dev/compat fallback (production Go shell enforces DSH_SORA_REQUIRE_ROOTFS_HELPER=1).
        const bucketDir = await assertExistingDirChainNoSymlinks(this.dshHome, [
          PROMPT_STASH_DIRNAME,
          PROMPT_STASH_BLOBS_DIRNAME,
          prefix,
        ])
        if (!bucketDir) return null
        const filePath = join(bucketDir, sha256)
        data = await readRegularFileBoundedNoFollow(filePath, MAX_BLOB_BYTES, this.dshHome)
      }
      if (!data) return null
      const actualHash = createHash('sha256').update(data).digest('hex')
      if (actualHash !== sha256) {
        throw new PromptStashError(
          500,
          'BLOB_INTEGRITY_ERROR',
          `Stored blob ${sha256} failed SHA-256 integrity verification`,
        )
      }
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
    const hasCommand = Boolean(snapshot?.command?.token?.trim())
    const hasAttachments = attachments.length > 0
    if (!hasText && !hasRefs && !hasQuotes && !hasCommand && !hasAttachments) {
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
      const client = this.getRootFSClientOrThrow()
      for (const att of attachments) {
        if (client) {
          let st
          try {
            st = await client.stat(`${PROMPT_STASH_BLOBS_DIRNAME}/${att.sha256.slice(0, 2)}/${att.sha256}`)
          } catch (err) {
            mapRootFSError(err)
          }
          if (!st.exists) {
            throw new PromptStashError(400, 'MISSING_BLOB', `Attachment blob not found: ${att.sha256}`)
          }
          if (st.isSymlink || !st.isRegular) {
            throw new PromptStashError(400, 'SYMLINK_REJECTED', 'Refusing symlinked blob file')
          }
          continue
        }

        // Pure-Node dev/compat fallback (production Go shell enforces DSH_SORA_REQUIRE_ROOTFS_HELPER=1).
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
        title: deriveTitle(input.title, rawText, attachments, snapshot?.command?.token),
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
      try {
        await this.writeIndexUnlocked(nextIndex)
      } catch (err) {
        // Reclaim any newly uploaded blobs that are not referenced by existing items.
        if (attachments.length > 0) {
          const candidateHashes = new Set(attachments.map((a) => a.sha256))
          await this.gcUnreferencedBlobsUnlocked(candidateHashes, idx.items).catch(() => {})
        }
        throw err
      }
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
    const client = this.getRootFSClientOrThrow()
    const deleted: string[] = []
    for (const sha of candidateHashes) {
      if (stillReferenced.has(sha) || !isValidSha256(sha)) continue
      if (client) {
        try {
          const removed = await client.remove(`${PROMPT_STASH_BLOBS_DIRNAME}/${sha.slice(0, 2)}/${sha}`)
          if (removed) {
            deleted.push(sha)
          }
        } catch {
          // Ignore ENOENT or transient unlink errors
        }
        continue
      }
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
      const hasCommand = Boolean(nextSnapshot?.command?.token?.trim())
      if (!hasText && !hasRefs && !hasQuotes && !hasCommand && nextAttachments.length === 0) {
        throw new PromptStashError(400, 'EMPTY_ITEM', 'Prompt item must contain text or attachments')
      }

      const nextTitle = patch.title !== undefined
        ? deriveTitle(patch.title, nextText, nextAttachments, nextSnapshot?.command?.token)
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
      try {
        await this.writeIndexUnlocked({
          version: PROMPT_STASH_SCHEMA_VERSION,
          items: nextItems,
        })
      } catch (err) {
        const addedHashes = new Set<string>()
        const existingSet = new Set(existing.attachments.map((a) => a.sha256))
        for (const att of nextAttachments) {
          if (!existingSet.has(att.sha256)) addedHashes.add(att.sha256)
        }
        if (addedHashes.size > 0) {
          await this.gcUnreferencedBlobsUnlocked(addedHashes, idx.items).catch(() => {})
        }
        throw err
      }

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

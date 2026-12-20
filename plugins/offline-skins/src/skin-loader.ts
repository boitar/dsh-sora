/**
 * Strict JSON-only local color-extension scanner for `$DSH_HOME/skins/`.
 *
 * Image-heavy third-party skin packs have been removed; `$DSH_HOME/skins/` now
 * loads only pure JSON color palettes with per-field hex validation. Any invalid
 * JSON or invalid hex entry is skipped safely and reported in `skippedFiles`.
 *
 * Security & resource bounds:
 * - Streaming `opendir()` with strict candidate (`MAX_LOCAL_SKIN_CANDIDATES`)
 *   and `skippedFiles` (`MAX_SKIPPED_FILES`) caps + `truncated` indicator.
 * - Atomic `O_RDONLY | O_NOFOLLOW` open (with `lstat` + `realpath` fallback on
 *   platforms without `O_NOFOLLOW`), handle `stat()` pre-read size validation,
 *   and chunked bounded reading (`<= MAX_LOCAL_JSON_SKIN_BYTES + 1`).
 *
 * @module @dsh-sora/dsh-offline-skins/skin-loader
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  derivePaletteTokens,
  validateCorePalette,
  validatePaletteContrast,
  type CorePalette,
  type DerivedPaletteTokens,
} from './color-engine.ts'

export const MAX_LOCAL_JSON_SKIN_BYTES = 128 * 1024 // 128 KiB
export const MAX_LOCAL_JSON_SKINS = 100
export const MAX_LOCAL_SKIN_CANDIDATES = 64
export const MAX_SKIPPED_FILES = 32
const MAX_DIR_ENTRIES = 2048
const READ_CHUNK_BYTES = 16 * 1024

const SKIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export interface LocalJsonTheme {
  readonly id: string
  readonly name: string
  readonly fileName: string
  readonly appearance: CorePalette['appearance']
  readonly bg: string
  readonly bgElevated: string
  readonly fg: string
  readonly accent: string
  readonly tokens: DerivedPaletteTokens
}

export interface SkippedSkinFile {
  readonly fileName: string
  readonly reason: string
}

export interface LocalJsonSkinsScanResult {
  readonly themes: readonly LocalJsonTheme[]
  readonly skippedFiles: readonly SkippedSkinFile[]
  readonly truncated: boolean
  readonly scannedCandidates: number
  readonly truncatedCount?: number
}

export interface ScanLocalJsonThemesOptions {
  readonly maxCandidates?: number
  readonly maxSkippedFiles?: number
  readonly maxBytes?: number
}

export interface BoundedHandleStat {
  isFile(): boolean
  readonly size: number | bigint
}

export interface BoundedReadableHandle {
  stat(options?: { bigint?: boolean }): Promise<BoundedHandleStat>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>
}

export interface SkinFileBigIntStat {
  isFile(): boolean
  isSymbolicLink(): boolean
  readonly size: bigint
  readonly dev: bigint
  readonly ino: bigint
  readonly mtimeNs?: bigint
  readonly ctimeNs?: bigint
}

export interface SkinFileHandleLike extends BoundedReadableHandle {
  stat(options: { bigint: true }): Promise<Pick<SkinFileBigIntStat, 'isFile' | 'size' | 'dev' | 'ino' | 'mtimeNs' | 'ctimeNs'>>
  close(): Promise<void>
}

export interface ReadBoundedSkinFileDeps {
  readonly open?: (path: string, flags: number) => Promise<SkinFileHandleLike>
  readonly lstat?: (path: string, options: { bigint: true }) => Promise<SkinFileBigIntStat>
  readonly realpath?: (path: string) => Promise<string>
  readonly noFollowFlag?: number
}

function sanitizeIdFromFileName(fileName: string): string {
  const stem = basename(fileName, extname(fileName))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return stem ? `local-${stem.slice(0, 56)}` : 'local-theme'
}

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Validate an already-open file handle via `handle.stat()` (rejecting
 * non-regular files or oversized files with zero content allocation) and read
 * in bounded chunks up to `maxBytes + 1` bytes, aborting immediately on growth.
 */
export async function readBoundedHandle(
  handle: BoundedReadableHandle,
  maxBytes: number,
  preValidatedStat?: BoundedHandleStat,
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes limit: ${String(maxBytes)}`)
  }
  const st = preValidatedStat ?? (await handle.stat())
  if (!st.isFile()) {
    throw new Error('Not a regular file')
  }
  const exceedsLimit =
    typeof st.size === 'bigint' ? st.size > BigInt(maxBytes) : st.size > maxBytes
  if (exceedsLimit) {
    throw new Error(`File exceeds ${maxBytes} bytes limit`)
  }

  const chunks: Buffer[] = []
  let totalRead = 0
  while (totalRead <= maxBytes) {
    const toRead = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
    const chunk = Buffer.allocUnsafe(toRead)
    const { bytesRead } = await handle.read(chunk, 0, toRead, null)
    if (bytesRead === 0) break
    totalRead += bytesRead
    if (totalRead > maxBytes) {
      throw new Error(`File exceeds ${maxBytes} bytes limit`)
    }
    chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead))
  }

  return Buffer.concat(chunks, totalRead)
}

/**
 * Safely open and read a local JSON skin file within `realSkinsDir`:
 * - Uses `O_RDONLY | (O_NOFOLLOW ?? 0)` to atomically reject leaf symlinks on POSIX.
 * - Falls back to `lstat` + `realpath` containment validation when `O_NOFOLLOW` is absent.
 * - After opening `fh`, verifies `realpath(dirname(filePath))` (and `realpath(filePath)`
 *   when `O_NOFOLLOW` is absent) remain within `realSkinsDir`, and cross-checks
 *   `fh.stat({ bigint: true })` against `lstat(filePath, { bigint: true })` (`isFile()`,
 *   non-symlink, matching `dev` & `ino`) to defeat TOCTOU symlink replacement.
 * - Rejects oversized / sparse files via `fhStat.size <= BigInt(maxBytes)` before any
 *   content allocation, and aborts chunked reads immediately if the file grows beyond `maxBytes`.
 */
export async function readBoundedSkinFile(
  filePath: string,
  maxBytes: number,
  realSkinsDir: string,
  deps?: ReadBoundedSkinFileDeps,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes limit: ${String(maxBytes)}`)
  }

  const openFn = deps?.open ?? ((p: string, flags: number) => open(p, flags))
  const lstatFn = deps?.lstat ?? ((p: string, opts: { bigint: true }) => lstat(p, opts))
  const realpathFn = deps?.realpath ?? realpath
  const defaultNoFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const noFollowFlag = deps?.noFollowFlag ?? defaultNoFollow

  const parentReal = await realpathFn(dirname(filePath))
  if (!isWithinRealRoot(realSkinsDir, parentReal)) {
    throw new Error('Path escapes skins directory')
  }

  if (noFollowFlag === 0) {
    const preLst = await lstatFn(filePath, { bigint: true })
    if (preLst.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted')
    }
    if (!preLst.isFile()) {
      throw new Error('Not a regular file')
    }
    const realFile = await realpathFn(filePath)
    if (!isWithinRealRoot(realSkinsDir, realFile)) {
      throw new Error('Path escapes skins directory')
    }
  }

  let fh: SkinFileHandleLike
  try {
    fh = await openFn(filePath, fsConstants.O_RDONLY | noFollowFlag)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP') {
      throw new Error('Symbolic links are not permitted')
    }
    throw err
  }

  try {
    const postParentReal = await realpathFn(dirname(filePath))
    if (!isWithinRealRoot(realSkinsDir, postParentReal)) {
      throw new Error('Path escapes skins directory')
    }

    const fhStat = await fh.stat({ bigint: true })
    const postLst = await lstatFn(filePath, { bigint: true })
    if (!fhStat.isFile()) {
      throw new Error('Not a regular file')
    }
    if (postLst.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted')
    }
    if (!postLst.isFile()) {
      throw new Error('Not a regular file')
    }
    if (fhStat.dev !== postLst.dev || fhStat.ino !== postLst.ino) {
      throw new Error('File identity changed during open')
    }
    if (noFollowFlag === 0) {
      const postRealFile = await realpathFn(filePath)
      if (!isWithinRealRoot(realSkinsDir, postRealFile)) {
        throw new Error('Path escapes skins directory')
      }
    }
    if (fhStat.size > BigInt(maxBytes)) {
      throw new Error(`File exceeds ${maxBytes} bytes limit`)
    }

    const buf = await readBoundedHandle(fh, maxBytes, fhStat)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

/**
 * Scan `$DSH_HOME/skins/` (non-recursively for `*.json` files) via streaming
 * `opendir()` with strict candidate & skipped-record caps and validate each
 * color palette strictly field-by-field. Invalid files are never thrown; they
 * are recorded in `skippedFiles` (up to `MAX_SKIPPED_FILES`) for UI disclosure.
 */
export async function scanLocalJsonThemes(
  skinsDir: string,
  options: ScanLocalJsonThemesOptions = {},
): Promise<LocalJsonSkinsScanResult> {
  const maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? MAX_LOCAL_SKIN_CANDIDATES))
  const maxSkippedFiles = Math.max(1, Math.floor(options.maxSkippedFiles ?? MAX_SKIPPED_FILES))
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? MAX_LOCAL_JSON_SKIN_BYTES))

  const root = resolve(skinsDir)
  let realRoot: string
  let dirHandle: Awaited<ReturnType<typeof opendir>>
  try {
    const dirSt = await lstat(root)
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { themes: [], skippedFiles: [], truncated: false, scannedCandidates: 0 }
    }
    realRoot = await realpath(root)
    dirHandle = await opendir(realRoot)
  } catch {
    return { themes: [], skippedFiles: [], truncated: false, scannedCandidates: 0 }
  }

  const themes: LocalJsonTheme[] = []
  const skippedFiles: SkippedSkinFile[] = []
  const seenIds = new Set<string>()
  let scannedCandidates = 0
  let omittedSkippedCount = 0
  let entriesVisited = 0
  let truncated = false

  const recordSkipped = (fileName: string, reason: string): void => {
    if (skippedFiles.length < maxSkippedFiles) {
      skippedFiles.push({ fileName, reason })
    } else {
      truncated = true
      omittedSkippedCount += 1
    }
  }

  try {
    while (true) {
      const dirent = await dirHandle.read()
      if (!dirent) break

      entriesVisited += 1
      if (entriesVisited > MAX_DIR_ENTRIES) {
        truncated = true
        break
      }

      const name = dirent.name
      if (name.startsWith('.')) continue
      if (extname(name).toLowerCase() !== '.json') continue

      if (scannedCandidates >= maxCandidates || themes.length >= MAX_LOCAL_JSON_SKINS) {
        truncated = true
        break
      }
      scannedCandidates += 1

      const fullPath = join(realRoot, name)
      let rawText: string
      try {
        rawText = await readBoundedSkinFile(fullPath, maxBytes, realRoot)
      } catch (err) {
        recordSkipped(name, err instanceof Error ? err.message : 'Unable to read file')
        continue
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawText) as unknown
      } catch {
        recordSkipped(name, 'Invalid JSON syntax')
        continue
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        recordSkipped(name, 'Root JSON value must be an object')
        continue
      }

      const obj = parsed as Record<string, unknown>
      // Support either flat `{ bg, bgElevated, fg, accent }` or nested `{ colors: { ... } }`
      const colorSource =
        obj.colors && typeof obj.colors === 'object' && !Array.isArray(obj.colors)
          ? { appearance: obj.appearance, ...(obj.colors as Record<string, unknown>) }
          : obj

      const validated = validateCorePalette(colorSource)
      if (!validated.ok) {
        recordSkipped(name, validated.error)
        continue
      }

      const tokens = derivePaletteTokens(validated.palette)
      const contrastCheck = validatePaletteContrast(tokens)
      if (!contrastCheck.ok) {
        recordSkipped(name, contrastCheck.error)
        continue
      }

      const candidateId =
        typeof obj.id === 'string' && SKIN_ID_RE.test(obj.id.trim())
          ? obj.id.trim().toLowerCase()
          : sanitizeIdFromFileName(name)
      const id = candidateId.startsWith('local-') ? candidateId : `local-${candidateId}`

      if (seenIds.has(id)) {
        recordSkipped(name, `Duplicate theme id: ${id}`)
        continue
      }
      seenIds.add(id)

      const displayName =
        typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim().slice(0, 64)
          : basename(name, extname(name))

      themes.push({
        id,
        name: displayName,
        fileName: name,
        appearance: validated.palette.appearance,
        bg: validated.palette.bg,
        bgElevated: validated.palette.bgElevated,
        fg: validated.palette.fg,
        accent: validated.palette.accent,
        tokens,
      })
    }
  } finally {
    try {
      await dirHandle.close()
    } catch {
      // ignore close errors
    }
  }

  themes.sort((a, b) => a.fileName.localeCompare(b.fileName))
  skippedFiles.sort((a, b) => a.fileName.localeCompare(b.fileName))

  return {
    themes,
    skippedFiles,
    truncated,
    scannedCandidates,
    ...(omittedSkippedCount > 0 ? { truncatedCount: omittedSkippedCount } : {}),
  }
}

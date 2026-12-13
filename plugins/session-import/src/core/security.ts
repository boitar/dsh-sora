/**
 * Security & read-only guardrails for session scanning and persistence.
 *
 * Enforces:
 * - Path traversal rejection (including null bytes and symlink escapes)
 * - Bounded file reads to mitigate DoS from oversized files
 * - Safe session ID encoding for target directory names
 * - SQLite header verification before read-only database inspection
 * @module @dsh-sora/dsh-session-import/core/security
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, opendir, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024 // 64 MiB
export const DEFAULT_MAX_JSONL_RECORDS = 200_000
export const DEFAULT_WALK_MAX_FILES = 5_000
export const DEFAULT_WALK_DEADLINE_MS = 8_000
export const DEFAULT_WALK_BLACKLIST_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '$recycle.bin',
  'system volume information',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  'perflogs',
  '$windows.~bt',
  '$windows.~ws',
  '.spotlight-v100',
  '.trashes',
  '.fseventsd',
])
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024

/**
 * Case-insensitive environment variable lookup compatible with both Windows
 * `process.env` and plain JS objects passed by unit tests.
 */
export function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!env || !name) return undefined
  if (Object.hasOwn(env, name)) {
    const direct = env[name]
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim()
    }
  }
  const targetLower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === targetLower) {
      const val = env[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim()
      }
    }
  }
  return undefined
}

/**
 * Validate and normalize a user-supplied filesystem path.
 * Strictly rejects:
 * - empty strings or NUL bytes
 * - Win32 device namespace paths (`\\?\...`, `\\.\...`, `//?/...`, `//./...`)
 * - UNC network share paths (`\\server\share`, `//server/share`)
 * - bare or drive-relative Windows drive prefixes (`D:`, `D:foo` — requires `D:\` or `D:/`)
 */
export function normalizeUserPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    throw new SecurityError('INVALID_PATH', 'Path must not be empty')
  }
  // Normalize all forward slashes to backslashes before inspecting Windows UNC,
  // Win32 device namespaces (`\\?\`, `\\.\`, mixed `/\`, `\/?`, `\\?/`), or drive prefixes.
  const normalizedSlashes = trimmed.replace(/\//g, '\\')
  if (/^\\\\[?.](?:\\|$)/.test(normalizedSlashes)) {
    throw new SecurityError('UNSAFE_PATH', `Refusing Win32 device path: ${trimmed}`)
  }
  if (normalizedSlashes.startsWith('\\\\')) {
    throw new SecurityError('UNSAFE_PATH', `Refusing UNC network path: ${trimmed}`)
  }
  if (/^[A-Za-z]:(?!\\)/.test(normalizedSlashes)) {
    throw new SecurityError('UNSAFE_PATH', `Windows drive path must include root separator (e.g. D:\\): ${trimmed}`)
  }
  return trimmed
}

const activePathLocks = new Map<string, Promise<unknown>>()
const heldPathLocks = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * Serialize async critical sections keyed by canonical resource path so
 * concurrent read-modify-write operations never lose messages or index entries.
 *
 * Strictly non-reentrant: if the current async execution chain already holds
 * `lockKey` (detected via `AsyncLocalStorage`), fails fast with an Error rather
 * than deadlocking or allowing `Promise.all` forks inside a held lock to breach
 * mutual exclusion.
 */
export async function withPathLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const held = heldPathLocks.getStore()
  if (held?.has(lockKey)) {
    throw new Error(`Reentrant withPathLock is not allowed for ${lockKey}`)
  }

  const prev = activePathLocks.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((res) => {
    release = res
  })
  const tail = prev.then(() => current, () => current)
  activePathLocks.set(lockKey, tail)

  try {
    await prev.catch(() => {})
    const nextHeld = new Set<string>(held)
    nextHeld.add(lockKey)
    return await heldPathLocks.run(nextHeld, fn)
  } finally {
    release()
    if (activePathLocks.get(lockKey) === tail) {
      activePathLocks.delete(lockKey)
    }
  }
}

/**
 * Decompress a Zstandard buffer with a strict output-byte cap (`maxOutputLength`)
 * to defend against high-ratio zstd decompression bombs.
 */
export function decompressZstdBounded(
  rawBytes: Buffer,
  maxOutputBytes: number = DEFAULT_MAX_FILE_BYTES,
): Buffer {
  try {
    const out = Buffer.from(zstdDecompressSync(rawBytes, { maxOutputLength: maxOutputBytes }))
    if (out.length > maxOutputBytes) {
      throw new SecurityError(
        'ZSTD_BOMB_LIMIT',
        `Decompressed zstd stream exceeds safety limit (${out.length} > ${maxOutputBytes} bytes)`,
      )
    }
    return out
  } catch (err) {
    if (err instanceof SecurityError) throw err
    const code = (err as { code?: string })?.code
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'ERR_MEMORY_ALLOCATION_FAILED') {
      throw new SecurityError(
        'ZSTD_BOMB_LIMIT',
        `Zstd payload exceeded maximum decompressed size limit (${maxOutputBytes} bytes)`,
      )
    }
    throw err
  }
}

/**
 * Ensure `rootDir` and every path component down to `targetFilePath` are real
 * non-symlink directories/files, creating missing intermediate directories safely
 * and verifying `realpath(dirname(targetFilePath))` stays strictly under `realpath(rootDir)`.
 */
export async function ensureSafeWriteTarget(rootDir: string, targetFilePath: string): Promise<string> {
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(targetFilePath)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SecurityError('PATH_TRAVERSAL', `Refusing write target outside root: ${targetFilePath}`)
  }

  // Ensure rootDir itself is not a symlink; create if missing.
  try {
    const rootLst = await lstat(resolvedRoot)
    if (rootLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink write root: ${resolvedRoot}`)
    }
    if (!rootLst.isDirectory()) {
      throw new SecurityError('NOT_A_DIRECTORY', `Write root is not a directory: ${resolvedRoot}`)
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      await mkdir(resolvedRoot, { recursive: true })
    } else {
      throw err
    }
  }

  const realRoot = await realpath(resolvedRoot)
  const relDir = relative(resolvedRoot, dirname(resolvedTarget))
  const parts = relDir === '' || relDir === '.' ? [] : relDir.split(sep).filter(Boolean)

  let cursor = realRoot
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new SecurityError('PATH_TRAVERSAL', `Unsafe path segment in write target: ${targetFilePath}`)
    }
    cursor = join(cursor, part)
    try {
      const lst = await lstat(cursor)
      if (lst.isSymbolicLink()) {
        throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink directory in write path: ${cursor}`)
      }
      if (!lst.isDirectory()) {
        throw new SecurityError('NOT_A_DIRECTORY', `Expected directory in write path: ${cursor}`)
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await mkdir(cursor)
      } else {
        throw err
      }
    }
  }

  const realTargetDir = await realpath(cursor)
  const verifiedRelDir = relative(realRoot, realTargetDir)
  if (verifiedRelDir.startsWith('..') || isAbsolute(verifiedRelDir)) {
    throw new SecurityError('SYMLINK_ESCAPE', `Write directory escaped root: ${realTargetDir}`)
  }

  const finalTarget = join(realTargetDir, resolvedTarget.slice(dirname(resolvedTarget).length + 1))
  try {
    const fileLst = await lstat(finalTarget)
    if (fileLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink target file: ${finalTarget}`)
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }

  return finalTarget
}

export class SecurityError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SecurityError'
    this.code = code
  }
}

async function assertSafeSubpathInternal(
  rootDir: string,
  candidatePath: string,
): Promise<{ readonly safePath: string; readonly realRoot: string }> {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }
  if (typeof rootDir !== 'string' || rootDir.length === 0 || rootDir.includes('\0')) {
    throw new SecurityError('INVALID_ROOT', 'Root directory must be a non-empty string without NUL bytes')
  }

  const resolvedRoot = resolve(rootDir)
  const resolvedCandidate = resolve(resolvedRoot, candidatePath)

  // Always compare canonical realpaths so OS temp symlinks (e.g. /var -> /private/var on macOS)
  // are handled accurately while still blocking both lexical traversal and symlink escapes.
  let realRoot: string
  try {
    realRoot = await realpath(resolvedRoot)
  } catch {
    realRoot = resolvedRoot
  }

  // If the candidate doesn't exist yet or is outside lexically, check realpath when present.
  let realCandidate: string
  try {
    realCandidate = await realpath(resolvedCandidate)
  } catch {
    const lexRel = relative(resolvedRoot, resolvedCandidate)
    if (lexRel.startsWith('..') || isAbsolute(lexRel)) {
      throw new SecurityError('PATH_TRAVERSAL', `Refusing path outside allowed root: ${candidatePath}`)
    }
    throw new SecurityError('NOT_FOUND', `Path does not exist: ${candidatePath}`)
  }

  const realRel = relative(realRoot, realCandidate)
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    const lexRel = relative(resolvedRoot, resolvedCandidate)
    const code = (lexRel.startsWith('..') || isAbsolute(lexRel)) ? 'PATH_TRAVERSAL' : 'SYMLINK_ESCAPE'
    throw new SecurityError(code, `Refusing path resolving outside allowed root: ${candidatePath}`)
  }

  return { safePath: realCandidate, realRoot }
}

/** Reject paths containing NUL bytes or traversal segments when resolved against rootDir. */
export async function assertSafeSubpath(rootDir: string, candidatePath: string): Promise<string> {
  return (await assertSafeSubpathInternal(rootDir, candidatePath)).safePath
}

/** Validate a user-supplied custom scan root (no NUL/UNC/device/bare-drive paths, must be an existing directory). */
export async function assertSafeScanRoot(dirPath: string): Promise<string> {
  let cleaned: string
  try {
    cleaned = normalizeUserPath(dirPath)
  } catch (err) {
    if (err instanceof SecurityError && err.code === 'UNSAFE_PATH') {
      throw err
    }
    throw new SecurityError('INVALID_SCAN_ROOT', err instanceof Error ? err.message : 'Scan directory path is invalid')
  }
  const normalized = resolve(cleaned)
  const st = await stat(normalized)
  if (!st.isDirectory()) {
    throw new SecurityError('NOT_A_DIRECTORY', `Scan path is not a directory: ${normalized}`)
  }
  return await realpath(normalized)
}

/** Validate and encode a session ID into a safe single directory component. */
export function sanitizeSessionDirName(sessionId: string): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.includes('\0')) {
    throw new SecurityError('INVALID_SESSION_ID', 'Session ID must be a non-empty string')
  }
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
    throw new SecurityError('UNSAFE_SESSION_ID', `Refusing unsafe session ID: ${sessionId}`)
  }
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    throw new SecurityError('UNSAFE_SESSION_ID', `Session ID reduces to unsafe name: ${sessionId}`)
  }
  return cleaned.slice(0, 128)
}

export interface ExpectedFileIdentity {
  readonly dev: bigint
  readonly ino: bigint
}

/**
 * Read a file in strict read-only mode while eliminating symlink TOCTOU and
 * enforcing a hard byte limit on the already-opened file handle.
 */
export async function readFileBounded(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES,
  allowedRoot?: string,
  expectedIdentity?: ExpectedFileIdentity,
): Promise<Buffer> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new SecurityError('INVALID_LIMIT', `Invalid maxBytes limit: ${String(maxBytes)}`)
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }

  let safePath: string
  let realRoot: string | null = null
  if (allowedRoot) {
    const checked = await assertSafeSubpathInternal(allowedRoot, filePath)
    safePath = checked.safePath
    realRoot = checked.realRoot
  } else {
    safePath = resolve(filePath)
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  if (noFollowFlag === 0) {
    const preLst = await lstat(safePath)
    if (preLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    if (!preLst.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(safePath, fsConstants.O_RDONLY | noFollowFlag)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP') {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    throw err
  }

  try {
    const st = await fh.stat({ bigint: true })
    if (!st.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }

    if (realRoot !== null) {
      const realParent = await realpath(dirname(safePath))
      const parentRel = relative(realRoot, realParent)
      if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
        throw new SecurityError('SYMLINK_ESCAPE', `File parent directory escaped allowed root: ${safePath}`)
      }
    }

    const postLst = await lstat(safePath, { bigint: true })
    if (postLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    if (postLst.dev !== st.dev || postLst.ino !== st.ino) {
      throw new SecurityError('SYMLINK_ESCAPE', `File identity changed during open: ${safePath}`)
    }
    if (expectedIdentity && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)) {
      throw new SecurityError(
        'SOURCE_IDENTITY_CHANGED',
        `Source file identity changed since scan (rescan required): ${safePath}`,
      )
    }

    if (st.size > BigInt(maxBytes)) {
      throw new SecurityError(
        'FILE_TOO_LARGE',
        `File exceeds safety size limit (${st.size.toString()} > ${maxBytes} bytes): ${safePath}`,
      )
    }

    const chunks: Buffer[] = []
    let totalRead = 0
    while (totalRead <= maxBytes) {
      const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
      const chunk = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await fh.read(chunk, 0, toRead, null)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > maxBytes) {
        throw new SecurityError(
          'FILE_TOO_LARGE',
          `File exceeds safety size limit (>${maxBytes} bytes): ${safePath}`,
        )
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead))
    }
    return Buffer.concat(chunks, totalRead)
  } finally {
    await fh.close()
  }
}

export const DEFAULT_FULL_READ_THRESHOLD_BYTES = 128 * 1024 // 128 KiB
export const DEFAULT_WINDOW_HEAD_BYTES = 64 * 1024 // 64 KiB
export const DEFAULT_WINDOW_TAIL_BYTES = 64 * 1024 // 64 KiB

export interface PreStatIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly parentDev?: bigint
  readonly parentIno?: bigint
}

export interface WindowedFileReadOptions {
  readonly maxBytes?: number
  readonly fullReadThresholdBytes?: number
  readonly headBytes?: number
  readonly tailBytes?: number
  readonly allowedRoot?: string
  readonly verifiedRealRoot?: string
  readonly verifiedRealDirs?: Set<string>
  readonly preStat?: PreStatIdentity
  /** Optional streaming callback for large files (> fullReadThresholdBytes); receives chunks without retaining full file. */
  readonly onStreamChunk?: (chunk: Buffer) => void
  /** When true and file exceeds `fullReadThresholdBytes`, perform a single sequential streaming pass without extra head/tail reads. */
  readonly streamOnly?: boolean
}

export type WindowedFileReadResult =
  | {
      readonly mode: 'full'
      readonly buffer: Buffer
      readonly size: number
      readonly mtimeMs: number
      readonly mtimeNs: bigint
      readonly ctimeNs: bigint
      readonly dev: bigint
      readonly ino: bigint
    }
  | {
      readonly mode: 'windowed'
      readonly head: Buffer
      readonly tail: Buffer
      readonly size: number
      readonly mtimeMs: number
      readonly mtimeNs: bigint
      readonly ctimeNs: bigint
      readonly dev: bigint
      readonly ino: bigint
    }
  | {
      readonly mode: 'streamed'
      readonly size: number
      readonly mtimeMs: number
      readonly mtimeNs: bigint
      readonly ctimeNs: bigint
      readonly dev: bigint
      readonly ino: bigint
    }

/**
 * Safely read a file using `O_NOFOLLOW` + `bigint (dev, ino)` verification,
 * reading small files (`<= fullReadThresholdBytes`) in one shot and large files
 * via bounded head/tail windows (with optional constant-memory chunk streaming).
 * Reuses coordinator-verified real directory caches to eliminate redundant `realpath` syscalls.
 */
export async function readFileWindowedBounded(
  filePath: string,
  options: WindowedFileReadOptions = {},
): Promise<WindowedFileReadResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new SecurityError('INVALID_LIMIT', `Invalid maxBytes limit: ${String(maxBytes)}`)
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }

  const fullThreshold = Math.min(
    maxBytes,
    Math.max(1024, options.fullReadThresholdBytes ?? DEFAULT_FULL_READ_THRESHOLD_BYTES),
  )
  const headBytes = Math.max(4096, options.headBytes ?? DEFAULT_WINDOW_HEAD_BYTES)
  const tailBytes = Math.max(4096, options.tailBytes ?? DEFAULT_WINDOW_TAIL_BYTES)

  let safePath: string
  let realRoot: string | null = options.verifiedRealRoot ?? null
  const parentDir = dirname(resolve(filePath))

  if (options.allowedRoot) {
    if (
      realRoot !== null
      && options.verifiedRealDirs?.has(parentDir)
      && options.preStat?.parentDev !== undefined
      && options.preStat?.parentIno !== undefined
    ) {
      safePath = resolve(filePath)
      const lexRel = relative(realRoot, safePath)
      if (lexRel.startsWith('..') || isAbsolute(lexRel)) {
        throw new SecurityError('PATH_TRAVERSAL', `Refusing path outside allowed root: ${filePath}`)
      }
    } else {
      const checked = await assertSafeSubpathInternal(options.allowedRoot, filePath)
      safePath = checked.safePath
      realRoot = checked.realRoot
      const realParent = dirname(safePath)
      const parentRel = relative(realRoot, realParent)
      if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
        throw new SecurityError('SYMLINK_ESCAPE', `File parent directory escaped allowed root: ${safePath}`)
      }
      options.verifiedRealDirs?.add(realParent)
    }
  } else {
    safePath = resolve(filePath)
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  if (noFollowFlag === 0 && !options.preStat) {
    const preLst = await lstat(safePath)
    if (preLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    if (!preLst.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(safePath, fsConstants.O_RDONLY | noFollowFlag)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP') {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    throw err
  }

  try {
    const st = await fh.stat({ bigint: true })
    if (!st.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }

    if (realRoot !== null) {
      const safeParent = dirname(safePath)
      const trustedByWalkIdentity =
        noFollowFlag !== 0
        && options.preStat !== undefined
        && options.preStat.dev === st.dev
        && options.preStat.ino === st.ino
        && options.verifiedRealDirs?.has(safeParent)
      if (!trustedByWalkIdentity) {
        const parentLst = await lstat(safeParent, { bigint: true })
        if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
          throw new SecurityError('SYMLINK_ESCAPE', `File parent directory is not a real directory: ${safePath}`)
        }
        const realParent = await realpath(safeParent)
        const parentRel = relative(realRoot, realParent)
        if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
          throw new SecurityError('SYMLINK_ESCAPE', `File parent directory escaped allowed root: ${safePath}`)
        }
      }
    }

    if (options.preStat && noFollowFlag !== 0) {
      if (options.preStat.dev !== st.dev || options.preStat.ino !== st.ino) {
        throw new SecurityError('SYMLINK_ESCAPE', `File identity changed during open: ${safePath}`)
      }
    } else {
      const postLst = await lstat(safePath, { bigint: true })
      if (postLst.isSymbolicLink()) {
        throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
      }
      if (postLst.dev !== st.dev || postLst.ino !== st.ino) {
        throw new SecurityError('SYMLINK_ESCAPE', `File identity changed during open: ${safePath}`)
      }
    }

    if (st.size > BigInt(maxBytes)) {
      throw new SecurityError(
        'FILE_TOO_LARGE',
        `File exceeds safety size limit (${st.size.toString()} > ${maxBytes} bytes): ${safePath}`,
      )
    }

    const sizeNum = Number(st.size)
    const mtimeMs = Number(st.mtimeMs)
    const mtimeNs = st.mtimeNs
    const ctimeNs = st.ctimeNs

    if (sizeNum <= fullThreshold) {
      const targetLen = Math.min(maxBytes + 1, sizeNum + 1)
      const buf = Buffer.allocUnsafe(targetLen)
      let totalRead = 0
      while (totalRead < targetLen) {
        const { bytesRead } = await fh.read(buf, totalRead, targetLen - totalRead, totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
        if (totalRead > maxBytes) {
          throw new SecurityError(
            'FILE_TOO_LARGE',
            `File exceeds safety size limit (>${maxBytes} bytes): ${safePath}`,
          )
        }
      }
      // If file grew slightly beyond initial stat but <= maxBytes, read remaining safely.
      if (totalRead === targetLen && totalRead <= maxBytes) {
        const chunks: Buffer[] = [buf]
        while (totalRead <= maxBytes) {
          const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
          const extra = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await fh.read(extra, 0, toRead, totalRead)
          if (bytesRead === 0) break
          totalRead += bytesRead
          if (totalRead > maxBytes) {
            throw new SecurityError(
              'FILE_TOO_LARGE',
              `File exceeds safety size limit (>${maxBytes} bytes): ${safePath}`,
            )
          }
          chunks.push(bytesRead === toRead ? extra : extra.subarray(0, bytesRead))
        }
        return {
          mode: 'full',
          buffer: Buffer.concat(chunks, totalRead),
          size: totalRead,
          mtimeMs,
          mtimeNs,
          ctimeNs,
          dev: st.dev,
          ino: st.ino,
        }
      }
      return {
        mode: 'full',
        buffer: totalRead === buf.length ? buf : buf.subarray(0, totalRead),
        size: totalRead,
        mtimeMs,
        mtimeNs,
        ctimeNs,
        dev: st.dev,
        ino: st.ino,
      }
    }

    if (options.streamOnly && options.onStreamChunk) {
      const scratch = Buffer.allocUnsafe(BOUNDED_READ_CHUNK_BYTES)
      let totalRead = 0
      while (totalRead <= maxBytes) {
        const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
        const { bytesRead } = await fh.read(scratch, 0, toRead, totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
        if (totalRead > maxBytes) {
          throw new SecurityError(
            'FILE_TOO_LARGE',
            `File exceeds safety size limit (>${maxBytes} bytes): ${safePath}`,
          )
        }
        options.onStreamChunk(bytesRead === scratch.length ? scratch : scratch.subarray(0, bytesRead))
      }
      return {
        mode: 'streamed',
        size: totalRead,
        mtimeMs,
        mtimeNs,
        ctimeNs,
        dev: st.dev,
        ino: st.ino,
      }
    }

    // Windowed read for large files (> fullThreshold)
    const headLen = Math.min(headBytes, sizeNum)
    const headBuf = Buffer.allocUnsafe(headLen)
    let headRead = 0
    while (headRead < headLen) {
      const { bytesRead } = await fh.read(headBuf, headRead, headLen - headRead, headRead)
      if (bytesRead === 0) break
      headRead += bytesRead
    }
    const head = headRead === headBuf.length ? headBuf : headBuf.subarray(0, headRead)

    const tailLen = Math.min(tailBytes, sizeNum)
    const tailPos = Math.max(0, sizeNum - tailLen)
    const tailBuf = Buffer.allocUnsafe(tailLen)
    let tailRead = 0
    while (tailRead < tailLen) {
      const { bytesRead } = await fh.read(tailBuf, tailRead, tailLen - tailRead, tailPos + tailRead)
      if (bytesRead === 0) break
      tailRead += bytesRead
    }
    const tail = tailRead === tailBuf.length ? tailBuf : tailBuf.subarray(0, tailRead)

    if (options.onStreamChunk) {
      options.onStreamChunk(head)
      if (sizeNum > headRead) {
        const scratch = Buffer.allocUnsafe(BOUNDED_READ_CHUNK_BYTES)
        let offset = headRead
        while (offset < sizeNum) {
          const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, sizeNum - offset)
          const { bytesRead } = await fh.read(scratch, 0, toRead, offset)
          if (bytesRead === 0) break
          options.onStreamChunk(bytesRead === scratch.length ? scratch : scratch.subarray(0, bytesRead))
          offset += bytesRead
        }
      }
    }

    return {
      mode: 'windowed',
      head,
      tail,
      size: sizeNum,
      mtimeMs,
      mtimeNs,
      ctimeNs,
      dev: st.dev,
      ino: st.ino,
    }
  } finally {
    await fh.close()
  }
}

export interface VerifiedSqliteFile {
  readonly safePath: string
  readonly realRoot: string | null
  readonly size: number
  readonly mtimeMs: number
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly dev: bigint
  readonly ino: bigint
  readonly sidecarSignature: string
}

async function inspectSqliteSidecarFile(
  sidecarPath: string,
  realRoot: string | null,
  hashContent: boolean,
): Promise<string> {
  let lst
  try {
    lst = await lstat(sidecarPath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing'
    throw err
  }
  if (lst.isSymbolicLink()) {
    throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink SQLite sidecar file: ${sidecarPath}`)
  }
  if (!lst.isFile()) {
    throw new SecurityError('NOT_A_FILE', `SQLite sidecar is not a regular file: ${sidecarPath}`)
  }
  if (realRoot !== null) {
    const realSidecar = await realpath(sidecarPath)
    const rel = relative(realRoot, realSidecar)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new SecurityError('SYMLINK_ESCAPE', `SQLite sidecar escaped allowed root: ${sidecarPath}`)
    }
  }
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  let contentTag = ''
  if (hashContent) {
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(sidecarPath, fsConstants.O_RDONLY | noFollowFlag)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink SQLite sidecar file: ${sidecarPath}`)
      }
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing'
      throw err
    }
    try {
      const fstat = await fh.stat({ bigint: true })
      if (!fstat.isFile()) {
        throw new SecurityError('NOT_A_FILE', `SQLite sidecar is not a regular file: ${sidecarPath}`)
      }
      const postLst = await lstat(sidecarPath, { bigint: true })
      if (postLst.isSymbolicLink() || postLst.dev !== fstat.dev || postLst.ino !== fstat.ino) {
        throw new SecurityError('SYMLINK_ESCAPE', `SQLite sidecar identity changed during open: ${sidecarPath}`)
      }
      const sizeNum = Number(fstat.size)
      const hash = createHash('sha256')
      hash.update(`${sizeNum}:`)
      const maxFullHash = 4 * 1024 * 1024
      if (sizeNum <= maxFullHash) {
        const scratch = Buffer.allocUnsafe(Math.min(BOUNDED_READ_CHUNK_BYTES, Math.max(1, sizeNum)))
        let pos = 0
        while (pos < sizeNum) {
          const toRead = Math.min(scratch.length, sizeNum - pos)
          const { bytesRead } = await fh.read(scratch, 0, toRead, pos)
          if (bytesRead === 0) break
          hash.update(bytesRead === scratch.length ? scratch : scratch.subarray(0, bytesRead))
          pos += bytesRead
        }
      } else {
        const sampleLen = 64 * 1024
        const head = Buffer.allocUnsafe(sampleLen)
        const { bytesRead: hRead } = await fh.read(head, 0, sampleLen, 0)
        hash.update(head.subarray(0, hRead))
        const tail = Buffer.allocUnsafe(sampleLen)
        const { bytesRead: tRead } = await fh.read(tail, 0, sampleLen, Math.max(0, sizeNum - sampleLen))
        hash.update(tail.subarray(0, tRead))
      }
      contentTag = `:${hash.digest('hex')}`
    } finally {
      await fh.close()
    }
  }
  return `present:${lst.dev.toString()}:${lst.ino.toString()}:${lst.size.toString()}:${lst.mtimeNs.toString()}:${lst.ctimeNs.toString()}${contentTag}`
}

/**
 * Inspect SQLite `-wal` and `-shm` sidecar metadata without opening the main DB,
 * rejecting any symlink sidecars and returning a deterministic cache signature so
 * active WAL commits immediately invalidate cached scan summaries.
 */
export async function statSqliteSidecarSignature(
  dbPath: string,
  allowedRoot?: string,
): Promise<string> {
  const realRoot = allowedRoot ? await realpath(resolve(allowedRoot)) : null
  const walSig = await inspectSqliteSidecarFile(`${dbPath}-wal`, realRoot, true)
  const shmSig = await inspectSqliteSidecarFile(`${dbPath}-shm`, realRoot, false)
  return `wal(${walSig})|shm(${shmSig})`
}

/**
 * Strictly validate a SQLite database file and its `-wal`/`-shm` sidecars prior
 * to opening via `DatabaseSync`: enforces `allowedRoot` containment, `O_NOFOLLOW`,
 * `fstat` vs `lstat` `(dev, ino)` match, SQLite 3 magic header, size limit, and
 * optional `(dev, ino)` identity binding against the initial scan.
 */
export async function verifySqliteFileForRead(
  filePath: string,
  options: {
    readonly allowedRoot?: string
    readonly expectedIdentity?: ExpectedFileIdentity
    readonly maxBytes?: number
    readonly precomputedSidecarSignature?: string
  } = {},
): Promise<VerifiedSqliteFile> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES * 8
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'SQLite path must be a non-empty string without NUL bytes')
  }

  let safePath: string
  let realRoot: string | null = null
  if (options.allowedRoot) {
    const checked = await assertSafeSubpathInternal(options.allowedRoot, filePath)
    safePath = checked.safePath
    realRoot = checked.realRoot
  } else {
    safePath = resolve(filePath)
  }

  const preLst = await lstat(safePath, { bigint: true })
  if (preLst.isSymbolicLink()) {
    throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink SQLite file: ${safePath}`)
  }
  if (!preLst.isFile()) {
    throw new SecurityError('NOT_A_FILE', `Expected regular SQLite file: ${safePath}`)
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(safePath, fsConstants.O_RDONLY | noFollowFlag)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink SQLite file: ${safePath}`)
    }
    throw err
  }

  try {
    const st = await fh.stat({ bigint: true })
    if (!st.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular SQLite file: ${safePath}`)
    }
    if (st.size < BigInt(SQLITE_MAGIC.length) || st.size > BigInt(maxBytes)) {
      throw new SecurityError(
        'INVALID_SQLITE',
        `SQLite file size out of allowed bounds (${st.size.toString()} bytes): ${safePath}`,
      )
    }

    if (realRoot !== null) {
      const realParent = await realpath(dirname(safePath))
      const parentRel = relative(realRoot, realParent)
      if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
        throw new SecurityError('SYMLINK_ESCAPE', `SQLite parent directory escaped allowed root: ${safePath}`)
      }
      const realFile = await realpath(safePath)
      const fileRel = relative(realRoot, realFile)
      if (fileRel.startsWith('..') || isAbsolute(fileRel)) {
        throw new SecurityError('SYMLINK_ESCAPE', `SQLite file escaped allowed root: ${safePath}`)
      }
    }

    const postLst = await lstat(safePath, { bigint: true })
    if (postLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink SQLite file: ${safePath}`)
    }
    if (postLst.dev !== st.dev || postLst.ino !== st.ino) {
      throw new SecurityError('SYMLINK_ESCAPE', `SQLite file identity changed during open: ${safePath}`)
    }

    if (
      options.expectedIdentity
      && (st.dev !== options.expectedIdentity.dev || st.ino !== options.expectedIdentity.ino)
    ) {
      throw new SecurityError(
        'SOURCE_IDENTITY_CHANGED',
        `SQLite database identity changed since scan (rescan required): ${safePath}`,
      )
    }

    const header = Buffer.alloc(SQLITE_MAGIC.length)
    const { bytesRead } = await fh.read(header, 0, SQLITE_MAGIC.length, 0)
    if (bytesRead !== SQLITE_MAGIC.length || !header.equals(SQLITE_MAGIC)) {
      throw new SecurityError('INVALID_SQLITE', `File does not have a valid SQLite 3 header: ${safePath}`)
    }

    const sidecarSignature = options.precomputedSidecarSignature
      ?? await statSqliteSidecarSignature(safePath, realRoot ?? undefined)

    return {
      safePath,
      realRoot,
      size: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      dev: st.dev,
      ino: st.ino,
      sidecarSignature,
    }
  } finally {
    await fh.close()
  }
}

/** Check whether a path is an existing regular file with a valid SQLite 3 magic header. */
export async function isValidSqliteFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES * 8,
  allowedRoot?: string,
): Promise<boolean> {
  try {
    await verifySqliteFileForRead(filePath, { maxBytes, ...(allowedRoot ? { allowedRoot } : {}) })
    return true
  } catch {
    return false
  }
}

export interface WalkFilesOptions {
  readonly maxDepth?: number
  readonly maxFiles?: number
  readonly deadlineMs?: number
  readonly blacklistDirs?: ReadonlySet<string>
  readonly signal?: AbortSignal
  /** Test-only hook invoked after directory enumeration finishes and before batch `lstat`. */
  readonly onBeforeBatchStat?: () => void | Promise<void>
}

export interface WalkFilesResult {
  readonly files: string[]
  readonly truncated: boolean
}

export interface SharedWalkedFile {
  readonly path: string
  readonly rootDir: string
  readonly authorizedRoot: string
  readonly name: string
  readonly size: number
  readonly mtimeMs: number
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly dev: bigint
  readonly ino: bigint
  readonly parentDev: bigint
  readonly parentIno: bigint
}

export interface SharedWalkResult {
  readonly realRoot: string
  readonly files: SharedWalkedFile[]
  readonly verifiedRealDirs: Set<string>
  readonly truncated: boolean
}

function isBlacklistedDirectory(
  dirName: string,
  fullPath: string,
  blacklist: ReadonlySet<string>,
): boolean {
  const lowerName = dirName.toLowerCase()
  if (blacklist.has(lowerName)) return true
  const normalizedFwd = fullPath.replace(/\\/g, '/').toLowerCase()
  if (normalizedFwd.endsWith('/appdata/local/temp')) return true
  return false
}

/**
 * Recursively walk files under `rootDir` without ever following symlinks,
 * skipping known OS/dependency noise directories and enforcing hard file-count
 * and wall-clock budgets so scanning broad roots cannot hang.
 */
export async function walkFilesSafelyWithMeta(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  options: WalkFilesOptions = {},
): Promise<WalkFilesResult> {
  let realRoot: string
  try {
    realRoot = await assertSafeScanRoot(rootDir)
  } catch {
    return { files: [], truncated: false }
  }

  const maxDepth = options.maxDepth ?? 8
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_WALK_MAX_FILES)
  const deadlineMs = Math.max(1, options.deadlineMs ?? DEFAULT_WALK_DEADLINE_MS)
  const blacklist = options.blacklistDirs ?? DEFAULT_WALK_BLACKLIST_DIRS
  const deadline = Date.now() + deadlineMs

  const results: string[] = []
  const visitedDirs = new Set<string>()
  let truncated = false
  let inspectedEntries = 0

  async function visit(dir: string, depth: number): Promise<void> {
    if (truncated || depth > maxDepth || options.signal?.aborted) return
    if (Date.now() >= deadline || results.length >= maxFiles) {
      truncated = true
      return
    }
    if (visitedDirs.has(dir)) return
    visitedDirs.add(dir)

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (options.signal?.aborted) return
      inspectedEntries += 1
      if ((inspectedEntries & 31) === 0 && Date.now() >= deadline) {
        truncated = true
        return
      }
      if (results.length >= maxFiles) {
        truncated = true
        return
      }
      if (entry.name.includes('\0')) continue
      // Fast dirent symlink skip without extra lstat syscall
      if (entry.isSymbolicLink()) continue

      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (isBlacklistedDirectory(entry.name, fullPath, blacklist)) {
          continue
        }
        await visit(fullPath, depth + 1)
        if (truncated || options.signal?.aborted) return
        continue
      }
      if (entry.isFile()) {
        if (predicate(fullPath, entry.name)) {
          results.push(fullPath)
          if (results.length >= maxFiles) {
            truncated = true
            return
          }
        }
        continue
      }

      // Fallback when filesystem returns DT_UNKNOWN
      let lst
      try {
        lst = await lstat(fullPath)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) {
        continue
      }
      if (lst.isDirectory()) {
        if (isBlacklistedDirectory(entry.name, fullPath, blacklist)) {
          continue
        }
        await visit(fullPath, depth + 1)
        if (truncated || options.signal?.aborted) return
      } else if (lst.isFile() && predicate(fullPath, entry.name)) {
        results.push(fullPath)
        if (results.length >= maxFiles) {
          truncated = true
          return
        }
      }
    }
  }

  await visit(realRoot, 0)
  return { files: results.sort(), truncated }
}

/**
 * Single-pass shared directory traversal for the multi-source scan coordinator.
 * Uses `dirent` to avoid `lstat` on non-candidate files and symlinks, collects
 * `bigint` `lstat` metadata in bounded parallel batches ONLY for matching candidate
 * files, and tracks verified non-symlink real directories under `realRoot`.
 */
export async function walkDirectoryTreeShared(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  options: WalkFilesOptions = {},
): Promise<SharedWalkResult> {
  let realRoot: string
  try {
    realRoot = await assertSafeScanRoot(rootDir)
  } catch {
    return { realRoot: resolve(rootDir), files: [], verifiedRealDirs: new Set(), truncated: false }
  }

  const maxDepth = options.maxDepth ?? 8
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_WALK_MAX_FILES)
  const deadlineMs = Math.max(1, options.deadlineMs ?? DEFAULT_WALK_DEADLINE_MS)
  const blacklist = options.blacklistDirs ?? DEFAULT_WALK_BLACKLIST_DIRS
  const deadline = Date.now() + deadlineMs

  const candidates: Array<{
    readonly path: string
    readonly name: string
    readonly parentDir: string
    readonly parentDev: bigint
    readonly parentIno: bigint
  }> = []
  const verifiedRealDirs = new Set<string>()
  const verifiedDirIdentity = new Map<string, { readonly dev: bigint; readonly ino: bigint }>()
  const visitedDirs = new Set<string>()
  let truncated = false
  let inspectedEntries = 0

  async function verifyDirectoryBounded(dir: string): Promise<{ readonly dev: bigint; readonly ino: bigint } | undefined> {
    try {
      const lst = await lstat(dir, { bigint: true })
      if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined

      const realDir = await realpath(dir)
      const rel = relative(realRoot, realDir)
      if (rel.startsWith('..') || isAbsolute(rel)) return undefined
      if (realDir !== dir) return undefined

      return { dev: lst.dev, ino: lst.ino }
    } catch {
      return undefined
    }
  }

  async function visit(dir: string, depth: number): Promise<void> {
    if (truncated || depth > maxDepth || options.signal?.aborted) return
    if (Date.now() >= deadline || candidates.length >= maxFiles) {
      truncated = true
      return
    }
    if (visitedDirs.has(dir)) return
    visitedDirs.add(dir)

    const subdirs: string[] = []
    let dirHandle: Awaited<ReturnType<typeof opendir>> | undefined
    try {
      // Pin a kernel directory stream (`DIR*`) for enumeration, then verify
      // realpath containment and non-symlink identity BEFORE recording into
      // `verifiedRealDirs` or trusting any enumerated entry.
      dirHandle = await opendir(dir, { bufferSize: 512 })
      const dirId = await verifyDirectoryBounded(dir)
      if (!dirId) {
        return
      }
      verifiedRealDirs.add(dir)
      verifiedDirIdentity.set(dir, dirId)

      while (true) {
        const entry = dirHandle.readSync()
        if (!entry) break
        if (options.signal?.aborted) return
        inspectedEntries += 1
        if ((inspectedEntries & 31) === 0 && Date.now() >= deadline) {
          truncated = true
          return
        }
        if (candidates.length >= maxFiles) {
          truncated = true
          return
        }
        if (entry.name.includes('\0')) continue
        if (entry.isSymbolicLink()) continue

        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!isBlacklistedDirectory(entry.name, fullPath, blacklist)) {
            subdirs.push(fullPath)
          }
          continue
        }
        if (entry.isFile()) {
          if (predicate(fullPath, entry.name)) {
            candidates.push({
              path: fullPath,
              name: entry.name,
              parentDir: dir,
              parentDev: dirId.dev,
              parentIno: dirId.ino,
            })
            if (candidates.length >= maxFiles) {
              truncated = true
              return
            }
          }
          continue
        }

        // DT_UNKNOWN fallback
        let lst
        try {
          lst = await lstat(fullPath)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue
        if (lst.isDirectory()) {
          if (!isBlacklistedDirectory(entry.name, fullPath, blacklist)) {
            subdirs.push(fullPath)
          }
        } else if (lst.isFile() && predicate(fullPath, entry.name)) {
          candidates.push({
            path: fullPath,
            name: entry.name,
            parentDir: dir,
            parentDev: dirId.dev,
            parentIno: dirId.ino,
          })
          if (candidates.length >= maxFiles) {
            truncated = true
            return
          }
        }
      }
    } catch {
      return
    } finally {
      if (dirHandle) {
        try {
          await dirHandle.close()
        } catch {
          // Already closed by async iterator termination
        }
      }
    }

    for (const sub of subdirs) {
      await visit(sub, depth + 1)
      if (truncated || options.signal?.aborted) return
    }
  }

  await visit(realRoot, 0)

  if (options.signal?.aborted || candidates.length === 0) {
    return { realRoot, files: [], verifiedRealDirs, truncated }
  }

  if (options.onBeforeBatchStat) {
    await options.onBeforeBatchStat()
  }

  // Re-verify every unique parent directory BEFORE batch `lstat` so a parent
  // directory swapped to an external symlink between enumeration and `lstat`
  // cannot leak files outside `realRoot`.
  const uniqueParentSet = new Set<string>()
  for (let i = 0; i < candidates.length; i += 1) {
    uniqueParentSet.add(candidates[i]!.parentDir)
  }
  const uniqueParentDirs = [...uniqueParentSet]
  const validParentsPre = new Set<string>()
  const revalidateParentDirs = async (targetSet: Set<string>): Promise<void> => {
    await Promise.all(
      uniqueParentDirs.map(async (pDir) => {
        const expected = verifiedDirIdentity.get(pDir)
        if (!expected) return
        const current = await verifyDirectoryBounded(pDir)
        if (current && current.dev === expected.dev && current.ino === expected.ino) {
          targetSet.add(pDir)
        } else {
          verifiedRealDirs.delete(pDir)
        }
      }),
    )
  }

  await revalidateParentDirs(validParentsPre)

  // Batch `lstat({ bigint: true })` ONLY on matching candidates whose parent
  // directory passed pre-stat verification.
  const stagedFiles: SharedWalkedFile[] = []
  const STAT_CONCURRENCY = 64
  for (let i = 0; i < candidates.length; i += STAT_CONCURRENCY) {
    if (options.signal?.aborted) break
    const batch = candidates.slice(i, i + STAT_CONCURRENCY)
    const settled = await Promise.all(
      batch.map(async (c): Promise<SharedWalkedFile | undefined> => {
        if (!validParentsPre.has(c.parentDir)) return undefined
        try {
          const lst = await lstat(c.path, { bigint: true })
          if (lst.isSymbolicLink() || !lst.isFile()) return undefined
          return {
            path: c.path,
            rootDir: realRoot,
            authorizedRoot: realRoot,
            name: c.name,
            size: Number(lst.size),
            mtimeMs: Number(lst.mtimeMs),
            mtimeNs: lst.mtimeNs,
            ctimeNs: lst.ctimeNs,
            dev: lst.dev,
            ino: lst.ino,
            parentDev: c.parentDev,
            parentIno: c.parentIno,
          }
        } catch {
          return undefined
        }
      }),
    )
    for (const item of settled) {
      if (item) stagedFiles.push(item)
    }
  }

  // Post-stat parent directory verification closes races during batch `lstat`.
  const validParentsPost = new Set<string>()
  await revalidateParentDirs(validParentsPost)
  const files = stagedFiles.filter((f) => validParentsPost.has(dirname(f.path)))

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { realRoot, files, verifiedRealDirs, truncated }
}

/** Recursively walk files under rootDir without ever following symlinks out of rootDir. */
export async function walkFilesSafely(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  maxDepth: number = 8,
): Promise<string[]> {
  const res = await walkFilesSafelyWithMeta(rootDir, predicate, { maxDepth })
  return res.files
}

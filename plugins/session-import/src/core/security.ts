/**
 * Security & read-only guardrails for session scanning and persistence.
 *
 * Enforces:
 * - Path traversal rejection (including null bytes and symlink escapes)
 * - Bounded file reads to mitigate DoS from oversized files
 * - Safe session ID encoding for target directory names
 * - SQLite header verification before read-only database inspection
 * @module @dsh-mygo/dsh-session-import/core/security
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024 // 64 MiB
export const DEFAULT_MAX_JSONL_RECORDS = 200_000
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024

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

/** Reject paths containing NUL bytes or traversal segments when resolved against rootDir. */
export async function assertSafeSubpath(rootDir: string, candidatePath: string): Promise<string> {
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

  return realCandidate
}

/** Validate a user-supplied custom scan root (no NUL bytes, must be an existing directory). */
export async function assertSafeScanRoot(dirPath: string): Promise<string> {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0 || dirPath.includes('\0')) {
    throw new SecurityError('INVALID_SCAN_ROOT', 'Scan directory path is invalid')
  }
  const normalized = resolve(dirPath.trim())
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

/**
 * Read a file in strict read-only mode while eliminating symlink TOCTOU and
 * enforcing a hard byte limit on the already-opened file handle.
 */
export async function readFileBounded(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES,
  allowedRoot?: string,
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
    safePath = await assertSafeSubpath(allowedRoot, filePath)
    realRoot = await realpath(resolve(allowedRoot))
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
    const st = await fh.stat()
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

    const postLst = await lstat(safePath)
    if (postLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    if (postLst.dev !== st.dev || postLst.ino !== st.ino) {
      throw new SecurityError('SYMLINK_ESCAPE', `File identity changed during open: ${safePath}`)
    }

    if (st.size > maxBytes) {
      throw new SecurityError(
        'FILE_TOO_LARGE',
        `File exceeds safety size limit (${st.size} > ${maxBytes} bytes): ${safePath}`,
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

/** Check whether a path is an existing regular file with a valid SQLite 3 magic header. */
export async function isValidSqliteFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES * 8,
  allowedRoot?: string,
): Promise<boolean> {
  try {
    const safePath = allowedRoot ? await assertSafeSubpath(allowedRoot, filePath) : resolve(filePath)
    const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
    if (noFollowFlag === 0) {
      const preLst = await lstat(safePath)
      if (preLst.isSymbolicLink() || !preLst.isFile()) return false
    }
    const fh = await open(safePath, fsConstants.O_RDONLY | noFollowFlag)
    try {
      const st = await fh.stat()
      if (!st.isFile() || st.size < SQLITE_MAGIC.length || st.size > maxBytes) {
        return false
      }
      const header = Buffer.alloc(SQLITE_MAGIC.length)
      const { bytesRead } = await fh.read(header, 0, SQLITE_MAGIC.length, 0)
      return bytesRead === SQLITE_MAGIC.length && header.equals(SQLITE_MAGIC)
    } finally {
      await fh.close()
    }
  } catch {
    return false
  }
}

/** Recursively walk files under rootDir without ever following symlinks out of rootDir. */
export async function walkFilesSafely(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  maxDepth: number = 8,
): Promise<string[]> {
  let realRoot: string
  try {
    realRoot = await assertSafeScanRoot(rootDir)
  } catch {
    return []
  }

  const results: string[] = []
  const visitedDirs = new Set<string>()

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    if (visitedDirs.has(dir)) return
    visitedDirs.add(dir)

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.includes('\0')) continue
      const fullPath = join(dir, entry.name)
      let lst
      try {
        lst = await lstat(fullPath)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) {
        // Strictly ignore symlinks during directory walk to prevent traversal or cycles.
        continue
      }
      if (lst.isDirectory()) {
        await visit(fullPath, depth + 1)
      } else if (lst.isFile() && predicate(fullPath, entry.name)) {
        results.push(fullPath)
      }
    }
  }

  await visit(realRoot, 0)
  return results.sort()
}

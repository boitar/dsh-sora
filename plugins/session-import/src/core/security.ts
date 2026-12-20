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
import { lstat, mkdir, open, opendir, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024 // 64 MiB
export const DEFAULT_MAX_JSONL_RECORDS = 200_000
export const DEFAULT_WALK_MAX_FILES = 5_000
export const DEFAULT_WALK_DEADLINE_MS = 8_000
export const DEFAULT_NETWORK_PROBE_TIMEOUT_MS = 3_000
export const DEFAULT_MAX_MCP_CONFIG_BYTES = 2 * 1024 * 1024 // 2 MiB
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
 * Read a path environment variable for auto-discovery, validating it strictly under
 * `allowUnc: false, rejectTraversal: true` BEFORE any `path.join()` call so POSIX
 * `path.join('//host/share', 'sub')` can never collapse `//` into `/` or normalize `..` (B2).
 */
export function getSafeAutoEnvPath(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!env || !name) return undefined
  let raw: string | undefined
  if (Object.hasOwn(env, name) && typeof env[name] === 'string') {
    raw = env[name]
  } else {
    const targetLower = name.toLowerCase()
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === targetLower && typeof env[key] === 'string') {
        raw = env[key]
        break
      }
    }
  }
  if (!raw || raw.trim().length === 0) return undefined
  try {
    return normalizeUserPath(raw, { allowUnc: false, rejectTraversal: true })
  } catch {
    return undefined
  }
}

/**
 * Validate an auto-discovery base directory (such as `homeDir` or default config root)
 * STRICTLY BEFORE any `path.join()`, `path.resolve()`, or tilde expansion so POSIX
 * `path.join('//host/share', ...)` can never collapse `//` to `/` or normalize `..` (B2).
 */
export function sanitizeAutoBaseDir(dirPath: string | undefined): string | undefined {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) return undefined
  try {
    return normalizeUserPath(dirPath, { allowUnc: false, rejectTraversal: true })
  } catch {
    return undefined
  }
}

/**
 * Safely derive default `<homeDir>/.dsh` by validating `homeDir` via `sanitizeAutoBaseDir()`
 * BEFORE calling `path.join(homeDir, '.dsh')`. Returns `null` when `homeDir` is invalid
 * (UNC, `..`, control chars, empty) and NEVER falls back to an unvalidated `os.homedir()` (B2).
 */
export function resolveSafeDefaultDshHome(homeDir: string | undefined): string | null {
  const safeHome = sanitizeAutoBaseDir(homeDir)
  return safeHome ? join(safeHome, '.dsh') : null
}

/**
 * Resolve effective `$DSH_HOME` across engine, MCP, skills, and plugin host entrypoints (B2):
 * 1. Explicit `options.dshHome`: validated under `allowUnc: false, rejectTraversal: true` (returns `null` if invalid).
 * 2. Environment `DSH_HOME`: if set (non-empty), validated strictly (returns `null` if invalid; never silently falls back).
 * 3. Default `<homeDir>/.dsh`: derived via `resolveSafeDefaultDshHome(options.homeDir ?? homedir())`.
 */
export function resolveEffectiveDshHome(options: {
  readonly dshHome?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
} = {}): string | null {
  if (options.dshHome !== undefined) {
    return sanitizeAutoBaseDir(options.dshHome) ?? null
  }
  const rawEnvDshHome = getEnvCaseInsensitive(options.env, 'DSH_HOME')
  if (rawEnvDshHome !== undefined) {
    return sanitizeAutoBaseDir(rawEnvDshHome) ?? null
  }
  const candidateHome = options.homeDir !== undefined ? options.homeDir : homedir()
  return resolveSafeDefaultDshHome(candidateHome)
}

export interface NormalizeUserPathOptions {
  /**
   * Only set `true` for explicitly user-added / user-selected read-only scan roots.
   * Auto-discovery and config-file indirect pointers MUST keep the default `false`.
   */
  readonly allowUnc?: boolean
  /** Reject any `..` traversal segment in the supplied path. */
  readonly rejectTraversal?: boolean
}

const ASCII_CONTROL_CHARS_RE = /[\x01-\x1f\x7f]/
const INVALID_UNC_SEGMENT_CHARS_RE = /[<>:"|?*]/

/** Return true when `rawPath` is a valid-prefix UNC share path (`\\server\share` or `//server/share`, never device namespaces). */
export function isUncPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false
  const trimmed = rawPath.trim()
  if (!(trimmed.startsWith('\\\\') || trimmed.startsWith('//'))) return false
  const normalizedSlashes = trimmed.replace(/\//g, '\\')
  if (/^\\\\[?.](?:\\|$)/.test(normalizedSlashes)) return false
  return true
}

/**
 * Validate and normalize a user-supplied filesystem path.
 * Strictly rejects across ALL trust boundaries:
 * - empty strings, NUL bytes, or ASCII control characters (`0x01-0x1f`, `0x7f`)
 * - Win32 device namespace paths (`\\?\...`, `\\.\...`, `//?/...`, `//./...`, mixed slashes)
 * - mixed leading UNC separators (`/\server\share`, `\/server/share`)
 * - bare or drive-relative Windows drive prefixes (`D:`, `D:foo` — requires `D:\` or `D:/`)
 *
 * Trust boundary separation:
 * - Default (`allowUnc: false`): rejects ALL UNC network share paths (for auto-discovery & config pointers).
 * - Explicit scan roots (`allowUnc: true`): allows well-formed UNC share paths (`\\server\share\...`,
 *   `//server/share/...`) while rejecting incomplete UNC roots, invalid host/share chars, and `..` traversal.
 */
export function normalizeUserPath(
  rawPath: string,
  options: NormalizeUserPathOptions = {},
): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }
  if (ASCII_CONTROL_CHARS_RE.test(rawPath)) {
    throw new SecurityError('UNSAFE_PATH', 'Path must not contain control characters')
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
    // Reject mixed leading separators like `/\server\share` or `\/server/share` even in explicit mode.
    const consistentPrefix = trimmed.startsWith('\\\\') || trimmed.startsWith('//')
    if (!consistentPrefix) {
      throw new SecurityError('UNSAFE_PATH', `Refusing malformed network path: ${trimmed}`)
    }
    if (!options.allowUnc) {
      throw new SecurityError('UNSAFE_PATH', `Refusing UNC network path: ${trimmed}`)
    }
    const uncBody = normalizedSlashes.slice(2).replace(/\\+$/, '')
    const parts = uncBody.split('\\')
    if (parts.length < 2) {
      throw new SecurityError('UNSAFE_PATH', `UNC path must specify both server and share: ${trimmed}`)
    }
    const server = parts[0] ?? ''
    const share = parts[1] ?? ''
    if (
      server.length === 0
      || server === '.'
      || server === '..'
      || server === '?'
      || INVALID_UNC_SEGMENT_CHARS_RE.test(server)
    ) {
      throw new SecurityError('UNSAFE_PATH', `Invalid UNC server name in path: ${trimmed}`)
    }
    if (
      share.length === 0
      || share === '.'
      || share === '..'
      || INVALID_UNC_SEGMENT_CHARS_RE.test(share)
    ) {
      throw new SecurityError('UNSAFE_PATH', `Invalid UNC share name in path: ${trimmed}`)
    }
    for (let i = 2; i < parts.length; i += 1) {
      const seg = parts[i] ?? ''
      if (seg.length === 0) continue
      if (seg === '..') {
        throw new SecurityError('PATH_TRAVERSAL', `Refusing traversal segment in UNC path: ${trimmed}`)
      }
      if (INVALID_UNC_SEGMENT_CHARS_RE.test(seg)) {
        throw new SecurityError('UNSAFE_PATH', `Invalid character in UNC path: ${trimmed}`)
      }
    }
    return trimmed
  }
  if (/^[A-Za-z]:(?!\\)/.test(normalizedSlashes)) {
    throw new SecurityError('UNSAFE_PATH', `Windows drive path must include root separator (e.g. D:\\): ${trimmed}`)
  }
  if (options.rejectTraversal) {
    const segments = trimmed.split(/[/\\]/)
    if (segments.includes('..')) {
      throw new SecurityError('PATH_TRAVERSAL', `Refusing path traversal segment: ${trimmed}`)
    }
  }
  return trimmed
}

/** Validate an explicitly user-added/user-selected read-only scan path (allows valid UNC, forbids device paths & traversal). */
export function normalizeExplicitScanPath(rawPath: string): string {
  return normalizeUserPath(rawPath, { allowUnc: true, rejectTraversal: true })
}

/**
 * Execute an async filesystem/network probe with an explicit timeout budget and
 * AbortSignal cancellation so stalled SMB/UNC mounts can never hang the host.
 * Passes the combined `signal` (aborted on timeout OR external abort) into `work`
 * so every inner step can fail fast without continuing background I/O.
 */
export async function runWithTimeoutAndAbort<T>(
  work: (signal: AbortSignal, didTimeout: () => boolean) => Promise<T>,
  options: {
    readonly timeoutMs: number
    readonly signal?: AbortSignal
    readonly label?: string
    /** Optional shared wall-clock deadline (epoch ms) capping total scan probe time. */
    readonly deadlineAtMs?: number
  },
): Promise<T> {
  if (options.signal?.aborted) {
    throw new SecurityError('SCAN_ABORTED', `${options.label ?? 'Operation'} cancelled`)
  }
  const now = Date.now()
  const remainingFromDeadline = options.deadlineAtMs !== undefined
    ? options.deadlineAtMs - now
    : Number.POSITIVE_INFINITY
  if (remainingFromDeadline <= 0) {
    throw new SecurityError(
      'NETWORK_TIMEOUT',
      `${options.label ?? 'Network path probe'} exceeded scan timeout budget`,
    )
  }
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs, remainingFromDeadline))
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onExternalAbort: (() => void) | undefined

  const workPromise = Promise.resolve().then(() => work(controller.signal, () => timedOut))
  // Prevent unhandled rejections if timeout/abort settles the race before work finishes.
  workPromise.catch(() => {})

  try {
    return await Promise.race<T>([
      workPromise,
      new Promise<T>((_res, rej) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          rej(new SecurityError(
            'NETWORK_TIMEOUT',
            `${options.label ?? 'Network path probe'} timed out after ${timeoutMs}ms`,
          ))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
      ...(options.signal
        ? [
            new Promise<T>((_res, rej) => {
              onExternalAbort = () => {
                controller.abort()
                rej(new SecurityError('SCAN_ABORTED', `${options.label ?? 'Operation'} cancelled`))
              }
              if (options.signal!.aborted) {
                onExternalAbort()
                return
              }
              options.signal!.addEventListener('abort', onExternalAbort, { once: true })
            }),
          ]
        : []),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onExternalAbort && options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort)
    }
  }
}

/**
 * Race an in-flight I/O promise against an `AbortSignal` and/or wall-clock `deadlineAtMs`
 * so blocked syscalls (`open`, `read`, `lstat`, `realpath`, `readdir`) reject immediately
 * on cancellation or timeout without leaking unhandled rejections or file descriptors (I2).
 */
export async function raceWithAbortAndDeadline<T>(
  workPromise: Promise<T>,
  options?: {
    readonly signal?: AbortSignal
    readonly deadlineAtMs?: number
    readonly label?: string
    readonly onLateResolve?: (value: T) => void | Promise<void>
  },
): Promise<T> {
  const signal = options?.signal
  const deadlineAtMs = options?.deadlineAtMs
  const label = options?.label ?? 'I/O operation'

  const attachLateCleanup = (): void => {
    workPromise.then(
      (val) => {
        if (options?.onLateResolve) {
          Promise.resolve(options.onLateResolve(val)).catch(() => {})
        }
      },
      () => {
        // Swallow late rejection after abort/timeout.
      },
    )
  }

  if (signal?.aborted) {
    attachLateCleanup()
    throw new SecurityError('SCAN_ABORTED', `${label} cancelled`)
  }
  if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
    attachLateCleanup()
    throw new SecurityError('NETWORK_TIMEOUT', `${label} timed out`)
  }
  if (!signal && deadlineAtMs === undefined) {
    return await workPromise
  }

  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  return await new Promise<T>((resolvePromise, rejectPromise) => {
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }

    workPromise.then(
      (val) => {
        if (settled) {
          if (options?.onLateResolve) {
            Promise.resolve(options.onLateResolve(val)).catch(() => {})
          }
          return
        }
        settled = true
        cleanup()
        resolvePromise(val)
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(err)
      },
    )

    if (signal) {
      onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(new SecurityError('SCAN_ABORTED', `${label} cancelled`))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (deadlineAtMs !== undefined) {
      const remaining = Math.max(1, deadlineAtMs - Date.now())
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(new SecurityError('NETWORK_TIMEOUT', `${label} timed out`))
      }, remaining)
      if (typeof timer.unref === 'function') timer.unref()
    }
  })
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
        try {
          await mkdir(cursor)
        } catch (mkErr) {
          if ((mkErr as NodeJS.ErrnoException)?.code !== 'EEXIST') throw mkErr
          const afterLst = await lstat(cursor)
          if (afterLst.isSymbolicLink()) {
            throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink directory in write path: ${cursor}`)
          }
          if (!afterLst.isDirectory()) {
            throw new SecurityError('NOT_A_DIRECTORY', `Expected directory in write path: ${cursor}`)
          }
        }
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
  options?: ReadFileBoundedOptions,
): Promise<{ readonly safePath: string; readonly realRoot: string }> {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }
  if (typeof rootDir !== 'string' || rootDir.length === 0 || rootDir.includes('\0')) {
    throw new SecurityError('INVALID_ROOT', 'Root directory must be a non-empty string without NUL bytes')
  }
  checkBoundedReadBudget(options, candidatePath)

  const resolvedRoot = isUncPath(rootDir) ? rootDir : resolve(rootDir)
  const resolvedCandidate = (isUncPath(candidatePath) || isUncPath(resolvedRoot))
    ? (isUncPath(candidatePath) ? candidatePath : resolve(resolvedRoot, candidatePath))
    : resolve(resolvedRoot, candidatePath)

  // Always compare canonical realpaths so OS temp symlinks (e.g. /var -> /private/var on macOS)
  // are handled accurately while still blocking both lexical traversal and symlink escapes.
  let realRoot: string
  try {
    realRoot = await raceWithAbortAndDeadline(realpath(resolvedRoot), {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
      label: `Resolve root (${resolvedRoot})`,
    })
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      throw err
    }
    realRoot = resolvedRoot
  }

  // Re-check abort/deadline AFTER root realpath and BEFORE probing candidate realpath (I2).
  checkBoundedReadBudget(options, resolvedCandidate)

  // If the candidate doesn't exist yet or is outside lexically, check realpath when present.
  let realCandidate: string
  try {
    realCandidate = await raceWithAbortAndDeadline(realpath(resolvedCandidate), {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
      label: `Resolve path (${resolvedCandidate})`,
    })
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      throw err
    }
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

export interface SafeScanRootOptions {
  readonly allowUnc?: boolean
  readonly rejectTraversal?: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly deadlineAtMs?: number
  readonly fsOps?: {
    readonly stat?: typeof stat
    readonly lstat?: typeof lstat
    readonly readlink?: typeof readlink
    readonly realpath?: typeof realpath
  }
}

export interface ResolvedExplicitScanRoot {
  readonly displayPath: string
  readonly canonicalPath: string
  readonly isNetworkPath: boolean
}

export interface ResolvedMcpConfigFile {
  readonly displayPath: string
  readonly canonicalPath: string
  readonly isNetworkPath: boolean
  readonly size: number
  readonly dev?: bigint
  readonly ino?: bigint
}

export interface VerifiedNoSymlinkPath {
  readonly displayPath: string
  readonly canonicalPath: string
  readonly exists: boolean
  readonly isNetworkPath: boolean
  readonly size?: number
  readonly dev?: bigint
  readonly ino?: bigint
}

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[/\\]/

function resolveLookupTarget(cleaned: string): string {
  // Preserve UNC and cross-platform Windows drive paths verbatim on POSIX.
  if (isUncPath(cleaned)) return cleaned
  if (process.platform !== 'win32' && WINDOWS_DRIVE_PREFIX_RE.test(cleaned)) return cleaned
  return resolve(cleaned)
}

function throwIfProbeAborted(signal: AbortSignal | undefined, didTimeout: () => boolean, label: string): void {
  if (!signal?.aborted) return
  if (didTimeout()) {
    throw new SecurityError('NETWORK_TIMEOUT', `${label} timed out`)
  }
  throw new SecurityError('SCAN_ABORTED', `${label} cancelled`)
}

/**
 * Component-by-component no-follow path verifier (B1 + B2 + I2):
 * 1. Validates path syntax & trust boundary (`allowUnc`, no `..`, no device/control chars)
 *    STRICTLY BEFORE any filesystem syscall (`lstat`/`stat`/`realpath`).
 * 2. Walks every path component from root to leaf calling `lstat()`, refusing ANY
 *    symlink in leaf OR user-controlled ancestor directories.
 *    Allows ONLY macOS first-level system aliases `/var`, `/tmp`, `/etc` -> `private/...`.
 * 3. Calls `realpath()` on the verified non-symlink path and re-validates the resolved
 *    target under the same `allowUnc` trust boundary.
 * 4. Checks the combined timeout + `AbortSignal` before and after every async syscall.
 */
export async function assertNoSymlinkComponents(
  targetPath: string,
  options: SafeScanRootOptions & {
    readonly expect?: 'file' | 'dir' | 'any'
    readonly allowNotExistLeaf?: boolean
    readonly allowNotExistAncestors?: boolean
  } = {},
): Promise<VerifiedNoSymlinkPath> {
  const allowUnc = Boolean(options.allowUnc)
  const rejectTraversal = options.rejectTraversal !== false
  const cleaned = normalizeUserPath(targetPath, { allowUnc, rejectTraversal })
  const inputIsUnc = isUncPath(cleaned)
  const isWinDrive = WINDOWS_DRIVE_PREFIX_RE.test(cleaned)
  const label = `Path verify (${cleaned})`

  const hasCustomStatOnly = Boolean(options.fsOps?.stat && !options.fsOps?.lstat)
  const hasCustomRealpathOnly = Boolean(
    options.fsOps?.realpath
    && !options.fsOps?.lstat
    && !options.fsOps?.stat
    && process.platform !== 'win32'
    && (inputIsUnc || isWinDrive),
  )
  const lstatFn = options.fsOps?.lstat ?? lstat
  const statFn = options.fsOps?.stat ?? stat
  const readlinkFn = options.fsOps?.readlink ?? readlink
  const realpathFn = options.fsOps?.realpath ?? realpath
  const timeoutMs = options.timeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS

  return await runWithTimeoutAndAbort(
    async (combinedSignal, didTimeout) => {
      throwIfProbeAborted(combinedSignal, didTimeout, label)

      // Custom fsOps mock supplying only `realpath` for cross-platform UNC/WinDrive tests on POSIX
      if (hasCustomRealpathOnly) {
        const lookup = resolveLookupTarget(cleaned)
        const real = await realpathFn(lookup)
        throwIfProbeAborted(combinedSignal, didTimeout, label)
        const canonical = normalizeUserPath(real, { allowUnc, rejectTraversal })
        return {
          displayPath: cleaned,
          canonicalPath: canonical,
          exists: true,
          isNetworkPath: inputIsUnc || isUncPath(canonical),
        }
      }

      // Custom fsOps mock (e.g. cross-platform mapped-drive tests providing only stat + realpath)
      if (hasCustomStatOnly) {
        const lookup = resolveLookupTarget(cleaned)
        const st = await statFn(lookup)
        throwIfProbeAborted(combinedSignal, didTimeout, label)
        if (typeof (st as { isSymbolicLink?: () => boolean }).isSymbolicLink === 'function'
          && (st as { isSymbolicLink: () => boolean }).isSymbolicLink()) {
          throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink path: ${cleaned}`)
        }
        if (options.expect === 'dir' && !st.isDirectory()) {
          throw new SecurityError('NOT_A_DIRECTORY', `Path is not a directory: ${cleaned}`)
        }
        if (options.expect === 'file' && !st.isFile()) {
          throw new SecurityError('NOT_A_FILE', `Path is not a regular file: ${cleaned}`)
        }
        const real = await realpathFn(lookup)
        throwIfProbeAborted(combinedSignal, didTimeout, label)
        const canonical = normalizeUserPath(real, { allowUnc, rejectTraversal })
        return {
          displayPath: cleaned,
          canonicalPath: canonical,
          exists: true,
          isNetworkPath: inputIsUnc || isUncPath(canonical),
          ...(typeof st.size === 'number' ? { size: st.size } : {}),
        }
      }

      // Cross-platform Windows drive or UNC string on POSIX without injected fsOps:
      // never treat as a relative POSIX path under cwd.
      if (process.platform !== 'win32' && (inputIsUnc || isWinDrive) && !options.fsOps) {
        if (options.allowNotExistLeaf || options.allowNotExistAncestors) {
          return {
            displayPath: cleaned,
            canonicalPath: cleaned,
            exists: false,
            isNetworkPath: inputIsUnc,
          }
        }
        const err = new Error(`ENOENT: path does not exist on this platform: ${cleaned}`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }

      // Strictly top-down component-by-component lstat() walk BEFORE any realpath() call (B1):
      // never touches a child component or calls realpath() until every ancestor is verified non-symlink.
      let rootAnchor = ''
      let pathSep = sep
      let segments: string[] = []
      if (inputIsUnc) {
        pathSep = cleaned.startsWith('\\\\') ? '\\' : '/'
        const body = cleaned.slice(2).replace(/[/\\]+$/, '')
        const parts = body.split(/[/\\]/).filter(Boolean)
        rootAnchor = `${pathSep}${pathSep}${parts[0]}${pathSep}${parts[1]}`
        segments = parts.slice(2)
      } else if (isWinDrive) {
        pathSep = cleaned[2] === '/' ? '/' : '\\'
        rootAnchor = `${cleaned.slice(0, 2)}${pathSep}`
        segments = cleaned.slice(3).split(/[/\\]/).filter(Boolean)
      } else {
        const abs = resolve(cleaned)
        pathSep = '/'
        rootAnchor = '/'
        segments = abs.slice(1).split('/').filter(Boolean)
      }

      let cursor = rootAnchor
      let leafLst: Awaited<ReturnType<typeof lstat>> | undefined
      let leafBigLst: { readonly dev: bigint; readonly ino: bigint; readonly size: bigint } | undefined

      if (segments.length === 0) {
        // Root anchor itself (e.g. `\\server\share`, `Z:\`, `/`)
        try {
          throwIfProbeAborted(combinedSignal, didTimeout, label)
          const lst = await lstatFn(cursor)
          throwIfProbeAborted(combinedSignal, didTimeout, label)
          if (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink()) {
            throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink root path: ${cursor}`)
          }
          if (options.expect === 'dir' && !lst.isDirectory()) {
            throw new SecurityError('NOT_A_DIRECTORY', `Path is not a directory: ${cursor}`)
          }
          if (options.expect === 'file' && !lst.isFile()) {
            throw new SecurityError('NOT_A_FILE', `Path is not a regular file: ${cursor}`)
          }
          leafLst = lst
        } catch (err) {
          if (err instanceof SecurityError) throw err
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && (options.allowNotExistLeaf || options.allowNotExistAncestors)) {
            return { displayPath: cleaned, canonicalPath: cleaned, exists: false, isNetworkPath: inputIsUnc }
          }
          throw err
        }
      } else {
        for (let i = 0; i < segments.length; i += 1) {
          throwIfProbeAborted(combinedSignal, didTimeout, label)
          const seg = segments[i]!
          const isLeaf = i === segments.length - 1
          const nextCursor = cursor === '/' || cursor.endsWith('\\') || cursor.endsWith('/')
            ? `${cursor}${seg}`
            : `${cursor}${pathSep}${seg}`

          let lst: Awaited<ReturnType<typeof lstat>>
          try {
            lst = isLeaf && !options.fsOps?.lstat
              ? (await lstat(nextCursor, { bigint: true }) as unknown as Awaited<ReturnType<typeof lstat>>)
              : await lstatFn(nextCursor)
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              if ((isLeaf && options.allowNotExistLeaf) || options.allowNotExistAncestors) {
                return {
                  displayPath: cleaned,
                  canonicalPath: cleaned,
                  exists: false,
                  isNetworkPath: inputIsUnc,
                }
              }
            }
            throw err
          }
          throwIfProbeAborted(combinedSignal, didTimeout, label)

          if (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink()) {
            // Allow ONLY macOS first-level OS symlinks `/var`, `/tmp`, `/etc` -> `private/<seg>`
            if (
              process.platform === 'darwin'
              && rootAnchor === '/'
              && i === 0
              && (seg === 'var' || seg === 'tmp' || seg === 'etc')
            ) {
              const target = await readlinkFn(nextCursor)
              throwIfProbeAborted(combinedSignal, didTimeout, label)
              if (target === `private/${seg}` || target === `/private/${seg}`) {
                cursor = `/private/${seg}`
                if (isLeaf) {
                  const realAlias = !options.fsOps?.lstat
                    ? (await lstat(cursor, { bigint: true }) as unknown as Awaited<ReturnType<typeof lstat>>)
                    : await lstatFn(cursor)
                  throwIfProbeAborted(combinedSignal, didTimeout, label)
                  if (typeof realAlias.isSymbolicLink === 'function' && realAlias.isSymbolicLink()) {
                    throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink path component: ${cursor}`)
                  }
                  if (options.expect === 'dir' && !realAlias.isDirectory()) {
                    throw new SecurityError('NOT_A_DIRECTORY', `Path is not a directory: ${cleaned}`)
                  }
                  if (options.expect === 'file' && !realAlias.isFile()) {
                    throw new SecurityError('NOT_A_FILE', `Path is not a regular file: ${cleaned}`)
                  }
                  leafLst = realAlias
                  if (typeof (realAlias as unknown as { dev?: unknown }).dev === 'bigint') {
                    leafBigLst = realAlias as unknown as { dev: bigint; ino: bigint; size: bigint }
                  }
                }
                continue
              }
            }
            throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink path component: ${nextCursor}`)
          }

          if (!isLeaf) {
            if (!lst.isDirectory()) {
              throw new SecurityError('NOT_A_DIRECTORY', `Ancestor is not a directory: ${nextCursor}`)
            }
          } else {
            if (options.expect === 'dir' && !lst.isDirectory()) {
              throw new SecurityError('NOT_A_DIRECTORY', `Path is not a directory: ${cleaned}`)
            }
            if (options.expect === 'file' && !lst.isFile()) {
              throw new SecurityError('NOT_A_FILE', `Path is not a regular file: ${cleaned}`)
            }
            leafLst = lst
            if (typeof (lst as unknown as { dev?: unknown }).dev === 'bigint') {
              const bi = lst as unknown as { dev: bigint; ino: bigint; size: bigint }
              leafBigLst = bi
            }
          }
          cursor = nextCursor
        }
      }

      throwIfProbeAborted(combinedSignal, didTimeout, label)
      const real = await realpathFn(cursor)
      throwIfProbeAborted(combinedSignal, didTimeout, label)
      const canonical = normalizeUserPath(real, { allowUnc, rejectTraversal })
      const sizeNum = leafBigLst !== undefined
        ? Number(leafBigLst.size)
        : (typeof leafLst?.size === 'number' ? leafLst.size : undefined)
      return {
        displayPath: cleaned,
        canonicalPath: canonical,
        exists: true,
        isNetworkPath: inputIsUnc || isUncPath(canonical),
        ...(sizeNum !== undefined ? { size: sizeNum } : {}),
        ...(leafBigLst ? { dev: leafBigLst.dev, ino: leafBigLst.ino } : {}),
      }
    },
    {
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
      label,
    },
  )
}

/**
 * Validate an explicitly user-added/user-selected read-only scan directory:
 * - Permits valid UNC shares and Windows mapped drives (including post-`realpath()` UNC targets)
 * - Always hard-rejects Win32 device namespaces (`\\?\`, `\\.\`), NUL, control chars, `..`, and symlinks
 * - Executes under an explicit timeout + `AbortSignal` budget
 * - Preserves both `displayPath` (for UI) and `canonicalPath` (for deduplication)
 */
export async function resolveExplicitScanRoot(
  dirPath: string,
  options: Omit<SafeScanRootOptions, 'allowUnc'> = {},
): Promise<ResolvedExplicitScanRoot> {
  try {
    const verified = await assertNoSymlinkComponents(dirPath, {
      ...options,
      allowUnc: true,
      rejectTraversal: true,
      expect: 'dir',
    })
    return {
      displayPath: verified.displayPath,
      canonicalPath: verified.canonicalPath,
      isNetworkPath: verified.isNetworkPath,
    }
  } catch (err) {
    if (err instanceof SecurityError && err.code === 'INVALID_PATH') {
      throw new SecurityError('INVALID_SCAN_ROOT', err.message)
    }
    throw err
  }
}

/**
 * Validate an explicitly user-selected/user-entered single MCP `.json` config file:
 * - Enforces `.json` suffix, explicit path rules (allows valid UNC & mapped drives, rejects device paths/traversal)
 * - Walks EVERY ancestor and leaf component via `lstat()` BEFORE `realpath()` (B1)
 * - Re-validates the resolved `realpath()` target against the same explicit security boundary
 * - Executes under an explicit timeout + `AbortSignal` budget and returns `(dev, ino)` identity for TOCTOU-free reads
 */
export async function assertSafeMcpConfigFile(
  filePath: string,
  options: SafeScanRootOptions & { readonly maxBytes?: number } = {},
): Promise<ResolvedMcpConfigFile> {
  const allowUnc = options.allowUnc ?? true
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MCP_CONFIG_BYTES
  let cleaned: string
  try {
    cleaned = normalizeUserPath(filePath, { allowUnc, rejectTraversal: true })
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'UNSAFE_PATH' || err.code === 'PATH_TRAVERSAL')) {
      throw err
    }
    throw new SecurityError('INVALID_MCP_FILE', err instanceof Error ? err.message : 'MCP config file path is invalid')
  }
  if (!cleaned.toLowerCase().endsWith('.json')) {
    throw new SecurityError('INVALID_MCP_FILE', `MCP config file must have a .json extension: ${cleaned}`)
  }

  const verified = await assertNoSymlinkComponents(cleaned, {
    ...options,
    allowUnc,
    rejectTraversal: true,
    expect: 'file',
  })
  const size = verified.size ?? 0
  if (size > maxBytes) {
    throw new SecurityError(
      'FILE_TOO_LARGE',
      `MCP config file exceeds safety size limit (${size} > ${maxBytes} bytes): ${cleaned}`,
    )
  }

  return {
    displayPath: verified.displayPath,
    canonicalPath: verified.canonicalPath,
    isNetworkPath: verified.isNetworkPath,
    size,
    ...(verified.dev !== undefined ? { dev: verified.dev } : {}),
    ...(verified.ino !== undefined ? { ino: verified.ino } : {}),
  }
}

/** Validate a scan root directory (rejects UNC by default; set `allowUnc: true` ONLY for explicit user-added roots). */
export async function assertSafeScanRoot(
  dirPath: string,
  options: SafeScanRootOptions = {},
): Promise<string> {
  const allowUnc = Boolean(options.allowUnc)
  const rejectTraversal = options.rejectTraversal !== false
  try {
    const verified = await assertNoSymlinkComponents(dirPath, {
      ...options,
      allowUnc,
      rejectTraversal,
      expect: 'dir',
    })
    return verified.canonicalPath
  } catch (err) {
    if (err instanceof SecurityError && err.code === 'INVALID_PATH') {
      throw new SecurityError('INVALID_SCAN_ROOT', err.message)
    }
    throw err
  }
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

export interface ReadFileBoundedOptions {
  readonly signal?: AbortSignal
  readonly deadlineAtMs?: number
}

function checkBoundedReadBudget(options: ReadFileBoundedOptions | undefined, target: string): void {
  if (options?.signal?.aborted) {
    throw new SecurityError('SCAN_ABORTED', `Read cancelled: ${target}`)
  }
  if (options?.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
    throw new SecurityError('NETWORK_TIMEOUT', `Read timed out: ${target}`)
  }
}

/**
 * Read a file in strict read-only mode while eliminating symlink TOCTOU,
 * enforcing a hard byte limit on the already-opened file handle, and honoring
 * `AbortSignal` / `deadlineAtMs` before and after every I/O step (I2).
 */
export async function readFileBounded(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES,
  allowedRoot?: string,
  expectedIdentity?: ExpectedFileIdentity,
  options?: ReadFileBoundedOptions,
): Promise<Buffer> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new SecurityError('INVALID_LIMIT', `Invalid maxBytes limit: ${String(maxBytes)}`)
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new SecurityError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes')
  }
  checkBoundedReadBudget(options, filePath)

  let safePath: string
  let realRoot: string | null = null
  if (allowedRoot) {
    const checked = await assertSafeSubpathInternal(allowedRoot, filePath, options)
    safePath = checked.safePath
    realRoot = checked.realRoot
  } else {
    safePath = resolve(filePath)
  }
  checkBoundedReadBudget(options, safePath)

  const raceOpts = {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
    label: `Read (${safePath})`,
  }

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  if (noFollowFlag === 0) {
    const preLst = await raceWithAbortAndDeadline(lstat(safePath), raceOpts)
    checkBoundedReadBudget(options, safePath)
    if (preLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    if (!preLst.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await raceWithAbortAndDeadline(open(safePath, fsConstants.O_RDONLY | noFollowFlag), {
      ...raceOpts,
      onLateResolve: (lateFh) => {
        void lateFh.close().catch(() => {})
      },
    })
  } catch (err) {
    if (err instanceof SecurityError) throw err
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP') {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink file: ${safePath}`)
    }
    throw err
  }

  let pendingIo: Promise<unknown> | null = null
  let abortedOrTimedOut = false
  try {
    checkBoundedReadBudget(options, safePath)
    const statPromise = fh.stat({ bigint: true })
    pendingIo = statPromise
    const st = await raceWithAbortAndDeadline(statPromise, raceOpts)
    pendingIo = null
    checkBoundedReadBudget(options, safePath)
    if (!st.isFile()) {
      throw new SecurityError('NOT_A_FILE', `Expected regular file: ${safePath}`)
    }

    if (realRoot !== null) {
      const realParent = await raceWithAbortAndDeadline(realpath(dirname(safePath)), raceOpts)
      checkBoundedReadBudget(options, safePath)
      const parentRel = relative(realRoot, realParent)
      if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
        throw new SecurityError('SYMLINK_ESCAPE', `File parent directory escaped allowed root: ${safePath}`)
      }
    }

    const postLst = await raceWithAbortAndDeadline(lstat(safePath, { bigint: true }), raceOpts)
    checkBoundedReadBudget(options, safePath)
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
      checkBoundedReadBudget(options, safePath)
      const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
      const chunk = Buffer.allocUnsafe(toRead)
      const readPromise = fh.read(chunk, 0, toRead, null)
      pendingIo = readPromise
      const { bytesRead } = await raceWithAbortAndDeadline(readPromise, raceOpts)
      pendingIo = null
      checkBoundedReadBudget(options, safePath)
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
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      abortedOrTimedOut = true
    }
    throw err
  } finally {
    if (abortedOrTimedOut && pendingIo) {
      // Do not block abort/timeout return on a wedged read/stat syscall; close once it settles (and attempt immediate close).
      const latePending = pendingIo
      void fh.close().catch(() => {})
      void latePending.then(
        () => fh.close().catch(() => {}),
        () => fh.close().catch(() => {}),
      )
    } else {
      await fh.close().catch(() => {})
    }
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
  /** Set `true` ONLY when walking an explicitly user-added/selected root (allows UNC & mapped drives). */
  readonly allowUnc?: boolean
  /** Explicit network root probe timeout budget in milliseconds. */
  readonly probeTimeoutMs?: number
  /** Test-only hook overriding `stat`/`lstat`/`realpath`/`readdir` for cross-platform UNC & timeout tests. */
  readonly fsOps?: {
    readonly stat?: typeof stat
    readonly lstat?: typeof lstat
    readonly realpath?: typeof realpath
    readonly readdir?: typeof readdir
  }
  /** Set `true` ONLY when caller already ran `assertSafeScanRoot` / `dedupExistingRealDirs` on `rootDir`. */
  readonly rootAlreadyVerified?: boolean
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
    realRoot = await assertSafeScanRoot(rootDir, {
      ...(options.allowUnc ? { allowUnc: true, rejectTraversal: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      ...(options.fsOps ? { fsOps: options.fsOps } : {}),
    })
  } catch {
    return { files: [], truncated: false }
  }

  const readdirFn = options.fsOps?.readdir ?? readdir
  const lstatFn = options.fsOps?.lstat ?? lstat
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
      const remaining = Math.max(1, deadline - Date.now())
      entries = (options.allowUnc || options.signal)
        ? await runWithTimeoutAndAbort(
            async () => await readdirFn(dir, { withFileTypes: true }),
            {
              timeoutMs: remaining,
              ...(options.signal ? { signal: options.signal } : {}),
              label: `Read directory (${dir})`,
            },
          )
        : await readdirFn(dir, { withFileTypes: true })
    } catch (err) {
      if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
        truncated = true
      }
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

      const fullPath = isUncPath(dir)
        ? `${dir.replace(/[/\\]+$/, '')}${dir.startsWith('\\\\') ? '\\' : '/'}${entry.name}`
        : join(dir, entry.name)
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
        lst = await lstatFn(fullPath)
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
    if (options.rootAlreadyVerified) {
      realRoot = normalizeUserPath(rootDir, { allowUnc: Boolean(options.allowUnc), rejectTraversal: true })
    } else {
      realRoot = await assertSafeScanRoot(rootDir, {
        ...(options.allowUnc ? { allowUnc: true, rejectTraversal: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      })
    }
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
      const remaining = Math.max(1, deadline - Date.now())
      dirHandle = (options.allowUnc || options.signal)
        ? await runWithTimeoutAndAbort(
            async () => await opendir(dir, { bufferSize: 512 }),
            {
              timeoutMs: remaining,
              ...(options.signal ? { signal: options.signal } : {}),
              label: `Open directory (${dir})`,
            },
          )
        : await opendir(dir, { bufferSize: 512 })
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

        const fullPath = isUncPath(dir)
          ? `${dir.replace(/[/\\]+$/, '')}${dir.startsWith('\\\\') ? '\\' : '/'}${entry.name}`
          : join(dir, entry.name)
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

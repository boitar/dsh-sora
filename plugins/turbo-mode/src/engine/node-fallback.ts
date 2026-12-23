/**
 * Phase-1 pure Node 24 concurrent read-only workspace fallback engine for
 * `@dsh-sora/dsh-turbo-mode`.
 *
 * Security hardening (B04, B05, B07, I01, I03, I06, N04):
 * - Preserves valid trailing whitespace in `workspaceRoot` (never `.trim()`).
 * - Walks EVERY ancestor directory segment from filesystem root rejecting any
 *   symlink (allowing only macOS top-level `/var`/`/tmp`/`/etc` -> `private/...`),
 *   rejects UNC / Windows device namespaces / reserved Windows device names /
 *   ADS colons / trailing dot or space segments on Windows.
 * - Uses `opendir` + `lstat` identity verification during recursive directory scans.
 * - `nodeReadSlices` honors `subpath`, enforces max 64 slices, 64 KiB single-line
 *   UTF-8-safe cap, and 4 MiB cumulative byte ceiling.
 * - Uses non-backtracking linear glob matching (zero ReDoS) and bounded regex lengths.
 * - Direct `exec` is NO LONGER delegated to Node fallback from DAG (requires Go Helper).
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/node-fallback
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { truncateUtf8Bytes } from '../output.ts'
import { compileLinearRegex, LinearRegexError, type CompiledLinearRegex } from './linear-regex.ts'

const MAX_FILE_INSPECT_BYTES = 2 * 1024 * 1024
const MAX_READ_SLICE_REQUESTS = 64
const MAX_SLICE_LINE_BYTES = 64 * 1024
const MAX_READ_SLICES_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_OUTLINE_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_WALK_DIRS = 50_000
const MAX_PATTERN_LENGTH = 512
const MAX_SEARCH_PATTERNS = 32

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '__pycache__',
  '.venv',
  'vendor',
])
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])
const OUTLINE_EXT_LANG: Record<string, string> = {
  '.go': 'go',
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'python',
  '.rs': 'rust',
  '.java': 'java',
  '.md': 'markdown',
  '.mdx': 'markdown',
}
const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i

export class NodeEngineError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'NodeEngineError'
    this.code = code
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new NodeEngineError('CANCELLED', 'Operation cancelled')
  }
}

function isWindowsReservedName(seg: string): boolean {
  const dot = seg.indexOf('.')
  const stem = (dot >= 0 ? seg.slice(0, dot) : seg).toUpperCase()
  return WINDOWS_RESERVED_NAMES.has(stem)
}

function validateRelPath(raw: string, allowEmpty: boolean): string[] {
  if (raw === '' || (allowEmpty && raw === '.')) {
    if (allowEmpty) return []
    throw new NodeEngineError('INVALID_PATH', 'Relative path must not be empty')
  }
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      throw new NodeEngineError('INVALID_PATH', 'Relative path contains control characters')
    }
    const ch = raw[i]
    if (ch === '\\' || ch === ':') {
      throw new NodeEngineError('INVALID_PATH', `Relative path contains disallowed character ${JSON.stringify(ch)}`)
    }
  }
  if (raw.startsWith('/') || raw.endsWith('/')) {
    throw new NodeEngineError('INVALID_PATH', 'Relative path must not start or end with "/"')
  }
  const segs = raw.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw new NodeEngineError('INVALID_PATH', `Invalid path segment ${JSON.stringify(seg)}`)
    }
    if (process.platform === 'win32') {
      if (seg.endsWith('.') || seg.endsWith(' ')) {
        throw new NodeEngineError('INVALID_PATH', `Windows path segment must not end with dot or space: ${JSON.stringify(seg)}`)
      }
      if (isWindowsReservedName(seg)) {
        throw new NodeEngineError('INVALID_PATH', `Windows reserved device name disallowed: ${JSON.stringify(seg)}`)
      }
    }
  }
  return segs
}

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !isAbsolute(rel))
}

/**
 * Verify EVERY ancestor directory segment from filesystem root downward
 * without following symlinks (allowing only macOS top-level `/var`/`/tmp`/`/etc`
 * -> `private/{var,tmp,etc}` system aliases), aligned with Go `OpenPinnedSubRoot` (B05).
 */
async function verifyAbsoluteDirNoSymlinkAncestors(absDir: string): Promise<string> {
  if (absDir.startsWith('\\\\') || absDir.startsWith('//')) {
    throw new NodeEngineError('INVALID_PATH', 'UNC or device namespace paths are not allowed')
  }
  const parsed = parsePath(absDir)
  const fsRoot = parsed.root
  if (!fsRoot) {
    throw new NodeEngineError('INVALID_PATH', `Path lacks filesystem root: ${absDir}`)
  }
  const rest = absDir.slice(fsRoot.length)
  // On Unix, '\' is a legal filename character; split on both '/' and '\' ONLY on Windows (R2-B04).
  const rawSegs = process.platform === 'win32' ? rest.split(/[\\/]/) : rest.split('/')
  const segs = rawSegs.filter((s) => s.length > 0 && s !== '.')
  let cur = fsRoot

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    if (seg === '..') {
      throw new NodeEngineError('INVALID_PATH', 'Path contains parent traversal')
    }
    if (process.platform === 'win32') {
      if (seg.includes(':') || seg.endsWith('.') || seg.endsWith(' ') || isWindowsReservedName(seg)) {
        throw new NodeEngineError('INVALID_PATH', `Disallowed Windows path segment ${JSON.stringify(seg)}`)
      }
    }

    const candidate = join(cur, seg)
    const st = await lstat(candidate).catch(() => null)
    if (!st) {
      throw new NodeEngineError('INVALID_PATH', `Directory segment does not exist: ${candidate}`)
    }
    if (st.isSymbolicLink()) {
      if (i === 0 && process.platform === 'darwin' && (seg === 'var' || seg === 'tmp' || seg === 'etc')) {
        const target = await readlink(candidate).catch(() => '')
        if (target === `private/${seg}` || target === `/private/${seg}`) {
          const privPath = join(fsRoot, 'private')
          const privSt = await lstat(privPath).catch(() => null)
          if (!privSt || privSt.isSymbolicLink() || !privSt.isDirectory()) {
            throw new NodeEngineError('SYMLINK_REJECTED', `Unexpected macOS /private directory`)
          }
          const realSegPath = join(privPath, seg)
          const realSegSt = await lstat(realSegPath).catch(() => null)
          if (!realSegSt || realSegSt.isSymbolicLink() || !realSegSt.isDirectory()) {
            throw new NodeEngineError('SYMLINK_REJECTED', `Unexpected macOS /private/${seg} directory`)
          }
          cur = realSegPath
          continue
        }
      }
      throw new NodeEngineError('SYMLINK_REJECTED', `Refusing symlink directory segment ${JSON.stringify(seg)}`)
    }
    if (!st.isDirectory()) {
      throw new NodeEngineError('SYMLINK_REJECTED', `Refusing non-directory segment ${JSON.stringify(seg)}`)
    }
    cur = candidate
  }

  return await realpath(cur)
}

async function resolveSafeBaseDir(
  workspaceRoot: string,
  subpath: string = '',
): Promise<{ readonly realRoot: string; readonly realBase: string }> {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0 || workspaceRoot.includes('\0')) {
    throw new NodeEngineError('INVALID_PATH', 'workspaceRoot must be a non-empty path without NUL bytes')
  }
  if (!isAbsolute(workspaceRoot)) {
    throw new NodeEngineError('INVALID_PATH', 'workspaceRoot must be an absolute path')
  }
  if (workspaceRoot.startsWith('\\\\') || workspaceRoot.startsWith('//')) {
    throw new NodeEngineError('INVALID_PATH', 'UNC or Windows device namespace paths are not allowed')
  }
  // Preserve legitimate trailing spaces in workspaceRoot (B05: never .trim()).
  const absRoot = resolve(workspaceRoot)
  const realRoot = await verifyAbsoluteDirNoSymlinkAncestors(absRoot)

  const subSegs = validateRelPath(subpath, true)
  let cur = realRoot
  for (const seg of subSegs) {
    cur = join(cur, seg)
    const st = await lstat(cur).catch(() => null)
    if (!st) {
      throw new NodeEngineError('INVALID_PATH', `Subpath not found: ${subpath}`)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new NodeEngineError('SYMLINK_REJECTED', `Refusing symlink or non-directory subpath segment ${JSON.stringify(seg)}`)
    }
  }
  const realBase = await realpath(cur)
  if (!isWithinRealRoot(realRoot, realBase)) {
    throw new NodeEngineError('SYMLINK_REJECTED', 'Resolved subpath escapes workspaceRoot')
  }
  return { realRoot, realBase }
}

async function readSafeRegularFile(
  realRoot: string,
  realBase: string,
  relPath: string,
  maxBytes: number = MAX_FILE_INSPECT_BYTES,
): Promise<{ readonly data: Buffer; readonly binary: boolean }> {
  const segs = validateRelPath(relPath, false)
  let cur = realBase
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]!)
    const st = await lstat(cur).catch(() => null)
    if (!st) throw new NodeEngineError('NOT_FOUND', `Path not found: ${relPath}`)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new NodeEngineError('SYMLINK_REJECTED', `Refusing symlink directory in ${relPath}`)
    }
  }
  const fullPath = join(cur, segs[segs.length - 1]!)
  const lst = await lstat(fullPath, { bigint: true }).catch(() => null)
  if (!lst) throw new NodeEngineError('NOT_FOUND', `File not found: ${relPath}`)
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new NodeEngineError('SYMLINK_REJECTED', `Refusing symlink or non-regular file: ${relPath}`)
  }
  if (Number(lst.size) > maxBytes) {
    throw new NodeEngineError('FILE_TOO_LARGE', `File exceeds ${maxBytes} bytes: ${relPath}`)
  }

  const realTarget = await realpath(fullPath)
  if (!isWithinRealRoot(realRoot, realTarget) || !isWithinRealRoot(realBase, realTarget)) {
    throw new NodeEngineError('SYMLINK_REJECTED', `File escapes workspace boundary: ${relPath}`)
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0
  const fh = await open(fullPath, fsConstants.O_RDONLY | noFollow | nonBlock)
  try {
    const fst = await fh.stat({ bigint: true })
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new NodeEngineError('TOCTOU_DETECTED', `File identity changed during read: ${relPath}`)
    }
    if (Number(fst.size) > maxBytes) {
      throw new NodeEngineError('FILE_TOO_LARGE', `File exceeds ${maxBytes} bytes: ${relPath}`)
    }
    const buf = Buffer.alloc(Number(fst.size))
    let offset = 0
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    const data = offset === buf.length ? buf : buf.subarray(0, offset)
    const sampleLen = Math.min(data.length, 8192)
    const binary = data.subarray(0, sampleLen).includes(0)
    return { data, binary }
  } finally {
    await fh.close()
  }
}

// ── Non-backtracking linear glob matcher (zero regex compilation / zero ReDoS, I06)

function expandSimpleBraces(raw: string): string[] {
  const openIdx = raw.indexOf('{')
  if (openIdx < 0) return [raw]
  const closeIdx = raw.indexOf('}', openIdx + 1)
  if (closeIdx < 0) return [raw]
  const prefix = raw.slice(0, openIdx)
  const suffix = raw.slice(closeIdx + 1)
  const alts = raw.slice(openIdx + 1, closeIdx).split(',').slice(0, 16)
  const results: string[] = []
  for (const alt of alts) {
    results.push(`${prefix}${alt}${suffix}`)
  }
  return results
}

function matchSegmentLinear(pattern: string, text: string): boolean {
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = -1

  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === '?') {
      pi += 1
      ti += 1
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi
      starTi = ti
      pi += 1
    } else if (pi < pattern.length && pattern[pi] === '[') {
      const close = pattern.indexOf(']', pi + 1)
      if (close > pi + 1) {
        const cls = pattern.slice(pi + 1, close)
        const negate = cls.startsWith('!') || cls.startsWith('^')
        const body = negate ? cls.slice(1) : cls
        const ch = text[ti]!
        let matched = false
        for (let k = 0; k < body.length; k++) {
          if (k + 2 < body.length && body[k + 1] === '-') {
            if (ch >= body[k]! && ch <= body[k + 2]!) matched = true
            k += 2
          } else if (body[k] === ch) {
            matched = true
          }
        }
        if (negate) matched = !matched
        if (matched) {
          pi = close + 1
          ti += 1
          continue
        }
      }
      if (starPi !== -1) {
        pi = starPi + 1
        starTi += 1
        ti = starTi
      } else {
        return false
      }
    } else if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi += 1
      ti += 1
    } else if (starPi !== -1) {
      pi = starPi + 1
      starTi += 1
      ti = starTi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1
  return pi === pattern.length
}

function matchPathLinear(patternSegs: readonly string[], pathSegs: readonly string[]): boolean {
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = -1

  while (ti < pathSegs.length) {
    if (pi < patternSegs.length && patternSegs[pi] === '**') {
      starPi = pi
      starTi = ti
      pi += 1
    } else if (pi < patternSegs.length && matchSegmentLinear(patternSegs[pi]!, pathSegs[ti]!)) {
      pi += 1
      ti += 1
    } else if (starPi !== -1) {
      pi = starPi + 1
      starTi += 1
      ti = starTi
    } else {
      return false
    }
  }
  while (pi < patternSegs.length && patternSegs[pi] === '**') pi += 1
  return pi === patternSegs.length
}

interface CompiledLinearGlob {
  readonly variants: ReadonlyArray<{ readonly hasSlash: boolean; readonly segs: readonly string[]; readonly raw: string }>
}

function compileLinearGlob(rawGlob?: string): CompiledLinearGlob | null {
  if (!rawGlob) return null
  const trimmed = rawGlob.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!trimmed) return null
  if (trimmed.length > MAX_PATTERN_LENGTH) {
    throw new NodeEngineError('INVALID_REQUEST', `Glob exceeds ${MAX_PATTERN_LENGTH} character limit`)
  }
  const expanded = expandSimpleBraces(trimmed)
  return {
    variants: expanded.map((v) => ({
      hasSlash: v.includes('/'),
      segs: v.split('/'),
      raw: v,
    })),
  }
}

function matchLinearGlob(compiled: CompiledLinearGlob | null, relPath: string): boolean {
  if (!compiled) return true
  const pathSegs = relPath.split('/')
  const base = basename(relPath)
  for (const v of compiled.variants) {
    if (!v.hasSlash) {
      if (matchSegmentLinear(v.raw, base)) return true
    } else {
      if (matchPathLinear(v.segs, pathSegs)) return true
    }
  }
  return false
}

function clampNodeWorkers(requested: unknown, fallback: unknown): number {
  const candidate =
    typeof requested === 'number' && Number.isFinite(requested)
      ? requested
      : typeof fallback === 'number' && Number.isFinite(fallback)
        ? fallback
        : 4
  return Math.max(1, Math.min(8, Math.round(candidate)))
}

export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const safeConc = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1
  const limit = Math.max(1, Math.min(8, safeConc, items.length || 1))
  let nextIdx = 0
  let hasError = false
  let firstError: unknown = null
  const runners: Promise<void>[] = []
  for (let w = 0; w < limit; w++) {
    runners.push(
      (async () => {
        while (true) {
          if (hasError) return
          if (signal?.aborted) {
            if (!hasError) {
              hasError = true
              firstError = new NodeEngineError('CANCELLED', 'Turbo Node fallback operation cancelled')
            }
            return
          }
          const idx = nextIdx
          if (idx >= items.length) return
          nextIdx += 1
          try {
            await worker(items[idx]!, idx)
          } catch (err) {
            if (!hasError) {
              hasError = true
              firstError = err
            }
            return
          }
        }
      })(),
    )
  }
  // Wait for ALL started workers to finish their finally blocks and close handles
  // before throwing the first error or letting callers release tokens (Blocking-04).
  const settled = await Promise.allSettled(runners)
  if (hasError) {
    throw firstError
  }
  for (const s of settled) {
    if (s.status === 'rejected') {
      throw s.reason
    }
  }
}

export interface NodeScanPayload {
  readonly subpath?: string
  readonly glob?: string
  readonly maxEntries?: number
  readonly maxDepth?: number
  readonly includeIgnored?: boolean
  readonly includeDirs?: boolean
  readonly maxParallel?: number
}

export interface NodeScanEntry {
  readonly path: string
  readonly isDir: boolean
  readonly size: number
  readonly modTimeNano?: number
}

export async function nodeScan(
  workspaceRoot: string,
  payload: NodeScanPayload,
  defaultParallel: number = 4,
  signal?: AbortSignal,
): Promise<{
  readonly entries: NodeScanEntry[]
  readonly totalFound: number
  readonly truncated: boolean
  readonly skippedSymlinks: number
  readonly skippedIgnored: number
  readonly workersUsed: number
}> {
  throwIfAborted(signal)
  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const glob = compileLinearGlob(payload.glob)
  const maxEntries = Math.max(1, Math.min(50_000, payload.maxEntries ?? 2000))
  const maxDepth = Math.max(1, Math.min(64, payload.maxDepth ?? 32))
  const workers = clampNodeWorkers(payload.maxParallel, defaultParallel)

  const entries: NodeScanEntry[] = []
  let truncated = false
  let skippedSymlinks = 0
  let skippedIgnored = 0

  type QueueItem = { absDir: string; relDir: string; depth: number; expectedDev?: bigint; expectedIno?: bigint }
  const rootLst = await lstat(realBase, { bigint: true }).catch(() => null)
  const queue: QueueItem[] = [
    {
      absDir: realBase,
      relDir: '',
      depth: 0,
      expectedDev: rootLst?.dev,
      expectedIno: rootLst?.ino,
    },
  ]
  let enqueuedDirs = 1

  while (queue.length > 0 && !truncated) {
    throwIfAborted(signal)
    const batch = queue.splice(0, workers * 4)
    await runPool(
      batch,
      workers,
      async (dirJob) => {
        if (truncated) return
        throwIfAborted(signal)

        // Verify directory identity before opening and re-verify via O_DIRECTORY|O_NOFOLLOW handle on Unix (R2-B04).
        const dirLst = await lstat(dirJob.absDir, { bigint: true }).catch(() => null)
        if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
          if (dirLst?.isSymbolicLink()) skippedSymlinks += 1
          return
        }
        if (
          dirJob.expectedDev !== undefined &&
          dirJob.expectedIno !== undefined &&
          (dirLst.dev !== dirJob.expectedDev || dirLst.ino !== dirJob.expectedIno)
        ) {
          throw new NodeEngineError('TOCTOU_DETECTED', `Directory identity changed during scan: ${dirJob.relDir || '.'}`)
        }

        // Hold verified O_DIRECTORY|O_NOFOLLOW handle open across the ENTIRE directory
        // enumeration (never close-before-opendir!) and re-verify dev/ino after opendir
        // and after enumeration, discarding staged entries on any replacement (Blocking-03).
        let pinnedDev = dirLst.dev
        let pinnedIno = dirLst.ino
        let dfh: Awaited<ReturnType<typeof open>> | null = null
        let dirHandle: Awaited<ReturnType<typeof opendir>> | null = null
        try {
          if (process.platform !== 'win32') {
            const dirFlags =
              fsConstants.O_RDONLY |
              (typeof fsConstants.O_DIRECTORY === 'number' ? fsConstants.O_DIRECTORY : 0) |
              (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
            try {
              dfh = await open(dirJob.absDir, dirFlags)
              const dst = await dfh.stat({ bigint: true })
              if (!dst.isDirectory() || dst.dev !== dirLst.dev || dst.ino !== dirLst.ino) {
                throw new NodeEngineError('DIR_REPLACED_DURING_SCAN', `Directory swapped before open: ${dirJob.relDir || '.'}`)
              }
              pinnedDev = dst.dev
              pinnedIno = dst.ino
            } catch (err) {
              if (err instanceof NodeEngineError) throw err
              skippedSymlinks += 1
              return
            }
          }

          const dirReal = await realpath(dirJob.absDir).catch(() => '')
          if (!dirReal || !isWithinRealRoot(realRoot, dirReal) || !isWithinRealRoot(realBase, dirReal)) {
            skippedSymlinks += 1
            return
          }

          try {
            dirHandle = await opendir(dirReal)
          } catch {
            return
          }

          // Immediately re-verify absDir identity against held handle right after opendir (Blocking-03).
          const postOpenLst = await lstat(dirJob.absDir, { bigint: true }).catch(() => null)
          if (
            !postOpenLst ||
            postOpenLst.isSymbolicLink() ||
            !postOpenLst.isDirectory() ||
            postOpenLst.dev !== pinnedDev ||
            postOpenLst.ino !== pinnedIno
          ) {
            throw new NodeEngineError('DIR_REPLACED_DURING_SCAN', `Directory replaced during opendir: ${dirJob.relDir || '.'}`)
          }

          const localEntries: NodeScanEntry[] = []
          const localChildren: QueueItem[] = []
          let localTruncated = false

          for await (const dirent of dirHandle) {
            if (truncated || localTruncated) break
            throwIfAborted(signal)
            const name = dirent.name
            if (dirent.isSymbolicLink()) {
              skippedSymlinks += 1
              continue
            }
            const full = join(dirReal, name)
            const st = await lstat(full, { bigint: true }).catch(() => null)
            if (!st) continue
            if (st.isSymbolicLink()) {
              skippedSymlinks += 1
              continue
            }
            const rel = dirJob.relDir ? `${dirJob.relDir}/${name}` : name
            if (st.isDirectory()) {
              if (!payload.includeIgnored && DEFAULT_IGNORED_DIRS.has(name)) {
                skippedIgnored += 1
                continue
              }
              if (payload.includeDirs && matchLinearGlob(glob, rel)) {
                if (entries.length + localEntries.length >= maxEntries) {
                  localTruncated = true
                  break
                }
                localEntries.push({ path: rel, isDir: true, size: 0, modTimeNano: Number(st.mtimeNs) })
              }
              if (dirJob.depth + 1 <= maxDepth) {
                if (enqueuedDirs + localChildren.length >= MAX_WALK_DIRS) {
                  localTruncated = true
                  break
                }
                localChildren.push({
                  absDir: full,
                  relDir: rel,
                  depth: dirJob.depth + 1,
                  expectedDev: st.dev,
                  expectedIno: st.ino,
                })
              }
              continue
            }
            if (!st.isFile()) continue
            if (matchLinearGlob(glob, rel)) {
              if (entries.length + localEntries.length >= maxEntries) {
                localTruncated = true
                break
              }
              localEntries.push({ path: rel, isDir: false, size: Number(st.size), modTimeNano: Number(st.mtimeNs) })
            }
          }

          // Final post-enumeration identity verification before committing collected entries (Blocking-03).
          const endLst = await lstat(dirJob.absDir, { bigint: true }).catch(() => null)
          if (
            !endLst ||
            endLst.isSymbolicLink() ||
            !endLst.isDirectory() ||
            endLst.dev !== pinnedDev ||
            endLst.ino !== pinnedIno
          ) {
            throw new NodeEngineError('DIR_REPLACED_DURING_SCAN', `Directory replaced during enumeration: ${dirJob.relDir || '.'}`)
          }
          if (dfh) {
            const endFdStat = await dfh.stat({ bigint: true }).catch(() => null)
            if (!endFdStat || endFdStat.dev !== pinnedDev || endFdStat.ino !== pinnedIno) {
              throw new NodeEngineError('DIR_REPLACED_DURING_SCAN', `Directory descriptor drift during scan: ${dirJob.relDir || '.'}`)
            }
          }

          for (const item of localEntries) {
            if (entries.length >= maxEntries) {
              truncated = true
              break
            }
            entries.push(item)
          }
          if (localTruncated) {
            truncated = true
          }
          if (!truncated) {
            for (const ch of localChildren) {
              if (enqueuedDirs >= MAX_WALK_DIRS) {
                truncated = true
                break
              }
              enqueuedDirs += 1
              queue.push(ch)
            }
          }
        } finally {
          if (dirHandle) await dirHandle.close().catch(() => {})
          if (dfh) await dfh.close().catch(() => {})
        }
      },
      signal,
    )
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    entries,
    totalFound: entries.length,
    truncated,
    skippedSymlinks,
    skippedIgnored,
    workersUsed: workers,
  }
}

export interface NodeSearchPayload {
  readonly patterns?: readonly string[]
  readonly pattern?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  readonly include?: string
  readonly subpath?: string
  readonly contextLines?: number
  readonly maxMatches?: number
  readonly maxPerFile?: number
  readonly includeIgnored?: boolean
  readonly maxParallel?: number
}

export async function nodeSearch(
  workspaceRoot: string,
  payload: NodeSearchPayload,
  defaultParallel: number = 4,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  const rawPatterns = (payload.patterns ?? []).filter((p): p is string => typeof p === 'string' && p.length > 0)
  if (rawPatterns.length === 0 && typeof payload.pattern === 'string' && payload.pattern.length > 0) {
    rawPatterns.push(payload.pattern)
  }
  if (rawPatterns.length === 0) {
    throw new NodeEngineError('INVALID_REQUEST', 'search requires at least one non-empty pattern')
  }
  if (rawPatterns.length > MAX_SEARCH_PATTERNS) {
    throw new NodeEngineError('INVALID_REQUEST', `search accepts at most ${MAX_SEARCH_PATTERNS} patterns`)
  }
  for (const pat of rawPatterns) {
    if (Buffer.byteLength(pat, 'utf8') > MAX_PATTERN_LENGTH) {
      throw new NodeEngineError('INVALID_REQUEST', `search pattern exceeds ${MAX_PATTERN_LENGTH} UTF-8 byte limit`)
    }
  }

  const caseSensitive = Boolean(payload.caseSensitive)
  const matchers = rawPatterns.map((raw) => {
    if (payload.literal) {
      const needle = caseSensitive ? raw : raw.toLowerCase()
      return {
        raw,
        find: (line: string): number => (caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(needle)),
      }
    }
    // Use guaranteed O(N*M) Thompson NFA regex engine instead of V8 backtracking RegExp (R2-I06).
    let re: CompiledLinearRegex
    try {
      re = compileLinearRegex(raw, caseSensitive)
    } catch (err) {
      if (err instanceof LinearRegexError) {
        throw new NodeEngineError(err.code, `Invalid search regex ${JSON.stringify(raw)}: ${err.message}`)
      }
      throw new NodeEngineError('INVALID_REQUEST', `Invalid search regex ${JSON.stringify(raw)}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return {
      raw,
      find: (line: string): number => re.findIndex(line),
    }
  })

  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const workers = clampNodeWorkers(payload.maxParallel, defaultParallel)
  const maxMatches = Math.max(1, Math.min(5000, payload.maxMatches ?? 200))
  const maxPerFile = Math.max(1, Math.min(500, payload.maxPerFile ?? 20))
  const contextLines = Math.max(0, Math.min(5, payload.contextLines ?? 0))

  const scanned = await nodeScan(
    workspaceRoot,
    {
      subpath: payload.subpath,
      glob: payload.include,
      maxEntries: 25_000,
      includeIgnored: payload.includeIgnored,
      maxParallel: workers,
    },
    workers,
    signal,
  )

  const matches: Array<{
    path: string
    line: number
    column: number
    patternIndex: number
    pattern: string
    text: string
    before?: string[]
    after?: string[]
  }> = []
  let filesScanned = 0
  let filesMatched = 0
  let skippedBinary = 0
  let skippedLarge = 0
  let skippedSymlinks = scanned.skippedSymlinks
  // Merge scan truncation into search truncated flag (N04).
  let truncated = scanned.truncated

  await runPool(
    scanned.entries,
    workers,
    async (ent) => {
      if (matches.length >= maxMatches || ent.isDir) return
      if (ent.size > MAX_FILE_INSPECT_BYTES) {
        skippedLarge += 1
        return
      }
      let readRes: { readonly data: Buffer; readonly binary: boolean }
      try {
        readRes = await readSafeRegularFile(realRoot, realBase, ent.path, MAX_FILE_INSPECT_BYTES)
      } catch (err) {
        if (err instanceof NodeEngineError) {
          if (err.code === 'FILE_TOO_LARGE') skippedLarge += 1
          else if (err.code === 'SYMLINK_REJECTED') skippedSymlinks += 1
        }
        return
      }
      if (readRes.binary) {
        skippedBinary += 1
        return
      }
      filesScanned += 1
      const lines = readRes.data.toString('utf8').replace(/\r\n/g, '\n').split('\n')
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

      let fileHits = 0
      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i]!
        // Cap per-line scan length by UTF-8 byte size (R2-I06).
        const scanLine = Buffer.byteLength(rawLine, 'utf8') > MAX_SLICE_LINE_BYTES
          ? truncateUtf8Bytes(rawLine, MAX_SLICE_LINE_BYTES).text
          : rawLine
        for (let pi = 0; pi < matchers.length; pi++) {
          const col = matchers[pi]!.find(scanLine)
          if (col < 0) continue
          if (matches.length >= maxMatches) {
            truncated = true
            return
          }
          const preview = Buffer.byteLength(scanLine, 'utf8') > 500
            ? `${truncateUtf8Bytes(scanLine, 497).text}…`
            : scanLine
          const entry: {
            path: string
            line: number
            column: number
            patternIndex: number
            pattern: string
            text: string
            before?: string[]
            after?: string[]
          } = {
            path: ent.path,
            line: i + 1,
            column: col + 1,
            patternIndex: pi,
            pattern: matchers[pi]!.raw,
            text: preview,
          }
          if (contextLines > 0) {
            entry.before = lines.slice(Math.max(0, i - contextLines), i).map((l) => truncateUtf8Bytes(l, 400).text)
            entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((l) => truncateUtf8Bytes(l, 400).text)
          }
          matches.push(entry)
          fileHits += 1
          if (fileHits >= maxPerFile) break
        }
        if (fileHits >= maxPerFile) break
      }
      if (fileHits > 0) filesMatched += 1
    },
    signal,
  )

  matches.sort((a, b) =>
    a.path !== b.path ? (a.path < b.path ? -1 : 1) : a.line !== b.line ? a.line - b.line : a.patternIndex - b.patternIndex,
  )

  return {
    matches,
    filesScanned,
    filesMatched,
    truncated,
    skippedBinary,
    skippedLarge,
    skippedSymlinks,
    cacheHits: 0,
    cacheMisses: filesScanned,
    workersUsed: workers,
  }
}

export interface NodeReadSlicesPayload {
  readonly subpath?: string
  readonly requests: ReadonlyArray<{ readonly path: string; readonly startLine?: number; readonly endLine?: number }>
  readonly maxLines?: number
  readonly maxTotalBytes?: number
  readonly maxParallel?: number
}

export async function nodeReadSlices(
  workspaceRoot: string,
  payload: NodeReadSlicesPayload,
  defaultParallel: number = 4,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  if (!Array.isArray(payload.requests) || payload.requests.length === 0) {
    throw new NodeEngineError('INVALID_REQUEST', 'read_slices requires at least one request')
  }
  if (payload.requests.length > MAX_READ_SLICE_REQUESTS) {
    throw new NodeEngineError('INVALID_REQUEST', `read_slices accepts at most ${MAX_READ_SLICE_REQUESTS} requests per call`)
  }
  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const maxLines = Math.max(1, Math.min(2000, payload.maxLines ?? 400))
  const totalBudget = Math.max(
    1024,
    Math.min(MAX_READ_SLICES_TOTAL_BYTES, payload.maxTotalBytes ?? MAX_READ_SLICES_TOTAL_BYTES),
  )
  const workers = clampNodeWorkers(payload.maxParallel, defaultParallel)

  // Live shared global byte budget across all concurrent slice workers (R2-B05).
  let remainingBudget = totalBudget
  let anyTrunc = false

  const slices: Array<Record<string, unknown>> = new Array(payload.requests.length)
  await runPool(
    payload.requests,
    workers,
    async (spec, idx) => {
      try {
        if (remainingBudget <= 0) {
          anyTrunc = true
          slices[idx] = { path: spec.path, ok: true, totalLines: 0, startLine: 0, endLine: 0, binary: false, truncated: true, content: '' }
          return
        }
        const readRes = await readSafeRegularFile(realRoot, realBase, spec.path, MAX_FILE_INSPECT_BYTES)
        if (readRes.binary) {
          slices[idx] = { path: spec.path, ok: true, totalLines: 0, startLine: 0, endLine: 0, binary: true, truncated: false }
          return
        }
        const lines = readRes.data.toString('utf8').replace(/\r\n/g, '\n').split('\n')
        if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
        const total = lines.length
        if (total === 0) {
          slices[idx] = { path: spec.path, ok: true, totalLines: 0, startLine: 0, endLine: 0, binary: false, truncated: false, content: '' }
          return
        }
        const start = Math.max(1, spec.startLine ?? 1)
        if (start > total) {
          slices[idx] = { path: spec.path, ok: true, totalLines: total, startLine: start, endLine: total, binary: false, truncated: false, content: '' }
          return
        }
        let end = spec.endLine && spec.endLine > 0 ? Math.min(total, spec.endLine) : total
        if (end < start) end = start
        let truncated = false
        if (end - start + 1 > maxLines) {
          end = start + maxLines - 1
          truncated = true
        }
        if (end < total) truncated = true

        const outLines: string[] = []
        let actualEnd = start - 1
        for (let ln = start; ln <= end; ln++) {
          const prefix = `${ln}: `
          const prefixBytes = Buffer.byteLength(prefix, 'utf8')
          const maxTextBytes = Math.max(0, MAX_SLICE_LINE_BYTES - prefixBytes)
          let lineText = lines[ln - 1]!
          // Enforce strict 64 KiB single-line ceiling INCLUDING line number prefix (R2-B05).
          if (Buffer.byteLength(lineText, 'utf8') > maxTextBytes) {
            const ellBytes = 3 // UTF-8 byte length of '…'
            lineText = maxTextBytes > ellBytes
              ? `${truncateUtf8Bytes(lineText, maxTextBytes - ellBytes).text}…`
              : truncateUtf8Bytes(lineText, maxTextBytes).text
            truncated = true
          }
          const formatted = `${prefix}${lineText}`
          const bLen = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0)
          if (bLen > remainingBudget) {
            if (outLines.length === 0 && remainingBudget > 0) {
              const trimmed = truncateUtf8Bytes(formatted, remainingBudget).text
              if (trimmed.length > 0) {
                outLines.push(trimmed)
                remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(trimmed, 'utf8'))
                actualEnd = ln
              }
            }
            truncated = true
            break
          }
          remainingBudget -= bLen
          outLines.push(formatted)
          actualEnd = ln
        }
        if (actualEnd < start) actualEnd = start
        if (truncated) anyTrunc = true
        slices[idx] = {
          path: spec.path,
          ok: true,
          totalLines: total,
          startLine: start,
          endLine: actualEnd,
          binary: false,
          truncated,
          content: outLines.join('\n'),
        }
      } catch (err) {
        const code = err instanceof NodeEngineError ? err.code : 'IO_ERROR'
        slices[idx] = {
          path: spec.path,
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
          totalLines: 0,
          startLine: 0,
          endLine: 0,
          binary: false,
          truncated: false,
        }
      }
    },
    signal,
  )

  return { slices, truncated: anyTrunc, workersUsed: workers }
}

const RE_GO_DECL = /^(?:package\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+|type\s+\w+\s+\S+|(?:const|var)\s+\w+)/
const RE_TS_DECL =
  /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/
const RE_PY_DECL = /^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/
const RE_RUST_DECL = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type)\b/
const RE_JAVA_DECL =
  /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|default|sealed|non-sealed)\s+)*(?:(?:class|interface|enum|record)\s+\w+|(?:[\w<>\[\],.?]+\s+)+[a-zA-Z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{)/
const RE_MD_HEAD = /^(#{1,6})\s+\S/

interface OutlineBudgetTracker {
  remainingSymbols: number
  remainingBytes: number
  hitCap: boolean
}

function extractNodeOutlineBudgeted(
  lang: string,
  lines: readonly string[],
  matchRe: CompiledLinearRegex | null,
  budget: OutlineBudgetTracker,
): Array<{ line: number; kind: string; text: string }> {
  const out: Array<{ line: number; kind: string; text: string }> = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    if (budget.remainingSymbols <= 0 || budget.remainingBytes <= 0) {
      budget.hitCap = true
      break
    }
    const rawLine = lines[i]!
    const raw = Buffer.byteLength(rawLine, 'utf8') > MAX_SLICE_LINE_BYTES
      ? truncateUtf8Bytes(rawLine, MAX_SLICE_LINE_BYTES).text
      : rawLine
    const trimmed = raw.trim()
    if (!trimmed) continue
    let matched = false
    if (lang === 'markdown') {
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        inFence = !inFence
        continue
      }
      matched = !inFence && RE_MD_HEAD.test(trimmed)
    } else if (lang === 'go') {
      matched = RE_GO_DECL.test(raw)
    } else if (lang === 'ts' || lang === 'js') {
      matched = RE_TS_DECL.test(raw)
    } else if (lang === 'python') {
      matched = RE_PY_DECL.test(raw)
    } else if (lang === 'rust') {
      matched = RE_RUST_DECL.test(raw)
    } else if (lang === 'java') {
      matched = !trimmed.startsWith('//') && !trimmed.startsWith('*') && RE_JAVA_DECL.test(raw)
    } else {
      matched = RE_TS_DECL.test(raw) || RE_PY_DECL.test(raw) || RE_GO_DECL.test(raw) || RE_MD_HEAD.test(trimmed)
    }
    if (!matched) continue
    const text = truncateUtf8Bytes(trimmed, 240).text
    if (matchRe && !matchRe.test(text)) continue
    const cost = Buffer.byteLength(text, 'utf8') + 32
    if (budget.remainingSymbols < 1 || budget.remainingBytes < cost) {
      budget.hitCap = true
      break
    }
    budget.remainingSymbols -= 1
    budget.remainingBytes -= cost
    const kind = text.startsWith('#')
      ? 'heading'
      : /\binterface\s/.test(text)
        ? 'interface'
        : /\bclass\s/.test(text)
          ? 'class'
          : /\b(?:func|function|def|fn)\s/.test(text)
            ? 'function'
            : 'decl'
    out.push({ line: i + 1, kind, text })
  }
  return out
}

export interface NodeOutlinePayload {
  readonly paths?: readonly string[]
  readonly subpath?: string
  readonly include?: string
  readonly match?: string
  readonly maxFiles?: number
  readonly maxSymbols?: number
  readonly includeIgnored?: boolean
  readonly maxParallel?: number
}

export async function nodeOutline(
  workspaceRoot: string,
  payload: NodeOutlinePayload,
  defaultParallel: number = 4,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  let matchRe: CompiledLinearRegex | null = null
  if (typeof payload.match === 'string' && payload.match.trim()) {
    if (Buffer.byteLength(payload.match.trim(), 'utf8') > MAX_PATTERN_LENGTH) {
      throw new NodeEngineError('INVALID_REQUEST', `outline match regex exceeds ${MAX_PATTERN_LENGTH} UTF-8 byte limit`)
    }
    try {
      matchRe = compileLinearRegex(payload.match.trim(), false)
    } catch (err) {
      if (err instanceof LinearRegexError) {
        throw new NodeEngineError(err.code, `Invalid outline match regex: ${err.message}`)
      }
      throw new NodeEngineError('INVALID_REQUEST', `Invalid outline match regex: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const maxFiles = Math.max(1, Math.min(2000, payload.maxFiles ?? 200))
  const maxSymbols = Math.max(1, Math.min(10_000, payload.maxSymbols ?? 1000))
  const workers = clampNodeWorkers(payload.maxParallel, defaultParallel)

  const explicit = Array.isArray(payload.paths) && payload.paths.length > 0
  let targets: string[] = []
  let truncated = false

  if (explicit) {
    targets = [...payload.paths!.slice(0, maxFiles)]
    truncated = payload.paths!.length > maxFiles
  } else {
    const scanned = await nodeScan(
      workspaceRoot,
      { subpath: payload.subpath, glob: payload.include, maxEntries: maxFiles * 4, includeIgnored: payload.includeIgnored, maxParallel: workers },
      workers,
      signal,
    )
    truncated = scanned.truncated
    for (const ent of scanned.entries) {
      if (ent.isDir || ent.size > MAX_FILE_INSPECT_BYTES) continue
      const ext = extname(ent.path).toLowerCase()
      if (!payload.include && !(ext in OUTLINE_EXT_LANG)) continue
      targets.push(ent.path)
      if (targets.length >= maxFiles) {
        truncated = true
        break
      }
    }
  }

  // Live shared global symbol + byte budget prevents accumulating huge intermediate arrays (R2-B05, R2-I13).
  const budget: OutlineBudgetTracker = {
    remainingSymbols: maxSymbols,
    remainingBytes: MAX_OUTLINE_TOTAL_BYTES,
    hitCap: false,
  }

  const rawFiles: Array<Record<string, unknown> | null> = new Array(targets.length).fill(null)
  await runPool(
    targets,
    workers,
    async (rel, idx) => {
      if (budget.remainingSymbols <= 0 || budget.remainingBytes <= 0) {
        budget.hitCap = true
        return
      }
      try {
        const readRes = await readSafeRegularFile(realRoot, realBase, rel, MAX_FILE_INSPECT_BYTES)
        if (readRes.binary) return
        const lang = OUTLINE_EXT_LANG[extname(rel).toLowerCase()] ?? 'generic'
        const lines = readRes.data.toString('utf8').replace(/\r\n/g, '\n').split('\n')
        if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
        const symbols = extractNodeOutlineBudgeted(lang, lines, matchRe, budget)
        if (!explicit && symbols.length === 0) return
        rawFiles[idx] = { path: rel, language: lang, totalLines: lines.length, symbols }
      } catch (err) {
        // Propagate regex engine errors (e.g. REGEX_REQUIRES_TURBO_HELPER on step-budget overflow)
        // instead of swallowing or rewriting them as IO_ERROR (I04)!
        if (err instanceof LinearRegexError) {
          throw new NodeEngineError(err.code, err.message)
        }
        if (explicit) {
          rawFiles[idx] = {
            path: rel,
            language: 'unknown',
            totalLines: 0,
            symbols: [],
            code: err instanceof NodeEngineError ? err.code : 'IO_ERROR',
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }
    },
    signal,
  )

  if (budget.hitCap) {
    truncated = true
  }
  const files = rawFiles.filter((item): item is Record<string, unknown> => item !== null)
  return { files, truncated, workersUsed: workers }
}

function isForbiddenEnvKey(k: string): boolean {
  return k.toUpperCase().startsWith('DSH_') || SENSITIVE_ENV_RE.test(k)
}

/**
 * Scrub parent environment matching upstream `@deepseek-ai/dsh-subprocess`:
 * strip all `DSH_*` (case-insensitive) and `KEY|PASSWORD|SECRET|TOKEN`,
 * reject any disallowed or non-string entries in `extra`, and re-verify
 * final merged environment (I01).
 */
export function scrubParentEnv(
  parent: NodeJS.ProcessEnv = process.env,
  extra?: Readonly<Record<string, unknown>>,
  caseInsensitiveKeys: boolean = process.platform === 'win32',
): Record<string, string> {
  const out: Record<string, string> = {}
  const upperToKey = new Map<string, string>()
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue
    if (isForbiddenEnvKey(k)) continue
    if (caseInsensitiveKeys) {
      const uk = k.toUpperCase()
      const prev = upperToKey.get(uk)
      if (prev && prev !== k) {
        delete out[prev]
      }
      upperToKey.set(uk, k)
    }
    out[k] = v
  }
  if (extra) {
    const seenExtraUpper = new Set<string>()
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v !== 'string') {
        throw new NodeEngineError('INVALID_REQUEST', `Environment value for ${JSON.stringify(k)} must be a string`)
      }
      if (!k || k.includes('=') || k.includes('\0') || v.includes('\0')) {
        throw new NodeEngineError('INVALID_REQUEST', `Invalid environment entry ${JSON.stringify(k)}`)
      }
      if (isForbiddenEnvKey(k)) {
        throw new NodeEngineError('INVALID_REQUEST', `Disallowed sensitive or DSH_* env key ${JSON.stringify(k)}`)
      }
      const uk = k.toUpperCase()
      if (seenExtraUpper.has(uk)) {
        throw new NodeEngineError('INVALID_REQUEST', `Ambiguous case-colliding env key ${JSON.stringify(k)}`)
      }
      seenExtraUpper.add(uk)
      if (caseInsensitiveKeys) {
        // Remove any case-colliding parent env key (e.g. parent `Path` when extra sets `PATH`, R2-I04).
        const prev = upperToKey.get(uk)
        if (prev && prev !== k) {
          delete out[prev]
        }
        upperToKey.set(uk, k)
      }
      out[k] = v
    }
  }
  for (const k of Object.keys(out)) {
    if (isForbiddenEnvKey(k)) {
      throw new NodeEngineError('INVALID_REQUEST', `Disallowed env key survived scrub: ${JSON.stringify(k)}`)
    }
  }
  return out
}

export const _internalSep = sep

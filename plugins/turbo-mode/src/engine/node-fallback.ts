/**
 * Phase-1 pure Node 24 concurrent workspace fallback engine for
 * `@dsh-sora/dsh-turbo-mode`.
 *
 * Used automatically whenever `DSH_SORA_TURBO_HELPER` is unset or temporarily
 * unavailable, enforcing the same security boundaries:
 * - Strict workspaceRoot containment + segment-by-segment symlink rejection
 * - Default noisy-directory exclusions (`.git`, `node_modules`, `dist`, ...)
 * - NUL-byte binary file skip & 2 MiB single-file cap
 * - VDI-friendly bounded concurrency (`1..8`) & `AbortSignal` propagation
 * - Direct shell-free `execFile` (`shell: false`, `windowsHide: true`) with
 *   upstream-matched sensitive env scrubbing (`DSH_*` + `KEY|PASSWORD|SECRET|TOKEN`)
 *   and short-grace pipe teardown to avoid orphan pipe hangs.
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/node-fallback
 */

import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_FILE_INSPECT_BYTES = 2 * 1024 * 1024
const MAX_EXEC_STREAM_BYTES = 2 * 1024 * 1024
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
  }
  return segs
}

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !isAbsolute(rel))
}

async function resolveSafeBaseDir(
  workspaceRoot: string,
  subpath: string = '',
): Promise<{ readonly realRoot: string; readonly realBase: string }> {
  const trimmed = workspaceRoot.trim()
  if (!trimmed || !isAbsolute(trimmed) || trimmed.includes('\0')) {
    throw new NodeEngineError('INVALID_PATH', 'workspaceRoot must be an absolute path without NUL bytes')
  }
  const absRoot = resolve(trimmed)
  const rootLst = await lstat(absRoot).catch(() => null)
  if (!rootLst) {
    throw new NodeEngineError('INVALID_PATH', `workspaceRoot does not exist: ${absRoot}`)
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    throw new NodeEngineError('SYMLINK_REJECTED', `workspaceRoot must be a real directory: ${absRoot}`)
  }
  const realRoot = await realpath(absRoot)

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
  if (!isWithinRealRoot(realRoot, realTarget)) {
    throw new NodeEngineError('SYMLINK_REJECTED', `File escapes workspaceRoot: ${relPath}`)
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const fh = await open(fullPath, fsConstants.O_RDONLY | noFollow)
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

function globToRegExp(rawGlob: string): { readonly re: RegExp; readonly hasSlash: boolean } | null {
  const g = rawGlob.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!g) return null
  const hasSlash = g.includes('/')
  let pattern = '^'
  let inBrace = 0
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          pattern += '(?:.*/)?'
          i += 2
        } else {
          pattern += '.*'
          i += 1
        }
      } else {
        pattern += '[^/]*'
      }
    } else if (c === '?') {
      pattern += '[^/]'
    } else if (c === '{') {
      inBrace += 1
      pattern += '(?:'
    } else if (c === '}') {
      if (inBrace > 0) {
        inBrace -= 1
        pattern += ')'
      } else {
        pattern += '\\}'
      }
    } else if (c === ',' && inBrace > 0) {
      pattern += '|'
    } else if ('.+()|\\^$[]'.includes(c)) {
      pattern += `\\${c}`
    } else {
      pattern += c
    }
  }
  pattern += '$'
  return { re: new RegExp(pattern), hasSlash }
}

function matchGlob(compiled: { readonly re: RegExp; readonly hasSlash: boolean } | null, relPath: string): boolean {
  if (!compiled) return true
  return compiled.hasSlash ? compiled.re.test(relPath) : compiled.re.test(basename(relPath))
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const limit = Math.max(1, Math.min(8, concurrency, items.length || 1))
  let nextIdx = 0
  const runners: Promise<void>[] = []
  for (let w = 0; w < limit; w++) {
    runners.push(
      (async () => {
        while (true) {
          throwIfAborted(signal)
          const idx = nextIdx
          if (idx >= items.length) return
          nextIdx += 1
          await worker(items[idx]!, idx)
        }
      })(),
    )
  }
  await Promise.all(runners)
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
  defaultParallel: number,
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
  const { realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const glob = payload.glob ? globToRegExp(payload.glob) : null
  const maxEntries = Math.max(1, Math.min(50_000, payload.maxEntries ?? 2000))
  const maxDepth = Math.max(1, Math.min(64, payload.maxDepth ?? 32))
  const workers = Math.max(1, Math.min(8, payload.maxParallel ?? defaultParallel))

  const entries: NodeScanEntry[] = []
  let truncated = false
  let skippedSymlinks = 0
  let skippedIgnored = 0

  type QueueItem = { absDir: string; relDir: string; depth: number }
  const queue: QueueItem[] = [{ absDir: realBase, relDir: '', depth: 0 }]

  while (queue.length > 0 && !truncated) {
    throwIfAborted(signal)
    const batch = queue.splice(0, workers * 4)
    await runPool(
      batch,
      workers,
      async (dirJob) => {
        if (truncated) return
        throwIfAborted(signal)
        let names: string[]
        try {
          names = await readdir(dirJob.absDir)
        } catch {
          return
        }
        for (const name of names) {
          if (truncated) return
          throwIfAborted(signal)
          const full = join(dirJob.absDir, name)
          const st = await lstat(full).catch(() => null)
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
            if (payload.includeDirs && matchGlob(glob, rel)) {
              if (entries.length >= maxEntries) {
                truncated = true
                return
              }
              entries.push({ path: rel, isDir: true, size: 0, modTimeNano: Math.trunc(st.mtimeMs * 1e6) })
            }
            if (dirJob.depth + 1 <= maxDepth) {
              queue.push({ absDir: full, relDir: rel, depth: dirJob.depth + 1 })
            }
            continue
          }
          if (!st.isFile()) continue
          if (matchGlob(glob, rel)) {
            if (entries.length >= maxEntries) {
              truncated = true
              return
            }
            entries.push({ path: rel, isDir: false, size: st.size, modTimeNano: Math.trunc(st.mtimeMs * 1e6) })
          }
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
  defaultParallel: number,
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

  const caseSensitive = Boolean(payload.caseSensitive)
  const matchers = rawPatterns.map((raw) => {
    if (payload.literal) {
      const needle = caseSensitive ? raw : raw.toLowerCase()
      return {
        raw,
        find: (line: string): number => (caseSensitive ? line.indexOf(needle) : line.toLowerCase().indexOf(needle)),
      }
    }
    let re: RegExp
    try {
      re = new RegExp(raw, caseSensitive ? '' : 'i')
    } catch (err) {
      throw new NodeEngineError('INVALID_REQUEST', `Invalid search regex ${JSON.stringify(raw)}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return {
      raw,
      find: (line: string): number => {
        const m = re.exec(line)
        return m ? m.index : -1
      },
    }
  })

  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const workers = Math.max(1, Math.min(8, payload.maxParallel ?? defaultParallel))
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
  let truncated = false

  await runPool(
    scanned.entries,
    workers,
    async (ent) => {
      if (truncated || ent.isDir) return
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
        const line = lines[i]!
        for (let pi = 0; pi < matchers.length; pi++) {
          const col = matchers[pi]!.find(line)
          if (col < 0) continue
          if (matches.length >= maxMatches) {
            truncated = true
            return
          }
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
            text: line.length > 500 ? `${line.slice(0, 500)}…` : line,
          }
          if (contextLines > 0) {
            entry.before = lines.slice(Math.max(0, i - contextLines), i).map((l) => l.slice(0, 400))
            entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((l) => l.slice(0, 400))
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
  readonly requests: ReadonlyArray<{ readonly path: string; readonly startLine?: number; readonly endLine?: number }>
  readonly maxLines?: number
  readonly maxParallel?: number
}

export async function nodeReadSlices(
  workspaceRoot: string,
  payload: NodeReadSlicesPayload,
  defaultParallel: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  if (!Array.isArray(payload.requests) || payload.requests.length === 0) {
    throw new NodeEngineError('INVALID_REQUEST', 'read_slices requires at least one request')
  }
  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, '')
  const maxLines = Math.max(1, Math.min(2000, payload.maxLines ?? 400))
  const workers = Math.max(1, Math.min(8, payload.maxParallel ?? defaultParallel))

  const slices: Array<Record<string, unknown>> = new Array(payload.requests.length)
  await runPool(
    payload.requests,
    workers,
    async (spec, idx) => {
      try {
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
        const content = lines
          .slice(start - 1, end)
          .map((l, i) => `${start + i}: ${l}`)
          .join('\n')
        slices[idx] = {
          path: spec.path,
          ok: true,
          totalLines: total,
          startLine: start,
          endLine: end,
          binary: false,
          truncated,
          content,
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

  return { slices, workersUsed: workers }
}

const RE_GO_DECL = /^(?:package\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+|type\s+\w+\s+\S+|(?:const|var)\s+\w+)/
const RE_TS_DECL =
  /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/
const RE_PY_DECL = /^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/
const RE_RUST_DECL = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type)\b/
const RE_JAVA_DECL =
  /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|default|sealed|non-sealed)\s+)*(?:(?:class|interface|enum|record)\s+\w+|(?:[\w<>\[\],.?]+\s+)+[a-zA-Z_]\w*\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{)/
const RE_MD_HEAD = /^(#{1,6})\s+\S/

function extractNodeOutline(lang: string, lines: readonly string[], matchRe: RegExp | null) {
  const out: Array<{ line: number; kind: string; text: string }> = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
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
    const text = trimmed.slice(0, 240)
    if (matchRe && !matchRe.test(text)) continue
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
  defaultParallel: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  let matchRe: RegExp | null = null
  if (typeof payload.match === 'string' && payload.match.trim()) {
    try {
      matchRe = new RegExp(payload.match.trim(), 'i')
    } catch (err) {
      throw new NodeEngineError('INVALID_REQUEST', `Invalid outline match regex: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const { realRoot, realBase } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const maxFiles = Math.max(1, Math.min(2000, payload.maxFiles ?? 200))
  const maxSymbols = Math.max(1, Math.min(10_000, payload.maxSymbols ?? 1000))
  const workers = Math.max(1, Math.min(8, payload.maxParallel ?? defaultParallel))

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

  const rawFiles: Array<Record<string, unknown> | null> = new Array(targets.length).fill(null)
  await runPool(
    targets,
    workers,
    async (rel, idx) => {
      try {
        const readRes = await readSafeRegularFile(realRoot, realBase, rel, MAX_FILE_INSPECT_BYTES)
        if (readRes.binary) return
        const lang = OUTLINE_EXT_LANG[extname(rel).toLowerCase()] ?? 'generic'
        const lines = readRes.data.toString('utf8').replace(/\r\n/g, '\n').split('\n')
        if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
        const symbols = extractNodeOutline(lang, lines, matchRe)
        if (!explicit && symbols.length === 0) return
        rawFiles[idx] = { path: rel, language: lang, totalLines: lines.length, symbols }
      } catch (err) {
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

  const files: Array<Record<string, unknown>> = []
  let symTotal = 0
  for (const item of rawFiles) {
    if (!item) continue
    const syms = Array.isArray(item.symbols) ? item.symbols : []
    if (symTotal + syms.length > maxSymbols) {
      const remain = maxSymbols - symTotal
      if (remain > 0) {
        files.push({ ...item, symbols: syms.slice(0, remain) })
      }
      truncated = true
      break
    }
    symTotal += syms.length
    files.push(item)
  }

  return { files, truncated, workersUsed: workers }
}

/**
 * Scrub parent environment matching upstream `@deepseek-ai/dsh-subprocess`:
 * strip all `DSH_*` (case-insensitive) and `KEY|PASSWORD|SECRET|TOKEN`.
 */
export function scrubParentEnv(
  parent: NodeJS.ProcessEnv = process.env,
  extra?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue
    if (k.toUpperCase().startsWith('DSH_')) continue
    if (SENSITIVE_ENV_RE.test(k)) continue
    out[k] = v
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (!k || k.includes('=') || k.includes('\0') || v.includes('\0')) {
        throw new NodeEngineError('INVALID_REQUEST', `Invalid environment entry ${JSON.stringify(k)}`)
      }
      out[k] = v
    }
  }
  return out
}

export interface NodeExecPayload {
  readonly program: string
  readonly args?: readonly string[]
  readonly subpath?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly graceMs?: number
  readonly env?: Readonly<Record<string, string>>
}

/**
 * Phase-1 fallback direct execution (`shell: false`, `windowsHide: true`,
 * scrubbed env, verified workspace cwd, short-grace pipe destruction on exit).
 */
export async function nodeExec(
  workspaceRoot: string,
  payload: NodeExecPayload,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal)
  const program = typeof payload.program === 'string' ? payload.program.trim() : ''
  if (!program || program.includes('\0')) {
    throw new NodeEngineError('INVALID_REQUEST', 'exec requires a non-empty program')
  }
  const args = Array.isArray(payload.args) ? payload.args.map((a) => String(a)) : []
  for (const a of args) {
    if (a.includes('\0')) throw new NodeEngineError('INVALID_REQUEST', 'exec args must not contain NUL bytes')
  }

  const { realBase: cwd } = await resolveSafeBaseDir(workspaceRoot, payload.subpath ?? '')
  const env = scrubParentEnv(process.env, payload.env)
  const timeoutMs = Math.max(100, Math.min(300_000, payload.timeoutMs ?? 30_000))
  const graceMs = Math.max(50, Math.min(1000, payload.graceMs ?? 200))
  const cap = Math.max(1024, Math.min(MAX_EXEC_STREAM_BYTES, payload.maxOutputBytes ?? MAX_EXEC_STREAM_BYTES))

  const startedAt = Date.now()
  return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(program, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      rejectPromise(new NodeEngineError('EXEC_FAILED', `Failed to spawn ${program}: ${err instanceof Error ? err.message : String(err)}`))
      return
    }

    const stdoutChunks: Buffer[] = []
    let stdoutKept = 0
    let stdoutBytes = 0
    let stdoutTruncated = false

    const stderrChunks: Buffer[] = []
    let stderrKept = 0
    let stderrBytes = 0
    let stderrTruncated = false

    let settled = false
    let timedOut = false
    let cancelled = false
    let orphanReaped = false
    let exitCode = -1
    let graceTimer: ReturnType<typeof setTimeout> | null = null

    const killTree = (): void => {
      if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGTERM') } catch { /* ignore */ }
        setTimeout(() => {
          try { process.kill(-child.pid!, 'SIGKILL') } catch { /* ignore */ }
        }, 60).unref?.()
      } else {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
    }

    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      resolvePromise({
        cwd,
        exitCode,
        timedOut,
        cancelled,
        orphanReaped,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdoutChunks, stdoutKept).toString('utf8'),
        stderr: Buffer.concat(stderrChunks, stderrKept).toString('utf8'),
        stdoutTruncated,
        stderrTruncated,
        stdoutBytes,
        stderrBytes,
      })
    }

    const onAbort = (): void => {
      cancelled = true
      orphanReaped = true
      killTree()
      finish()
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      orphanReaped = true
      killTree()
      finish()
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      const remain = cap - stdoutKept
      if (remain > 0) {
        const take = Math.min(remain, chunk.length)
        stdoutChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
        stdoutKept += take
        if (take < chunk.length) stdoutTruncated = true
      } else {
        stdoutTruncated = true
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      const remain = cap - stderrKept
      if (remain > 0) {
        const take = Math.min(remain, chunk.length)
        stderrChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
        stderrKept += take
        if (take < chunk.length) stderrTruncated = true
      } else {
        stderrTruncated = true
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      signal?.removeEventListener('abort', onAbort)
      rejectPromise(new NodeEngineError('EXEC_FAILED', `Spawn error for ${program}: ${err.message}`))
    })

    child.on('exit', (code) => {
      exitCode = typeof code === 'number' ? code : -1
      // Short drain grace after main process exits, then force-close pipes and reap descendants.
      graceTimer = setTimeout(() => {
        orphanReaped = true
        killTree()
        finish()
      }, graceMs)
      graceTimer.unref?.()
    })

    child.on('close', (code) => {
      if (exitCode === -1 && typeof code === 'number') exitCode = code
      killTree()
      finish()
    })
  })
}

export const _internalSep = sep

/**
 * Concurrent DAG batch scheduler for `sora_turbo_batch`.
 *
 * Security & resource invariants (B02, B03, B04, B05, B07, I10, I11, R2-B02, R2-B05, R2-I10, R2-I11, R2-I12):
 * - Single shared strict validator `validateAndNormalizeBatch` reused identically
 *   by both `isConcurrencySafe` and `runTurboBatch` (rejects missing required fields,
 *   contradictory `op`/`type`, oversized `job.id`, invalid deps, or cycles).
 * - Plugin-instance-level `GlobalConcurrencyPool`: enforces cross-batch total active
 *   worker tokens strictly <= live `maxParallel`.
 * - Dual-point real-time `authorizeExec(job)` re-evaluated both at job dispatch AND
 *   synchronously inside `client.ts` right before `stdin.write()` (R2-B02).
 * - `exec` STRICTLY requires Go Helper (zero Node `exec` fallback, B04 + I04)
 *   and is NEVER replayed on `DISPATCHED_UNKNOWN` / `CANCELLED` / `CLOSED` (B02).
 * - Read-only fallback honors `requireTurboHelper` (`DSH_SORA_REQUIRE_TURBO_HELPER=1`)
 *   and never triggers after plugin disposal / cancellation.
 * - Unified job outcome semantics: non-zero `exitCode`, timeout, cancel, all
 *   read slices failing, or all explicit `outline` targets failing map directly
 *   to `status: 'error'` (I11, R2-I11).
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/dag
 */

import { TurboHelperClient, TurboHelperError, type BeforeWriteAuthorizeFn } from './client.ts'
import { LinearRegexError } from './linear-regex.ts'
import {
  NodeEngineError,
  nodeOutline,
  nodeReadSlices,
  nodeScan,
  nodeSearch,
  type NodeOutlinePayload,
  type NodeReadSlicesPayload,
  type NodeScanPayload,
  type NodeSearchPayload,
} from './node-fallback.ts'

export const MAX_BATCH_JOBS = 16
export const MAX_JOB_ID_BYTES = 64
const MAX_PATTERN_LENGTH = 512
const MAX_SEARCH_PATTERNS = 32
const MAX_READ_REQUESTS = 64
const MAX_OUTLINE_PATHS = 2000

export type TurboJobOp = 'scan' | 'search' | 'read' | 'outline' | 'exec'

export interface TurboBatchJobInput {
  readonly id?: string
  readonly op?: TurboJobOp
  readonly type?: TurboJobOp
  readonly after?: readonly string[]
  readonly afterAny?: readonly string[]
  readonly subpath?: string
  readonly glob?: string
  readonly include?: string
  readonly patterns?: readonly string[]
  readonly pattern?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  readonly contextLines?: number
  readonly maxMatches?: number
  readonly maxPerFile?: number
  readonly maxEntries?: number
  readonly maxDepth?: number
  readonly includeIgnored?: boolean
  readonly includeDirs?: boolean
  readonly requests?: ReadonlyArray<{ readonly path: string; readonly startLine?: number; readonly endLine?: number }>
  readonly path?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly maxLines?: number
  readonly paths?: readonly string[]
  readonly match?: string
  readonly maxFiles?: number
  readonly maxSymbols?: number
  readonly program?: string
  readonly args?: readonly string[]
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly graceMs?: number
  readonly env?: Readonly<Record<string, string>>
}

export interface TurboBatchInput {
  readonly jobs: readonly TurboBatchJobInput[]
  readonly maxParallel?: number
  readonly failFast?: boolean
  readonly compact?: boolean
}

export interface TurboBatchJobOutcome {
  readonly id: string
  readonly op: TurboJobOp
  readonly status: 'ok' | 'error' | 'skipped'
  readonly engine: 'go-helper' | 'node-fallback' | 'none'
  readonly durationMs: number
  readonly data?: Record<string, unknown>
  readonly error?: { readonly code: string; readonly message: string }
}

export interface TurboBatchRunResult {
  readonly workspaceRoot: string
  readonly maxParallel: number
  readonly failFast: boolean
  readonly aborted: boolean
  readonly durationMs: number
  readonly enginesUsed: readonly string[]
  readonly results: readonly TurboBatchJobOutcome[]
}

export type ExecAuthorizationDecision =
  | { readonly ok: true; readonly workspaceRoot: string }
  | { readonly ok: false; readonly code: string; readonly reason: string }

interface PoolWaiter {
  readonly preferred: number
  readonly maxCap: number
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
  readonly resolve: (tokens: number) => void
  readonly reject: (err: Error) => void
  settled: boolean
}

/**
 * Plugin-instance-wide global worker token pool enforcing that simultaneous
 * `sora_turbo_batch` invocations NEVER collectively exceed `config.maxParallel` (R2-B05).
 */
export class GlobalConcurrencyPool {
  private limit: number
  private used = 0
  private readonly waiters: PoolWaiter[] = []

  constructor(initialLimit: number = 4) {
    this.limit = clampPoolLimit(initialLimit)
  }

  get currentLimit(): number {
    return this.limit
  }

  get activeTokens(): number {
    return this.used
  }

  get availableTokens(): number {
    return Math.max(0, this.limit - this.used)
  }

  setLimit(next: number): void {
    this.limit = clampPoolLimit(next)
    this.wake()
  }

  acquire(preferred: number, maxCap: number, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) {
      return Promise.reject(new NodeEngineError('CANCELLED', 'Cancelled while waiting for global worker slot'))
    }
    const want = Math.max(1, Math.min(preferred, maxCap))
    const avail = this.availableTokens
    if (this.waiters.length === 0 && avail > 0) {
      const granted = Math.min(want, avail)
      this.used += granted
      return Promise.resolve(granted)
    }

    return new Promise<number>((resolve, reject) => {
      const waiter: PoolWaiter = {
        preferred: want,
        maxCap: Math.max(1, maxCap),
        signal,
        resolve,
        reject,
        settled: false,
      }
      if (signal) {
        const onAbort = (): void => {
          if (waiter.settled) return
          waiter.settled = true
          const idx = this.waiters.indexOf(waiter)
          if (idx !== -1) this.waiters.splice(idx, 1)
          reject(new NodeEngineError('CANCELLED', 'Cancelled while waiting for global worker slot'))
          this.wake()
        }
        ;(waiter as { onAbort?: () => void }).onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
      this.wake()
    })
  }

  release(tokens: number): void {
    if (tokens <= 0) return
    this.used = Math.max(0, this.used - tokens)
    this.wake()
  }

  private wake(): void {
    while (this.waiters.length > 0 && this.availableTokens > 0) {
      const waiter = this.waiters.shift()!
      if (waiter.settled) continue
      if (waiter.signal?.aborted) {
        waiter.settled = true
        if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
        waiter.reject(new NodeEngineError('CANCELLED', 'Cancelled while waiting for global worker slot'))
        continue
      }
      const avail = this.availableTokens
      const granted = Math.min(Math.max(1, waiter.preferred), waiter.maxCap, avail)
      this.used += granted
      waiter.settled = true
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      waiter.resolve(granted)
    }
  }
}

function clampPoolLimit(n: number): number {
  if (!Number.isFinite(n)) return 4
  return Math.max(1, Math.min(8, Math.round(n)))
}

export interface BatchRuntimeOptions {
  readonly workspaceRoot: string
  readonly defaultMaxParallel: number
  readonly helperClient: TurboHelperClient | null
  readonly signal?: AbortSignal
  /** Real-time authorization callback invoked right before each `exec` job dispatches & before stdin.write (B03/R2-B02). */
  readonly authorizeExec?: (job: TurboBatchJobInput) => ExecAuthorizationDecision
  /** When true (or by default unless `allowUnpinnedNodeFallback: true`), refuse Node read-only fallback (B05, B02). */
  readonly requireTurboHelper?: boolean
  /**
   * Internal test-only opt-in to permit unpinned Node read-only fallback when Go helper is unavailable (B02).
   * Ignored whenever `DSH_SORA_REQUIRE_TURBO_HELPER=1` is set; defaults to `false` (strict fail-closed).
   */
  readonly allowUnpinnedNodeFallback?: boolean
  /** Shared plugin-instance concurrency pool bounding cross-batch parallelism (R2-B05). */
  readonly concurrencyPool?: GlobalConcurrencyPool
}

export interface NormalizedJob {
  readonly index: number
  readonly id: string
  readonly op: TurboJobOp
  readonly after: readonly string[]
  readonly afterAny: readonly string[]
  readonly raw: TurboBatchJobInput
}

const VALID_OPS = new Set<TurboJobOp>(['scan', 'search', 'read', 'outline', 'exec'])

function assertOptionalSafeInteger(val: unknown, label: string): void {
  if (val !== undefined && (typeof val !== 'number' || !Number.isSafeInteger(val))) {
    throw new NodeEngineError('INVALID_REQUEST', `${label} must be a safe integer`)
  }
}

function assertOptionalString(val: unknown, label: string): void {
  if (val !== undefined && typeof val !== 'string') {
    throw new NodeEngineError('INVALID_REQUEST', `${label} must be a string`)
  }
}

function assertOptionalBoolean(val: unknown, label: string): void {
  if (val !== undefined && typeof val !== 'boolean') {
    throw new NodeEngineError('INVALID_REQUEST', `${label} must be a boolean`)
  }
}

function validateJobPayloadStrict(id: string, op: TurboJobOp, raw: TurboBatchJobInput): void {
  assertOptionalString(raw.subpath, `Job ${JSON.stringify(id)} subpath`)
  assertOptionalSafeInteger(raw.timeoutMs, `Job ${JSON.stringify(id)} timeoutMs`)

  switch (op) {
    case 'scan': {
      assertOptionalString(raw.glob, `Job ${JSON.stringify(id)} glob`)
      assertOptionalSafeInteger(raw.maxEntries, `Job ${JSON.stringify(id)} maxEntries`)
      assertOptionalSafeInteger(raw.maxDepth, `Job ${JSON.stringify(id)} maxDepth`)
      assertOptionalBoolean(raw.includeIgnored, `Job ${JSON.stringify(id)} includeIgnored`)
      assertOptionalBoolean(raw.includeDirs, `Job ${JSON.stringify(id)} includeDirs`)
      return
    }
    case 'search': {
      assertOptionalString(raw.include, `Job ${JSON.stringify(id)} include`)
      assertOptionalBoolean(raw.literal, `Job ${JSON.stringify(id)} literal`)
      assertOptionalBoolean(raw.caseSensitive, `Job ${JSON.stringify(id)} caseSensitive`)
      assertOptionalBoolean(raw.includeIgnored, `Job ${JSON.stringify(id)} includeIgnored`)
      assertOptionalSafeInteger(raw.contextLines, `Job ${JSON.stringify(id)} contextLines`)
      assertOptionalSafeInteger(raw.maxMatches, `Job ${JSON.stringify(id)} maxMatches`)
      assertOptionalSafeInteger(raw.maxPerFile, `Job ${JSON.stringify(id)} maxPerFile`)

      const patterns: string[] = []
      if (raw.patterns !== undefined) {
        if (!Array.isArray(raw.patterns)) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} "patterns" must be an array of strings`)
        }
        for (const p of raw.patterns) {
          if (typeof p !== 'string' || p.length === 0) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} has invalid empty/non-string search pattern`)
          }
          if (Buffer.byteLength(p, 'utf8') > MAX_PATTERN_LENGTH) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} search pattern exceeds ${MAX_PATTERN_LENGTH} bytes`)
          }
          patterns.push(p)
        }
      }
      if (raw.pattern !== undefined) {
        if (typeof raw.pattern !== 'string') {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} "pattern" must be a string`)
        }
        if (Buffer.byteLength(raw.pattern, 'utf8') > MAX_PATTERN_LENGTH) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} search pattern exceeds ${MAX_PATTERN_LENGTH} bytes`)
        }
        if (patterns.length === 0 && raw.pattern.length > 0) {
          patterns.push(raw.pattern)
        }
      }
      if (patterns.length === 0) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} search requires at least one non-empty pattern`)
      }
      if (patterns.length > MAX_SEARCH_PATTERNS) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} search accepts at most ${MAX_SEARCH_PATTERNS} patterns`)
      }
      return
    }
    case 'read': {
      assertOptionalSafeInteger(raw.maxLines, `Job ${JSON.stringify(id)} maxLines`)
      assertOptionalSafeInteger(raw.startLine, `Job ${JSON.stringify(id)} startLine`)
      assertOptionalSafeInteger(raw.endLine, `Job ${JSON.stringify(id)} endLine`)

      let count = 0
      if (raw.requests !== undefined) {
        if (!Array.isArray(raw.requests)) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} read "requests" must be an array`)
        }
        for (const req of raw.requests) {
          if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.path !== 'string' || req.path.length === 0) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} read request requires non-empty string path`)
          }
          assertOptionalSafeInteger(req.startLine, `Job ${JSON.stringify(id)} read request startLine`)
          assertOptionalSafeInteger(req.endLine, `Job ${JSON.stringify(id)} read request endLine`)
          count += 1
        }
      }
      if (count === 0) {
        if (typeof raw.path !== 'string' || raw.path.length === 0) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} read requires non-empty "path" or "requests"`)
        }
        count = 1
      }
      if (count > MAX_READ_REQUESTS) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} read accepts at most ${MAX_READ_REQUESTS} slice requests`)
      }
      return
    }
    case 'outline': {
      assertOptionalString(raw.include, `Job ${JSON.stringify(id)} include`)
      assertOptionalString(raw.match, `Job ${JSON.stringify(id)} match`)
      if (typeof raw.match === 'string' && Buffer.byteLength(raw.match, 'utf8') > MAX_PATTERN_LENGTH) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} outline match exceeds ${MAX_PATTERN_LENGTH} bytes`)
      }
      assertOptionalSafeInteger(raw.maxFiles, `Job ${JSON.stringify(id)} maxFiles`)
      assertOptionalSafeInteger(raw.maxSymbols, `Job ${JSON.stringify(id)} maxSymbols`)
      assertOptionalBoolean(raw.includeIgnored, `Job ${JSON.stringify(id)} includeIgnored`)
      if (raw.paths !== undefined) {
        if (!Array.isArray(raw.paths)) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} outline "paths" must be an array of strings`)
        }
        if (raw.paths.length > MAX_OUTLINE_PATHS) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} outline accepts at most ${MAX_OUTLINE_PATHS} paths`)
        }
        for (const p of raw.paths) {
          if (typeof p !== 'string' || p.length === 0) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} outline "paths" must contain non-empty strings`)
          }
        }
      }
      return
    }
    case 'exec': {
      if (typeof raw.program !== 'string' || raw.program.trim().length === 0 || raw.program.includes('\0')) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec requires a non-empty valid "program"`)
      }
      if (raw.args !== undefined) {
        if (!Array.isArray(raw.args)) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec "args" must be an array of strings`)
        }
        for (const a of raw.args) {
          if (typeof a !== 'string' || a.includes('\0')) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec "args" entries must be NUL-free strings`)
          }
        }
      }
      assertOptionalSafeInteger(raw.maxOutputBytes, `Job ${JSON.stringify(id)} maxOutputBytes`)
      assertOptionalSafeInteger(raw.graceMs, `Job ${JSON.stringify(id)} graceMs`)
      if (raw.env !== undefined) {
        if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
          throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec "env" must be a plain object`)
        }
        const seenUpper = new Set<string>()
        for (const [k, v] of Object.entries(raw.env)) {
          if (typeof v !== 'string' || k.length === 0 || k.includes('=') || k.includes('\0') || v.includes('\0')) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec has invalid env entry for ${JSON.stringify(k)}`)
          }
          const uk = k.toUpperCase()
          if (seenUpper.has(uk)) {
            throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} exec has ambiguous case-colliding env key ${JSON.stringify(k)}`)
          }
          seenUpper.add(uk)
        }
      }
    }
  }
}

/**
 * Single side-effect-free strict validator shared identically by `isConcurrencySafe`
 * and `runTurboBatch` (R2-I10, R2-I12).
 */
export function validateAndNormalizeBatch(args: unknown): NormalizedJob[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new NodeEngineError('INVALID_REQUEST', 'batch arguments must be an object')
  }
  const obj = args as Record<string, unknown>
  assertOptionalSafeInteger(obj.maxParallel, 'maxParallel')
  assertOptionalBoolean(obj.failFast, 'failFast')
  assertOptionalBoolean(obj.compact, 'compact')

  const jobs = obj.jobs as readonly TurboBatchJobInput[] | undefined
  if (!Array.isArray(jobs) || jobs.length === 0) {
    throw new NodeEngineError('INVALID_REQUEST', 'jobs must be a non-empty array')
  }
  if (jobs.length > MAX_BATCH_JOBS) {
    throw new NodeEngineError('INVALID_REQUEST', `At most ${MAX_BATCH_JOBS} jobs are allowed per batch (got ${jobs.length})`)
  }

  const seenIds = new Set<string>()
  const normalized: NormalizedJob[] = jobs.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new NodeEngineError('INVALID_REQUEST', `Job at index ${idx} must be an object`)
    }
    if (raw.id !== undefined && typeof raw.id !== 'string') {
      throw new NodeEngineError('INVALID_REQUEST', `Job at index ${idx} "id" must be a string`)
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `job_${idx + 1}`
    if (Buffer.byteLength(id, 'utf8') > MAX_JOB_ID_BYTES) {
      throw new NodeEngineError('INVALID_REQUEST', `Job id ${JSON.stringify(id.slice(0, 32))} exceeds ${MAX_JOB_ID_BYTES} byte limit`)
    }
    if (seenIds.has(id)) {
      throw new NodeEngineError('INVALID_REQUEST', `Duplicate job id ${JSON.stringify(id)}`)
    }
    seenIds.add(id)

    // Reject contradictory `op` and `type` fields (R2-I10).
    if (raw.op !== undefined && raw.type !== undefined && raw.op !== raw.type) {
      throw new NodeEngineError(
        'INVALID_REQUEST',
        `Job ${JSON.stringify(id)} specifies conflicting op=${JSON.stringify(raw.op)} and type=${JSON.stringify(raw.type)}`,
      )
    }

    const opCandidate = raw.op ?? raw.type
    if (typeof opCandidate !== 'string' || !VALID_OPS.has(opCandidate as TurboJobOp)) {
      throw new NodeEngineError(
        'INVALID_REQUEST',
        `Job ${JSON.stringify(id)} has invalid op ${JSON.stringify(opCandidate)} (expected scan|search|read|outline|exec)`,
      )
    }
    const op = opCandidate as TurboJobOp

    if (raw.after !== undefined && !Array.isArray(raw.after)) {
      throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} "after" must be an array of job ids`)
    }
    if (raw.afterAny !== undefined && !Array.isArray(raw.afterAny)) {
      throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} "afterAny" must be an array of job ids`)
    }

    const after: string[] = []
    for (const d of raw.after ?? []) {
      if (typeof d !== 'string' || d.trim().length === 0) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} has invalid dependency entry in "after"`)
      }
      after.push(d.trim())
    }
    const afterAny: string[] = []
    for (const d of raw.afterAny ?? []) {
      if (typeof d !== 'string' || d.trim().length === 0) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(id)} has invalid dependency entry in "afterAny"`)
      }
      afterAny.push(d.trim())
    }

    validateJobPayloadStrict(id, op, raw)

    return { index: idx, id, op, after, afterAny, raw }
  })

  const byId = new Map<string, NormalizedJob>()
  for (const j of normalized) byId.set(j.id, j)

  for (const j of normalized) {
    for (const dep of [...j.after, ...j.afterAny]) {
      if (dep === j.id) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(j.id)} cannot depend on itself`)
      }
      if (!byId.has(dep)) {
        throw new NodeEngineError('INVALID_REQUEST', `Job ${JSON.stringify(j.id)} depends on unknown job ${JSON.stringify(dep)}`)
      }
    }
  }

  const color = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): void => {
    color.set(id, 1)
    const job = byId.get(id)!
    for (const dep of [...job.after, ...job.afterAny]) {
      const c = color.get(dep) ?? 0
      if (c === 1) {
        throw new NodeEngineError('INVALID_REQUEST', `Cycle detected in batch job dependencies involving ${JSON.stringify(dep)}`)
      }
      if (c === 0) visit(dep)
    }
    color.set(id, 2)
  }
  for (const j of normalized) {
    if ((color.get(j.id) ?? 0) === 0) visit(j.id)
  }

  return normalized
}

/**
 * Pure, side-effect-free validator reused by `sora_turbo_batch.isConcurrencySafe`
 * so malformed, empty, missing-field, conflicting-op/type, cyclic, or exec-bearing
 * args always fail closed (I10, R2-I10).
 */
export function isBatchArgsStrictlyReadonlyAndValid(args: unknown): boolean {
  try {
    const normalized = validateAndNormalizeBatch(args)
    return normalized.every((j) => j.op !== 'exec')
  } catch {
    return false
  }
}

function buildGoOpAndPayload(
  job: NormalizedJob,
  perJobParallel: number,
): { readonly goOp: string; readonly payload: Record<string, unknown> } {
  const r = job.raw
  switch (job.op) {
    case 'scan':
      return {
        goOp: 'scan',
        payload: {
          ...(r.subpath ? { subpath: r.subpath } : {}),
          ...(r.glob ? { glob: r.glob } : {}),
          ...(typeof r.maxEntries === 'number' ? { maxEntries: r.maxEntries } : {}),
          ...(typeof r.maxDepth === 'number' ? { maxDepth: r.maxDepth } : {}),
          ...(r.includeIgnored ? { includeIgnored: true } : {}),
          ...(r.includeDirs ? { includeDirs: true } : {}),
          ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
          maxParallel: perJobParallel,
        },
      }
    case 'search':
      return {
        goOp: 'search',
        payload: {
          ...(Array.isArray(r.patterns) ? { patterns: r.patterns } : {}),
          ...(typeof r.pattern === 'string' ? { pattern: r.pattern } : {}),
          ...(r.literal ? { literal: true } : {}),
          ...(r.caseSensitive ? { caseSensitive: true } : {}),
          ...(r.include ? { include: r.include } : {}),
          ...(r.subpath ? { subpath: r.subpath } : {}),
          ...(typeof r.contextLines === 'number' ? { contextLines: r.contextLines } : {}),
          ...(typeof r.maxMatches === 'number' ? { maxMatches: r.maxMatches } : {}),
          ...(typeof r.maxPerFile === 'number' ? { maxPerFile: r.maxPerFile } : {}),
          ...(r.includeIgnored ? { includeIgnored: true } : {}),
          ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
          maxParallel: perJobParallel,
        },
      }
    case 'read': {
      const requests = Array.isArray(r.requests) && r.requests.length > 0
        ? r.requests
        : typeof r.path === 'string' && r.path
          ? [{ path: r.path, ...(typeof r.startLine === 'number' ? { startLine: r.startLine } : {}), ...(typeof r.endLine === 'number' ? { endLine: r.endLine } : {}) }]
          : []
      return {
        goOp: 'read_slices',
        payload: {
          ...(r.subpath ? { subpath: r.subpath } : {}),
          requests,
          ...(typeof r.maxLines === 'number' ? { maxLines: r.maxLines } : {}),
          ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
          maxParallel: perJobParallel,
        },
      }
    }
    case 'outline':
      return {
        goOp: 'outline',
        payload: {
          ...(Array.isArray(r.paths) ? { paths: r.paths } : {}),
          ...(r.subpath ? { subpath: r.subpath } : {}),
          ...(r.include ? { include: r.include } : {}),
          ...(r.match ? { match: r.match } : {}),
          ...(typeof r.maxFiles === 'number' ? { maxFiles: r.maxFiles } : {}),
          ...(typeof r.maxSymbols === 'number' ? { maxSymbols: r.maxSymbols } : {}),
          ...(r.includeIgnored ? { includeIgnored: true } : {}),
          ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
          maxParallel: perJobParallel,
        },
      }
    case 'exec':
      return {
        goOp: 'exec',
        payload: {
          program: r.program ?? '',
          ...(Array.isArray(r.args) ? { args: r.args } : {}),
          ...(r.subpath ? { subpath: r.subpath } : {}),
          ...(typeof r.timeoutMs === 'number' ? { timeoutMs: r.timeoutMs } : {}),
          ...(typeof r.maxOutputBytes === 'number' ? { maxOutputBytes: r.maxOutputBytes } : {}),
          ...(typeof r.graceMs === 'number' ? { graceMs: r.graceMs } : {}),
          ...(r.env ? { env: r.env } : {}),
        },
      }
  }
}

async function runSingleReadonlyJobViaNode(
  job: NormalizedJob,
  workspaceRoot: string,
  perJobParallel: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { payload } = buildGoOpAndPayload(job, perJobParallel)
  switch (job.op) {
    case 'scan':
      return (await nodeScan(workspaceRoot, payload as unknown as NodeScanPayload, perJobParallel, signal)) as unknown as Record<string, unknown>
    case 'search':
      return await nodeSearch(workspaceRoot, payload as unknown as NodeSearchPayload, perJobParallel, signal)
    case 'read':
      return await nodeReadSlices(workspaceRoot, payload as unknown as NodeReadSlicesPayload, perJobParallel, signal)
    case 'outline':
      return await nodeOutline(workspaceRoot, payload as unknown as NodeOutlinePayload, perJobParallel, signal)
    case 'exec':
      throw new NodeEngineError('EXEC_REQUIRES_TURBO_HELPER', 'Direct exec requires the Go turbo helper and cannot degrade to Node')
  }
}

/**
 * Unify job outcome status semantics across exec, read, outline, and standard ops (I11, R2-I11).
 */
function classifyDataOutcome(
  job: NormalizedJob,
  engine: 'go-helper' | 'node-fallback',
  durationMs: number,
  data: Record<string, unknown>,
): TurboBatchJobOutcome {
  if (job.op === 'exec') {
    if (data.cancelled === true) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine,
        durationMs,
        data,
        error: { code: 'CANCELLED', message: 'Command execution was cancelled' },
      }
    }
    if (data.timedOut === true) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine,
        durationMs,
        data,
        error: { code: 'TIMEOUT', message: 'Command execution timed out' },
      }
    }
    if (typeof data.exitCode === 'number' && data.exitCode !== 0) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine,
        durationMs,
        data,
        error: { code: 'EXEC_NONZERO_EXIT', message: `Command exited with code ${data.exitCode}` },
      }
    }
  }

  if (job.op === 'read' && Array.isArray(data.slices) && data.slices.length > 0) {
    const slices = data.slices as Array<{ ok?: boolean; code?: string; error?: string }>
    if (slices.every((s) => s && s.ok === false)) {
      const first = slices[0]
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine,
        durationMs,
        data,
        error: {
          code: first?.code ?? 'READ_ALL_SLICES_FAILED',
          message: first?.error ?? 'All requested file slices failed',
        },
      }
    }
  }

  // R2-I11: Explicit outline target paths where EVERY target file errored -> job error!
  if (job.op === 'outline' && Array.isArray(job.raw.paths) && job.raw.paths.length > 0) {
    const files = Array.isArray(data.files)
      ? (data.files as Array<{ code?: string; error?: string }>)
      : []
    if (files.length === 0 || files.every((f) => f && typeof f.error === 'string' && f.error.length > 0)) {
      const first = files[0]
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine,
        durationMs,
        data,
        error: {
          code: first?.code ?? 'OUTLINE_ALL_FILES_FAILED',
          message: first?.error ?? 'All requested outline target files failed',
        },
      }
    }
  }

  return {
    id: job.id,
    op: job.op,
    status: 'ok',
    engine,
    durationMs,
    data,
  }
}

async function executeOneJob(
  job: NormalizedJob,
  runtime: BatchRuntimeOptions,
  perJobParallel: number,
  signal: AbortSignal,
): Promise<TurboBatchJobOutcome> {
  const startedAt = Date.now()
  if (signal.aborted) {
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'none',
      durationMs: 0,
      error: { code: 'CANCELLED', message: 'Job cancelled before dispatch' },
    }
  }

  // Real-time re-authorization immediately before dispatching EVERY exec job (B03).
  let effectiveWorkspaceRoot = runtime.workspaceRoot
  if (job.op === 'exec') {
    if (!runtime.authorizeExec) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine: 'none',
        durationMs: 0,
        error: { code: 'TURBO_EXEC_DENIED', message: 'Direct exec job is not authorized in this session.' },
      }
    }
    const auth = runtime.authorizeExec(job.raw)
    if (!auth.ok) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine: 'none',
        durationMs: 0,
        error: { code: auth.code, message: auth.reason },
      }
    }
    effectiveWorkspaceRoot = auth.workspaceRoot
  }

  const { goOp, payload } = buildGoOpAndPayload(job, perJobParallel)
  const helper = runtime.helperClient
  // Default STRICT fail-closed requiring kernel os.Root Go Helper (B02):
  // Node fallback is ONLY reachable when explicitly opted in via `allowUnpinnedNodeFallback: true`
  // AND `DSH_SORA_REQUIRE_TURBO_HELPER` is NOT `'1'`.
  const envStrictHelper = process.env.DSH_SORA_REQUIRE_TURBO_HELPER === '1'
  const requireHelper =
    envStrictHelper ||
    (runtime.requireTurboHelper ?? !Boolean(runtime.allowUnpinnedNodeFallback))

  // Exec strictly requires Go Helper (B04 + I04), NEVER replays after dispatch (B02),
  // and re-authorizes synchronously right before stdin.write() (R2-B02).
  if (job.op === 'exec') {
    if (!helper || !helper.isConfigured || helper.isClosed) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine: 'none',
        durationMs: Date.now() - startedAt,
        error: {
          code: helper?.isClosed ? 'TURBO_HELPER_CLOSED' : 'EXEC_REQUIRES_TURBO_HELPER',
          message: helper?.isClosed
            ? 'Turbo helper is closed; direct exec aborted.'
            : 'Direct exec requires an active Go turbo helper (DSH_SORA_TURBO_HELPER); Node fallback for exec is disabled.',
        },
      }
    }

    const expectedRoot = effectiveWorkspaceRoot
    const beforeWriteAuthorize: BeforeWriteAuthorizeFn = () => {
      if (signal.aborted) {
        return { ok: false, code: 'CANCELLED', reason: 'Batch cancelled before exec write' }
      }
      if (!runtime.authorizeExec) {
        return { ok: false, code: 'PERMISSION_REVOKED', reason: 'Direct exec authorizer unavailable' }
      }
      const live = runtime.authorizeExec(job.raw)
      if (!live.ok) {
        return {
          ok: false,
          code: live.code === 'CANCELLED' ? 'CANCELLED' : 'PERMISSION_REVOKED',
          reason: live.reason,
        }
      }
      if (live.workspaceRoot !== expectedRoot) {
        return {
          ok: false,
          code: 'PERMISSION_REVOKED',
          reason: 'Session workspaceRoot changed while exec was queued for write',
        }
      }
      return { ok: true }
    }

    try {
      const data = await helper.call<Record<string, unknown>>(goOp, expectedRoot, payload, {
        timeoutMs: typeof job.raw.timeoutMs === 'number' ? Math.max(2000, job.raw.timeoutMs + 5000) : undefined,
        signal,
        beforeWriteAuthorize,
      })
      return classifyDataOutcome(job, 'go-helper', Date.now() - startedAt, data ?? {})
    } catch (err) {
      let code = 'EXEC_FAILED'
      let phaseNote = ''
      if (err instanceof TurboHelperError) {
        if (err.phase === 'DISPATCHED_UNKNOWN') {
          code = 'DISPATCHED_UNKNOWN'
          phaseNote = ' (command was already dispatched; refusing automatic replay)'
        } else if (err.phase === 'NOT_DISPATCHED' && err.transportFailure) {
          code = 'EXEC_REQUIRES_TURBO_HELPER'
        } else {
          code = err.code
        }
      }
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine: 'go-helper',
        durationMs: Date.now() - startedAt,
        error: { code, message: `${err instanceof Error ? err.message : String(err)}${phaseNote}` },
      }
    }
  }

  // Read-only operations: try Go Helper first when configured and open.
  if (helper && helper.isConfigured) {
    if (helper.isClosed) {
      return {
        id: job.id,
        op: job.op,
        status: 'error',
        engine: 'none',
        durationMs: Date.now() - startedAt,
        error: { code: 'TURBO_HELPER_CLOSED', message: 'Turbo helper client is closed; refusing fallback after shutdown' },
      }
    }
    try {
      const data = await helper.call<Record<string, unknown>>(goOp, effectiveWorkspaceRoot, payload, {
        timeoutMs: typeof job.raw.timeoutMs === 'number' ? Math.max(2000, job.raw.timeoutMs + 5000) : undefined,
        signal,
      })
      return classifyDataOutcome(job, 'go-helper', Date.now() - startedAt, data ?? {})
    } catch (err) {
      if (err instanceof TurboHelperError) {
        if (err.phase === 'CLOSED' || err.phase === 'CANCELLED' || err.phase === 'APPLICATION' || requireHelper || signal.aborted) {
          return {
            id: job.id,
            op: job.op,
            status: 'error',
            engine: 'go-helper',
            durationMs: Date.now() - startedAt,
            error: {
              code: requireHelper && err.transportFailure ? 'TURBO_HELPER_REQUIRED' : err.code,
              message: err.message,
            },
          }
        }
      } else {
        return {
          id: job.id,
          op: job.op,
          status: 'error',
          engine: 'go-helper',
          durationMs: Date.now() - startedAt,
          error: { code: 'IO_ERROR', message: err instanceof Error ? err.message : String(err) },
        }
      }
    }
  } else if (requireHelper) {
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'none',
      durationMs: Date.now() - startedAt,
      error: {
        code: 'TURBO_HELPER_REQUIRED',
        message: 'Go turbo helper (os.Root) is required for workspace operations; unpinned Node fallback is disabled by default',
      },
    }
  }

  if (signal.aborted || helper?.isClosed) {
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'none',
      durationMs: Date.now() - startedAt,
      error: { code: 'CANCELLED', message: 'Batch cancelled or closed before fallback execution' },
    }
  }

  try {
    const data = await runSingleReadonlyJobViaNode(job, effectiveWorkspaceRoot, perJobParallel, signal)
    return classifyDataOutcome(job, 'node-fallback', Date.now() - startedAt, data)
  } catch (err) {
    const code = err instanceof NodeEngineError || err instanceof LinearRegexError ? err.code : 'IO_ERROR'
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'node-fallback',
      durationMs: Date.now() - startedAt,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    }
  }
}

/**
 * Run a DAG of workspace jobs respecting the plugin-wide `GlobalConcurrencyPool`
 * (cross-batch total worker tokens <= live `maxParallel`), dependencies, failFast,
 * live dual-point exec authorization, and AbortSignal cancellation.
 */
export async function runTurboBatch(
  input: TurboBatchInput,
  runtime: BatchRuntimeOptions,
): Promise<TurboBatchRunResult> {
  const startedAt = Date.now()
  const jobs = validateAndNormalizeBatch(input)
  const batchMaxParallel = Math.max(
    1,
    Math.min(8, typeof input.maxParallel === 'number' && Number.isFinite(input.maxParallel) ? Math.round(input.maxParallel) : runtime.defaultMaxParallel),
  )
  const pool = runtime.concurrencyPool ?? new GlobalConcurrencyPool(batchMaxParallel)
  const failFast = Boolean(input.failFast)

  const batchController = new AbortController()
  const parentSignal = runtime.signal
  const onParentAbort = (): void => {
    batchController.abort(parentSignal?.reason ?? new Error('Batch cancelled'))
  }
  if (parentSignal) {
    if (parentSignal.aborted) {
      batchController.abort(parentSignal.reason ?? new Error('Batch cancelled'))
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const outcomes = new Map<string, TurboBatchJobOutcome>()
  const started = new Set<string>()
  const enginesUsed = new Set<string>()
  let running = 0
  let batchUsedTokens = 0
  let failedOnce = false

  try {
    await new Promise<void>((resolveAll) => {
      const schedule = (): void => {
        // Resolve skipped jobs deterministically before launching new work.
        let progress = true
        while (progress) {
          progress = false
          for (const job of jobs) {
            if (started.has(job.id) || outcomes.has(job.id)) continue

            if (batchController.signal.aborted) {
              outcomes.set(job.id, {
                id: job.id,
                op: job.op,
                status: 'skipped',
                engine: 'none',
                durationMs: 0,
                error: { code: 'CANCELLED', message: 'Skipped due to batch cancellation or failFast' },
              })
              progress = true
              continue
            }

            const allAfterSettled = job.after.every((d) => outcomes.has(d))
            const allAfterAnySettled = job.afterAny.every((d) => outcomes.has(d))
            if (!allAfterSettled || !allAfterAnySettled) continue

            const failedDep = job.after.find((d) => {
              const depOutcome = outcomes.get(d)
              return !depOutcome || depOutcome.status !== 'ok'
            })
            if (failedDep) {
              outcomes.set(job.id, {
                id: job.id,
                op: job.op,
                status: 'skipped',
                engine: 'none',
                durationMs: 0,
                error: { code: 'DEPENDENCY_FAILED', message: `Skipped because dependency "${failedDep}" did not succeed` },
              })
              progress = true
            }
          }
        }

        if (outcomes.size === jobs.length && running === 0) {
          resolveAll()
          return
        }

        if (batchController.signal.aborted) {
          return
        }

        const batchRemainingBudget = batchMaxParallel - batchUsedTokens
        if (batchRemainingBudget <= 0 || running >= batchMaxParallel) {
          return
        }

        const readyQueue = jobs.filter(
          (job) =>
            !started.has(job.id)
            && !outcomes.has(job.id)
            && job.after.every((d) => outcomes.has(d))
            && job.afterAny.every((d) => outcomes.has(d)),
        )

        let remainingReady = readyQueue.length
        for (const job of readyQueue) {
          const curBatchBudget = batchMaxParallel - batchUsedTokens
          if (curBatchBudget <= 0 || running >= batchMaxParallel || batchController.signal.aborted) break

          const shareCount = Math.min(remainingReady, curBatchBudget)
          // Synchronously reserve the full local batch ceiling upfront (never split 1 + async top-up!)
          // so two concurrent scans under global=8 / batch=4 strictly total <= 4 (Blocking-04).
          const localCap = job.op === 'exec'
            ? 1
            : Math.max(1, Math.floor(curBatchBudget / Math.max(1, shareCount)))

          started.add(job.id)
          running += 1
          batchUsedTokens += localCap
          remainingReady -= 1

          void (async () => {
            let localHeld = localCap
            let acquired = 0
            try {
              acquired = await pool.acquire(localCap, localCap, batchController.signal)
              // Return any unused local batch reservation immediately if global pool granted fewer tokens.
              const excess = localHeld - acquired
              if (excess > 0) {
                batchUsedTokens = Math.max(0, batchUsedTokens - excess)
                localHeld = acquired
                schedule()
              }
              const outcome = await executeOneJob(job, runtime, acquired, batchController.signal)
              outcomes.set(job.id, outcome)
              if (outcome.engine !== 'none') enginesUsed.add(outcome.engine)
              if (outcome.status !== 'ok') {
                failedOnce = true
                if (failFast && !batchController.signal.aborted) {
                  batchController.abort(new Error(`failFast triggered by job ${job.id}`))
                }
              }
            } catch (err) {
              const code = err instanceof NodeEngineError ? err.code : 'CANCELLED'
              outcomes.set(job.id, {
                id: job.id,
                op: job.op,
                status: 'error',
                engine: 'none',
                durationMs: 0,
                error: { code, message: err instanceof Error ? err.message : String(err) },
              })
              failedOnce = true
            } finally {
              if (acquired > 0) {
                pool.release(acquired)
              }
              if (localHeld > 0) {
                batchUsedTokens = Math.max(0, batchUsedTokens - localHeld)
              }
              running -= 1
              schedule()
            }
          })()
        }

        if (outcomes.size === jobs.length && running === 0) {
          resolveAll()
        }
      }

      schedule()
    })
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort)
  }

  const ordered = jobs.map((j) => outcomes.get(j.id)!)
  return {
    workspaceRoot: runtime.workspaceRoot,
    maxParallel: Math.min(batchMaxParallel, pool.currentLimit),
    failFast,
    aborted: batchController.signal.aborted && !failedOnce,
    durationMs: Date.now() - startedAt,
    enginesUsed: [...enginesUsed],
    results: ordered,
  }
}

/**
 * Concurrent DAG batch scheduler for `sora_turbo_batch`.
 *
 * Security & resource invariants (B02, B03, B04, B05, B07, I10, I11):
 * - Pure side-effect-free `validateBatchArgsShape` reused by `isConcurrencySafe`.
 * - Shared global integer worker token pool: sum of worker tokens across all
 *   simultaneously running jobs NEVER exceeds `maxParallel`.
 * - Real-time `authorizeExec(job)` re-evaluated immediately before dispatching
 *   EVERY `exec` job (catches mid-batch permission revocation or workspace change).
 * - `exec` STRICTLY requires Go Helper (zero Node `exec` fallback, B04 + I04)
 *   and is NEVER replayed on `DISPATCHED_UNKNOWN` / `CANCELLED` / `CLOSED` (B02).
 * - Read-only fallback honors `requireTurboHelper` (`DSH_SORA_REQUIRE_TURBO_HELPER=1`)
 *   and never triggers after plugin disposal / cancellation.
 * - Unified job outcome semantics: non-zero `exitCode`, timeout, cancel, or all
 *   read slices failing all map directly to `status: 'error'` (I11).
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/dag
 */

import { TurboHelperClient, TurboHelperError } from './client.ts'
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

export interface BatchRuntimeOptions {
  readonly workspaceRoot: string
  readonly defaultMaxParallel: number
  readonly helperClient: TurboHelperClient | null
  readonly signal?: AbortSignal
  /** Real-time authorization callback invoked right before each `exec` job dispatches (B03). */
  readonly authorizeExec?: (job: TurboBatchJobInput) => ExecAuthorizationDecision
  /** When true (or DSH_SORA_REQUIRE_TURBO_HELPER=1), refuse Node read-only fallback (B05). */
  readonly requireTurboHelper?: boolean
}

interface NormalizedJob {
  readonly index: number
  readonly id: string
  readonly op: TurboJobOp
  readonly after: readonly string[]
  readonly afterAny: readonly string[]
  readonly raw: TurboBatchJobInput
}

const VALID_OPS = new Set<TurboJobOp>(['scan', 'search', 'read', 'outline', 'exec'])

function normalizeAndValidateDag(jobs: readonly TurboBatchJobInput[]): NormalizedJob[] {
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
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `job_${idx + 1}`
    if (seenIds.has(id)) {
      throw new NodeEngineError('INVALID_REQUEST', `Duplicate job id ${JSON.stringify(id)}`)
    }
    seenIds.add(id)

    const opCandidate = raw.op ?? raw.type
    if (typeof opCandidate !== 'string' || !VALID_OPS.has(opCandidate as TurboJobOp)) {
      throw new NodeEngineError(
        'INVALID_REQUEST',
        `Job ${JSON.stringify(id)} has invalid op ${JSON.stringify(opCandidate)} (expected scan|search|read|outline|exec)`,
      )
    }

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
    return { index: idx, id, op: opCandidate as TurboJobOp, after, afterAny, raw }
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
 * so malformed, empty, unknown-op, cyclic, or exec-bearing args always fail closed (I10).
 */
export function isBatchArgsStrictlyReadonlyAndValid(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const jobs = (args as { jobs?: unknown }).jobs
  try {
    const normalized = normalizeAndValidateDag(jobs as readonly TurboBatchJobInput[])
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
 * Unify job outcome status semantics across exec, read, and standard ops (I11).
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
  const requireHelper = runtime.requireTurboHelper ?? process.env.DSH_SORA_REQUIRE_TURBO_HELPER === '1'

  // Exec strictly requires Go Helper (B04 + I04) and NEVER replays after dispatch (B02).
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
    // Validate env values are strings before marshaling (I01).
    if (job.raw.env && typeof job.raw.env === 'object') {
      for (const [k, v] of Object.entries(job.raw.env)) {
        if (typeof v !== 'string') {
          return {
            id: job.id,
            op: job.op,
            status: 'error',
            engine: 'none',
            durationMs: Date.now() - startedAt,
            error: { code: 'INVALID_REQUEST', message: `exec env value for ${JSON.stringify(k)} must be a string` },
          }
        }
      }
    }
    try {
      const data = await helper.call<Record<string, unknown>>(goOp, effectiveWorkspaceRoot, payload, {
        timeoutMs: typeof job.raw.timeoutMs === 'number' ? Math.max(2000, job.raw.timeoutMs + 5000) : undefined,
        signal,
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
        // NEVER fall back on CLOSED, CANCELLED, APPLICATION errors, or when helper is strictly required (B02 + B05).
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
      // Safe read-only fallback on transport failure when helper is not strictly required & not closed.
    }
  } else if (requireHelper) {
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'none',
      durationMs: Date.now() - startedAt,
      error: { code: 'TURBO_HELPER_REQUIRED', message: 'DSH_SORA_REQUIRE_TURBO_HELPER=1 requires an available Go turbo helper' },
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
    const code = err instanceof NodeEngineError ? err.code : 'IO_ERROR'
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
 * Run a DAG of workspace jobs respecting global worker token budget (sum <= maxParallel),
 * dependencies, failFast, live exec authorization, and AbortSignal cancellation.
 */
export async function runTurboBatch(
  input: TurboBatchInput,
  runtime: BatchRuntimeOptions,
): Promise<TurboBatchRunResult> {
  const startedAt = Date.now()
  const jobs = normalizeAndValidateDag(input.jobs)
  const maxParallel = Math.max(
    1,
    Math.min(8, typeof input.maxParallel === 'number' && Number.isFinite(input.maxParallel) ? Math.round(input.maxParallel) : runtime.defaultMaxParallel),
  )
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
  // Global shared worker token budget (B07): total active tokens ALWAYS <= maxParallel.
  let freeTokens = maxParallel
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

        if (batchController.signal.aborted || freeTokens <= 0) {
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
          if (freeTokens <= 0 || running >= maxParallel || batchController.signal.aborted) break

          // Exact integer token split so sum(allocated) <= maxParallel always holds!
          const shareCount = Math.min(remainingReady, freeTokens)
          const tokens = job.op === 'exec'
            ? 1
            : Math.max(1, Math.floor(freeTokens / Math.max(1, shareCount)))

          started.add(job.id)
          running += 1
          freeTokens -= tokens
          remainingReady -= 1

          void executeOneJob(job, runtime, tokens, batchController.signal).then((outcome) => {
            running -= 1
            freeTokens += tokens
            outcomes.set(job.id, outcome)
            if (outcome.engine !== 'none') enginesUsed.add(outcome.engine)
            if (outcome.status !== 'ok') {
              failedOnce = true
              if (failFast && !batchController.signal.aborted) {
                batchController.abort(new Error(`failFast triggered by job ${job.id}`))
              }
            }
            schedule()
          })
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
    maxParallel,
    failFast,
    aborted: batchController.signal.aborted && !failedOnce,
    durationMs: Date.now() - startedAt,
    enginesUsed: [...enginesUsed],
    results: ordered,
  }
}

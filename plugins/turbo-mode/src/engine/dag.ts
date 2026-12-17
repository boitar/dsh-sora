/**
 * Concurrent DAG batch scheduler for `sora_turbo_batch`.
 *
 * - Supports 1..16 jobs per call with optional `after` (require success) and
 *   `afterAny` (wait for settlement) dependencies and upfront cycle detection.
 * - Enforces VDI-friendly concurrency slots (`1..8`).
 * - Routes jobs to the Phase-2 Go stdio helper when online and transparently
 *   degrades to the Phase-1 Node 24 concurrent engine when the helper is absent
 *   or suffers a transport error.
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/dag
 */

import { TurboHelperClient, TurboHelperError } from './client.ts'
import {
  NodeEngineError,
  nodeExec,
  nodeOutline,
  nodeReadSlices,
  nodeScan,
  nodeSearch,
  type NodeExecPayload,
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

export interface BatchRuntimeOptions {
  readonly workspaceRoot: string
  readonly defaultMaxParallel: number
  readonly helperClient: TurboHelperClient | null
  readonly signal?: AbortSignal
  /** Only true when permission gate explicitly authorized exec jobs. */
  readonly allowExec: boolean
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
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `job_${idx + 1}`
    if (seenIds.has(id)) {
      throw new NodeEngineError('INVALID_REQUEST', `Duplicate job id ${JSON.stringify(id)}`)
    }
    seenIds.add(id)

    const opCandidate = raw.op ?? raw.type
    if (!opCandidate || !VALID_OPS.has(opCandidate)) {
      throw new NodeEngineError(
        'INVALID_REQUEST',
        `Job ${JSON.stringify(id)} has invalid op ${JSON.stringify(opCandidate)} (expected scan|search|read|outline|exec)`,
      )
    }

    const after = Array.isArray(raw.after)
      ? raw.after.filter((d: unknown): d is string => typeof d === 'string' && d.trim().length > 0)
      : []
    const afterAny = Array.isArray(raw.afterAny)
      ? raw.afterAny.filter((d: unknown): d is string => typeof d === 'string' && d.trim().length > 0)
      : []
    return { index: idx, id, op: opCandidate, after, afterAny, raw }
  })

  // Verify every dependency references a declared job and detect cycles via 3-color DFS.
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

async function runSingleJobViaNode(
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
      return await nodeExec(workspaceRoot, payload as unknown as NodeExecPayload, signal)
  }
}

async function executeOneJob(
  job: NormalizedJob,
  runtime: BatchRuntimeOptions,
  perJobParallel: number,
  signal: AbortSignal,
): Promise<TurboBatchJobOutcome> {
  const startedAt = Date.now()
  if (job.op === 'exec' && !runtime.allowExec) {
    return {
      id: job.id,
      op: job.op,
      status: 'error',
      engine: 'none',
      durationMs: 0,
      error: { code: 'TURBO_EXEC_DENIED', message: 'Direct exec job is not permitted in this session.' },
    }
  }

  const { goOp, payload } = buildGoOpAndPayload(job, perJobParallel)
  const helper = runtime.helperClient

  if (helper && helper.isConfigured) {
    try {
      const data = await helper.call<Record<string, unknown>>(goOp, runtime.workspaceRoot, payload, {
        timeoutMs: typeof job.raw.timeoutMs === 'number' ? Math.max(2000, job.raw.timeoutMs + 5000) : undefined,
        signal,
      })
      return {
        id: job.id,
        op: job.op,
        status: 'ok',
        engine: 'go-helper',
        durationMs: Date.now() - startedAt,
        data: data ?? {},
      }
    } catch (err) {
      if (!(err instanceof TurboHelperError) || !err.transportFailure) {
        const code = err instanceof TurboHelperError ? err.code : 'IO_ERROR'
        return {
          id: job.id,
          op: job.op,
          status: 'error',
          engine: 'go-helper',
          durationMs: Date.now() - startedAt,
          error: { code, message: err instanceof Error ? err.message : String(err) },
        }
      }
      // Transport failure (helper unavailable/crashed) -> seamlessly degrade to Phase-1 Node engine!
    }
  }

  try {
    const data = await runSingleJobViaNode(job, runtime.workspaceRoot, perJobParallel, signal)
    return {
      id: job.id,
      op: job.op,
      status: 'ok',
      engine: 'node-fallback',
      durationMs: Date.now() - startedAt,
      data,
    }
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
 * Run a DAG of workspace jobs respecting concurrency bounds, dependencies,
 * failFast, and AbortSignal cancellation.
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
  let failedOnce = false

  const isJobFailedOutcome = (outcome: TurboBatchJobOutcome): boolean => {
    if (outcome.status !== 'ok') return true
    if (outcome.op === 'exec' && outcome.data && typeof outcome.data.exitCode === 'number' && outcome.data.exitCode !== 0) {
      return true
    }
    return false
  }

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
              return !depOutcome || isJobFailedOutcome(depOutcome)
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

        for (const job of jobs) {
          if (running >= maxParallel) break
          if (started.has(job.id) || outcomes.has(job.id)) continue
          if (batchController.signal.aborted) break

          const ready =
            job.after.every((d) => outcomes.has(d)) &&
            job.afterAny.every((d) => outcomes.has(d))
          if (!ready) continue

          started.add(job.id)
          running += 1
          const perJobWorkers = Math.max(1, Math.min(maxParallel, Math.ceil(maxParallel / Math.min(jobs.length, maxParallel))))

          void executeOneJob(job, runtime, perJobWorkers, batchController.signal).then((outcome) => {
            running -= 1
            outcomes.set(job.id, outcome)
            if (outcome.engine !== 'none') enginesUsed.add(outcome.engine)
            if (isJobFailedOutcome(outcome)) {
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

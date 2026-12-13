/**
 * Host controller for the reusable session-import background scan Worker.
 *
 * - Dynamically resolves `./scan-worker.ts` (dev / Node 24 TS tests) or
 *   `./scan-worker.js` (compiled `lib/` runtime bundles) via `import.meta.url`.
 * - Supports synchronous cancellation via `SharedArrayBuffer` + `Atomics` plus
 *   structured `cancel` messages.
 * - Keeps the Worker warm across back-to-back scans so the in-worker LRU summary
 *   cache hits in milliseconds, while `.unref()`ing when idle and enforcing a
 *   clean idle timeout + explicit `dispose()` (`terminate()`) for zero residue.
 * - Automatically falls back to main-thread cooperative execution (`setImmediate`
 *   yielding) if Worker spawning is unavailable in a restricted runtime.
 *
 * @module @dsh-sora/dsh-session-import/core/scan-worker-host
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import {
  runCoordinatedScan,
  type CachedFileParseOutcome,
  type CoordinatedScanRequest,
  type CoordinatedScanResponse,
} from './scan-coordinator.ts'
import type { WorkerInboundMessage, WorkerOutboundMessage } from './scan-worker.ts'
import { SummaryLruCache } from './summary-cache.ts'
import type { ScanProgress } from './types.ts'

export const DEFAULT_WORKER_IDLE_MS = 30_000

export class ScanAbortedError extends Error {
  readonly code = 'SCAN_ABORTED'

  constructor(message: string = 'Scan cancelled') {
    super(message)
    this.name = 'ScanAbortedError'
  }
}

/** Resolve the sibling scan-worker module URL across both `src/*.ts` and compiled `lib/*.js`. */
export function resolveScanWorkerUrl(): URL | undefined {
  const primaryExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  const fallbackExt = primaryExt === '.ts' ? '.js' : '.ts'

  const primary = new URL(`./scan-worker${primaryExt}`, import.meta.url)
  try {
    if (existsSync(fileURLToPath(primary))) return primary
  } catch {
    // Ignore URL conversion issues
  }

  const fallback = new URL(`./scan-worker${fallbackExt}`, import.meta.url)
  try {
    if (existsSync(fileURLToPath(fallback))) return fallback
  } catch {
    // Ignore
  }

  return undefined
}

interface PendingJob {
  readonly scanId: string
  readonly worker: Worker
  readonly generation: number
  readonly abortView?: Int32Array
  readonly onProgress?: (progress: ScanProgress) => void
  readonly resolve: (resp: CoordinatedScanResponse) => void
  readonly reject: (err: Error) => void
  readonly cleanupAbortListener?: () => void
}

export class ScanWorkerHost {
  private readonly idleTimeoutMs: number
  private readonly fallbackCache = new SummaryLruCache<CachedFileParseOutcome>()
  private worker: Worker | null = null
  private workerGeneration = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private workerDisabled = false
  private pending = new Map<string, PendingJob>()

  constructor(options: { readonly idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_MS)
  }

  get hasLiveWorker(): boolean {
    return this.worker !== null
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer()
    if (!this.worker || this.pending.size > 0) return
    this.worker.unref()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pending.size === 0 && this.worker) {
        const w = this.worker
        this.worker = null
        void w.terminate().catch(() => {})
      }
    }, this.idleTimeoutMs)
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref()
    }
  }

  private ensureWorker(): Worker | null {
    if (this.disposed || this.workerDisabled) return null
    if (this.worker) return this.worker

    const workerUrl = resolveScanWorkerUrl()
    if (!workerUrl) {
      this.workerDisabled = true
      return null
    }

    try {
      // Only forward a strict allowlist of Worker-safe flags (never `--input-type`,
      // `--test-*`, `--secure-heap`, `--node-snapshot`, etc., which cause
      // `ERR_WORKER_INVALID_EXEC_ARGV` and silent main-thread fallback).
      const sanitizedExecArgv: string[] = []
      for (let i = 0; i < process.execArgv.length; i += 1) {
        const arg = process.execArgv[i]!
        if (
          arg === '--experimental-strip-types'
          || arg === '--no-experimental-strip-types'
          || arg === '--no-warnings'
          || arg.startsWith('--conditions=')
        ) {
          sanitizedExecArgv.push(arg)
        } else if (arg === '--conditions' && i + 1 < process.execArgv.length) {
          sanitizedExecArgv.push(arg, process.execArgv[i + 1]!)
          i += 1
        }
      }
      const worker = new Worker(workerUrl, { execArgv: sanitizedExecArgv })
      const generation = ++this.workerGeneration

      const failPendingForWorker = (targetWorker: Worker, targetGen: number, err: Error): void => {
        const toFail: PendingJob[] = []
        for (const [id, job] of this.pending.entries()) {
          if (job.worker === targetWorker && job.generation === targetGen) {
            this.pending.delete(id)
            toFail.push(job)
          }
        }
        for (const job of toFail) {
          job.cleanupAbortListener?.()
          job.reject(err)
        }
      }

      worker.on('message', (msg: WorkerOutboundMessage) => {
        if (!msg || typeof msg !== 'object') return
        const job = this.pending.get(msg.scanId)
        if (!job || job.worker !== worker || job.generation !== generation) return

        if (msg.type === 'progress') {
          job.onProgress?.(msg.progress)
          return
        }

        this.pending.delete(msg.scanId)
        job.cleanupAbortListener?.()
        if (this.pending.size === 0 && this.worker === worker) {
          this.scheduleIdleShutdown()
        }

        if (msg.type === 'result') {
          job.resolve(msg.response)
        } else if (msg.type === 'aborted') {
          job.reject(new ScanAbortedError())
        } else if (msg.type === 'error') {
          job.reject(new Error(msg.message))
        }
      })

      worker.on('error', (err) => {
        if (this.worker === worker) {
          this.worker = null
          this.clearIdleTimer()
        }
        failPendingForWorker(worker, generation, err instanceof Error ? err : new Error(String(err)))
      })

      worker.on('exit', (code) => {
        if (this.worker === worker) {
          this.worker = null
          this.clearIdleTimer()
        }
        failPendingForWorker(worker, generation, new Error(`Scan worker exited unexpectedly (code=${code})`))
      })

      this.worker = worker
      return worker
    } catch {
      this.workerDisabled = true
      return null
    }
  }

  async runScan(
    request: CoordinatedScanRequest,
    options: {
      readonly signal?: AbortSignal
      readonly onProgress?: (progress: ScanProgress) => void
      readonly useWorker?: boolean
    } = {},
  ): Promise<CoordinatedScanResponse> {
    if (options.signal?.aborted) {
      throw new ScanAbortedError()
    }

    const useWorker = options.useWorker !== false && !this.disposed
    const worker = useWorker ? this.ensureWorker() : null

    if (!worker) {
      // Safe main-thread cooperative fallback with setImmediate yielding and LRU cache.
      const res = await runCoordinatedScan(request, {
        cache: this.fallbackCache,
        signal: options.signal,
        onProgress: options.onProgress,
        yieldToEventLoop: true,
      })
      if (options.signal?.aborted) {
        throw new ScanAbortedError()
      }
      return res
    }

    this.clearIdleTimer()
    worker.ref()

    let abortBuffer: SharedArrayBuffer | undefined
    let abortView: Int32Array | undefined
    try {
      if (typeof SharedArrayBuffer === 'function') {
        abortBuffer = new SharedArrayBuffer(4)
        abortView = new Int32Array(abortBuffer)
      }
    } catch {
      // SharedArrayBuffer unavailable; fall back to cancel message only.
    }

    const generation = this.workerGeneration
    return await new Promise<CoordinatedScanResponse>((resolvePromise, rejectPromise) => {
      let cleanupAbortListener: (() => void) | undefined
      if (options.signal) {
        const onAbort = (): void => {
          if (abortView) Atomics.store(abortView, 0, 1)
          try {
            worker.postMessage({ type: 'cancel', scanId: request.scanId } satisfies WorkerInboundMessage)
          } catch {
            // Worker already closed
          }
          const job = this.pending.get(request.scanId)
          if (job && job.worker === worker && job.generation === generation) {
            this.pending.delete(request.scanId)
            job.cleanupAbortListener?.()
            // Immediately terminate the cancelled worker when no other active job
            // shares it so synchronous work stops immediately with zero residue.
            let hasOtherJobsOnWorker = false
            for (const other of this.pending.values()) {
              if (other.worker === worker && other.generation === generation) {
                hasOtherJobsOnWorker = true
                break
              }
            }
            if (!hasOtherJobsOnWorker) {
              if (this.worker === worker) {
                this.worker = null
                this.clearIdleTimer()
              }
              void worker.terminate().catch(() => {})
            }
            rejectPromise(new ScanAbortedError())
          }
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(request.scanId, {
        scanId: request.scanId,
        worker,
        generation,
        abortView,
        onProgress: options.onProgress,
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanupAbortListener,
      })

      try {
        worker.postMessage({
          type: 'scan',
          scanId: request.scanId,
          request,
          ...(abortBuffer ? { abortBuffer } : {}),
        } satisfies WorkerInboundMessage)
      } catch (err) {
        this.pending.delete(request.scanId)
        cleanupAbortListener?.()
        if (this.pending.size === 0) this.scheduleIdleShutdown()
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  clearCache(): void {
    this.fallbackCache.clear()
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'clearCache' } satisfies WorkerInboundMessage)
      } catch {
        // Ignore if worker already closing
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    const jobs = [...this.pending.values()]
    this.pending.clear()
    for (const job of jobs) {
      if (job.abortView) Atomics.store(job.abortView, 0, 1)
      job.cleanupAbortListener?.()
      job.reject(new ScanAbortedError('Session import engine disposed'))
    }
    this.fallbackCache.clear()
    const w = this.worker
    this.worker = null
    if (w) {
      try {
        await w.terminate()
      } catch {
        // Ignore terminate errors
      }
    }
  }
}

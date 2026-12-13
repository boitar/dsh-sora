/**
 * Reusable background Node `worker_threads` worker for heavy multi-source
 * session scanning (shared directory traversal, windowed JSONL summary parsing,
 * batched read-only SQLite scanning, LRU summary cache, and workspace matching).
 *
 * Isolates all synchronous/CPU-heavy work off the main DSH event loop so host
 * HTTP/SSE latency stays well below 25 ms during 2,000+ session scans.
 * @module @dsh-sora/dsh-session-import/core/scan-worker
 */

import { isMainThread, parentPort } from 'node:worker_threads'
import {
  runCoordinatedScan,
  type CachedFileParseOutcome,
  type CoordinatedScanRequest,
  type CoordinatedScanResponse,
} from './scan-coordinator.ts'
import { SummaryLruCache } from './summary-cache.ts'
import type { ScanProgress } from './types.ts'

export type WorkerInboundMessage =
  | {
      readonly type: 'scan'
      readonly scanId: string
      readonly request: CoordinatedScanRequest
      readonly abortBuffer?: SharedArrayBuffer
    }
  | {
      readonly type: 'cancel'
      readonly scanId: string
    }
  | {
      readonly type: 'clearCache'
    }

export type WorkerOutboundMessage =
  | {
      readonly type: 'progress'
      readonly scanId: string
      readonly progress: ScanProgress
    }
  | {
      readonly type: 'result'
      readonly scanId: string
      readonly response: CoordinatedScanResponse
    }
  | {
      readonly type: 'aborted'
      readonly scanId: string
    }
  | {
      readonly type: 'error'
      readonly scanId: string
      readonly message: string
    }

if (!isMainThread && parentPort) {
  const port = parentPort
  const cache = new SummaryLruCache<CachedFileParseOutcome>()
  const activeControllers = new Map<string, AbortController>()

  port.on('message', (msg: WorkerInboundMessage) => {
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'clearCache') {
      cache.clear()
      return
    }

    if (msg.type === 'cancel') {
      const ctrl = activeControllers.get(msg.scanId)
      if (ctrl) ctrl.abort()
      return
    }

    if (msg.type === 'scan') {
      const { scanId, request, abortBuffer } = msg
      const controller = new AbortController()
      activeControllers.set(scanId, controller)
      const abortView = abortBuffer ? new Int32Array(abortBuffer) : undefined
      const isAborted = (): boolean =>
        controller.signal.aborted || (abortView !== undefined && Atomics.load(abortView, 0) !== 0)

      void (async () => {
        try {
          const response = await runCoordinatedScan(request, {
            cache,
            signal: controller.signal,
            isAborted,
            onProgress: (progress) => {
              if (!isAborted()) {
                port.postMessage({ type: 'progress', scanId, progress } satisfies WorkerOutboundMessage)
              }
            },
          })
          if (isAborted()) {
            port.postMessage({ type: 'aborted', scanId } satisfies WorkerOutboundMessage)
          } else {
            port.postMessage({ type: 'result', scanId, response } satisfies WorkerOutboundMessage)
          }
        } catch (err) {
          if (isAborted()) {
            port.postMessage({ type: 'aborted', scanId } satisfies WorkerOutboundMessage)
          } else {
            port.postMessage({
              type: 'error',
              scanId,
              message: err instanceof Error ? err.message : String(err),
            } satisfies WorkerOutboundMessage)
          }
        } finally {
          activeControllers.delete(scanId)
        }
      })()
    }
  })
}

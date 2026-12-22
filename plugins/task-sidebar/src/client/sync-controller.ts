/**
 * Optimistic PATCH flush & 409 conflict-retry state machine for `@dsh-sora/dsh-task-sidebar`.
 *
 * Guarantees that exhausted 409 conflicts never silently leave unpersisted
 * optimistic state in the UI:
 * 1. Performs up to `IMMEDIATE_CONFLICT_RETRIES` (4) immediate attempts,
 *    replaying queued patches onto each `409 { current }` snapshot.
 * 2. If all 4 immediate attempts conflict, transitions to `'retrying'` and
 *    schedules up to 3 exponential backoff attempts (`1s`, `2s`, `4s`),
 *    cancelling timers automatically on new user edits or component unmount.
 * 3. If backoff attempts are also exhausted, clears any dangling pending patch,
 *    rolls back UI state cleanly to the latest confirmed server snapshot, and
 *    surfaces an explicit `'error'` state with the failed patch available for
 *    user-triggered manual retry.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/sync-controller
 */

import {
  applyStatePatch,
  mergePendingPatches,
  normalizeWorkspaceSortBy,
  type TaskSidebarPatchPayload,
  type TaskSidebarState,
} from '../core/rules.ts'

export const IMMEDIATE_CONFLICT_RETRIES = 4
export const BACKOFF_DELAYS_MS: readonly number[] = [1000, 2000, 4000]

export type PendingSidebarPatch = Omit<TaskSidebarPatchPayload, 'baseRevision'>

export type TaskSidebarSyncStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'retrying'; readonly attempt: number; readonly maxAttempts: number }
  | {
      readonly phase: 'error'
      readonly reason: 'conflict-exhausted' | 'server'
      readonly lastFailedPatch: PendingSidebarPatch | null
    }

export interface SyncFetchResponseLike {
  readonly status: number
  readonly ok?: boolean
  json(): Promise<unknown>
}

export type SyncFetchLike = (
  url: string,
  init?: {
    readonly method?: string
    readonly credentials?: RequestCredentials
    readonly headers?: Record<string, string>
    readonly body?: string
  },
) => Promise<SyncFetchResponseLike>

export interface TaskSidebarSyncControllerOptions {
  readonly initialState: TaskSidebarState
  readonly apiUrl: string
  readonly fetchImpl?: SyncFetchLike
  readonly immediateAttempts?: number
  readonly backoffDelaysMs?: readonly number[]
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly onStateChange?: (state: TaskSidebarState) => void
  readonly onSyncStatusChange?: (status: TaskSidebarSyncStatus) => void
  readonly onReadOnlyChange?: (readOnly: boolean) => void
}

export class TaskSidebarSyncController {
  private state: TaskSidebarState
  private generation = 0
  private lastConfirmedState: TaskSidebarState
  private pendingPatch: PendingSidebarPatch | null = null
  private syncStatus: TaskSidebarSyncStatus = { phase: 'idle' }
  private readOnly = false
  private flushing = false
  private disposed = false
  private backoffIndex = 0
  private editGeneration = 0
  private timerHandle: unknown = null

  private readonly apiUrl: string
  private readonly fetchImpl?: SyncFetchLike
  private readonly immediateAttempts: number
  private readonly backoffDelaysMs: readonly number[]
  private readonly scheduleTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly onStateChange?: (state: TaskSidebarState) => void
  private readonly onSyncStatusChange?: (status: TaskSidebarSyncStatus) => void
  private readonly onReadOnlyChange?: (readOnly: boolean) => void

  constructor(options: TaskSidebarSyncControllerOptions) {
    this.state = options.initialState
    this.lastConfirmedState = options.initialState
    this.apiUrl = options.apiUrl
    this.fetchImpl = options.fetchImpl
    this.immediateAttempts = Math.max(1, Math.floor(options.immediateAttempts ?? IMMEDIATE_CONFLICT_RETRIES))
    this.backoffDelaysMs = options.backoffDelaysMs ?? BACKOFF_DELAYS_MS
    this.scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.onStateChange = options.onStateChange
    this.onSyncStatusChange = options.onSyncStatusChange
    this.onReadOnlyChange = options.onReadOnlyChange
  }

  getState(): TaskSidebarState {
    return this.state
  }

  getLastConfirmedState(): TaskSidebarState {
    return this.lastConfirmedState
  }

  getPendingPatch(): PendingSidebarPatch | null {
    return this.pendingPatch
  }

  getSyncStatus(): TaskSidebarSyncStatus {
    return this.syncStatus
  }

  isReadOnly(): boolean {
    return this.readOnly
  }

  hasPendingTimer(): boolean {
    return this.timerHandle !== null
  }

  setReadOnly(next: boolean): void {
    if (this.readOnly === next) return
    this.readOnly = next
    if (next) {
      this.clearPendingTimer()
      this.pendingPatch = null
      this.backoffIndex = 0
      this.setStatus({ phase: 'idle' })
    }
    this.onReadOnlyChange?.(next)
  }

  beginHydration(): number {
    return ++this.generation
  }

  acceptsHydration(generation: number): boolean {
    return !this.disposed && !this.flushing && generation === this.generation
  }

  hydrateFromServer(serverState: TaskSidebarState, generation = this.generation): void {
    if (!this.acceptsHydration(generation) || !Number.isSafeInteger(serverState.revision)
        || serverState.revision < this.lastConfirmedState.revision) return
    const normalizedServerState: TaskSidebarState = {
      ...serverState,
      prefs: {
        ...serverState.prefs,
        workspaceSortBy: normalizeWorkspaceSortBy(serverState.prefs?.workspaceSortBy, 'none'),
        workspaceSortDirection: serverState.prefs?.workspaceSortDirection === 'asc' ? 'asc' : 'desc',
      },
    }
    this.generation++
    this.lastConfirmedState = normalizedServerState
    if (this.pendingPatch) {
      const replayed = applyStatePatch(normalizedServerState, this.pendingPatch, false)
      const merged = replayed.ok
        ? { ...replayed.state, revision: normalizedServerState.revision }
        : normalizedServerState
      this.setState(merged)
    } else {
      this.setState(normalizedServerState)
    }
    this.setReadOnly(false)
  }

  commitPatch(delta: PendingSidebarPatch): Promise<void> {
    if (this.disposed || this.readOnly) return Promise.resolve()
    const applied = applyStatePatch(this.state, delta, false)
    if (!applied.ok) return Promise.resolve()

    this.editGeneration += 1
    this.clearPendingTimer()
    this.backoffIndex = 0
    if (this.syncStatus.phase === 'error') {
      this.setStatus({ phase: 'idle' })
    }

    this.setState(applied.state)
    this.pendingPatch = mergePendingPatches(this.pendingPatch, delta)
    return this.flush(false)
  }

  retryLastFailed(): Promise<void> {
    if (this.disposed || this.readOnly) return Promise.resolve()
    if (this.syncStatus.phase !== 'error' || !this.syncStatus.lastFailedPatch) {
      return Promise.resolve()
    }
    const patch = this.syncStatus.lastFailedPatch
    this.setStatus({ phase: 'idle' })
    return this.commitPatch(patch)
  }

  dismissError(): void {
    if (this.syncStatus.phase === 'error') {
      this.setStatus({ phase: 'idle' })
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearPendingTimer()
  }

  private clearPendingTimer(): void {
    if (this.timerHandle !== null) {
      const h = this.timerHandle
      this.timerHandle = null
      this.clearTimer(h)
    }
  }

  private setState(next: TaskSidebarState): void {
    this.state = next
    this.onStateChange?.(next)
  }

  private setStatus(next: TaskSidebarSyncStatus): void {
    this.syncStatus = next
    this.onSyncStatusChange?.(next)
  }

  private rollbackToConfirmed(
    reason: 'conflict-exhausted' | 'server',
    failedPatch: PendingSidebarPatch | null,
    serverSnapshot: TaskSidebarState,
  ): void {
    this.clearPendingTimer()
    this.pendingPatch = null
    this.backoffIndex = 0
    this.lastConfirmedState = serverSnapshot
    this.setState(serverSnapshot)
    this.setStatus({
      phase: 'error',
      reason,
      lastFailedPatch: failedPatch,
    })
  }

  private rollbackToReadOnly(): void {
    this.clearPendingTimer()
    this.pendingPatch = null
    this.backoffIndex = 0
    this.setState(this.lastConfirmedState)
    this.setStatus({ phase: 'idle' })
    this.readOnly = true
    this.onReadOnlyChange?.(true)
  }

  async flush(fromBackoff = false): Promise<void> {
    if (this.disposed || this.readOnly || this.flushing || !this.pendingPatch) return
    const fetchFn = this.fetchImpl ?? (typeof fetch === 'function' ? (fetch as unknown as SyncFetchLike) : undefined)
    if (!fetchFn) return

    this.clearPendingTimer()
    this.generation++
    this.flushing = true
    let needsImmediateReflush = false

    try {
      let attemptCount = 0
      let attemptLimit = fromBackoff ? 1 : this.immediateAttempts

      while (!this.disposed && !this.readOnly && this.pendingPatch && attemptCount < attemptLimit) {
        const batch = this.pendingPatch
        this.pendingPatch = null
        const baseRevision = this.state.revision
        const genAtStart = this.editGeneration

        const resp = await fetchFn(this.apiUrl, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ baseRevision, ...batch }),
        })

        if (this.disposed) return

        if (resp.status === 200) {
          const serverState = (await resp.json()) as TaskSidebarState
          this.generation++
          this.lastConfirmedState = serverState
          this.backoffIndex = 0
          this.setStatus({ phase: 'idle' })

          const inFlight = this.pendingPatch
          if (inFlight) {
            const replayed = applyStatePatch(serverState, inFlight, false)
            const nextState = replayed.ok ? { ...replayed.state, revision: serverState.revision } : serverState
            this.setState(nextState)
            attemptCount = 0
            attemptLimit = this.immediateAttempts
            continue
          }
          this.setState(serverState)
          break
        }

        if (resp.status === 409) {
          const conflict = (await resp.json().catch(() => null)) as { current?: TaskSidebarState } | null
          if (conflict?.current && conflict.current.version === 1) {
            this.generation++
            this.lastConfirmedState = conflict.current
            const combined = mergePendingPatches(batch, this.pendingPatch ?? {})
            const replayed = applyStatePatch(conflict.current, combined, false)
            const nextBase = replayed.ok
              ? { ...replayed.state, revision: conflict.current.revision }
              : conflict.current

            // If user made a brand-new edit while this PATCH was in flight,
            // give the merged patch a fresh immediate retry budget.
            if (this.editGeneration !== genAtStart) {
              this.pendingPatch = combined
              this.setState(nextBase)
              this.backoffIndex = 0
              this.setStatus({ phase: 'idle' })
              attemptCount = 0
              attemptLimit = this.immediateAttempts
              continue
            }

            attemptCount += 1
            if (attemptCount < attemptLimit) {
              this.pendingPatch = combined
              this.setState(nextBase)
              continue
            }

            // Immediate attempts exhausted (or a backoff attempt conflicted):
            // schedule next exponential backoff retry if budget remains.
            if (this.backoffIndex < this.backoffDelaysMs.length) {
              const delayMs = this.backoffDelaysMs[this.backoffIndex]!
              const nextAttemptNum = this.backoffIndex + 1
              this.backoffIndex += 1
              this.pendingPatch = combined
              this.setState(nextBase)
              this.setStatus({
                phase: 'retrying',
                attempt: nextAttemptNum,
                maxAttempts: this.backoffDelaysMs.length,
              })
              this.timerHandle = this.scheduleTimer(() => {
                this.timerHandle = null
                if (!this.disposed && !this.readOnly && this.pendingPatch) {
                  void this.flush(true)
                }
              }, delayMs)
              break
            }

            // All immediate + backoff retries exhausted:
            // clear dangling pendingPatch, roll back cleanly to latest server snapshot, and expose error.
            this.rollbackToConfirmed('conflict-exhausted', combined, conflict.current)
            break
          }

          // Malformed 409 body without valid `current`
          const combined = mergePendingPatches(batch, this.pendingPatch ?? {})
          this.rollbackToConfirmed('server', combined, this.lastConfirmedState)
          break
        }

        if (resp.status === 404 || resp.status === 503 || resp.status === 401 || resp.status === 403) {
          this.rollbackToReadOnly()
          break
        }

        const combined = mergePendingPatches(batch, this.pendingPatch ?? {})
        this.rollbackToConfirmed('server', combined, this.lastConfirmedState)
        break
      }

      if (!this.disposed && !this.readOnly && this.pendingPatch && this.timerHandle === null) {
        needsImmediateReflush = true
      }
    } catch {
      if (!this.disposed) {
        this.rollbackToReadOnly()
      }
    } finally {
      this.flushing = false
    }

    if (needsImmediateReflush) {
      await this.flush(false)
    }
  }
}

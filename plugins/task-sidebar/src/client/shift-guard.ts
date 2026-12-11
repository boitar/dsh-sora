/**
 * 500ms background-shift click guard (`RowShiftGuard`) for `@dsh-sora/dsh-task-sidebar`.
 *
 * When a background state change (e.g. another session finishing, waking, or
 * erroring) shifts a row vertically by more than half a row height (> 16px)
 * without a recent user interaction inside the sidebar, clicks on that moved
 * row are temporarily absorbed for 500ms so the user never opens or settles
 * the wrong session by accident.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/shift-guard
 */

export const SHIFT_GUARD_THRESHOLD_PX = 16
export const SHIFT_GUARD_WINDOW_MS = 500
export const USER_ACTION_EXEMPT_MS = 500

export interface RowShiftGuardOptions {
  readonly thresholdPx?: number
  readonly guardWindowMs?: number
  readonly userExemptMs?: number
}

export class RowShiftGuard {
  private readonly thresholdPx: number
  private readonly guardWindowMs: number
  private readonly userExemptMs: number
  private lastTopByKey = new Map<string, number>()
  private guardedUntilByKey = new Map<string, number>()
  private lastUserActionMs = -Infinity

  constructor(options: RowShiftGuardOptions = {}) {
    this.thresholdPx = options.thresholdPx ?? SHIFT_GUARD_THRESHOLD_PX
    this.guardWindowMs = options.guardWindowMs ?? SHIFT_GUARD_WINDOW_MS
    this.userExemptMs = options.userExemptMs ?? USER_ACTION_EXEMPT_MS
  }

  /**
   * Mark a deliberate user interaction (click, keyboard nav, drag, toggle).
   * Row movements within `userExemptMs` (500ms) are treated as user-caused
   * and will NOT trigger click blocking.
   */
  markUserAction(nowMs: number = Date.now()): void {
    this.lastUserActionMs = nowMs
  }

  /**
   * Record updated vertical content-space positions of all rendered rows.
   * Returns the list of row keys newly placed under shift guard.
   */
  recordPositions(
    positions: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
    nowMs: number = Date.now(),
  ): string[] {
    const entries: Array<[string, number]> =
      positions instanceof Map ? [...positions.entries()] : Object.entries(positions)
    const userExempt = nowMs - this.lastUserActionMs <= this.userExemptMs
    const newlyGuarded: string[] = []
    const nextTop = new Map<string, number>()

    for (const [key, top] of entries) {
      if (!Number.isFinite(top)) continue
      nextTop.set(key, top)
      const prevTop = this.lastTopByKey.get(key)
      if (prevTop !== undefined && Math.abs(top - prevTop) > this.thresholdPx && !userExempt) {
        this.guardedUntilByKey.set(key, nowMs + this.guardWindowMs)
        newlyGuarded.push(key)
      }
    }

    this.lastTopByKey = nextTop

    // Prune expired or disappeared guards
    for (const [key, expiresAt] of this.guardedUntilByKey.entries()) {
      if (expiresAt <= nowMs || !nextTop.has(key)) {
        this.guardedUntilByKey.delete(key)
      }
    }

    return newlyGuarded
  }

  /**
   * Returns true if a click on `key` should be absorbed due to a recent
   * background vertical shift.
   */
  shouldBlockClick(key: string, nowMs: number = Date.now()): boolean {
    const until = this.guardedUntilByKey.get(key)
    if (until === undefined) return false
    if (nowMs >= until) {
      this.guardedUntilByKey.delete(key)
      return false
    }
    return true
  }

  clear(): void {
    this.lastTopByKey.clear()
    this.guardedUntilByKey.clear()
    this.lastUserActionMs = -Infinity
  }
}

/**
 * Measure each `[data-row-key]` element's vertical offset in scroll-content
 * coordinates so user scrolling alone does not look like a layout shift.
 */
export function measureRowTops(container: HTMLElement | null): Map<string, number> {
  const result = new Map<string, number>()
  if (!container || typeof container.querySelectorAll !== 'function') return result
  const containerRect = container.getBoundingClientRect()
  const scrollTop = container.scrollTop || 0
  const nodes = container.querySelectorAll<HTMLElement>('[data-row-key]')
  for (const el of nodes) {
    const key = el.getAttribute('data-row-key')
    if (!key) continue
    const rect = el.getBoundingClientRect()
    result.set(key, rect.top - containerRect.top + scrollTop)
  }
  return result
}

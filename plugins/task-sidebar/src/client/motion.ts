/**
 * Motion & temporal stability helpers for `@dsh-sora/dsh-task-sidebar`:
 * - Lightweight 150ms FLIP list reorder transitions (respects `prefers-reduced-motion`)
 * - Soft fade when crossing the `working` section instead of long-distance flying
 * - Temporary bottom `releasePadding` to prevent abrupt `scrollTop` jump on removal
 * - 2-second `WorkingExitGraceTracker` (`WORKING_EXIT_GRACE_MS = 2000`) with
 *   immediate bypass for `pending` interactions and `error` states.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/motion
 */

import { isPendingInteraction, type SessionEvalInput } from '../core/rules.ts'

export const FLIP_DURATION_MS = 150
export const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
export const FLIP_MAX_DELTA_PX = 420
export const WORKING_EXIT_GRACE_MS = 2000

export interface CapturedRowBox {
  readonly top: number
  readonly height: number
  readonly section: string
}

export function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.motion === 'off') {
    return true
  }
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function captureRowBoxes(container: HTMLElement | null): Map<string, CapturedRowBox> {
  const boxes = new Map<string, CapturedRowBox>()
  if (!container || typeof container.querySelectorAll !== 'function') return boxes
  const containerRect = container.getBoundingClientRect()
  const scrollTop = container.scrollTop || 0
  const nodes = container.querySelectorAll<HTMLElement>('[data-row-key]')
  for (const el of nodes) {
    const key = el.getAttribute('data-row-key')
    if (!key) continue
    const rect = el.getBoundingClientRect()
    boxes.set(key, {
      top: rect.top - containerRect.top + scrollTop,
      height: rect.height,
      section: el.getAttribute('data-row-section') ?? '',
    })
  }
  return boxes
}

/**
 * Compute temporary bottom padding so removing/settling rows near the bottom
 * of a scrolled list does not abruptly yank `scrollTop` upward.
 */
export function computeReleasePadding(
  prevScrollHeight: number,
  nextScrollHeight: number,
  scrollTop: number,
  currentReleasePadding: number,
): number {
  if (scrollTop <= 0) return 0
  const prevNatural = Math.max(0, prevScrollHeight - currentReleasePadding)
  const nextNatural = Math.max(0, nextScrollHeight - currentReleasePadding)
  const shrunk = prevNatural - nextNatural
  if (shrunk <= 0) return currentReleasePadding
  return Math.min(480, currentReleasePadding + shrunk)
}

/**
 * Run lightweight 150ms FLIP animations on moved `[data-row-key]` rows.
 * Rows moving into or out of `working` use a gentle fade instead of a large jump.
 * Returns a cleanup callback that cancels any pending rAF/timer and releases
 * DOM references if the sidebar unmounts or re-renders mid-transition.
 */
export function animateFlipRows(
  container: HTMLElement | null,
  prevBoxes: ReadonlyMap<string, CapturedRowBox>,
  measured?: ReadonlyMap<string, CapturedRowBox>,
): () => void {
  const noop = (): void => {}
  if (!container || prevBoxes.size === 0 || prefersReducedMotion()) return noop
  if (typeof container.querySelectorAll !== 'function') return noop

  const boxes = measured ?? captureRowBoxes(container)
  let changed = 0
  for (const key of prevBoxes.keys()) if (!boxes.has(key) && ++changed > 20) return noop
  for (const [key, box] of boxes) {
    const prev = prevBoxes.get(key)
    if (!prev || prev.top !== box.top || prev.section !== box.section || prev.height !== box.height) {
      if (++changed > 20) return noop
    }
  }
  const nodes = container.querySelectorAll<HTMLElement>('[data-row-key]')
  const animated: Array<{ el: HTMLElement; mode: 'flip' | 'fade' }> = []

  for (const el of nodes) {
    const key = el.getAttribute('data-row-key')
    if (!key) continue
    const prev = prevBoxes.get(key)
    if (!prev) continue

    const current = boxes.get(key)
    if (!current) continue
    const curSection = current.section
    const deltaY = prev.top - current.top
    const crossedWorking =
      (prev.section === 'working' && curSection !== 'working') ||
      (prev.section !== 'working' && curSection === 'working')

    if (crossedWorking) {
      el.style.transition = 'none'
      el.style.opacity = '0.35'
      animated.push({ el, mode: 'fade' })
    } else if (Math.abs(deltaY) >= 2 && Math.abs(deltaY) <= FLIP_MAX_DELTA_PX) {
      el.style.transition = 'none'
      el.style.transform = `translateY(${deltaY}px)`
      animated.push({ el, mode: 'flip' })
    }
  }

  if (animated.length === 0) return noop

  // Force single layout reflow before playing transitions
  void container.offsetHeight

  let cancelled = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null

  const clearInlineStyles = (): void => {
    for (const item of animated) {
      if (item.el.isConnected === false) continue
      item.el.style.transition = ''
      item.el.style.transform = ''
      item.el.style.opacity = ''
    }
  }

  const startPlay = (): void => {
    rafId = null
    if (cancelled) return
    for (const item of animated) {
      if (item.el.isConnected === false) continue
      if (item.mode === 'fade') {
        item.el.style.transition = `opacity ${FLIP_DURATION_MS}ms ${FLIP_EASING}`
        item.el.style.opacity = '1'
      } else {
        item.el.style.transition = `transform ${FLIP_DURATION_MS}ms ${FLIP_EASING}`
        item.el.style.transform = ''
      }
    }
  }

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(startPlay)
  } else {
    startPlay()
  }

  timerId = setTimeout(() => {
    timerId = null
    if (!cancelled) {
      clearInlineStyles()
    }
    animated.length = 0
  }, FLIP_DURATION_MS + 40)

  return () => {
    if (cancelled) return
    cancelled = true
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
    clearInlineStyles()
    animated.length = 0
  }
}

interface WorkingTrackerRecord {
  runningSinceMs: number
  graceUntilMs: number | null
  wasRunning: boolean
}

export interface WorkingGraceSnapshot {
  readonly effectiveRunningById: ReadonlyMap<string, boolean>
  readonly runningSinceById: ReadonlyMap<string, number>
  readonly nextExpiryAtMs: number | null
}

/**
 * 2-second grace buffer when transitioning from `running: true -> false`
 * between rapid consecutive tool calls. Immediately bypasses the grace
 * window whenever `pendingInteraction` or `hasError` becomes true.
 */
export class WorkingExitGraceTracker {
  private readonly graceMs: number
  private readonly records = new Map<string, WorkingTrackerRecord>()

  constructor(graceMs: number = WORKING_EXIT_GRACE_MS) {
    this.graceMs = Math.max(0, graceMs)
  }

  update(
    sessions: readonly Pick<SessionEvalInput, 'id' | 'running' | 'pendingInteraction' | 'hasError'>[],
    nowMs: number,
  ): WorkingGraceSnapshot {
    const seenIds = new Set<string>()
    const effectiveRunningById = new Map<string, boolean>()
    const runningSinceById = new Map<string, number>()
    let nextExpiryAtMs: number | null = null

    for (const s of sessions) {
      seenIds.add(s.id)
      const prev = this.records.get(s.id)
      const hasImmediateInterrupt = isPendingInteraction(s.pendingInteraction) || s.hasError === true

      if (s.running) {
        const runningSinceMs = prev?.runningSinceMs ?? nowMs
        this.records.set(s.id, {
          runningSinceMs,
          graceUntilMs: null,
          wasRunning: true,
        })
        effectiveRunningById.set(s.id, true)
        runningSinceById.set(s.id, runningSinceMs)
        continue
      }

      // Immediate penetration: approval/question/error MUST NOT wait 2s
      if (hasImmediateInterrupt) {
        if (prev) {
          this.records.delete(s.id)
        }
        effectiveRunningById.set(s.id, false)
        continue
      }

      if (prev?.wasRunning) {
        const graceUntilMs = nowMs + this.graceMs
        if (this.graceMs > 0) {
          this.records.set(s.id, {
            runningSinceMs: prev.runningSinceMs,
            graceUntilMs,
            wasRunning: false,
          })
          effectiveRunningById.set(s.id, true)
          runningSinceById.set(s.id, prev.runningSinceMs)
          if (nextExpiryAtMs === null || graceUntilMs < nextExpiryAtMs) {
            nextExpiryAtMs = graceUntilMs
          }
        } else {
          this.records.delete(s.id)
          effectiveRunningById.set(s.id, false)
        }
        continue
      }

      if (prev?.graceUntilMs !== null && prev?.graceUntilMs !== undefined) {
        if (nowMs < prev.graceUntilMs) {
          effectiveRunningById.set(s.id, true)
          runningSinceById.set(s.id, prev.runningSinceMs)
          if (nextExpiryAtMs === null || prev.graceUntilMs < nextExpiryAtMs) {
            nextExpiryAtMs = prev.graceUntilMs
          }
        } else {
          this.records.delete(s.id)
          effectiveRunningById.set(s.id, false)
        }
        continue
      }

      effectiveRunningById.set(s.id, false)
    }

    // Prune sessions no longer present
    for (const id of this.records.keys()) {
      if (!seenIds.has(id)) {
        this.records.delete(id)
      }
    }

    return {
      effectiveRunningById,
      runningSinceById,
      nextExpiryAtMs,
    }
  }

  clear(): void {
    this.records.clear()
  }
}

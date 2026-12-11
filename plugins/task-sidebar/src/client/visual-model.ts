/**
 * Visual attention model (`shouldRecede`), right-hand single-slot status
 * derivation, and localStorage-backed collapse state persistence for
 * `@dsh-sora/dsh-task-sidebar`.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/visual-model
 */

import { isPendingInteraction, type TaskSectionId } from '../core/rules.ts'
import { type TaskSidebarLocaleKey } from './locales.ts'
import { type EnrichedSession } from './react-bridge.ts'

export const COLLAPSE_STORAGE_KEY = 'dsh-sora:task-sidebar:collapse:v1'

export interface SidebarCollapseState {
  readonly workspaces: Readonly<Record<string, boolean>>
  readonly sections: {
    readonly working: boolean
    readonly snoozed: boolean
    readonly settled: boolean
  }
}

export const DEFAULT_COLLAPSE_STATE: SidebarCollapseState = {
  workspaces: {},
  sections: {
    working: false,
    snoozed: false,
    settled: true,
  },
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function loadCollapseState(storage?: StorageLike | null): SidebarCollapseState {
  const store =
    storage !== undefined
      ? storage
      : typeof globalThis !== 'undefined' && 'localStorage' in globalThis
        ? (globalThis.localStorage as StorageLike)
        : null
  if (!store) return DEFAULT_COLLAPSE_STATE
  try {
    const raw = store.getItem(COLLAPSE_STORAGE_KEY)
    if (!raw) return DEFAULT_COLLAPSE_STATE
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return DEFAULT_COLLAPSE_STATE
    }
    const workspaces: Record<string, boolean> = {}
    if (parsed.workspaces && typeof parsed.workspaces === 'object' && !Array.isArray(parsed.workspaces)) {
      for (const [k, v] of Object.entries(parsed.workspaces as Record<string, unknown>)) {
        if (typeof v === 'boolean' && k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
          workspaces[k] = v
        }
      }
    }
    const rawSec =
      parsed.sections && typeof parsed.sections === 'object' && !Array.isArray(parsed.sections)
        ? (parsed.sections as Record<string, unknown>)
        : {}
    return {
      workspaces,
      sections: {
        working: typeof rawSec.working === 'boolean' ? rawSec.working : DEFAULT_COLLAPSE_STATE.sections.working,
        snoozed: typeof rawSec.snoozed === 'boolean' ? rawSec.snoozed : DEFAULT_COLLAPSE_STATE.sections.snoozed,
        settled: typeof rawSec.settled === 'boolean' ? rawSec.settled : DEFAULT_COLLAPSE_STATE.sections.settled,
      },
    }
  } catch {
    return DEFAULT_COLLAPSE_STATE
  }
}

export function saveCollapseState(
  state: SidebarCollapseState,
  storage?: StorageLike | null,
): void {
  const store =
    storage !== undefined
      ? storage
      : typeof globalThis !== 'undefined' && 'localStorage' in globalThis
        ? (globalThis.localStorage as StorageLike)
        : null
  if (!store) return
  try {
    store.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore quota/private-mode storage errors
  }
}

/**
 * Quiet-recede visual attention model:
 * Only rows requiring human focus stay at full primary contrast:
 * - Currently selected / open session
 * - Pending interaction (approval / plan-review / question)
 * - Error state
 * - Unread completion
 * - Recently woken from snooze
 *
 * All read idle, working, snoozed, settled, and archived rows recede softly.
 */
export function shouldRecedeRow(
  session: Pick<EnrichedSession, 'selected' | 'pendingInteraction' | 'hasError' | 'completionUnread'>,
  woke: boolean,
): boolean {
  if (session.selected) return false
  if (isPendingInteraction(session.pendingInteraction)) return false
  if (session.hasError) return false
  if (session.completionUnread) return false
  if (woke) return false
  return true
}

export function isWorkingRowVisual(
  session: Pick<EnrichedSession, 'running' | 'pendingInteraction' | 'hasError'>,
  section: TaskSectionId,
): boolean {
  if (isPendingInteraction(session.pendingInteraction) || session.hasError) {
    return false
  }
  return section === 'working' || session.running === true
}

export type TrailingStatusKind =
  | 'approval'
  | 'plan-review'
  | 'question'
  | 'error'
  | 'unread'
  | 'woke'
  | 'running'
  | 'time'

export type TrailingStatusTone = 'warn' | 'error' | 'accent' | 'running' | 'muted'

export interface TrailingStatusDescriptor {
  readonly kind: TrailingStatusKind
  readonly tone: TrailingStatusTone
  readonly labelKey?: TaskSidebarLocaleKey
  readonly elapsedMs?: number
}

/**
 * Single-slot right-hand status / time descriptor.
 * Attention or running states cleanly take over the right slot in place of the
 * relative timestamp, eliminating left-side status dot clutter.
 */
export function deriveRowTrailingStatus(
  session: Pick<EnrichedSession, 'pendingInteraction' | 'hasError' | 'completionUnread' | 'running'>,
  opts: {
    readonly woke: boolean
    readonly runningSinceMs?: number
    readonly nowMs: number
  },
): TrailingStatusDescriptor {
  if (session.pendingInteraction === 'approval') {
    return { kind: 'approval', tone: 'warn', labelKey: 'status.shortApproval' }
  }
  if (session.pendingInteraction === 'plan-review') {
    return { kind: 'plan-review', tone: 'warn', labelKey: 'status.shortPlan' }
  }
  if (session.pendingInteraction === 'question') {
    return { kind: 'question', tone: 'warn', labelKey: 'status.shortQuestion' }
  }
  if (session.hasError) {
    return { kind: 'error', tone: 'error', labelKey: 'status.shortError' }
  }
  if (session.completionUnread) {
    return { kind: 'unread', tone: 'accent', labelKey: 'status.shortDone' }
  }
  if (opts.woke) {
    return { kind: 'woke', tone: 'accent', labelKey: 'status.shortWoke' }
  }
  if (session.running) {
    const since = opts.runningSinceMs ?? opts.nowMs
    return {
      kind: 'running',
      tone: 'running',
      labelKey: 'status.shortRunning',
      elapsedMs: Math.max(0, opts.nowMs - since),
    }
  }
  return { kind: 'time', tone: 'muted' }
}

/**
 * Visual attention model (`shouldRecede`), right-hand single-slot status
 * derivation, T3 bottom 3-row dock collapse persistence (v2 all-collapsed
 * default + mutually exclusive single expand), and `WorkingAutoExpandTracker`
 * for `@dsh-sora/dsh-task-sidebar`.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/visual-model
 */

import { isPendingInteraction, type TaskSectionId } from '../core/rules.ts'
import { type TaskSidebarLocaleKey } from './locales.ts'
import { type EnrichedSession } from './react-bridge.ts'

export const LEGACY_COLLAPSE_STORAGE_KEY = 'dsh-sora:task-sidebar:collapse:v1'
export const COLLAPSE_STORAGE_KEY = 'dsh-sora:task-sidebar:collapse:v2'

export type DockSectionId = 'working' | 'snoozed' | 'settled'
export const DOCK_SECTION_ORDER: readonly DockSectionId[] = ['working', 'snoozed', 'settled']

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
    working: true,
    snoozed: true,
    settled: true,
  },
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function parseWorkspaceCollapseMap(raw: unknown): Record<string, boolean> {
  const workspaces: Record<string, boolean> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'boolean' && k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        workspaces[k] = v
      }
    }
  }
  return workspaces
}

/**
 * Enforce T3 dock mutual exclusion: at most 1 dock section (`working`,
 * `snoozed`, `settled`) may be expanded (`false`) at a time in normal mode.
 */
export function normalizeDockSections(rawSec: {
  readonly working?: unknown
  readonly snoozed?: unknown
  readonly settled?: unknown
}): SidebarCollapseState['sections'] {
  let expandedKept: DockSectionId | null = null
  const out = {
    working: true,
    snoozed: true,
    settled: true,
  }
  for (const key of DOCK_SECTION_ORDER) {
    const val = rawSec[key]
    if (val === false && expandedKept === null) {
      out[key] = false
      expandedKept = key
    } else {
      out[key] = true
    }
  }
  return out
}

/**
 * Mutually exclusive toggle for the T3 bottom 3-row dock:
 * - Clicking a collapsed row expands it and collapses the other two.
 * - Clicking the currently expanded row collapses all three.
 */
export function toggleDockSection(
  state: SidebarCollapseState,
  target: DockSectionId,
): SidebarCollapseState {
  const currentlyCollapsed = state.sections[target]
  if (!currentlyCollapsed) {
    return {
      ...state,
      sections: {
        working: true,
        snoozed: true,
        settled: true,
      },
    }
  }
  return {
    ...state,
    sections: {
      working: target !== 'working',
      snoozed: target !== 'snoozed',
      settled: target !== 'settled',
    },
  }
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
    const rawV2 = store.getItem(COLLAPSE_STORAGE_KEY)
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const workspaces = parseWorkspaceCollapseMap(parsed.workspaces)
        const rawSec =
          parsed.sections && typeof parsed.sections === 'object' && !Array.isArray(parsed.sections)
            ? (parsed.sections as Record<string, unknown>)
            : {}
        return {
          workspaces,
          sections: normalizeDockSections(rawSec),
        }
      }
    }

    // Smooth migration from v1: preserve workspace collapse map, reset all 3 dock rows to collapsed
    const rawV1 = store.getItem(LEGACY_COLLAPSE_STORAGE_KEY)
    if (rawV1) {
      const parsedV1 = JSON.parse(rawV1) as Record<string, unknown>
      if (parsedV1 && typeof parsedV1 === 'object' && !Array.isArray(parsedV1)) {
        return {
          workspaces: parseWorkspaceCollapseMap(parsedV1.workspaces),
          sections: { ...DEFAULT_COLLAPSE_STATE.sections },
        }
      }
    }
    return DEFAULT_COLLAPSE_STATE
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
    store.setItem(
      COLLAPSE_STORAGE_KEY,
      JSON.stringify({
        workspaces: state.workspaces,
        sections: normalizeDockSections(state.sections),
      }),
    )
  } catch {
    // Ignore quota/private-mode storage errors
  }
}

/**
 * Expand a specific dock section (mutually exclusive: collapses the other two).
 */
export function expandDockSection(
  state: SidebarCollapseState,
  target: DockSectionId,
): SidebarCollapseState {
  if (!state.sections[target]) {
    return state
  }
  return {
    ...state,
    sections: {
      working: target !== 'working',
      snoozed: target !== 'snoozed',
      settled: target !== 'settled',
    },
  }
}

/**
 * Resolve visible bottom dock sections based on `showWorking` preference.
 * When `showWorking === false`, omit `working` completely instead of rendering
 * a phantom `进行中 0` row.
 */
export function getVisibleDockSections(showWorking: boolean): readonly DockSectionId[] {
  return showWorking ? DOCK_SECTION_ORDER : ['snoozed', 'settled']
}

/**
 * Tracks transitions where the currently selected session enters or becomes
 * running inside the bottom `working` dock so the dock automatically expands
 * once on entry — preventing a session that just started running from vanishing
 * into a collapsed dock — while still respecting subsequent manual user
 * collapses of the dock.
 */
export class WorkingAutoExpandTracker {
  private prevWorkingIds = new Set<string>()
  private prevSelectedId: string | null = null

  shouldAutoExpand(
    workingIds: ReadonlySet<string>,
    selectedSessionId: string | null | undefined,
  ): boolean {
    const selected =
      typeof selectedSessionId === 'string' && selectedSessionId ? selectedSessionId : null
    const isSelectedWorking = selected !== null && workingIds.has(selected)
    const wasSelectedWorking =
      selected !== null
      && this.prevSelectedId === selected
      && this.prevWorkingIds.has(selected)

    this.prevWorkingIds = new Set(workingIds)
    this.prevSelectedId = selected

    return isSelectedWorking && !wasSelectedWorking
  }

  clear(): void {
    this.prevWorkingIds.clear()
    this.prevSelectedId = null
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

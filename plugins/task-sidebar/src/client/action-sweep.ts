/**
 * Vertical Action Sweep (Drag-to-Settle / Drag-to-Reopen / Drag-to-Wake) state
 * reducer for `@dsh-sora/dsh-task-sidebar`.
 *
 * Pressing the pointer on a row's Settle / Reopen / Wake action button and
 * dragging vertically across neighboring eligible rows highlights every crossed
 * row and commits them in one batch on pointer release (producing a single
 * aggregated inline undo entry). Pressing `Esc` cancels with zero side effects.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/action-sweep
 */

import { canSnoozeOrSettle, type TaskSectionId } from '../core/rules.ts'
import { type EnrichedSession } from './react-bridge.ts'

export type SweepActionKind = 'settle' | 'reopen' | 'wake'

export interface ActionSweepState {
  readonly active: boolean
  readonly action: SweepActionKind
  readonly startSessionId: string
  readonly visitedIds: readonly string[]
  readonly moved: boolean
}

export function isSessionEligibleForSweep(
  action: SweepActionKind,
  session: EnrichedSession,
  section: TaskSectionId,
): boolean {
  if (session.archived || session.blank) return false
  if (action === 'settle') {
    if (section === 'settled') return false
    return canSnoozeOrSettle(session).allowed
  }
  if (action === 'reopen') {
    return section === 'settled'
  }
  if (action === 'wake') {
    return section === 'snoozed'
  }
  return false
}

export function beginActionSweep(
  action: SweepActionKind,
  startSessionId: string,
): ActionSweepState {
  return {
    active: true,
    action,
    startSessionId,
    visitedIds: [startSessionId],
    moved: false,
  }
}

export function extendActionSweep(
  state: ActionSweepState | null,
  candidateSessionId: string,
  eligible: boolean,
): ActionSweepState | null {
  if (!state || !state.active || !eligible) return state
  if (state.visitedIds.includes(candidateSessionId)) return state
  return {
    ...state,
    visitedIds: [...state.visitedIds, candidateSessionId],
    moved: true,
  }
}

export function cancelActionSweep(): null {
  return null
}

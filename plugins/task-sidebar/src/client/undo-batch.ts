/**
 * Aggregated inline footer undo batching and first-hit composer `⌘Z` / `Ctrl+Z`
 * hijack state machine for `@dsh-sora/dsh-task-sidebar`.
 *
 * - Consecutive actions of the same kind within the 5-second window coalesce
 *   into a single undo batch (e.g. "已收尾 3 条 · 撤销") preserving each row's
 *   earliest pre-action `snoozedUntil`, `settledAt`, and `pinned` state.
 * - While the undo window is open and the user has not typed any character in
 *   the composer input, the first `⌘Z` / `Ctrl+Z` undoes the sidebar batch
 *   even when focus is inside the composer; typing a single character in an
 *   editable element immediately yields `⌘Z` back to native text undo.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/undo-batch
 */

import { type TaskSessionMeta, type TaskSessionMetaPatch } from '../core/rules.ts'
import { t, type SupportedLocale } from './locales.ts'

export const UNDO_WINDOW_MS = 5000

export type UndoActionKind = 'settle' | 'snooze' | 'wake' | 'reopen'

export interface UndoEntrySnapshot {
  readonly sessionId: string
  readonly title: string
  readonly previousMeta: TaskSessionMeta | null
  readonly wasPinned: boolean
}

export interface AggregatedUndoBatch {
  readonly action: UndoActionKind
  readonly entries: readonly UndoEntrySnapshot[]
  readonly createdAt: number
  readonly expiresAt: number
  readonly composerTypedSinceAction: boolean
}

export interface UndoRestorePlan {
  readonly sessionPatches: Readonly<Record<string, TaskSessionMetaPatch>>
  readonly repinSessionIds: readonly string[]
  readonly unpinSessionIds: readonly string[]
}

export function pushUndoAction(
  current: AggregatedUndoBatch | null,
  action: UndoActionKind,
  newEntries: readonly UndoEntrySnapshot[],
  nowMs: number = Date.now(),
  windowMs: number = UNDO_WINDOW_MS,
): AggregatedUndoBatch | null {
  if (newEntries.length === 0) return current

  const canAggregate =
    current !== null && current.action === action && nowMs < current.expiresAt

  const mergedById = new Map<string, UndoEntrySnapshot>()
  if (canAggregate) {
    for (const item of current.entries) {
      mergedById.set(item.sessionId, item)
    }
  }
  for (const item of newEntries) {
    // Keep earliest snapshot if the same session is touched twice in one window
    if (!mergedById.has(item.sessionId)) {
      mergedById.set(item.sessionId, {
        sessionId: item.sessionId,
        title: item.title,
        previousMeta: item.previousMeta
          ? {
              snoozedUntil: item.previousMeta.snoozedUntil,
              settledAt: item.previousMeta.settledAt,
            }
          : null,
        wasPinned: Boolean(item.wasPinned),
      })
    }
  }

  return {
    action,
    entries: [...mergedById.values()],
    createdAt: nowMs,
    expiresAt: nowMs + windowMs,
    composerTypedSinceAction: false,
  }
}

export function markComposerTyped(
  current: AggregatedUndoBatch | null,
): AggregatedUndoBatch | null {
  if (!current || current.composerTypedSinceAction) return current
  return {
    ...current,
    composerTypedSinceAction: true,
  }
}

export function shouldHijackUndoShortcut(
  current: AggregatedUndoBatch | null,
  nowMs: number,
  targetIsEditable: boolean,
): boolean {
  if (!current || current.entries.length === 0 || nowMs >= current.expiresAt) {
    return false
  }
  if (!targetIsEditable) {
    return true
  }
  return !current.composerTypedSinceAction
}

export function buildUndoRestorePlan(batch: AggregatedUndoBatch): UndoRestorePlan {
  const sessionPatches: Record<string, TaskSessionMetaPatch> = {}
  const repinSessionIds: string[] = []
  const unpinSessionIds: string[] = []

  for (const entry of batch.entries) {
    sessionPatches[entry.sessionId] = entry.previousMeta
      ? {
          snoozedUntil: entry.previousMeta.snoozedUntil,
          settledAt: entry.previousMeta.settledAt,
        }
      : { snoozedUntil: null, settledAt: null }
    if (entry.wasPinned) {
      repinSessionIds.push(entry.sessionId)
    }
  }

  return {
    sessionPatches,
    repinSessionIds,
    unpinSessionIds,
  }
}

export function formatUndoBatchMessage(
  batch: AggregatedUndoBatch,
  locale: SupportedLocale,
): string {
  const count = batch.entries.length
  if (count === 1) {
    const title = batch.entries[0]!.title
    if (batch.action === 'settle') return t(locale, 'toast.settled', { title })
    if (batch.action === 'snooze') return t(locale, 'toast.snoozed', { title })
    if (batch.action === 'wake') return t(locale, 'toast.woken', { title })
    return t(locale, 'toast.reopened', { title })
  }
  if (batch.action === 'settle') return t(locale, 'undo.settledBatch', { count })
  if (batch.action === 'snooze') return t(locale, 'undo.snoozedBatch', { count })
  if (batch.action === 'wake') return t(locale, 'undo.wokenBatch', { count })
  return t(locale, 'undo.reopenedBatch', { count })
}

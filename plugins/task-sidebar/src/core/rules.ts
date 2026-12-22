/**
 * Pure domain rules for `@dsh-sora/dsh-task-sidebar`:
 * - Strict section precedence (`sectionOf`)
 * - Normalization rules R1–R7
 * - Deterministic sorting for active / snoozed / settled sections
 * - Snooze time preset computation
 * - State patch validation & optimistic replay merge
 *
 * @module @dsh-sora/dsh-task-sidebar/core/rules
 */

import {
  DEFAULT_WORKSPACE_DIR_BASENAME,
  MAX_PINNED_WORKSPACES,
  MAX_PROJECT_FILTER_ITEMS,
  MAX_TASK_SESSIONS,
  TASK_SIDEBAR_STATE_VERSION,
  type PendingInteractionKind,
  type SessionEvalInput,
  type SessionNormalizationResult,
  type SnoozePresetId,
  type SortDirection,
  type SortWorkspacesOptions,
  type TaskSectionId,
  type TaskSessionMeta,
  type TaskSessionMetaPatch,
  type TaskSidebarPatchPayload,
  type TaskSidebarPrefs,
  type TaskSidebarPrefsPatch,
  type TaskSidebarState,
  type TransitionGuardResult,
  type ViewMode,
  type WorkspaceSortBy,
  type WorkspaceSortInput,
} from './types.ts'

export * from './types.ts'

const PENDING_KINDS: ReadonlySet<string> = new Set<PendingInteractionKind>([
  'approval',
  'plan-review',
  'question',
])

/** Strict ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`). */
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/

export function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms)
}

export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value || value === 'inf') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

export function isPendingInteraction(kind: string | null | undefined): kind is PendingInteractionKind {
  return typeof kind === 'string' && PENDING_KINDS.has(kind)
}

/**
 * Derive persistent continuation-error status from DSH `projectionsBySession[id]`.
 */
export function hasPersistentContinuationError(projection: unknown): boolean {
  if (!projection || typeof projection !== 'object') return false
  const values = (projection as { values?: Record<string, unknown> }).values
  if (!values || typeof values !== 'object') return false
  return values.conversationContinuation !== undefined && values.conversationContinuation !== null
}

/**
 * Attention predicate:
 * - `pendingInteraction` in `'approval' | 'plan-review' | 'question'`
 * - OR `hasError` (realtime `api-session/error` or persistent `conversationContinuation !== null`)
 * - OR `completionUnread === true`
 */
export function isAttention(input: Pick<SessionEvalInput, 'pendingInteraction' | 'hasError' | 'completionUnread'>): boolean {
  return (
    isPendingInteraction(input.pendingInteraction) ||
    input.hasError === true ||
    input.completionUnread === true
  )
}

/**
 * Rule R7 guard: `pending` or `error` sessions MUST NOT be snoozed or settled.
 */
export function canSnoozeOrSettle(
  input: Pick<SessionEvalInput, 'pendingInteraction' | 'hasError'>,
): TransitionGuardResult {
  if (isPendingInteraction(input.pendingInteraction)) {
    return { allowed: false, reason: 'pending' }
  }
  if (input.hasError === true) {
    return { allowed: false, reason: 'error' }
  }
  return { allowed: true }
}

export function isActivelySnoozed(
  meta: TaskSessionMeta | undefined,
  nowMs: number,
): boolean {
  if (!meta || meta.snoozedUntil == null) return false
  if (meta.snoozedUntil === 'inf') return true
  const targetMs = parseIsoMs(meta.snoozedUntil)
  return targetMs !== null && targetMs > nowMs
}

/**
 * Strict precedence classification for Mode B (Task Status Stream):
 * 1. `archived` (hidden in Mode B; visible only in search)
 * 2. `pinned`
 * 3. `attention` -> grouped at top of `active`
 * 4. `snoozed` (`snoozedUntil === 'inf' || snoozedUntil > now`)
 * 5. `settled` (`settledAt != null`)
 * 6. `working` (`running && prefs.showWorking`)
 * 7. `active`
 */
export function sectionOf(
  input: SessionEvalInput,
  meta: TaskSessionMeta | undefined,
  prefs: Pick<TaskSidebarPrefs, 'showWorking'>,
  nowMs: number,
): TaskSectionId {
  if (input.archived) return 'archived'
  if (input.pinned) return 'pinned'
  if (isAttention(input)) return 'active'
  if (isActivelySnoozed(meta, nowMs)) return 'snoozed'
  if (meta?.settledAt != null) return 'settled'
  if (input.running && prefs.showWorking) return 'working'
  return 'active'
}

/**
 * Normalization rules R1–R4:
 * - R1: `isAttention(s)` && `snoozedUntil != null` -> clear `snoozedUntil`
 * - R2: `isAttention(s)` && `settledAt != null` -> clear `settledAt`
 * - R3: `snoozedUntil !== 'inf' && snoozedUntil <= now` -> clear `snoozedUntil`
 * - R4: `settledAt != null && lastActivityAt > settledAt` -> clear `settledAt`
 *
 * Also returns `nextWakeAtMs`, the earliest future finite snooze expiration timestamp
 * so the UI can maintain a single timer.
 */
export function normalizeTaskState(
  sessions: readonly SessionEvalInput[],
  metaMap: Readonly<Record<string, TaskSessionMeta>>,
  nowMs: number,
): SessionNormalizationResult {
  const nextSessions: Record<string, TaskSessionMeta> = {}
  const sessionPatches: Record<string, TaskSessionMetaPatch> = {}
  let hasChanges = false
  let nextWakeAtMs: number | null = null

  const byId = new Map<string, SessionEvalInput>()
  for (const s of sessions) {
    byId.set(s.id, s)
  }

  for (const [id, rawMeta] of Object.entries(metaMap)) {
    let snoozedUntil = rawMeta.snoozedUntil ?? null
    let settledAt = rawMeta.settledAt ?? null
    const patch: { snoozedUntil?: null; settledAt?: null } = {}
    const live = byId.get(id)

    if (live && isAttention(live)) {
      // R1: attention wakes snoozed
      if (snoozedUntil !== null) {
        snoozedUntil = null
        patch.snoozedUntil = null
      }
      // R2: attention re-activates settled
      if (settledAt !== null) {
        settledAt = null
        patch.settledAt = null
      }
    }

    // R3: finite snooze expired (applies even if session is not in live array)
    if (snoozedUntil !== null && snoozedUntil !== 'inf') {
      const targetMs = parseIsoMs(snoozedUntil)
      if (targetMs === null || targetMs <= nowMs) {
        snoozedUntil = null
        patch.snoozedUntil = null
      } else if (nextWakeAtMs === null || targetMs < nextWakeAtMs) {
        nextWakeAtMs = targetMs
      }
    }

    // R4: new activity after settledAt flows back to active
    if (settledAt !== null && live) {
      const settledMs = parseIsoMs(settledAt)
      if (settledMs !== null && live.lastActivityAt > settledMs) {
        settledAt = null
        patch.settledAt = null
      }
    }

    if (Object.keys(patch).length > 0) {
      hasChanges = true
      sessionPatches[id] = patch
    }

    if (snoozedUntil !== null || settledAt !== null) {
      nextSessions[id] = { snoozedUntil, settledAt }
    }
  }

  return {
    nextSessions,
    sessionPatches,
    hasChanges,
    nextWakeAtMs,
  }
}

/**
 * Rule R5: pinning a session clears both `snoozedUntil` and `settledAt`.
 */
export function buildPinClearPatch(
  currentMeta: TaskSessionMeta | undefined,
): TaskSessionMetaPatch | null {
  if (!currentMeta) return null
  if (currentMeta.snoozedUntil === null && currentMeta.settledAt === null) return null
  return { snoozedUntil: null, settledAt: null }
}

/**
 * Rule R6: snoozing or settling a `completionUnread` session treats it as read.
 */
export function shouldMarkReadOnTransition(
  input: Pick<SessionEvalInput, 'completionUnread'>,
  action: 'snooze' | 'settle',
): boolean {
  return (action === 'snooze' || action === 'settle') && input.completionUnread === true
}

/**
 * Priority rank inside `active` section:
 * 0 = pending / error
 * 1 = unread
 * 2 = running
 * 3 = idle
 */
export function activeSortRank(input: SessionEvalInput): 0 | 1 | 2 | 3 {
  if (isPendingInteraction(input.pendingInteraction) || input.hasError) return 0
  if (input.completionUnread) return 1
  if (input.running) return 2
  return 3
}

export function sortActiveSessions<T extends SessionEvalInput>(
  items: readonly T[],
  sortDirection: SortDirection = 'desc',
): T[] {
  return [...items].sort((a, b) => {
    const rankDiff = activeSortRank(a) - activeSortRank(b)
    if (rankDiff !== 0) return rankDiff
    const timeDiff =
      sortDirection === 'asc'
        ? a.lastActivityAt - b.lastActivityAt
        : b.lastActivityAt - a.lastActivityAt
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

export function sortWorkingSessions<T extends SessionEvalInput>(
  items: readonly T[],
  sortDirection: SortDirection = 'desc',
): T[] {
  return [...items].sort((a, b) => {
    const timeDiff =
      sortDirection === 'asc'
        ? a.lastActivityAt - b.lastActivityAt
        : b.lastActivityAt - a.lastActivityAt
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

export function sortSnoozedSessions<T extends SessionEvalInput>(
  items: readonly T[],
  metaMap: Readonly<Record<string, TaskSessionMeta>>,
  sortDirection: SortDirection = 'desc',
): T[] {
  return [...items].sort((a, b) => {
    const aUntil = metaMap[a.id]?.snoozedUntil ?? 'inf'
    const bUntil = metaMap[b.id]?.snoozedUntil ?? 'inf'
    const aInf = aUntil === 'inf'
    const bInf = bUntil === 'inf'
    if (aInf && !bInf) return 1
    if (!aInf && bInf) return -1
    if (!aInf && !bInf) {
      const aMs = parseIsoMs(aUntil) ?? Number.MAX_SAFE_INTEGER
      const bMs = parseIsoMs(bUntil) ?? Number.MAX_SAFE_INTEGER
      if (aMs !== bMs) return aMs - bMs
    }
    const timeDiff =
      sortDirection === 'asc'
        ? a.lastActivityAt - b.lastActivityAt
        : b.lastActivityAt - a.lastActivityAt
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

export function sortSettledSessions<T extends SessionEvalInput>(
  items: readonly T[],
  metaMap: Readonly<Record<string, TaskSessionMeta>>,
  sortDirection: SortDirection = 'desc',
): T[] {
  return [...items].sort((a, b) => {
    const aMs = parseIsoMs(metaMap[a.id]?.settledAt) ?? a.lastActivityAt
    const bMs = parseIsoMs(metaMap[b.id]?.settledAt) ?? b.lastActivityAt
    if (aMs !== bMs) {
      return sortDirection === 'asc' ? aMs - bMs : bMs - aMs
    }
    return a.id.localeCompare(b.id)
  })
}

/**
 * Compute snooze target for the 6 presets:
 * - `'3h'`: now + 3 hours
 * - `'tonight'`: today 20:00 local; if <= 30 min away or already past, tomorrow 20:00 local
 * - `'tomorrow-morning'`: tomorrow 09:00 local
 * - `'next-monday'`: upcoming Monday 09:00 local (always at least next week if today is Monday)
 * - `'inf'`: `'inf'`
 */
export function computeSnoozePreset(
  preset: SnoozePresetId,
  nowInput: Date | number = new Date(),
): string {
  if (preset === 'inf') return 'inf'
  const now = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput)
  const nowMs = now.getTime()

  if (preset === '3h') {
    return new Date(nowMs + 3 * 60 * 60 * 1000).toISOString()
  }

  if (preset === 'tonight') {
    const target = new Date(nowMs)
    target.setHours(20, 0, 0, 0)
    if (target.getTime() - nowMs <= 30 * 60 * 1000) {
      target.setDate(target.getDate() + 1)
    }
    return target.toISOString()
  }

  if (preset === 'tomorrow-morning') {
    const target = new Date(nowMs)
    target.setDate(target.getDate() + 1)
    target.setHours(9, 0, 0, 0)
    return target.toISOString()
  }

  // 'next-monday'
  const target = new Date(nowMs)
  const day = target.getDay() // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const daysUntilNextMonday = day === 1 ? 7 : ((8 - day) % 7)
  target.setDate(target.getDate() + daysUntilNextMonday)
  target.setHours(9, 0, 0, 0)
  return target.toISOString()
}

export const WORKSPACE_SORT_BY_VALUES: ReadonlySet<WorkspaceSortBy> = new Set<WorkspaceSortBy>([
  'none',
  'name',
  'created',
  'manual',
])

export function isWorkspaceSortBy(value: unknown): value is WorkspaceSortBy {
  return typeof value === 'string' && WORKSPACE_SORT_BY_VALUES.has(value as WorkspaceSortBy)
}

/**
 * Normalize raw `workspaceSortBy` values, smoothly migrating legacy `'recent'`
 * persisted in older state files or patches to `'none'` (default completion-time sort).
 */
export function normalizeWorkspaceSortBy(
  value: unknown,
  fallback: WorkspaceSortBy = 'none',
): WorkspaceSortBy {
  if (value === 'recent') return 'none'
  return isWorkspaceSortBy(value) ? value : fallback
}

export function isDefaultWorkspacePath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return false
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const base = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed
  return base.toLowerCase() === DEFAULT_WORKSPACE_DIR_BASENAME
}

export function isDefaultWorkspace(
  ws: Pick<WorkspaceSortInput, 'workspaceId' | 'path' | 'isDefault'>,
  defaultWorkspaceId?: string | null,
): boolean {
  if (typeof defaultWorkspaceId === 'string' && defaultWorkspaceId.length > 0) {
    return ws.workspaceId === defaultWorkspaceId
  }
  return ws.isDefault === true || isDefaultWorkspacePath(ws.path)
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Deterministic multi-dimensional Mode A workspace ordering:
 * - When `pinDefaultWorkspaceTop === true`:
 *     Default workspace > Pinned workspaces (sorted) > Regular workspaces (sorted)
 * - When `pinDefaultWorkspaceTop === false`:
 *     Pinned workspaces (sorted) > Regular workspaces incl. default (sorted)
 *
 * Default sort is `'none'` (completion / latest session activity time descending,
 * falling back to `updatedAt || createdAt || 0`). Legacy `'recent'` maps to `'none'`.
 */
export function sortWorkspacesForModeA<T extends WorkspaceSortInput>(
  workspaces: readonly T[],
  options: SortWorkspacesOptions,
): T[] {
  const pinnedSet = new Set(options.pinnedWorkspaceIds)
  const sortBy: WorkspaceSortBy = normalizeWorkspaceSortBy(options.sortBy, 'none')
  const direction: SortDirection = options.sortDirection === 'asc' ? 'asc' : 'desc'
  const dirSign = direction === 'asc' ? 1 : -1
  const locale = options.locale || 'zh-CN'

  const tierOf = (ws: T): number => {
    const isDef = isDefaultWorkspace(ws, options.defaultWorkspaceId)
    const isPinned = pinnedSet.has(ws.workspaceId)
    if (options.pinDefaultWorkspaceTop) {
      if (isDef) return 0
      return isPinned ? 1 : 2
    }
    return isPinned ? 0 : 1
  }

  const recentMetric = (ws: T): number => {
    if (
      typeof ws.latestSessionActivityAt === 'number'
      && Number.isFinite(ws.latestSessionActivityAt)
      && ws.latestSessionActivityAt > 0
    ) {
      return ws.latestSessionActivityAt
    }
    return parseTimestampMs(ws.updatedAt) ?? parseTimestampMs(ws.createdAt) ?? 0
  }

  const createdMetric = (ws: T): number => {
    const fromMeta = parseTimestampMs(ws.createdAt)
    if (fromMeta !== null) return fromMeta
    if (
      typeof ws.earliestSessionActivityAt === 'number'
      && Number.isFinite(ws.earliestSessionActivityAt)
      && ws.earliestSessionActivityAt > 0
    ) {
      return ws.earliestSessionActivityAt
    }
    return 0
  }

  const compareTitle = (a: T, b: T): number =>
    a.title.localeCompare(b.title, locale, { numeric: true, sensitivity: 'base' })

  const compareDirectionalTieBreak = (a: T, b: T): number => {
    const nameCmp = compareTitle(a, b)
    if (nameCmp !== 0) return nameCmp * dirSign
    if (a.manualIndex !== b.manualIndex) return (a.manualIndex - b.manualIndex) * dirSign
    return a.workspaceId.localeCompare(b.workspaceId) * dirSign
  }

  return [...workspaces].sort((a, b) => {
    const tierDiff = tierOf(a) - tierOf(b)
    if (tierDiff !== 0) return tierDiff

    if (sortBy === 'manual') {
      if (a.manualIndex !== b.manualIndex) return a.manualIndex - b.manualIndex
      return a.workspaceId.localeCompare(b.workspaceId)
    }

    if (sortBy === 'name') {
      const nameCmp = compareTitle(a, b)
      if (nameCmp !== 0) return nameCmp * dirSign
      if (a.manualIndex !== b.manualIndex) return (a.manualIndex - b.manualIndex) * dirSign
      return a.workspaceId.localeCompare(b.workspaceId) * dirSign
    }

    if (sortBy === 'created') {
      const aMs = createdMetric(a)
      const bMs = createdMetric(b)
      if (aMs !== bMs) return (aMs - bMs) * dirSign
      return compareDirectionalTieBreak(a, b)
    }

    // Default: 'none' (completion / latest session activity time)
    const aMs = recentMetric(a)
    const bMs = recentMetric(b)
    if (aMs !== bMs) return (aMs - bMs) * dirSign
    return compareDirectionalTieBreak(a, b)
  })
}

/**
 * Pick the next active session to focus when settling/snoozing the currently active one
 * and `autoNext` is enabled.
 */
export function pickAutoNextSessionId(
  orderedActiveIds: readonly string[],
  removedSessionId: string,
): string | null {
  const idx = orderedActiveIds.indexOf(removedSessionId)
  if (idx === -1) return orderedActiveIds[0] ?? null
  if (idx + 1 < orderedActiveIds.length) return orderedActiveIds[idx + 1]
  if (idx - 1 >= 0) return orderedActiveIds[idx - 1]
  return null
}

/**
 * Validate a `PATCH /api/dsh-sora/task-sidebar/state` request body.
 */
export function validateStatePatch(
  raw: unknown,
): { ok: true; patch: TaskSidebarPatchPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Patch body must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>

  const allowedTopKeys = new Set(['baseRevision', 'prefs', 'sessions'])
  for (const key of Object.keys(obj)) {
    if (!allowedTopKeys.has(key)) {
      return { ok: false, error: `Unknown top-level field: ${key}` }
    }
  }

  if (
    typeof obj.baseRevision !== 'number' ||
    !Number.isInteger(obj.baseRevision) ||
    obj.baseRevision < 0
  ) {
    return { ok: false, error: 'baseRevision must be a non-negative integer' }
  }

  let prefsPatch: TaskSidebarPrefsPatch | undefined
  if (obj.prefs !== undefined) {
    if (!obj.prefs || typeof obj.prefs !== 'object' || Array.isArray(obj.prefs)) {
      return { ok: false, error: 'prefs must be an object' }
    }
    const p = obj.prefs as Record<string, unknown>
    const allowedPrefKeys = new Set([
      'viewMode',
      'showWorking',
      'showArchivedInWorkspace',
      'autoNext',
      'sortDirection',
      'projectFilter',
      'pinnedWorkspaceIds',
      'pinDefaultWorkspaceTop',
      'workspaceSortBy',
      'workspaceSortDirection',
    ])
    for (const key of Object.keys(p)) {
      if (!allowedPrefKeys.has(key)) {
        return { ok: false, error: `Unknown prefs field: ${key}` }
      }
    }
    const cleaned: {
      viewMode?: ViewMode
      showWorking?: boolean
      showArchivedInWorkspace?: boolean
      autoNext?: boolean
      sortDirection?: SortDirection
      projectFilter?: string[]
      pinnedWorkspaceIds?: string[]
      pinDefaultWorkspaceTop?: boolean
      workspaceSortBy?: WorkspaceSortBy
      workspaceSortDirection?: SortDirection
    } = {}
    if (p.viewMode !== undefined) {
      if (p.viewMode !== 'workspace' && p.viewMode !== 'status') {
        return { ok: false, error: 'prefs.viewMode must be "workspace" or "status"' }
      }
      cleaned.viewMode = p.viewMode
    }
    if (p.showWorking !== undefined) {
      if (typeof p.showWorking !== 'boolean') {
        return { ok: false, error: 'prefs.showWorking must be a boolean' }
      }
      cleaned.showWorking = p.showWorking
    }
    if (p.showArchivedInWorkspace !== undefined) {
      if (typeof p.showArchivedInWorkspace !== 'boolean') {
        return { ok: false, error: 'prefs.showArchivedInWorkspace must be a boolean' }
      }
      cleaned.showArchivedInWorkspace = p.showArchivedInWorkspace
    }
    if (p.autoNext !== undefined) {
      if (typeof p.autoNext !== 'boolean') {
        return { ok: false, error: 'prefs.autoNext must be a boolean' }
      }
      cleaned.autoNext = p.autoNext
    }
    if (p.sortDirection !== undefined) {
      if (p.sortDirection !== 'desc' && p.sortDirection !== 'asc') {
        return { ok: false, error: 'prefs.sortDirection must be "desc" or "asc"' }
      }
      cleaned.sortDirection = p.sortDirection
    }
    if (p.projectFilter !== undefined) {
      if (!Array.isArray(p.projectFilter)) {
        return { ok: false, error: 'prefs.projectFilter must be an array' }
      }
      if (p.projectFilter.length > MAX_PROJECT_FILTER_ITEMS) {
        return {
          ok: false,
          error: `prefs.projectFilter exceeds maximum of ${MAX_PROJECT_FILTER_ITEMS} items`,
        }
      }
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const item of p.projectFilter) {
        if (typeof item !== 'string' || item.length === 0 || item.length > 512) {
          return { ok: false, error: 'prefs.projectFilter entries must be non-empty strings (<=512 chars)' }
        }
        if (!seen.has(item)) {
          seen.add(item)
          deduped.push(item)
        }
      }
      cleaned.projectFilter = deduped
    }
    if (p.pinnedWorkspaceIds !== undefined) {
      if (!Array.isArray(p.pinnedWorkspaceIds)) {
        return { ok: false, error: 'prefs.pinnedWorkspaceIds must be an array' }
      }
      if (p.pinnedWorkspaceIds.length > MAX_PINNED_WORKSPACES) {
        return {
          ok: false,
          error: `prefs.pinnedWorkspaceIds exceeds maximum of ${MAX_PINNED_WORKSPACES} items`,
        }
      }
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const item of p.pinnedWorkspaceIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > 512) {
          return { ok: false, error: 'prefs.pinnedWorkspaceIds entries must be non-empty strings (<=512 chars)' }
        }
        if (!seen.has(item)) {
          seen.add(item)
          deduped.push(item)
        }
      }
      cleaned.pinnedWorkspaceIds = deduped
    }
    if (p.pinDefaultWorkspaceTop !== undefined) {
      if (typeof p.pinDefaultWorkspaceTop !== 'boolean') {
        return { ok: false, error: 'prefs.pinDefaultWorkspaceTop must be a boolean' }
      }
      cleaned.pinDefaultWorkspaceTop = p.pinDefaultWorkspaceTop
    }
    if (p.workspaceSortBy !== undefined) {
      if (p.workspaceSortBy === 'recent') {
        cleaned.workspaceSortBy = 'none'
      } else if (isWorkspaceSortBy(p.workspaceSortBy)) {
        cleaned.workspaceSortBy = p.workspaceSortBy
      } else {
        return { ok: false, error: 'prefs.workspaceSortBy must be "none", "name", "created", or "manual"' }
      }
    }
    if (p.workspaceSortDirection !== undefined) {
      if (p.workspaceSortDirection !== 'desc' && p.workspaceSortDirection !== 'asc') {
        return { ok: false, error: 'prefs.workspaceSortDirection must be "desc" or "asc"' }
      }
      cleaned.workspaceSortDirection = p.workspaceSortDirection
    }
    prefsPatch = cleaned
  }

  let sessionsPatch: Record<string, TaskSessionMetaPatch | null> | undefined
  if (obj.sessions !== undefined) {
    if (!obj.sessions || typeof obj.sessions !== 'object' || Array.isArray(obj.sessions)) {
      return { ok: false, error: 'sessions must be an object map' }
    }
    const entries = Object.entries(obj.sessions as Record<string, unknown>)
    if (entries.length > MAX_TASK_SESSIONS) {
      return { ok: false, error: `sessions exceeds maximum of ${MAX_TASK_SESSIONS} entries` }
    }
    sessionsPatch = {}
    for (const [sid, rawVal] of entries) {
      if (!sid || sid.length > 256 || sid === '__proto__' || sid === 'constructor' || sid === 'prototype') {
        return { ok: false, error: `Invalid session key: ${sid}` }
      }
      if (rawVal === null) {
        sessionsPatch[sid] = null
        continue
      }
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
        return { ok: false, error: `sessions[${sid}] must be an object or null` }
      }
      const metaObj = rawVal as Record<string, unknown>
      for (const mk of Object.keys(metaObj)) {
        if (mk !== 'snoozedUntil' && mk !== 'settledAt') {
          return { ok: false, error: `Unknown session meta field: ${mk}` }
        }
      }
      const cleanedMeta: { snoozedUntil?: string | null; settledAt?: string | null } = {}
      if (metaObj.snoozedUntil !== undefined) {
        const sv = metaObj.snoozedUntil
        if (sv !== null && sv !== 'inf' && !isValidIsoUtc(sv)) {
          return { ok: false, error: `sessions[${sid}].snoozedUntil must be ISO UTC, "inf", or null` }
        }
        cleanedMeta.snoozedUntil = sv
      }
      if (metaObj.settledAt !== undefined) {
        const tv = metaObj.settledAt
        if (tv !== null && !isValidIsoUtc(tv)) {
          return { ok: false, error: `sessions[${sid}].settledAt must be ISO UTC or null` }
        }
        cleanedMeta.settledAt = tv
      }
      sessionsPatch[sid] = cleanedMeta
    }
  }

  return {
    ok: true,
    patch: {
      baseRevision: obj.baseRevision,
      ...(prefsPatch !== undefined ? { prefs: prefsPatch } : {}),
      ...(sessionsPatch !== undefined ? { sessions: sessionsPatch } : {}),
    },
  }
}

/**
 * Pure patch application used on both Host (with revision bump) and Client
 * (optimistic preview and 409 conflict replay).
 */
export function applyStatePatch(
  current: TaskSidebarState,
  patch: Omit<TaskSidebarPatchPayload, 'baseRevision'>,
  bumpRevision: boolean,
): { ok: true; state: TaskSidebarState } | { ok: false; error: string } {
  const nextPrefs: TaskSidebarPrefs = patch.prefs
    ? {
        viewMode: patch.prefs.viewMode ?? current.prefs.viewMode,
        showWorking: patch.prefs.showWorking ?? current.prefs.showWorking,
        showArchivedInWorkspace:
          patch.prefs.showArchivedInWorkspace ?? current.prefs.showArchivedInWorkspace,
        autoNext: patch.prefs.autoNext ?? current.prefs.autoNext,
        sortDirection: patch.prefs.sortDirection ?? current.prefs.sortDirection,
        projectFilter:
          patch.prefs.projectFilter !== undefined
            ? [...patch.prefs.projectFilter]
            : [...current.prefs.projectFilter],
        pinnedWorkspaceIds:
          patch.prefs.pinnedWorkspaceIds !== undefined
            ? [...patch.prefs.pinnedWorkspaceIds]
            : [...(current.prefs.pinnedWorkspaceIds ?? [])],
        pinDefaultWorkspaceTop:
          patch.prefs.pinDefaultWorkspaceTop ?? (current.prefs.pinDefaultWorkspaceTop ?? true),
        workspaceSortBy: normalizeWorkspaceSortBy(
          patch.prefs.workspaceSortBy ?? current.prefs.workspaceSortBy,
          'none',
        ),
        workspaceSortDirection:
          patch.prefs.workspaceSortDirection ?? (current.prefs.workspaceSortDirection ?? 'desc'),
      }
    : {
        ...current.prefs,
        projectFilter: [...current.prefs.projectFilter],
        pinnedWorkspaceIds: [...(current.prefs.pinnedWorkspaceIds ?? [])],
        pinDefaultWorkspaceTop: current.prefs.pinDefaultWorkspaceTop ?? true,
        workspaceSortBy: normalizeWorkspaceSortBy(current.prefs.workspaceSortBy, 'none'),
        workspaceSortDirection: current.prefs.workspaceSortDirection ?? 'desc',
      }

  const nextSessions: Record<string, TaskSessionMeta> = Object.create(null)
  for (const [sid, meta] of Object.entries(current.sessions)) {
    nextSessions[sid] = {
      snoozedUntil: meta.snoozedUntil ?? null,
      settledAt: meta.settledAt ?? null,
    }
  }

  if (patch.sessions) {
    for (const [sid, delta] of Object.entries(patch.sessions)) {
      if (delta === null) {
        delete nextSessions[sid]
        continue
      }
      const prev = nextSessions[sid] ?? { snoozedUntil: null, settledAt: null }
      const snoozedUntil =
        delta.snoozedUntil !== undefined ? delta.snoozedUntil : prev.snoozedUntil
      const settledAt =
        delta.settledAt !== undefined ? delta.settledAt : prev.settledAt
      if (snoozedUntil === null && settledAt === null) {
        delete nextSessions[sid]
      } else {
        nextSessions[sid] = { snoozedUntil, settledAt }
      }
    }
  }

  const totalSessions = Object.keys(nextSessions).length
  if (totalSessions > MAX_TASK_SESSIONS) {
    return {
      ok: false,
      error: `Resulting sessions count (${totalSessions}) exceeds maximum of ${MAX_TASK_SESSIONS}`,
    }
  }

  const plainSessions: Record<string, TaskSessionMeta> = {}
  for (const [sid, meta] of Object.entries(nextSessions)) {
    plainSessions[sid] = meta
  }

  return {
    ok: true,
    state: {
      version: TASK_SIDEBAR_STATE_VERSION,
      revision: bumpRevision ? current.revision + 1 : current.revision,
      prefs: nextPrefs,
      sessions: plainSessions,
      ...(current.defaultWorkspaceId !== undefined
        ? { defaultWorkspaceId: current.defaultWorkspaceId }
        : {}),
    },
  }
}

/**
 * Merge two unconfirmed local patches into a single composite patch
 * (used when replaying local changes on top of a 409 `current` state).
 */
export function mergePendingPatches(
  older: Omit<TaskSidebarPatchPayload, 'baseRevision'> | null,
  newer: Omit<TaskSidebarPatchPayload, 'baseRevision'>,
): Omit<TaskSidebarPatchPayload, 'baseRevision'> {
  if (!older) return newer
  const mergedPrefs: TaskSidebarPrefsPatch | undefined =
    older.prefs || newer.prefs
      ? { ...(older.prefs ?? {}), ...(newer.prefs ?? {}) }
      : undefined
  let mergedSessions: Record<string, TaskSessionMetaPatch | null> | undefined
  if (older.sessions || newer.sessions) {
    mergedSessions = { ...(older.sessions ?? {}) }
    for (const [sid, delta] of Object.entries(newer.sessions ?? {})) {
      if (delta === null) {
        mergedSessions[sid] = null
      } else {
        const prev = mergedSessions[sid]
        mergedSessions[sid] =
          prev && prev !== null ? { ...prev, ...delta } : { ...delta }
      }
    }
  }
  return {
    ...(mergedPrefs ? { prefs: mergedPrefs } : {}),
    ...(mergedSessions ? { sessions: mergedSessions } : {}),
  }
}

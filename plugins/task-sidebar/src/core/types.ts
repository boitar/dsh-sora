/**
 * Core types and validation constants for `@dsh-sora/dsh-task-sidebar`.
 * @module @dsh-sora/dsh-task-sidebar/core/types
 */

export const TASK_SIDEBAR_STATE_VERSION = 1 as const
export const MAX_STATE_BODY_BYTES = 1024 * 1024 // 1 MiB
export const MAX_PROJECT_FILTER_ITEMS = 200
export const MAX_PINNED_WORKSPACES = 200
export const MAX_TASK_SESSIONS = 50_000
export const DEFAULT_WORKSPACE_DIR_BASENAME = 'default-workspace' as const
export const UNGROUPED_PROJECT_KEY = '__none' as const
export const SETTLED_INITIAL_VISIBLE = 10
export const SETTLED_LOAD_MORE_STEP = 25
export const SETTLED_PAGE_SIZE = SETTLED_LOAD_MORE_STEP

export type ViewMode = 'workspace' | 'status'
export type SortDirection = 'desc' | 'asc'
export type WorkspaceSortBy = 'recent' | 'name' | 'created' | 'manual'

export type TaskSectionId =
  | 'archived'
  | 'pinned'
  | 'active'
  | 'working'
  | 'snoozed'
  | 'settled'

export type PendingInteractionKind = 'approval' | 'plan-review' | 'question'

export type SnoozePresetId =
  | '3h'
  | 'tonight'
  | 'tomorrow-morning'
  | 'next-monday'
  | 'inf'

export interface TaskSidebarPrefs {
  readonly viewMode: ViewMode
  readonly showWorking: boolean
  readonly showArchivedInWorkspace: boolean
  readonly autoNext: boolean
  readonly sortDirection: SortDirection
  readonly projectFilter: readonly string[]
  readonly pinnedWorkspaceIds: readonly string[]
  readonly pinDefaultWorkspaceTop: boolean
  readonly workspaceSortBy: WorkspaceSortBy
  readonly workspaceSortDirection: SortDirection
}

export interface TaskSessionMeta {
  readonly snoozedUntil: string | null
  readonly settledAt: string | null
}

export interface TaskSidebarState {
  readonly version: typeof TASK_SIDEBAR_STATE_VERSION
  readonly revision: number
  readonly prefs: TaskSidebarPrefs
  readonly sessions: Readonly<Record<string, TaskSessionMeta>>
  readonly defaultWorkspaceId?: string | null
}

export interface TaskSidebarPrefsPatch {
  readonly viewMode?: ViewMode
  readonly showWorking?: boolean
  readonly showArchivedInWorkspace?: boolean
  readonly autoNext?: boolean
  readonly sortDirection?: SortDirection
  readonly projectFilter?: readonly string[]
  readonly pinnedWorkspaceIds?: readonly string[]
  readonly pinDefaultWorkspaceTop?: boolean
  readonly workspaceSortBy?: WorkspaceSortBy
  readonly workspaceSortDirection?: SortDirection
}

export interface WorkspaceSortInput {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly isDefault?: boolean
  readonly latestSessionActivityAt: number | null
  readonly earliestSessionActivityAt: number | null
  readonly manualIndex: number
}

export interface SortWorkspacesOptions {
  readonly defaultWorkspaceId?: string | null
  readonly pinDefaultWorkspaceTop: boolean
  readonly pinnedWorkspaceIds: readonly string[]
  readonly sortBy: WorkspaceSortBy
  readonly sortDirection: SortDirection
  readonly locale?: string
}

export interface TaskSessionMetaPatch {
  readonly snoozedUntil?: string | null
  readonly settledAt?: string | null
}

export interface TaskSidebarPatchPayload {
  readonly baseRevision: number
  readonly prefs?: TaskSidebarPrefsPatch
  readonly sessions?: Readonly<Record<string, TaskSessionMetaPatch | null>>
}

export interface SessionEvalInput {
  readonly id: string
  readonly archived: boolean
  readonly pinned: boolean
  readonly running: boolean
  readonly pendingInteraction: PendingInteractionKind | null | undefined
  readonly hasError: boolean
  readonly completionUnread: boolean
  readonly lastActivityAt: number
}

export interface SessionNormalizationResult {
  readonly nextSessions: Record<string, TaskSessionMeta>
  readonly sessionPatches: Record<string, TaskSessionMetaPatch>
  readonly hasChanges: boolean
  readonly nextWakeAtMs: number | null
}

export interface TransitionGuardResult {
  readonly allowed: boolean
  readonly reason?: 'pending' | 'error'
}

export function createDefaultPrefs(defaultViewMode: ViewMode = 'status'): TaskSidebarPrefs {
  return {
    viewMode: defaultViewMode === 'workspace' ? 'workspace' : 'status',
    showWorking: true,
    showArchivedInWorkspace: false,
    autoNext: true,
    sortDirection: 'desc',
    projectFilter: [],
    pinnedWorkspaceIds: [],
    pinDefaultWorkspaceTop: true,
    workspaceSortBy: 'recent',
    workspaceSortDirection: 'desc',
  }
}

export function createDefaultState(defaultViewMode: ViewMode = 'status'): TaskSidebarState {
  return {
    version: TASK_SIDEBAR_STATE_VERSION,
    revision: 0,
    prefs: createDefaultPrefs(defaultViewMode),
    sessions: {},
  }
}

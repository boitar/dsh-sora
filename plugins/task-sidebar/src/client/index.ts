/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-task-sidebar`.
 *
 * Registers at `priority: -10` on `kind: 'single'` slot `sidebar.workspaces`
 * (without re-declaring native child slots) so disabling this plugin restores
 * the official `WorkspaceBrowser` (`priority: 0`) untouched.
 *
 * Wave 3 upgrades:
 * - #7 P0 fix: all React Hooks strictly unconditional at top of component +
 *   dedicated `<TaskSidebarRail>` child component (zero Rules of Hooks violations
 *   across `wide: true <-> false` round-trips).
 * - #1 Sort direction toggle (`↓ Newest` / `↑ Oldest`) in Mode B sub-toolbar with
 *   urgent `pending`/`error` rows pinned to the top of Active.
 * - #11 `t3-code`-grade UX: quiet-recede attention model, right single-slot
 *   status/action reuse without title jitter, 500ms `RowShiftGuard`, 150ms FLIP +
 *   bottom `releasePadding`, 2s Working exit grace with instant pending/error
 *   penetration, inline aggregated footer undo bar with first-hit composer `⌘Z`
 *   hijack, Drag-to-Settle vertical action sweep, long-press `Alt` `1–9` jump
 *   keycaps, 350ms portaled hover detail card, keyboard flow + inline rename, and
 *   localStorage-persisted collapse states.
 *
 * @module @dsh-sora/dsh-task-sidebar/client
 */

import {
  SETTLED_INITIAL_VISIBLE,
  SETTLED_LOAD_MORE_STEP,
  UNGROUPED_PROJECT_KEY,
  buildPinClearPatch,
  canSnoozeOrSettle,
  computeSnoozePreset,
  createDefaultState,
  hasPersistentContinuationError,
  isAttention,
  isDefaultWorkspace,
  isPendingInteraction,
  normalizeTaskState,
  normalizeWorkspaceSortBy,
  parseIsoMs,
  pickAutoNextSessionId,
  sectionOf,
  shouldMarkReadOnTransition,
  sortActiveSessions,
  sortSettledSessions,
  sortSnoozedSessions,
  sortWorkingSessions,
  sortWorkspacesForModeA,
  type PendingInteractionKind,
  type SnoozePresetId,
  type SortDirection,
  type TaskSectionId,
  type TaskSessionMetaPatch,
  type TaskSidebarPatchPayload,
  type TaskSidebarState,
  type ViewMode,
  type WorkspaceSortBy,
  type WorkspaceSortInput,
} from '../core/rules.ts'
import {
  beginActionSweep,
  cancelActionSweep,
  extendActionSweep,
  isSessionEligibleForSweep,
  type ActionSweepState,
  type SweepActionKind,
} from './action-sweep.ts'
import {
  API_ADDITIONAL_DIRS_URL,
  AdditionalDirsModal,
} from './additional-dirs-modal.ts'
import { CommandSearchModal } from './command-search.ts'
import { ExternalRowSlot } from './external-slot.ts'
import { registerFleetOverview } from './fleet-overview.ts'
import {
  GIT_WORKBENCH_CHANGED_EVENT,
  collectVisibleSessionCwds,
  createSidebarGitHeadsClient,
  type SidebarGitHeadInfo,
  type SidebarGitHeadsClient,
} from './git-heads-client.ts'
import {
  registerHeaderPanelButtons,
  type SidebarRightControllerLike,
} from './header-panel-buttons.ts'
import {
  HOVER_CARD_DELAY_MS,
  SessionHoverCard,
  type HoverAnchorRect,
} from './hover-card.ts'
import {
  TASK_SIDEBAR_MESSAGES,
  t,
  type TaskSidebarLocaleKey,
} from './locales.ts'
import {
  WORKING_EXIT_GRACE_MS,
  WorkingExitGraceTracker,
  animateFlipRows,
  captureRowBoxes,
  computeReleasePadding,
  type CapturedRowBox,
} from './motion.ts'
import { TaskSidebarRail } from './rail-view.ts'
import {
  ICONS,
  IconSvg,
  defaultCustomDatetimeValue,
  detectActiveLocale,
  extractProjectionErrorSummary,
  formatRelativeShort,
  formatRunningElapsed,
  formatSnoozeTarget,
  getReact,
  safeGetService,
  type ContextMenusServiceLike,
  type EnrichedSession,
  type RemoteServiceLike,
  type SessionListStateLike,
  type SessionStatusLike,
  type SessionSummaryLike,
  type SessionsServiceLike,
  type SlotPropsLike,
  type TaskSidebarClientContext,
  type UiWorkspaceServiceLike,
  type WorkspaceSnapshotLike,
  type WorkspaceViewLike,
  type WorkspacesServiceLike,
} from './react-bridge.ts'
import { RowShiftGuard, measureRowTops } from './shift-guard.ts'
import {
  SIDEBAR_NAV_SETTINGS_ORDER,
  SIDEBAR_NAV_SETTINGS_SECTION_ID,
  SidebarNavSectionIcon,
  createSidebarNavSettingsSection,
} from './sidebar-nav-settings.ts'
import {
  createTaskSidebarClientBus,
  type AdditionalDirsModalTarget,
  type TaskSidebarClientBus,
} from './sidebar-state-bus.ts'
import { TASK_SIDEBAR_CSS, TASK_SIDEBAR_STYLE_ID } from './styles.ts'
import {
  BACKOFF_DELAYS_MS,
  IMMEDIATE_CONFLICT_RETRIES,
  TaskSidebarSyncController,
  type TaskSidebarSyncStatus,
} from './sync-controller.ts'
import {
  UNDO_WINDOW_MS,
  buildUndoRestorePlan,
  formatUndoBatchMessage,
  markComposerTyped,
  pushUndoAction,
  shouldHijackUndoShortcut,
  type AggregatedUndoBatch,
  type UndoActionKind,
  type UndoEntrySnapshot,
} from './undo-batch.ts'
import {
  WorkingAutoExpandTracker,
  deriveRowTrailingStatus,
  expandDockSection,
  getVisibleDockSections,
  isWorkingRowVisual,
  loadCollapseState,
  normalizeDockSections,
  saveCollapseState,
  shouldRecedeRow,
  toggleDockSection,
  type DockSectionId,
  type SidebarCollapseState,
  type TrailingStatusDescriptor,
} from './visual-model.ts'

export { TASK_SIDEBAR_MESSAGES, resolveLocale, t } from './locales.ts'
export {
  ALL_SCOPE_GROUP_PREVIEW_LIMIT,
  API_CONVERSATION_SEARCH_URL,
  COMMAND_SEARCH_SCOPES,
  CONVERSATION_SEARCH_DEBOUNCE_MS,
  CommandSearchModal,
  RECENT_SESSIONS_LIMIT,
  buildCommandSearchModel,
  findHighlightSpans,
  matchesAllTokens,
  openSettingsSection,
  renderMultiTokenHighlight,
  tokenizeSearchQuery,
  type CommandQuickAction,
  type CommandSearchActionRow,
  type CommandSearchFlatItem,
  type CommandSearchGroup,
  type CommandSearchMessageRow,
  type CommandSearchModalProps,
  type CommandSearchModel,
  type CommandSearchScope,
  type CommandSearchSessionRow,
  type CommandSearchViewAllRow,
  type CommandSearchWorkspaceRow,
  type ConversationMessageHit,
  type HighlightSpan,
} from './command-search.ts'
export {
  MAX_PINNED_PANELS,
  SIDEBAR_NAV_SETTINGS_ORDER,
  SIDEBAR_NAV_SETTINGS_SECTION_ID,
  SidebarNavSectionIcon,
  computeVisiblePinnedIds,
  createSidebarNavSettingsSection,
  movePanelInOrder,
  resolveSidebarPanelPrefsService,
  sortSidebarPanels,
  type SidebarPanelEntry,
  type SidebarPanelPrefsService,
  type SidebarPanelPrefsSnapshot,
} from './sidebar-nav-settings.ts'
export {
  HEADER_PANELS_ID,
  HEADER_PANELS_ORDER,
  HEADER_PANELS_STYLE_ID,
  HEADER_PANEL_DESCRIPTORS,
  HEADER_UTILITIES_SLOT,
  activateHeaderPanel,
  createHeaderPanelButtonsComponent,
  readRightbarPresentation,
  registerHeaderPanelButtons,
  resolveAvailableHeaderPanels,
  shouldHideHeaderPanels,
  type HeaderPanelButtonsContextLike,
  type HeaderPanelDescriptor,
  type HeaderPanelKind,
  type HeaderPanelSlotProps,
  type SidebarRightControllerLike,
  type SidebarRightPresentationSnapshot,
  type SidebarRightTabsRegistryLike,
} from './header-panel-buttons.ts'
export {
  CONVERSATION_STORE_KEY,
  FLEET_API_URL,
  FLEET_OVERVIEW_ORDER,
  FLEET_OVERVIEW_PANEL_ID,
  FLEET_OVERVIEW_STYLE_ID,
  FleetNavIcon,
  computeFleetSessionSignature,
  computeFleetStats,
  createFleetOverviewComponent,
  fetchGlobalFleetOverview,
  jumpToSessionFleetView,
  normalizeMemberStatus,
  registerFleetOverview,
  selectCandidateRootSessions,
  type FleetMemberStatus,
  type FleetMemberSummary,
  type FleetOverviewContextLike,
  type FleetOverviewResult,
  type FleetOverviewSlotProps,
  type FleetOverviewStats,
  type FleetSessionSummary,
  type SessionSnapshotCandidate,
} from './fleet-overview.ts'
export {
  BACKOFF_DELAYS_MS,
  IMMEDIATE_CONFLICT_RETRIES,
  TaskSidebarSyncController,
  type PendingSidebarPatch,
  type SyncFetchLike,
  type SyncFetchResponseLike,
  type TaskSidebarSyncControllerOptions,
  type TaskSidebarSyncStatus,
} from './sync-controller.ts'
export { resolveExternalEntryProps } from './external-slot.ts'
export {
  RowShiftGuard,
  SHIFT_GUARD_THRESHOLD_PX,
  SHIFT_GUARD_WINDOW_MS,
  USER_ACTION_EXEMPT_MS,
  measureRowTops,
} from './shift-guard.ts'
export {
  FLIP_DURATION_MS,
  FLIP_EASING,
  WORKING_EXIT_GRACE_MS,
  WorkingExitGraceTracker,
  animateFlipRows,
  captureRowBoxes,
  computeReleasePadding,
} from './motion.ts'
export {
  UNDO_WINDOW_MS,
  buildUndoRestorePlan,
  formatUndoBatchMessage,
  markComposerTyped,
  pushUndoAction,
  shouldHijackUndoShortcut,
  type AggregatedUndoBatch,
  type UndoActionKind,
  type UndoEntrySnapshot,
} from './undo-batch.ts'
export {
  COLLAPSE_STORAGE_KEY,
  DEFAULT_COLLAPSE_STATE,
  DOCK_SECTION_ORDER,
  LEGACY_COLLAPSE_STORAGE_KEY,
  WorkingAutoExpandTracker,
  deriveRowTrailingStatus,
  expandDockSection,
  getVisibleDockSections,
  isWorkingRowVisual,
  loadCollapseState,
  normalizeDockSections,
  saveCollapseState,
  shouldRecedeRow,
  toggleDockSection,
  type DockSectionId,
  type SidebarCollapseState,
  type TrailingStatusDescriptor,
} from './visual-model.ts'
export {
  beginActionSweep,
  cancelActionSweep,
  extendActionSweep,
  isSessionEligibleForSweep,
  type ActionSweepState,
  type SweepActionKind,
} from './action-sweep.ts'
export {
  HOVER_CARD_DELAY_MS,
  SessionHoverCard,
  computeHoverCardPosition,
  type HoverAnchorRect,
  type HoverCardPosition,
} from './hover-card.ts'
export {
  DEFAULT_GIT_HEADS_TTL_MS,
  GIT_WORKBENCH_API_BASE,
  GIT_WORKBENCH_CHANGED_EVENT,
  GIT_WORKBENCH_CSRF_HEADER,
  GIT_WORKBENCH_CUSTOM_HEADER,
  MAX_RESOLVE_HEADS_BATCH,
  SidebarGitHeadsClient,
  collectVisibleSessionCwds,
  createSidebarGitHeadsClient,
  type SidebarGitConflictKind,
  type SidebarGitHeadInfo,
  type SidebarGitHeadsClientOptions,
} from './git-heads-client.ts'
export { TaskSidebarRail } from './rail-view.ts'
export {
  API_ADDITIONAL_DIRS_URL,
  AdditionalDirsModal,
  BRIDGE_CONFIG_URL,
  MAX_ADDITIONAL_DIRS_UI_CAP,
  PICK_DIRECTORY_URL,
  pickAdditionalDirectoryViaBridge,
  probeDesktopDirectoryPicker,
  type AdditionalDirsModalProps,
  type BridgePickProbe,
  type BridgePickResult,
} from './additional-dirs-modal.ts'
export {
  createTaskSidebarClientBus,
  type AdditionalDirsModalTarget,
  type TaskSidebarClientBus,
} from './sidebar-state-bus.ts'
export * from '../core/rules.ts'

export const MAX_WAKE_TIMEOUT_CHUNK_MS = 24 * 60 * 60 * 1000 // 24h (< 2^31-1 ms 32-bit timer cap)

/**
 * Schedule a one-shot wake callback for an arbitrarily distant timestamp
 * (including snoozes > 24.85 days / 2,147,483,647 ms) by chaining bounded
 * `setTimeout` chunks until `now() >= targetMs`, without depending on React
 * dependency changes to re-arm (M1).
 */
export function scheduleLongWakeTimer(
  targetMs: number,
  onWake: (nowMs: number) => void,
  options?: {
    readonly now?: () => number
    readonly setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
    readonly clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
    readonly maxChunkMs?: number
  },
): () => void {
  const nowFn = options?.now ?? (() => Date.now())
  const setTimer = options?.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = options?.clearTimeoutFn ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id))
  const maxChunkMs = Math.max(1_000, Math.min(options?.maxChunkMs ?? MAX_WAKE_TIMEOUT_CHUNK_MS, 2_147_000_000))

  let cancelled = false
  let activeTimer: ReturnType<typeof setTimeout> | null = null

  const arm = (): void => {
    if (cancelled) return
    const remaining = targetMs - nowFn() + 25
    if (remaining <= maxChunkMs) {
      activeTimer = setTimer(() => {
        activeTimer = null
        if (cancelled) return
        const current = nowFn()
        if (current < targetMs) {
          arm()
          return
        }
        onWake(current)
      }, Math.max(20, remaining))
    } else {
      activeTimer = setTimer(() => {
        activeTimer = null
        if (cancelled) return
        arm()
      }, maxChunkMs)
    }
  }

  arm()
  return () => {
    cancelled = true
    if (activeTimer !== null) {
      clearTimer(activeTimer)
      activeTimer = null
    }
  }
}

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshSoraTaskSidebar'
export const API_STATE_URL = './api/dsh-sora/task-sidebar/state'
export const SIDEBAR_SLOT_PRIORITY = -10
export const UNDO_TOAST_MS = UNDO_WINDOW_MS
export const SEARCH_DEBOUNCE_MS = 150
export const ALT_KEYCAP_HOLD_MS = 200

export interface SharedSecondClock {
  subscribe(listener: () => void): () => void
  getSnapshot(): number
  getSubscriberCount(): number
  isRunning(): boolean
}

/**
 * Lightweight shared 1-second clock used exclusively by mounted running-row
 * elapsed labels so a single interval drives all visible running rows without
 * re-rendering the top-level TaskSidebarBrowser tree or non-running rows.
 */
export function createSharedSecondClock(intervalMs = 1000): SharedSecondClock {
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | null = null
  let currentNowMs = Date.now()

  const start = (): void => {
    if (timer !== null) return
    currentNowMs = Date.now()
    timer = setInterval(() => {
      currentNowMs = Date.now()
      for (const listener of listeners) {
        listener()
      }
    }, intervalMs)
  }

  const stop = (): void => {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      if (listeners.size === 1) start()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stop()
      }
    },
    getSnapshot(): number {
      return timer !== null ? currentNowMs : Date.now()
    },
    getSubscriberCount(): number {
      return listeners.size
    },
    isRunning(): boolean {
      return timer !== null
    },
  }
}

export const sharedSecondClock: SharedSecondClock = createSharedSecondClock(1000)

export interface RunningElapsedLabelProps {
  readonly label: string
  readonly runningSinceMs: number
  readonly initialNowMs?: number
  readonly clock?: SharedSecondClock
}

/**
 * Isolated leaf component for live running-session elapsed time (`Running 12s`).
 * Subscribes only while mounted in a visible row so 1s ticks never trigger
 * parent `enrichedBundle` / `normalizeTaskState` recomputations.
 */
export function RunningElapsedLabel(props: RunningElapsedLabelProps): unknown {
  const React = getReact()
  const clock = props.clock ?? sharedSecondClock
  const [tickNowMs, setTickNowMs] = React.useState<number>(() =>
    Math.max(props.initialNowMs ?? 0, clock.getSnapshot()),
  )

  React.useEffect(() => {
    setTickNowMs((prev) => {
      const next = Math.max(props.initialNowMs ?? 0, clock.getSnapshot())
      return next === prev ? prev : next
    })
    return clock.subscribe(() => {
      setTickNowMs(clock.getSnapshot())
    })
  }, [clock, props.runningSinceMs])

  const elapsedMs = Math.max(0, tickNowMs - props.runningSinceMs)
  return React.createElement(
    'span',
    { 'data-running-elapsed': 'true' },
    `${props.label} ${formatRunningElapsed(elapsedMs)}`,
  )
}

interface PopoverAnchor {
  readonly x: number
  readonly y: number
}

function ensureStyles(doc: Document | undefined): void {
  if (!doc || !doc.head) return
  let el = doc.getElementById(TASK_SIDEBAR_STYLE_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = TASK_SIDEBAR_STYLE_ID
    doc.head.appendChild(el)
  }
  if (el.textContent !== TASK_SIDEBAR_CSS) {
    el.textContent = TASK_SIDEBAR_CSS
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el !== 'object') return false
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(el.isContentEditable)
}

function parseAltDigit(e: KeyboardEvent): number | null {
  if (typeof e.code === 'string') {
    const m = /^Digit([1-9])$/.exec(e.code)
    if (m) return Number(m[1])
  }
  if (typeof e.key === 'string' && /^[1-9]$/.test(e.key)) {
    return Number(e.key)
  }
  return null
}

function renderStatusChipIcon(
  React: ReturnType<typeof getReact>,
  desc: TrailingStatusDescriptor,
): unknown {
  if (desc.kind === 'approval' || desc.kind === 'plan-review') {
    return IconSvg(React, 12, ICONS.alertTriangle)
  }
  if (desc.kind === 'question') {
    return IconSvg(React, 12, ICONS.helpCircle)
  }
  if (desc.kind === 'error') {
    return IconSvg(React, 12, ICONS.xCircle)
  }
  if (desc.kind === 'unread') {
    return IconSvg(React, 12, ICONS.checkCircle)
  }
  if (desc.kind === 'woke') {
    return IconSvg(React, 12, ICONS.bell)
  }
  if (desc.kind === 'running') {
    return IconSvg(React, 12, ICONS.loader)
  }
  return null
}

function parseFlexibleTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

/**
 * Extract the most recent completion / activity timestamp (epoch ms) for a
 * session from all supported upstream summary fields (`completedAt`,
 * `lastActivityAt`, `updatedAt`, `createdAt`, `projectionValues.sessionListMetadata.lastPromptAt`)
 * plus live completion timestamps observed when `running` transitions `true -> false`.
 */
export function extractSessionActivityAtMs(
  session: SessionSummaryLike | null | undefined,
  realtimeCompletedAtMs?: number,
): number {
  if (!session) return parseFlexibleTimestampMs(realtimeCompletedAtMs)
  const metaObj = session.projectionValues?.sessionListMetadata
  const lastPromptAt =
    metaObj && typeof metaObj === 'object'
      ? (metaObj as { readonly lastPromptAt?: unknown }).lastPromptAt
      : undefined
  return Math.max(
    0,
    parseFlexibleTimestampMs(session.completedAt),
    parseFlexibleTimestampMs(session.lastActivityAt),
    parseFlexibleTimestampMs(session.updatedAt),
    parseFlexibleTimestampMs(session.createdAt),
    parseFlexibleTimestampMs(lastPromptAt),
    parseFlexibleTimestampMs(realtimeCompletedAtMs),
  )
}

export function createTaskSidebarComponent(
  ctx: TaskSidebarClientContext,
  stateBus?: TaskSidebarClientBus,
) {
  return function TaskSidebarBrowser(slotProps: SlotPropsLike): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const wide = slotProps.wide !== false

    const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
    const workspacesSvc = safeGetService<WorkspacesServiceLike>(ctx, 'workspaces')
    const uiWorkspaceSvc = safeGetService<UiWorkspaceServiceLike>(ctx, 'uiWorkspace')
    const remoteSvc = safeGetService<RemoteServiceLike>(ctx, 'remote')

    // -------------------------------------------------------------------------
    // ALL HOOKS STRICTLY UNCONDITIONAL AT TOP OF COMPONENT (#7 P0 FIX)
    // -------------------------------------------------------------------------

    // 1. Native DSH reactive snapshots
    const sessionList: SessionListStateLike =
      typeof slotProps.useSessions === 'function'
        ? slotProps.useSessions((s) => s)
        : { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }

    const statusMap: ReadonlyMap<string, SessionStatusLike> =
      typeof slotProps.useSessionStatus === 'function'
        ? slotProps.useSessionStatus((m) => m)
        : new Map<string, SessionStatusLike>()

    const workspaceSnap: WorkspaceSnapshotLike =
      typeof slotProps.useWorkspaces === 'function'
        ? slotProps.useWorkspaces((w) => w)
        : { items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready' }

    const activePanelId: string | null =
      typeof slotProps.usePanelInfo === 'function'
        ? slotProps.usePanelInfo((p) => p?.activePanelId ?? null)
        : null

    const contextMenuApi =
      typeof slotProps.useContextMenu === 'function' ? slotProps.useContextMenu() : null

    const scroller =
      typeof slotProps.useSectionScroller === 'function' ? slotProps.useSectionScroller() : null

    // 2. Persistent task-sidebar state (Host-backed with optimistic replay, backoff & rollback)
    const [taskState, setTaskState] = React.useState<TaskSidebarState>(() =>
      createDefaultState('status'),
    )
    const [readOnly, setReadOnly] = React.useState(false)
    const [syncStatus, setSyncStatus] = React.useState<TaskSidebarSyncStatus>({ phase: 'idle' })
    const stateRef = React.useRef(taskState)
    stateRef.current = taskState

    const syncControllerRef = React.useRef<TaskSidebarSyncController | null>(null)
    if (!syncControllerRef.current) {
      syncControllerRef.current = new TaskSidebarSyncController({
        initialState: taskState,
        apiUrl: API_STATE_URL,
        immediateAttempts: IMMEDIATE_CONFLICT_RETRIES,
        backoffDelaysMs: BACKOFF_DELAYS_MS,
        onStateChange: (next) => {
          stateRef.current = next
          stateBus?.publishState(next)
          setTaskState(next)
        },
        onSyncStatusChange: (nextStatus) => {
          setSyncStatus(nextStatus)
        },
        onReadOnlyChange: (nextReadOnly) => {
          stateBus?.publishState(stateRef.current, nextReadOnly)
          setReadOnly(nextReadOnly)
        },
      })
    }

    // 3. Real-time error, completion timestamps, read cutoff, woke badges, optimistic renames, wall clock
    const [realtimeErrors, setRealtimeErrors] = React.useState<Record<string, { at: number; message?: string }>>({})
    const [realtimeCompletedAt, setRealtimeCompletedAt] = React.useState<Record<string, number>>({})
    const prevRunningByIdRef = React.useRef<Map<string, boolean>>(new Map())
    const [locallyReadAt, setLocallyReadAt] = React.useState<Record<string, number>>({})
    const [wokeIds, setWokeIds] = React.useState<Record<string, number>>({})
    const [optimisticTitles, setOptimisticTitles] = React.useState<Record<string, string>>({})
    const [nowMs, setNowMs] = React.useState<number>(() => Date.now())

    // 4. Persisted collapse states & pagination
    const [collapseState, setCollapseState] = React.useState<SidebarCollapseState>(() =>
      loadCollapseState(),
    )
    const [settledVisibleCount, setSettledVisibleCount] = React.useState(SETTLED_INITIAL_VISIBLE)

    // 5. Command Search modal, popovers, inline rename, undo batch, sweep, Alt keycaps, hover card
    const [commandSearchOpen, setCommandSearchOpen] = React.useState(false)
    const commandSearchOpenRef = React.useRef(false)
    commandSearchOpenRef.current = commandSearchOpen
    const previousFocusRef = React.useRef<HTMLElement | null>(null)

    const [filterMenuOpen, setFilterMenuOpen] = React.useState(false)
    const [filterSearch, setFilterSearch] = React.useState('')
    const [optionsMenuOpen, setOptionsMenuOpen] = React.useState(false)
    const [wsSortMenuOpen, setWsSortMenuOpen] = React.useState(false)
    const [additionalDirsByWorkspace, setAdditionalDirsByWorkspace] = React.useState<
      Readonly<Record<string, readonly string[]>>
    >({})
    const [additionalDirsModalTarget, setAdditionalDirsModalTarget] =
      React.useState<AdditionalDirsModalTarget | null>(null)
    const additionalDirsPrevFocusRef = React.useRef<HTMLElement | null>(null)
    const additionalDirsModalOpenRef = React.useRef(false)
    additionalDirsModalOpenRef.current = additionalDirsModalTarget !== null
    const [snoozeMenu, setSnoozeMenu] = React.useState<{ sessionId: string; anchor: PopoverAnchor } | null>(null)
    const [customDt, setCustomDt] = React.useState<string>(defaultCustomDatetimeValue)

    const [undoBatch, setUndoBatch] = React.useState<AggregatedUndoBatch | null>(null)
    const [sweepState, setSweepState] = React.useState<ActionSweepState | null>(null)
    const [altJumpVisible, setAltJumpVisible] = React.useState(false)
    const [hoverCard, setHoverCard] = React.useState<{ sessionId: string; anchor: HoverAnchorRect } | null>(null)
    const [renaming, setRenaming] = React.useState<{ sessionId: string; draft: string } | null>(null)

    // 6. Drag & drop state for Mode A (workspace tree)
    const [dragState, setDragState] = React.useState<
      | { kind: 'workspace'; id: string }
      | { kind: 'session'; id: string; workspaceId: string }
      | null
    >(null)
    const [dragOverKey, setDragOverKey] = React.useState<string | null>(null)

    // 7. Refs for DOM motion, ShiftGuard, Working grace, auto-expand tracker, timers, and latest callbacks
    const rootElRef = React.useRef<HTMLDivElement | null>(null)
    const listElRef = React.useRef<HTMLDivElement | null>(null)
    const shiftGuardRef = React.useRef<RowShiftGuard | null>(null)
    if (!shiftGuardRef.current) {
      shiftGuardRef.current = new RowShiftGuard()
    }
    const workingAutoExpandRef = React.useRef<WorkingAutoExpandTracker | null>(null)
    if (!workingAutoExpandRef.current) {
      workingAutoExpandRef.current = new WorkingAutoExpandTracker()
    }
    const workingGraceRef = React.useRef<WorkingExitGraceTracker | null>(null)
    if (!workingGraceRef.current) {
      workingGraceRef.current = new WorkingExitGraceTracker(WORKING_EXIT_GRACE_MS)
    }
    const prevBoxesRef = React.useRef<Map<string, CapturedRowBox>>(new Map())
    const prevScrollHeightRef = React.useRef<number>(0)
    const releasePaddingRef = React.useRef<number>(0)
    const hoverTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const altTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const sweepRef = React.useRef<ActionSweepState | null>(null)
    sweepRef.current = sweepState
    const suppressNextClickRef = React.useRef<boolean>(false)
    const undoBatchRef = React.useRef<AggregatedUndoBatch | null>(null)
    undoBatchRef.current = undoBatch

    // 8. Lifecycle effects (sync dispose, styles, initial GET, realtime events)
    React.useEffect(() => {
      const controller = syncControllerRef.current
      return () => {
        controller?.dispose()
        workingGraceRef.current?.clear()
        workingAutoExpandRef.current?.clear()
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
        if (altTimerRef.current) clearTimeout(altTimerRef.current)
      }
    }, [])

    React.useEffect(() => {
      ensureStyles(typeof document !== 'undefined' ? document : undefined)
    }, [])

    React.useEffect(() => {
      if (typeof fetch !== 'function') return
      const controller = syncControllerRef.current
      if (!controller) return
      const generation = controller.beginHydration()
      let cancelled = false
      ;(async () => {
        try {
          const resp = await fetch(API_STATE_URL, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!resp.ok) {
            if (!cancelled && controller.acceptsHydration(generation)) controller.setReadOnly(true)
            return
          }
          const data = (await resp.json()) as TaskSidebarState
          if (!cancelled && data && typeof data === 'object' && data.version === 1) {
            controller.hydrateFromServer(data, generation)
          }
        } catch {
          if (!cancelled && controller.acceptsHydration(generation)) controller.setReadOnly(true)
        }
      })()
      return () => {
        cancelled = true
      }
    }, [])

    React.useEffect(() => {
      if (typeof fetch !== 'function') return
      let cancelled = false
      ;(async () => {
        try {
          const resp = await fetch(API_ADDITIONAL_DIRS_URL, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!resp.ok) return
          const data = (await resp.json().catch(() => null)) as {
            readonly workspaces?: Record<string, unknown>
          } | null
          if (cancelled || !data || !data.workspaces || typeof data.workspaces !== 'object') return
          const sanitized: Record<string, readonly string[]> = {}
          for (const [wsId, list] of Object.entries(data.workspaces)) {
            if (Array.isArray(list)) {
              const dirs = list.filter((d): d is string => typeof d === 'string' && d.length > 0)
              if (dirs.length > 0) sanitized[wsId] = dirs
            }
          }
          setAdditionalDirsByWorkspace(sanitized)
        } catch {
          // Non-fatal fallback when additional-dirs API is unavailable
        }
      })()
      return () => {
        cancelled = true
      }
    }, [])

    const commitPatch = React.useCallback(
      (delta: Omit<TaskSidebarPatchPayload, 'baseRevision'>) => {
        void syncControllerRef.current?.commitPatch(delta)
      },
      [],
    )

    React.useEffect(() => {
      if (!remoteSvc || typeof remoteSvc.$on !== 'function') return
      const unsubErr = remoteSvc.$on('api-session/error', (sid: unknown, detail?: unknown) => {
        if (typeof sid !== 'string' || !sid) return
        const msg =
          typeof detail === 'string'
            ? detail.trim().slice(0, 180)
            : detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string'
              ? ((detail as { message: string }).message).trim().slice(0, 180)
              : undefined
        setRealtimeErrors((prev) => ({ ...prev, [sid]: { at: Date.now(), message: msg } }))
      })
      const unsubStatus = remoteSvc.$on('api-session/status', (sid: unknown, running: unknown) => {
        if (typeof sid !== 'string' || !sid) return
        const isRunning = running === true
        const wasRunning = prevRunningByIdRef.current.get(sid) === true
        prevRunningByIdRef.current.set(sid, isRunning)
        if (wasRunning && !isRunning) {
          const completedAt = Date.now()
          setRealtimeCompletedAt((prev) =>
            (prev[sid] ?? 0) >= completedAt ? prev : { ...prev, [sid]: completedAt },
          )
        }
        if (!isRunning) return
        setRealtimeErrors((prev) => {
          if (!(sid in prev)) return prev
          const copy = { ...prev }
          delete copy[sid]
          return copy
        })
      })
      return () => {
        if (typeof unsubErr === 'function') unsubErr()
        if (typeof unsubStatus === 'function') unsubStatus()
      }
    }, [remoteSvc])

    // 9. Derived session model + 2s Working exit grace tracker
    const workspaceBySessionId = React.useMemo(() => {
      const map = new Map<string, WorkspaceViewLike>()
      for (const ws of workspaceSnap.items ?? []) {
        for (const sid of ws.sessionIds ?? []) {
          map.set(sid, ws)
        }
      }
      return map
    }, [workspaceSnap.items])

    const archivedSet = React.useMemo(
      () => new Set<string>(workspaceSnap.archivedSessionIds ?? []),
      [workspaceSnap.archivedSessionIds],
    )
    const pinnedSet = React.useMemo(
      () => new Set<string>(workspaceSnap.pinnedSessionIds ?? []),
      [workspaceSnap.pinnedSessionIds],
    )

    const enrichedBundle = React.useMemo(() => {
      const rawList: EnrichedSession[] = []
      const byId = sessionList.byId ?? {}
      const projections = sessionList.projectionsBySession ?? {}
      const ids = sessionList.ids ?? Object.keys(byId)

      for (const id of ids) {
        const s = byId[id]
        if (!s || s.origin === 'subagent') continue
        const ws = workspaceBySessionId.get(id)
        const st = statusMap.get(id)
        const rawPending = st?.pendingInteraction?.kind
        const pendingInteraction: PendingInteractionKind | null = isPendingInteraction(rawPending)
          ? rawPending
          : null
        const updatedAt = extractSessionActivityAtMs(s, realtimeCompletedAt[id])
        const rtErr = realtimeErrors[id]
        const persistentErr = hasPersistentContinuationError(projections[id])
        const hasError = Boolean(rtErr) || persistentErr
        const errorSummary =
          rtErr?.message || (persistentErr ? extractProjectionErrorSummary(projections[id]) : null)
        const readCutoff = locallyReadAt[id] ?? 0
        const completionUnread = Boolean(st?.completionUnread) && updatedAt > readCutoff
        const rawRunning = st?.running !== undefined ? Boolean(st.running) : Boolean(s.running)
        const selected = activePanelId === null && (s.retainedBy?.mainView ?? 0) > 0
        const rawTitle = (s.displayTitle || s.title || id).trim()
        const optimistic = optimisticTitles[id]
        const title = optimistic && optimistic !== rawTitle ? optimistic : rawTitle

        rawList.push({
          id,
          title,
          workspaceId: ws?.workspaceId ?? null,
          workspaceTitle: ws?.title || t(locale, 'section.ungrouped'),
          workspacePath: ws?.path ?? null,
          cwd: typeof s.cwd === 'string' && s.cwd.trim() ? s.cwd.trim() : null,
          projectKey: ws?.workspaceId ?? UNGROUPED_PROJECT_KEY,
          archived: archivedSet.has(id),
          pinned: pinnedSet.has(id),
          running: rawRunning,
          pendingInteraction,
          hasError,
          errorSummary,
          completionUnread,
          lastActivityAt: updatedAt,
          blank: Boolean(s.blank),
          selected,
        })
      }

      const evalNowMs = Math.max(nowMs, Date.now())
      const graceSnap = workingGraceRef.current!.update(rawList, evalNowMs)
      const list = rawList.map((item) => {
        const effectiveRunning = graceSnap.effectiveRunningById.get(item.id) ?? item.running
        return effectiveRunning === item.running ? item : { ...item, running: effectiveRunning }
      })

      return {
        sessions: list,
        runningSinceById: graceSnap.runningSinceById,
        nextGraceExpiryAtMs: graceSnap.nextExpiryAtMs,
        hasAnyRunning: list.some((s) => s.running && !s.archived && !s.blank),
      }
    }, [
      sessionList.ids,
      sessionList.byId,
      sessionList.projectionsBySession,
      workspaceBySessionId,
      statusMap,
      realtimeErrors,
      realtimeCompletedAt,
      locallyReadAt,
      optimisticTitles,
      activePanelId,
      archivedSet,
      pinnedSet,
      locale,
      nowMs,
    ])

    const enrichedSessions = enrichedBundle.sessions

    // 9b. Batch sub-millisecond Git branch & worktree resolver (fail-silent if git-workbench absent)
    const gitHeadsClientRef = React.useRef<SidebarGitHeadsClient | null>(null)
    if (!gitHeadsClientRef.current) {
      gitHeadsClientRef.current = createSidebarGitHeadsClient()
    }
    const [gitHeadsByCwd, setGitHeadsByCwd] = React.useState<Readonly<Record<string, SidebarGitHeadInfo>>>(
      () => gitHeadsClientRef.current!.getSnapshot(),
    )
    const visibleSessionCwds = React.useMemo(
      () => collectVisibleSessionCwds(enrichedSessions),
      [enrichedSessions],
    )
    const visibleSessionCwdsKey = React.useMemo(
      () => [...visibleSessionCwds].sort().join('\u0000'),
      [visibleSessionCwds],
    )
    const visibleSessionCwdsRef = React.useRef<readonly string[]>(visibleSessionCwds)
    visibleSessionCwdsRef.current = visibleSessionCwds

    React.useEffect(() => {
      const client = gitHeadsClientRef.current!
      const unsub = client.subscribe(() => {
        setGitHeadsByCwd(client.getSnapshot())
      })
      if (typeof window === 'undefined' || typeof document === 'undefined') {
        return unsub
      }
      const onGitWorkbenchChanged = (ev: Event) => {
        const detail = (ev as CustomEvent<{ readonly cwd?: string }>).detail
        client.invalidate(typeof detail?.cwd === 'string' ? detail.cwd : undefined)
        const cwds = visibleSessionCwdsRef.current
        if (cwds.length > 0) {
          void client.resolveCwds(cwds, { force: true })
        }
      }
      const onFocusRefresh = () => {
        const cwds = visibleSessionCwdsRef.current
        if (cwds.length > 0) {
          void client.resolveCwds(cwds)
        }
      }
      const onVisibilityRefresh = () => {
        if (document.visibilityState === 'visible') {
          onFocusRefresh()
        }
      }
      window.addEventListener(GIT_WORKBENCH_CHANGED_EVENT, onGitWorkbenchChanged)
      window.addEventListener('focus', onFocusRefresh)
      document.addEventListener('visibilitychange', onVisibilityRefresh)
      return () => {
        unsub()
        window.removeEventListener(GIT_WORKBENCH_CHANGED_EVENT, onGitWorkbenchChanged)
        window.removeEventListener('focus', onFocusRefresh)
        document.removeEventListener('visibilitychange', onVisibilityRefresh)
      }
    }, [])

    React.useEffect(() => {
      if (visibleSessionCwds.length === 0) return
      void gitHeadsClientRef.current!.resolveCwds(visibleSessionCwds)
    }, [visibleSessionCwdsKey])

    // Track running -> idle completions observed via reactive status/session snapshots
    // (upstream session.updatedAt tracks lastPromptAt rather than turn/end completion time).
    React.useEffect(() => {
      const byId = sessionList.byId ?? {}
      const ids = sessionList.ids ?? Object.keys(byId)
      const completedNow: Record<string, number> = {}
      const now = Date.now()
      for (const id of ids) {
        const s = byId[id]
        if (!s || s.origin === 'subagent') continue
        const st = statusMap.get(id)
        const curRunning = st?.running !== undefined ? Boolean(st.running) : Boolean(s.running)
        const wasRunning = prevRunningByIdRef.current.get(id) === true
        if (wasRunning && !curRunning) {
          completedNow[id] = now
        }
        prevRunningByIdRef.current.set(id, curRunning)
      }
      if (Object.keys(completedNow).length > 0) {
        setRealtimeCompletedAt((prev) => ({ ...prev, ...completedNow }))
      }
    }, [sessionList.ids, sessionList.byId, statusMap])

    // Schedule 2s Working exit grace expiry timer (one-shot, no 1s top-level polling)
    React.useEffect(() => {
      if (enrichedBundle.nextGraceExpiryAtMs === null) return
      const delay = Math.max(40, enrichedBundle.nextGraceExpiryAtMs - Date.now() + 25)
      const timer = setTimeout(() => setNowMs(Date.now()), delay)
      return () => clearTimeout(timer)
    }, [enrichedBundle.nextGraceExpiryAtMs])

    // 10. R1–R4 normalization & single wake timer + visibilitychange/focus re-check
    const normalized = React.useMemo(
      () => normalizeTaskState(enrichedSessions, taskState.sessions, nowMs),
      [enrichedSessions, taskState.sessions, nowMs],
    )

    React.useEffect(() => {
      if (!normalized.hasChanges) return
      // Detect snooze expirations (R3) so they receive the "Woke" attention state
      const wokeNow: string[] = []
      for (const [sid, patch] of Object.entries(normalized.sessionPatches)) {
        const prevMeta = taskState.sessions[sid]
        if (patch.snoozedUntil === null && prevMeta?.snoozedUntil && prevMeta.snoozedUntil !== 'inf') {
          const ms = parseIsoMs(prevMeta.snoozedUntil)
          if (ms !== null && ms <= nowMs) {
            wokeNow.push(sid)
          }
        }
      }
      if (wokeNow.length > 0) {
        setWokeIds((prev) => {
          const next = { ...prev }
          for (const sid of wokeNow) next[sid] = nowMs
          return next
        })
      }
      if (!readOnly) {
        commitPatch({ sessions: normalized.sessionPatches })
      }
    }, [normalized.hasChanges, normalized.sessionPatches, taskState.sessions, nowMs, readOnly, commitPatch])

    React.useEffect(() => {
      if (normalized.nextWakeAtMs === null) return
      return scheduleLongWakeTimer(normalized.nextWakeAtMs, (ts) => {
        setNowMs(ts)
      })
    }, [normalized.nextWakeAtMs])

    React.useEffect(() => {
      if (typeof document === 'undefined' || typeof window === 'undefined') return
      const bump = () => setNowMs(Date.now())
      const onVisibility = () => {
        if (document.visibilityState === 'visible') bump()
      }
      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('focus', bump)
      return () => {
        document.removeEventListener('visibilitychange', onVisibility)
        window.removeEventListener('focus', bump)
      }
    }, [])

    // 11. Partition sessions for Mode B (honoring sortDirection + D1 urgent-on-top)
    const effectiveMeta = normalized.nextSessions
    const filterSet = React.useMemo(
      () => new Set(taskState.prefs.projectFilter),
      [taskState.prefs.projectFilter],
    )
    const sortDirection: SortDirection = taskState.prefs.sortDirection === 'asc' ? 'asc' : 'desc'

    const partitioned = React.useMemo(() => {
      const pinnedOrder = new Map<string, number>()
      ;(workspaceSnap.pinnedSessionIds ?? []).forEach((id, idx) => pinnedOrder.set(id, idx))

      const sectionBySessionId = new Map<string, TaskSectionId>()
      const pinned: EnrichedSession[] = []
      const active: EnrichedSession[] = []
      const working: EnrichedSession[] = []
      const snoozed: EnrichedSession[] = []
      const settled: EnrichedSession[] = []
      let selectedSessionId: string | null = null

      for (const s of enrichedSessions) {
        if (s.blank) continue
        if (s.selected) selectedSessionId = s.id
        const sec: TaskSectionId = sectionOf(s, effectiveMeta[s.id], taskState.prefs, nowMs)
        sectionBySessionId.set(s.id, sec)
        if (filterSet.size > 0 && !filterSet.has(s.projectKey)) continue
        if (sec === 'archived') continue
        if (sec === 'pinned') pinned.push(s)
        else if (sec === 'active') active.push(s)
        else if (sec === 'working') working.push(s)
        else if (sec === 'snoozed') snoozed.push(s)
        else if (sec === 'settled') settled.push(s)
      }

      // Pinned ALWAYS stays at top in pin order (never flipped by sortDirection)
      pinned.sort((a, b) => (pinnedOrder.get(a.id) ?? 9999) - (pinnedOrder.get(b.id) ?? 9999))

      const sortedWorking = sortWorkingSessions(working, sortDirection)
      return {
        pinned,
        active: sortActiveSessions(active, sortDirection),
        working: sortedWorking,
        snoozed: sortSnoozedSessions(snoozed, effectiveMeta, sortDirection),
        settled: sortSettledSessions(settled, effectiveMeta, sortDirection),
        sectionBySessionId,
        selectedSessionId,
        workingIdsSignature: sortedWorking.map((s) => s.id).join('|'),
      }
    }, [
      enrichedSessions,
      filterSet,
      effectiveMeta,
      taskState.prefs,
      sortDirection,
      nowMs,
      workspaceSnap.pinnedSessionIds,
    ])

    const showWorkingDock = taskState.prefs.showWorking !== false

    const dockItemsBySection = React.useMemo(
      () => ({
        working: partitioned.working,
        snoozed: partitioned.snoozed,
        settled: partitioned.settled,
      }),
      [partitioned],
    )

    const dockExpandedBySection = React.useMemo(() => {
      // Normal mutually-exclusive expand (at most 1 expanded, all collapsed by default)
      const normalizedSec = normalizeDockSections(collapseState.sections)
      return {
        working: showWorkingDock && !normalizedSec.working,
        snoozed: !normalizedSec.snoozed,
        settled: !normalizedSec.settled,
      }
    }, [collapseState.sections, showWorkingDock])

    const attentionCount = React.useMemo(
      () => enrichedSessions.filter((s) => !s.archived && !s.blank && isAttention(s)).length,
      [enrichedSessions],
    )

    // 12. Project filter choices & label (strictly top-level)
    const projectChoices = React.useMemo(() => {
      const items: Array<{ key: string; label: string }> = (workspaceSnap.items ?? []).map((ws) => ({
        key: ws.workspaceId,
        label: ws.title,
      }))
      const hasUngrouped = enrichedSessions.some((s) => !s.archived && !s.blank && s.workspaceId === null)
      if (hasUngrouped || filterSet.has(UNGROUPED_PROJECT_KEY)) {
        items.push({ key: UNGROUPED_PROJECT_KEY, label: t(locale, 'filter.ungrouped') })
      }
      return items
    }, [workspaceSnap.items, enrichedSessions, filterSet, locale])

    const filterLabel = React.useMemo(() => {
      if (filterSet.size === 0) return t(locale, 'filter.allProjects')
      if (filterSet.size === 1) {
        const onlyKey = taskState.prefs.projectFilter[0]
        const found = projectChoices.find((p) => p.key === onlyKey)
        return found?.label ?? (onlyKey === UNGROUPED_PROJECT_KEY ? t(locale, 'filter.ungrouped') : onlyKey)
      }
      return t(locale, 'filter.selectedCount', { count: filterSet.size })
    }, [filterSet, taskState.prefs.projectFilter, projectChoices, locale])

    // 12b. Mode A sorted workspaces (default: recent session activity descending;
    // respects pinDefaultWorkspaceTop & pinnedWorkspaceIds)
    const pinnedWorkspaceIds = taskState.prefs.pinnedWorkspaceIds ?? []
    const pinnedWorkspaceSet = React.useMemo(
      () => new Set<string>(pinnedWorkspaceIds),
      [pinnedWorkspaceIds],
    )
    const pinDefaultWorkspaceTop = taskState.prefs.pinDefaultWorkspaceTop !== false
    const wsSortBy: WorkspaceSortBy = normalizeWorkspaceSortBy(taskState.prefs.workspaceSortBy, 'none')
    const wsSortDirection: SortDirection = taskState.prefs.workspaceSortDirection === 'asc' ? 'asc' : 'desc'

    const sortedWorkspaces = React.useMemo(() => {
      const items = workspaceSnap.items ?? []
      if (items.length === 0) return [] as WorkspaceViewLike[]
      const byId = new Map<string, EnrichedSession>()
      for (const s of enrichedSessions) byId.set(s.id, s)
      const showArchived = taskState.prefs.showArchivedInWorkspace

      const inputs: Array<WorkspaceSortInput & { readonly ws: WorkspaceViewLike }> = items.map(
        (ws, manualIndex) => {
          let latest: number | null = null
          let earliest: number | null = null
          for (const sid of ws.sessionIds ?? []) {
            const s = byId.get(sid)
            if (!s || s.blank) continue
            if (!showArchived && s.archived) continue
            if (s.lastActivityAt > 0) {
              if (latest === null || s.lastActivityAt > latest) latest = s.lastActivityAt
              if (earliest === null || s.lastActivityAt < earliest) earliest = s.lastActivityAt
            }
          }
          return {
            workspaceId: ws.workspaceId,
            title: ws.title,
            path: ws.path,
            createdAt: ws.createdAt,
            updatedAt: ws.updatedAt,
            isDefault: ws.isDefault,
            latestSessionActivityAt: latest,
            earliestSessionActivityAt: earliest,
            manualIndex,
            ws,
          }
        },
      )

      return sortWorkspacesForModeA(inputs, {
        defaultWorkspaceId: taskState.defaultWorkspaceId ?? null,
        pinDefaultWorkspaceTop,
        pinnedWorkspaceIds,
        sortBy: wsSortBy,
        sortDirection: wsSortDirection,
        locale: locale === 'zh' ? 'zh-CN' : 'en-US',
      }).map((entry) => entry.ws)
    }, [
      workspaceSnap.items,
      enrichedSessions,
      taskState.prefs.showArchivedInWorkspace,
      taskState.defaultWorkspaceId,
      pinDefaultWorkspaceTop,
      pinnedWorkspaceIds,
      wsSortBy,
      wsSortDirection,
      locale,
    ])

    const anyWorkspaceExpanded = React.useMemo(
      () => sortedWorkspaces.some((ws) => !collapseState.workspaces[ws.workspaceId]),
      [sortedWorkspaces, collapseState.workspaces],
    )

    // 13. Ordered visible session list (for Alt 1–9 keycaps & Sweep lookup)
    const visibleOrderedEntries = React.useMemo(() => {
      const entries: Array<{ session: EnrichedSession; section: TaskSectionId }> = []
      if (taskState.prefs.viewMode === 'status') {
        for (const s of partitioned.pinned) entries.push({ session: s, section: 'pinned' })
        for (const s of partitioned.active) entries.push({ session: s, section: 'active' })
        if (showWorkingDock && dockExpandedBySection.working) {
          for (const s of dockItemsBySection.working) entries.push({ session: s, section: 'working' })
        }
        if (dockExpandedBySection.snoozed) {
          for (const s of dockItemsBySection.snoozed) entries.push({ session: s, section: 'snoozed' })
        }
        if (dockExpandedBySection.settled) {
          for (const s of dockItemsBySection.settled.slice(0, settledVisibleCount)) {
            entries.push({ session: s, section: 'settled' })
          }
        }
        return entries
      }
      // Mode A
      const byId = new Map<string, EnrichedSession>()
      for (const s of enrichedSessions) byId.set(s.id, s)
      const showArchived = taskState.prefs.showArchivedInWorkspace
      for (const ws of sortedWorkspaces) {
        if (collapseState.workspaces[ws.workspaceId]) continue
        for (const sid of ws.sessionIds ?? []) {
          const s = byId.get(sid)
          if (!s || s.blank) continue
          if (!showArchived && s.archived) continue
          entries.push({
            session: s,
            section: s.archived ? 'archived' : s.pinned ? 'pinned' : 'active',
          })
        }
      }
      for (const s of enrichedSessions) {
        if (s.workspaceId === null && !s.blank && (showArchived || !s.archived)) {
          entries.push({
            session: s,
            section: s.archived ? 'archived' : s.pinned ? 'pinned' : 'active',
          })
        }
      }
      return entries
    }, [
      showWorkingDock,
      dockExpandedBySection,
      dockItemsBySection,
      enrichedSessions,
      taskState.prefs.viewMode,
      taskState.prefs.showArchivedInWorkspace,
      partitioned,
      collapseState,
      settledVisibleCount,
      sortedWorkspaces,
    ])

    const altJumpIndexById = React.useMemo(() => {
      const map = new Map<string, number>()
      const limit = Math.min(9, visibleOrderedEntries.length)
      for (let i = 0; i < limit; i += 1) {
        map.set(visibleOrderedEntries[i]!.session.id, i + 1)
      }
      return map
    }, [visibleOrderedEntries])

    const visibleEntryById = React.useMemo(() => {
      const map = new Map<string, { session: EnrichedSession; section: TaskSectionId }>()
      for (const item of visibleOrderedEntries) {
        map.set(item.session.id, item)
      }
      return map
    }, [visibleOrderedEntries])

    // 14. Collapse state updaters persisted to localStorage
    const updateCollapseState = React.useCallback(
      (updater: (prev: SidebarCollapseState) => SidebarCollapseState) => {
        shiftGuardRef.current?.markUserAction(Date.now())
        setCollapseState((prev) => {
          const next = updater(prev)
          saveCollapseState(next)
          return next
        })
      },
      [],
    )

    // Auto-expand bottom `working` dock once when the currently selected session enters/becomes working
    React.useEffect(() => {
      if (taskState.prefs.viewMode !== 'status' || !showWorkingDock) {
        workingAutoExpandRef.current?.shouldAutoExpand(new Set(), partitioned.selectedSessionId)
        return
      }
      const workingIds = new Set(partitioned.working.map((s) => s.id))
      if (workingAutoExpandRef.current?.shouldAutoExpand(workingIds, partitioned.selectedSessionId)) {
        updateCollapseState((prev) => expandDockSection(prev, 'working'))
      }
    }, [
      taskState.prefs.viewMode,
      showWorkingDock,
      partitioned.workingIdsSignature,
      partitioned.selectedSessionId,
      updateCollapseState,
    ])

    // 15. Actions & callbacks
    const clearHoverCard = React.useCallback(() => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoverCard(null)
    }, [])

    const openSession = React.useCallback(
      (sessionId: string) => {
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()
        setWokeIds((prev) => {
          if (!(sessionId in prev)) return prev
          const copy = { ...prev }
          delete copy[sessionId]
          return copy
        })
        if (uiWorkspaceSvc && typeof uiWorkspaceSvc.openSession === 'function') {
          uiWorkspaceSvc.openSession(sessionId)
        }
      },
      [uiWorkspaceSvc, clearHoverCard],
    )

    const handleSetViewMode = React.useCallback(
      (mode: ViewMode) => {
        if (taskState.prefs.viewMode === mode) return
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()
        commitPatch({ prefs: { viewMode: mode } })
      },
      [taskState.prefs.viewMode, commitPatch, clearHoverCard],
    )

    const handleToggleSortDirection = React.useCallback(() => {
      shiftGuardRef.current?.markUserAction(Date.now())
      const next: SortDirection = sortDirection === 'desc' ? 'asc' : 'desc'
      commitPatch({ prefs: { sortDirection: next } })
    }, [sortDirection, commitPatch])

    const handleToggleWorkspacePin = React.useCallback(
      (workspaceId: string) => {
        if (readOnly || !workspaceId) return
        shiftGuardRef.current?.markUserAction(Date.now())
        const current = stateRef.current.prefs.pinnedWorkspaceIds ?? []
        const exists = current.includes(workspaceId)
        const nextPinned = exists
          ? current.filter((id) => id !== workspaceId)
          : [workspaceId, ...current]
        commitPatch({ prefs: { pinnedWorkspaceIds: nextPinned } })
      },
      [readOnly, commitPatch],
    )

    const handleSetWorkspaceSortBy = React.useCallback(
      (nextSortBy: WorkspaceSortBy) => {
        shiftGuardRef.current?.markUserAction(Date.now())
        setWsSortMenuOpen(false)
        if (readOnly) return
        const normalizedNext = normalizeWorkspaceSortBy(nextSortBy, 'none')
        const currentBy = normalizeWorkspaceSortBy(stateRef.current.prefs.workspaceSortBy, 'none')
        if (currentBy === normalizedNext) return
        const nextDir: SortDirection =
          normalizedNext === 'name'
            ? 'asc'
            : normalizedNext === 'manual'
              ? stateRef.current.prefs.workspaceSortDirection ?? 'desc'
              : 'desc'
        commitPatch({
          prefs: {
            workspaceSortBy: normalizedNext,
            workspaceSortDirection: nextDir,
          },
        })
      },
      [readOnly, commitPatch],
    )

    const handleToggleWorkspaceSortDirection = React.useCallback(() => {
      const currentBy = normalizeWorkspaceSortBy(stateRef.current.prefs.workspaceSortBy, 'none')
      if (readOnly || currentBy === 'manual') return
      shiftGuardRef.current?.markUserAction(Date.now())
      const currentDir: SortDirection =
        stateRef.current.prefs.workspaceSortDirection === 'asc' ? 'asc' : 'desc'
      const next: SortDirection = currentDir === 'desc' ? 'asc' : 'desc'
      commitPatch({ prefs: { workspaceSortDirection: next } })
    }, [readOnly, commitPatch])

    const handleToggleCollapseAllWorkspaces = React.useCallback(() => {
      if (sortedWorkspaces.length === 0) return
      const collapseTarget = anyWorkspaceExpanded
      updateCollapseState((prev) => {
        const nextWorkspaces: Record<string, boolean> = { ...prev.workspaces }
        for (const ws of sortedWorkspaces) {
          nextWorkspaces[ws.workspaceId] = collapseTarget
        }
        return {
          ...prev,
          workspaces: nextWorkspaces,
        }
      })
    }, [sortedWorkspaces, anyWorkspaceExpanded, updateCollapseState])

    const openAdditionalDirsModal = React.useCallback(
      (target: AdditionalDirsModalTarget) => {
        clearHoverCard()
        setSnoozeMenu(null)
        setFilterMenuOpen(false)
        setOptionsMenuOpen(false)
        setWsSortMenuOpen(false)
        if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
          additionalDirsPrevFocusRef.current = document.activeElement
        }
        setAdditionalDirsModalTarget(target)
      },
      [clearHoverCard],
    )

    const closeAdditionalDirsModal = React.useCallback(() => {
      setAdditionalDirsModalTarget(null)
      const prevEl = additionalDirsPrevFocusRef.current
      additionalDirsPrevFocusRef.current = null
      if (prevEl && typeof prevEl.focus === 'function') {
        setTimeout(() => {
          if (prevEl.isConnected !== false) {
            try {
              prevEl.focus()
            } catch {
              // ignore focus restore failure
            }
          }
        }, 0)
      }
    }, [])

    const handleAdditionalDirsUpdated = React.useCallback(
      (workspaceId: string, nextDirs: readonly string[]) => {
        setAdditionalDirsByWorkspace((prev) => {
          const copy: Record<string, readonly string[]> = { ...prev }
          if (nextDirs.length === 0) delete copy[workspaceId]
          else copy[workspaceId] = [...nextDirs]
          return copy
        })
      },
      [],
    )

    // Sync live state & actions to shared plugin bus (for Settings & Workspace Context Menus)
    React.useEffect(() => {
      if (!stateBus) return
      stateBus.publishState(taskState, readOnly)
    }, [stateBus, taskState, readOnly])

    React.useEffect(() => {
      if (!stateBus) return
      const offCommit = stateBus.registerCommitHandler(commitPatch)
      const offModal = stateBus.registerOpenAdditionalDirsHandler(openAdditionalDirsModal)
      return () => {
        offCommit()
        offModal()
      }
    }, [stateBus, commitPatch, openAdditionalDirsModal])

    const handleTogglePin = React.useCallback(
      async (session: EnrichedSession) => {
        shiftGuardRef.current?.markUserAction(Date.now())
        if (session.pinned) {
          if (uiWorkspaceSvc?.unpinSession) await uiWorkspaceSvc.unpinSession(session.id)
          else if (workspacesSvc?.unpinSession) await workspacesSvc.unpinSession(session.id)
        } else {
          if (uiWorkspaceSvc?.pinSession) await uiWorkspaceSvc.pinSession(session.id)
          else if (workspacesSvc?.pinSession) await workspacesSvc.pinSession(session.id)
          // R5: pinning clears snoozedUntil & settledAt
          const clearPatch = buildPinClearPatch(effectiveMeta[session.id])
          if (clearPatch) {
            commitPatch({ sessions: { [session.id]: clearPatch } })
          }
        }
      },
      [uiWorkspaceSvc, workspacesSvc, effectiveMeta, commitPatch],
    )

    const maybeAutoSelectNext = React.useCallback(
      (removedSessions: readonly EnrichedSession[]) => {
        if (!taskState.prefs.autoNext) return
        const selectedRemoved = removedSessions.find((s) => s.selected)
        if (!selectedRemoved) return
        const removedSet = new Set(removedSessions.map((s) => s.id))
        const orderedActiveIds = partitioned.active.map((s) => s.id)
        const remainingOrdered = orderedActiveIds.filter(
          (id) => id === selectedRemoved.id || !removedSet.has(id),
        )
        const nextId = pickAutoNextSessionId(remainingOrdered, selectedRemoved.id)
        if (nextId) openSession(nextId)
      },
      [taskState.prefs.autoNext, partitioned.active, openSession],
    )

    const recordUndoBatch = React.useCallback(
      (action: UndoActionKind, entries: readonly UndoEntrySnapshot[]) => {
        setUndoBatch((prev) => pushUndoAction(prev, action, entries, Date.now(), UNDO_WINDOW_MS))
      },
      [],
    )

    const applyBatchSettle = React.useCallback(
      (targets: readonly EnrichedSession[]) => {
        if (readOnly || targets.length === 0) return
        const eligible = targets.filter((s) => canSnoozeOrSettle(s).allowed && !s.archived)
        if (eligible.length === 0) return
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()

        const nowIso = new Date().toISOString()
        const patchSessions: Record<string, TaskSessionMetaPatch> = {}
        const undoEntries: UndoEntrySnapshot[] = []
        const markReadUpdates: Record<string, number> = {}

        for (const s of eligible) {
          const prevMeta = effectiveMeta[s.id] ?? null
          if (shouldMarkReadOnTransition(s, 'settle')) {
            markReadUpdates[s.id] = Math.max(Date.now(), s.lastActivityAt)
          }
          patchSessions[s.id] = { snoozedUntil: null, settledAt: nowIso }
          undoEntries.push({
            sessionId: s.id,
            title: s.title,
            previousMeta: prevMeta,
            wasPinned: s.pinned,
          })
          // If settling a pinned row, unpin so it actually moves to Settled (undo restores pin!)
          if (s.pinned) {
            if (uiWorkspaceSvc?.unpinSession) void uiWorkspaceSvc.unpinSession(s.id)
            else if (workspacesSvc?.unpinSession) void workspacesSvc.unpinSession(s.id)
          }
        }

        if (Object.keys(markReadUpdates).length > 0) {
          setLocallyReadAt((prev) => ({ ...prev, ...markReadUpdates }))
        }
        maybeAutoSelectNext(eligible)
        commitPatch({ sessions: patchSessions })
        recordUndoBatch('settle', undoEntries)
      },
      [
        readOnly,
        effectiveMeta,
        uiWorkspaceSvc,
        workspacesSvc,
        maybeAutoSelectNext,
        commitPatch,
        recordUndoBatch,
        clearHoverCard,
      ],
    )

    const applyBatchReopen = React.useCallback(
      (targets: readonly EnrichedSession[]) => {
        if (readOnly || targets.length === 0) return
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()

        const patchSessions: Record<string, TaskSessionMetaPatch> = {}
        const undoEntries: UndoEntrySnapshot[] = []
        for (const s of targets) {
          patchSessions[s.id] = { snoozedUntil: null, settledAt: null }
          undoEntries.push({
            sessionId: s.id,
            title: s.title,
            previousMeta: effectiveMeta[s.id] ?? null,
            wasPinned: s.pinned,
          })
        }
        commitPatch({ sessions: patchSessions })
        recordUndoBatch('reopen', undoEntries)
      },
      [readOnly, effectiveMeta, commitPatch, recordUndoBatch, clearHoverCard],
    )

    const applyBatchWake = React.useCallback(
      (targets: readonly EnrichedSession[]) => {
        if (readOnly || targets.length === 0) return
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()

        const now = Date.now()
        const patchSessions: Record<string, TaskSessionMetaPatch> = {}
        const undoEntries: UndoEntrySnapshot[] = []
        const wokeUpdates: Record<string, number> = {}
        for (const s of targets) {
          patchSessions[s.id] = { snoozedUntil: null }
          wokeUpdates[s.id] = now
          undoEntries.push({
            sessionId: s.id,
            title: s.title,
            previousMeta: effectiveMeta[s.id] ?? null,
            wasPinned: s.pinned,
          })
        }
        setWokeIds((prev) => ({ ...prev, ...wokeUpdates }))
        setSnoozeMenu(null)
        commitPatch({ sessions: patchSessions })
        recordUndoBatch('wake', undoEntries)
      },
      [readOnly, effectiveMeta, commitPatch, recordUndoBatch, clearHoverCard],
    )

    const handleSnoozeUntil = React.useCallback(
      (session: EnrichedSession, targetIsoOrInf: string) => {
        if (!canSnoozeOrSettle(session).allowed || readOnly) return
        shiftGuardRef.current?.markUserAction(Date.now())
        clearHoverCard()
        const prevMeta = effectiveMeta[session.id] ?? null
        if (shouldMarkReadOnTransition(session, 'snooze')) {
          setLocallyReadAt((prev) => ({
            ...prev,
            [session.id]: Math.max(Date.now(), session.lastActivityAt),
          }))
        }
        if (session.pinned) {
          if (uiWorkspaceSvc?.unpinSession) void uiWorkspaceSvc.unpinSession(session.id)
          else if (workspacesSvc?.unpinSession) void workspacesSvc.unpinSession(session.id)
        }
        maybeAutoSelectNext([session])
        commitPatch({
          sessions: {
            [session.id]: {
              snoozedUntil: targetIsoOrInf,
              settledAt: null,
            },
          },
        })
        setSnoozeMenu(null)
        recordUndoBatch('snooze', [
          {
            sessionId: session.id,
            title: session.title,
            previousMeta: prevMeta,
            wasPinned: session.pinned,
          },
        ])
      },
      [
        readOnly,
        effectiveMeta,
        uiWorkspaceSvc,
        workspacesSvc,
        maybeAutoSelectNext,
        commitPatch,
        recordUndoBatch,
        clearHoverCard,
      ],
    )

    const triggerUndo = React.useCallback(() => {
      const current = undoBatchRef.current
      if (!current) return
      shiftGuardRef.current?.markUserAction(Date.now())
      const plan = buildUndoRestorePlan(current)
      commitPatch({ sessions: plan.sessionPatches })
      for (const sid of plan.repinSessionIds) {
        if (uiWorkspaceSvc?.pinSession) void uiWorkspaceSvc.pinSession(sid)
        else if (workspacesSvc?.pinSession) void workspacesSvc.pinSession(sid)
      }
      setUndoBatch(null)
    }, [commitPatch, uiWorkspaceSvc, workspacesSvc])

    const commitRenameSession = React.useCallback(
      async (sessionId: string, rawDraft: string) => {
        const nextTitle = rawDraft.trim()
        setRenaming(null)
        if (!nextTitle) return
        const existing = enrichedSessions.find((s) => s.id === sessionId)
        if (!existing || existing.title === nextTitle) return

        setOptimisticTitles((prev) => ({ ...prev, [sessionId]: nextTitle }))
        try {
          if (typeof uiWorkspaceSvc?.renameSession === 'function') {
            await uiWorkspaceSvc.renameSession(sessionId, nextTitle)
          } else if (typeof sessionsSvc?.rename === 'function') {
            await sessionsSvc.rename(sessionId, nextTitle)
          } else if (typeof sessionsSvc?.renameSession === 'function') {
            await sessionsSvc.renameSession(sessionId, nextTitle)
          } else if (typeof sessionsSvc?.setTitle === 'function') {
            await sessionsSvc.setTitle(sessionId, nextTitle)
          } else if (typeof sessionsSvc?.updateTitle === 'function') {
            await sessionsSvc.updateTitle(sessionId, nextTitle)
          } else if (typeof workspacesSvc?.renameSession === 'function') {
            await workspacesSvc.renameSession(sessionId, nextTitle)
          }
        } catch {
          setOptimisticTitles((prev) => {
            const copy = { ...prev }
            delete copy[sessionId]
            return copy
          })
        }
      },
      [enrichedSessions, uiWorkspaceSvc, sessionsSvc, workspacesSvc],
    )

    const handleAddWorkspace = React.useCallback(async () => {
      if (!workspacesSvc?.create) return
      try {
        let pickedPath: string | null = null
        if (uiWorkspaceSvc?.pickDirectory) {
          const picked = await uiWorkspaceSvc.pickDirectory()
          if (typeof picked === 'string' && picked.trim()) pickedPath = picked.trim()
          else if (picked && typeof picked === 'object' && typeof picked.path === 'string') {
            pickedPath = picked.path.trim()
          }
        }
        if (!pickedPath && typeof window !== 'undefined' && typeof window.prompt === 'function') {
          const entered = window.prompt(t(locale, 'prompt.workspacePath'))
          if (entered && entered.trim()) pickedPath = entered.trim()
        }
        if (pickedPath) {
          await workspacesSvc.create({ path: pickedPath })
        }
      } catch {
        // user cancelled or create failed
      }
    }, [workspacesSvc, uiWorkspaceSvc, locale])

    const handleRenameWorkspace = React.useCallback(
      async (ws: WorkspaceViewLike) => {
        if (!workspacesSvc?.rename || typeof window === 'undefined' || typeof window.prompt !== 'function') {
          return
        }
        const nextTitle = window.prompt(t(locale, 'prompt.renameWorkspace'), ws.title)
        if (nextTitle && nextTitle.trim() && nextTitle.trim() !== ws.title) {
          await workspacesSvc.rename(ws.workspaceId, nextTitle.trim())
        }
      },
      [workspacesSvc, locale],
    )

    // Clear transient wide-mode popovers/hover/alt overlays when collapsing to Rail
    React.useEffect(() => {
      if (wide) return
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      if (altTimerRef.current) {
        clearTimeout(altTimerRef.current)
        altTimerRef.current = null
      }
      setHoverCard(null)
      setAltJumpVisible(false)
      setOptionsMenuOpen(false)
      setFilterMenuOpen(false)
      setWsSortMenuOpen(false)
      setSnoozeMenu(null)
      setRenaming(null)
    }, [wide])

    // 16. Action Sweep pointer controller (Drag-to-Settle / Drag-to-Reopen / Drag-to-Wake)
    const startActionSweep = React.useCallback(
      (action: SweepActionKind, session: EnrichedSession, e: PointerEvent) => {
        if (readOnly) return
        if (e.button !== 0) return
        e.stopPropagation()
        e.preventDefault()
        clearHoverCard()
        shiftGuardRef.current?.markUserAction(Date.now())
        suppressNextClickRef.current = true
        const initial = beginActionSweep(action, session.id)
        sweepRef.current = initial
        setSweepState(initial)
      },
      [readOnly, clearHoverCard],
    )

    React.useEffect(() => {
      if (!sweepState?.active || typeof window === 'undefined' || typeof document === 'undefined') {
        return
      }
      const onPointerMove = (e: PointerEvent) => {
        const cur = sweepRef.current
        if (!cur || !cur.active) return
        const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null
        const rowEl = hit?.closest?.('[data-row-session-id]') as HTMLElement | null
        const sid = rowEl?.getAttribute('data-row-session-id')
        if (!sid) return
        const entry = visibleEntryById.get(sid)
        if (!entry) return
        const eligible = isSessionEligibleForSweep(cur.action, entry.session, entry.section)
        const next = extendActionSweep(cur, sid, eligible)
        if (next !== cur) {
          sweepRef.current = next
          setSweepState(next)
        }
      }

      const finishSweep = (commit: boolean) => {
        const cur = sweepRef.current
        sweepRef.current = null
        setSweepState(null)
        setTimeout(() => {
          suppressNextClickRef.current = false
        }, 40)
        if (!commit || !cur || cur.visitedIds.length === 0) return
        const targets: EnrichedSession[] = []
        for (const sid of cur.visitedIds) {
          const entry = visibleEntryById.get(sid)
          if (entry) targets.push(entry.session)
        }
        if (cur.action === 'settle') applyBatchSettle(targets)
        else if (cur.action === 'reopen') applyBatchReopen(targets)
        else if (cur.action === 'wake') applyBatchWake(targets)
      }

      const onPointerUp = () => finishSweep(true)
      const onPointerCancel = () => finishSweep(false)

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
      return () => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerCancel)
      }
    }, [sweepState?.active, visibleEntryById, applyBatchSettle, applyBatchReopen, applyBatchWake])

    // 17. Inline Undo expiration timer & composer input typing detector
    React.useEffect(() => {
      if (!undoBatch) return
      const remain = Math.max(0, undoBatch.expiresAt - Date.now())
      const timer = setTimeout(() => setUndoBatch(null), remain)
      return () => clearTimeout(timer)
    }, [undoBatch])

    React.useEffect(() => {
      if (!undoBatch || typeof document === 'undefined') return
      const onInput = (e: Event) => {
        if (isEditableElement(e.target)) {
          setUndoBatch((prev) => markComposerTyped(prev))
        }
      }
      document.addEventListener('input', onInput, true)
      return () => document.removeEventListener('input', onInput, true)
    }, [Boolean(undoBatch)])

    const openCommandSearch = React.useCallback(() => {
      clearHoverCard()
      setSnoozeMenu(null)
      setFilterMenuOpen(false)
      setOptionsMenuOpen(false)
      setWsSortMenuOpen(false)
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        previousFocusRef.current = document.activeElement
      }
      setCommandSearchOpen(true)
    }, [clearHoverCard])

    const closeCommandSearch = React.useCallback(() => {
      setCommandSearchOpen(false)
      const prevEl = previousFocusRef.current
      previousFocusRef.current = null
      if (prevEl && typeof prevEl.focus === 'function') {
        setTimeout(() => {
          if (prevEl.isConnected !== false) {
            try {
              prevEl.focus()
            } catch {
              // ignore focus restore failure
            }
          }
        }, 0)
      }
    }, [])

    const toggleCommandSearch = React.useCallback(() => {
      if (commandSearchOpenRef.current) {
        closeCommandSearch()
      } else {
        openCommandSearch()
      }
    }, [openCommandSearch, closeCommandSearch])

    const handleOpenWorkspaceFromCommandSearch = React.useCallback(
      (ws: WorkspaceViewLike) => {
        if (collapseState.workspaces[ws.workspaceId]) {
          updateCollapseState((prev) => ({
            ...prev,
            workspaces: { ...prev.workspaces, [ws.workspaceId]: false },
          }))
        }
        const candidates = enrichedSessions
          .filter((s) => !s.blank && !s.archived && s.workspaceId === ws.workspaceId)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        if (candidates.length > 0) {
          openSession(candidates[0]!.id)
        } else {
          uiWorkspaceSvc?.startSession?.(ws.workspaceId)
        }
      },
      [collapseState.workspaces, updateCollapseState, enrichedSessions, openSession, uiWorkspaceSvc],
    )

    const handleToggleRightbar = React.useCallback(() => {
      const sr = safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
      sr?.toggleExpanded?.()
    }, [ctx])

    // 18. Global shortcuts: ⌘K/Ctrl+K command search, ⌘Z undo (with composer first-hit hijack), Alt 200ms keycaps & Alt+1..9, Esc
    const shortcutCtxRef = React.useRef({
      wide,
      visibleOrderedEntries,
      openSession,
      triggerUndo,
      renaming,
      commandSearchOpen,
      toggleCommandSearch,
      closeCommandSearch,
      clearHoverCard,
    })
    shortcutCtxRef.current = {
      wide,
      visibleOrderedEntries,
      openSession,
      triggerUndo,
      renaming,
      commandSearchOpen,
      toggleCommandSearch,
      closeCommandSearch,
      clearHoverCard,
    }

    React.useEffect(() => {
      if (typeof window === 'undefined') return

      const clearAltTimer = () => {
        if (altTimerRef.current) {
          clearTimeout(altTimerRef.current)
          altTimerRef.current = null
        }
      }

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.isComposing || e.keyCode === 229) return
        const cur = shortcutCtxRef.current
        const mod = e.metaKey || e.ctrlKey

        // ⌘K / Ctrl+K -> Toggle centered Command Search overlay
        if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
          e.preventDefault()
          e.stopPropagation()
          cur.toggleCommandSearch()
          return
        }

        // Escape -> close AdditionalDirs modal or Command Search first, then cancel sweep, inline rename, popovers
        if (e.key === 'Escape') {
          if (additionalDirsModalOpenRef.current) {
            return
          }
          if (cur.commandSearchOpen) {
            e.preventDefault()
            e.stopPropagation()
            cur.closeCommandSearch()
            return
          }
          if (sweepRef.current?.active) {
            e.preventDefault()
            sweepRef.current = cancelActionSweep()
            setSweepState(null)
            setTimeout(() => {
              suppressNextClickRef.current = false
            }, 40)
            return
          }
          if (cur.renaming) {
            setRenaming(null)
            return
          }
          cur.clearHoverCard()
          setSnoozeMenu(null)
          setFilterMenuOpen(false)
          setOptionsMenuOpen(false)
          setWsSortMenuOpen(false)
          return
        }

        // While Command Search or AdditionalDirs overlay is open, do not trigger background sidebar shortcuts
        if (cur.commandSearchOpen || additionalDirsModalOpenRef.current) {
          return
        }

        // Long-press Alt (200ms) -> reveal 1-9 keycaps
        if (e.key === 'Alt' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.shiftKey && cur.wide) {
          clearAltTimer()
          altTimerRef.current = setTimeout(() => {
            altTimerRef.current = null
            setAltJumpVisible(true)
          }, ALT_KEYCAP_HOLD_MS)
          return
        }

        // Alt+1..9 direct jump (works on macOS via e.code Digit1..9 as well as Windows/Linux)
        if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && cur.wide) {
          const digit = parseAltDigit(e)
          if (digit !== null) {
            const target = cur.visibleOrderedEntries[digit - 1]
            if (target) {
              e.preventDefault()
              clearAltTimer()
              setAltJumpVisible(false)
              cur.openSession(target.session.id)
              return
            }
          }
        }

        // ⌘Z / Ctrl+Z -> Aggregated Undo (hijacks first hit in composer until user types!)
        if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
          const batch = undoBatchRef.current
          if (shouldHijackUndoShortcut(batch, Date.now(), isEditableElement(e.target))) {
            e.preventDefault()
            e.stopPropagation()
            cur.triggerUndo()
            return
          }
        }
      }

      const onKeyUp = (e: KeyboardEvent) => {
        if (e.key === 'Alt') {
          clearAltTimer()
          setAltJumpVisible(false)
        }
      }

      const onBlur = () => {
        clearAltTimer()
        setAltJumpVisible(false)
      }

      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('keyup', onKeyUp, true)
      window.addEventListener('blur', onBlur)
      return () => {
        clearAltTimer()
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('keyup', onKeyUp, true)
        window.removeEventListener('blur', onBlur)
      }
    }, [])

    // 19. Dismiss popovers on outside click
    React.useEffect(() => {
      if (!snoozeMenu && !filterMenuOpen && !optionsMenuOpen && !wsSortMenuOpen) return
      if (typeof document === 'undefined') return
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null
        if (target?.closest?.('[data-dsh-ts-popover="true"]')) return
        setSnoozeMenu(null)
        setFilterMenuOpen(false)
        setOptionsMenuOpen(false)
        setWsSortMenuOpen(false)
      }
      document.addEventListener('mousedown', onPointerDown)
      return () => document.removeEventListener('mousedown', onPointerDown)
    }, [snoozeMenu, filterMenuOpen, optionsMenuOpen, wsSortMenuOpen])

    // 21. FLIP 150ms motion + RowShiftGuard measurement + bottom releasePadding
    const rowOrderSignature = React.useMemo(
      () => visibleOrderedEntries.map((e) => `${e.section}:${e.session.id}`).join('|'),
      [visibleOrderedEntries],
    )

    React.useEffect(() => {
      if (!wide) return
      const el = listElRef.current
      if (!el) return

      // Release padding prevents scrollTop jumping upward when bottom rows leave
      const prevSH = prevScrollHeightRef.current
      const curSH = el.scrollHeight
      if (prevSH > 0 && curSH < prevSH && el.scrollTop > 0) {
        const nextPad = computeReleasePadding(prevSH, curSH, el.scrollTop, releasePaddingRef.current)
        if (nextPad !== releasePaddingRef.current) {
          releasePaddingRef.current = nextPad
          el.style.paddingBottom = `${12 + nextPad}px`
        }
      }

      // Measure row vertical positions for 500ms background shift guard
      const boxes = captureRowBoxes(el)
      const tops = new Map<string, number>()
      for (const [key, box] of boxes) tops.set(key, box.top)
      shiftGuardRef.current?.recordPositions(tops, Date.now())

      // Run lightweight 150ms FLIP animations (and gentle fade across Working)
      let cancelFlip: (() => void) | undefined
      if (prevBoxesRef.current.size > 0) {
        cancelFlip = animateFlipRows(el, prevBoxesRef.current, boxes)
      }

      prevBoxesRef.current = boxes
      prevScrollHeightRef.current = el.scrollHeight
      return () => {
        cancelFlip?.()
      }
    }, [wide, rowOrderSignature])

    const bindListRef = React.useCallback(
      (el: HTMLDivElement | null) => {
        listElRef.current = el
        scroller?.bindScrollerRef?.(el)
      },
      [scroller],
    )

    // -------------------------------------------------------------------------
    // PURE RENDER HELPERS (ZERO HOOKS BELOW THIS LINE!)
    // -------------------------------------------------------------------------

    const statusTooltipOf = (s: EnrichedSession, isWoke: boolean): string => {
      if (s.pendingInteraction === 'approval') return t(locale, 'status.pendingApproval')
      if (s.pendingInteraction === 'plan-review') return t(locale, 'status.pendingPlan')
      if (s.pendingInteraction === 'question') return t(locale, 'status.pendingQuestion')
      if (s.hasError) return t(locale, 'status.error')
      if (s.completionUnread) return t(locale, 'status.unread')
      if (isWoke) return t(locale, 'status.shortWoke')
      if (s.running) return t(locale, 'status.running')
      return t(locale, 'status.idle')
    }

    const focusAdjacentRow = (currentEl: HTMLElement, delta: -1 | 1): void => {
      const container = rootElRef.current ?? listElRef.current
      if (!container) return
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-row-session-id]'))
      const idx = rows.indexOf(currentEl)
      if (idx === -1) return
      const next = rows[idx + delta]
      if (next) {
        shiftGuardRef.current?.markUserAction(Date.now())
        next.focus()
      }
    }

    const openSnoozeMenuForElement = (sessionId: string, anchorEl: HTMLElement): void => {
      clearHoverCard()
      const rect = anchorEl.getBoundingClientRect()
      const vw = typeof window !== 'undefined' ? window.innerWidth : 400
      setCustomDt(defaultCustomDatetimeValue())
      setSnoozeMenu({
        sessionId,
        anchor: { x: Math.min(rect.left, vw - 240), y: rect.bottom + 4 },
      })
    }

    const renderSessionRow = (
      s: EnrichedSession,
      opts: {
        readonly section: TaskSectionId
        readonly showProjectTag: boolean
        readonly snippet?: string
        readonly draggableWorkspaceId?: string
        readonly showStatusActions: boolean
      },
    ): unknown => {
      const guard = canSnoozeOrSettle(s)
      const blockedTitle =
        guard.reason === 'pending'
          ? t(locale, 'action.blockedPending')
          : guard.reason === 'error'
            ? t(locale, 'action.blockedError')
            : undefined
      const meta = effectiveMeta[s.id]
      const isWoke = Boolean(wokeIds[s.id]) && opts.section !== 'snoozed' && opts.section !== 'settled'
      const recede = shouldRecedeRow(s, isWoke)
      const workingVisual = isWorkingRowVisual(s, opts.section)
      const runningSinceMs = enrichedBundle.runningSinceById.get(s.id) ?? nowMs
      const trailingStatus = deriveRowTrailingStatus(s, {
        woke: isWoke,
        runningSinceMs,
        nowMs,
      })

      const menuTarget = { kind: 'session', value: { sessionId: s.id, displayTitle: s.title } }
      const triggerProps = contextMenuApi?.getTriggerProps ? contextMenuApi.getTriggerProps(menuTarget) : {}

      const settledMs = parseIsoMs(meta?.settledAt)
      const timeText =
        opts.section === 'snoozed'
          ? formatSnoozeTarget(meta?.snoozedUntil ?? null, locale)
          : opts.section === 'settled' && settledMs !== null
            ? formatRelativeShort(settledMs, nowMs, locale)
            : formatRelativeShort(s.lastActivityAt, nowMs, locale)

      const rowKey = `session:${s.id}`
      const isSweepSelected = Boolean(sweepState?.active && sweepState.visitedIds.includes(s.id))
      const altIndex = altJumpVisible && wide ? altJumpIndexById.get(s.id) : undefined
      const isRenamingThis = renaming?.sessionId === s.id

      const dragProps: Record<string, unknown> = opts.draggableWorkspaceId
        ? {
            draggable: !isRenamingThis,
            'data-dragging': dragState?.kind === 'session' && dragState.id === s.id ? 'true' : undefined,
            'data-drag-over': dragOverKey === `session:${s.id}` ? 'true' : undefined,
            onDragStart: (e: DragEvent) => {
              e.stopPropagation()
              shiftGuardRef.current?.markUserAction(Date.now())
              setDragState({ kind: 'session', id: s.id, workspaceId: opts.draggableWorkspaceId! })
            },
            onDragOver: (e: DragEvent) => {
              if (dragState?.kind === 'session' && dragState.workspaceId === opts.draggableWorkspaceId) {
                e.preventDefault()
                setDragOverKey(`session:${s.id}`)
              }
            },
            onDragLeave: () => {
              if (dragOverKey === `session:${s.id}`) setDragOverKey(null)
            },
            onDrop: (e: DragEvent) => {
              e.preventDefault()
              setDragOverKey(null)
              if (
                dragState?.kind === 'session' &&
                dragState.id !== s.id &&
                dragState.workspaceId === opts.draggableWorkspaceId &&
                workspacesSvc?.insertSessionBefore
              ) {
                void workspacesSvc.insertSessionBefore(opts.draggableWorkspaceId, dragState.id, s.id)
              }
              setDragState(null)
            },
            onDragEnd: () => {
              setDragState(null)
              setDragOverKey(null)
            },
          }
        : {}

      const trailingLabel = trailingStatus.labelKey ? t(locale, trailingStatus.labelKey) : ''
      const sessionEffectiveCwd = s.cwd || s.workspacePath || ''
      const gitHead = sessionEffectiveCwd ? gitHeadsByCwd[sessionEffectiveCwd] : undefined
      const hasGitMeta = Boolean(gitHead && gitHead.isGitRepo && (gitHead.currentBranch || gitHead.detached))
      const gitBranchLabel = hasGitMeta ? (gitHead!.currentBranch || t(locale, 'git.detachedShort')) : ''
      const gitIsWorktree = Boolean(hasGitMeta && gitHead!.isWorktree)
      const gitTooltip = hasGitMeta
        ? t(locale, gitIsWorktree ? 'git.tooltipWorktree' : 'git.tooltipLocal', {
            branch: gitBranchLabel,
            path: sessionEffectiveCwd,
          })
        : undefined

      return React.createElement(
        'div',
        {
          key: `row-${opts.section}-${s.id}`,
          className: 'dsh-ts-row',
          role: 'treeitem',
          tabIndex: 0,
          'aria-selected': s.selected ? 'true' : 'false',
          'data-row-key': rowKey,
          'data-row-session-id': s.id,
          'data-row-section': opts.section,
          'data-attention': isAttention(s) || isWoke ? 'true' : undefined,
          'data-recede': recede ? 'true' : undefined,
          'data-working': workingVisual ? 'true' : undefined,
          'data-muted': opts.section === 'settled' || opts.section === 'snoozed' || s.archived ? 'true' : undefined,
          'data-menu-open': snoozeMenu?.sessionId === s.id ? 'true' : undefined,
          'data-sweep-selected': isSweepSelected ? 'true' : undefined,
          'data-alt-keycap': altIndex !== undefined ? 'true' : undefined,
          ...triggerProps,
          ...dragProps,
          onMouseEnter: (e: MouseEvent) => {
            if (!wide || sweepRef.current?.active || snoozeMenu || filterMenuOpen || optionsMenuOpen || isRenamingThis) {
              return
            }
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
            if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
            hoverTimerRef.current = setTimeout(() => {
              hoverTimerRef.current = null
              setHoverCard({
                sessionId: s.id,
                anchor: {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                },
              })
            }, HOVER_CARD_DELAY_MS)
          },
          onMouseLeave: () => {
            clearHoverCard()
          },
          onClick: () => {
            if (isRenamingThis || suppressNextClickRef.current) return
            if (shiftGuardRef.current?.shouldBlockClick(rowKey, Date.now())) {
              return
            }
            openSession(s.id)
          },
          onKeyDown: (e: KeyboardEvent) => {
            if (isRenamingThis) return
            if (e.metaKey || e.ctrlKey || e.altKey) return
            const el = e.currentTarget as HTMLElement
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              focusAdjacentRow(el, 1)
              return
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              focusAdjacentRow(el, -1)
              return
            }
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openSession(s.id)
              return
            }
            if (e.key === 'F2') {
              e.preventDefault()
              clearHoverCard()
              setRenaming({ sessionId: s.id, draft: s.title })
              return
            }
            if (opts.showStatusActions && !s.archived && !readOnly) {
              const low = e.key.toLowerCase()
              if (low === 'e') {
                e.preventDefault()
                if (opts.section === 'settled') applyBatchReopen([s])
                else if (guard.allowed) applyBatchSettle([s])
                return
              }
              if (low === 'h') {
                e.preventDefault()
                if (opts.section === 'snoozed') applyBatchWake([s])
                else if (guard.allowed && opts.section !== 'settled') {
                  openSnoozeMenuForElement(s.id, el)
                }
              }
            }
          },
        },
        // External third-party leading decoration (no cluttered status dots!)
        React.createElement(ExternalRowSlot, {
          React,
          slots: ctx.slots,
          localeSvc: ctx.locale,
          parentSlotProps: slotProps,
          slotName: 'sidebar.session.row.leading',
          sessionId: s.id,
        }),
        // Main text & project/snippet line (Option A1: titles stay flush on the 20px text axis)
        React.createElement(
          'div',
          { className: 'dsh-ts-row-main' },
          React.createElement(
            'div',
            { className: 'dsh-ts-row-top' },
            isRenamingThis
              ? React.createElement('input', {
                  type: 'text',
                  className: 'dsh-ts-rename-input',
                  value: renaming.draft,
                  placeholder: t(locale, 'action.renamePlaceholder'),
                  autoFocus: true,
                  onClick: (e: MouseEvent) => e.stopPropagation(),
                  onChange: (e: Event) =>
                    setRenaming({ sessionId: s.id, draft: (e.target as HTMLInputElement).value }),
                  onBlur: () => void commitRenameSession(s.id, renaming.draft),
                  onKeyDown: (e: KeyboardEvent) => {
                    e.stopPropagation()
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void commitRenameSession(s.id, renaming.draft)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setRenaming(null)
                    }
                  },
                })
              : React.createElement(
                  'span',
                  {
                    className: 'dsh-ts-row-title',
                    onDoubleClick: (e: MouseEvent) => {
                      e.stopPropagation()
                      clearHoverCard()
                      setRenaming({ sessionId: s.id, draft: s.title })
                    },
                  },
                  s.title,
                ),
          ),
          opts.showProjectTag || hasGitMeta || opts.snippet || s.archived
            ? React.createElement(
                'div',
                { className: 'dsh-ts-row-meta' },
                opts.showProjectTag
                  ? React.createElement('span', { className: 'dsh-ts-project-tag' }, s.workspaceTitle)
                  : null,
                hasGitMeta
                  ? React.createElement(
                      'span',
                      {
                        className: 'dsh-ts-git-meta',
                        'data-dsh-ts-git-meta': 'true',
                        'data-worktree': gitIsWorktree ? 'true' : 'false',
                        title: gitTooltip,
                      },
                      gitIsWorktree
                        ? React.createElement(
                            'span',
                            {
                              className: 'dsh-ts-wt-badge',
                              'data-dsh-ts-wt-badge': 'true',
                            },
                            t(locale, 'git.worktreeShort'),
                          )
                        : null,
                      React.createElement(
                        'span',
                        {
                          className: 'dsh-ts-branch-tag',
                          'data-dsh-ts-branch-tag': gitBranchLabel,
                          'data-worktree': gitIsWorktree ? 'true' : 'false',
                        },
                        gitBranchLabel,
                      ),
                    )
                  : null,
                opts.snippet
                  ? React.createElement('span', { className: 'dsh-ts-snippet' }, opts.snippet)
                  : null,
                s.archived
                  ? React.createElement('span', { className: 'dsh-ts-project-tag' }, t(locale, 'search.archivedBadge'))
                  : null,
              )
            : null,
        ),
        // Right single-slot: Status/Time default + trailing pin indicator (non-pinned sections) + in-place Hover/Focus Action Overlay + Alt 1–9 Keycap
        React.createElement(
          'div',
          { className: 'dsh-ts-row-trailing' },
          React.createElement(
            'div',
            { className: 'dsh-ts-row-slot-default' },
            React.createElement(ExternalRowSlot, {
              React,
              slots: ctx.slots,
              localeSvc: ctx.locale,
              parentSlotProps: slotProps,
              slotName: 'sidebar.session.row.trailing',
              sessionId: s.id,
            }),
            // Option A1: Mode B Pinned section omits redundant inline pin; Mode A/other views show trailing pin without indenting title
            s.pinned && !s.archived && !(opts.section === 'pinned' && opts.showProjectTag)
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-pin-micro',
                    title: t(locale, 'action.unpin'),
                    'aria-label': t(locale, 'action.unpin'),
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation()
                      void handleTogglePin(s)
                    },
                  },
                  IconSvg(React, 11, ICONS.pin),
                )
              : null,
            trailingStatus.kind !== 'time'
              ? React.createElement(
                  'span',
                  {
                    className: 'dsh-ts-status-chip',
                    'data-tone': trailingStatus.tone,
                    'data-status-kind': trailingStatus.kind,
                  },
                  renderStatusChipIcon(React, trailingStatus),
                  trailingStatus.kind === 'running'
                    ? React.createElement(RunningElapsedLabel, {
                        label: trailingLabel,
                        runningSinceMs,
                        initialNowMs: nowMs,
                      })
                    : React.createElement('span', null, trailingLabel),
                )
              : React.createElement('span', { className: 'dsh-ts-time' }, timeText),
          ),
          // Focused, minimal hover action overlay (title width NEVER shrinks or jitters!)
          React.createElement(
            'div',
            {
              className: 'dsh-ts-row-actions-overlay',
              onClick: (e: MouseEvent) => e.stopPropagation(),
            },
            // Snoozed row: only Wake + light More
            opts.showStatusActions && !s.archived && opts.section === 'snoozed'
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    disabled: readOnly,
                    title: t(locale, 'action.wakeShort'),
                    'aria-label': t(locale, 'action.wakeNow'),
                    onPointerDown: (e: PointerEvent) => startActionSweep('wake', s, e),
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation()
                      if (suppressNextClickRef.current) return
                      applyBatchWake([s])
                    },
                  },
                  IconSvg(React, 13, ICONS.bell),
                )
              : null,
            // Settled row: only Reopen + light More
            opts.showStatusActions && !s.archived && opts.section === 'settled'
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    disabled: readOnly,
                    title: t(locale, 'action.reopenShort'),
                    'aria-label': t(locale, 'action.reopen'),
                    onPointerDown: (e: PointerEvent) => startActionSweep('reopen', s, e),
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation()
                      if (suppressNextClickRef.current) return
                      applyBatchReopen([s])
                    },
                  },
                  IconSvg(React, 13, ICONS.reopen),
                )
              : null,
            // Regular Active / Pinned / Working rows: only Snooze + Settle + light More
            opts.showStatusActions &&
            !s.archived &&
            opts.section !== 'snoozed' &&
            opts.section !== 'settled'
              ? React.createElement(
                  React.Fragment ?? 'span',
                  null,
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-row-action-btn',
                      disabled: !guard.allowed || readOnly,
                      title: blockedTitle ?? t(locale, 'action.snooze'),
                      'aria-label': blockedTitle ?? t(locale, 'action.snooze'),
                      onClick: (e: MouseEvent) => {
                        e.stopPropagation()
                        openSnoozeMenuForElement(s.id, e.currentTarget as HTMLElement)
                      },
                    },
                    IconSvg(React, 13, ICONS.clock),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-row-action-btn',
                      disabled: !guard.allowed || readOnly,
                      title: blockedTitle ?? t(locale, 'action.settle'),
                      'aria-label': blockedTitle ?? t(locale, 'action.settle'),
                      onPointerDown: (e: PointerEvent) => {
                        if (!guard.allowed) return
                        startActionSweep('settle', s, e)
                      },
                      onClick: (e: MouseEvent) => {
                        e.stopPropagation()
                        if (suppressNextClickRef.current) return
                        applyBatchSettle([s])
                      },
                    },
                    IconSvg(React, 13, ICONS.check),
                  ),
                )
              : null,
            // Unarchive button for archived rows in Mode A or Search
            s.archived
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    title: t(locale, 'action.unarchive'),
                    'aria-label': t(locale, 'action.unarchive'),
                    onClick: () => {
                      if (uiWorkspaceSvc?.unarchiveSession) void uiWorkspaceSvc.unarchiveSession(s.id)
                      else if (workspacesSvc?.unarchiveSession) void workspacesSvc.unarchiveSession(s.id)
                    },
                  },
                  IconSvg(React, 13, ICONS.reopen),
                )
              : null,
            // Light ⋯ context menu trigger (Pin / Rename / Archive live here & right-click)
            typeof slotProps.renderFactorySlot === 'function'
              ? slotProps.renderFactorySlot('contextMenu.button', {
                  target: menuTarget,
                  label: t(locale, 'action.more'),
                  className: 'dsh-ts-row-action-btn',
                })
              : null,
          ),
          // Long-press Alt 1–9 keycap badge overlaid cleanly in-place
          altIndex !== undefined
            ? React.createElement('span', { className: 'dsh-ts-keycap', 'aria-hidden': 'true' }, String(altIndex))
            : null,
        ),
      )
    }

    const commandSearchEl = React.createElement(CommandSearchModal, {
      open: commandSearchOpen,
      locale,
      sessions: enrichedSessions,
      sectionBySessionId: partitioned.sectionBySessionId,
      workspaces: workspaceSnap.items ?? [],
      viewMode: taskState.prefs.viewMode,
      nowMs,
      ctx,
      onClose: closeCommandSearch,
      onOpenSession: openSession,
      onOpenWorkspace: handleOpenWorkspaceFromCommandSearch,
      onNewSession: () => {
        uiWorkspaceSvc?.startSession?.()
      },
      onToggleRightbar: handleToggleRightbar,
      onToggleViewMode: () => {
        handleSetViewMode(taskState.prefs.viewMode === 'status' ? 'workspace' : 'status')
      },
    })

    const additionalDirsModalEl = React.createElement(AdditionalDirsModal, {
      open: additionalDirsModalTarget !== null,
      target: additionalDirsModalTarget,
      dirs: additionalDirsModalTarget
        ? additionalDirsByWorkspace[additionalDirsModalTarget.workspaceId] ?? []
        : [],
      locale,
      fallbackPickDirectory: uiWorkspaceSvc?.pickDirectory
        ? () => uiWorkspaceSvc.pickDirectory!()
        : undefined,
      onDirsUpdated: handleAdditionalDirsUpdated,
      onClose: closeAdditionalDirsModal,
    })

    // -------------------------------------------------------------------------
    // COLLAPSED 56px RAIL RETURN (SAFE: ALL HOOKS ALREADY EXECUTED ABOVE!)
    // -------------------------------------------------------------------------
    if (!wide) {
      return React.createElement(
        React.Fragment ?? 'div',
        null,
        React.createElement(TaskSidebarRail, {
          locale,
          viewMode: taskState.prefs.viewMode,
          attentionCount,
          onExpandSidebar: slotProps.expandSidebar,
          onOpenCommandSearch: openCommandSearch,
        }),
        commandSearchEl,
        additionalDirsModalEl,
      )
    }

    const toggleProjectFilterKey = (key: string) => {
      shiftGuardRef.current?.markUserAction(Date.now())
      const next = new Set(taskState.prefs.projectFilter)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      commitPatch({ prefs: { projectFilter: [...next] } })
    }

    // Mode B upper primary scroll area: strictly Pinned + Active (待处理)
    const renderModeBUpper = (): unknown => {
      const upperPinned = partitioned.pinned
      const upperActive = partitioned.active
      const hasUpper = upperPinned.length > 0 || upperActive.length > 0

      if (!hasUpper) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'empty.status'))
      }

      const sections: unknown[] = []
      const pushUpperSection = (
        key: TaskSectionId,
        labelKey: TaskSidebarLocaleKey,
        items: readonly EnrichedSession[],
      ) => {
        if (items.length === 0) return
        sections.push(
          React.createElement(
            'div',
            { key: `sec-${key}`, className: 'dsh-ts-section', 'data-task-section': key },
            React.createElement(
              'div',
              { className: 'dsh-ts-section-head' },
              React.createElement(
                'span',
                { className: 'dsh-ts-section-head-left' },
                React.createElement('span', null, t(locale, labelKey)),
              ),
              React.createElement('span', { className: 'dsh-ts-count' }, String(items.length)),
            ),
            ...items.map((s) =>
              renderSessionRow(s, {
                section: key,
                showProjectTag: true,
                showStatusActions: key !== 'archived',
              }),
            ),
          ),
        )
      }

      pushUpperSection('pinned', 'section.pinned', upperPinned)
      pushUpperSection('active', 'section.active', upperActive)
      return sections
    }

    // Mode B bottom fixed sink dock: Working (when showWorking !== false) / Snoozed / Settled
    const renderModeBDock = (): unknown => {
      const visibleKeys = new Set<DockSectionId>(getVisibleDockSections(showWorkingDock))
      const allDockConfigs: ReadonlyArray<{
        readonly key: DockSectionId
        readonly labelKey: TaskSidebarLocaleKey
        readonly paginate?: boolean
      }> = [
        { key: 'working', labelKey: 'section.working' },
        { key: 'snoozed', labelKey: 'section.snoozed' },
        { key: 'settled', labelKey: 'section.settled', paginate: true },
      ]
      const dockConfigs = allDockConfigs.filter((cfg) => visibleKeys.has(cfg.key))

      return React.createElement(
        'div',
        {
          className: 'dsh-ts-dock',
          'data-ts-dock': 'true',
          onWheel: (e: WheelEvent) => {
            // Prevent upstream sidebar createScrollHandoff() from hijacking wheel events inside the 232px dock scroller
            e.stopPropagation()
          },
        },
        ...dockConfigs.map(({ key, labelKey, paginate }) => {
          const items = dockItemsBySection[key]
          const isEmpty = items.length === 0
          const isExpanded = !isEmpty && dockExpandedBySection[key]
          const visible = paginate ? items.slice(0, settledVisibleCount) : items
          const remaining = items.length - visible.length

          return React.createElement(
            'div',
            {
              key: `dock-${key}`,
              className: 'dsh-ts-dock-group',
              'data-task-section': key,
              'data-dock-group': key,
              'data-empty': isEmpty ? 'true' : 'false',
              'data-expanded': isExpanded ? 'true' : 'false',
            },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-dock-trigger',
                'data-dock-trigger': key,
                'data-empty': isEmpty ? 'true' : 'false',
                'aria-expanded': isExpanded ? 'true' : 'false',
                onClick: () => {
                  if (isEmpty) return
                  shiftGuardRef.current?.markUserAction(Date.now())
                  updateCollapseState((prev) => toggleDockSection(prev, key))
                },
              },
              React.createElement(
                'span',
                { className: 'dsh-ts-dock-trigger-left' },
                IconSvg(React, 11, isExpanded ? ICONS.chevronDown : ICONS.chevronRight),
                React.createElement('span', null, t(locale, labelKey)),
              ),
              React.createElement('span', { className: 'dsh-ts-count' }, String(items.length)),
            ),
            isExpanded
              ? React.createElement(
                  'div',
                  {
                    className: 'dsh-ts-dock-list',
                    'data-dock-list': key,
                  },
                  ...visible.map((s) =>
                    renderSessionRow(s, {
                      section: key,
                      showProjectTag: true,
                      showStatusActions: true,
                    }),
                  ),
                  paginate && remaining > 0
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ts-load-more',
                          onClick: () => {
                            shiftGuardRef.current?.markUserAction(Date.now())
                            setSettledVisibleCount((n) => n + SETTLED_LOAD_MORE_STEP)
                          },
                        },
                        t(locale, 'action.loadMoreSettled', { remaining }),
                      )
                    : null,
                )
              : null,
          )
        }),
      )
    }

    // Mode A (Workspace Tree) — sorted multi-dimensionally, pinnable, collapse-all & additional dirs
    const renderModeA = (): unknown => {
      const wsItems = sortedWorkspaces
      const showArchived = taskState.prefs.showArchivedInWorkspace
      const byId = new Map<string, EnrichedSession>()
      for (const s of enrichedSessions) byId.set(s.id, s)

      const ungrouped = enrichedSessions.filter(
        (s) => s.workspaceId === null && !s.blank && (showArchived || !s.archived),
      )

      if (wsItems.length === 0 && ungrouped.length === 0) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'empty.workspace'))
      }

      const allowManualDrag = wsSortBy === 'manual'
      const groups: unknown[] = []
      for (const ws of wsItems) {
        const isCollapsed = Boolean(collapseState.workspaces[ws.workspaceId])
        const isPinned = pinnedWorkspaceSet.has(ws.workspaceId)
        const isDefault = isDefaultWorkspace(ws, taskState.defaultWorkspaceId ?? null)
        const extraDirs = additionalDirsByWorkspace[ws.workspaceId] ?? []
        const rows: EnrichedSession[] = []
        for (const sid of ws.sessionIds ?? []) {
          const s = byId.get(sid)
          if (!s || s.blank) continue
          if (!showArchived && s.archived) continue
          rows.push(s)
        }
        const wsTarget = {
          kind: 'workspace',
          value: { workspaceId: ws.workspaceId, path: ws.path, title: ws.title, displayTitle: ws.title },
        }
        const wsTriggerProps = contextMenuApi?.getTriggerProps
          ? contextMenuApi.getTriggerProps(wsTarget)
          : {}

        const wsDragProps: Record<string, unknown> = allowManualDrag
          ? {
              draggable: true,
              'data-drag-over': dragOverKey === `ws:${ws.workspaceId}` ? 'true' : undefined,
              onDragStart: () => setDragState({ kind: 'workspace', id: ws.workspaceId }),
              onDragOver: (e: DragEvent) => {
                if (dragState?.kind === 'workspace') {
                  e.preventDefault()
                  setDragOverKey(`ws:${ws.workspaceId}`)
                }
              },
              onDragLeave: () => {
                if (dragOverKey === `ws:${ws.workspaceId}`) setDragOverKey(null)
              },
              onDrop: (e: DragEvent) => {
                e.preventDefault()
                setDragOverKey(null)
                if (
                  dragState?.kind === 'workspace' &&
                  dragState.id !== ws.workspaceId &&
                  workspacesSvc?.insertBefore
                ) {
                  void workspacesSvc.insertBefore(dragState.id, ws.workspaceId)
                }
                setDragState(null)
              },
              onDragEnd: () => {
                setDragState(null)
                setDragOverKey(null)
              },
            }
          : { draggable: false }

        groups.push(
          React.createElement(
            'div',
            {
              key: `ws-${ws.workspaceId}`,
              className: 'dsh-ts-ws-group',
              'data-ws-group': ws.workspaceId,
            },
            React.createElement(
              'div',
              {
                className: 'dsh-ts-ws-header',
                role: 'treeitem',
                'aria-expanded': isCollapsed ? 'false' : 'true',
                'data-row-key': `workspace:${ws.workspaceId}`,
                'data-ws-id': ws.workspaceId,
                'data-ws-pinned': isPinned ? 'true' : undefined,
                'data-ws-default': isDefault ? 'true' : undefined,
                ...wsTriggerProps,
                ...wsDragProps,
                onClick: () =>
                  updateCollapseState((prev) => ({
                    ...prev,
                    workspaces: {
                      ...prev.workspaces,
                      [ws.workspaceId]: !prev.workspaces[ws.workspaceId],
                    },
                  })),
              },
              IconSvg(React, 11, isCollapsed ? ICONS.chevronRight : ICONS.chevronDown),
              isPinned
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-pin-micro',
                      'data-ws-pinned-indicator': ws.workspaceId,
                      title: t(locale, 'action.unpinWorkspace'),
                      'aria-label': t(locale, 'action.unpinWorkspace'),
                      onClick: (e: MouseEvent) => {
                        e.stopPropagation()
                        handleToggleWorkspacePin(ws.workspaceId)
                      },
                    },
                    IconSvg(React, 11, ICONS.pin),
                  )
                : IconSvg(React, 13, ICONS.folder),
              React.createElement(
                'span',
                { className: 'dsh-ts-ws-title-group' },
                React.createElement('span', { className: 'dsh-ts-ws-name', title: ws.path }, ws.title),
                extraDirs.length > 0
                  ? React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ts-ws-extra-badge',
                        'data-ws-extra-badge': ws.workspaceId,
                        'data-ws-extra-count': String(extraDirs.length),
                        title: `${t(locale, 'additionalDirs.badgeTitle')}:\n${extraDirs.join('\n')}`,
                        'aria-label': t(locale, 'additionalDirs.badgeAria', {
                          title: ws.title,
                          count: extraDirs.length,
                        }),
                        onClick: (e: MouseEvent) => {
                          e.stopPropagation()
                          openAdditionalDirsModal({
                            workspaceId: ws.workspaceId,
                            path: ws.path,
                            title: ws.title,
                          })
                        },
                      },
                      `+${extraDirs.length}`,
                    )
                  : null,
              ),
              React.createElement('span', { className: 'dsh-ts-count' }, String(rows.length)),
              React.createElement(
                'div',
                {
                  className: 'dsh-ts-ws-actions',
                  onClick: (e: MouseEvent) => e.stopPropagation(),
                },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    title: t(locale, 'header.newSession'),
                    'aria-label': t(locale, 'header.newSession'),
                    onClick: () => uiWorkspaceSvc?.startSession?.(ws.workspaceId),
                  },
                  IconSvg(React, 13, ICONS.plus),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    'data-ws-pin-toggle': ws.workspaceId,
                    'data-pinned': isPinned ? 'true' : 'false',
                    disabled: readOnly,
                    title: isPinned ? t(locale, 'action.unpinWorkspace') : t(locale, 'action.pinWorkspace'),
                    'aria-label': isPinned ? t(locale, 'action.unpinWorkspace') : t(locale, 'action.pinWorkspace'),
                    onClick: () => handleToggleWorkspacePin(ws.workspaceId),
                  },
                  IconSvg(React, 12, ICONS.pin),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    title: t(locale, 'action.renameWorkspace'),
                    'aria-label': t(locale, 'action.renameWorkspace'),
                    onClick: () => void handleRenameWorkspace(ws),
                  },
                  IconSvg(React, 12, ICONS.pencil),
                ),
                typeof slotProps.renderFactorySlot === 'function'
                  ? slotProps.renderFactorySlot('contextMenu.button', {
                      target: wsTarget,
                      label: t(locale, 'action.more'),
                      className: 'dsh-ts-row-action-btn',
                    })
                  : null,
              ),
            ),
            !isCollapsed
              ? React.createElement(
                  'div',
                  { className: 'dsh-ts-ws-children' },
                  ...rows.map((s) =>
                    renderSessionRow(s, {
                      section: s.archived ? 'archived' : s.pinned ? 'pinned' : 'active',
                      showProjectTag: false,
                      draggableWorkspaceId: ws.workspaceId,
                      showStatusActions: false,
                    }),
                  ),
                )
              : null,
          ),
        )
      }

      if (ungrouped.length > 0) {
        groups.push(
          React.createElement(
            'div',
            { key: 'ws-ungrouped', className: 'dsh-ts-section' },
            React.createElement(
              'div',
              { className: 'dsh-ts-section-head' },
              React.createElement('span', null, t(locale, 'section.ungrouped')),
              React.createElement('span', { className: 'dsh-ts-count' }, String(ungrouped.length)),
            ),
            ...ungrouped.map((s) =>
              renderSessionRow(s, {
                section: s.archived ? 'archived' : s.pinned ? 'pinned' : 'active',
                showProjectTag: false,
                showStatusActions: false,
              }),
            ),
          ),
        )
      }

      return groups
    }

    const snoozeTargetSession = snoozeMenu
      ? enrichedSessions.find((s) => s.id === snoozeMenu.sessionId) ?? null
      : null
    const snoozeTargetIsSnoozed = Boolean(
      snoozeTargetSession && effectiveMeta[snoozeTargetSession.id]?.snoozedUntil,
    )

    const filteredProjectChoices = projectChoices.filter((p) => {
      const q = filterSearch.trim().toLowerCase()
      return !q || p.label.toLowerCase().includes(q)
    })

    const hoverSession = hoverCard
      ? enrichedSessions.find((s) => s.id === hoverCard.sessionId) ?? null
      : null

    const showSubToolbar = taskState.prefs.viewMode === 'status'
    const showWorkspaceSubToolbar = taskState.prefs.viewMode === 'workspace'
    const sortTooltip =
      sortDirection === 'desc' ? t(locale, 'sort.tooltipDesc') : t(locale, 'sort.tooltipAsc')
    const sortLabel =
      sortDirection === 'desc' ? t(locale, 'sort.newest') : t(locale, 'sort.oldest')

    const wsSortTriggerLabelKey: TaskSidebarLocaleKey =
      wsSortBy === 'name'
        ? 'workspace.sortName'
        : wsSortBy === 'created'
          ? 'workspace.sortCreated'
          : wsSortBy === 'manual'
            ? 'workspace.sortManual'
            : 'workspace.sortNoneShort'
    const wsSortFullLabelKey: TaskSidebarLocaleKey =
      wsSortBy === 'name'
        ? 'workspace.sortName'
        : wsSortBy === 'created'
          ? 'workspace.sortCreated'
          : wsSortBy === 'manual'
            ? 'workspace.sortManual'
            : 'workspace.sortNone'
    const wsSortDirectionTooltip =
      wsSortBy === 'manual'
        ? t(locale, 'workspace.sortDirectionManual')
        : wsSortDirection === 'desc'
          ? t(locale, 'workspace.sortDirectionDesc')
          : t(locale, 'workspace.sortDirectionAsc')
    const wsSortDirectionShortLabel =
      wsSortDirection === 'desc'
        ? t(locale, 'workspace.sortDirectionDescShort')
        : t(locale, 'workspace.sortDirectionAscShort')
    const collapseAllLabel = anyWorkspaceExpanded
      ? t(locale, 'workspace.collapseAll')
      : t(locale, 'workspace.expandAll')
    const collapseAllTooltip = anyWorkspaceExpanded
      ? t(locale, 'workspace.collapseAllTooltip')
      : t(locale, 'workspace.expandAllTooltip')

    const sweepHintText =
      sweepState?.active && (sweepState.moved || sweepState.visitedIds.length > 1)
        ? t(
            locale,
            sweepState.action === 'settle'
              ? 'sweep.settleCount'
              : sweepState.action === 'reopen'
                ? 'sweep.reopenCount'
                : 'sweep.wakeCount',
            { count: sweepState.visitedIds.length },
          )
        : null

    return React.createElement(
      'div',
      {
        ref: rootElRef,
        className: 'dsh-ts-root',
        'data-task-sidebar': 'true',
        'data-view-mode': taskState.prefs.viewMode,
        'data-sort-direction': sortDirection,
      },
      // Header bar: "工作区" + immediately adjacent 2-segment mode toggle
      React.createElement(
        'div',
        { className: 'dsh-ts-header', 'data-sidebar-workspace-header': '' },
        React.createElement(
          'div',
          { className: 'dsh-ts-header-left' },
          React.createElement('span', { className: 'dsh-ts-title' }, t(locale, 'header.title')),
          React.createElement(
            'div',
            {
              className: 'dsh-ts-mode-switch',
              role: 'radiogroup',
              'aria-label': t(locale, 'header.modeGroupLabel'),
            },
            React.createElement(
              'button',
              {
                type: 'button',
                role: 'radio',
                className: 'dsh-ts-mode-btn',
                'aria-checked': taskState.prefs.viewMode === 'workspace' ? 'true' : 'false',
                title: t(locale, 'header.modeWorkspace'),
                'aria-label': t(locale, 'header.modeWorkspace'),
                onClick: () => handleSetViewMode('workspace'),
              },
              IconSvg(React, 13, ICONS.folder),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                role: 'radio',
                className: 'dsh-ts-mode-btn',
                'aria-checked': taskState.prefs.viewMode === 'status' ? 'true' : 'false',
                title: t(locale, 'header.modeStatus'),
                'aria-label': t(locale, 'header.modeStatus'),
                onClick: () => handleSetViewMode('status'),
              },
              IconSvg(React, 13, ICONS.inbox),
            ),
          ),
        ),
        React.createElement(
          'div',
          { className: 'dsh-ts-header-actions' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-ts-icon-btn',
              'data-active': commandSearchOpen ? 'true' : undefined,
              'data-command-search-trigger': 'true',
              title: t(locale, 'header.search'),
              'aria-label': t(locale, 'header.search'),
              onClick: () => {
                openCommandSearch()
              },
            },
            IconSvg(React, 14, ICONS.search),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-ts-icon-btn',
              'data-active': optionsMenuOpen ? 'true' : undefined,
              title: t(locale, 'header.options'),
              'aria-label': t(locale, 'header.options'),
              onClick: () => {
                clearHoverCard()
                setOptionsMenuOpen((v) => !v)
              },
            },
            IconSvg(React, 14, ICONS.sliders),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-ts-icon-btn',
              title: t(locale, 'header.addWorkspace'),
              'aria-label': t(locale, 'header.addWorkspace'),
              onClick: () => void handleAddWorkspace(),
            },
            IconSvg(React, 14, ICONS.plus),
          ),
        ),
      ),

      // Mode B sub-toolbar: left Project Filter Pill + right Sort Direction button (#1)
      showSubToolbar
        ? React.createElement(
            'div',
            { className: 'dsh-ts-toolbar-sub', 'data-task-subtoolbar': 'true' },
            React.createElement(
              'div',
              { className: 'dsh-ts-toolbar-sub-left' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-filter-pill',
                  'data-filtered': filterSet.size > 0 ? 'true' : undefined,
                  onClick: () => {
                    clearHoverCard()
                    setFilterMenuOpen((v) => !v)
                  },
                },
                IconSvg(React, 11.5, ICONS.filter),
                React.createElement('span', { className: 'dsh-ts-filter-pill-text' }, filterLabel),
              ),
              filterSet.size > 0
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-filter-clear',
                      onClick: () => {
                        shiftGuardRef.current?.markUserAction(Date.now())
                        commitPatch({ prefs: { projectFilter: [] } })
                      },
                    },
                    t(locale, 'filter.clearAll'),
                  )
                : null,
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-sort-btn',
                'data-sort-toggle': 'true',
                'data-sort-direction': sortDirection,
                title: sortTooltip,
                'aria-label': sortTooltip,
                onClick: handleToggleSortDirection,
              },
              IconSvg(React, 12, sortDirection === 'desc' ? ICONS.sortDesc : ICONS.sortAsc),
              React.createElement('span', null, sortLabel),
            ),
          )
        : null,

      // Mode A sub-toolbar: workspace sort selector + direction toggle + one-click collapse/expand all
      showWorkspaceSubToolbar
        ? React.createElement(
            'div',
            { className: 'dsh-ts-toolbar-sub', 'data-ws-subtoolbar': 'true' },
            React.createElement(
              'div',
              { className: 'dsh-ts-toolbar-sub-left' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-filter-pill',
                  'data-ws-sort-trigger': 'true',
                  'data-ws-sort-by': wsSortBy,
                  disabled: readOnly,
                  title: `${t(locale, 'workspace.sortTitle')}: ${t(locale, wsSortFullLabelKey)}`,
                  'aria-label': `${t(locale, 'workspace.sortTitle')}: ${t(locale, wsSortFullLabelKey)}`,
                  'aria-haspopup': 'menu',
                  'aria-expanded': wsSortMenuOpen ? 'true' : 'false',
                  onClick: () => {
                    clearHoverCard()
                    setWsSortMenuOpen((v) => !v)
                  },
                },
                React.createElement('span', { className: 'dsh-ts-filter-pill-text' }, t(locale, wsSortTriggerLabelKey)),
                IconSvg(React, 10.5, ICONS.chevronDown),
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-sort-btn',
                  'data-ws-sort-direction-toggle': 'true',
                  'data-ws-sort-direction': wsSortDirection,
                  disabled: readOnly || wsSortBy === 'manual',
                  title: wsSortDirectionTooltip,
                  'aria-label': wsSortDirectionTooltip,
                  onClick: handleToggleWorkspaceSortDirection,
                },
                IconSvg(React, 12, wsSortDirection === 'desc' ? ICONS.sortDesc : ICONS.sortAsc),
                wsSortBy === 'manual'
                  ? null
                  : React.createElement('span', null, wsSortDirectionShortLabel),
              ),
            ),
            React.createElement(
              'div',
              { className: 'dsh-ts-toolbar-sub-right' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-icon-btn',
                  'data-ws-collapse-all-toggle': 'true',
                  'data-all-collapsed': anyWorkspaceExpanded ? 'false' : 'true',
                  disabled: sortedWorkspaces.length === 0,
                  title: collapseAllTooltip,
                  'aria-label': collapseAllLabel,
                  onClick: handleToggleCollapseAllWorkspaces,
                },
                IconSvg(React, 13, anyWorkspaceExpanded ? ICONS.chevronsUp : ICONS.chevronsDown),
              ),
            ),
          )
        : null,

      // Read-only fallback notice
      readOnly
        ? React.createElement('div', { className: 'dsh-ts-readonly-banner' }, t(locale, 'header.readonlyHint'))
        : null,

      // Sync retry / rollback error banner
      !readOnly && syncStatus.phase === 'retrying'
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-sync-banner',
              'data-sync-phase': 'retrying',
              role: 'status',
              'aria-live': 'polite',
            },
            React.createElement(
              'span',
              null,
              t(locale, 'sync.retrying', {
                attempt: syncStatus.attempt,
                max: syncStatus.maxAttempts,
              }),
            ),
          )
        : null,

      !readOnly && syncStatus.phase === 'error'
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-sync-banner',
              'data-sync-phase': 'error',
              role: 'alert',
            },
            React.createElement(
              'span',
              { style: { flex: '1 1 auto' } },
              t(
                locale,
                syncStatus.reason === 'conflict-exhausted'
                  ? 'sync.conflictExhausted'
                  : 'sync.failed',
              ),
            ),
            React.createElement(
              'span',
              { className: 'dsh-ts-sync-actions' },
              syncStatus.lastFailedPatch
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-sync-action',
                      onClick: () => void syncControllerRef.current?.retryLastFailed(),
                    },
                    t(locale, 'sync.retry'),
                  )
                : null,
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-sync-action',
                  onClick: () => syncControllerRef.current?.dismissError(),
                },
                t(locale, 'sync.dismiss'),
              ),
            ),
          )
        : null,

      // Scrollable list area bound to DSH section scroller + FLIP/ShiftGuard ref
      React.createElement(
        'div',
        {
          ref: bindListRef,
          className: 'dsh-ts-list',
          role: 'tree',
          'data-sidebar-list-area': '',
          onScroll: () => {
            clearHoverCard()
            const el = listElRef.current
            if (el && el.scrollTop <= 2 && releasePaddingRef.current > 0) {
              releasePaddingRef.current = 0
              el.style.paddingBottom = ''
            }
          },
          onMouseLeave: () => {
            clearHoverCard()
            const el = listElRef.current
            if (el && releasePaddingRef.current > 0) {
              releasePaddingRef.current = 0
              el.style.paddingBottom = ''
            }
          },
        },
        taskState.prefs.viewMode === 'status'
          ? renderModeBUpper()
          : renderModeA(),
      ),

      // T3 bottom fixed 3-row sink dock (Mode B only; sits strictly above host Footer)
      taskState.prefs.viewMode === 'status' ? renderModeBDock() : null,

      // Inline Footer Slot: Drag-to-Settle Sweep Hint OR Aggregated 5s Undo Bar (never occludes rows!)
      sweepHintText
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-footer-bar',
              'data-kind': 'sweep',
              role: 'status',
              'aria-live': 'polite',
            },
            React.createElement('span', { className: 'dsh-ts-footer-text' }, sweepHintText),
          )
        : undoBatch
          ? React.createElement(
              'div',
              {
                key: `undo-${undoBatch.createdAt}-${undoBatch.entries.length}`,
                className: 'dsh-ts-footer-bar',
                'data-kind': 'undo',
                'data-undo-count': String(undoBatch.entries.length),
                role: 'status',
                'aria-live': 'polite',
              },
              React.createElement(
                'span',
                { className: 'dsh-ts-footer-text' },
                formatUndoBatchMessage(undoBatch, locale),
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ts-footer-undo-btn',
                  'data-undo-trigger': 'true',
                  onClick: triggerUndo,
                },
                t(locale, 'undo.button'),
              ),
              React.createElement('span', {
                className: 'dsh-ts-footer-progress',
                'aria-hidden': 'true',
              }),
            )
          : null,

      // Mode A workspace sort popover
      wsSortMenuOpen
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-popover',
              'data-dsh-ts-popover': 'true',
              'data-ws-sort-menu': 'true',
              style: { top: '72px', left: '12px', minWidth: '196px' },
            },
            React.createElement('div', { className: 'dsh-ts-popover-title' }, t(locale, 'workspace.sortTitle')),
            ...(
              [
                ['none', 'workspace.sortNone'],
                ['name', 'workspace.sortName'],
                ['created', 'workspace.sortCreated'],
                ['manual', 'workspace.sortManual'],
              ] as ReadonlyArray<readonly [WorkspaceSortBy, TaskSidebarLocaleKey]>
            ).map(([optionId, labelKey]) =>
              React.createElement(
                'button',
                {
                  key: optionId,
                  type: 'button',
                  className: 'dsh-ts-popover-item',
                  'data-ws-sort-option': optionId,
                  onClick: () => handleSetWorkspaceSortBy(optionId),
                },
                React.createElement('span', null, t(locale, labelKey)),
                React.createElement('span', null, wsSortBy === optionId ? '✓' : ''),
              ),
            ),
          )
        : null,

      // View options popover
      optionsMenuOpen
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-popover',
              'data-dsh-ts-popover': 'true',
              style: { top: '44px', left: '16px' },
            },
            React.createElement('div', { className: 'dsh-ts-popover-title' }, t(locale, 'header.options')),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-popover-item',
                onClick: () => commitPatch({ prefs: { showWorking: !taskState.prefs.showWorking } }),
              },
              React.createElement('span', null, t(locale, 'action.showWorking')),
              React.createElement('span', null, taskState.prefs.showWorking ? '✓' : ''),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-popover-item',
                onClick: () => commitPatch({ prefs: { autoNext: !taskState.prefs.autoNext } }),
              },
              React.createElement('span', null, t(locale, 'action.autoNext')),
              React.createElement('span', null, taskState.prefs.autoNext ? '✓' : ''),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-popover-item',
                onClick: () =>
                  commitPatch({
                    prefs: { showArchivedInWorkspace: !taskState.prefs.showArchivedInWorkspace },
                  }),
              },
              React.createElement('span', null, t(locale, 'action.showArchived')),
              React.createElement('span', null, taskState.prefs.showArchivedInWorkspace ? '✓' : ''),
            ),
          )
        : null,

      // Project filter popover
      filterMenuOpen
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-popover',
              'data-dsh-ts-popover': 'true',
              style: { top: '72px', left: '12px', width: '240px' },
            },
            React.createElement('input', {
              type: 'text',
              className: 'dsh-ts-filter-search',
              value: filterSearch,
              placeholder: t(locale, 'filter.searchPlaceholder'),
              onChange: (e: Event) => setFilterSearch((e.target as HTMLInputElement).value),
            }),
            React.createElement(
              'div',
              { className: 'dsh-ts-filter-list' },
              filteredProjectChoices.length === 0
                ? React.createElement('div', { className: 'dsh-ts-empty', style: { padding: '8px' } }, t(locale, 'filter.empty'))
                : filteredProjectChoices.map((proj) =>
                    React.createElement(
                      'div',
                      {
                        key: proj.key,
                        className: 'dsh-ts-filter-row',
                        onClick: () => toggleProjectFilterKey(proj.key),
                      },
                      React.createElement('input', {
                        type: 'checkbox',
                        checked: filterSet.has(proj.key),
                        readOnly: true,
                      }),
                      React.createElement(
                        'span',
                        { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        proj.label,
                      ),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ts-filter-only',
                          onClick: (e: MouseEvent) => {
                            e.stopPropagation()
                            shiftGuardRef.current?.markUserAction(Date.now())
                            commitPatch({ prefs: { projectFilter: [proj.key] } })
                            setFilterMenuOpen(false)
                          },
                        },
                        t(locale, 'filter.onlyThis'),
                      ),
                    ),
                  ),
            ),
            filterSet.size > 0
              ? React.createElement(
                  React.Fragment ?? 'div',
                  null,
                  React.createElement('div', { className: 'dsh-ts-popover-sep' }),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-popover-item',
                      onClick: () => {
                        shiftGuardRef.current?.markUserAction(Date.now())
                        commitPatch({ prefs: { projectFilter: [] } })
                        setFilterMenuOpen(false)
                      },
                    },
                    t(locale, 'filter.clearAll'),
                  ),
                )
              : null,
          )
        : null,

      // Snooze presets popover (6 presets + "Wake now" when already snoozed)
      snoozeMenu && snoozeTargetSession
        ? React.createElement(
            'div',
            {
              className: 'dsh-ts-popover',
              'data-dsh-ts-popover': 'true',
              style: {
                left: `${Math.max(8, snoozeMenu.anchor.x)}px`,
                top: `${Math.max(8, Math.min(snoozeMenu.anchor.y, (typeof window !== 'undefined' ? window.innerHeight : 700) - 290))}px`,
              },
            },
            snoozeTargetIsSnoozed
              ? React.createElement(
                  React.Fragment ?? 'div',
                  null,
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-popover-item',
                      style: { fontWeight: 500 },
                      onClick: () => applyBatchWake([snoozeTargetSession]),
                    },
                    t(locale, 'action.wakeNow'),
                  ),
                  React.createElement('div', { className: 'dsh-ts-popover-sep' }),
                )
              : null,
            React.createElement('div', { className: 'dsh-ts-popover-title' }, t(locale, 'snooze.title')),
            ...(
              [
                ['3h', 'snooze.3h'],
                ['tonight', 'snooze.tonight'],
                ['tomorrow-morning', 'snooze.tomorrowMorning'],
                ['next-monday', 'snooze.nextMonday'],
                ['inf', 'snooze.inf'],
              ] as ReadonlyArray<readonly [SnoozePresetId, TaskSidebarLocaleKey]>
            ).map(([presetId, labelKey]) =>
              React.createElement(
                'button',
                {
                  key: presetId,
                  type: 'button',
                  className: 'dsh-ts-popover-item',
                  onClick: () =>
                    handleSnoozeUntil(snoozeTargetSession, computeSnoozePreset(presetId, new Date())),
                },
                React.createElement('span', null, t(locale, labelKey)),
              ),
            ),
            React.createElement('div', { className: 'dsh-ts-popover-sep' }),
            React.createElement('div', { className: 'dsh-ts-popover-title' }, t(locale, 'snooze.custom')),
            React.createElement(
              'div',
              { className: 'dsh-ts-custom-dt' },
              React.createElement('input', {
                type: 'datetime-local',
                value: customDt,
                onChange: (e: Event) => setCustomDt((e.target as HTMLInputElement).value),
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    const parsed = Date.parse(customDt)
                    if (Number.isFinite(parsed) && parsed > Date.now()) {
                      handleSnoozeUntil(snoozeTargetSession, new Date(parsed).toISOString())
                    }
                  },
                },
                t(locale, 'snooze.customApply'),
              ),
            ),
          )
        : null,

      // 350ms delayed Hover Detail Card (Portaled to document.body, pure React.createElement)
      hoverCard && hoverSession && !commandSearchOpen && !snoozeMenu && !filterMenuOpen && !optionsMenuOpen && !sweepState?.active && !renaming
        ? React.createElement(SessionHoverCard, {
            session: hoverSession,
            meta: effectiveMeta[hoverSession.id],
            statusLabel: statusTooltipOf(hoverSession, Boolean(wokeIds[hoverSession.id])),
            anchor: hoverCard.anchor,
            locale,
            gitHead: gitHeadsByCwd[hoverSession.cwd || hoverSession.workspacePath || ''] ?? null,
          })
        : null,

      // Kettu + T3 centered Cmd/Ctrl+K Command Search overlay (Portaled to document.body)
      commandSearchEl,

      // Mode A Manage Additional Folders modal (Portaled to document.body)
      additionalDirsModalEl,
    )
  }
}

export function apply(ctx: TaskSidebarClientContext): void {
  const registerLocales = () => {
    const cleanups: Array<() => void> = []
    if (ctx.locale && typeof ctx.locale.register === 'function') {
      const cZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...TASK_SIDEBAR_MESSAGES.zh })
      const cEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...TASK_SIDEBAR_MESSAGES.en })
      if (typeof cZh === 'function') cleanups.push(cZh)
      if (typeof cEn === 'function') cleanups.push(cEn)
    }
    return () => {
      for (const fn of cleanups) fn()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-task-sidebar:locales')
  } else {
    registerLocales()
  }

  const stateBus = createTaskSidebarClientBus()
  const TaskSidebarBrowser = createTaskSidebarComponent(ctx, stateBus)

  ctx.slots.inject('sidebar.workspaces', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspaces',
        priority: SIDEBAR_SLOT_PRIORITY,
      },
      TaskSidebarBrowser,
    ),
  )

  const SidebarNavSettingsSection = createSidebarNavSettingsSection(ctx, stateBus)

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SIDEBAR_NAV_SETTINGS_SECTION_ID,
        order: SIDEBAR_NAV_SETTINGS_ORDER,
        label: () => t(detectActiveLocale(ctx.locale), 'navSettings.nav'),
      },
      SidebarNavSettingsSection,
    ),
  )

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: SIDEBAR_NAV_SETTINGS_SECTION_ID,
      },
      SidebarNavSectionIcon,
    ),
  )

  // Register Mode A workspace context menu actions (Pin/Unpin + Manage Additional Folders)
  const mountWorkspaceContextMenus = (targetCtx: TaskSidebarClientContext): void => {
    const cm =
      safeGetService<ContextMenusServiceLike>(targetCtx, 'contextMenus')
      ?? safeGetService<ContextMenusServiceLike>(ctx, 'contextMenus')
    if (!cm || typeof cm.register !== 'function') return
    const registerAll = () => {
      const offPin = cm.register!({
        id: 'dsh-sora.workspace.pin',
        target: 'workspace',
        order: 120,
        resolve: (val) => {
          const wsId = typeof val?.workspaceId === 'string' ? val.workspaceId : ''
          if (!wsId || stateBus.isReadOnly()) return []
          const loc = detectActiveLocale(ctx.locale)
          const isPinned = (stateBus.getState().prefs.pinnedWorkspaceIds ?? []).includes(wsId)
          return [
            {
              id: 'toggle-pin',
              label: isPinned ? t(loc, 'action.unpinWorkspace') : t(loc, 'action.pinWorkspace'),
              run: () => {
                stateBus.toggleWorkspacePin(wsId)
              },
            },
          ]
        },
      })
      const offAdditionalDirs = cm.register!({
        id: 'dsh-sora.workspace.additionalDirs',
        target: 'workspace',
        order: 150,
        resolve: (val) => {
          const wsId = typeof val?.workspaceId === 'string' ? val.workspaceId : ''
          const wsPath = typeof val?.path === 'string' ? val.path : ''
          const wsTitle =
            typeof val?.displayTitle === 'string' && val.displayTitle.trim()
              ? val.displayTitle.trim()
              : typeof val?.title === 'string' && val.title.trim()
                ? val.title.trim()
                : wsId
          if (!wsId) return []
          const loc = detectActiveLocale(ctx.locale)
          return [
            {
              id: 'manage-additional-dirs',
              label: t(loc, 'additionalDirs.menuItem'),
              run: () => {
                stateBus.openAdditionalDirsModal({
                  workspaceId: wsId,
                  path: wsPath,
                  title: wsTitle,
                })
              },
            },
          ]
        },
      })
      return () => {
        try {
          offPin?.()
        } catch {
          // ignore
        }
        try {
          offAdditionalDirs?.()
        } catch {
          // ignore
        }
      }
    }
    if (typeof targetCtx.effect === 'function') {
      targetCtx.effect(registerAll, 'dsh-sora-task-sidebar:workspace-context-menus')
    } else {
      registerAll()
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['contextMenus'], (cmCtx) => {
      mountWorkspaceContextMenus(cmCtx)
    })
  } else {
    mountWorkspaceContextMenus(ctx)
  }

  // Topbar 4-panel button group (`conversation.session.header.utilities`)
  registerHeaderPanelButtons(ctx)

  // Milestone 2 Pillar C1: Global read-only Fleet Overview page (`main` + `sidebar.panellist`)
  registerFleetOverview(ctx)
}

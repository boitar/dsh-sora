/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-task-sidebar`.
 *
 * Registers at `priority: -10` on `kind: 'single'` slot `sidebar.workspaces`
 * (without re-declaring native child slots) so disabling this plugin restores
 * the official `WorkspaceBrowser` (`priority: 0`) untouched.
 *
 * @module @dsh-mygo/dsh-task-sidebar/client
 */

import {
  SETTLED_PAGE_SIZE,
  UNGROUPED_PROJECT_KEY,
  applyStatePatch,
  buildPinClearPatch,
  canSnoozeOrSettle,
  computeSnoozePreset,
  createDefaultState,
  hasPersistentContinuationError,
  isAttention,
  isPendingInteraction,
  mergePendingPatches,
  normalizeTaskState,
  pickAutoNextSessionId,
  sectionOf,
  shouldMarkReadOnTransition,
  sortActiveSessions,
  sortSettledSessions,
  sortSnoozedSessions,
  type PendingInteractionKind,
  type SessionEvalInput,
  type SnoozePresetId,
  type TaskSectionId,
  type TaskSessionMeta,
  type TaskSessionMetaPatch,
  type TaskSidebarPatchPayload,
  type TaskSidebarState,
  type ViewMode,
} from '../core/rules.ts'
import {
  TASK_SIDEBAR_MESSAGES,
  resolveLocale,
  t,
  type SupportedLocale,
  type TaskSidebarLocaleKey,
} from './locales.ts'
import { TASK_SIDEBAR_CSS, TASK_SIDEBAR_STYLE_ID } from './styles.ts'
import {
  BACKOFF_DELAYS_MS,
  IMMEDIATE_CONFLICT_RETRIES,
  TaskSidebarSyncController,
  type TaskSidebarSyncStatus,
} from './sync-controller.ts'
import {
  SIDEBAR_NAV_SETTINGS_ORDER,
  SIDEBAR_NAV_SETTINGS_SECTION_ID,
  SidebarNavSectionIcon,
  createSidebarNavSettingsSection,
  movePanelInOrder,
  resolveSidebarPanelPrefsService,
  sortSidebarPanels,
  type SidebarPanelEntry,
  type SidebarPanelPrefsService,
  type SidebarPanelPrefsSnapshot,
} from './sidebar-nav-settings.ts'

export { TASK_SIDEBAR_MESSAGES, resolveLocale, t } from './locales.ts'
export {
  SIDEBAR_NAV_SETTINGS_ORDER,
  SIDEBAR_NAV_SETTINGS_SECTION_ID,
  SidebarNavSectionIcon,
  createSidebarNavSettingsSection,
  movePanelInOrder,
  resolveSidebarPanelPrefsService,
  sortSidebarPanels,
  type SidebarPanelEntry,
  type SidebarPanelPrefsService,
  type SidebarPanelPrefsSnapshot,
} from './sidebar-nav-settings.ts'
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
export * from '../core/rules.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshMyGoTaskSidebar'
export const API_STATE_URL = './api/dsh-mygo/task-sidebar/state'
export const SIDEBAR_SLOT_PRIORITY = -10
export const UNDO_TOAST_MS = 5000
export const SEARCH_DEBOUNCE_MS = 150

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  Component?: new (props: Record<string, unknown>) => {
    props: Record<string, unknown>
    state: Record<string, unknown>
    render(): unknown
  }
  Fragment?: unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(init: T): { current: T }
  useSyncExternalStore?<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

interface SessionSummaryLike {
  readonly id: string
  readonly title?: string
  readonly displayTitle?: string
  readonly cwd?: string
  readonly parentId?: string
  readonly origin?: string
  readonly running?: boolean
  readonly retainedBy?: Readonly<Record<string, number>>
  readonly blank?: boolean
  readonly updatedAt?: number
}

interface SessionListStateLike {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummaryLike>>
  readonly phase?: string
  readonly projectionsBySession?: Readonly<Record<string, unknown>>
}

interface SessionStatusLike {
  readonly running?: boolean
  readonly pendingInteraction?: { readonly kind?: string } | null
  readonly completionUnread?: boolean
}

interface WorkspaceViewLike {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt?: string
  readonly updatedAt?: string
}

interface WorkspaceSnapshotLike {
  readonly items: readonly WorkspaceViewLike[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
  readonly state?: string
  readonly phase?: string
}

interface SessionsServiceLike {
  refresh?(): Promise<void>
  search?(query: string, signal?: AbortSignal): Promise<{ ok?: boolean; value?: { items?: Array<{ sessionId: string; snippet?: string }>; hasMore?: boolean }; items?: Array<{ sessionId: string; snippet?: string }> }>
}

interface WorkspacesServiceLike {
  create?(input: { path: string }): Promise<unknown>
  rename?(workspaceId: string, title: string): Promise<unknown>
  delete?(workspaceId: string): Promise<unknown>
  insertBefore?(workspaceId: string, beforeWorkspaceId?: string): Promise<unknown>
  insertSessionBefore?(workspaceId: string, sessionId: string, beforeSessionId?: string): Promise<unknown>
  archiveSession?(sessionId: string, opts?: { stopActivity?: boolean }): Promise<unknown>
  unarchiveSession?(sessionId: string): Promise<unknown>
  pinSession?(sessionId: string): Promise<unknown>
  unpinSession?(sessionId: string): Promise<unknown>
}

interface UiWorkspaceServiceLike {
  openSession?(sessionId: string): unknown
  startSession?(workspaceId?: string, opts?: unknown): unknown
  archiveSession?(sessionId: string, opts?: unknown): Promise<unknown>
  unarchiveSession?(sessionId: string): Promise<unknown>
  pinSession?(sessionId: string): Promise<unknown>
  unpinSession?(sessionId: string): Promise<unknown>
  pickDirectory?(): Promise<string | { path?: string } | null | undefined>
}

interface RemoteServiceLike {
  $on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
}

interface ObservableSourceLike {
  subscribe?(fn: () => void): (() => void) | void
  getSnapshot?(): unknown
}

interface KeyedObservableSourceLike {
  subscribe?(key: string, fn: () => void): (() => void) | void
  getSnapshot?(key: string): unknown
}

interface StoredSlotEntryLike {
  readonly component?: unknown
  readonly inject?: (() => Record<string, unknown>) | Record<string, unknown>
  readonly locale?: string
  readonly options?: {
    readonly id?: string
    readonly order?: number
    readonly inject?: (() => Record<string, unknown>) | Record<string, unknown>
    readonly locale?: string
  }
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
  entriesOfSlot?(key: string): readonly StoredSlotEntryLike[]
  entries?(key: string): readonly StoredSlotEntryLike[]
  subscribe?(key: string, fn: () => void): () => void
}

interface LocaleServiceLike {
  register?(ns: string, lang: string, dict: Record<string, string>): (() => void) | void
  bind?(ns: string): (key: string, ...args: unknown[]) => string
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

export interface TaskSidebarClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly sessions?: SessionsServiceLike
  readonly workspaces?: WorkspacesServiceLike
  readonly uiWorkspace?: UiWorkspaceServiceLike
  readonly remote?: RemoteServiceLike
}

interface SlotPropsLike {
  readonly wide?: boolean
  readonly expandSidebar?: () => void
  readonly useSectionScroller?: () => { readonly bindScrollerRef?: (el: HTMLElement | null) => void }
  readonly useSessions?: <T>(selector: (s: SessionListStateLike) => T) => T
  readonly useSessionStatus?: <T>(selector: (m: ReadonlyMap<string, SessionStatusLike>) => T) => T
  readonly useWorkspaces?: <T>(selector: (w: WorkspaceSnapshotLike) => T) => T
  readonly usePanelInfo?: <T>(selector: (p: { readonly activePanelId: string | null }) => T) => T
  readonly useContextMenu?: () => {
    readonly getTriggerProps?: (target: unknown, handlers?: Record<string, unknown>) => Record<string, unknown>
  }
  readonly renderFactorySlot?: (name: string, props?: Record<string, unknown>) => unknown
}

function safeGetService<T>(ctx: TaskSidebarClientContext, serviceName: string): T | undefined {
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const svc = ctx.reflect.get(serviceName)
      if (svc !== undefined) return svc as T
    }
  } catch {
    // ignore Cordis reflect errors
  }
  if (!ctx.reflect) {
    return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined
  }
  return undefined
}

function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    if (typeof localeSvc?.getSnapshot === 'function') {
      const snap = localeSvc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof localeSvc?.current === 'function') return resolveLocale(localeSvc.current())
    if (typeof localeSvc?.current === 'string') return resolveLocale(localeSvc.current)
    if (typeof localeSvc?.locale === 'string') return resolveLocale(localeSvc.locale)
  } catch {
    // fallback
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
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

/** 1.55px fine-stroke minimal icons */
function IconSvg(
  React: ReactLike,
  size: number,
  paths: readonly string[],
  extra?: Record<string, unknown>,
): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.55,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      ...(extra ?? {}),
    },
    ...paths.map((d, idx) => React.createElement('path', { key: idx, d })),
  )
}

const ICONS = {
  folder: ['M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.6l1.2 1.5H12.5A1.25 1.25 0 0 1 13.75 5.75v6A1.25 1.25 0 0 1 12.5 13h-9A1.25 1.25 0 0 1 2.25 11.75v-7.5Z'],
  inbox: ['M2.5 9.25V4.5A1.5 1.5 0 0 1 4 3h8a1.5 1.5 0 0 1 1.5 1.5v4.75', 'M2.5 9.25h3.1l1.1 1.75h2.6l1.1-1.75h3.1v2.25A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5V9.25Z'],
  search: ['M7.25 12a4.75 4.75 0 1 0 0-9.5 4.75 4.75 0 0 0 0 9.5Z', 'M10.8 10.8 13.75 13.75'],
  plus: ['M8 3.25v9.5', 'M3.25 8h9.5'],
  sliders: ['M2.5 4.5h11', 'M2.5 8h11', 'M2.5 11.5h11', 'M5.5 3v3', 'M10.5 6.5v3', 'M7 10v3'],
  pin: ['M9.5 2.75 13.25 6.5 11.5 8.25 10.75 7.5 8.5 9.75 9.25 10.5 7.75 12 5.75 10 2.75 13', 'M5.75 10 3.75 8 5.25 6.5 6 7.25 8.25 5 7.5 4.25 9.5 2.75'],
  clock: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M8 5v3.25l2.25 1.25'],
  check: ['M3.25 8.25 6.4 11.4 12.75 4.75'],
  reopen: ['M4.25 5.5H2.5V3.75', 'M2.75 5.25A5.5 5.5 0 1 1 3 10.5'],
  chevronDown: ['M4.25 6.25 8 10l3.75-3.75'],
  chevronRight: ['M6.25 4.25 10 8l-3.75 3.75'],
  filter: ['M2.5 3.5h11L9.25 8.25v4l-2.5 1v-5L2.5 3.5Z'],
  close: ['M4 4l8 8', 'M12 4l-8 8'],
  pencil: ['M10.75 2.75 13.25 5.25 5.75 12.75 2.75 13.25 3.25 10.25 10.75 2.75Z'],
  more: ['M4 8h.01', 'M8 8h.01', 'M12 8h.01'],
} as const

function formatRelativeShort(tsMs: number, nowMs: number, locale: SupportedLocale): string {
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000))
  if (diffSec < 60) return locale === 'zh' ? '刚刚' : 'now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return locale === 'zh' ? `${diffMin}m` : `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay}d`
  const d = new Date(tsMs)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function formatSnoozeTarget(until: string | null, locale: SupportedLocale): string {
  if (!until) return ''
  if (until === 'inf') return t(locale, 'snooze.untilInf')
  const ms = Date.parse(until)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (sameDay) return `${hh}:${mm}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

function defaultCustomDatetimeValue(): string {
  const d = new Date(Date.now() + 2 * 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function renderHighlightedText(React: ReactLike, text: string, query: string): unknown {
  const q = query.trim()
  if (!q) return text
  const lower = text.toLowerCase()
  const qLower = q.toLowerCase()
  const parts: unknown[] = []
  let pos = 0
  let key = 0
  while (pos < text.length) {
    const idx = lower.indexOf(qLower, pos)
    if (idx === -1) {
      parts.push(text.slice(pos))
      break
    }
    if (idx > pos) parts.push(text.slice(pos, idx))
    parts.push(React.createElement('mark', { key: `m-${key++}` }, text.slice(idx, idx + q.length)))
    pos = idx + q.length
  }
  return parts
}

function standardHookPropName(name: string): string {
  if (!name) return 'use'
  return `use${name[0]!.toUpperCase()}${name.slice(1)}`
}

function createObservableHook(React: ReactLike, source: ObservableSourceLike) {
  const subscribe = (fn: () => void): (() => void) => {
    if (typeof source?.subscribe !== 'function') return () => {}
    const off = source.subscribe(fn)
    return typeof off === 'function' ? off : () => {}
  }
  const getSnap = (): unknown => (typeof source?.getSnapshot === 'function' ? source.getSnapshot() : undefined)
  return function useObservable(selector?: (snap: unknown) => unknown): unknown {
    const raw =
      typeof React.useSyncExternalStore === 'function'
        ? React.useSyncExternalStore(subscribe, getSnap, getSnap)
        : getSnap()
    return typeof selector === 'function' ? selector(raw) : raw
  }
}

function createKeyedObservableHook(React: ReactLike, source: KeyedObservableSourceLike) {
  return function useKeyedObservable(key: string, selector?: (snap: unknown) => unknown): unknown {
    const subscribe = React.useCallback(
      (fn: () => void): (() => void) => {
        if (typeof source?.subscribe !== 'function') return () => {}
        const off = source.subscribe(key, fn)
        return typeof off === 'function' ? off : () => {}
      },
      [key],
    )
    const getSnap = React.useCallback(
      (): unknown => (typeof source?.getSnapshot === 'function' ? source.getSnapshot(key) : undefined),
      [key],
    )
    const raw =
      typeof React.useSyncExternalStore === 'function'
        ? React.useSyncExternalStore(subscribe, getSnap, getSnap)
        : getSnap()
    return typeof selector === 'function' ? selector(raw) : raw
  }
}

const resolvedEntryPropsCache = new WeakMap<object, Record<string, unknown>>()

/**
 * Resolve and cache injected props & `hooks` / `keyedHooks` -> `use<Name>` bindings
 * for a third-party DSH child slot entry (matching `dsh-client-ui-renderer` contract).
 */
export function resolveExternalEntryProps(
  React: ReactLike,
  entry: StoredSlotEntryLike,
  localeSvc?: LocaleServiceLike,
): Record<string, unknown> {
  const cached = resolvedEntryPropsCache.get(entry as unknown as object)
  if (cached) return cached

  const rawInject = entry.inject ?? entry.options?.inject
  const face =
    typeof rawInject === 'function'
      ? rawInject()
      : rawInject && typeof rawInject === 'object'
        ? rawInject
        : {}

  const bound: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(face)) {
    if (k === 'hooks' || k === 'keyedHooks') continue
    bound[k] = v
  }
  const hooksMap = face.hooks as Record<string, ObservableSourceLike> | undefined
  if (hooksMap && typeof hooksMap === 'object') {
    for (const [hookKey, source] of Object.entries(hooksMap)) {
      if (source && typeof source === 'object') {
        bound[standardHookPropName(hookKey)] = createObservableHook(React, source)
      }
    }
  }
  const keyedHooksMap = face.keyedHooks as Record<string, KeyedObservableSourceLike> | undefined
  if (keyedHooksMap && typeof keyedHooksMap === 'object') {
    for (const [hookKey, source] of Object.entries(keyedHooksMap)) {
      if (source && typeof source === 'object') {
        bound[standardHookPropName(hookKey)] = createKeyedObservableHook(React, source)
      }
    }
  }

  const localeNs = entry.locale ?? entry.options?.locale
  if (typeof localeNs === 'string' && localeNs && typeof localeSvc?.bind === 'function') {
    bound.t = localeSvc.bind(localeNs)
  }
  resolvedEntryPropsCache.set(entry as unknown as object, bound)
  return bound
}

const boundaryClassCache = new WeakMap<object, unknown>()

function getExternalSlotBoundary(React: ReactLike): unknown {
  const cached = boundaryClassCache.get(React as unknown as object)
  if (cached) return cached
  const BaseComponent = React.Component
  if (typeof BaseComponent !== 'function') {
    const Passthrough = (props: { readonly children?: unknown }) => props.children ?? null
    boundaryClassCache.set(React as unknown as object, Passthrough)
    return Passthrough
  }
  class ExternalSlotBoundary extends BaseComponent {
    static getDerivedStateFromError(): Record<string, unknown> {
      return { hasError: true }
    }
    constructor(props: Record<string, unknown>) {
      super(props)
      this.state = { hasError: false }
    }
    componentDidCatch(): void {
      // Strictly isolate third-party row decoration render errors so they never
      // crash or abdicate `sidebar.workspaces`.
    }
    render(): unknown {
      if (this.state?.hasError) return null
      return this.props.children ?? null
    }
  }
  boundaryClassCache.set(React as unknown as object, ExternalSlotBoundary)
  return ExternalSlotBoundary
}

/**
 * Safely render third-party entries registered on already-declared DSH child slots
 * (e.g. `sidebar.session.row.leading` / `.trailing` / `.hover` for Worktree / Forge badges)
 * without re-declaring those slots on our `sidebar.workspaces` override.
 */
function ExternalRowSlot(props: {
  readonly React: ReactLike
  readonly slots: SlotRegistryLike
  readonly localeSvc?: LocaleServiceLike
  readonly parentSlotProps?: SlotPropsLike
  readonly slotName: string
  readonly sessionId: string
}): unknown {
  const { React, slots, localeSvc, parentSlotProps, slotName, sessionId } = props
  const [, setTick] = React.useState(0)

  React.useEffect(() => {
    if (typeof slots.subscribe !== 'function') return
    return slots.subscribe(slotName, () => {
      setTick((n) => n + 1)
    })
  }, [slots, slotName])

  const rawEntries =
    typeof slots.entriesOfSlot === 'function'
      ? slots.entriesOfSlot(slotName)
      : typeof slots.entries === 'function'
        ? slots.entries(slotName)
        : []

  if (!rawEntries || rawEntries.length === 0) return null

  const sorted = [...rawEntries].sort(
    (a, b) => (a.options?.order ?? 0) - (b.options?.order ?? 0),
  )

  const inherited: Record<string, unknown> = {}
  if (parentSlotProps) {
    if (typeof parentSlotProps.useSessions === 'function') inherited.useSessions = parentSlotProps.useSessions
    if (typeof parentSlotProps.useSessionStatus === 'function') inherited.useSessionStatus = parentSlotProps.useSessionStatus
    if (typeof parentSlotProps.useWorkspaces === 'function') inherited.useWorkspaces = parentSlotProps.useWorkspaces
    if (typeof parentSlotProps.usePanelInfo === 'function') inherited.usePanelInfo = parentSlotProps.usePanelInfo
    if (typeof parentSlotProps.useContextMenu === 'function') inherited.useContextMenu = parentSlotProps.useContextMenu
    if (typeof parentSlotProps.renderFactorySlot === 'function') inherited.renderFactorySlot = parentSlotProps.renderFactorySlot
  }

  const Boundary = getExternalSlotBoundary(React)
  const rendered: unknown[] = []
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]
    const Comp = entry?.component
    if (typeof Comp !== 'function') continue
    try {
      const injected = resolveExternalEntryProps(React, entry, localeSvc)
      const entryKey = entry.options?.id ?? `${slotName}-${i}`
      const child = React.createElement(Comp, {
        ...inherited,
        sessionId,
        ...injected,
      })
      if (child !== null && child !== undefined) {
        rendered.push(React.createElement(Boundary, { key: entryKey }, child))
      }
    } catch {
      // Isolate third-party row decoration failures
    }
  }

  if (rendered.length === 0) return null
  return React.createElement('span', { className: 'dsh-ts-ext-slot', 'data-ext-slot': slotName }, ...rendered)
}

interface EnrichedSession extends SessionEvalInput {
  readonly title: string
  readonly workspaceId: string | null
  readonly workspaceTitle: string
  readonly projectKey: string
  readonly blank: boolean
  readonly selected: boolean
}

interface UndoRecord {
  readonly sessionId: string
  readonly message: string
  readonly previousMeta: TaskSessionMeta | null
  readonly expiresAt: number
}

interface PopoverAnchor {
  readonly x: number
  readonly y: number
}

function createTaskSidebarComponent(ctx: TaskSidebarClientContext) {
  return function TaskSidebarBrowser(slotProps: SlotPropsLike): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const wide = slotProps.wide !== false

    const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
    const workspacesSvc = safeGetService<WorkspacesServiceLike>(ctx, 'workspaces')
    const uiWorkspaceSvc = safeGetService<UiWorkspaceServiceLike>(ctx, 'uiWorkspace')
    const remoteSvc = safeGetService<RemoteServiceLike>(ctx, 'remote')

    // Native DSH reactive snapshots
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

    // Persistent task-sidebar state (Host-backed with optimistic replay, backoff & rollback)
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
          setTaskState(next)
        },
        onSyncStatusChange: (nextStatus) => {
          setSyncStatus(nextStatus)
        },
        onReadOnlyChange: (nextReadOnly) => {
          setReadOnly(nextReadOnly)
        },
      })
    }

    React.useEffect(() => {
      const controller = syncControllerRef.current
      return () => {
        controller?.dispose()
      }
    }, [])

    // Real-time error map from `api-session/error`
    const [realtimeErrors, setRealtimeErrors] = React.useState<Record<string, number>>({})
    // Locally marked-read timestamps (Rule R6)
    const [locallyReadAt, setLocallyReadAt] = React.useState<Record<string, number>>({})
    // Current wall clock tick (bumped on snooze wake timer / focus / visibilitychange)
    const [nowMs, setNowMs] = React.useState<number>(() => Date.now())

    // UI transient states
    const [settledCollapsed, setSettledCollapsed] = React.useState(true)
    const [settledVisibleCount, setSettledVisibleCount] = React.useState(SETTLED_PAGE_SIZE)
    const [collapsedWorkspaces, setCollapsedWorkspaces] = React.useState<Record<string, boolean>>({})
    const [searchOpen, setSearchOpen] = React.useState(false)
    const [railSearchOpen, setRailSearchOpen] = React.useState(false)
    const [searchQuery, setSearchQuery] = React.useState('')
    const [searchLoading, setSearchLoading] = React.useState(false)
    const [searchHits, setSearchHits] = React.useState<Array<{ sessionId: string; snippet: string }> | null>(null)

    const [filterMenuOpen, setFilterMenuOpen] = React.useState(false)
    const [filterSearch, setFilterSearch] = React.useState('')
    const [optionsMenuOpen, setOptionsMenuOpen] = React.useState(false)
    const [snoozeMenu, setSnoozeMenu] = React.useState<{ sessionId: string; anchor: PopoverAnchor } | null>(null)
    const [customDt, setCustomDt] = React.useState<string>(defaultCustomDatetimeValue)
    const [undoToast, setUndoToast] = React.useState<UndoRecord | null>(null)

    // Drag & drop state for Mode A (workspace tree)
    const [dragState, setDragState] = React.useState<
      | { kind: 'workspace'; id: string }
      | { kind: 'session'; id: string; workspaceId: string }
      | null
    >(null)
    const [dragOverKey, setDragOverKey] = React.useState<string | null>(null)

    const searchInputRef = React.useRef<HTMLInputElement | null>(null)

    React.useEffect(() => {
      ensureStyles(typeof document !== 'undefined' ? document : undefined)
    }, [])

    // Initial GET from Host API
    React.useEffect(() => {
      if (typeof fetch !== 'function') return
      let cancelled = false
      ;(async () => {
        try {
          const resp = await fetch(API_STATE_URL, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!resp.ok) {
            if (!cancelled) syncControllerRef.current?.setReadOnly(true)
            return
          }
          const data = (await resp.json()) as TaskSidebarState
          if (!cancelled && data && typeof data === 'object' && data.version === 1) {
            syncControllerRef.current?.hydrateFromServer(data)
          }
        } catch {
          if (!cancelled) syncControllerRef.current?.setReadOnly(true)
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

    // Subscribe to realtime `api-session/error` & `api-session/status`
    React.useEffect(() => {
      if (!remoteSvc || typeof remoteSvc.$on !== 'function') return
      const unsubErr = remoteSvc.$on('api-session/error', (sid: unknown) => {
        if (typeof sid !== 'string' || !sid) return
        setRealtimeErrors((prev) => ({ ...prev, [sid]: Date.now() }))
      })
      const unsubStatus = remoteSvc.$on('api-session/status', (sid: unknown, running: unknown) => {
        if (typeof sid !== 'string' || running !== true) return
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

    // Build enriched session model from DSH native hooks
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

    const enrichedSessions = React.useMemo((): EnrichedSession[] => {
      const list: EnrichedSession[] = []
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
        const updatedAt = typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : 0
        const hasError =
          Boolean(realtimeErrors[id]) || hasPersistentContinuationError(projections[id])
        const readCutoff = locallyReadAt[id] ?? 0
        const completionUnread = Boolean(st?.completionUnread) && updatedAt > readCutoff
        const running = st?.running !== undefined ? Boolean(st.running) : Boolean(s.running)
        const selected = activePanelId === null && ((s.retainedBy?.mainView ?? 0) > 0)

        list.push({
          id,
          title: (s.displayTitle || s.title || id).trim(),
          workspaceId: ws?.workspaceId ?? null,
          workspaceTitle: ws?.title || t(locale, 'section.ungrouped'),
          projectKey: ws?.workspaceId ?? UNGROUPED_PROJECT_KEY,
          archived: archivedSet.has(id),
          pinned: pinnedSet.has(id),
          running,
          pendingInteraction,
          hasError,
          completionUnread,
          lastActivityAt: updatedAt,
          blank: Boolean(s.blank),
          selected,
        })
      }
      return list
    }, [
      sessionList.ids,
      sessionList.byId,
      sessionList.projectionsBySession,
      workspaceBySessionId,
      statusMap,
      realtimeErrors,
      locallyReadAt,
      activePanelId,
      archivedSet,
      pinnedSet,
      locale,
    ])

    // R1–R4 normalization & single wake timer + visibilitychange/focus re-check
    const normalized = React.useMemo(
      () => normalizeTaskState(enrichedSessions, taskState.sessions, nowMs),
      [enrichedSessions, taskState.sessions, nowMs],
    )

    React.useEffect(() => {
      if (normalized.hasChanges && !readOnly) {
        commitPatch({ sessions: normalized.sessionPatches })
      }
    }, [normalized.hasChanges, normalized.sessionPatches, readOnly, commitPatch])

    React.useEffect(() => {
      if (normalized.nextWakeAtMs === null) return
      const delay = Math.max(250, Math.min(normalized.nextWakeAtMs - Date.now() + 50, 2_147_000_000))
      const timer = setTimeout(() => {
        setNowMs(Date.now())
      }, delay)
      return () => clearTimeout(timer)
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

    // Global shortcuts: ⌘K / Ctrl+K for search, ⌘Z / Ctrl+Z for Undo Toast, Esc to dismiss popovers
    const triggerUndo = React.useCallback(() => {
      setUndoToast((current) => {
        if (!current) return null
        const restore: TaskSessionMetaPatch = current.previousMeta
          ? {
              snoozedUntil: current.previousMeta.snoozedUntil,
              settledAt: current.previousMeta.settledAt,
            }
          : { snoozedUntil: null, settledAt: null }
        commitPatch({ sessions: { [current.sessionId]: restore } })
        return null
      })
    }, [commitPatch])

    React.useEffect(() => {
      if (!undoToast) return
      const remain = Math.max(0, undoToast.expiresAt - Date.now())
      const timer = setTimeout(() => setUndoToast(null), remain)
      return () => clearTimeout(timer)
    }, [undoToast])

    React.useEffect(() => {
      if (typeof window === 'undefined') return
      const onKeyDown = (e: KeyboardEvent) => {
        const mod = e.metaKey || e.ctrlKey
        if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
          e.preventDefault()
          if (wide) {
            setSearchOpen(true)
          } else {
            setRailSearchOpen(true)
          }
          setTimeout(() => searchInputRef.current?.focus(), 20)
          return
        }
        if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && undoToast) {
          const target = e.target as HTMLElement | null
          const isInput =
            target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.isContentEditable)
          if (!isInput) {
            e.preventDefault()
            triggerUndo()
          }
          return
        }
        if (e.key === 'Escape') {
          setSnoozeMenu(null)
          setFilterMenuOpen(false)
          setOptionsMenuOpen(false)
          if (railSearchOpen) {
            setRailSearchOpen(false)
            setSearchQuery('')
          } else if (searchOpen && !searchQuery.trim()) {
            setSearchOpen(false)
          }
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [wide, undoToast, triggerUndo, railSearchOpen, searchOpen, searchQuery])

    // Dismiss popovers on outside click
    React.useEffect(() => {
      if (!snoozeMenu && !filterMenuOpen && !optionsMenuOpen) return
      if (typeof document === 'undefined') return
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null
        if (target?.closest?.('[data-dsh-ts-popover="true"]')) return
        setSnoozeMenu(null)
        setFilterMenuOpen(false)
        setOptionsMenuOpen(false)
      }
      document.addEventListener('mousedown', onPointerDown)
      return () => document.removeEventListener('mousedown', onPointerDown)
    }, [snoozeMenu, filterMenuOpen, optionsMenuOpen])

    // Global ⌘K search (150ms debounce, ignores project filter, includes settled & archived)
    React.useEffect(() => {
      const q = searchQuery.trim()
      if (!q) {
        setSearchHits(null)
        setSearchLoading(false)
        return
      }
      let cancelled = false
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
      setSearchLoading(true)
      const timer = setTimeout(() => {
        ;(async () => {
          try {
            if (sessionsSvc && typeof sessionsSvc.search === 'function') {
              const res = await sessionsSvc.search(q, controller?.signal)
              if (cancelled) return
              const items = res?.value?.items ?? res?.items ?? []
              setSearchHits(
                items.map((it) => ({ sessionId: it.sessionId, snippet: it.snippet ?? '' })),
              )
              setSearchLoading(false)
              return
            }
          } catch {
            if (cancelled) return
          }
          // Fallback local substring search over all loaded sessions (including settled & archived)
          const qLow = q.toLowerCase()
          const localHits = enrichedSessions
            .filter(
              (s) =>
                s.title.toLowerCase().includes(qLow) ||
                s.workspaceTitle.toLowerCase().includes(qLow),
            )
            .map((s) => ({ sessionId: s.id, snippet: s.workspaceTitle }))
          if (!cancelled) {
            setSearchHits(localHits)
            setSearchLoading(false)
          }
        })()
      }, SEARCH_DEBOUNCE_MS)

      return () => {
        cancelled = true
        clearTimeout(timer)
        controller?.abort()
      }
    }, [searchQuery, sessionsSvc, enrichedSessions])

    // Partition sessions for Mode B
    const effectiveMeta = normalized.nextSessions
    const filterSet = React.useMemo(
      () => new Set(taskState.prefs.projectFilter),
      [taskState.prefs.projectFilter],
    )

    const partitioned = React.useMemo(() => {
      const pinnedOrder = new Map<string, number>()
      ;(workspaceSnap.pinnedSessionIds ?? []).forEach((id, idx) => pinnedOrder.set(id, idx))

      const pinned: EnrichedSession[] = []
      const active: EnrichedSession[] = []
      const working: EnrichedSession[] = []
      const snoozed: EnrichedSession[] = []
      const settled: EnrichedSession[] = []

      for (const s of enrichedSessions) {
        if (s.blank) continue
        if (filterSet.size > 0 && !filterSet.has(s.projectKey)) continue
        const sec: TaskSectionId = sectionOf(s, effectiveMeta[s.id], taskState.prefs, nowMs)
        if (sec === 'archived') continue
        if (sec === 'pinned') pinned.push(s)
        else if (sec === 'active') active.push(s)
        else if (sec === 'working') working.push(s)
        else if (sec === 'snoozed') snoozed.push(s)
        else if (sec === 'settled') settled.push(s)
      }

      pinned.sort((a, b) => (pinnedOrder.get(a.id) ?? 9999) - (pinnedOrder.get(b.id) ?? 9999))

      return {
        pinned,
        active: sortActiveSessions(active),
        working: [...working].sort((a, b) => b.lastActivityAt - a.lastActivityAt),
        snoozed: sortSnoozedSessions(snoozed, effectiveMeta),
        settled: sortSettledSessions(settled, effectiveMeta),
      }
    }, [enrichedSessions, filterSet, effectiveMeta, taskState.prefs, nowMs, workspaceSnap.pinnedSessionIds])

    const attentionCount = React.useMemo(
      () => enrichedSessions.filter((s) => !s.archived && !s.blank && isAttention(s)).length,
      [enrichedSessions],
    )

    // Actions
    const openSession = React.useCallback(
      (sessionId: string) => {
        if (uiWorkspaceSvc && typeof uiWorkspaceSvc.openSession === 'function') {
          uiWorkspaceSvc.openSession(sessionId)
        }
      },
      [uiWorkspaceSvc],
    )

    const handleSetViewMode = React.useCallback(
      (mode: ViewMode) => {
        if (taskState.prefs.viewMode === mode) return
        commitPatch({ prefs: { viewMode: mode } })
      },
      [taskState.prefs.viewMode, commitPatch],
    )

    const handleTogglePin = React.useCallback(
      async (session: EnrichedSession) => {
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
      (session: EnrichedSession) => {
        if (!taskState.prefs.autoNext || !session.selected) return
        const orderedActiveIds = partitioned.active.map((s) => s.id)
        const nextId = pickAutoNextSessionId(orderedActiveIds, session.id)
        if (nextId) openSession(nextId)
      },
      [taskState.prefs.autoNext, partitioned.active, openSession],
    )

    const handleSettle = React.useCallback(
      (session: EnrichedSession) => {
        if (!canSnoozeOrSettle(session).allowed || readOnly) return
        const prevMeta = effectiveMeta[session.id] ?? null
        // R6: mark unread as read
        if (shouldMarkReadOnTransition(session, 'settle')) {
          setLocallyReadAt((prev) => ({ ...prev, [session.id]: Math.max(Date.now(), session.lastActivityAt) }))
        }
        maybeAutoSelectNext(session)
        commitPatch({
          sessions: {
            [session.id]: {
              snoozedUntil: null,
              settledAt: new Date().toISOString(),
            },
          },
        })
        setUndoToast({
          sessionId: session.id,
          message: t(locale, 'toast.settled', { title: session.title }),
          previousMeta: prevMeta,
          expiresAt: Date.now() + UNDO_TOAST_MS,
        })
      },
      [readOnly, effectiveMeta, maybeAutoSelectNext, commitPatch, locale],
    )

    const handleReopen = React.useCallback(
      (session: EnrichedSession) => {
        if (readOnly) return
        const prevMeta = effectiveMeta[session.id] ?? null
        commitPatch({
          sessions: {
            [session.id]: { snoozedUntil: null, settledAt: null },
          },
        })
        setUndoToast({
          sessionId: session.id,
          message: t(locale, 'toast.reopened', { title: session.title }),
          previousMeta: prevMeta,
          expiresAt: Date.now() + UNDO_TOAST_MS,
        })
      },
      [readOnly, effectiveMeta, commitPatch, locale],
    )

    const handleSnoozeUntil = React.useCallback(
      (session: EnrichedSession, targetIsoOrInf: string) => {
        if (!canSnoozeOrSettle(session).allowed || readOnly) return
        const prevMeta = effectiveMeta[session.id] ?? null
        // R6: mark unread as read
        if (shouldMarkReadOnTransition(session, 'snooze')) {
          setLocallyReadAt((prev) => ({ ...prev, [session.id]: Math.max(Date.now(), session.lastActivityAt) }))
        }
        maybeAutoSelectNext(session)
        commitPatch({
          sessions: {
            [session.id]: {
              snoozedUntil: targetIsoOrInf,
              settledAt: null,
            },
          },
        })
        setSnoozeMenu(null)
        setUndoToast({
          sessionId: session.id,
          message: t(locale, 'toast.snoozed', { title: session.title }),
          previousMeta: prevMeta,
          expiresAt: Date.now() + UNDO_TOAST_MS,
        })
      },
      [readOnly, effectiveMeta, maybeAutoSelectNext, commitPatch, locale],
    )

    const handleWakeNow = React.useCallback(
      (session: EnrichedSession) => {
        if (readOnly) return
        const prevMeta = effectiveMeta[session.id] ?? null
        commitPatch({
          sessions: {
            [session.id]: { snoozedUntil: null },
          },
        })
        setSnoozeMenu(null)
        setUndoToast({
          sessionId: session.id,
          message: t(locale, 'toast.woken', { title: session.title }),
          previousMeta: prevMeta,
          expiresAt: Date.now() + UNDO_TOAST_MS,
        })
      },
      [readOnly, effectiveMeta, commitPatch, locale],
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

    const dotKindOf = (s: EnrichedSession, sec: TaskSectionId): string => {
      if (s.pendingInteraction) return 'pending'
      if (s.hasError) return 'error'
      if (s.completionUnread) return 'unread'
      if (s.running) return 'running'
      if (sec === 'snoozed') return 'snoozed'
      if (sec === 'settled') return 'settled'
      return 'idle'
    }

    const statusTooltipOf = (s: EnrichedSession): string => {
      if (s.pendingInteraction === 'approval') return t(locale, 'status.pendingApproval')
      if (s.pendingInteraction === 'plan-review') return t(locale, 'status.pendingPlan')
      if (s.pendingInteraction === 'question') return t(locale, 'status.pendingQuestion')
      if (s.hasError) return t(locale, 'status.error')
      if (s.completionUnread) return t(locale, 'status.unread')
      if (s.running) return t(locale, 'status.running')
      return t(locale, 'status.idle')
    }

    // Shared session row renderer (used by Mode B, Mode A, and Search results)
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
      const dotKind = dotKindOf(s, opts.section)
      const isIdleForLeadingSlot = !s.archived && !s.blank && dotKind === 'idle'
      const menuTarget = { kind: 'session', value: { sessionId: s.id, displayTitle: s.title } }
      const triggerProps = contextMenuApi?.getTriggerProps ? contextMenuApi.getTriggerProps(menuTarget) : {}

      const timeText =
        opts.section === 'snoozed'
          ? formatSnoozeTarget(meta?.snoozedUntil ?? null, locale)
          : formatRelativeShort(s.lastActivityAt, nowMs, locale)

      const dragProps: Record<string, unknown> = opts.draggableWorkspaceId
        ? {
            draggable: true,
            'data-dragging': dragState?.kind === 'session' && dragState.id === s.id ? 'true' : undefined,
            'data-drag-over': dragOverKey === `session:${s.id}` ? 'true' : undefined,
            onDragStart: (e: DragEvent) => {
              e.stopPropagation()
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

      return React.createElement(
        'div',
        {
          key: `row-${opts.section}-${s.id}`,
          className: 'dsh-ts-row',
          role: 'treeitem',
          tabIndex: 0,
          'aria-selected': s.selected ? 'true' : 'false',
          'data-row-key': `session:${s.id}`,
          'data-attention': isAttention(s) ? 'true' : undefined,
          'data-muted': opts.section === 'settled' || opts.section === 'snoozed' || s.archived ? 'true' : undefined,
          'data-menu-open': snoozeMenu?.sessionId === s.id ? 'true' : undefined,
          title: `${s.title} · ${statusTooltipOf(s)}`,
          ...triggerProps,
          ...dragProps,
          onClick: () => openSession(s.id),
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openSession(s.id)
            }
          },
        },
        // Leading indicator (6px flat dot or external leading slot when idle)
        React.createElement(
          'span',
          { className: 'dsh-ts-leading', title: statusTooltipOf(s) },
          isIdleForLeadingSlot
            ? React.createElement(
                React.Fragment ?? 'span',
                null,
                React.createElement(ExternalRowSlot, {
                  React,
                  slots: ctx.slots,
                  localeSvc: ctx.locale,
                  parentSlotProps: slotProps,
                  slotName: 'sidebar.session.row.leading',
                  sessionId: s.id,
                }),
                React.createElement('span', { className: 'dsh-ts-dot', 'data-kind': dotKind }),
              )
            : React.createElement('span', { className: 'dsh-ts-dot', 'data-kind': dotKind }),
        ),
        // Main text & project/snippet line
        React.createElement(
          'div',
          { className: 'dsh-ts-row-main' },
          React.createElement(
            'div',
            { className: 'dsh-ts-row-top' },
            React.createElement(
              'span',
              { className: 'dsh-ts-row-title' },
              searchQuery.trim() ? renderHighlightedText(React, s.title, searchQuery) : s.title,
            ),
          ),
          (opts.showProjectTag || opts.snippet)
            ? React.createElement(
                'div',
                { className: 'dsh-ts-row-meta' },
                opts.showProjectTag
                  ? React.createElement('span', { className: 'dsh-ts-project-tag' }, s.workspaceTitle)
                  : null,
                opts.snippet
                  ? React.createElement(
                      'span',
                      { className: 'dsh-ts-snippet' },
                      renderHighlightedText(React, opts.snippet, searchQuery),
                    )
                  : null,
                s.archived
                  ? React.createElement('span', { className: 'dsh-ts-project-tag' }, t(locale, 'search.archivedBadge'))
                  : null,
              )
            : null,
        ),
        // Trailing decorations + timestamp + hover-only action buttons
        React.createElement(
          'div',
          { className: 'dsh-ts-row-trailing' },
          React.createElement(ExternalRowSlot, {
            React,
            slots: ctx.slots,
            localeSvc: ctx.locale,
            parentSlotProps: slotProps,
            slotName: 'sidebar.session.row.trailing',
            sessionId: s.id,
          }),
          React.createElement(
            'span',
            { className: 'dsh-ts-time dsh-ts-row-time-default' },
            timeText,
          ),
          React.createElement(
            'div',
            {
              className: 'dsh-ts-row-actions',
              onClick: (e: MouseEvent) => e.stopPropagation(),
            },
            // Pin / unpin
            !s.archived
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    title: t(locale, s.pinned ? 'action.unpin' : 'action.pin'),
                    'aria-label': t(locale, s.pinned ? 'action.unpin' : 'action.pin'),
                    onClick: () => void handleTogglePin(s),
                  },
                  IconSvg(React, 13, ICONS.pin),
                )
              : null,
            // Snooze button (Mode B)
            opts.showStatusActions && !s.archived && opts.section !== 'settled'
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-row-action-btn',
                    disabled: !guard.allowed || readOnly,
                    title: blockedTitle ?? t(locale, 'action.snooze'),
                    'aria-label': blockedTitle ?? t(locale, 'action.snooze'),
                    onClick: (e: MouseEvent) => {
                      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                      setCustomDt(defaultCustomDatetimeValue())
                      setSnoozeMenu({
                        sessionId: s.id,
                        anchor: { x: Math.min(rect.left, (typeof window !== 'undefined' ? window.innerWidth : 400) - 240), y: rect.bottom + 4 },
                      })
                    },
                  },
                  IconSvg(React, 13, ICONS.clock),
                )
              : null,
            // Settle / Reopen button (Mode B)
            opts.showStatusActions && !s.archived
              ? opts.section === 'settled'
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-row-action-btn',
                      disabled: readOnly,
                      title: t(locale, 'action.reopen'),
                      'aria-label': t(locale, 'action.reopen'),
                      onClick: () => handleReopen(s),
                    },
                    IconSvg(React, 13, ICONS.reopen),
                  )
                : React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ts-row-action-btn',
                      disabled: !guard.allowed || readOnly,
                      title: blockedTitle ?? t(locale, 'action.settle'),
                      'aria-label': blockedTitle ?? t(locale, 'action.settle'),
                      onClick: () => handleSettle(s),
                    },
                    IconSvg(React, 13, ICONS.check),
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
            // Native contextMenu.button factory slot
            typeof slotProps.renderFactorySlot === 'function'
              ? slotProps.renderFactorySlot('contextMenu.button', { target: menuTarget })
              : null,
          ),
        ),
      )
    }

    // Search results body (used in wide mode and Rail flyout)
    const renderSearchResults = (): unknown => {
      if (searchLoading) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'search.searching'))
      }
      const hits = searchHits ?? []
      if (hits.length === 0) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'search.empty'))
      }
      const byId = new Map<string, EnrichedSession>()
      for (const s of enrichedSessions) byId.set(s.id, s)
      return hits.map((hit) => {
        const s = byId.get(hit.sessionId)
        if (!s) return null
        const sec = sectionOf(s, effectiveMeta[s.id], taskState.prefs, nowMs)
        return renderSessionRow(s, {
          section: sec,
          showProjectTag: true,
          snippet: hit.snippet,
          showStatusActions: taskState.prefs.viewMode === 'status',
        })
      })
    }

    // 56px Collapsed Rail view
    if (!wide) {
      return React.createElement(
        'div',
        { className: 'dsh-ts-rail', 'data-task-sidebar-rail': 'true' },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-ts-rail-btn',
            title:
              attentionCount > 0
                ? `${t(locale, 'rail.expand')} · ${t(locale, 'rail.attentionCount', { count: attentionCount })}`
                : t(locale, 'rail.expand'),
            'aria-label': t(locale, 'rail.expand'),
            onClick: () => slotProps.expandSidebar?.(),
          },
          IconSvg(React, 16, taskState.prefs.viewMode === 'status' ? ICONS.inbox : ICONS.folder),
          attentionCount > 0
            ? React.createElement('span', { className: 'dsh-ts-rail-badge' }, attentionCount > 99 ? '99+' : String(attentionCount))
            : null,
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-ts-rail-btn',
            title: t(locale, 'rail.search'),
            'aria-label': t(locale, 'rail.search'),
            onClick: () => {
              setRailSearchOpen((v) => !v)
              setTimeout(() => searchInputRef.current?.focus(), 20)
            },
          },
          IconSvg(React, 16, ICONS.search),
        ),
        railSearchOpen
          ? React.createElement(
              'div',
              {
                className: 'dsh-ts-rail-flyout',
                'data-dsh-ts-popover': 'true',
                onBlur: (e: FocusEvent) => {
                  const nextTarget = e.relatedTarget as Node | null
                  if (
                    !(e.currentTarget as HTMLElement).contains(nextTarget) &&
                    !searchQuery.trim()
                  ) {
                    setRailSearchOpen(false)
                  }
                },
              },
              React.createElement(
                'div',
                { className: 'dsh-ts-search-bar', style: { margin: '0 0 6px 0' } },
                IconSvg(React, 13, ICONS.search),
                React.createElement('input', {
                  ref: searchInputRef,
                  type: 'text',
                  className: 'dsh-ts-search-input',
                  value: searchQuery,
                  placeholder: t(locale, 'search.placeholder'),
                  onChange: (e: Event) => setSearchQuery((e.target as HTMLInputElement).value),
                  onKeyDown: (e: KeyboardEvent) => {
                    if (e.key === 'Escape') {
                      setRailSearchOpen(false)
                      setSearchQuery('')
                    }
                  },
                }),
                searchQuery
                  ? React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ts-icon-btn',
                        onClick: () => setSearchQuery(''),
                      },
                      IconSvg(React, 12, ICONS.close),
                    )
                  : null,
              ),
              React.createElement(
                'div',
                { className: 'dsh-ts-list', style: { padding: 0 } },
                searchQuery.trim()
                  ? renderSearchResults()
                  : partitioned.active.slice(0, 8).map((s) =>
                      renderSessionRow(s, {
                        section: 'active',
                        showProjectTag: true,
                        showStatusActions: true,
                      }),
                    ),
              ),
            )
          : null,
      )
    }

    // Project filter items for Mode B pill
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

    const toggleProjectFilterKey = (key: string) => {
      const next = new Set(taskState.prefs.projectFilter)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      commitPatch({ prefs: { projectFilter: [...next] } })
    }

    // Mode B sections
    const renderModeB = (): unknown => {
      const hasAny =
        partitioned.pinned.length > 0 ||
        partitioned.active.length > 0 ||
        partitioned.working.length > 0 ||
        partitioned.snoozed.length > 0 ||
        partitioned.settled.length > 0

      if (!hasAny) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'empty.status'))
      }

      const sections: unknown[] = []
      const pushSection = (
        key: TaskSectionId,
        labelKey: TaskSidebarLocaleKey,
        items: readonly EnrichedSession[],
        opts?: { collapsible?: boolean; collapsed?: boolean; onToggle?: () => void; paginate?: boolean },
      ) => {
        if (items.length === 0) return
        const isCollapsed = Boolean(opts?.collapsed)
        const visible = opts?.paginate ? items.slice(0, settledVisibleCount) : items
        const remaining = items.length - visible.length

        sections.push(
          React.createElement(
            'div',
            { key: `sec-${key}`, className: 'dsh-ts-section', 'data-task-section': key },
            React.createElement(
              'div',
              {
                className: 'dsh-ts-section-head',
                onClick: opts?.onToggle,
              },
              React.createElement(
                'span',
                { className: 'dsh-ts-section-head-left' },
                opts?.collapsible
                  ? IconSvg(React, 11, isCollapsed ? ICONS.chevronRight : ICONS.chevronDown)
                  : null,
                React.createElement('span', null, t(locale, labelKey)),
              ),
              React.createElement('span', { className: 'dsh-ts-count' }, String(items.length)),
            ),
            !isCollapsed
              ? React.createElement(
                  React.Fragment ?? 'div',
                  null,
                  ...visible.map((s) =>
                    renderSessionRow(s, {
                      section: key,
                      showProjectTag: true,
                      showStatusActions: true,
                    }),
                  ),
                  opts?.paginate && remaining > 0
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ts-load-more',
                          onClick: () => setSettledVisibleCount((n) => n + SETTLED_PAGE_SIZE),
                        },
                        t(locale, 'action.loadMoreSettled', { remaining }),
                      )
                    : null,
                )
              : null,
          ),
        )
      }

      pushSection('pinned', 'section.pinned', partitioned.pinned)
      pushSection('active', 'section.active', partitioned.active)
      if (taskState.prefs.showWorking) {
        pushSection('working', 'section.working', partitioned.working)
      }
      pushSection('snoozed', 'section.snoozed', partitioned.snoozed)
      pushSection('settled', 'section.settled', partitioned.settled, {
        collapsible: true,
        collapsed: settledCollapsed,
        onToggle: () => setSettledCollapsed((v) => !v),
        paginate: true,
      })

      return sections
    }

    // Mode A (Workspace Tree) — zero degradation
    const renderModeA = (): unknown => {
      const wsItems = workspaceSnap.items ?? []
      const showArchived = taskState.prefs.showArchivedInWorkspace
      const byId = new Map<string, EnrichedSession>()
      for (const s of enrichedSessions) byId.set(s.id, s)

      const ungrouped = enrichedSessions.filter(
        (s) => s.workspaceId === null && !s.blank && (showArchived || !s.archived),
      )

      if (wsItems.length === 0 && ungrouped.length === 0) {
        return React.createElement('div', { className: 'dsh-ts-empty' }, t(locale, 'empty.workspace'))
      }

      const groups: unknown[] = []
      for (const ws of wsItems) {
        const isCollapsed = Boolean(collapsedWorkspaces[ws.workspaceId])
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

        groups.push(
          React.createElement(
            'div',
            { key: `ws-${ws.workspaceId}`, className: 'dsh-ts-ws-group' },
            React.createElement(
              'div',
              {
                className: 'dsh-ts-ws-header',
                role: 'treeitem',
                'aria-expanded': isCollapsed ? 'false' : 'true',
                'data-row-key': `workspace:${ws.workspaceId}`,
                draggable: true,
                'data-drag-over': dragOverKey === `ws:${ws.workspaceId}` ? 'true' : undefined,
                ...wsTriggerProps,
                onClick: () =>
                  setCollapsedWorkspaces((prev) => ({
                    ...prev,
                    [ws.workspaceId]: !prev[ws.workspaceId],
                  })),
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
              },
              IconSvg(React, 11, isCollapsed ? ICONS.chevronRight : ICONS.chevronDown),
              IconSvg(React, 13, ICONS.folder),
              React.createElement('span', { className: 'dsh-ts-ws-name', title: ws.path }, ws.title),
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
                    title: t(locale, 'action.renameWorkspace'),
                    'aria-label': t(locale, 'action.renameWorkspace'),
                    onClick: () => void handleRenameWorkspace(ws),
                  },
                  IconSvg(React, 12, ICONS.pencil),
                ),
                typeof slotProps.renderFactorySlot === 'function'
                  ? slotProps.renderFactorySlot('contextMenu.button', { target: wsTarget })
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

    // Active snooze target session for popover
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

    return React.createElement(
      'div',
      {
        className: 'dsh-ts-root',
        'data-task-sidebar': 'true',
        'data-view-mode': taskState.prefs.viewMode,
      },
      // Header bar: "工作区" / "Workspaces" + immediately adjacent 2-segment mode toggle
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
              'data-active': searchOpen ? 'true' : undefined,
              title: t(locale, 'header.search'),
              'aria-label': t(locale, 'header.search'),
              onClick: () => {
                setSearchOpen((prev) => {
                  const next = !prev
                  if (next) setTimeout(() => searchInputRef.current?.focus(), 20)
                  else setSearchQuery('')
                  return next
                })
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
              onClick: () => setOptionsMenuOpen((v) => !v),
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

      // Search input bar (when expanded)
      searchOpen
        ? React.createElement(
            'div',
            { className: 'dsh-ts-search-bar' },
            IconSvg(React, 13, ICONS.search),
            React.createElement('input', {
              ref: searchInputRef,
              type: 'text',
              className: 'dsh-ts-search-input',
              value: searchQuery,
              placeholder: t(locale, 'search.placeholder'),
              onChange: (e: Event) => setSearchQuery((e.target as HTMLInputElement).value),
            }),
            searchQuery
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-icon-btn',
                    title: t(locale, 'search.clear'),
                    onClick: () => setSearchQuery(''),
                  },
                  IconSvg(React, 12, ICONS.close),
                )
              : null,
          )
        : null,

      // Mode B project filter pill bar (hidden while searching)
      taskState.prefs.viewMode === 'status' && !searchQuery.trim()
        ? React.createElement(
            'div',
            { className: 'dsh-ts-toolbar-sub' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-filter-pill',
                'data-filtered': filterSet.size > 0 ? 'true' : undefined,
                onClick: () => setFilterMenuOpen((v) => !v),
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
                    onClick: () => commitPatch({ prefs: { projectFilter: [] } }),
                  },
                  t(locale, 'filter.clearAll'),
                )
              : null,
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

      // Scrollable list area bound to DSH section scroller
      React.createElement(
        'div',
        {
          ref: scroller?.bindScrollerRef,
          className: 'dsh-ts-list',
          role: 'tree',
          'data-sidebar-list-area': '',
        },
        searchQuery.trim()
          ? renderSearchResults()
          : taskState.prefs.viewMode === 'status'
            ? renderModeB()
            : renderModeA(),
      ),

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
                      style: { fontWeight: 560 },
                      onClick: () => handleWakeNow(snoozeTargetSession),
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

      // Bottom 5-second Undo Toast (⌘Z)
      undoToast
        ? React.createElement(
            'div',
            { className: 'dsh-ts-toast', role: 'status', 'aria-live': 'polite' },
            React.createElement('span', { style: { flex: '1 1 auto' } }, undoToast.message),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-ts-toast-undo',
                onClick: triggerUndo,
              },
              t(locale, 'toast.undo'),
            ),
          )
        : null,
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
    ctx.effect(registerLocales, 'dsh-mygo-task-sidebar:locales')
  } else {
    registerLocales()
  }

  const TaskSidebarBrowser = createTaskSidebarComponent(ctx)

  ctx.slots.inject('sidebar.workspaces', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspaces',
        priority: SIDEBAR_SLOT_PRIORITY,
      },
      TaskSidebarBrowser,
    ),
  )

  const SidebarNavSettingsSection = createSidebarNavSettingsSection(ctx)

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
}

/**
 * Shared React/DOM runtime bridge, DSH service interfaces, minimal 1.5px/1.55px
 * SVG icons, and time formatting helpers for `@dsh-sora/dsh-task-sidebar`.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/react-bridge
 */

import { type SessionEvalInput } from '../core/rules.ts'
import { resolveLocale, t, type SupportedLocale } from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  Component?: new (props: Record<string, unknown>) => {
    props: Record<string, unknown>
    state: Record<string, unknown>
    render(): unknown
  }
  Fragment?: unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useLayoutEffect?(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(init: T): { current: T }
  useSyncExternalStore?<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T
}

export interface ReactDomLike {
  createPortal?(children: unknown, container: Element): unknown
}

export function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

export function getReactDom(): ReactDomLike | null {
  if (typeof __dshRequire === 'function') {
    try {
      const dom = __dshRequire('react-dom') as ReactDomLike | undefined
      if (dom && typeof dom.createPortal === 'function') return dom
    } catch {
      // Fallback to inline rendering if react-dom is unavailable
    }
  }
  const g = globalThis as { __DSH_TEST_REACT_DOM__?: ReactDomLike }
  if (g.__DSH_TEST_REACT_DOM__ && typeof g.__DSH_TEST_REACT_DOM__.createPortal === 'function') {
    return g.__DSH_TEST_REACT_DOM__
  }
  return null
}

export interface SessionSummaryLike {
  readonly id: string
  readonly title?: string
  readonly displayTitle?: string
  readonly cwd?: string
  readonly parentId?: string
  readonly origin?: string
  readonly running?: boolean
  readonly retainedBy?: Readonly<Record<string, number>>
  readonly blank?: boolean
  readonly updatedAt?: number | string
  readonly createdAt?: number | string
  readonly completedAt?: number | string
  readonly lastActivityAt?: number | string
  readonly projectionValues?: Readonly<Record<string, unknown>>
}

export interface SessionListStateLike {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummaryLike>>
  readonly phase?: string
  readonly projectionsBySession?: Readonly<Record<string, unknown>>
}

export interface SessionStatusLike {
  readonly running?: boolean
  readonly pendingInteraction?: { readonly kind?: string } | null
  readonly completionUnread?: boolean
}

export interface WorkspaceViewLike {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly isDefault?: boolean
}

export interface WorkspaceSnapshotLike {
  readonly items: readonly WorkspaceViewLike[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
  readonly state?: string
  readonly phase?: string
}

export interface SessionsServiceLike {
  refresh?(): Promise<void>
  rename?(sessionId: string, title: string): Promise<unknown>
  renameSession?(sessionId: string, title: string): Promise<unknown>
  setTitle?(sessionId: string, title: string): Promise<unknown>
  updateTitle?(sessionId: string, title: string): Promise<unknown>
  search?(
    query: string,
    signal?: AbortSignal,
  ): Promise<{
    ok?: boolean
    value?: { items?: Array<{ sessionId: string; snippet?: string }>; hasMore?: boolean }
    items?: Array<{ sessionId: string; snippet?: string }>
  }>
}

export interface WorkspacesServiceLike {
  create?(input: { path: string }): Promise<unknown>
  rename?(workspaceId: string, title: string): Promise<unknown>
  renameSession?(sessionId: string, title: string): Promise<unknown>
  delete?(workspaceId: string): Promise<unknown>
  insertBefore?(workspaceId: string, beforeWorkspaceId?: string): Promise<unknown>
  insertSessionBefore?(workspaceId: string, sessionId: string, beforeSessionId?: string): Promise<unknown>
  archiveSession?(sessionId: string, opts?: { stopActivity?: boolean }): Promise<unknown>
  unarchiveSession?(sessionId: string): Promise<unknown>
  pinSession?(sessionId: string): Promise<unknown>
  unpinSession?(sessionId: string): Promise<unknown>
}

export interface UiWorkspaceServiceLike {
  openSession?(sessionId: string): unknown
  startSession?(workspaceId?: string, opts?: unknown): unknown
  renameSession?(sessionId: string, title: string): Promise<unknown>
  archiveSession?(sessionId: string, opts?: unknown): Promise<unknown>
  unarchiveSession?(sessionId: string): Promise<unknown>
  pinSession?(sessionId: string): Promise<unknown>
  unpinSession?(sessionId: string): Promise<unknown>
  pickDirectory?(): Promise<string | { path?: string } | null | undefined>
}

export interface RemoteServiceLike {
  $on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
}

export interface ObservableSourceLike {
  subscribe?(fn: () => void): (() => void) | void
  getSnapshot?(): unknown
}

export interface KeyedObservableSourceLike {
  subscribe?(key: string, fn: () => void): (() => void) | void
  getSnapshot?(key: string): unknown
}

export interface StoredSlotEntryLike {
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

export interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
  entriesOfSlot?(key: string): readonly StoredSlotEntryLike[]
  entries?(key: string): readonly StoredSlotEntryLike[]
  subscribe?(key: string, fn: () => void): () => void
}

export interface LocaleServiceLike {
  register?(ns: string, lang: string, dict: Record<string, string>): (() => void) | void
  bind?(ns: string): (key: string, ...args: unknown[]) => string
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

export interface ContextMenuItemDescriptorLike {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly run: () => void | Promise<void>
}

export interface ContextMenusServiceLike {
  register?(spec: {
    readonly id: string
    readonly target: string
    readonly order?: number
    readonly resolve: (targetValue: Record<string, unknown>) => readonly ContextMenuItemDescriptorLike[]
  }): () => void
}

export interface TaskSidebarClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
  readonly inject?: (deps: readonly string[], callback: (child: TaskSidebarClientContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly sessions?: SessionsServiceLike
  readonly workspaces?: WorkspacesServiceLike
  readonly uiWorkspace?: UiWorkspaceServiceLike
  readonly remote?: RemoteServiceLike
  readonly contextMenus?: ContextMenusServiceLike
}

export interface SlotPropsLike {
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

export interface EnrichedSession extends SessionEvalInput {
  readonly title: string
  readonly workspaceId: string | null
  readonly workspaceTitle: string
  readonly workspacePath: string | null
  readonly cwd: string | null
  readonly projectKey: string
  readonly errorSummary: string | null
  readonly blank: boolean
  readonly selected: boolean
}

export function safeGetService<T>(ctx: TaskSidebarClientContext, serviceName: string): T | undefined {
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

export function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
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

export function extractProjectionErrorSummary(projection: unknown): string | null {
  if (!projection || typeof projection !== 'object') return null
  const values = (projection as { values?: Record<string, unknown> }).values
  if (!values || typeof values !== 'object') return null
  const cont = values.conversationContinuation
  if (!cont || typeof cont !== 'object') return null
  const obj = cont as Record<string, unknown>
  for (const key of ['message', 'reason', 'error', 'summary']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim().slice(0, 180)
    }
  }
  return null
}

/** 1.5px / 1.55px fine-stroke minimal icons */
export function IconSvg(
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
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      ...(extra ?? {}),
    },
    ...paths.map((d, idx) => React.createElement('path', { key: idx, d })),
  )
}

export const ICONS = {
  folder: ['M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.6l1.2 1.5H12.5A1.25 1.25 0 0 1 13.75 5.75v6A1.25 1.25 0 0 1 12.5 13h-9A1.25 1.25 0 0 1 2.25 11.75v-7.5Z'],
  inbox: ['M2.5 9.25V4.5A1.5 1.5 0 0 1 4 3h8a1.5 1.5 0 0 1 1.5 1.5v4.75', 'M2.5 9.25h3.1l1.1 1.75h2.6l1.1-1.75h3.1v2.25A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5V9.25Z'],
  search: ['M7.25 12a4.75 4.75 0 1 0 0-9.5 4.75 4.75 0 0 0 0 9.5Z', 'M10.8 10.8 13.75 13.75'],
  plus: ['M8 3.25v9.5', 'M3.25 8h9.5'],
  sliders: ['M2.5 4.5h11', 'M2.5 8h11', 'M2.5 11.5h11', 'M5.5 3v3', 'M10.5 6.5v3', 'M7 10v3'],
  pin: ['M9.5 2.75 13.25 6.5 11.5 8.25 10.75 7.5 8.5 9.75 9.25 10.5 7.75 12 5.75 10 2.75 13', 'M5.75 10 3.75 8 5.25 6.5 6 7.25 8.25 5 7.5 4.25 9.5 2.75'],
  clock: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M8 5v3.25l2.25 1.25'],
  check: ['M3.25 8.25 6.4 11.4 12.75 4.75'],
  checkCircle: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M5.5 8.25 7.25 10 10.75 6.25'],
  reopen: ['M4.25 5.5H2.5V3.75', 'M2.75 5.25A5.5 5.5 0 1 1 3 10.5'],
  chevronDown: ['M4.25 6.25 8 10l3.75-3.75'],
  chevronRight: ['M6.25 4.25 10 8l-3.75 3.75'],
  chevronsUp: ['M4.25 7.5 8 3.75l3.75 3.75', 'M4.25 12 8 8.25 11.75 12'],
  chevronsDown: ['M4.25 4 8 7.75 11.75 4', 'M4.25 8.5 8 12.25 11.75 8.5'],
  folderPlus: [
    'M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.6l1.2 1.5H12.5A1.25 1.25 0 0 1 13.75 5.75v6A1.25 1.25 0 0 1 12.5 13h-9A1.25 1.25 0 0 1 2.25 11.75v-7.5Z',
    'M8 7v3.5',
    'M6.25 8.75h3.5',
  ],
  filter: ['M2.5 3.5h11L9.25 8.25v4l-2.5 1v-5L2.5 3.5Z'],
  close: ['M4 4l8 8', 'M12 4l-8 8'],
  pencil: ['M10.75 2.75 13.25 5.25 5.75 12.75 2.75 13.25 3.25 10.25 10.75 2.75Z'],
  more: ['M4 8h.01', 'M8 8h.01', 'M12 8h.01'],
  sortDesc: ['M8 3v10', 'M4.75 9.75 8 13l3.25-3.25'],
  sortAsc: ['M8 13V3', 'M4.75 6.25 8 3l3.25 3.25'],
  alertTriangle: ['M8 2.75 13.5 12.5H2.5L8 2.75Z', 'M8 6.5v3', 'M8 11.1h.01'],
  helpCircle: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M6.4 6.3a1.7 1.7 0 0 1 3.25.65c0 1.1-1.65 1.4-1.65 2.3', 'M8 11.2h.01'],
  xCircle: ['M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M6 6l4 4', 'M10 6l-4 4'],
  bell: ['M4.25 10.5h7.5L10.8 8.8V6.75a2.8 2.8 0 1 0-5.6 0V8.8l-.95 1.7Z', 'M6.8 12.25a1.25 1.25 0 0 0 2.4 0'],
  loader: ['M8 2.5a5.5 5.5 0 1 1-4.76 2.75'],
} as const

export function formatRelativeShort(tsMs: number, nowMs: number, locale: SupportedLocale): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000))
  if (diffSec < 60) return t(locale, 'time.justNow')
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay}d`
  const d = new Date(tsMs)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function formatRunningElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m${String(secs).padStart(2, '0')}s`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hrs}h${String(remMins).padStart(2, '0')}m`
}

export function formatExactDateTime(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—'
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function formatSnoozeTarget(
  until: string | null,
  locale: SupportedLocale,
  opts?: { readonly includeTime?: boolean },
): string {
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
  if (opts?.includeTime) return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function defaultCustomDatetimeValue(): string {
  const d = new Date(Date.now() + 2 * 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function renderHighlightedText(React: ReactLike, text: string, query: string): unknown {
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

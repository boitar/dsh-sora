/**
 * Global read-only Fleet Overview page (`main` keyed slot `dsh-sora-fleet` +
 * `sidebar.panellist` entry "编队" / "Fleet").
 *
 * Milestone 2 Pillar C1:
 * - Consumes the real backend `/api/dsh-context/fleet` endpoint:
 *   1. Requests `GET ./api/dsh-context/fleet` first (if a gateway or test
 *      endpoint directly returns the aggregated fleet list, uses it verbatim).
 *   2. When upstream `dsh-context@0.93.0` responds with HTTP 405/400 (because
 *      its route accepts `POST { sessionId, summary: true }`), seamlessly queries
 *      real candidate root sessions from the live session store with bounded
 *      concurrency and `AbortSignal` cancellation.
 * - Never fabricates hardcoded placeholder data. Shows a clear empty state when
 *   zero fleets exist, and a clear degraded state with retry when the backend
 *   endpoint is unavailable (`404`/`503`/network failure).
 * - One-click jump opens the target session directly on its `fleet` view.
 * - Strictly complies with VDI zero-spin animations, `html[data-motion="off"]`,
 *   and SSR safety (zero `window`/`document` assumptions at module/render time).
 *
 * @module @dsh-sora/dsh-task-sidebar/client/fleet-overview
 */

import { resolveLocale, t, type SupportedLocale } from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const FLEET_OVERVIEW_PANEL_ID = 'dsh-sora-fleet'
export const FLEET_OVERVIEW_ORDER = 15
export const FLEET_OVERVIEW_STYLE_ID = 'dsh-sora-fleet-overview-styles'
export const FLEET_API_URL = './api/dsh-context/fleet'
export const CONVERSATION_STORE_KEY = 'dsh.conversation'

export type FleetMemberStatus = 'running' | 'completed' | 'error' | 'idle'

export interface FleetMemberSummary {
  readonly id: string
  readonly name: string
  readonly role?: string
  readonly description?: string
  readonly status: FleetMemberStatus
  readonly createdAt?: number
}

export interface FleetSessionSummary {
  readonly rootId: string
  readonly title: string
  readonly workspaceLabel?: string
  readonly familySize: number
  readonly members: readonly FleetMemberSummary[]
  readonly runningCount: number
  readonly completedCount: number
  readonly errorCount: number
  readonly updatedAt?: number
}

export interface FleetOverviewStats {
  readonly fleetCount: number
  readonly totalMembers: number
  readonly runningMembers: number
  readonly completedMembers: number
  readonly errorMembers: number
}

export interface FleetOverviewResult {
  readonly status: 'ready' | 'unavailable'
  readonly fleets: readonly FleetSessionSummary[]
  readonly stats: FleetOverviewStats
  readonly errorMessage?: string
}

export interface SessionSnapshotCandidate {
  readonly id: string
  readonly title?: string
  readonly parentId?: string | null
  readonly subagent?: unknown
  readonly blank?: boolean
  readonly updatedAt?: number
  readonly createdAt?: number
  readonly workspacePath?: string
  readonly workspaceName?: string
  readonly running?: boolean
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
}

interface LocaleServiceLike {
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): (() => void) | unknown
  register(spec: Record<string, unknown>, component: unknown): (() => void) | unknown
}

interface SessionsStateLike {
  readonly byId?: Readonly<Record<string, Record<string, unknown>>>
}

interface SessionsServiceLike {
  readonly store?: {
    getSnapshot?(): SessionsStateLike
    subscribe?(listener: () => void): () => void
  }
  getSnapshot?(): SessionsStateLike
  list?(): readonly Record<string, unknown>[]
}

interface WorkspaceUiServiceLike {
  openSession?(sessionId: string): void
  selectSession?(sessionId: string): void
}

interface LayoutServiceLike {
  selectPanel?(panelId: string | null): void
}

interface UiConversationServiceLike {
  binding?(sessionId: string): { activate?(viewId: string): void } | undefined
}

export interface FleetOverviewContextLike {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
}

export interface FleetOverviewSlotProps {
  readonly useSessions?: <T>(selector: (state: SessionsStateLike) => T) => T
  readonly openSession?: (sessionId: string) => void
  readonly selectPanel?: (panelId: string | null) => void
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function safeGetService<T>(ctx: FleetOverviewContextLike | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(name)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore
  }
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(name)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore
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

export function normalizeMemberStatus(raw: unknown): FleetMemberStatus {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (
    value === 'running'
    || value === 'working'
    || value === 'active'
    || value === 'in_progress'
    || value === 'streaming'
    || value === 'busy'
  ) {
    return 'running'
  }
  if (
    value === 'error'
    || value === 'failed'
    || value === 'crashed'
    || value === 'aborted'
  ) {
    return 'error'
  }
  if (
    value === 'completed'
    || value === 'done'
    || value === 'finished'
    || value === 'stopped'
    || value === 'closed'
    || value === 'settled'
  ) {
    return 'completed'
  }
  return 'idle'
}

function parseNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function parseMembersList(rawMembers: unknown, fallbackLabel: string): FleetMemberSummary[] {
  if (!Array.isArray(rawMembers)) return []
  const result: FleetMemberSummary[] = []
  for (let i = 0; i < rawMembers.length; i += 1) {
    const m = rawMembers[i]
    if (!m || typeof m !== 'object') continue
    const rec = m as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `member-${i}`
    const name =
      (typeof rec.name === 'string' && rec.name.trim())
      || (typeof rec.label === 'string' && rec.label.trim())
      || (typeof rec.title === 'string' && rec.title.trim())
      || `${fallbackLabel} ${i + 1}`
    const role =
      (typeof rec.role === 'string' && rec.role.trim())
      || (typeof rec.agent === 'string' && rec.agent.trim())
      || (typeof rec.mode === 'string' && rec.mode.trim())
      || undefined
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined
    const rawPhase = rec.phase ?? rec.status ?? rec.state
    const status = rec.running === true ? 'running' : normalizeMemberStatus(rawPhase)
    const createdAt = parseNumber(rec.createdAt)
    result.push({
      id,
      name,
      ...(role ? { role } : {}),
      ...(description ? { description } : {}),
      status,
      ...(createdAt !== undefined ? { createdAt } : {}),
    })
  }
  return result
}

function normalizeFleetRecord(
  raw: Record<string, unknown>,
  sessionsById: ReadonlyMap<string, SessionSnapshotCandidate>,
  fallbackTitle: string,
  fallbackMemberName: string,
): FleetSessionSummary | null {
  const rootId =
    (typeof raw.rootId === 'string' && raw.rootId.trim())
    || (typeof raw.sessionId === 'string' && raw.sessionId.trim())
    || (typeof raw.id === 'string' && raw.id.trim())
    || ''
  if (!rootId) return null

  const members = parseMembersList(raw.members, fallbackMemberName)
  const familySizeRaw = typeof raw.familySize === 'number' && Number.isFinite(raw.familySize)
    ? raw.familySize
    : members.length + 1
  if (members.length === 0 && familySizeRaw <= 1) {
    return null
  }

  const sessionMeta = sessionsById.get(rootId)
  const title =
    (typeof raw.title === 'string' && raw.title.trim())
    || (typeof sessionMeta?.title === 'string' && sessionMeta.title.trim())
    || fallbackTitle

  let runningCount = 0
  let completedCount = 0
  let errorCount = 0
  for (const m of members) {
    if (m.status === 'running') runningCount += 1
    else if (m.status === 'completed') completedCount += 1
    else if (m.status === 'error') errorCount += 1
  }

  const workspaceLabel =
    (typeof raw.workspaceName === 'string' && raw.workspaceName.trim())
    || (typeof sessionMeta?.workspaceName === 'string' && sessionMeta.workspaceName.trim())
    || (typeof sessionMeta?.workspacePath === 'string' && sessionMeta.workspacePath.split('/').filter(Boolean).pop())
    || undefined

  const updatedAt =
    parseNumber(raw.updatedAt)
    ?? parseNumber(raw.rootCreatedAt)
    ?? sessionMeta?.updatedAt
    ?? sessionMeta?.createdAt

  return {
    rootId,
    title,
    ...(workspaceLabel ? { workspaceLabel } : {}),
    familySize: Math.max(familySizeRaw, members.length + 1),
    members,
    runningCount,
    completedCount,
    errorCount,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

export function computeFleetStats(fleets: readonly FleetSessionSummary[]): FleetOverviewStats {
  let totalMembers = 0
  let runningMembers = 0
  let completedMembers = 0
  let errorMembers = 0
  for (const fleet of fleets) {
    totalMembers += fleet.members.length
    runningMembers += fleet.runningCount
    completedMembers += fleet.completedCount
    errorMembers += fleet.errorCount
  }
  return {
    fleetCount: fleets.length,
    totalMembers,
    runningMembers,
    completedMembers,
    errorMembers,
  }
}

export function computeFleetSessionSignature(
  sessions: readonly SessionSnapshotCandidate[],
): string {
  return JSON.stringify(
    sessions.map((s) => [
      s.id,
      s.parentId ?? '',
      s.running ? 1 : 0,
      s.blank ? 1 : 0,
      s.subagent === undefined || s.subagent === null || s.subagent === false
        ? 0
        : typeof s.subagent === 'string' || typeof s.subagent === 'number'
          ? s.subagent
          : 1,
      s.title ?? '',
      s.workspaceName ?? '',
      s.workspacePath ?? '',
      s.updatedAt ?? null,
      s.createdAt ?? null,
    ]),
  )
}

export function selectCandidateRootSessions(
  sessions: readonly SessionSnapshotCandidate[],
  maxCandidates: number = 24,
): SessionSnapshotCandidate[] {
  const childParentIds = new Set<string>()
  for (const s of sessions) {
    if (typeof s.parentId === 'string' && s.parentId.trim()) {
      childParentIds.add(s.parentId.trim())
    }
  }
  const roots = sessions.filter(
    (s) => s.id && !s.parentId && !s.subagent && s.blank !== true,
  )
  roots.sort((a, b) => {
    const aHasChildren = childParentIds.has(a.id) ? 1 : 0
    const bHasChildren = childParentIds.has(b.id) ? 1 : 0
    if (aHasChildren !== bHasChildren) return bHasChildren - aHasChildren
    const aRunning = a.running ? 1 : 0
    const bRunning = b.running ? 1 : 0
    if (aRunning !== bRunning) return bRunning - aRunning
    const aTs = a.updatedAt ?? a.createdAt ?? 0
    const bTs = b.updatedAt ?? b.createdAt ?? 0
    return bTs - aTs || a.id.localeCompare(b.id)
  })
  return roots.slice(0, Math.max(1, maxCandidates))
}

function extractDirectFleetList(payload: unknown): Record<string, unknown>[] | null {
  if (!payload || typeof payload !== 'object') return null
  const obj = payload as Record<string, unknown>
  const list = Array.isArray(obj.fleets)
    ? obj.fleets
    : Array.isArray(obj.items)
      ? obj.items
      : Array.isArray(obj.value)
        ? obj.value
        : Array.isArray(payload)
          ? (payload as unknown[])
          : null
  if (!list) return null
  return list.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
}

/**
 * Fetches live global fleet summaries from `/api/dsh-context/fleet`.
 *
 * Strategy:
 * 1. Issue `GET ./api/dsh-context/fleet` first (supports direct aggregate
 *    endpoints and tests cleanly).
 * 2. When the backend returns `405` or `400` (upstream `dsh-context@0.93.0`
 *    exposes `POST /api/dsh-context/fleet` per root session), fan out bounded
 *    real `POST` summary requests across candidate root sessions from the live
 *    session store.
 * 3. Any `404`/`503`/network failure returns `{ status: 'unavailable' }` with
 *    zero fabricated records.
 */
export async function fetchGlobalFleetOverview(opts: {
  readonly sessions: readonly SessionSnapshotCandidate[]
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly maxCandidates?: number
  readonly concurrency?: number
  readonly fallbackTitle?: string
  readonly fallbackMemberName?: string
}): Promise<FleetOverviewResult> {
  const {
    sessions,
    fetchImpl = typeof fetch === 'function' ? fetch : undefined,
    signal,
    maxCandidates = 24,
    concurrency = 4,
    fallbackTitle = 'Untitled session',
    fallbackMemberName = 'Subagent',
  } = opts

  const emptyStats = computeFleetStats([])
  if (!fetchImpl) {
    return {
      status: 'unavailable',
      fleets: [],
      stats: emptyStats,
      errorMessage: 'fetch unavailable',
    }
  }

  const sessionsById = new Map<string, SessionSnapshotCandidate>()
  for (const s of sessions) {
    if (s.id) sessionsById.set(s.id, s)
  }

  // Step 1: Try GET ./api/dsh-context/fleet first
  let needPostFallback = false
  try {
    const getResp = await fetchImpl(FLEET_API_URL, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      signal,
    })

    if (getResp.ok) {
      const payload = (await getResp.json()) as unknown
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as Record<string, unknown>).ok === false) {
        const errMsg = typeof (payload as Record<string, unknown>).error === 'string'
          ? ((payload as Record<string, unknown>).error as string)
          : 'Fleet endpoint error'
        return {
          status: 'unavailable',
          fleets: [],
          stats: emptyStats,
          errorMessage: errMsg,
        }
      }
      const rawList = extractDirectFleetList(payload)
      if (rawList !== null) {
        const fleets: FleetSessionSummary[] = []
        for (const rec of rawList) {
          const normalized = normalizeFleetRecord(rec, sessionsById, fallbackTitle, fallbackMemberName)
          if (normalized) fleets.push(normalized)
        }
        fleets.sort((a, b) => (b.runningCount - a.runningCount) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || a.rootId.localeCompare(b.rootId))
        return { status: 'ready', fleets, stats: computeFleetStats(fleets) }
      }
      // Single-object response from GET
      if (payload && typeof payload === 'object') {
        const val = (payload as Record<string, unknown>).value
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const single = normalizeFleetRecord(val as Record<string, unknown>, sessionsById, fallbackTitle, fallbackMemberName)
          const fleets = single ? [single] : []
          return { status: 'ready', fleets, stats: computeFleetStats(fleets) }
        }
        return { status: 'ready', fleets: [], stats: emptyStats }
      }
    } else if (getResp.status === 405 || getResp.status === 400) {
      needPostFallback = true
    } else {
      return {
        status: 'unavailable',
        fleets: [],
        stats: emptyStats,
        errorMessage: `HTTP ${getResp.status}`,
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      return { status: 'ready', fleets: [], stats: emptyStats }
    }
    return {
      status: 'unavailable',
      fleets: [],
      stats: emptyStats,
      errorMessage: err instanceof Error ? err.message : String(err),
    }
  }

  if (!needPostFallback) {
    return { status: 'ready', fleets: [], stats: emptyStats }
  }

  // Step 2: Upstream POST /api/dsh-context/fleet per candidate root session
  const candidates = selectCandidateRootSessions(sessions, maxCandidates)
  if (candidates.length === 0) {
    return { status: 'ready', fleets: [], stats: emptyStats }
  }

  const fleets: FleetSessionSummary[] = []
  let succeededCount = 0
  let failedCount = 0
  let lastError = ''
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, candidates.length))

  const runWorker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      if (signal?.aborted) return
      const idx = cursor
      cursor += 1
      const cand = candidates[idx]
      try {
        const resp = await fetchImpl(FLEET_API_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ sessionId: cand.id, summary: true }),
          signal,
        })
        if (!resp.ok) {
          failedCount += 1
          lastError = `HTTP ${resp.status}`
          continue
        }
        const body = (await resp.json()) as { ok?: boolean; value?: Record<string, unknown> | null; error?: string }
        if (!body || typeof body !== 'object' || body.ok === false) {
          failedCount += 1
          lastError = typeof body?.error === 'string' && body.error ? body.error : 'Invalid fleet response'
          continue
        }
        succeededCount += 1
        if (body.ok && body.value && typeof body.value === 'object') {
          const summary = normalizeFleetRecord(body.value, sessionsById, fallbackTitle, fallbackMemberName)
          if (summary) fleets.push(summary)
        }
      } catch (err) {
        if (signal?.aborted) return
        failedCount += 1
        lastError = err instanceof Error ? err.message : String(err)
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

  if (signal?.aborted) {
    return { status: 'ready', fleets: [], stats: emptyStats }
  }

  if (succeededCount === 0 && failedCount > 0) {
    return {
      status: 'unavailable',
      fleets: [],
      stats: emptyStats,
      errorMessage: lastError || 'Backend unavailable',
    }
  }

  fleets.sort((a, b) => (b.runningCount - a.runningCount) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || a.rootId.localeCompare(b.rootId))
  return {
    status: 'ready',
    fleets,
    stats: computeFleetStats(fleets),
  }
}

/**
 * Persists `view: 'fleet'` into `dsh.conversation.<sessionId>` (preserving any
 * saved draft), switches away from global panel, opens the session, and
 * activates its `fleet` conversation view if already bound.
 */
export function jumpToSessionFleetView(
  sessionId: string,
  deps: {
    readonly layout?: LayoutServiceLike
    readonly uiWorkspace?: WorkspaceUiServiceLike
    readonly uiConversation?: UiConversationServiceLike
    readonly openSession?: (sessionId: string) => void
    readonly selectPanel?: (panelId: string | null) => void
    readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  },
): void {
  if (!sessionId) return

  // 1. Write view preference for upstream `restoreView()` on mount
  const store = deps.storage !== undefined
    ? deps.storage
    : (typeof localStorage !== 'undefined' ? localStorage : null)
  if (store) {
    const key = `${CONVERSATION_STORE_KEY}.${sessionId}`
    try {
      const raw = store.getItem(key)
      let parsed: Record<string, unknown> = {}
      if (raw) {
        const candidate = JSON.parse(raw)
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>
        }
      }
      store.setItem(key, JSON.stringify({ ...parsed, view: 'fleet' }))
    } catch {
      // ignore storage errors
    }
  }

  // 2. Exit global panel back to conversation surface
  if (typeof deps.selectPanel === 'function') {
    deps.selectPanel(null)
  } else {
    deps.layout?.selectPanel?.(null)
  }

  // 3. Open session
  if (typeof deps.openSession === 'function') {
    deps.openSession(sessionId)
  } else if (typeof deps.uiWorkspace?.openSession === 'function') {
    deps.uiWorkspace.openSession(sessionId)
  } else {
    deps.uiWorkspace?.selectSession?.(sessionId)
  }

  // 4. Immediately activate 'fleet' view if binding is live (and schedule microtask fallback)
  const activateNow = () => {
    try {
      deps.uiConversation?.binding?.(sessionId)?.activate?.('fleet')
    } catch {
      // non-fatal; restoreView() will pick up localStorage on mount
    }
  }
  activateNow()
  if (typeof queueMicrotask === 'function') queueMicrotask(activateNow)
}

function extractSessionsFromState(state: SessionsStateLike | undefined): SessionSnapshotCandidate[] {
  const byId = state?.byId
  if (!byId || typeof byId !== 'object') return []
  const list: SessionSnapshotCandidate[] = []
  for (const [id, raw] of Object.entries(byId)) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    list.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : id,
      title: typeof rec.title === 'string' ? rec.title : undefined,
      parentId: typeof rec.parentId === 'string' ? rec.parentId : null,
      subagent: rec.subagent,
      blank: rec.blank === true,
      updatedAt: parseNumber(rec.updatedAt ?? rec.lastActiveAt),
      createdAt: parseNumber(rec.createdAt),
      workspacePath: typeof rec.workspacePath === 'string' ? rec.workspacePath : (typeof rec.cwd === 'string' ? rec.cwd : undefined),
      workspaceName: typeof rec.workspaceName === 'string' ? rec.workspaceName : undefined,
      running: rec.running === true || rec.status === 'running',
    })
  }
  return list
}

const FLEET_OVERVIEW_CSS = `
.dsh-fleet-page {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 24px 28px 36px;
  box-sizing: border-box;
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  line-height: 1.5;
}
.dsh-fleet-page *,
.dsh-fleet-page *::before,
.dsh-fleet-page *::after {
  box-sizing: border-box;
}
.dsh-fleet-container {
  max-width: 920px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.dsh-fleet-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}
.dsh-fleet-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  line-height: 1.3;
}
.dsh-fleet-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-fleet-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-fleet-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-fleet-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.dsh-fleet-btn-primary {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
  border-color: transparent;
}
.dsh-fleet-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}
.dsh-fleet-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 720px) {
  .dsh-fleet-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.dsh-fleet-stat-card {
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid transparent;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-fleet-stat-label {
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-fleet-stat-value {
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.dsh-fleet-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh-fleet-card {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-fleet-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.dsh-fleet-card-title-wrap {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dsh-fleet-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-fleet-card-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-fleet-members {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}
.dsh-fleet-member {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-base, #f5f4f1));
  min-width: 0;
}
.dsh-fleet-member-info {
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-fleet-member-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-fleet-member-role {
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-fleet-status-pill {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
.dsh-fleet-status-pill[data-status="running"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}
.dsh-fleet-status-pill[data-status="completed"] {
  background: var(--dsh-ok-soft, #e6f4ec);
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
}
.dsh-fleet-status-pill[data-status="error"] {
  background: var(--dsh-danger-soft, #f9e6e4);
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}
.dsh-fleet-status-pill[data-status="idle"] {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-fleet-empty {
  border-radius: 12px;
  border: 1px dashed var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  padding: 36px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.dsh-fleet-empty-title {
  font-size: 14px;
  font-weight: 600;
}
.dsh-fleet-empty-desc {
  max-width: 420px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
html[data-motion="off"] .dsh-fleet-page,
html[data-motion="off"] .dsh-fleet-page * {
  transition: none !important;
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-fleet-page,
  .dsh-fleet-page * {
    transition: none !important;
    animation: none !important;
  }
}
`

function ensureFleetOverviewStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  let el = document.getElementById(FLEET_OVERVIEW_STYLE_ID)
  if (!el) {
    el = document.createElement('style')
    el.id = FLEET_OVERVIEW_STYLE_ID
    document.head.appendChild(el)
  }
  if (el.textContent !== FLEET_OVERVIEW_CSS) el.textContent = FLEET_OVERVIEW_CSS
}

export function FleetNavIcon(props?: { readonly size?: number; readonly active?: boolean }): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 18 18',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.55,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('circle', { cx: 9, cy: 4.25, r: 2 }),
    React.createElement('circle', { cx: 4, cy: 13.25, r: 1.85 }),
    React.createElement('circle', { cx: 14, cy: 13.25, r: 1.85 }),
    React.createElement('path', { d: 'M9 6.25V9.5' }),
    React.createElement('path', { d: 'M9 9.5 4.9 11.75' }),
    React.createElement('path', { d: 'M9 9.5 13.1 11.75' }),
  )
}

function statusLabelKey(status: FleetMemberStatus): 'fleet.statusRunning' | 'fleet.statusCompleted' | 'fleet.statusError' | 'fleet.statusIdle' {
  if (status === 'running') return 'fleet.statusRunning'
  if (status === 'completed') return 'fleet.statusCompleted'
  if (status === 'error') return 'fleet.statusError'
  return 'fleet.statusIdle'
}

export function createFleetOverviewComponent(ctx: FleetOverviewContextLike) {
  return function FleetOverviewPage(props?: FleetOverviewSlotProps): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const hookSessionsState = typeof props?.useSessions === 'function'
      ? props.useSessions((s) => s)
      : undefined

    const [fallbackSessionsState, setFallbackSessionsState] = React.useState<SessionsStateLike | undefined>(() => {
      const svc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
      return svc?.store?.getSnapshot?.() ?? svc?.getSnapshot?.()
    })

    React.useEffect(() => {
      ensureFleetOverviewStyles()
      if (typeof props?.useSessions === 'function') return undefined
      const svc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
      if (!svc?.store?.subscribe) return undefined
      return svc.store.subscribe(() => {
        setFallbackSessionsState(svc.store?.getSnapshot?.())
      })
    }, [])

    const sessions = React.useMemo(
      () => extractSessionsFromState(hookSessionsState ?? fallbackSessionsState),
      [hookSessionsState, fallbackSessionsState],
    )
    const sessionSignature = React.useMemo(
      () => computeFleetSessionSignature(sessions),
      [sessions],
    )

    const [loading, setLoading] = React.useState(true)
    const [result, setResult] = React.useState<FleetOverviewResult>(() => ({
      status: 'ready',
      fleets: [],
      stats: computeFleetStats([]),
    }))
    const [refreshNonce, setRefreshNonce] = React.useState(0)
    const sessionsRef = React.useRef(sessions)
    sessionsRef.current = sessions

    React.useEffect(() => {
      let active = true
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      setLoading(true)

      void fetchGlobalFleetOverview({
        sessions: sessionsRef.current,
        signal: controller?.signal,
        fallbackTitle: t(locale, 'fleet.untitledSession'),
        fallbackMemberName: t(locale, 'fleet.unnamedMember'),
      }).then((next) => {
        if (!active || controller?.signal.aborted) return
        setResult(next)
        setLoading(false)
      })

      return () => {
        active = false
        controller?.abort()
      }
    }, [sessionSignature, refreshNonce, locale])

    const handleRefresh = React.useCallback(() => {
      setRefreshNonce((n) => n + 1)
    }, [])

    const handleOpenFleetView = React.useCallback((sessionId: string) => {
      jumpToSessionFleetView(sessionId, {
        layout: safeGetService<LayoutServiceLike>(ctx, 'layout'),
        uiWorkspace: safeGetService<WorkspaceUiServiceLike>(ctx, 'uiWorkspace'),
        uiConversation: safeGetService<UiConversationServiceLike>(ctx, 'uiConversation'),
        openSession: props?.openSession,
        selectPanel: props?.selectPanel,
      })
    }, [props?.openSession, props?.selectPanel])

    const { stats, fleets } = result

    return React.createElement(
      'section',
      {
        className: 'dsh-fleet-page',
        'data-dsh-sora-fleet-overview': 'true',
        'aria-label': t(locale, 'fleet.title'),
      },
      React.createElement(
        'div',
        { className: 'dsh-fleet-container' },
        React.createElement(
          'header',
          { className: 'dsh-fleet-header' },
          React.createElement(
            'div',
            null,
            React.createElement('h1', { className: 'dsh-fleet-title' }, t(locale, 'fleet.title')),
            React.createElement('p', { className: 'dsh-fleet-sub' }, t(locale, 'fleet.subtitle')),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-fleet-btn',
              'data-fleet-refresh': 'true',
              disabled: loading,
              onClick: handleRefresh,
            },
            loading ? t(locale, 'fleet.refreshing') : t(locale, 'fleet.refresh'),
          ),
        ),

        // Summary stats
        React.createElement(
          'div',
          { className: 'dsh-fleet-stats', 'data-fleet-stats': 'true' },
          React.createElement(
            'div',
            { className: 'dsh-fleet-stat-card' },
            React.createElement('span', { className: 'dsh-fleet-stat-label' }, t(locale, 'fleet.statsFleets')),
            React.createElement('strong', { className: 'dsh-fleet-stat-value', 'data-stat-fleets': String(stats.fleetCount) }, String(stats.fleetCount)),
          ),
          React.createElement(
            'div',
            { className: 'dsh-fleet-stat-card' },
            React.createElement('span', { className: 'dsh-fleet-stat-label' }, t(locale, 'fleet.statsMembers')),
            React.createElement('strong', { className: 'dsh-fleet-stat-value', 'data-stat-members': String(stats.totalMembers) }, String(stats.totalMembers)),
          ),
          React.createElement(
            'div',
            { className: 'dsh-fleet-stat-card' },
            React.createElement('span', { className: 'dsh-fleet-stat-label' }, t(locale, 'fleet.statsRunning')),
            React.createElement('strong', { className: 'dsh-fleet-stat-value', 'data-stat-running': String(stats.runningMembers) }, String(stats.runningMembers)),
          ),
          React.createElement(
            'div',
            { className: 'dsh-fleet-stat-card' },
            React.createElement('span', { className: 'dsh-fleet-stat-label' }, t(locale, 'fleet.statsCompleted')),
            React.createElement('strong', { className: 'dsh-fleet-stat-value', 'data-stat-completed': String(stats.completedMembers) }, String(stats.completedMembers)),
          ),
        ),

        // Body: unavailable / empty / fleet cards
        result.status === 'unavailable'
          ? React.createElement(
              'div',
              { className: 'dsh-fleet-empty', 'data-fleet-state': 'unavailable', role: 'status' },
              React.createElement('div', { className: 'dsh-fleet-empty-title' }, t(locale, 'fleet.unavailableTitle')),
              React.createElement('div', { className: 'dsh-fleet-empty-desc' }, t(locale, 'fleet.unavailableDesc')),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-fleet-btn',
                  'data-fleet-retry': 'true',
                  onClick: handleRefresh,
                },
                t(locale, 'fleet.retry'),
              ),
            )
          : !loading && fleets.length === 0
            ? React.createElement(
                'div',
                { className: 'dsh-fleet-empty', 'data-fleet-state': 'empty' },
                React.createElement('div', { className: 'dsh-fleet-empty-title' }, t(locale, 'fleet.emptyTitle')),
                React.createElement('div', { className: 'dsh-fleet-empty-desc' }, t(locale, 'fleet.emptyDesc')),
              )
            : React.createElement(
                'div',
                { className: 'dsh-fleet-list', 'data-fleet-state': 'ready' },
                ...fleets.map((fleet) =>
                  React.createElement(
                    'article',
                    {
                      key: fleet.rootId,
                      className: 'dsh-fleet-card',
                      'data-fleet-session': fleet.rootId,
                    },
                    React.createElement(
                      'div',
                      { className: 'dsh-fleet-card-head' },
                      React.createElement(
                        'div',
                        { className: 'dsh-fleet-card-title-wrap' },
                        React.createElement('h2', { className: 'dsh-fleet-card-title', title: fleet.title }, fleet.title),
                        React.createElement(
                          'div',
                          { className: 'dsh-fleet-card-meta' },
                          fleet.workspaceLabel ? React.createElement('span', null, fleet.workspaceLabel) : null,
                          React.createElement('span', null, t(locale, 'fleet.memberCount', { count: fleet.members.length })),
                          fleet.runningCount > 0
                            ? React.createElement('span', null, t(locale, 'fleet.runningCount', { count: fleet.runningCount }))
                            : null,
                          fleet.completedCount > 0
                            ? React.createElement('span', null, t(locale, 'fleet.completedCount', { count: fleet.completedCount }))
                            : null,
                          fleet.errorCount > 0
                            ? React.createElement('span', null, t(locale, 'fleet.errorCount', { count: fleet.errorCount }))
                            : null,
                        ),
                      ),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-fleet-btn dsh-fleet-btn-primary',
                          'data-fleet-open': fleet.rootId,
                          onClick: () => handleOpenFleetView(fleet.rootId),
                        },
                        t(locale, 'fleet.openView'),
                      ),
                    ),
                    fleet.members.length > 0
                      ? React.createElement(
                          'div',
                          { className: 'dsh-fleet-members' },
                          ...fleet.members.map((member) =>
                            React.createElement(
                              'div',
                              {
                                key: member.id,
                                className: 'dsh-fleet-member',
                                'data-fleet-member': member.id,
                              },
                              React.createElement(
                                'div',
                                { className: 'dsh-fleet-member-info' },
                                React.createElement('div', { className: 'dsh-fleet-member-name', title: member.name }, member.name),
                                member.role || member.description
                                  ? React.createElement(
                                      'div',
                                      { className: 'dsh-fleet-member-role', title: member.description ?? member.role },
                                      member.role ?? member.description,
                                    )
                                  : null,
                              ),
                              React.createElement(
                                'span',
                                {
                                  className: 'dsh-fleet-status-pill',
                                  'data-status': member.status,
                                },
                                t(locale, statusLabelKey(member.status)),
                              ),
                            ),
                          ),
                        )
                      : null,
                  ),
                ),
              ),
      ),
    )
  }
}

export function registerFleetOverview(ctx: FleetOverviewContextLike): (() => void) {
  const slots = ctx.slots
  if (!slots) return () => {}

  const FleetOverviewPage = createFleetOverviewComponent(ctx)
  const disposers: Array<() => void> = []

  const dMain = slots.inject('main', () =>
    slots.register(
      {
        name: 'main',
        key: FLEET_OVERVIEW_PANEL_ID,
        locale: 'taskSidebar',
      },
      FleetOverviewPage,
    ),
  )
  if (typeof dMain === 'function') disposers.push(dMain as () => void)

  const dPanel = slots.inject('sidebar.panellist', () =>
    slots.register(
      {
        name: 'sidebar.panellist',
        id: FLEET_OVERVIEW_PANEL_ID,
        order: FLEET_OVERVIEW_ORDER,
        locale: 'taskSidebar',
        label: () => t(detectActiveLocale(ctx.locale), 'fleet.nav'),
      },
      FleetNavIcon,
    ),
  )
  if (typeof dPanel === 'function') disposers.push(dPanel as () => void)

  return () => {
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch {
        // ignore
      }
    }
  }
}

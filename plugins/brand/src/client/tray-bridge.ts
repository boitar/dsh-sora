/**
 * Same-origin desktop-shell bridge client for system tray close-window policy
 * and live background activity status sync (`/__dsh_sora/api/tray-*`).
 *
 * Strictly zero `node:*` imports (browser-safe).
 * @module @dsh-sora/dsh-brand/client/tray-bridge
 */

import {
  BRIDGE_HEADER_NAME,
  CSRF_HEADER_NAME,
  fetchBridgeConfig,
  type FetchLike,
} from './dsh-home-bridge.ts'

export const TRAY_SETTINGS_PATH = '/__dsh_sora/api/tray-settings'
export const TRAY_STATUS_PATH = '/__dsh_sora/api/tray-status'

export type WindowClosePolicy = 'auto' | 'always' | 'quit'

export interface TrayStatusSnapshot {
  readonly activeTasks: number
  readonly pendingApprovals: number
  readonly activeSchedules: number
  readonly summary: string
}

export interface TraySettingsState {
  readonly supported: boolean
  readonly policy: WindowClosePolicy
  readonly status: TrayStatusSnapshot
}

export interface SubscribableStoreLike<T = unknown> {
  getSnapshot?(): T
  subscribe?(listener: () => void): (() => void) | void
  readonly store?: {
    getSnapshot?(): T
    subscribe?(listener: () => void): (() => void) | void
  }
  list?(): readonly unknown[]
}

export interface TrayActivitySources {
  readonly sessionsSnapshot?: unknown
  readonly sessionStatusSnapshot?: unknown
  readonly schedulesSnapshot?: unknown
}

const EMPTY_STATUS: TrayStatusSnapshot = {
  activeTasks: 0,
  pendingApprovals: 0,
  activeSchedules: 0,
  summary: '',
}

export function normalizeWindowClosePolicy(raw: unknown): WindowClosePolicy {
  if (raw === 'always' || raw === 'quit' || raw === 'auto') return raw
  return 'auto'
}

function normalizeStatus(raw: unknown): TrayStatusSnapshot {
  if (!raw || typeof raw !== 'object') return EMPTY_STATUS
  const obj = raw as Record<string, unknown>
  const clamp = (v: unknown): number => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 0
    return Math.min(10000, Math.floor(v))
  }
  return {
    activeTasks: clamp(obj.activeTasks),
    pendingApprovals: clamp(obj.pendingApprovals),
    activeSchedules: clamp(obj.activeSchedules),
    summary: typeof obj.summary === 'string' ? obj.summary.slice(0, 160) : '',
  }
}

function hasPendingInteraction(raw: unknown): boolean {
  if (!raw) return false
  if (typeof raw === 'string') return raw.trim().length > 0
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    if (typeof rec.kind === 'string' && rec.kind.trim().length > 0) return true
    return Object.keys(rec).length > 0
  }
  return false
}

function isRunningEntry(raw: Record<string, unknown>): boolean {
  if (raw.running === true) return true
  if (typeof raw.status === 'string') {
    const s = raw.status.trim().toLowerCase()
    if (s === 'running' || s === 'working' || s === 'streaming' || s === 'busy') return true
  }
  return false
}

/**
 * Pure aggregator extracting non-sensitive `{ activeTasks, pendingApprovals, activeSchedules, summary }`
 * counts from DSH client `sessions`, `sessionStatus`, and optional `schedules` snapshots.
 */
export function computeTrayActivityStatus(sources: TrayActivitySources): TrayStatusSnapshot {
  const runningIds = new Set<string>()
  const pendingIds = new Set<string>()

  const inspectSessionRecord = (id: string, val: unknown): void => {
    if (!val || typeof val !== 'object') return
    const rec = val as Record<string, unknown>
    const key = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : id
    if (isRunningEntry(rec)) runningIds.add(key)
    if (hasPendingInteraction(rec.pendingInteraction) || rec.pendingApproval === true) {
      pendingIds.add(key)
    }
  }

  // 1. Inspect `sessions` snapshot ({ byId } or Array)
  const sess = sources.sessionsSnapshot
  if (Array.isArray(sess)) {
    sess.forEach((item, idx) => inspectSessionRecord(`s-${idx}`, item))
  } else if (sess && typeof sess === 'object') {
    const byId = (sess as { readonly byId?: unknown }).byId
    if (byId && typeof byId === 'object' && !Array.isArray(byId)) {
      for (const [id, item] of Object.entries(byId as Record<string, unknown>)) {
        inspectSessionRecord(id, item)
      }
    }
  }

  // 2. Inspect `sessionStatus` snapshot (Map<sessionId, status> or Record<sessionId, status>)
  const st = sources.sessionStatusSnapshot
  if (st instanceof Map) {
    for (const [id, item] of st.entries()) {
      inspectSessionRecord(String(id), item)
    }
  } else if (st && typeof st === 'object' && !Array.isArray(st)) {
    for (const [id, item] of Object.entries(st as Record<string, unknown>)) {
      inspectSessionRecord(id, item)
    }
  }

  // 3. Inspect `schedules` / `routines` snapshot (Array, Map, or { items })
  let activeSchedules = 0
  const rawSched = sources.schedulesSnapshot
  const schedItems: unknown[] = Array.isArray(rawSched)
    ? rawSched
    : rawSched instanceof Map
      ? [...rawSched.values()]
      : rawSched && typeof rawSched === 'object' && Array.isArray((rawSched as { readonly items?: unknown }).items)
        ? ((rawSched as { readonly items: unknown[] }).items)
        : []

  for (const item of schedItems) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.enabled === false || rec.paused === true || rec.active === false) continue
    if (typeof rec.status === 'string') {
      const s = rec.status.trim().toLowerCase()
      if (s === 'disabled' || s === 'paused' || s === 'stopped' || s === 'archived' || s === 'completed') {
        continue
      }
    }
    activeSchedules += 1
  }

  return {
    activeTasks: Math.min(10000, runningIds.size),
    pendingApprovals: Math.min(10000, pendingIds.size),
    activeSchedules: Math.min(10000, activeSchedules),
    summary: '',
  }
}

export async function fetchTraySettings(
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<TraySettingsState> {
  const unavailable: TraySettingsState = {
    supported: false,
    policy: 'auto',
    status: EMPTY_STATUS,
  }
  if (typeof fetchImpl !== 'function') return unavailable
  try {
    const resp = await fetchImpl(TRAY_SETTINGS_PATH, {
      method: 'GET',
      headers: { [BRIDGE_HEADER_NAME]: '1' },
      cache: 'no-store',
    })
    if (!resp.ok) return unavailable
    const data = (await resp.json().catch(() => null)) as {
      ok?: boolean
      supported?: boolean
      policy?: unknown
      status?: unknown
    } | null
    if (!data || !data.supported) return unavailable
    return {
      supported: true,
      policy: normalizeWindowClosePolicy(data.policy),
      status: normalizeStatus(data.status),
    }
  } catch {
    return unavailable
  }
}

export async function updateTrayPolicy(
  csrfToken: string,
  policy: WindowClosePolicy,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<TraySettingsState> {
  const resp = await fetchImpl(TRAY_SETTINGS_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [BRIDGE_HEADER_NAME]: '1',
      [CSRF_HEADER_NAME]: csrfToken,
    },
    body: JSON.stringify({ policy }),
  })
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean
    supported?: boolean
    policy?: unknown
    status?: unknown
    error?: string
  }
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return {
    supported: Boolean(data.supported),
    policy: normalizeWindowClosePolicy(data.policy),
    status: normalizeStatus(data.status),
  }
}

export async function syncTrayStatus(
  csrfToken: string,
  status: Partial<TrayStatusSnapshot>,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<boolean> {
  if (!csrfToken || typeof fetchImpl !== 'function') return false
  try {
    const resp = await fetchImpl(TRAY_STATUS_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [BRIDGE_HEADER_NAME]: '1',
        [CSRF_HEADER_NAME]: csrfToken,
      },
      body: JSON.stringify({
        activeTasks: Math.max(0, Math.floor(status.activeTasks ?? 0)),
        pendingApprovals: Math.max(0, Math.floor(status.pendingApprovals ?? 0)),
        activeSchedules: Math.max(0, Math.floor(status.activeSchedules ?? 0)),
        summary: typeof status.summary === 'string' ? status.summary.slice(0, 160) : '',
      }),
    })
    return resp.ok
  } catch {
    return false
  }
}

function readStoreSnapshot(svc: SubscribableStoreLike | undefined): unknown {
  if (!svc || typeof svc !== 'object') return undefined
  try {
    if (typeof svc.store?.getSnapshot === 'function') return svc.store.getSnapshot()
    if (typeof svc.getSnapshot === 'function') return svc.getSnapshot()
    if (typeof svc.list === 'function') return svc.list()
  } catch {
    // ignore store read failure
  }
  return undefined
}

function subscribeStore(svc: SubscribableStoreLike | undefined, listener: () => void): (() => void) | null {
  if (!svc || typeof svc !== 'object') return null
  try {
    const unsub =
      typeof svc.store?.subscribe === 'function'
        ? svc.store.subscribe(listener)
        : typeof svc.subscribe === 'function'
          ? svc.subscribe(listener)
          : undefined
    return typeof unsub === 'function' ? unsub : null
  } catch {
    return null
  }
}

export interface TrayStatusReporter {
  start(): Promise<void>
  attachStore(kind: 'sessions' | 'sessionStatus' | 'schedules', store: SubscribableStoreLike | undefined): () => void
  pushSnapshots(partial: TrayActivitySources): void
  flushNow(): Promise<void>
  dispose(): void
}

export interface TrayStatusReporterOptions {
  readonly fetchImpl?: FetchLike
  readonly debounceMs?: number
}

/**
 * Long-lived client status reporter that bootstraps the desktop tray bridge,
 * performs an initial `syncTrayStatus`, and streams deduplicated + debounced
 * `{ activeTasks, pendingApprovals, activeSchedules, summary }` updates to
 * `/__dsh_sora/api/tray-status`. Degrades silently in standalone Web mode.
 */
export function createTrayStatusReporter(options: TrayStatusReporterOptions = {}): TrayStatusReporter {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const debounceMs = typeof options.debounceMs === 'number' && options.debounceMs >= 0 ? options.debounceMs : 120

  let disposed = false
  let supported = false
  let csrfToken = ''
  let lastSentKey = ''
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  const stores: {
    sessions?: SubscribableStoreLike
    sessionStatus?: SubscribableStoreLike
    schedules?: SubscribableStoreLike
  } = {}
  const pushed: {
    sessionsSnapshot?: unknown
    sessionStatusSnapshot?: unknown
    schedulesSnapshot?: unknown
  } = {}
  const unsubs = new Set<() => void>()

  const currentStatus = (): TrayStatusSnapshot =>
    computeTrayActivityStatus({
      sessionsSnapshot: pushed.sessionsSnapshot !== undefined ? pushed.sessionsSnapshot : readStoreSnapshot(stores.sessions),
      sessionStatusSnapshot:
        pushed.sessionStatusSnapshot !== undefined ? pushed.sessionStatusSnapshot : readStoreSnapshot(stores.sessionStatus),
      schedulesSnapshot: pushed.schedulesSnapshot !== undefined ? pushed.schedulesSnapshot : readStoreSnapshot(stores.schedules),
    })

  const statusKey = (s: TrayStatusSnapshot): string =>
    `${s.activeTasks}|${s.pendingApprovals}|${s.activeSchedules}|${s.summary}`

  const sendIfChanged = async (force: boolean = false): Promise<void> => {
    if (disposed || !supported || !csrfToken) return
    const next = currentStatus()
    const key = statusKey(next)
    if (!force && key === lastSentKey) return
    lastSentKey = key
    await syncTrayStatus(csrfToken, next, fetchImpl)
  }

  const scheduleSend = (): void => {
    if (disposed || !supported || !csrfToken) return
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (debounceMs === 0) {
      void sendIfChanged(false)
      return
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void sendIfChanged(false)
    }, debounceMs)
  }

  return {
    async start(): Promise<void> {
      if (disposed || typeof fetchImpl !== 'function') return
      try {
        const [bridgeCfg, trayCfg] = await Promise.all([
          fetchBridgeConfig(fetchImpl),
          fetchTraySettings(fetchImpl),
        ])
        if (disposed) return
        if (!bridgeCfg.available || !bridgeCfg.csrfToken || !trayCfg.supported) {
          supported = false
          return
        }
        supported = true
        csrfToken = bridgeCfg.csrfToken
        await sendIfChanged(true)
      } catch {
        supported = false
      }
    },

    attachStore(kind, store): () => void {
      if (disposed || !store) return () => {}
      stores[kind] = store
      const unsub = subscribeStore(store, () => {
        // Clear any stale React hook override for this kind when store emits directly
        if (kind === 'sessions') pushed.sessionsSnapshot = undefined
        else if (kind === 'sessionStatus') pushed.sessionStatusSnapshot = undefined
        else pushed.schedulesSnapshot = undefined
        scheduleSend()
      })
      if (unsub) unsubs.add(unsub)
      scheduleSend()
      return () => {
        if (stores[kind] === store) delete stores[kind]
        if (unsub) {
          unsubs.delete(unsub)
          try { unsub() } catch { /* ignore */ }
        }
      }
    },

    pushSnapshots(partial): void {
      if (disposed) return
      if ('sessionsSnapshot' in partial) pushed.sessionsSnapshot = partial.sessionsSnapshot
      if ('sessionStatusSnapshot' in partial) pushed.sessionStatusSnapshot = partial.sessionStatusSnapshot
      if ('schedulesSnapshot' in partial) pushed.schedulesSnapshot = partial.schedulesSnapshot
      scheduleSend()
    },

    async flushNow(): Promise<void> {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      await sendIfChanged(false)
    },

    dispose(): void {
      disposed = true
      supported = false
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      for (const fn of unsubs) {
        try { fn() } catch { /* ignore */ }
      }
      unsubs.clear()
    },
  }
}

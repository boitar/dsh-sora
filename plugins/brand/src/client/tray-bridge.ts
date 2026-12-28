/**
 * Same-origin desktop-shell bridge client for system tray close-window policy
 * and runtime background activity status sync.
 *
 * Strictly zero `node:*` imports (browser-safe).
 * @module @dsh-sora/dsh-brand/client/tray-bridge
 */

import {
  BRIDGE_HEADER_NAME,
  CSRF_HEADER_NAME,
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

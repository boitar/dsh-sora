/**
 * Same-origin desktop-shell bridge client for inspecting and relocating $DSH_HOME.
 * @module @dsh-sora/dsh-brand/client/dsh-home-bridge
 */

export const BRIDGE_HEADER_NAME = 'X-DSH-Sora-Bridge'
export const CSRF_HEADER_NAME = 'X-DSH-Sora-CSRF'
export const BRIDGE_CONFIG_PATH = '/__dsh_sora/api/bridge-config'
export const PICK_DIRECTORY_PATH = '/__dsh_sora/api/pick-directory'
export const DSH_HOME_INSPECT_PATH = '/__dsh_sora/api/dsh-home/inspect'
export const DSH_HOME_APPLY_PATH = '/__dsh_sora/api/dsh-home/apply'

export type DSHHomeSource = 'default' | 'shell-config' | 'env' | 'cli'
export type DSHHomeApplyMode = 'migrate' | 'switch'

export interface BridgeConfigState {
  readonly available: boolean
  readonly csrfToken: string
  readonly dshHome: string
  readonly dshHomeSource: DSHHomeSource
  readonly defaultDshHome: string
  readonly canChangeDshHome: boolean
  readonly pickDirectory: boolean
  readonly manageDshHome: boolean
}

export interface DSHHomeInspectReport {
  readonly ok: boolean
  readonly currentDir: string
  readonly targetDir: string
  readonly canSwitch: boolean
  readonly canMigrate: boolean
  readonly blockedCode?: string
  readonly blockedReason?: string
  readonly migrateBlockedCode?: string
  readonly migrateBlockedReason?: string
  readonly targetExists: boolean
  readonly targetEmpty: boolean
  readonly targetEntryCount: number
  readonly sourceFileCount: number
  readonly sourceBytes: number
  readonly freeBytes: number
  readonly requiredBytes: number
  readonly hasEnoughSpace: boolean
  readonly writable: boolean
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function normalizeSource(raw: unknown): DSHHomeSource {
  if (raw === 'shell-config' || raw === 'env' || raw === 'cli') return raw
  return 'default'
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return idx === 0 ? `${Math.round(val)} ${units[idx]}` : `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`
}

export async function fetchBridgeConfig(fetchImpl: FetchLike = globalThis.fetch): Promise<BridgeConfigState> {
  const unavailable: BridgeConfigState = {
    available: false,
    csrfToken: '',
    dshHome: '',
    dshHomeSource: 'default',
    defaultDshHome: '',
    canChangeDshHome: false,
    pickDirectory: false,
    manageDshHome: false,
  }
  if (typeof fetchImpl !== 'function') return unavailable
  try {
    const resp = await fetchImpl(BRIDGE_CONFIG_PATH, {
      method: 'GET',
      headers: { [BRIDGE_HEADER_NAME]: '1' },
      cache: 'no-store',
    })
    if (!resp.ok) return unavailable
    const data = (await resp.json()) as {
      ok?: boolean
      csrfToken?: string
      dshHome?: string
      dshHomeSource?: string
      defaultDshHome?: string
      canChangeDshHome?: boolean
      capabilities?: {
        pickDirectory?: boolean
        manageDshHome?: boolean
      }
    }
    if (!data?.ok || typeof data.csrfToken !== 'string' || !data.csrfToken) {
      return unavailable
    }
    return {
      available: true,
      csrfToken: data.csrfToken,
      dshHome: typeof data.dshHome === 'string' ? data.dshHome : '',
      dshHomeSource: normalizeSource(data.dshHomeSource),
      defaultDshHome: typeof data.defaultDshHome === 'string' ? data.defaultDshHome : '',
      canChangeDshHome: Boolean(data.canChangeDshHome),
      pickDirectory: Boolean(data.capabilities?.pickDirectory),
      manageDshHome: Boolean(data.capabilities?.manageDshHome),
    }
  } catch {
    return unavailable
  }
}

export async function pickTargetDirectory(
  csrfToken: string,
  title: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<{ readonly canceled: boolean; readonly path: string }> {
  const resp = await fetchImpl(PICK_DIRECTORY_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [BRIDGE_HEADER_NAME]: '1',
      [CSRF_HEADER_NAME]: csrfToken,
    },
    body: JSON.stringify({ title }),
  })
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean
    canceled?: boolean
    path?: string
    error?: string
  }
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return {
    canceled: Boolean(data.canceled || !data.path),
    path: typeof data.path === 'string' ? data.path : '',
  }
}

export async function inspectDshHome(
  csrfToken: string,
  targetDir: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<DSHHomeInspectReport> {
  const resp = await fetchImpl(DSH_HOME_INSPECT_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [BRIDGE_HEADER_NAME]: '1',
      [CSRF_HEADER_NAME]: csrfToken,
    },
    body: JSON.stringify({ targetDir }),
  })
  const data = (await resp.json().catch(() => ({}))) as DSHHomeInspectReport & { error?: string }
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return data
}

export async function applyDshHome(
  csrfToken: string,
  targetDir: string,
  mode: DSHHomeApplyMode,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<{ readonly opId?: string; readonly accepted: boolean; readonly targetDir: string; readonly mode: DSHHomeApplyMode }> {
  const resp = await fetchImpl(DSH_HOME_APPLY_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [BRIDGE_HEADER_NAME]: '1',
      [CSRF_HEADER_NAME]: csrfToken,
    },
    body: JSON.stringify({ targetDir, mode }),
  })
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean
    accepted?: boolean
    opId?: string
    targetDir?: string
    mode?: DSHHomeApplyMode
    error?: string
  }
  if ((resp.status !== 202 && !resp.ok) || !data.accepted) {
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return {
    accepted: true,
    opId: data.opId,
    targetDir: data.targetDir || targetDir,
    mode: data.mode || mode,
  }
}

export async function waitForDshHome(
  csrfToken: string,
  opId: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<void> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 60_000)
  try {
    for (let attempt = 0; attempt < 150 && !controller.signal.aborted; attempt++) {
      const response = await fetchImpl('/__dsh_sora/api/dsh-home/status?opId=' + encodeURIComponent(opId), {
        headers: { [BRIDGE_HEADER_NAME]: '1', [CSRF_HEADER_NAME]: csrfToken },
        cache: 'no-store',
        signal: controller.signal,
      }).catch(() => null)
      // A replacement process has a new CSRF token and no record of this opId.
      if (!response || response.status === 403 || response.status === 404) return
      const op = await response.json().catch(() => null)
      if (op?.status === 'failed') throw new Error(op.error || 'Directory change failed')
      if (op?.status !== 'running') return
      await new Promise(resolve => setTimeout(resolve, 400))
    }
  } finally {
    clearTimeout(timeout)
  }
}

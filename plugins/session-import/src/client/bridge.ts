/**
 * Desktop shell bridge client for native directory selection.
 *
 * Obtains the session CSRF token via the same-origin-guarded
 * `GET /__dsh_mygo/api/bridge-config` endpoint (`X-DSH-MyGo-Bridge: 1`), then
 * invokes `POST /__dsh_mygo/api/pick-directory` with `X-DSH-MyGo-CSRF`.
 * Outside the DSH MyGo desktop shell, reports `available: false` so the UI
 * gracefully degrades to manual path input.
 * @module @dsh-mygo/dsh-session-import/client/bridge
 */

export const BRIDGE_CONFIG_PATH = '/__dsh_mygo/api/bridge-config'
export const PICK_DIRECTORY_PATH = '/__dsh_mygo/api/pick-directory'
export const BRIDGE_HEADER_NAME = 'X-DSH-MyGo-Bridge'
export const CSRF_HEADER_NAME = 'X-DSH-MyGo-CSRF'

export interface BridgeProbeResult {
  readonly available: boolean
  readonly csrfToken?: string
}

export interface PickDirectoryOutcome {
  readonly supported: boolean
  readonly canceled: boolean
  readonly path?: string
  readonly error?: string
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export class DesktopShellBridge {
  private readonly fetchImpl: FetchLike
  private cachedToken?: string
  private cachedAvailable?: boolean

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.fetchImpl = fetchImpl
  }

  async probe(forceRefresh: boolean = false): Promise<BridgeProbeResult> {
    if (!forceRefresh && this.cachedAvailable !== undefined) {
      return {
        available: this.cachedAvailable,
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
      }
    }

    try {
      const resp = await this.fetchImpl(BRIDGE_CONFIG_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          [BRIDGE_HEADER_NAME]: '1',
        },
      })
      if (!resp.ok) {
        this.cachedAvailable = false
        this.cachedToken = undefined
        return { available: false }
      }
      const data = await resp.json() as {
        ok?: boolean
        csrfToken?: string
        capabilities?: { pickDirectory?: boolean }
      }
      const available = Boolean(data?.ok && data?.csrfToken && data?.capabilities?.pickDirectory)
      this.cachedAvailable = available
      this.cachedToken = available ? data.csrfToken : undefined
      return {
        available,
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
      }
    } catch {
      this.cachedAvailable = false
      this.cachedToken = undefined
      return { available: false }
    }
  }

  async pickDirectory(title: string): Promise<PickDirectoryOutcome> {
    const probed = await this.probe()
    if (!probed.available || !probed.csrfToken) {
      return { supported: false, canceled: false }
    }

    try {
      const resp = await this.fetchImpl(PICK_DIRECTORY_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          [CSRF_HEADER_NAME]: probed.csrfToken,
        },
        body: JSON.stringify({ title }),
      })
      if (resp.status === 404 || resp.status === 501) {
        this.cachedAvailable = false
        return { supported: false, canceled: false }
      }
      const data = await resp.json() as {
        ok?: boolean
        canceled?: boolean
        path?: string
        error?: string
      }
      if (!resp.ok || !data?.ok) {
        return {
          supported: true,
          canceled: false,
          error: data?.error ?? `HTTP ${resp.status}`,
        }
      }
      return {
        supported: true,
        canceled: Boolean(data.canceled || !data.path),
        ...(data.path ? { path: data.path } : {}),
      }
    } catch (err) {
      return {
        supported: false,
        canceled: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

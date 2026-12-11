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
  readonly pickDirectory: boolean
  readonly csrfToken?: string
  readonly fixedDrives: readonly string[]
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
  private cachedPickDirectory?: boolean
  private cachedFixedDrives: readonly string[] = []

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.fetchImpl = fetchImpl
  }

  async probe(forceRefresh: boolean = false): Promise<BridgeProbeResult> {
    if (!forceRefresh && this.cachedAvailable !== undefined) {
      return {
        available: this.cachedAvailable,
        pickDirectory: Boolean(this.cachedPickDirectory),
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
        fixedDrives: [...this.cachedFixedDrives],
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
        this.cachedPickDirectory = false
        this.cachedToken = undefined
        this.cachedFixedDrives = []
        return { available: false, pickDirectory: false, fixedDrives: [] }
      }
      const data = await resp.json() as {
        ok?: boolean
        csrfToken?: string
        capabilities?: { pickDirectory?: boolean }
        fixedDrives?: unknown
      }
      const hasToken = typeof data?.csrfToken === 'string' && data.csrfToken.length > 0
      const available = Boolean(data?.ok && hasToken)
      const pickDirectory = Boolean(available && data?.capabilities?.pickDirectory)
      const fixedDrives = available && Array.isArray(data?.fixedDrives)
        ? [...new Set(
            data.fixedDrives
              .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
              .map((d) => d.trim()),
          )]
        : []
      this.cachedAvailable = available
      this.cachedPickDirectory = pickDirectory
      this.cachedToken = available ? data.csrfToken : undefined
      this.cachedFixedDrives = fixedDrives
      return {
        available,
        pickDirectory,
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
        fixedDrives: [...fixedDrives],
      }
    } catch {
      this.cachedAvailable = false
      this.cachedPickDirectory = false
      this.cachedToken = undefined
      this.cachedFixedDrives = []
      return { available: false, pickDirectory: false, fixedDrives: [] }
    }
  }

  async pickDirectory(title: string): Promise<PickDirectoryOutcome> {
    const probed = await this.probe()
    if (!probed.available || !probed.pickDirectory || !probed.csrfToken) {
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
        this.cachedPickDirectory = false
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
      const selectedPath = typeof data.path === 'string' ? data.path.trim() : ''
      return {
        supported: true,
        canceled: Boolean(data.canceled || !selectedPath),
        ...(selectedPath ? { path: selectedPath } : {}),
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

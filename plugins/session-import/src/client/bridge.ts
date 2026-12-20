/**
 * Desktop shell bridge client for native directory & allowlisted file selection.
 *
 * Obtains the session CSRF token via the same-origin-guarded
 * `GET /__dsh_sora/api/bridge-config` endpoint (`X-DSH-Sora-Bridge: 1`), then
 * invokes `POST /__dsh_sora/api/pick-directory` or `POST /__dsh_sora/api/pick-file`
 * with BOTH `X-DSH-Sora-Bridge: 1` and `X-DSH-Sora-CSRF`.
 * Outside the DSH Sora desktop shell (or during SSR), degrades gracefully to
 * manual path input without throwing.
 * @module @dsh-sora/dsh-session-import/client/bridge
 */

export const BRIDGE_CONFIG_PATH = '/__dsh_sora/api/bridge-config'
export const PICK_DIRECTORY_PATH = '/__dsh_sora/api/pick-directory'
export const PICK_FILE_PATH = '/__dsh_sora/api/pick-file'
export const PICK_FILE_PURPOSE_MCP_JSON = 'mcp-json' as const
export const BRIDGE_HEADER_NAME = 'X-DSH-Sora-Bridge'
export const CSRF_HEADER_NAME = 'X-DSH-Sora-CSRF'

export type PickFilePurpose = typeof PICK_FILE_PURPOSE_MCP_JSON

export interface BridgeProbeResult {
  readonly available: boolean
  readonly pickDirectory: boolean
  readonly pickFile: boolean
  readonly csrfToken?: string
  readonly fixedDrives: readonly string[]
}

export interface PickDirectoryOutcome {
  readonly supported: boolean
  readonly canceled: boolean
  readonly path?: string
  readonly error?: string
}

export type PickFileOutcome = PickDirectoryOutcome

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function resolveDefaultFetch(): FetchLike | undefined {
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis)
  }
  return undefined
}

export class DesktopShellBridge {
  private readonly fetchImpl?: FetchLike
  private cachedToken?: string
  private cachedAvailable?: boolean
  private cachedPickDirectory?: boolean
  private cachedPickFile?: boolean
  private cachedFixedDrives: readonly string[] = []

  constructor(fetchImpl: FetchLike | undefined = resolveDefaultFetch()) {
    this.fetchImpl = fetchImpl
  }

  async probe(forceRefresh: boolean = false): Promise<BridgeProbeResult> {
    if (!forceRefresh && this.cachedAvailable !== undefined) {
      return {
        available: this.cachedAvailable,
        pickDirectory: Boolean(this.cachedPickDirectory),
        pickFile: Boolean(this.cachedPickFile),
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
        fixedDrives: [...this.cachedFixedDrives],
      }
    }

    if (typeof this.fetchImpl !== 'function') {
      return { available: false, pickDirectory: false, pickFile: false, fixedDrives: [] }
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
        this.cachedPickFile = false
        this.cachedToken = undefined
        this.cachedFixedDrives = []
        return { available: false, pickDirectory: false, pickFile: false, fixedDrives: [] }
      }
      const data = await resp.json() as {
        ok?: boolean
        csrfToken?: string
        capabilities?: { pickDirectory?: boolean; pickFile?: boolean }
        fixedDrives?: unknown
      }
      const hasToken = typeof data?.csrfToken === 'string' && data.csrfToken.length > 0
      const available = Boolean(data?.ok && hasToken)
      const pickDirectory = Boolean(available && data?.capabilities?.pickDirectory)
      const pickFile = Boolean(available && data?.capabilities?.pickFile)
      const fixedDrives = available && Array.isArray(data?.fixedDrives)
        ? [...new Set(
            data.fixedDrives
              .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
              .map((d) => d.trim()),
          )]
        : []
      this.cachedAvailable = available
      this.cachedPickDirectory = pickDirectory
      this.cachedPickFile = pickFile
      this.cachedToken = available ? data.csrfToken : undefined
      this.cachedFixedDrives = fixedDrives
      return {
        available,
        pickDirectory,
        pickFile,
        ...(this.cachedToken ? { csrfToken: this.cachedToken } : {}),
        fixedDrives: [...fixedDrives],
      }
    } catch {
      this.cachedAvailable = false
      this.cachedPickDirectory = false
      this.cachedPickFile = false
      this.cachedToken = undefined
      this.cachedFixedDrives = []
      return { available: false, pickDirectory: false, pickFile: false, fixedDrives: [] }
    }
  }

  async pickDirectory(title: string): Promise<PickDirectoryOutcome> {
    const probed = await this.probe()
    if (!probed.available || !probed.pickDirectory || !probed.csrfToken || typeof this.fetchImpl !== 'function') {
      return { supported: false, canceled: false }
    }

    try {
      const resp = await this.fetchImpl(PICK_DIRECTORY_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          [BRIDGE_HEADER_NAME]: '1',
          [CSRF_HEADER_NAME]: probed.csrfToken,
        },
        body: JSON.stringify({ title }),
      })
      if (resp.status === 404 || resp.status === 501) {
        this.cachedPickDirectory = false
        return { supported: false, canceled: false }
      }
      const data = await resp.json().catch(() => ({})) as {
        ok?: boolean
        canceled?: boolean
        cancelled?: boolean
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
      const rawPath = typeof data.path === 'string' ? data.path : ''
      if (rawPath.length > 0 && /[\x00-\x1f\x7f]/.test(rawPath)) {
        return {
          supported: true,
          canceled: false,
          error: 'Selected path must not contain control characters',
        }
      }
      const trimmedDir = rawPath.trim()
      return {
        supported: true,
        canceled: Boolean(data.cancelled || data.canceled || !trimmedDir),
        ...(trimmedDir ? { path: trimmedDir } : {}),
      }
    } catch (err) {
      return {
        supported: false,
        canceled: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async pickFile(purpose: PickFilePurpose = PICK_FILE_PURPOSE_MCP_JSON): Promise<PickFileOutcome> {
    const probed = await this.probe()
    if (!probed.available || !probed.pickFile || !probed.csrfToken || typeof this.fetchImpl !== 'function') {
      return { supported: false, canceled: false }
    }

    try {
      const resp = await this.fetchImpl(PICK_FILE_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          [BRIDGE_HEADER_NAME]: '1',
          [CSRF_HEADER_NAME]: probed.csrfToken,
        },
        body: JSON.stringify({ purpose }),
      })
      if (resp.status === 404 || resp.status === 501) {
        this.cachedPickFile = false
        return { supported: false, canceled: false }
      }
      const data = await resp.json().catch(() => ({})) as {
        ok?: boolean
        canceled?: boolean
        cancelled?: boolean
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
      const rawPath = typeof data.path === 'string' ? data.path : ''
      if (rawPath.length > 0 && /[\x00-\x1f\x7f]/.test(rawPath)) {
        return {
          supported: true,
          canceled: false,
          error: 'Selected path must not contain control characters',
        }
      }
      const hasPath = rawPath.trim().length > 0
      return {
        supported: true,
        canceled: Boolean(data.cancelled || data.canceled || !hasPath),
        ...(hasPath ? { path: rawPath } : {}),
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

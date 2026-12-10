/**
 * `@dsh-mygo/dsh-offline-skins` — DSH v0.2.2-rc.5 Host plugin.
 *
 * Exposes two strict fail-closed owner-authenticated endpoints:
 * - `GET/HEAD /api/dsh-mygo/offline-skins/catalog`: 10 WCAG builtin themes +
 *   validated pure-JSON `$DSH_HOME/skins/*.json` extensions + `skippedFiles`.
 * - `GET/HEAD/PUT /api/dsh-mygo/offline-skins/state`: persisted active theme &
 *   custom 4-color OKLab palette stored atomically (`0600`) at
 *   `$DSH_HOME/offline-skins-state.json`.
 *
 * Zero outbound network requests; legacy image-asset routes have been removed.
 *
 * @module @dsh-mygo/dsh-offline-skins
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  validateCorePalette,
  type CorePalette,
} from './color-engine.ts'
import {
  scanLocalJsonThemes,
  type LocalJsonTheme,
  type SkippedSkinFile,
} from './skin-loader.ts'
import {
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  DEFAULT_DARK_THEME_ID,
  MINIMAL_SHELL_CSS,
  getBuiltinThemeById,
  renderAllBuiltinThemesCss,
  resolveMigratedThemeId,
  type BuiltinThemeDefinition,
} from './themes.ts'

export * from './color-engine.ts'
export * from './skin-loader.ts'
export * from './themes.ts'

export const name = 'dsh-mygo-offline-skins'
export const API_CATALOG_PATH = '/api/dsh-mygo/offline-skins/catalog'
export const API_STATE_PATH = '/api/dsh-mygo/offline-skins/state'
export const STATE_FILENAME = 'offline-skins-state.json'
export const MAX_STATE_BODY_BYTES = 64 * 1024 // 64 KiB

export interface PersistedAppearanceState {
  readonly version: 2
  readonly activeThemeId: string
  readonly customPalette: CorePalette | null
  readonly updatedAt: string
}

export interface OfflineSkinsPluginConfig {
  readonly dshHome?: string
  readonly offlineOnly?: boolean
  readonly defaultTheme?: string
}

export interface HostHttpHandler {
  (req: Request, url: URL): Response | Promise<Response>
}

export interface ConnectionAdmissionResult {
  readonly rejection?: Response
  readonly peer?: {
    readonly principal?: {
      readonly kind?: string
    }
  }
}

export interface ConnectionServiceLike {
  admit?(req: Request): ConnectionAdmissionResult | Promise<ConnectionAdmissionResult>
}

export interface WebServerLike {
  register(spec: { kind: 'exact' | 'prefix'; path: string }, handler: HostHttpHandler): () => void
}

export interface OfflineSkinsHostContext {
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (child: OfflineSkinsHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

export interface OfflineSkinsCatalogPayload {
  readonly offlineOnly: true
  readonly defaultTheme: string
  readonly themes: readonly BuiltinThemeDefinition[]
  readonly localThemes: readonly LocalJsonTheme[]
  readonly skippedFiles: readonly SkippedSkinFile[]
  readonly minimalShellCss: string
  readonly themesCss: string
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  })
}

function resolveDshHome(config: OfflineSkinsPluginConfig): string {
  if (typeof config.dshHome === 'string' && config.dshHome.trim()) {
    return resolve(config.dshHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

function resolveConnection(
  wsCtx: OfflineSkinsHostContext,
  rootCtx: OfflineSkinsHostContext,
): ConnectionServiceLike | undefined {
  const fromChild =
    typeof wsCtx.reflect?.get === 'function'
      ? (wsCtx.reflect.get('connection') as ConnectionServiceLike | undefined)
      : undefined
  if (fromChild) return fromChild
  const fromRoot =
    typeof rootCtx.reflect?.get === 'function'
      ? (rootCtx.reflect.get('connection') as ConnectionServiceLike | undefined)
      : undefined
  if (fromRoot) return fromRoot
  if (!wsCtx.reflect && !rootCtx.reflect) {
    return wsCtx.connection ?? rootCtx.connection
  }
  return undefined
}

/**
 * Strict fail-closed owner admission check:
 * - Missing `connection` or `admit` -> 503
 * - Rejected admission -> admission.rejection (401/403)
 * - Missing / non-'owner' principal -> 403
 */
export async function enforceSkinsOwnerAdmission(
  conn: ConnectionServiceLike | undefined,
  req: Request,
): Promise<Response | null> {
  if (!conn || typeof conn.admit !== 'function') {
    return jsonResponse({ error: 'Connection admission service unavailable' }, 503)
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = await conn.admit(req)
  } catch {
    return jsonResponse({ error: 'Admission check failed' }, 403)
  }
  if (!admission || typeof admission !== 'object') {
    return jsonResponse({ error: 'Access denied' }, 403)
  }
  if ('rejection' in admission && admission.rejection) {
    if (admission.rejection instanceof Response) return admission.rejection
    const code = typeof admission.rejection === 'number' ? admission.rejection : 403
    return jsonResponse({ error: 'Admission rejected' }, code)
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return jsonResponse({ error: 'Owner privilege required' }, 403)
  }
  return null
}

async function atomicWriteJsonFile(targetPath: string, payload: unknown): Promise<void> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tmpPath = join(dir, `.${STATE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let fd: Awaited<ReturnType<typeof open>> | null = null
  try {
    fd = await open(tmpPath, 'wx', 0o600)
    await fd.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await fd.sync()
    await fd.close()
    fd = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, targetPath)
  } catch (err) {
    if (fd) {
      try {
        await fd.close()
      } catch {
        // ignore
      }
    }
    try {
      await unlink(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

async function readBoundedJsonBody(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const contentLen = req.headers.get('content-length')
  if (contentLen !== null) {
    const n = Number(contentLen)
    if (Number.isFinite(n) && n > maxBytes) {
      return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} bytes` }
    }
  }
  if (!req.body) return { ok: false, status: 400, error: 'Empty body' }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel()
          } catch {
            // ignore
          }
          return { ok: false, status: 413, error: `Payload exceeds ${maxBytes} bytes` }
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8').decode(merged)) as unknown }
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' }
  }
}

export function validateAppearanceStateUpdate(
  raw: unknown,
): { ok: true; state: PersistedAppearanceState } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'State payload must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.activeThemeId !== 'string' || !obj.activeThemeId.trim() || obj.activeThemeId.length > 80) {
    return { ok: false, error: 'activeThemeId must be a non-empty string' }
  }
  const activeThemeId = obj.activeThemeId.trim()
  let customPalette: CorePalette | null = null
  if (obj.customPalette !== undefined && obj.customPalette !== null) {
    const validated = validateCorePalette(obj.customPalette)
    if (!validated.ok) return { ok: false, error: validated.error }
    customPalette = validated.palette
  }
  if (activeThemeId === CUSTOM_THEME_ID && !customPalette) {
    return { ok: false, error: 'customPalette is required when activeThemeId is "custom"' }
  }
  const isKnownBuiltin = Boolean(getBuiltinThemeById(activeThemeId))
  const isLocalJson = activeThemeId.startsWith('local-') && /^local-[a-z0-9._-]{1,64}$/i.test(activeThemeId)
  if (!isKnownBuiltin && activeThemeId !== CUSTOM_THEME_ID && !isLocalJson) {
    return { ok: false, error: `Unsupported activeThemeId: ${activeThemeId}` }
  }

  return {
    ok: true,
    state: {
      version: 2,
      activeThemeId,
      customPalette,
      updatedAt: new Date().toISOString(),
    },
  }
}

export class OfflineSkinsStateStore {
  readonly filePath: string
  readonly defaultThemeId: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(dshHome: string, defaultThemeId = DEFAULT_DARK_THEME_ID) {
    this.filePath = resolve(dshHome, STATE_FILENAME)
    this.defaultThemeId = resolveMigratedThemeId(defaultThemeId).themeId
  }

  private defaultState(): PersistedAppearanceState {
    return {
      version: 2,
      activeThemeId: this.defaultThemeId,
      customPalette: null,
      updatedAt: new Date(0).toISOString(),
    }
  }

  async getState(): Promise<PersistedAppearanceState> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const checked = validateAppearanceStateUpdate(parsed)
      if (checked.ok) {
        const updatedAt =
          typeof (parsed as { updatedAt?: unknown }).updatedAt === 'string'
            ? (parsed as { updatedAt: string }).updatedAt
            : checked.state.updatedAt
        return { ...checked.state, updatedAt }
      }
    } catch {
      // Missing or corrupted file -> default state
    }
    return this.defaultState()
  }

  async saveState(next: PersistedAppearanceState): Promise<PersistedAppearanceState> {
    const task = this.writeQueue.then(async () => {
      await atomicWriteJsonFile(this.filePath, next)
      return next
    })
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }
}

export function apply(
  ctx: OfflineSkinsHostContext,
  config: OfflineSkinsPluginConfig = {},
): { readonly store: OfflineSkinsStateStore; readonly skinsDir: string } {
  const dshHome = resolveDshHome(config)
  const skinsDir = join(dshHome, 'skins')
  const defaultTheme = resolveMigratedThemeId(config.defaultTheme ?? DEFAULT_DARK_THEME_ID).themeId
  const store = new OfflineSkinsStateStore(dshHome, defaultTheme)

  const mountWebServer = (wsCtx: OfflineSkinsHostContext): void => {
    const webServer =
      (typeof wsCtx.reflect?.get === 'function'
        ? (wsCtx.reflect.get('webServer') as WebServerLike | undefined)
        : undefined) ?? wsCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return

    const getConn = () => resolveConnection(wsCtx, ctx)

    const catalogHandler: HostHttpHandler = async (req) => {
      const denied = await enforceSkinsOwnerAdmission(getConn(), req)
      if (denied) return denied
      const method = req.method.toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        return jsonResponse({ error: `Method ${method} not allowed` }, 405, { allow: 'GET, HEAD' })
      }
      const scanned = await scanLocalJsonThemes(skinsDir)
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      }
      const payload: OfflineSkinsCatalogPayload = {
        offlineOnly: true,
        defaultTheme,
        themes: BUILTIN_THEMES,
        localThemes: scanned.themes,
        skippedFiles: scanned.skippedFiles,
        minimalShellCss: MINIMAL_SHELL_CSS,
        themesCss: renderAllBuiltinThemesCss(),
      }
      return jsonResponse(payload, 200)
    }

    const stateHandler: HostHttpHandler = async (req) => {
      const denied = await enforceSkinsOwnerAdmission(getConn(), req)
      if (denied) return denied
      const method = req.method.toUpperCase()
      if (method === 'GET' || method === 'HEAD') {
        const state = await store.getState()
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          })
        }
        return jsonResponse(state, 200)
      }
      if (method === 'PUT') {
        const parsed = await readBoundedJsonBody(req, MAX_STATE_BODY_BYTES)
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status)
        const validated = validateAppearanceStateUpdate(parsed.value)
        if (!validated.ok) return jsonResponse({ error: validated.error }, 400)
        const saved = await store.saveState(validated.state)
        return jsonResponse(saved, 200)
      }
      return jsonResponse({ error: `Method ${method} not allowed` }, 405, { allow: 'GET, HEAD, PUT' })
    }

    const registerRoutes = () => {
      const u1 = webServer.register({ kind: 'exact', path: API_CATALOG_PATH }, catalogHandler)
      const u2 = webServer.register({ kind: 'exact', path: API_STATE_PATH }, stateHandler)
      return () => {
        u1()
        u2()
      }
    }

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoutes, 'dsh-mygo-offline-skins:routes')
    } else {
      registerRoutes()
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (child) => {
      mountWebServer(child)
    })
  } else {
    mountWebServer(ctx)
  }

  return { store, skinsDir }
}

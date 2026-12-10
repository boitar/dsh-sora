/**
 * `@dsh-mygo/dsh-offline-skins` — DSH v0.2.2-rc.5 Host plugin.
 *
 * Exposes two strict fail-closed owner-authenticated endpoints via the upstream
 * single-argument `webServer.register({ kind, path, handler })` Node HTTP
 * (`IncomingMessage`, `ServerResponse`) contract:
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
import type { IncomingMessage, ServerResponse } from 'node:http'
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
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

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
  readonly bodyReadTimeoutMs?: number
}

export type HostHttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

export interface ConnectionAdmissionResult {
  readonly rejection?: 401 | 403 | number
  readonly peer?: {
    readonly principal?: {
      readonly kind?: string
    }
  }
}

export interface ConnectionServiceLike {
  admit?(req: IncomingMessage): ConnectionAdmissionResult
}

export interface WebServerRouteSpec {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: HostHttpHandler
}

export interface WebServerLike {
  register(route: WebServerRouteSpec): () => void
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
  readonly truncated: boolean
  readonly truncatedCount?: number
  readonly minimalShellCss: string
  readonly themesCss: string
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function sendJsonAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const terminate = (): void => {
    try {
      req.destroy()
    } catch {
      // ignore
    }
    try {
      req.socket?.destroy()
    } catch {
      // ignore
    }
  }
  if (res.writableEnded) {
    terminate()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  res.end(JSON.stringify(body), () => {
    terminate()
  })
}

function sendHeadOk(res: ServerResponse): void {
  if (res.writableEnded) return
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end()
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
  try {
    if (typeof wsCtx.reflect?.get === 'function') {
      const fromChild = wsCtx.reflect.get('connection') as ConnectionServiceLike | undefined
      if (fromChild) return fromChild
    }
    if (typeof rootCtx.reflect?.get === 'function') {
      const fromRoot = rootCtx.reflect.get('connection') as ConnectionServiceLike | undefined
      if (fromRoot) return fromRoot
    }
    if (!wsCtx.reflect && !rootCtx.reflect) {
      return wsCtx.connection ?? rootCtx.connection
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Strict fail-closed owner admission check aligned with upstream
 * `@deepseek-ai/dsh-client-connection`:
 * - Missing `connection`, missing `admit()`, or thrown error -> 503
 * - `{ rejection: 401 | 403 }` -> 401 / 403
 * - Missing or non-'owner' principal -> 403
 */
export function enforceSkinsOwnerAdmission(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Connection admission service unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { status: 503, error: 'Connection admission service unavailable' }
  }
  if (!admission || typeof admission !== 'object') {
    return { status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return { status: 403, error: 'Owner privilege required' }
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

type ReadBoundedJsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false
      readonly status: 400 | 408 | 413
      readonly error: string
      readonly closeConnection?: boolean
    }

export async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<ReadBoundedJsonBodyResult> {
  const contentLen = req.headers['content-length']
  if (contentLen !== undefined) {
    const rawLen = Array.isArray(contentLen) ? contentLen[0] : contentLen
    const n = Number(rawLen)
    if (Number.isFinite(n) && n > maxBytes) {
      req.pause()
      return {
        ok: false,
        status: 413,
        error: `Payload exceeds ${maxBytes} bytes`,
        closeConnection: true,
      }
    }
  }

  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }

    const finish = (result: ReadBoundedJsonBodyResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(result)
    }

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        chunks.length = 0
        req.pause()
        finish({
          ok: false,
          status: 413,
          error: `Payload exceeds ${maxBytes} bytes`,
          closeConnection: true,
        })
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      const text = Buffer.concat(chunks, total).toString('utf8')
      if (!text.trim()) {
        finish({ ok: false, status: 400, error: 'Empty body' })
        return
      }
      try {
        finish({ ok: true, value: JSON.parse(text) as unknown })
      } catch {
        finish({ ok: false, status: 400, error: 'Invalid JSON body' })
      }
    }

    const onError = (): void => {
      finish({ ok: false, status: 400, error: 'Failed to read request body', closeConnection: true })
    }

    const onAborted = (): void => {
      finish({ ok: false, status: 400, error: 'Request aborted', closeConnection: true })
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        chunks.length = 0
        req.pause()
        finish({
          ok: false,
          status: 408,
          error: `Request body timed out after ${timeoutMs}ms`,
          closeConnection: true,
        })
      }, timeoutMs)
      timer.unref?.()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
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
  const bodyReadTimeoutMs = config.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  const store = new OfflineSkinsStateStore(dshHome, defaultTheme)

  const mountWebServer = (wsCtx: OfflineSkinsHostContext): void => {
    const webServer =
      (typeof wsCtx.reflect?.get === 'function'
        ? (wsCtx.reflect.get('webServer') as WebServerLike | undefined)
        : undefined) ?? wsCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return

    const getConn = () => resolveConnection(wsCtx, ctx)

    const catalogHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD' })
          return
        }
        const scanned = await scanLocalJsonThemes(skinsDir)
        if (method === 'HEAD') {
          sendHeadOk(res)
          return
        }
        const payload: OfflineSkinsCatalogPayload = {
          offlineOnly: true,
          defaultTheme,
          themes: BUILTIN_THEMES,
          localThemes: scanned.themes,
          skippedFiles: scanned.skippedFiles,
          truncated: scanned.truncated,
          ...(typeof scanned.truncatedCount === 'number' ? { truncatedCount: scanned.truncatedCount } : {}),
          minimalShellCss: MINIMAL_SHELL_CSS,
          themesCss: renderAllBuiltinThemesCss(),
        }
        sendJson(res, 200, payload)
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    }

    const stateHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method === 'GET' || method === 'HEAD') {
          const state = await store.getState()
          if (method === 'HEAD') {
            sendHeadOk(res)
            return
          }
          sendJson(res, 200, state)
          return
        }
        if (method === 'PUT') {
          const parsed = await readBoundedJsonBody(req, MAX_STATE_BODY_BYTES, bodyReadTimeoutMs)
          if (!parsed.ok) {
            if (parsed.closeConnection) {
              sendJsonAndClose(req, res, parsed.status, { error: parsed.error })
            } else {
              sendJson(res, parsed.status, { error: parsed.error })
            }
            return
          }
          const validated = validateAppearanceStateUpdate(parsed.value)
          if (!validated.ok) {
            sendJson(res, 400, { error: validated.error })
            return
          }
          const saved = await store.saveState(validated.state)
          sendJson(res, 200, saved)
          return
        }
        sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD, PUT' })
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    }

    const registerRoutes = () => {
      const u1 = webServer.register({
        kind: 'exact',
        path: API_CATALOG_PATH,
        handler: catalogHandler,
      })
      const u2 = webServer.register({
        kind: 'exact',
        path: API_STATE_PATH,
        handler: stateHandler,
      })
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

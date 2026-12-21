/**
 * `@dsh-sora/dsh-task-sidebar` — DSH v0.2.2-rc.5 Host plugin.
 *
 * Exposes `/api/dsh-sora/task-sidebar/state` (`GET` / `HEAD` / `PATCH`) via the
 * upstream single-argument `webServer.register({ kind, path, handler })` Node
 * HTTP (`IncomingMessage`, `ServerResponse`) contract, with strict fail-closed
 * `owner` admission, optimistic locking (`409 { current }`), bounded 1 MiB JSON
 * payloads, schema validation, and atomic `0600` persistence to
 * `$DSH_HOME/task-sidebar-state.json`.
 *
 * @module @dsh-sora/dsh-task-sidebar
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  API_SEARCH_CONVERSATIONS_PATH,
  createConversationSearchHandler,
} from './conversation-search.ts'
import {
  MAX_STATE_BODY_BYTES,
  validateStatePatch,
  type ViewMode,
} from './core/rules.ts'
import { TaskSidebarStateStore } from './state-store.ts'

export * from './conversation-search.ts'
export * from './core/rules.ts'
export * from './state-store.ts'

export const name = 'dsh-sora-task-sidebar'
export const API_STATE_PATH = '/api/dsh-sora/task-sidebar/state'
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

export interface TaskSidebarPluginConfig {
  readonly dshHome?: string
  readonly defaultViewMode?: ViewMode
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

export interface TaskSidebarHostContext {
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly reflect?: {
    get?(serviceName: string): unknown
  }
  readonly inject?: (deps: readonly string[], callback: (child: TaskSidebarHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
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

function resolveDshHome(config: TaskSidebarPluginConfig): string {
  if (typeof config.dshHome === 'string' && config.dshHome.trim()) {
    return resolve(config.dshHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

function resolveConnection(
  wsCtx: TaskSidebarHostContext,
  rootCtx: TaskSidebarHostContext,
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
    // Fallback for direct non-Cordis unit tests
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
export function enforceTaskSidebarOwnerAdmission(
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
  const declaredLen = req.headers['content-length']
  if (declaredLen !== undefined) {
    const rawLen = Array.isArray(declaredLen) ? declaredLen[0] : declaredLen
    const parsed = Number(rawLen)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      req.pause()
      return {
        ok: false,
        status: 413,
        error: `Payload exceeds maximum of ${maxBytes} bytes`,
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
          error: `Payload exceeds maximum of ${maxBytes} bytes`,
          closeConnection: true,
        })
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      const text = Buffer.concat(chunks, total).toString('utf8')
      if (!text.trim()) {
        finish({ ok: false, status: 400, error: 'Empty JSON body' })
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

export interface TaskSidebarHandlerOptions {
  readonly maxBodyBytes?: number
  readonly bodyReadTimeoutMs?: number
}

export function createTaskSidebarStateHandler(
  store: TaskSidebarStateStore,
  getConnection: () => ConnectionServiceLike | undefined,
  options: TaskSidebarHandlerOptions = {},
): HostHttpHandler {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_STATE_BODY_BYTES
  const bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denied = enforceTaskSidebarOwnerAdmission(getConnection(), req)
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

      if (method === 'PATCH') {
        const parsedBody = await readBoundedJsonBody(req, maxBodyBytes, bodyReadTimeoutMs)
        if (!parsedBody.ok) {
          if (parsedBody.closeConnection) {
            sendJsonAndClose(req, res, parsedBody.status, { error: parsedBody.error })
          } else {
            sendJson(res, parsedBody.status, { error: parsedBody.error })
          }
          return
        }
        const validated = validateStatePatch(parsedBody.value)
        if (!validated.ok) {
          sendJson(res, 400, { error: validated.error })
          return
        }
        const outcome = await store.applyPatch(validated.patch)
        if (outcome.status === 'conflict') {
          sendJson(res, 409, { error: 'Revision conflict', current: outcome.current })
          return
        }
        if (outcome.status === 'invalid') {
          sendJson(res, 400, { error: outcome.error })
          return
        }
        sendJson(res, 200, outcome.state)
        return
      }

      sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD, PATCH' })
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export function apply(
  ctx: TaskSidebarHostContext,
  config: TaskSidebarPluginConfig = {},
): { readonly store: TaskSidebarStateStore } {
  const dshHome = resolveDshHome(config)
  const store = new TaskSidebarStateStore(dshHome, config.defaultViewMode ?? 'status')

  const mountWebServer = (wsCtx: TaskSidebarHostContext): void => {
    const webServer =
      (typeof wsCtx.reflect?.get === 'function'
        ? (wsCtx.reflect.get('webServer') as WebServerLike | undefined)
        : undefined) ?? wsCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return

    const handler = createTaskSidebarStateHandler(
      store,
      () => resolveConnection(wsCtx, ctx),
      { bodyReadTimeoutMs: config.bodyReadTimeoutMs },
    )
    const searchHandler = createConversationSearchHandler(
      dshHome,
      (req) => enforceTaskSidebarOwnerAdmission(resolveConnection(wsCtx, ctx), req),
    )
    const registerStateRoute = () =>
      webServer.register({
        kind: 'exact',
        path: API_STATE_PATH,
        handler,
      })
    const registerSearchRoute = () =>
      webServer.register({
        kind: 'exact',
        path: API_SEARCH_CONVERSATIONS_PATH,
        handler: searchHandler,
      })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerStateRoute, 'dsh-sora-task-sidebar:state-route')
      wsCtx.effect(registerSearchRoute, 'dsh-sora-task-sidebar:search-conversations-route')
    } else {
      registerStateRoute()
      registerSearchRoute()
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (child) => {
      mountWebServer(child)
    })
  } else {
    mountWebServer(ctx)
  }

  return { store }
}

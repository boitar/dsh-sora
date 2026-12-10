/**
 * `@dsh-mygo/dsh-task-sidebar` — DSH v0.2.2-rc.5 Host plugin.
 *
 * Exposes `/api/dsh-mygo/task-sidebar/state` (`GET` / `HEAD` / `PATCH`) with
 * strict fail-closed `owner` admission, optimistic locking (`409 { current }`),
 * bounded 1 MiB JSON payloads, schema validation, and atomic `0600` persistence
 * to `$DSH_HOME/task-sidebar-state.json`.
 *
 * @module @dsh-mygo/dsh-task-sidebar
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  MAX_STATE_BODY_BYTES,
  validateStatePatch,
  type ViewMode,
} from './core/rules.ts'
import { TaskSidebarStateStore } from './state-store.ts'

export * from './core/rules.ts'
export * from './state-store.ts'

export const name = 'dsh-mygo-task-sidebar'
export const API_STATE_PATH = '/api/dsh-mygo/task-sidebar/state'

export interface TaskSidebarPluginConfig {
  readonly dshHome?: string
  readonly defaultViewMode?: ViewMode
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

export interface TaskSidebarHostContext {
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly reflect?: {
    get?(serviceName: string): unknown
  }
  readonly inject?: (deps: readonly string[], callback: (child: TaskSidebarHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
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
  const fromChildReflect =
    typeof wsCtx.reflect?.get === 'function'
      ? (wsCtx.reflect.get('connection') as ConnectionServiceLike | undefined)
      : undefined
  if (fromChildReflect) return fromChildReflect
  const fromRootReflect =
    typeof rootCtx.reflect?.get === 'function'
      ? (rootCtx.reflect.get('connection') as ConnectionServiceLike | undefined)
      : undefined
  if (fromRootReflect) return fromRootReflect
  // Fallback for direct non-Cordis unit tests
  if (!wsCtx.reflect && !rootCtx.reflect) {
    return wsCtx.connection ?? rootCtx.connection
  }
  return undefined
}

/**
 * Strict fail-closed owner admission check:
 * - Missing `connection` or `admit()` -> 503
 * - Rejected admission -> returns admission.rejection (401/403)
 * - Missing / non-'owner' principal -> 403
 */
export async function enforceTaskSidebarOwnerAdmission(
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
    return admission.rejection
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return jsonResponse({ error: 'Owner privilege required' }, 403)
  }
  return null
}

async function readBoundedJsonBody(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const declaredLen = req.headers.get('content-length')
  if (declaredLen !== null) {
    const parsed = Number(declaredLen)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false, status: 413, error: `Payload exceeds maximum of ${maxBytes} bytes` }
    }
  }

  if (!req.body) {
    return { ok: false, status: 400, error: 'Empty request body' }
  }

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
            // ignore cancel errors
          }
          return { ok: false, status: 413, error: `Payload exceeds maximum of ${maxBytes} bytes` }
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder('utf-8').decode(merged)
  if (!text.trim()) {
    return { ok: false, status: 400, error: 'Empty JSON body' }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' }
  }
}

export function createTaskSidebarStateHandler(
  store: TaskSidebarStateStore,
  getConnection: () => ConnectionServiceLike | undefined,
): HostHttpHandler {
  return async (req: Request): Promise<Response> => {
    const denied = await enforceTaskSidebarOwnerAdmission(getConnection(), req)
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

    if (method === 'PATCH') {
      const parsedBody = await readBoundedJsonBody(req, MAX_STATE_BODY_BYTES)
      if (!parsedBody.ok) {
        return jsonResponse({ error: parsedBody.error }, parsedBody.status)
      }
      const validated = validateStatePatch(parsedBody.value)
      if (!validated.ok) {
        return jsonResponse({ error: validated.error }, 400)
      }
      const outcome = await store.applyPatch(validated.patch)
      if (outcome.status === 'conflict') {
        return jsonResponse(
          { error: 'Revision conflict', current: outcome.current },
          409,
        )
      }
      if (outcome.status === 'invalid') {
        return jsonResponse({ error: outcome.error }, 400)
      }
      return jsonResponse(outcome.state, 200)
    }

    return jsonResponse(
      { error: `Method ${method} not allowed` },
      405,
      { allow: 'GET, HEAD, PATCH' },
    )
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

    const handler = createTaskSidebarStateHandler(store, () => resolveConnection(wsCtx, ctx))
    const registerRoute = () =>
      webServer.register({ kind: 'exact', path: API_STATE_PATH }, handler)

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoute, 'dsh-mygo-task-sidebar:state-route')
    } else {
      registerRoute()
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

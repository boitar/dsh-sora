/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * Exposes authenticated loopback HTTP endpoints on DSH's `webServer`
 * (`/api/dsh-mygo/session-import/scan` and `/api/dsh-mygo/session-import/import`)
 * and integrates with DSH's `ctx.sessionPersistence` / `attachSession` when
 * mounted inside a live host.
 * @module @dsh-mygo/dsh-session-import
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SessionImportEngine } from './core/engine.ts'
import { DEFAULT_MAX_FILE_BYTES } from './core/security.ts'
import type { HostSessionPersistence, ImportSourceId } from './core/types.ts'

export * from './core/types.ts'
export * from './core/security.ts'
export * from './core/dedup.ts'
export * from './core/v4-writer.ts'
export * from './core/engine.ts'
export * from './providers/index.ts'

export const name = 'dsh-mygo-session-import'

export interface SessionImportPluginConfig {
  readonly compression?: 'zstd' | 'none'
  readonly maxFileBytes?: number
  readonly dshHome?: string
}

interface HostWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface HostConnection {
  admit?(req: IncomingMessage):
    | { readonly rejection: number }
    | { readonly peer?: { readonly principal?: { readonly kind?: string } } }
  requestRejection?(req: IncomingMessage): number | undefined
}

export interface CordisHostContext {
  readonly sessionPersistence?: HostSessionPersistence
  readonly sessions?: {
    attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void>
  }
  readonly webServer?: HostWebServer
  readonly connection?: HostConnection
  readonly reflect?: { get?(key: string): unknown }
  readonly web?: {
    registerRoute?: (
      method: string,
      path: string,
      handler: (req: { body?: unknown; query?: Record<string, string> }) => Promise<{ status?: number; body: unknown }>,
    ) => (() => void) | void
  }
  readonly inject?: (deps: readonly string[], callback: (child: CordisHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: () => void) => void
}

export const API_PREFIX_PATH = '/api/dsh-mygo/session-import'
export const API_SCAN_PATH = `${API_PREFIX_PATH}/scan`
export const API_IMPORT_PATH = `${API_PREFIX_PATH}/import`

const MAX_API_BODY_BYTES = 1024 * 1024 // 1 MiB for key lists / scan requests

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        reject(new Error('Request body exceeds maximum allowed size'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {})
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
    req.on('error', reject)
  })
}

export function apply(ctx: CordisHostContext, config: SessionImportPluginConfig = {}): () => void {
  const engine = new SessionImportEngine()
  const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const compression = config.compression ?? 'zstd'
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES

  const isCordisContext = typeof ctx.inject === 'function'

  const safeGetService = <T>(sourceCtx: CordisHostContext, serviceName: string): T | undefined => {
    try {
      if (typeof sourceCtx.reflect?.get === 'function') {
        return sourceCtx.reflect.get(serviceName) as T | undefined
      }
      if (typeof ctx.reflect?.get === 'function') {
        return ctx.reflect.get(serviceName) as T | undefined
      }
      if (!isCordisContext) {
        return (sourceCtx as Record<string, unknown>)[serviceName] as T | undefined
      }
    } catch {
      return undefined
    }
    return undefined
  }

  const buildHostPersistence = (sourceCtx: CordisHostContext): HostSessionPersistence | undefined => {
    const sp = safeGetService<HostSessionPersistence>(sourceCtx, 'sessionPersistence')
    const sessionsSvc = safeGetService<{ attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void> }>(sourceCtx, 'sessions')
    if (!sp && !sessionsSvc?.attachSession) return undefined
    return {
      createSession: sp?.createSession?.bind(sp),
      appendEvents: sp?.appendEvents?.bind(sp),
      hasSession: sp?.hasSession?.bind(sp),
      attachSession:
        sp?.attachSession?.bind(sp)
        ?? sessionsSvc?.attachSession?.bind(sessionsSvc),
    }
  }

  const handleScan = async (body: Record<string, unknown>) => {
    const sources = Array.isArray(body.sources)
      ? body.sources.filter((s): s is ImportSourceId => typeof s === 'string')
      : undefined
    const customDir = typeof body.customDir === 'string' && body.customDir.trim().length > 0
      ? body.customDir.trim()
      : undefined
    const result = await engine.scan({
      dshHome,
      maxFileBytes,
      ...(sources ? { sources } : {}),
      ...(customDir ? { customDir } : {}),
    })
    return { ok: true, ...result }
  }

  const handleImport = async (body: Record<string, unknown>, sourceCtx: CordisHostContext) => {
    const keys = Array.isArray(body.keys)
      ? body.keys.filter((k): k is string => typeof k === 'string')
      : undefined
    const hostPersistence = buildHostPersistence(sourceCtx)
    const result = await engine.importSessions({
      dshHome,
      compression,
      ...(keys ? { keys } : {}),
      ...(hostPersistence ? { hostPersistence } : {}),
    })
    return { ok: true, ...result }
  }

  const disposers: Array<() => void> = []

  const resolveConnection = (wsCtx: CordisHostContext): HostConnection | undefined =>
    safeGetService<HostConnection>(wsCtx, 'connection')

  const mountWebServer = (wsCtx: CordisHostContext): void => {
    if (!wsCtx.webServer || typeof wsCtx.webServer.register !== 'function') return
    const registerRoutes = () => wsCtx.webServer!.register({
      kind: 'prefix',
      path: API_PREFIX_PATH,
      handler: async (req, res) => {
        try {
          const conn = resolveConnection(wsCtx)
          if (conn && typeof conn.admit === 'function') {
            const admission = conn.admit(req)
            if ('rejection' in admission) {
              sendJson(res, admission.rejection, {
                ok: false,
                error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
              })
              return
            }
            const kind = admission.peer?.principal?.kind
            if (kind !== undefined && kind !== 'owner') {
              sendJson(res, 403, { ok: false, error: 'Owner privilege required for session import' })
              return
            }
          } else if (conn && typeof conn.requestRejection === 'function') {
            const rej = conn.requestRejection(req)
            if (rej !== undefined) {
              sendJson(res, rej, { ok: false, error: rej === 401 ? 'Unauthorized' : 'Forbidden' })
              return
            }
          }

          const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
          if (req.method === 'GET' && pathname === `${API_PREFIX_PATH}/health`) {
            sendJson(res, 200, { ok: true, plugin: name })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          const body = await readJsonBody(req, MAX_API_BODY_BYTES)
          if (pathname === API_SCAN_PATH) {
            sendJson(res, 200, await handleScan(body))
            return
          }
          if (pathname === API_IMPORT_PATH) {
            sendJson(res, 200, await handleImport(body, wsCtx))
            return
          }
          sendJson(res, 404, { ok: false, error: `Unknown session-import endpoint: ${pathname}` })
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
    })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoutes, 'dsh-mygo-session-import: http routes')
    } else {
      const off = registerRoutes()
      if (typeof off === 'function') disposers.push(off)
    }
  }

  if (isCordisContext) {
    ctx.inject!(['webServer'], (child) => {
      mountWebServer(child)
    })
  } else {
    if (ctx.webServer) {
      mountWebServer(ctx)
    }
    // Legacy test-harness route hook compatibility (non-Cordis unit tests only;
    // never touch `ctx.web` on a real Cordis context where `web` is an uninjected service).
    if (ctx.web?.registerRoute) {
      const d1 = ctx.web.registerRoute('POST', API_SCAN_PATH, async (req) => {
        const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {}
        return { status: 200, body: await handleScan(body) }
      })
      if (typeof d1 === 'function') disposers.push(d1)

      const d2 = ctx.web.registerRoute('POST', API_IMPORT_PATH, async (req) => {
        const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {}
        return { status: 200, body: await handleImport(body, ctx) }
      })
      if (typeof d2 === 'function') disposers.push(d2)
    }
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

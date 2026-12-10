/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * Exposes strictly fail-closed, owner-authenticated loopback HTTP endpoints on
 * DSH's `webServer` (`/api/dsh-mygo/session-import/scan` and `/import`) and
 * integrates directly with DSH v0.2.2-rc.5 `sessionPersistence` (`create`/`open`),
 * `workspaceRegistry` (`resolveByPath`/`create`/`attachSession`), and optional
 * `projectionCache` (`coldSnapshot`) so imported sessions appear immediately in
 * the sidebar and survive restarts cleanly.
 * @module @dsh-mygo/dsh-session-import
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionImportEngine } from './core/engine.ts'
import { DEFAULT_MAX_FILE_BYTES } from './core/security.ts'
import {
  classifyWorkspaceAssignment,
  type ExistingWorkspaceInfo,
} from './core/workspace-match.ts'
import type {
  HostSessionPersistence,
  ImportSourceId,
  SessionFormatEventV4,
  SessionFormatHeaderV4,
} from './core/types.ts'

export * from './core/types.ts'
export * from './core/security.ts'
export * from './core/dedup.ts'
export * from './core/workspace-match.ts'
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
}

interface DshSessionHandleLike {
  append(events: readonly SessionFormatEventV4[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
  read?(offset?: number, length?: number): Promise<{ readonly events: readonly SessionFormatEventV4[] }>
}

interface DshSessionPersistenceLike {
  create?(header: Record<string, unknown>): Promise<DshSessionHandleLike>
  open?(id: string, access: 'read' | 'write'): Promise<DshSessionHandleLike>
  stat?(id: string): Promise<unknown>
  // Legacy / mock compatibility methods
  createSession?(header: SessionFormatHeaderV4, events: readonly SessionFormatEventV4[]): Promise<void>
  appendEvents?(sessionId: string, events: readonly SessionFormatEventV4[]): Promise<void>
  attachSession?(sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void>
  hasSession?(sessionId: string): Promise<boolean>
}

interface DshWorkspaceEntityLike {
  readonly id: string
  readonly path: string
  readonly title?: string
  attachSession(sessionId: string): Promise<void>
}

interface DshWorkspaceRegistryLike {
  list(): readonly DshWorkspaceEntityLike[]
  resolveByPath(path: string): Promise<DshWorkspaceEntityLike | undefined>
  create(path: string, title?: string): Promise<DshWorkspaceEntityLike>
}

interface DshProjectionCacheLike {
  coldSnapshot?(
    header: Record<string, unknown>,
    inheritedEventCount: number,
    events: readonly SessionFormatEventV4[],
  ): unknown
}

export interface CordisHostContext {
  readonly sessionPersistence?: DshSessionPersistenceLike
  readonly workspaceRegistry?: DshWorkspaceRegistryLike
  readonly projectionCache?: DshProjectionCacheLike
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

/**
 * Strictly fail-closed owner authentication guard.
 * Returns `null` when authorized as `'owner'`, or `{ status, error }` otherwise.
 */
export function enforceOwnerAdmission(
  conn: HostConnection | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  const admission = conn.admit(req)
  if (!admission || typeof admission !== 'object') {
    return { status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  const kind = admission.peer?.principal?.kind
  if (kind !== 'owner') {
    return { status: 403, error: 'Owner privilege required for session import' }
  }
  return null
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
        const val = sourceCtx.reflect.get(serviceName)
        if (val !== undefined) return val as T
      }
      if (typeof ctx.reflect?.get === 'function') {
        const val = ctx.reflect.get(serviceName)
        if (val !== undefined) return val as T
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
    const sp = safeGetService<DshSessionPersistenceLike>(sourceCtx, 'sessionPersistence')
    const wsReg = safeGetService<DshWorkspaceRegistryLike>(sourceCtx, 'workspaceRegistry')
    const projCache = safeGetService<DshProjectionCacheLike>(sourceCtx, 'sessionProjectionCache')
      ?? safeGetService<DshProjectionCacheLike>(sourceCtx, 'projectionCache')
    const sessionsSvc = safeGetService<{ attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void> }>(sourceCtx, 'sessions')

    if (!sp && !wsReg && !sessionsSvc?.attachSession) return undefined

    const listExistingWorkspaces = (): ExistingWorkspaceInfo[] => {
      if (!wsReg || typeof wsReg.list !== 'function') return []
      return wsReg.list().map((ws) => ({
        id: ws.id,
        path: ws.path,
        ...(ws.title ? { title: ws.title } : {}),
      }))
    }

    /**
     * Strictly match/fold a session's `cwd` to a real local workspace directory:
     * - Existing local worktree -> folded to main repo root
     * - Longest-prefix match against existing workspaces -> matched workspace path
     * - Existing local directory without workspace -> returns local realpath for dedicated creation
     * - Missing local directory or missing cwd -> returns `undefined` (NEVER attaches to `wsReg.list()[0]`)
     */
    const resolveWorkspaceCwd = async (preferredCwd?: string): Promise<string | undefined> => {
      const assignment = classifyWorkspaceAssignment(preferredCwd, listExistingWorkspaces())
      if (assignment.status === 'matched' || assignment.status === 'create') {
        return assignment.resolvedCwd
      }
      return undefined
    }

    // Native DSH v0.2.2-rc.5 `SessionPersistence` (handle-based `create`/`open`/`stat`)
    const hasNativePersistence = typeof sp?.create === 'function'

    const createSession = hasNativePersistence
      ? async (header: SessionFormatHeaderV4, events: readonly SessionFormatEventV4[]): Promise<void> => {
          const dshHeader: Record<string, unknown> = {
            version: header.version,
            id: header.id,
            createdAt: header.createdAt,
            ...(header.cwd ? { cwd: header.cwd } : {}),
            isSeeded: false,
            delegationDepth: 0,
          }
          const handle = await sp!.create!(dshHeader)
          try {
            if (events.length > 0) {
              await handle.append(events)
            }
            await handle.flush()
          } finally {
            await handle.close()
          }
          if (typeof projCache?.coldSnapshot === 'function') {
            try {
              projCache.coldSnapshot(dshHeader, 0, events)
            } catch {
              // Non-fatal projection cache warm failure
            }
          }
        }
      : sp?.createSession?.bind(sp)

    const appendEvents = (hasNativePersistence && typeof sp?.open === 'function')
      ? async (sessionId: string, events: readonly SessionFormatEventV4[]): Promise<void> => {
          if (events.length === 0) return
          const handle = await sp!.open!(sessionId, 'write')
          try {
            let nextSeq = events[0]!.seq
            if (typeof handle.read === 'function') {
              const existing = await handle.read()
              nextSeq = existing.events.length > 0
                ? existing.events[existing.events.length - 1]!.seq + 1
                : 0
            }
            const renumbered = events.map((ev, idx) => ({ ...ev, seq: nextSeq + idx }))
            await handle.append(renumbered)
            await handle.flush()
          } finally {
            await handle.close()
          }
        }
      : sp?.appendEvents?.bind(sp)

    const hasSession = (hasNativePersistence && typeof sp?.stat === 'function')
      ? async (sessionId: string): Promise<boolean> => {
          try {
            const st = await sp!.stat!(sessionId)
            return st !== undefined && st !== null
          } catch {
            return false
          }
        }
      : sp?.hasSession?.bind(sp)

    const attachSession = async (sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void> => {
      if (wsReg && typeof wsReg.create === 'function') {
        const cwdRaw = typeof metadata?.cwd === 'string' ? metadata.cwd : undefined
        const assignment = classifyWorkspaceAssignment(cwdRaw, listExistingWorkspaces())
        if (assignment.status === 'matched' && assignment.resolvedCwd) {
          const existingEntity = wsReg.list().find((w) => w.id === assignment.workspaceId)
            ?? (await wsReg.resolveByPath(assignment.resolvedCwd))
          if (existingEntity) {
            await existingEntity.attachSession(sessionId)
            return
          }
        }
        if (assignment.status === 'create' && assignment.resolvedCwd) {
          const workspace = (await wsReg.resolveByPath(assignment.resolvedCwd))
            ?? (await wsReg.create(assignment.resolvedCwd))
          await workspace.attachSession(sessionId)
          return
        }
        // `missing` or `nocwd`: leave intentionally ungrouped (never mis-assign to an unrelated workspace).
        return
      }
      if (sp?.attachSession) {
        await sp.attachSession(sessionId, metadata)
        return
      }
      if (sessionsSvc?.attachSession) {
        await sessionsSvc.attachSession(sessionId, metadata)
      }
    }

    return {
      resolveWorkspaceCwd,
      ...(createSession ? { createSession } : {}),
      ...(appendEvents ? { appendEvents } : {}),
      ...(hasSession ? { hasSession } : {}),
      attachSession,
    }
  }

  const handleScan = async (body: Record<string, unknown>, sourceCtx?: CordisHostContext) => {
    const sources = Array.isArray(body.sources)
      ? body.sources.filter((s): s is ImportSourceId => typeof s === 'string')
      : undefined
    const customDir = typeof body.customDir === 'string' && body.customDir.trim().length > 0
      ? body.customDir.trim()
      : undefined
    const wsReg = sourceCtx ? safeGetService<DshWorkspaceRegistryLike>(sourceCtx, 'workspaceRegistry') : undefined
    const existingWorkspaces: ExistingWorkspaceInfo[] =
      wsReg && typeof wsReg.list === 'function'
        ? wsReg.list().map((w) => ({
            id: w.id,
            path: w.path,
            ...(w.title ? { title: w.title } : {}),
          }))
        : []
    const result = await engine.scan({
      dshHome,
      maxFileBytes,
      existingWorkspaces,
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
          const authError = enforceOwnerAdmission(resolveConnection(wsCtx), req)
          if (authError) {
            sendJson(res, authError.status, { ok: false, error: authError.error })
            return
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
            sendJson(res, 200, await handleScan(body, wsCtx))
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
    ctx.inject!(['webServer', 'connection'], (child) => {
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
        return { status: 200, body: await handleScan(body, ctx) }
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

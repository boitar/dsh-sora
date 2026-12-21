/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-session-grants`.
 *
 * Provides the pure in-memory `sessionGrants` Host service, registers all
 * lifecycle invalidation listeners (`session/disposed`, `agent/disposed`,
 * `workspace/session-archived`, `workspace/session-unarchiving`, `session/event`,
 * `agent-preset/selected`), and mounts the 3 Owner-authenticated exact HTTP routes:
 * - `GET  /api/dsh-sora/session-grants?sessionId=...`
 * - `POST /api/dsh-sora/session-grants/revoke`
 * - `POST /api/dsh-sora/session-grants/clear`
 *
 * @module @dsh-sora/dsh-session-grants
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  API_CLEAR_PATH,
  API_GRANTS_PATH,
  API_REVOKE_PATH,
  clampMaxPostBytes,
  createSessionGrantsHttpHandlers,
  PeerCsrfStore,
  type ConnectionServiceLike,
} from './core/http.ts'
import { SESSION_GRANTS_CHANGED_EVENT, type SessionGrantsChangedPayload } from './core/grant-spec.ts'
import {
  DEFAULT_AUTO_PRESET_NAME,
  SessionGrantEngine,
  type AgentLike,
  type SessionLike,
} from './core/state.ts'

export * from './core/grant-spec.ts'
export * from './core/fs-scope.ts'
export * from './core/shell-scope.ts'
export * from './core/state.ts'
export * from './core/http.ts'

export const name = 'dsh-sora-session-grants'

export const INVALIDATING_SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'working-directory/change',
  'agent-preset/selected',
])

export interface SessionGrantsPluginConfig {
  readonly autoPresetName?: string
  readonly rootfsHelperBin?: string
  readonly maxPostBytes?: number
  readonly bodyTimeoutMs?: number
}

export interface WebServerRouteSpec {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface HostWebServerLike {
  readonly protocol?: string
  register(route: WebServerRouteSpec): () => void
}

export interface SessionGrantsHostContext {
  readonly webServer?: HostWebServerLike
  readonly connection?: ConnectionServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: {
    get?(serviceName: string): unknown
    provide?(serviceName: string, value: unknown): () => void
  }
  readonly provide?: (serviceName: string, value: unknown) => (() => void) | void
  readonly inject?: (deps: readonly string[], callback: (child: SessionGrantsHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void
  readonly emit?: (event: string, ...args: unknown[]) => unknown
}

function resolveService(
  serviceName: string,
  primaryCtx: SessionGrantsHostContext,
  fallbackCtx?: SessionGrantsHostContext,
): unknown {
  const tryRead = (c: SessionGrantsHostContext | undefined): unknown => {
    if (!c) return undefined
    try {
      if (typeof c.get === 'function') {
        const val = c.get(serviceName)
        if (val !== undefined) return val
      }
    } catch { /* ignore */ }
    try {
      if (typeof c.reflect?.get === 'function') {
        const val = c.reflect.get(serviceName)
        if (val !== undefined) return val
      }
    } catch { /* ignore */ }
    // Bare stub contexts in unit tests without Cordis proxy
    if (!c.reflect && typeof c.get !== 'function') {
      return (c as Record<string, unknown>)[serviceName]
    }
    return undefined
  }
  return tryRead(primaryCtx) ?? tryRead(fallbackCtx)
}

export function apply(ctx: SessionGrantsHostContext, config: SessionGrantsPluginConfig = {}): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: (() => void) | void): void => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  const csrfStore = new PeerCsrfStore()
  const engine = new SessionGrantEngine({
    getService: (serviceName) => resolveService(serviceName, ctx),
    emitChanged: (payload: SessionGrantsChangedPayload) => {
      try {
        ctx.emit?.(SESSION_GRANTS_CHANGED_EVENT, payload)
      } catch {
        // Never allow listener errors to disrupt grant state updates
      }
    },
    autoPresetName: typeof config.autoPresetName === 'string' && config.autoPresetName.trim().length > 0
      ? config.autoPresetName.trim()
      : DEFAULT_AUTO_PRESET_NAME,
    rootfsHelperBin: config.rootfsHelperBin,
  })

  // Provide `sessionGrants` host service
  if (typeof ctx.provide === 'function') {
    addDisposer(ctx.provide('sessionGrants', engine))
  } else if (typeof ctx.reflect?.provide === 'function') {
    addDisposer(ctx.reflect.provide('sessionGrants', engine))
  }

  // Lifecycle invalidation hooks (RFC §5)
  if (typeof ctx.on === 'function') {
    addDisposer(ctx.on('session/disposed', (sessionArg) => {
      engine.invalidateSession(sessionArg as SessionLike | undefined, { dispose: true })
    }))

    addDisposer(ctx.on('agent/disposed', (payloadArg) => {
      const payload = payloadArg as { readonly agent?: AgentLike } | undefined
      engine.invalidateAgent(payload?.agent)
    }))

    addDisposer(ctx.on('workspace/session-archived', (payloadArg) => {
      const payload = payloadArg as { readonly sessionId?: string } | undefined
      if (typeof payload?.sessionId === 'string') {
        engine.invalidateSessionById(payload.sessionId, { dispose: false })
      }
    }))

    addDisposer(ctx.on('workspace/session-unarchiving', (payloadArg) => {
      const payload = payloadArg as { readonly sessionId?: string } | undefined
      if (typeof payload?.sessionId === 'string') {
        engine.invalidateSessionById(payload.sessionId, { dispose: false })
      }
    }))

    addDisposer(ctx.on('session/event', (sessionArg, eventArg) => {
      const event = eventArg as { readonly type?: string } | undefined
      if (typeof event?.type === 'string' && INVALIDATING_SESSION_EVENT_TYPES.has(event.type)) {
        engine.invalidateSession(sessionArg as SessionLike | undefined, { dispose: false })
      }
    }))

    addDisposer(ctx.on('agent-preset/selected', (payloadArg) => {
      const payload = payloadArg as { readonly sessionId?: string; readonly agentId?: string } | undefined
      const id = typeof payload?.sessionId === 'string'
        ? payload.sessionId
        : (typeof payload?.agentId === 'string' ? payload.agentId : undefined)
      if (id) engine.invalidateSessionById(id, { dispose: false })
    }))
  }

  // Mount the 3 exact Owner-authenticated HTTP routes when `webServer` is available
  const mountRoutes = (wsCtx: SessionGrantsHostContext): void => {
    const ws = wsCtx.webServer
    if (!ws || typeof ws.register !== 'function') return

    const protocol: 'http:' | 'https:' = ws.protocol === 'https:' ? 'https:' : 'http:'
    const handlers = createSessionGrantsHttpHandlers(
      engine,
      csrfStore,
      () => resolveService('connection', wsCtx, ctx) as ConnectionServiceLike | undefined,
      {
        maxPostBytes: clampMaxPostBytes(config.maxPostBytes),
        bodyTimeoutMs: config.bodyTimeoutMs,
        protocol,
      },
    )

    const registerAll = (): () => void => {
      const offList = ws.register({ kind: 'exact', path: API_GRANTS_PATH, handler: handlers.handleList })
      const offRevoke = ws.register({ kind: 'exact', path: API_REVOKE_PATH, handler: handlers.handleRevoke })
      const offClear = ws.register({ kind: 'exact', path: API_CLEAR_PATH, handler: handlers.handleClear })
      return () => {
        try { offList() } catch { /* ignore */ }
        try { offRevoke() } catch { /* ignore */ }
        try { offClear() } catch { /* ignore */ }
      }
    }

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerAll, 'dsh-sora-session-grants: HTTP routes')
    } else {
      addDisposer(registerAll())
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (wsCtx) => {
      mountRoutes(wsCtx)
    })
  } else {
    mountRoutes(ctx)
  }

  const cleanup = (): void => {
    engine.dispose()
    csrfStore.dispose()
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'dsh-sora-session-grants: lifecycle')
  }

  return cleanup
}

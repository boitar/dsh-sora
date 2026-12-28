/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-git-workbench`.
 *
 * Exposes `ctx.gitWorkbench` as a shared Cordis service (directly reusable by
 * Phase 2 workflows) and mounts fail-closed Owner-authenticated HTTP routes at
 * `/api/dsh-sora/git-workbench/*` via `ctx.inject(['webServer'])` (never
 * injecting `connection` — resolved dynamically on every request).
 *
 * @module @dsh-sora/dsh-git-workbench
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createGitWorkbenchService,
  type GitWorkbenchService,
  type LlmServiceLike,
} from './git-service.ts'
import {
  API_PREFIX_PATH,
  createGitWorkbenchHttpHandler,
  GitWorkbenchCsrfStore,
  type ConnectionServiceLike,
} from './http.ts'

export * from './validation.ts'
export * from './git-service.ts'
export * from './http.ts'

export const name = 'dsh-sora-git-workbench'

export interface GitWorkbenchPluginConfig {
  readonly trustedRoots?: readonly string[]
  readonly maxBodyBytes?: number
  readonly bodyTimeoutMs?: number
}

export interface HostWorkspaceRecordLike {
  readonly id?: string
  readonly path?: string
}

export interface HostWorkspaceRegistryLike {
  list?(): readonly HostWorkspaceRecordLike[]
}

export interface HostSessionLike {
  readonly id?: string
  readonly cwd?: string
  readonly header?: {
    readonly cwd?: string
  }
}

export interface HostSessionsServiceLike {
  list?(): readonly HostSessionLike[]
  values?(): Iterable<HostSessionLike>
}

export interface HostSandboxPolicyServiceLike {
  resolve?(): {
    readonly workspaceRoot?: string
    readonly additionalWritableRoots?: readonly string[]
  }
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

export interface GitWorkbenchHostContext {
  readonly webServer?: HostWebServerLike
  readonly connection?: ConnectionServiceLike
  readonly llm?: LlmServiceLike
  readonly workspaceRegistry?: HostWorkspaceRegistryLike
  readonly workspaces?: HostWorkspaceRegistryLike
  readonly sessions?: HostSessionsServiceLike
  readonly sandboxPolicy?: HostSandboxPolicyServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: {
    get?(serviceName: string): unknown
    provide?(serviceName: string, value: unknown): () => void
  }
  readonly provide?: (serviceName: string, value: unknown) => (() => void) | void
  readonly inject?: (deps: readonly string[], callback: (child: GitWorkbenchHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
}

function resolveService(
  serviceName: string,
  primaryCtx: GitWorkbenchHostContext,
  fallbackCtx?: GitWorkbenchHostContext,
): unknown {
  const tryRead = (c: GitWorkbenchHostContext | undefined): unknown => {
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
    if (!c.reflect && typeof c.get !== 'function') {
      return (c as Record<string, unknown>)[serviceName]
    }
    return undefined
  }
  return tryRead(primaryCtx) ?? tryRead(fallbackCtx)
}

export function apply(ctx: GitWorkbenchHostContext, config: GitWorkbenchPluginConfig = {}): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: (() => void) | void): void => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  const csrf = new GitWorkbenchCsrfStore()
  const service: GitWorkbenchService = createGitWorkbenchService({
    getLlm: () => resolveService('llm', ctx) as LlmServiceLike | undefined,
  })

  // Expose `ctx.gitWorkbench` for Phase 2 workflow automation and diagnostics
  if (typeof ctx.provide === 'function') {
    addDisposer(ctx.provide('gitWorkbench', service))
  } else if (typeof ctx.reflect?.provide === 'function') {
    addDisposer(ctx.reflect.provide('gitWorkbench', service))
  }

  const collectTrustedRoots = (wsCtx: GitWorkbenchHostContext): readonly string[] => {
    const roots = new Set<string>()
    const addRoot = (raw: unknown): void => {
      if (typeof raw === 'string' && raw.trim().length > 0) {
        roots.add(raw.trim())
      }
    }

    if (Array.isArray(config.trustedRoots)) {
      for (const r of config.trustedRoots) addRoot(r)
    }

    const wsReg = (resolveService('workspaceRegistry', wsCtx, ctx) ??
      resolveService('workspaces', wsCtx, ctx)) as HostWorkspaceRegistryLike | undefined
    if (wsReg && typeof wsReg.list === 'function') {
      try {
        for (const ws of wsReg.list()) {
          addRoot(ws?.path)
        }
      } catch { /* ignore */ }
    }

    const sessionsSvc = resolveService('sessions', wsCtx, ctx) as HostSessionsServiceLike | undefined
    if (sessionsSvc) {
      try {
        const iter: Iterable<HostSessionLike> =
          typeof sessionsSvc.list === 'function'
            ? sessionsSvc.list()
            : typeof sessionsSvc.values === 'function'
              ? sessionsSvc.values()
              : []
        for (const s of iter) {
          addRoot(s?.header?.cwd)
          addRoot(s?.cwd)
        }
      } catch { /* ignore */ }
    }

    const sandboxPolicy = resolveService('sandboxPolicy', wsCtx, ctx) as HostSandboxPolicyServiceLike | undefined
    if (sandboxPolicy && typeof sandboxPolicy.resolve === 'function') {
      try {
        const resolved = sandboxPolicy.resolve()
        addRoot(resolved?.workspaceRoot)
        if (Array.isArray(resolved?.additionalWritableRoots)) {
          for (const extra of resolved.additionalWritableRoots) addRoot(extra)
        }
      } catch { /* ignore */ }
    }

    return [...roots]
  }

  const mountRoutes = (wsCtx: GitWorkbenchHostContext): void => {
    const ws = wsCtx.webServer
    if (!ws || typeof ws.register !== 'function') return

    const protocol: 'http:' | 'https:' = ws.protocol === 'https:' ? 'https:' : 'http:'
    const handler = createGitWorkbenchHttpHandler({
      service,
      csrf,
      getConnection: () => resolveService('connection', wsCtx, ctx) as ConnectionServiceLike | undefined,
      getTrustedRoots: () => collectTrustedRoots(wsCtx),
      protocol,
      maxBodyBytes: config.maxBodyBytes,
      bodyTimeoutMs: config.bodyTimeoutMs,
    })

    const register = (): () => void => {
      const off = ws.register({
        kind: 'prefix',
        path: API_PREFIX_PATH,
        handler,
      })
      return () => {
        try { off() } catch { /* ignore */ }
      }
    }

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(register, 'dsh-sora-git-workbench: HTTP routes')
    } else {
      addDisposer(register())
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
    csrf.dispose()
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'dsh-sora-git-workbench: lifecycle')
  }

  return cleanup
}

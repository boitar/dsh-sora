/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-privacy-mask`.
 *
 * Provides bidirectional transparent privacy masking across ALL `llm/stream`
 * calls (main chat, compaction, title generation, composer predictions,
 * auto-approve, memory extraction) while keeping raw sensitive values strictly
 * in process memory (zero plaintext on disk).
 *
 * Mounts fail-closed, owner-authenticated HTTP routes under
 * `/api/dsh-sora/privacy-mask/*` via `ctx.inject(['webServer'])` (never
 * injecting `connection` — resolved dynamically on every request).
 *
 * @module @dsh-sora/dsh-privacy-mask
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { PrivacyMaskConfigStore, resolveDshHome } from './config.ts'
import { buildHelperConfigurePayload, RedactHelperClient } from './helper-client.ts'
import {
  API_PREFIX_PATH,
  createPrivacyMaskHttpHandler,
  PrivacyMaskCsrfStore,
  type ConnectionServiceLike,
  type ProviderSummaryLike,
} from './http.ts'
import {
  createLlmStreamInterceptor,
  PRIVACY_MASK_CHANGED_EVENT,
  type GenerateOptionsLike,
} from './interceptor.ts'
import type { StreamChunkLike } from './stream-restorer.ts'
import { SessionVault } from './vault.ts'

export * from './secret-store.ts'
export * from './config.ts'
export * from './detector.ts'
export * from './vault.ts'
export * from './helper-client.ts'
export * from './stream-restorer.ts'
export * from './interceptor.ts'
export * from './http.ts'

export const name = 'dsh-sora-privacy-mask'

export interface PrivacyMaskPluginConfig {
  readonly defaultEnabled?: boolean
  readonly dshHome?: string
  readonly helperBin?: string
  readonly maxBodyBytes?: number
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

export interface LlmServiceLike {
  listProviders?(): readonly ProviderSummaryLike[]
}

export interface PrivacyMaskHostContext {
  readonly webServer?: HostWebServerLike
  readonly connection?: ConnectionServiceLike
  readonly llm?: LlmServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: {
    get?(serviceName: string): unknown
    provide?(serviceName: string, value: unknown): () => void
  }
  readonly provide?: (serviceName: string, value: unknown) => (() => void) | void
  readonly inject?: (deps: readonly string[], callback: (child: PrivacyMaskHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: boolean | { readonly prepend?: boolean; readonly global?: boolean },
  ) => (() => void) | void
  readonly emit?: (event: string, ...args: unknown[]) => unknown
}

export interface PrivacyMaskServiceHandle {
  readonly configStore: PrivacyMaskConfigStore
  readonly vault: SessionVault
  readonly helperClient: RedactHelperClient
}

function resolveService(
  serviceName: string,
  primaryCtx: PrivacyMaskHostContext,
  fallbackCtx?: PrivacyMaskHostContext,
): unknown {
  const tryRead = (c: PrivacyMaskHostContext | undefined): unknown => {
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

export function apply(ctx: PrivacyMaskHostContext, config: PrivacyMaskPluginConfig = {}): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: (() => void) | void): void => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  const dshHome = resolveDshHome(config.dshHome)
  const configStore = new PrivacyMaskConfigStore({
    dshHome,
    defaultEnabled: Boolean(config.defaultEnabled),
  })
  const vault = new SessionVault({ dshHome })
  const csrf = new PrivacyMaskCsrfStore()
  const helperClient = new RedactHelperClient({
    helperBin: config.helperBin,
    defaultModelDir: configStore.getResolvedModelDir(),
  })

  const syncHelperConfig = (): void => {
    if (!helperClient.isConfigured || helperClient.isClosed) return
    const payload = buildHelperConfigurePayload(
      configStore.getConfig(),
      configStore.getAllowHmacKeyHex(),
      configStore.getResolvedModelDir(),
    )
    helperClient.setDesiredConfig(payload)
    // Hot-sync immediately if the helper process is already running
    if (helperClient.pid !== null) {
      void helperClient.syncConfig(payload).catch(() => {
        // Handled lazily on next RPC call
      })
    }
  }
  syncHelperConfig()

  const emitChanged = (sessionId?: string): void => {
    try {
      ctx.emit?.(PRIVACY_MASK_CHANGED_EVENT, {
        ts: Date.now(),
        ...(sessionId ? { sessionId } : {}),
        revision: configStore.getConfig().revision,
      })
    } catch {
      // Never let observer failure disturb masking
    }
  }

  // Expose service handle for internal diagnostics / tests
  const serviceHandle: PrivacyMaskServiceHandle = { configStore, vault, helperClient }
  if (typeof ctx.provide === 'function') {
    addDisposer(ctx.provide('privacyMask', serviceHandle))
  } else if (typeof ctx.reflect?.provide === 'function') {
    addDisposer(ctx.reflect.provide('privacyMask', serviceHandle))
  }

  // Register `llm/stream` waterfall listener
  if (typeof ctx.on === 'function') {
    const interceptor = createLlmStreamInterceptor({
      configStore,
      vault,
      helperClient,
      onAuditChanged: (sid) => emitChanged(sid),
    })
    addDisposer(
      ctx.on(
        'llm/stream',
        (optionsArg, nextArg) =>
          interceptor(
            optionsArg as GenerateOptionsLike,
            nextArg as (overrideOptions?: GenerateOptionsLike) => AsyncIterable<StreamChunkLike>,
          ),
        { prepend: true },
      ),
    )
  }

  // Mount prefix HTTP routes when `webServer` is available (NEVER inject `connection`)
  const mountRoutes = (wsCtx: PrivacyMaskHostContext): void => {
    const ws = wsCtx.webServer
    if (!ws || typeof ws.register !== 'function') return

    const protocol: 'http:' | 'https:' = ws.protocol === 'https:' ? 'https:' : 'http:'
    const handler = createPrivacyMaskHttpHandler({
      configStore,
      vault,
      csrf,
      helperClient,
      getConnection: () => resolveService('connection', wsCtx, ctx) as ConnectionServiceLike | undefined,
      listProviders: () => {
        const llm = resolveService('llm', wsCtx, ctx) as LlmServiceLike | undefined
        try {
          const list = llm?.listProviders?.()
          if (!Array.isArray(list)) return []
          return list
            .filter((p) => p && typeof p.id === 'string' && p.id.length > 0)
            .map((p) => ({ id: p.id, name: typeof p.name === 'string' && p.name ? p.name : p.id }))
        } catch {
          return []
        }
      },
      onConfigSynced: () => syncHelperConfig(),
      onStateChanged: (sid) => emitChanged(sid),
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
      wsCtx.effect(register, 'dsh-sora-privacy-mask: HTTP routes')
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
    void helperClient.close().catch(() => { /* ignore */ })
    vault.dispose()
    csrf.dispose()
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'dsh-sora-privacy-mask: lifecycle')
  }

  return cleanup
}

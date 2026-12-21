/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-turbo-mode`.
 *
 * Hardening (B02, B06, I08, I16):
 * - Owns a shared plugin lifecycle `AbortController` aborted on `dispose` so
 *   zero helper calls or Node fallbacks continue after teardown.
 * - Owns per-instance `PrivateSpillManager` and `WebDigestService` private
 *   `0700` tmpdirs cleaned up automatically on `dispose`.
 * - Mounts `GET /api/dsh-sora/turbo-mode/status` via `ctx.inject(['webServer'], ...)`
 *   ONLY (NOT requiring `connection` to stay mounted!) and resolves `connection`
 *   live on every HTTP request, failing closed with `503` whenever `connection`
 *   is missing, unloaded, or throws (I16).
 *
 * @module @dsh-sora/dsh-turbo-mode
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Config, DEFAULT_TURBO_CONFIG, readLiveConfig, type TurboModeConfigValues, type TurboModePluginConfig } from './config.ts'
import {
  resolveService,
  type ConnectionAdmissionResult,
  type ConnectionServiceLike,
  type HostHttpHandler,
  type SettingsServiceLike,
  type SystemPromptServiceLike,
  type ToolsServiceLike,
  type TurboHostContext,
  type WebServerLike,
} from './dsh-types.ts'
import { TurboHelperClient } from './engine/client.ts'
import { GlobalConcurrencyPool } from './engine/dag.ts'
import { PrivateSpillManager } from './output.ts'
import {
  checkTurboBatchPermission,
  checkTurboFetchPermission,
  evaluateReadonlyShellGuard,
  resolveSessionPermissions,
} from './permissions.ts'
import { registerTurboTools, type RegisteredTurboTools } from './tools.ts'
import { WebDigestService } from './web-digest.ts'

export { Config, DEFAULT_TURBO_CONFIG, readLiveConfig } from './config.ts'
export type { TurboModeConfigValues, TurboModePluginConfig } from './config.ts'
export * from './dsh-types.ts'
export * from './permissions.ts'
export * from './output.ts'
export * from './engine/client.ts'
export * from './engine/linear-regex.ts'
export * from './engine/node-fallback.ts'
export * from './engine/dag.ts'
export * from './web-digest.ts'
export * from './tools.ts'

export const name = 'dsh-sora-turbo-mode'
export const inject = ['tools', 'systemPrompt'] as const
export const API_STATUS_PATH = '/api/dsh-sora/turbo-mode/status'
export const PROMPT_SECTION_NAME = 'sora:turbo'
export const PROMPT_SECTION_ORDER = 1510
export const PROMPT_CONTEXT_NAME = 'sora:turbo-policy'
export const PROMPT_CONTEXT_ORDER = 118

/**
 * Strict synchronous fail-closed owner authentication guard aligned with DSH v0.2.2-rc.5:
 * - Missing `connection`, missing `admit()`, or thrown error -> `503`
 * - `{ rejection: 401 | 403 }` -> `401` / `403`
 * - Missing or non-`owner` principal -> `403`
 */
export function enforceTurboOwnerAdmission(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { status: 503, error: 'Authentication service unavailable' }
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

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(payload))
}

/**
 * Create the read-only HTTP handler for `GET /api/dsh-sora/turbo-mode/status`.
 * Never executes commands or mutates workspace state.
 */
export function createTurboStatusHandler(
  getConnection: () => ConnectionServiceLike | undefined,
  readConfig: () => TurboModeConfigValues,
  helperClient: TurboHelperClient,
): HostHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denied = enforceTurboOwnerAdmission(getConnection(), req)
      if (denied) {
        sendJson(res, denied.status, { ok: false, error: denied.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'GET, HEAD' })
        return
      }

      const cfg = readConfig()
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end()
        return
      }

      const helper = await helperClient.getStatus({
        cacheMaxMb: cfg.cacheMaxMb,
        maxParallel: cfg.maxParallel,
      })
      sendJson(res, 200, {
        ok: true,
        config: {
          enabled: cfg.enabled,
          maxParallel: cfg.maxParallel,
          cacheMaxMb: cfg.cacheMaxMb,
          maxOutputBytes: cfg.maxOutputBytes,
          allowDirectExec: cfg.allowDirectExec,
          allowWebDigest: cfg.allowWebDigest,
          guardReadonlyShell: cfg.guardReadonlyShell,
        },
        helper,
      })
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export interface TurboModePluginHandle {
  readonly helperClient: TurboHelperClient
  readonly webDigest: WebDigestService
  readonly spillManager: PrivateSpillManager
  readonly concurrencyPool: GlobalConcurrencyPool
  readonly tools?: RegisteredTurboTools
  readonly readConfig: () => TurboModeConfigValues
  readonly dispose: () => Promise<void>
}

export function apply(
  ctx: TurboHostContext,
  config: TurboModePluginConfig = {},
): TurboModePluginHandle {
  const readConfig = (): TurboModeConfigValues => readLiveConfig(config)
  const initial = readConfig()

  const lifecycleController = new AbortController()
  const helperClient = new TurboHelperClient({
    helperBin: config.helperBin,
    cacheMaxMb: initial.cacheMaxMb,
    maxParallel: initial.maxParallel,
    lifecycleSignal: lifecycleController.signal,
  })
  const spillManager = new PrivateSpillManager(config.spillDir)
  const webDigest = new WebDigestService()
  const concurrencyPool = new GlobalConcurrencyPool(initial.maxParallel)
  const cleanups: Array<() => void> = []
  let disposePromise: Promise<void> | null = null

  const runDispose = (): Promise<void> => {
    if (disposePromise) return disposePromise
    if (!lifecycleController.signal.aborted) {
      lifecycleController.abort(new Error('dsh-sora-turbo-mode disposed'))
    }
    for (const fn of cleanups) {
      try { fn() } catch { /* ignore */ }
    }
    cleanups.length = 0
    disposePromise = Promise.allSettled([
      helperClient.close(),
      spillManager.dispose(),
      webDigest.dispose(),
    ]).then(() => undefined)
    return disposePromise
  }

  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => {
      void runDispose()
    })
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      void runDispose()
    }, 'dsh-sora-turbo-mode:lifecycle-cleanup')
  }

  // Suppress duplicate auto-generated settings form when custom Settings section is used.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (settingsCtx) => {
      const settingsSvc = resolveService<SettingsServiceLike>(settingsCtx, 'settings')
      if (settingsSvc && typeof settingsSvc.configure === 'function' && ctx.fiber) {
        const undo = settingsSvc.configure({ auto: false }, ctx.fiber)
        if (typeof settingsCtx.effect === 'function' && typeof undo === 'function') {
          settingsCtx.effect(() => undo, 'dsh-sora-turbo-mode:custom-settings-page')
        }
      }
    })
  }

  // 1. Register tools & fail-closed tool guard
  const toolsSvc = resolveService<ToolsServiceLike>(ctx, 'tools')
  let registeredTools: RegisteredTurboTools | undefined
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    registeredTools = registerTurboTools({
      ctx,
      tools: toolsSvc,
      readConfig,
      helperClient,
      webDigest,
      spillManager,
      concurrencyPool,
      lifecycleSignal: lifecycleController.signal,
      allowUnpinnedNodeFallback: config.allowUnpinnedNodeFallback === true,
    })
    cleanups.push(registeredTools.dispose)

    if (typeof toolsSvc.guard === 'function') {
      const disposeGuard = toolsSvc.guard((execution) => {
        const cfg = readConfig()
        if (execution.name === 'sora_turbo_batch') {
          const perms = resolveSessionPermissions(ctx, execution.agent?.session, cfg)
          const denial = checkTurboBatchPermission(perms, execution.arguments)
          return denial ?? undefined
        }
        if (execution.name === 'sora_turbo_fetch') {
          const perms = resolveSessionPermissions(ctx, execution.agent?.session, cfg)
          const denial = checkTurboFetchPermission(perms)
          return denial ?? undefined
        }
        if (execution.name === 'bash' || execution.name === 'pwsh') {
          if (!cfg.enabled || !cfg.guardReadonlyShell) return undefined
          if (typeof toolsSvc.get === 'function') {
            const batchVisible = toolsSvc.get('sora_turbo_batch', execution.agent, execution.toolSet)
            if (!batchVisible) return undefined
          }
          const guidance = evaluateReadonlyShellGuard(execution.name, execution.arguments, cfg)
          return guidance ?? undefined
        }
        return undefined
      })
      cleanups.push(disposeGuard)
    }
  }

  // 2. Dynamic System Prompt injection (zero prompt pollution when disabled or restricted away)
  const promptSvc = resolveService<SystemPromptServiceLike>(ctx, 'systemPrompt')
  if (promptSvc && typeof promptSvc.section === 'function' && typeof promptSvc.context === 'function') {
    const isBatchVisible = (agent: unknown, scope: unknown, toolSet: unknown): boolean => {
      if (!readConfig().enabled) return false
      if (toolsSvc && typeof toolsSvc.get === 'function') {
        const targetScope = agent ?? scope
        return toolsSvc.get('sora_turbo_batch', targetScope, toolSet as never) !== undefined
      }
      return true
    }

    cleanups.push(
      promptSvc.section({
        name: PROMPT_SECTION_NAME,
        order: PROMPT_SECTION_ORDER,
        interpolate: false,
        text: (context) => {
          if (!isBatchVisible(context.agent, context.scope, context.toolSet)) return ''
          const cfg = readConfig()
          const webHint = cfg.allowWebDigest
            ? ' Use `sora_turbo_fetch` for structured web page outlines and cached section/query slices.'
            : ''
          return [
            '## DSH Sora Turbo Mode',
            'When exploring a workspace (listing trees, multi-pattern searches, reading multiple file slices, or inspecting code outlines), combine independent read-only jobs into a single `sora_turbo_batch` call (up to 16 jobs with optional `after`/`afterAny` DAG ordering) rather than issuing many sequential single-file calls.',
            'Prefer `compact: true` for verbose outputs; truncated outputs automatically spill to a local temp file path you can slice on demand.' + webHint,
          ].join('\n')
        },
      }),
    )

    cleanups.push(
      promptSvc.context({
        name: PROMPT_CONTEXT_NAME,
        order: PROMPT_CONTEXT_ORDER,
        interpolate: false,
        text: (context) => {
          if (!isBatchVisible(context.agent, context.scope, context.toolSet)) return ''
          const cfg = readConfig()
          const perms = resolveSessionPermissions(ctx, context.agent?.session, cfg)
          const execNote = perms.directExecAllowed
            ? 'direct exec jobs allowed (danger-full-access + allowDirectExec=true)'
            : 'read-only workspace jobs only (exec jobs denied under current policy)'
          return `Turbo Mode active: maxParallel=${cfg.maxParallel}, maxOutputBytes=${cfg.maxOutputBytes}, ${execNote}.`
        },
      }),
    )
  }

  // 3. Read-only owner-authenticated status HTTP endpoint:
  // Inject ONLY ['webServer'] and read `connection` live on every request so
  // missing/unloaded `connection` ALWAYS stays mounted and returns HTTP 503 (I16).
  const mountWebServer = (wsCtx: TurboHostContext): void => {
    const webServer = resolveService<WebServerLike>(wsCtx, 'webServer')
    if (!webServer || typeof webServer.register !== 'function') return

    const getConn = (): ConnectionServiceLike | undefined =>
      resolveService<ConnectionServiceLike>(wsCtx, 'connection') ?? resolveService<ConnectionServiceLike>(ctx, 'connection')

    const handler = createTurboStatusHandler(getConn, readConfig, helperClient)
    const registerRoute = (): (() => void) =>
      webServer.register({
        kind: 'exact',
        path: API_STATUS_PATH,
        handler,
      })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoute, 'dsh-sora-turbo-mode:status-route')
    } else {
      cleanups.push(registerRoute())
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (child) => {
      mountWebServer(child)
    })
  } else {
    mountWebServer(ctx)
  }

  return {
    helperClient,
    webDigest,
    spillManager,
    concurrencyPool,
    tools: registeredTools,
    readConfig,
    dispose: runDispose,
  }
}

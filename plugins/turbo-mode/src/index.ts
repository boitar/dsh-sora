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

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Config, DEFAULT_TURBO_CONFIG, readLiveConfig, type TurboModeConfigValues, type TurboModePluginConfig } from './config.ts'
import {
  resolveService,
  type AdmittedPeerLike,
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
export const API_ONBOARDING_DISMISS_PATH = '/api/dsh-sora/turbo-mode/onboarding/dismiss'
export const TURBO_CUSTOM_HEADER = 'x-dsh-sora-turbo-mode'
export const TURBO_CSRF_HEADER = 'x-dsh-sora-turbo-mode-csrf'
export const PROMPT_SECTION_NAME = 'sora:turbo'
export const PROMPT_SECTION_ORDER = 1510
export const PROMPT_CONTEXT_NAME = 'sora:turbo-policy'
export const PROMPT_CONTEXT_ORDER = 118

export interface TurboUiState {
  readonly schemaVersion: 1
  readonly onboardingDismissed: boolean
  readonly onboardingDismissedAt?: string
}

export function resolveDefaultTurboStateDir(): string {
  const dshHome = process.env.DSH_HOME?.trim()
  const base = dshHome ? resolve(dshHome) : join(homedir(), '.dsh')
  return join(base, 'storages', 'dsh-sora-turbo-mode')
}

export class TurboUiStateStore {
  private readonly filePath: string
  private state: TurboUiState

  constructor(stateDir?: string) {
    const dir = stateDir ? resolve(stateDir) : resolveDefaultTurboStateDir()
    this.filePath = join(dir, 'ui-state.json')
    this.state = this.loadFromDisk()
  }

  private loadFromDisk(): TurboUiState {
    if (!existsSync(this.filePath)) {
      return { schemaVersion: 1, onboardingDismissed: false }
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<TurboUiState> | null
      return {
        schemaVersion: 1,
        onboardingDismissed: raw?.onboardingDismissed === true,
        ...(typeof raw?.onboardingDismissedAt === 'string' && raw.onboardingDismissedAt.trim()
          ? { onboardingDismissedAt: raw.onboardingDismissedAt.trim() }
          : {}),
      }
    } catch {
      return { schemaVersion: 1, onboardingDismissed: false }
    }
  }

  private persistAtomic(next: TurboUiState): void {
    const dir = resolve(this.filePath, '..')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }

  getState(): TurboUiState {
    return this.state
  }

  markOnboardingDismissed(): TurboUiState {
    if (this.state.onboardingDismissed && existsSync(this.filePath)) {
      return this.state
    }
    const next: TurboUiState = {
      schemaVersion: 1,
      onboardingDismissed: true,
      onboardingDismissedAt: new Date().toISOString(),
    }
    this.persistAtomic(next)
    this.state = next
    return this.state
  }
}

export class TurboCsrfStore {
  private readonly generation = randomUUID()
  private readonly secret = randomBytes(32)
  private readonly tokensByPeer = new WeakMap<object, string>()
  private disposed = false

  tokenForPeer(peer: AdmittedPeerLike | undefined): string | null {
    if (this.disposed || !peer || typeof peer !== 'object') return null
    if (peer.signal?.aborted) {
      this.tokensByPeer.delete(peer)
      return null
    }
    let token = this.tokensByPeer.get(peer)
    if (token === undefined) {
      const nonce = randomBytes(16).toString('hex')
      const peerId = typeof peer.id === 'string' && peer.id.length > 0 ? peer.id : 'owner-peer'
      token = createHmac('sha256', this.secret)
        .update(`${this.generation}:${peerId}:${nonce}`)
        .digest('base64url')
      this.tokensByPeer.set(peer, token)
      if (peer.signal) {
        peer.signal.addEventListener(
          'abort',
          () => {
            this.tokensByPeer.delete(peer)
          },
          { once: true },
        )
      }
    }
    return token
  }

  verifyForPeer(peer: AdmittedPeerLike | undefined, candidate: string | undefined): boolean {
    if (this.disposed || !peer || typeof peer !== 'object') return false
    if (peer.signal?.aborted) {
      this.tokensByPeer.delete(peer)
      return false
    }
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const expected = this.tokensByPeer.get(peer)
    if (expected === undefined) return false
    const a = Buffer.from(expected, 'utf8')
    const b = Buffer.from(candidate, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  dispose(): void {
    this.disposed = true
  }
}

function singleHeaderValue(raw: string | string[] | undefined): string | null | undefined {
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) return raw.length === 1 ? raw[0] : null
  return raw
}

const VALID_HOST_HEADER_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/

function validateTurboOriginAndHeaders(
  req: IncomingMessage,
  requireOrigin: boolean,
  expectedProtocol: 'http:' | 'https:',
): { readonly ok: true } | { readonly ok: false; readonly status: 403; readonly error: string } {
  const host = singleHeaderValue(req.headers.host)
  if (!host || !VALID_HOST_HEADER_RE.test(host)) {
    return { ok: false, status: 403, error: 'invalid_host' }
  }
  const customHdr = singleHeaderValue(req.headers[TURBO_CUSTOM_HEADER])
  if (customHdr !== '1') {
    return { ok: false, status: 403, error: 'missing_turbo_header' }
  }
  const fetchSite = singleHeaderValue(req.headers['sec-fetch-site'])
  if (fetchSite === null) {
    return { ok: false, status: 403, error: 'invalid_fetch_site' }
  }
  if (fetchSite !== undefined) {
    const low = fetchSite.trim().toLowerCase()
    if (low !== 'same-origin' && low !== 'none') {
      return { ok: false, status: 403, error: 'cross_site_forbidden' }
    }
  }
  const origin = singleHeaderValue(req.headers.origin)
  if (origin === null) {
    return { ok: false, status: 403, error: 'invalid_origin' }
  }
  if (origin !== undefined) {
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== expectedProtocol || parsed.host.toLowerCase() !== host.toLowerCase()) {
        return { ok: false, status: 403, error: 'origin_mismatch' }
      }
    } catch {
      return { ok: false, status: 403, error: 'invalid_origin' }
    }
  } else if (requireOrigin) {
    return { ok: false, status: 403, error: 'origin_required' }
  }

  if (origin === undefined) {
    const referer = singleHeaderValue(req.headers.referer)
    if (referer === null) {
      return { ok: false, status: 403, error: 'invalid_referer' }
    }
    if (referer !== undefined) {
      try {
        const parsed = new URL(referer)
        if (parsed.protocol !== expectedProtocol || parsed.host.toLowerCase() !== host.toLowerCase()) {
          return { ok: false, status: 403, error: 'referer_mismatch' }
        }
      } catch {
        return { ok: false, status: 403, error: 'invalid_referer' }
      }
    }
  }

  return { ok: true }
}

function admitTurboOwnerPeer(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
):
  | { readonly ok: true; readonly peer: AdmittedPeerLike }
  | { readonly ok: false; readonly status: number; readonly error: string } {
  if (!conn || typeof conn.admit !== 'function') {
    return { ok: false, status: 503, error: 'Authentication service unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { ok: false, status: 503, error: 'Authentication service unavailable' }
  }
  if (!admission || typeof admission !== 'object') {
    return { ok: false, status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      ok: false,
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  if (!admission.peer || admission.peer.principal?.kind !== 'owner') {
    return { ok: false, status: 403, error: 'Owner privilege required' }
  }
  if (admission.peer.signal?.aborted) {
    return { ok: false, status: 401, error: 'Peer disposed' }
  }
  return { ok: true, peer: admission.peer }
}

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
  uiStateStore?: TurboUiStateStore,
  csrfStore?: TurboCsrfStore,
  expectedProtocol: 'http:' | 'https:' = 'http:',
): HostHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const admitted = admitTurboOwnerPeer(getConnection(), req)
      if (!admitted.ok) {
        sendJson(res, admitted.status, { ok: false, error: admitted.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'GET, HEAD' })
        return
      }

      const originCheck = validateTurboOriginAndHeaders(req, false, expectedProtocol)
      if (!originCheck.ok) {
        sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
        return
      }

      const csrfToken = csrfStore ? csrfStore.tokenForPeer(admitted.peer) : null
      const extraHeaders = csrfToken ? { [TURBO_CSRF_HEADER]: csrfToken } : undefined

      const cfg = readConfig()
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(extraHeaders ?? {}),
        })
        res.end()
        return
      }

      const helper = await helperClient.getStatus({
        cacheMaxMb: cfg.cacheMaxMb,
        maxParallel: cfg.maxParallel,
      })
      sendJson(
        res,
        200,
        {
          ok: true,
          onboardingDismissed: uiStateStore ? uiStateStore.getState().onboardingDismissed : false,
          ...(csrfToken ? { csrfToken } : {}),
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
        },
        extraHeaders,
      )
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * Create the fail-closed Owner + Same-Origin + CSRF HTTP handler for
 * `POST /api/dsh-sora/turbo-mode/onboarding/dismiss`, persisting permanent
 * dismissal into `$DSH_HOME/storages/dsh-sora-turbo-mode/ui-state.json`.
 */
export function createTurboOnboardingDismissHandler(
  getConnection: () => ConnectionServiceLike | undefined,
  uiStateStore: TurboUiStateStore,
  csrfStore: TurboCsrfStore,
  expectedProtocol: 'http:' | 'https:' = 'http:',
): HostHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const admitted = admitTurboOwnerPeer(getConnection(), req)
      if (!admitted.ok) {
        sendJson(res, admitted.status, { ok: false, error: admitted.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'POST' })
        return
      }

      const originCheck = validateTurboOriginAndHeaders(req, true, expectedProtocol)
      if (!originCheck.ok) {
        sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
        return
      }

      const providedCsrf = singleHeaderValue(req.headers[TURBO_CSRF_HEADER]) ?? undefined
      if (!csrfStore.verifyForPeer(admitted.peer, providedCsrf)) {
        sendJson(res, 403, { ok: false, error: 'invalid_csrf_token' })
        return
      }

      const nextState = uiStateStore.markOnboardingDismissed()
      const freshToken = csrfStore.tokenForPeer(admitted.peer)
      sendJson(
        res,
        200,
        {
          ok: true,
          onboardingDismissed: nextState.onboardingDismissed,
          ...(nextState.onboardingDismissedAt
            ? { onboardingDismissedAt: nextState.onboardingDismissedAt }
            : {}),
        },
        freshToken ? { [TURBO_CSRF_HEADER]: freshToken } : undefined,
      )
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
  const uiStateStore = new TurboUiStateStore(config.stateDir)
  const csrfStore = new TurboCsrfStore()
  const cleanups: Array<() => void> = [() => csrfStore.dispose()]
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

    const expectedProtocol: 'http:' | 'https:' = webServer.protocol === 'https:' ? 'https:' : 'http:'
    const statusHandler = createTurboStatusHandler(
      getConn,
      readConfig,
      helperClient,
      uiStateStore,
      csrfStore,
      expectedProtocol,
    )
    const dismissHandler = createTurboOnboardingDismissHandler(getConn, uiStateStore, csrfStore, expectedProtocol)
    const registerRoutes = (): (() => void) => {
      const offStatus = webServer.register({
        kind: 'exact',
        path: API_STATUS_PATH,
        handler: statusHandler,
      })
      const offDismiss = webServer.register({
        kind: 'exact',
        path: API_ONBOARDING_DISMISS_PATH,
        handler: dismissHandler,
      })
      return () => {
        try { offDismiss() } catch { /* ignore */ }
        try { offStatus() } catch { /* ignore */ }
      }
    }

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoutes, 'dsh-sora-turbo-mode:http-routes')
    } else {
      cleanups.push(registerRoutes())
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

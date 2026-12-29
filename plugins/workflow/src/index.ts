/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-workflow`.
 *
 * Mounts:
 * 1. Persistent `WorkflowStore` + `WorkflowEngine` (with automatic startup
 *    checkpoint recovery for interrupted runs).
 * 2. Fail-closed Owner-authenticated HTTP routes at `/api/dsh-sora/workflow/*`
 *    via `ctx.inject(['webServer'])` (resolving `connection` dynamically per
 *    request, never injecting `connection`).
 * 3. Native main-agent tools (`list_workflows`, `create_workflow`,
 *    `suggest_workflow`, `revoke_workflow_suggestion`) via `ctx.inject(['tools'])`.
 * 4. Conservative system prompt guidance via `ctx.inject(['systemPrompt'])`.
 * 5. Scoped `approval/request` waterfall hook capturing runtime high-risk tool
 *    approvals from managed workflow step sessions into the HITL queue.
 *
 * @module @dsh-sora/dsh-workflow
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  extractModelSelectionFromSession,
  WorkflowEngine,
  type AgentRegistryLike,
  type AgentSessionLike,
  type GitWorkbenchServiceLike,
} from './engine.ts'
import {
  API_PREFIX_PATH,
  createWorkflowHttpHandler,
  WorkflowCsrfStore,
  type ConnectionServiceLike,
} from './http.ts'
import type { AgentDefaultModelLike, WorkflowLlmServiceLike } from './nl-authoring.ts'
import { WorkflowStore } from './store.ts'
import {
  registerWorkflowSystemPrompt,
  registerWorkflowTools,
  type DshSystemPromptLike,
  type DshToolsRegistryLike,
} from './tools.ts'

export * from './schema.ts'
export * from './validator.ts'
export * from './yaml.ts'
export * from './layout.ts'
export * from './templates.ts'
export * from './store.ts'
export * from './engine.ts'
export * from './nl-authoring.ts'
export * from './tools.ts'
export * from './http.ts'

export const name = 'dsh-sora-workflow'
export const WORKFLOW_CHANGED_EVENT = 'dsh-sora/workflow-changed'

export interface WorkflowPluginConfig {
  readonly storageDir?: string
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

export interface HostSessionLike extends AgentSessionLike {
  readonly id?: string
  readonly cwd?: string
  readonly header?: { readonly cwd?: string }
  requestHeader?(): {
    readonly config?: {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
  } | undefined
}

export interface HostSessionsServiceLike {
  get?(id: string): HostSessionLike | undefined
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

export interface WorkflowHostContext {
  readonly webServer?: HostWebServerLike
  readonly connection?: ConnectionServiceLike
  readonly agents?: AgentRegistryLike
  readonly gitWorkbench?: GitWorkbenchServiceLike
  readonly llm?: WorkflowLlmServiceLike
  readonly tools?: DshToolsRegistryLike
  readonly systemPrompt?: DshSystemPromptLike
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
  readonly inject?: (deps: readonly string[], callback: (child: WorkflowHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (
    event: string,
    listener: (...args: unknown[]) => unknown,
  ) => (() => void) | void
  readonly emit?: (event: string, ...args: unknown[]) => void
}

function resolveService(
  serviceName: string,
  primaryCtx: WorkflowHostContext,
  fallbackCtx?: WorkflowHostContext,
): unknown {
  const tryRead = (c: WorkflowHostContext | undefined): unknown => {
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

export function apply(ctx: WorkflowHostContext, config: WorkflowPluginConfig = {}): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: (() => void) | void): void => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  const store = new WorkflowStore({
    ...(config.storageDir ? { storageDir: config.storageDir } : {}),
  })
  const csrf = new WorkflowCsrfStore()

  const emitWorkflowChanged = (): void => {
    try {
      ctx.emit?.(WORKFLOW_CHANGED_EVENT, { at: Date.now() })
    } catch { /* ignore */ }
  }

  const readSessionModel = (
    sid: string,
    primaryCtx: WorkflowHostContext = ctx,
  ): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined => {
    const agentsSvc = resolveService('agents', primaryCtx, ctx) as AgentRegistryLike | undefined
    const fromAgent = agentsSvc?.get?.(sid)?.model?.current?.()
    if (fromAgent?.provider && fromAgent?.model) return fromAgent
    const sessionsSvc = resolveService('sessions', primaryCtx, ctx) as HostSessionsServiceLike | undefined
    const sess = sessionsSvc?.get?.(sid)
    const fromSessionEvents = extractModelSelectionFromSession(sess)
    if (fromSessionEvents) return fromSessionEvents
    const fromHeader = sess?.requestHeader?.()?.config
    if (fromHeader?.provider && fromHeader?.model) return fromHeader
    return undefined
  }

  const engine = new WorkflowEngine({
    store,
    getAgents: () => resolveService('agents', ctx) as AgentRegistryLike | undefined,
    getGitWorkbench: () => resolveService('gitWorkbench', ctx) as GitWorkbenchServiceLike | undefined,
    getLlm: () => resolveService('llm', ctx) as WorkflowLlmServiceLike | undefined,
    getAgentDefaultModel: () => resolveService('agentDefaultModel', ctx) as AgentDefaultModelLike | undefined,
    getSessionModel: (sid) => readSessionModel(sid, ctx),
    onMetricsChange: (metrics) => {
      try {
        ctx.emit?.('dsh-sora/workflow-metrics', metrics)
      } catch { /* ignore */ }
    },
    onStateChange: emitWorkflowChanged,
  })

  // Startup checkpoint recovery for any runs interrupted before restart
  engine.recoverInterruptedRuns()

  // Expose service on Cordis context for cross-plugin diagnostics
  const serviceFacade = { store, engine }
  if (typeof ctx.provide === 'function') {
    addDisposer(ctx.provide('dshSoraWorkflow', serviceFacade))
  } else if (typeof ctx.reflect?.provide === 'function') {
    addDisposer(ctx.reflect.provide('dshSoraWorkflow', serviceFacade))
  }

  // Capture runtime high-risk `approval/request` for managed workflow step sessions
  if (typeof ctx.on === 'function') {
    const offApproval = ctx.on('approval/request', (rawReq: unknown, rawNext: unknown) => {
      const next = typeof rawNext === 'function' ? (rawNext as () => Promise<unknown>) : async () => 'unavailable'
      const req = rawReq as {
        readonly agent?: { readonly id?: string }
        readonly toolName?: string
        readonly reason?: string
        readonly signal?: AbortSignal
      } | undefined
      const sid = req?.agent?.id
      if (typeof sid === 'string' && sid.length > 0 && typeof req?.toolName === 'string') {
        const handled = engine.handleRuntimeApprovalRequest(sid, {
          toolName: req.toolName,
          reason: req.reason,
          signal: req.signal,
        })
        if (handled) return handled
      }
      return next()
    })
    addDisposer(offApproval)
  }

  const collectTrustedRoots = (wsCtx: WorkflowHostContext): readonly string[] => {
    const roots = new Set<string>()
    const addRoot = (raw: unknown): void => {
      if (typeof raw === 'string' && raw.trim().length > 0) roots.add(raw.trim())
    }

    if (Array.isArray(config.trustedRoots)) {
      for (const r of config.trustedRoots) addRoot(r)
    }

    const wsReg = (resolveService('workspaceRegistry', wsCtx, ctx) ??
      resolveService('workspaces', wsCtx, ctx)) as HostWorkspaceRegistryLike | undefined
    if (wsReg && typeof wsReg.list === 'function') {
      try {
        for (const ws of wsReg.list()) addRoot(ws?.path)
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

  // 1. HTTP routes (`/api/dsh-sora/workflow/*`)
  const mountRoutes = (wsCtx: WorkflowHostContext): void => {
    const ws = wsCtx.webServer
    if (!ws || typeof ws.register !== 'function') return

    const protocol: 'http:' | 'https:' = ws.protocol === 'https:' ? 'https:' : 'http:'
    const handler = createWorkflowHttpHandler({
      store,
      engine,
      csrf,
      getConnection: () => resolveService('connection', wsCtx, ctx) as ConnectionServiceLike | undefined,
      getLlm: () => resolveService('llm', wsCtx, ctx) as WorkflowLlmServiceLike | undefined,
      getAgentDefaultModel: () =>
        resolveService('agentDefaultModel', wsCtx, ctx) as AgentDefaultModelLike | undefined,
      getSessionModel: (sid: string) => readSessionModel(sid, wsCtx),
      getTrustedRoots: () => collectTrustedRoots(wsCtx),
      onStateChange: emitWorkflowChanged,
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
      wsCtx.effect(register, 'dsh-sora-workflow: HTTP routes')
    } else {
      addDisposer(register())
    }
  }

  // 2. Native main-agent tools (`list_workflows`, `create_workflow`, `suggest_workflow`, `revoke_workflow_suggestion`)
  const mountTools = (toolCtx: WorkflowHostContext): void => {
    const toolsSvc = (toolCtx.tools ?? resolveService('tools', toolCtx, ctx)) as DshToolsRegistryLike | undefined
    if (!toolsSvc || typeof toolsSvc.register !== 'function') return
    const off = registerWorkflowTools(toolsSvc, {
      store,
      onSuggestionChanged: emitWorkflowChanged,
    })
    if (typeof toolCtx.effect === 'function') {
      toolCtx.effect(() => off, 'dsh-sora-workflow: native tools')
    } else {
      addDisposer(off)
    }
  }

  // 3. Conservative system prompt guidance controlled by settings.autoSuggestInChat
  const mountSystemPrompt = (spCtx: WorkflowHostContext): void => {
    const spSvc = (spCtx.systemPrompt ?? resolveService('systemPrompt', spCtx, ctx)) as DshSystemPromptLike | undefined
    if (!spSvc || typeof spSvc.section !== 'function') return
    const off = registerWorkflowSystemPrompt(spSvc, store)
    if (typeof spCtx.effect === 'function') {
      spCtx.effect(() => off, 'dsh-sora-workflow: system prompt guidance')
    } else {
      addDisposer(off)
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (wsCtx) => mountRoutes(wsCtx))
    ctx.inject(['tools'], (tCtx) => mountTools(tCtx))
    ctx.inject(['systemPrompt'], (spCtx) => mountSystemPrompt(spCtx))
  } else {
    mountRoutes(ctx)
    mountTools(ctx)
    mountSystemPrompt(ctx)
  }

  const cleanup = (): void => {
    csrf.dispose()
    void engine.dispose()
    for (const d of disposers.reverse()) {
      try { d() } catch { /* ignore */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'dsh-sora-workflow: lifecycle')
  }

  return cleanup
}

/**
 * Durable state-machine & checkpoint-resume execution engine for
 * `@dsh-sora/dsh-workflow`.
 *
 * Key runtime invariants:
 * 1. **Root Session principle**: every agent step creates an ordinary Root
 *    Session via `ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })`
 *    and NEVER sets `origin: 'subagent'`, preventing `DELEGATED_CALLER` blocks
 *    and allowing interactive user questions & approvals.
 * 2. **On-demand isolated Worktree**: read-only & gate nodes NEVER create a
 *    worktree (zero overhead). Write steps with `worktree: true` invoke
 *    Phase 1 `ctx.gitWorkbench.createWorktree()` within server `trustedRoots`.
 * 3. **VDI concurrency limiter & immediate memory release**: strictly enforces
 *    `limits.parallel` (1..4, default 2) active handles; as soon as a step
 *    finishes, extracts structured handoff summary, persists to disk, and
 *    immediately calls `await handle.dispose()` in `finally` (JSONL stays on disk).
 * 4. **Controlled send-back & circuit breaker**: increments `edgeUsage[edgeKey]`
 *    and `roundCount`, resets target + forward-reachable downstream closure to
 *    `pending` with review feedback injected; once `usedCount >= limit` or
 *    `roundCount >= maxRounds`, trips circuit breaker into HITL approval pause.
 * 5. **Restart checkpoint recovery**: on startup, marks non-terminal `running`
 *    / `queued` steps as `paused_interrupted` while preserving `sessionId`,
 *    `worktreePath`, `branch`, and `edgeUsage`, ready for one-click resume.
 * 6. **HITL approval takeover & tray metrics**: unifies `gate`, runtime
 *    `approval/request`, and `circuit_breaker` approvals and exposes live
 *    `{ activeWorkflows, pendingApprovals }` for Go desktop tray auto-policy.
 *
 * @module @dsh-sora/dsh-workflow/engine
 */

import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  edgeStableKey,
  renderBranchTemplate,
  renderPromptTemplate,
  WorkflowError,
  type WorkflowApprovalItem,
  type WorkflowApprovalKind,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowModelSelection,
  type WorkflowNode,
  type WorkflowRun,
  type WorkflowRunEvent,
  type WorkflowRunStatus,
  type WorktreeFallbackReason,
  type WorkflowStepHandoff,
  type WorkflowStepState,
  type WorkflowTrayMetrics,
} from './schema.ts'
import type { AgentDefaultModelLike, WorkflowLlmServiceLike } from './nl-authoring.ts'
import type { WorkflowStore } from './store.ts'
import { computeForwardAncestors, computeForwardDownstreamClosure, validateWorkflowDefinition } from './validator.ts'

export type UpstreamSandboxMode = 'read-only' | 'workspace-write'
export type UpstreamApprovalPolicy = 'ask' | 'never'

export interface WorkflowStepRuntimePolicy {
  readonly sandboxMode: UpstreamSandboxMode
  readonly approvalPolicy: UpstreamApprovalPolicy
  readonly denyWriteTools: boolean
}

const READ_ONLY_DENIED_WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'apply_patch',
  'str_replace_editor',
  'delete_file',
  'rm',
])

/**
 * Deterministically map a workflow node's `mode` onto real upstream DSH
 * `sandbox/mode` + `approval/policy` events. Strictly non-escalating: NEVER
 * emits `danger-full-access`.
 */
export function resolveWorkflowStepPolicy(nodeMode: WorkflowNode['mode']): WorkflowStepRuntimePolicy {
  switch (nodeMode) {
    case 'workspace-write':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        denyWriteTools: false,
      }
    case 'approval':
      return {
        sandboxMode: 'read-only',
        approvalPolicy: 'ask',
        denyWriteTools: false,
      }
    case 'read-only':
    case 'gate':
    default:
      return {
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
        denyWriteTools: true,
      }
  }
}

export interface AgentSessionEventLike {
  readonly type: string
  readonly data?: {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
    readonly header?: {
      readonly config?: {
        readonly provider?: string
        readonly model?: string
        readonly reasoningEffort?: string
      }
    }
    readonly message?: {
      readonly role?: string
      readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    }
    readonly stream?: readonly { readonly type?: string; readonly text?: string; readonly delta?: string }[]
  }
}

export interface DerivedMessageLike {
  readonly role?: string
  readonly content?: string | readonly { readonly type?: string; readonly text?: string }[]
}

export interface AgentSessionLike {
  readonly id?: string
  readonly seq?: number
  append?(type: string, data: Record<string, unknown>): unknown
  ownEvents?(): readonly AgentSessionEventLike[]
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly AgentSessionEventLike[]
  eventAt?(seq: number): AgentSessionEventLike | undefined
  deriveMessages?(): readonly DerivedMessageLike[]
  requestHeader?(): {
    readonly config?: {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
  } | undefined
}

export interface AgentScopedContextLike {
  readonly on?: (event: string, listener: (...args: unknown[]) => unknown) => (() => void) | void
  readonly tools?: {
    definitions?(): readonly { readonly name?: string }[]
    restrict?(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
  }
  readonly get?: (serviceName: string) => unknown
}

export interface LiveAgentLike {
  readonly id: string
  readonly session?: AgentSessionLike
  readonly ctx?: AgentScopedContextLike
  readonly model?: {
    current?(): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined
    select?(selection: WorkflowModelSelection): void
  }
  followup?(message: {
    readonly id: string
    readonly role: 'user'
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    readonly source?: { readonly kind: string }
    readonly createdAt?: number
  }): void
  send?(message: unknown, target?: string, wakeup?: boolean): void
  whenIdle?(): Promise<void>
  cancel?(cause: string): void
}

export interface AgentHandleLike {
  readonly agent: LiveAgentLike
  dispose(): Promise<void>
}

export interface AgentRegistryLike {
  get?(id: string): LiveAgentLike | undefined
  create(options: {
    readonly sessionId: string
    readonly meta?: {
      readonly cwd?: string
      // Intentionally NEVER passing `origin: 'subagent'`
      readonly origin?: undefined
    }
    readonly agentOptions?: {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
    readonly setup?: (agentCtx: AgentScopedContextLike, agent: LiveAgentLike) => void | Promise<void>
  }): Promise<AgentHandleLike>
}

export interface GitWorkbenchServiceLike {
  inspectHeadFast?(
    cwd: string,
    trustedRoots?: readonly string[],
  ): {
    readonly isGitRepo: boolean
    readonly confirmedNotGitRepo?: boolean
    readonly error?: string
    readonly cwd: string
    readonly repoRoot?: string
    readonly currentBranch?: string
    readonly isWorktree?: boolean
  }
  inspect?(cwd: string): Promise<{
    readonly isGitRepo: boolean
    readonly cwd: string
    readonly repoRoot?: string
  }>
  createWorktree(
    cwd: string,
    options: { readonly branch: string; readonly baseBranch?: string; readonly ownerRef?: string },
  ): Promise<{ readonly path: string; readonly branch: string; readonly baseBranch: string }>
  diff?(cwd: string, file: string, options?: { readonly staged?: boolean }): Promise<{ readonly diff: string }>
  status?(cwd: string): Promise<{
    readonly staged: readonly { readonly path: string; readonly code: string }[]
    readonly unstaged: readonly { readonly path: string; readonly code: string }[]
    readonly untracked: readonly { readonly path: string; readonly code: string }[]
  }>
}

const NON_GIT_WORKTREE_FALLBACK_NOTICE =
  '\n\n[工作区提示] 当前工作区不是 Git 仓库，已自动跳过隔离工作树并在原工作区目录执行。请仅修改本步骤职责范围内的文件，避免与并行步骤同时修改同一文件。'

const NON_GIT_DIFF_FALLBACK_TEXT =
  '（当前工作区不是 Git 仓库，暂无 Git Diff；请直接查看工作区文件或参考上游步骤摘要）'

function isNotAGitRepoError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { readonly code?: unknown }).code === 'NOT_A_GIT_REPO'
}

type GitRepoProbeResult =
  | { readonly state: 'git' }
  | { readonly state: 'confirmed_not_git' }
  | { readonly state: 'error'; readonly error: string }
  | { readonly state: 'unknown' }

function probeGitMarkerInAncestors(dir: string): GitRepoProbeResult {
  let cursor = dir
  while (true) {
    const dotGitPath = join(cursor, '.git')
    try {
      lstatSync(dotGitPath)
      return { state: 'git' }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return {
          state: 'error',
          error: err instanceof Error && err.message ? err.message : `failed to stat ${dotGitPath}`,
        }
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) return { state: 'confirmed_not_git' }
    cursor = parent
  }
}

async function probeGitRepoState(
  gitSvc: GitWorkbenchServiceLike | undefined,
  cwd: string,
): Promise<GitRepoProbeResult> {
  if (gitSvc && typeof gitSvc.inspectHeadFast === 'function') {
    try {
      const fast = gitSvc.inspectHeadFast(cwd)
      if (fast.isGitRepo === true) return { state: 'git' }
      if (fast.confirmedNotGitRepo === true) return { state: 'confirmed_not_git' }
      if (fast.confirmedNotGitRepo === false) {
        return {
          state: 'error',
          error: fast.error || '检测到 .git 标记但元数据/HEAD 读取失败，无法确认 Git 仓库状态。',
        }
      }
    } catch (err) {
      return {
        state: 'error',
        error: err instanceof Error && err.message ? err.message : 'Git 仓库状态检测失败。',
      }
    }
  }
  if (gitSvc && typeof gitSvc.inspect === 'function') {
    try {
      const res = await gitSvc.inspect(cwd)
      if (res.isGitRepo === true) return { state: 'git' }
    } catch {
      // Fall through to authoritative createWorktree/status error handling
    }
  }
  if (!gitSvc && cwd && existsSync(cwd)) {
    return probeGitMarkerInAncestors(cwd)
  }
  return { state: 'unknown' }
}

export interface StartRunInput {
  readonly workflowId?: string
  readonly definition?: WorkflowDefinition
  readonly task: string
  readonly cwd: string
  readonly baseBranch?: string
  readonly sourceSessionId?: string
  readonly suggestionId?: string
  readonly modelHint?: Partial<WorkflowModelSelection>
}

export interface ResolveApprovalInput {
  readonly decision: 'approve' | 'send_back' | 'abort'
  readonly feedback?: string
  readonly targetStepId?: string
}

export interface WorkflowEngineOptions {
  readonly store: WorkflowStore
  readonly getAgents?: () => AgentRegistryLike | undefined
  readonly getGitWorkbench?: () => GitWorkbenchServiceLike | undefined
  readonly getLlm?: () => WorkflowLlmServiceLike | undefined
  readonly getAgentDefaultModel?: () => AgentDefaultModelLike | undefined
  readonly getSessionModel?: (
    sessionId: string,
  ) => { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined
  readonly onMetricsChange?: (metrics: WorkflowTrayMetrics) => void
  readonly onStateChange?: () => void
  /**
   * Optional custom step runner override (useful for dry-runs or deterministic tests
   * while keeping full Root Session / dispose / worktree path testable).
   */
  readonly customStepExecutor?: (params: {
    readonly run: WorkflowRun
    readonly node: WorkflowNode
    readonly prompt: string
    readonly cwd: string
    readonly sessionId: string
  }) => Promise<string>
}

interface PendingToolApprovalResolver {
  readonly approvalId: string
  readonly runId: string
  readonly stepId: string
  resolve(outcome: 'allowed-once' | 'rejected' | 'cancelled'): void
}

const SEND_BACK_MARKER_RE = /\[SEND_BACK:\s*([a-zA-Z][a-zA-Z0-9_-]{0,47})\s*\]([^\n]*)/i

/**
 * Incremental assistant output accumulator mirroring upstream
 * `@deepseek-ai/dsh-subagent/assistant-output` (`AssistantOutputFold`).
 */
export class WorkflowAssistantOutputFold {
  private lastMessageText = ''
  private readonly streamedParts: string[] = []

  push(event: AgentSessionEventLike | undefined): void {
    if (!event || typeof event !== 'object') return
    if (event.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (Array.isArray(blocks)) {
        const text = blocks
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text as string)
          .join('')
          .trim()
        if (text) this.lastMessageText = text
      }
    }
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const stream = event.data?.stream
      if (Array.isArray(stream)) {
        for (const chunk of stream) {
          if (typeof chunk?.text === 'string') this.streamedParts.push(chunk.text)
          else if (typeof chunk?.delta === 'string') this.streamedParts.push(chunk.delta)
        }
      }
    }
  }

  collect(): string {
    return this.lastMessageText || this.streamedParts.join('').trim()
  }
}

/**
 * Read assistant output from a real upstream DSH v0.2.2-rc.5 `Session` using
 * its actual public API (`ownEvents()`, `snapshotEvents()`, `deriveMessages()`,
 * or `seq` + `eventAt(i)`), never relying on nonexistent `.events`/`.getEvents()`.
 */
export function extractAssistantTextFromSession(
  agent: LiveAgentLike,
  liveFold?: WorkflowAssistantOutputFold,
): string {
  const fromLive = liveFold?.collect()
  if (fromLive) return fromLive

  const session = agent.session
  if (!session) return ''

  let events: readonly AgentSessionEventLike[] | undefined
  if (typeof session.ownEvents === 'function') {
    events = session.ownEvents()
  } else if (typeof session.snapshotEvents === 'function') {
    events = session.snapshotEvents()
  } else if (typeof session.seq === 'number' && typeof session.eventAt === 'function') {
    const collected: AgentSessionEventLike[] = []
    for (let i = 0; i < session.seq; i += 1) {
      const ev = session.eventAt(i)
      if (ev) collected.push(ev)
    }
    events = collected
  }

  if (Array.isArray(events) && events.length > 0) {
    const fold = new WorkflowAssistantOutputFold()
    for (const ev of events) fold.push(ev)
    const folded = fold.collect()
    if (folded) return folded
  }

  if (typeof session.deriveMessages === 'function') {
    const messages = session.deriveMessages()
    if (Array.isArray(messages)) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i]
        if (!msg || msg.role !== 'assistant') continue
        if (typeof msg.content === 'string' && msg.content.trim()) {
          return msg.content.trim()
        }
        if (Array.isArray(msg.content)) {
          const blocks = msg.content as readonly { readonly type?: string; readonly text?: string }[]
          const text = blocks
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text as string)
            .join('')
            .trim()
          if (text) return text
        }
      }
    }
  }

  return ''
}

/**
 * Apply real upstream DSH v0.2.2-rc.5 per-session sandbox & approval policy
 * onto an agent session (`sandbox/mode` + `approval/policy` events) and restrict
 * registered write tools when running in `read-only` mode.
 */
export function applyWorkflowStepPolicy(
  agentCtx: AgentScopedContextLike | undefined,
  agent: LiveAgentLike | undefined,
  nodeMode: WorkflowNode['mode'],
): WorkflowStepRuntimePolicy {
  const policy = resolveWorkflowStepPolicy(nodeMode)
  if (agent?.session && typeof agent.session.append === 'function') {
    agent.session.append('sandbox/mode', { mode: policy.sandboxMode })
    agent.session.append('approval/policy', { policy: policy.approvalPolicy })
  }
  if (policy.denyWriteTools && agentCtx?.tools && typeof agentCtx.tools.restrict === 'function') {
    try {
      const registered =
        typeof agentCtx.tools.definitions === 'function'
          ? agentCtx.tools
              .definitions()
              .map((d) => (typeof d?.name === 'string' ? d.name : ''))
              .filter((n) => n.length > 0 && READ_ONLY_DENIED_WRITE_TOOLS.has(n))
          : []
      if (registered.length > 0) {
        agentCtx.tools.restrict({ deny: registered })
      }
    } catch {
      // Non-fatal: `sandbox/mode: 'read-only'` + `approval/policy: 'never'` still hard-enforces read-only confinement
    }
  }
  return policy
}

function normalizeModelSelection(
  raw: { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown } | null | undefined,
): WorkflowModelSelection | null {
  if (!raw || typeof raw !== 'object') return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) return null
  const effort =
    typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim().length > 0
      ? raw.reasoningEffort.trim()
      : undefined
  return {
    provider,
    model,
    ...(effort ? { reasoningEffort: effort } : {}),
  }
}

/**
 * Extract the latest recorded `(provider, model, reasoningEffort)` from a real
 * upstream DSH v0.2.2-rc.5 `Session` via `model/selection` / `request/header`
 * events and `session.requestHeader()`.
 */
export function extractModelSelectionFromSession(
  session: AgentSessionLike | undefined,
): WorkflowModelSelection | null {
  if (!session) return null

  let events: readonly AgentSessionEventLike[] | undefined
  if (typeof session.snapshotEvents === 'function') {
    events = session.snapshotEvents()
  } else if (typeof session.ownEvents === 'function') {
    events = session.ownEvents()
  } else if (typeof session.seq === 'number' && typeof session.eventAt === 'function') {
    const collected: AgentSessionEventLike[] = []
    for (let i = 0; i < session.seq; i += 1) {
      const ev = session.eventAt(i)
      if (ev) collected.push(ev)
    }
    events = collected
  }

  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'model/selection') {
        const sel = normalizeModelSelection(ev.data)
        if (sel) return sel
      }
      if (ev.type === 'request/header') {
        const sel = normalizeModelSelection(ev.data?.header?.config)
        if (sel) return sel
      }
    }
  }

  try {
    const hdrCfg = session.requestHeader?.()?.config
    const fromHeader = normalizeModelSelection(hdrCfg)
    if (fromHeader) return fromHeader
  } catch { /* ignore */ }

  return null
}

async function listModelsForProvider(
  llm: WorkflowLlmServiceLike,
  providerEntry: { readonly id: string; readonly models?: readonly (string | { readonly id: string })[] },
): Promise<readonly string[]> {
  if (typeof llm.listModels === 'function') {
    try {
      const list = await llm.listModels(providerEntry.id)
      if (Array.isArray(list)) {
        return list
          .map((m) => (m && typeof m.id === 'string' ? m.id.trim() : ''))
          .filter((id) => id.length > 0)
      }
    } catch { /* fallback to inline models if any */ }
  }
  if (Array.isArray(providerEntry.models)) {
    return providerEntry.models
      .map((m) => (typeof m === 'string' ? m.trim() : typeof m?.id === 'string' ? m.id.trim() : ''))
      .filter((id) => id.length > 0)
  }
  return []
}

/**
 * Validate a client-supplied `{ provider, model, reasoningEffort? }` hint
 * against the server's live `ctx.llm` provider/model catalog (fail-closed
 * against spoofing).
 */
export async function validateModelHintAgainstLlm(
  llm: WorkflowLlmServiceLike | undefined,
  hint: Partial<WorkflowModelSelection> | undefined,
): Promise<WorkflowModelSelection | null> {
  const normalized = normalizeModelSelection(hint)
  if (!normalized || !llm || typeof llm.listProviders !== 'function') return null
  let providers: readonly { readonly id: string; readonly models?: readonly (string | { readonly id: string })[] }[]
  try {
    providers = llm.listProviders()
  } catch {
    return null
  }
  if (!Array.isArray(providers) || providers.length === 0) return null
  const matchedProvider = providers.find((p) => p && typeof p.id === 'string' && p.id.trim() === normalized.provider)
  if (!matchedProvider) return null
  const models = await listModelsForProvider(llm, matchedProvider)
  if (!models.includes(normalized.model)) return null
  return normalized
}

/**
 * Deterministic 4-level `(provider, model, reasoningEffort?)` resolution chain
 * for workflow agent steps:
 *   L1: Explicit node (`node.provider` + `node.model`, or `node.model` reverse-looked-up
 *       across `ctx.llm.listProviders()` + `await ctx.llm.listModels(p.id)`);
 *   L2: Trigger source session (`run.sourceSessionId`) model selection (or validated `run.modelSelection`);
 *   L3: Global host default model (`ctx.agentDefaultModel.currentSelection()`);
 *   L4: First available `(provider, model)` in `ctx.llm.listProviders()` + `await ctx.llm.listModels(p.id)`.
 */
export async function resolveStepModelSelection(params: {
  readonly node: Pick<WorkflowNode, 'provider' | 'model'>
  readonly sourceSessionId?: string
  readonly runModelSelection?: WorkflowModelSelection
  readonly llm?: WorkflowLlmServiceLike
  readonly agentDefaultModel?: AgentDefaultModelLike
  readonly getSessionModel?: (
    sessionId: string,
  ) => { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined
}): Promise<WorkflowModelSelection | null> {
  const { node, sourceSessionId, runModelSelection, llm, agentDefaultModel, getSessionModel } = params

  const readSourceSession = (): WorkflowModelSelection | null => {
    if (sourceSessionId && typeof getSessionModel === 'function') {
      try {
        const fromSession = normalizeModelSelection(getSessionModel(sourceSessionId))
        if (fromSession) return fromSession
      } catch { /* ignore */ }
    }
    return normalizeModelSelection(runModelSelection)
  }

  const readDefaultSelection = (): WorkflowModelSelection | null => {
    try {
      const defSel = agentDefaultModel?.currentSelection?.() as
        | { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
        | undefined
      return normalizeModelSelection(defSel)
    } catch {
      return null
    }
  }

  // ── L1: Node explicit model / provider ────────────────────────────────────
  const explicitNodeProvider = typeof node.provider === 'string' ? node.provider.trim() : ''
  const explicitNodeModel = typeof node.model === 'string' ? node.model.trim() : ''
  if (explicitNodeModel) {
    if (explicitNodeProvider) {
      return { provider: explicitNodeProvider, model: explicitNodeModel }
    }

    const providers =
      llm && typeof llm.listProviders === 'function' ? llm.listProviders() : []

    // Support `provider/model` shorthand when prefix matches a registered provider id
    const slashIdx = explicitNodeModel.indexOf('/')
    if (slashIdx > 0 && slashIdx < explicitNodeModel.length - 1 && Array.isArray(providers)) {
      const prefix = explicitNodeModel.slice(0, slashIdx).trim()
      const suffix = explicitNodeModel.slice(slashIdx + 1).trim()
      if (providers.some((p) => p && typeof p.id === 'string' && p.id.trim() === prefix) && suffix) {
        return { provider: prefix, model: suffix }
      }
    }

    // Reverse-lookup owning provider for `node.model` via `llm.listProviders()` + `listModels(p.id)`
    if (llm && Array.isArray(providers) && providers.length > 0) {
      for (const p of providers) {
        if (!p || typeof p.id !== 'string' || !p.id.trim()) continue
        const models = await listModelsForProvider(llm, p)
        if (models.includes(explicitNodeModel)) {
          return { provider: p.id.trim(), model: explicitNodeModel }
        }
      }
    }

    // Fallback provider pairing for a custom model slug when catalog did not list it
    const fallbackProvider =
      readSourceSession()?.provider ||
      readDefaultSelection()?.provider ||
      (Array.isArray(providers) && typeof providers[0]?.id === 'string' ? providers[0].id.trim() : '')
    if (fallbackProvider) {
      return { provider: fallbackProvider, model: explicitNodeModel }
    }
    return null
  }

  // ── L2: Source session model selection (or validated run hint) ────────────
  const fromSource = readSourceSession()
  if (fromSource) return fromSource

  // ── L3: Global default model (`ctx.agentDefaultModel.currentSelection()`) ─
  const fromDefault = readDefaultSelection()
  if (fromDefault) return fromDefault

  // ── L4: Available catalog fallback ────────────────────────────────────────
  if (llm && typeof llm.listProviders === 'function') {
    let providers: readonly { readonly id: string; readonly models?: readonly (string | { readonly id: string })[] }[] = []
    try {
      providers = llm.listProviders()
    } catch {
      providers = []
    }
    if (Array.isArray(providers)) {
      for (const p of providers) {
        if (!p || typeof p.id !== 'string' || !p.id.trim()) continue
        const models = await listModelsForProvider(llm, p)
        if (models.length > 0) {
          return { provider: p.id.trim(), model: models[0]! }
        }
      }
    }
  }

  return null
}

/**
 * Durably record the resolved model selection on a newly created workflow step
 * agent so subsequent turns, send-back retries, and checkpoint resumes never
 * lose `(provider, model, reasoningEffort)`.
 */
export function applyWorkflowStepModel(
  agent: LiveAgentLike | undefined,
  selection: WorkflowModelSelection,
): void {
  if (!agent) return
  try {
    if (typeof agent.model?.select === 'function') {
      agent.model.select(selection)
      return
    }
  } catch { /* fallback to direct session event append */ }
  try {
    if (typeof agent.session?.append === 'function') {
      agent.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      })
    }
  } catch { /* ignore */ }
}

export function parseStepHandoff(rawText: string, outgoingSendBackEdges: readonly WorkflowEdge[]): WorkflowStepHandoff {
  const cleaned = rawText.trim()
  const now = new Date().toISOString()
  let sendBackRequested = false
  let sendBackTarget: string | undefined
  let sendBackReason: string | undefined

  // 1. Check explicit `[SEND_BACK: <targetId>] <reason>` directive
  const markerMatch = SEND_BACK_MARKER_RE.exec(cleaned)
  if (markerMatch) {
    sendBackRequested = true
    sendBackTarget = markerMatch[1]
    sendBackReason = markerMatch[2]?.trim() || '上游步骤要求打回整改'
  } else {
    // 2. Check structured JSON block `{ "decision": "send_back", "target": "...", "reason": "..." }`
    const jsonMatch = /\{[\s\S]*?"decision"\s*:\s*"send_back"[\s\S]*?\}/.exec(cleaned)
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as { target?: string; reason?: string }
        sendBackRequested = true
        sendBackTarget = typeof parsed.target === 'string' && parsed.target.trim()
          ? parsed.target.trim()
          : outgoingSendBackEdges[0]?.to
        sendBackReason = typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : '审查结果要求打回整改'
      } catch {
        // Ignore malformed JSON snippet
      }
    }
  }

  return {
    summary: cleaned.slice(0, 8000) || '(步骤已完成，无文本输出)',
    ...(sendBackRequested ? { sendBackRequested: true } : {}),
    ...(sendBackTarget ? { sendBackTarget } : {}),
    ...(sendBackReason ? { sendBackReason } : {}),
    updatedAt: now,
  }
}

export class WorkflowEngine {
  private readonly store: WorkflowStore
  private readonly getAgents?: () => AgentRegistryLike | undefined
  private readonly getGitWorkbench?: () => GitWorkbenchServiceLike | undefined
  private readonly getLlm?: () => WorkflowLlmServiceLike | undefined
  private readonly getAgentDefaultModel?: () => AgentDefaultModelLike | undefined
  private readonly getSessionModel?: WorkflowEngineOptions['getSessionModel']
  private readonly onMetricsChange?: (metrics: WorkflowTrayMetrics) => void
  private readonly onStateChange?: () => void
  private readonly customStepExecutor?: WorkflowEngineOptions['customStepExecutor']

  private readonly activeHandlesByStep = new Map<string, AgentHandleLike>()
  private readonly activeRunSlotCounts = new Map<string, number>()
  private readonly stepIdBySessionId = new Map<string, { readonly runId: string; readonly stepId: string }>()
  private readonly pendingToolApprovals = new Map<string, PendingToolApprovalResolver>()
  private readonly runDrainPromises = new Map<string, Set<Promise<void>>>()
  private disposed = false

  constructor(options: WorkflowEngineOptions) {
    this.store = options.store
    this.getAgents = options.getAgents
    this.getGitWorkbench = options.getGitWorkbench
    this.getLlm = options.getLlm
    this.getAgentDefaultModel = options.getAgentDefaultModel
    this.getSessionModel = options.getSessionModel
    this.onMetricsChange = options.onMetricsChange
    this.onStateChange = options.onStateChange
    this.customStepExecutor = options.customStepExecutor
  }

  /**
   * Startup checkpoint recovery: scans non-terminal runs from disk and converts
   * interrupted `running` / `queued` steps to `paused_interrupted`, preserving
   * `sessionId`, `worktreePath`, `branch`, and `edgeUsage` for one-click resume.
   */
  recoverInterruptedRuns(): number {
    const now = new Date().toISOString()
    let recovered = 0

    for (const run of this.store.listRuns()) {
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'aborted') {
        continue
      }
      let touched = false
      const nextSteps: Record<string, WorkflowStepState> = { ...run.steps }
      for (const [nodeId, st] of Object.entries(run.steps)) {
        if (st.status === 'running' || st.status === 'queued') {
          nextSteps[nodeId] = {
            ...st,
            status: 'paused_interrupted',
          }
          touched = true
        }
      }

      const nextStatus: WorkflowRunStatus =
        run.status === 'running' || run.status === 'pending' || touched
          ? (run.approvals.some((a) => a.status === 'pending') ? 'waiting_approval' : 'paused_interrupted')
          : run.status

      if (touched || nextStatus !== run.status) {
        const updated: WorkflowRun = {
          ...run,
          status: nextStatus,
          steps: nextSteps,
          updatedAt: now,
          events: [
            ...run.events,
            {
              at: now,
              type: 'run/recovered',
              message: '检测到服务重启，已将中断步骤标记为断点暂停，可一键从断点继续。',
            },
          ],
        }
        this.store.saveRun(updated)
        recovered += 1
      }
    }

    // Also reconcile any suggestions stranded in transient `'starting'` state across restart:
    // if a run with matching `suggestionId` already persisted before the crash, converge
    // idempotently to `'started'` + `runId`; only reset to `'pending'` when no run exists.
    const runsBySuggestionId = new Map<string, WorkflowRun>()
    for (const run of this.store.listRuns()) {
      if (run.suggestionId && !runsBySuggestionId.has(run.suggestionId)) {
        runsBySuggestionId.set(run.suggestionId, run)
      }
    }
    for (const sug of this.store.listSuggestions()) {
      if (sug.status === 'starting') {
        const existingRun = runsBySuggestionId.get(sug.id)
        if (existingRun) {
          this.store.saveSuggestion({
            ...sug,
            status: 'started',
            runId: existingRun.id,
            updatedAt: now,
          })
        } else {
          this.store.saveSuggestion({
            ...sug,
            status: 'pending',
            updatedAt: now,
          })
        }
      }
    }

    if (recovered > 0) this.emitChange()
    return recovered
  }

  getTrayMetrics(): WorkflowTrayMetrics {
    let activeWorkflows = 0
    let pendingApprovals = 0
    for (const run of this.store.listRuns()) {
      if (run.status === 'running' || run.status === 'pending' || run.status === 'waiting_approval') {
        activeWorkflows += 1
      }
      for (const ap of run.approvals) {
        if (ap.status === 'pending') pendingApprovals += 1
      }
    }
    return { activeWorkflows, pendingApprovals }
  }

  private emitChange(): void {
    try {
      this.onMetricsChange?.(this.getTrayMetrics())
    } catch { /* ignore */ }
    try {
      this.onStateChange?.()
    } catch { /* ignore */ }
  }

  private updateRun(runId: string, mutator: (run: WorkflowRun) => WorkflowRun): WorkflowRun {
    const existing = this.store.getRun(runId)
    if (!existing) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)
    const next = mutator(existing)
    this.store.saveRun(next)
    this.emitChange()
    return next
  }

  private appendEvent(run: WorkflowRun, type: string, message: string, stepId?: string): readonly WorkflowRunEvent[] {
    const ev: WorkflowRunEvent = {
      at: new Date().toISOString(),
      type,
      ...(stepId ? { stepId } : {}),
      message,
    }
    return [...run.events.slice(-199), ev]
  }

  /**
   * Start a new durable workflow run. Validates the definition through all 5
   * deterministic layers before creating state or launching any step.
   */
  async startRun(input: StartRunInput): Promise<WorkflowRun> {
    const task = typeof input.task === 'string' ? input.task.trim() : ''
    if (!task) {
      throw new WorkflowError('EMPTY_TASK', '请填写本次工作流的任务描述。', 400)
    }
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
    if (!cwd) {
      throw new WorkflowError('MISSING_CWD', '缺少工作区目录 cwd。', 400)
    }

    let rawDef: WorkflowDefinition | undefined = input.definition
    if (!rawDef && input.workflowId) {
      rawDef = this.store.getTemplate(input.workflowId)
    }
    if (!rawDef) {
      throw new WorkflowError('WORKFLOW_NOT_FOUND', '未找到指定的工作流模板。', 404)
    }

    const validation = validateWorkflowDefinition(rawDef)
    if (!validation.ok || !validation.normalized) {
      throw new WorkflowError('INVALID_WORKFLOW', '工作流定义未通过 5 重校验。', 400, validation.issues)
    }

    const def = validation.normalized
    const now = new Date().toISOString()
    const runId = `wfrun_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
    const steps: Record<string, WorkflowStepState> = {}
    for (const node of def.nodes) {
      steps[node.id] = {
        nodeId: node.id,
        status: 'pending',
        attempts: 0,
      }
    }

    const validatedHint = await validateModelHintAgainstLlm(this.getLlm?.(), input.modelHint)
    const inheritedSelection =
      (input.sourceSessionId ? normalizeModelSelection(this.getSessionModel?.(input.sourceSessionId)) : null) ??
      validatedHint ??
      undefined

    const run: WorkflowRun = {
      id: runId,
      workflowId: def.id,
      workflowName: def.name,
      definition: def,
      task,
      cwd,
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
      ...(input.suggestionId ? { suggestionId: input.suggestionId } : {}),
      ...(inheritedSelection ? { modelSelection: inheritedSelection } : {}),
      status: 'running',
      roundCount: 0,
      edgeUsage: {},
      steps,
      approvals: [],
      events: [
        {
          at: now,
          type: 'run/started',
          message: `已启动工作流「${def.name}」（并行上限 ${def.limits.parallel}）。`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    }

    this.store.saveRun(run)
    this.emitChange()
    this.scheduleRun(runId)
    return this.store.getRun(runId) ?? run
  }

  /**
   * Resume a `paused_interrupted` run from its persisted checkpoint, preserving
   * existing `worktreePath`, `branch`, `sessionId`, and `edgeUsage`.
   */
  async resumeRun(runId: string): Promise<WorkflowRun> {
    const current = this.store.getRun(runId)
    if (!current) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)
    if (current.status === 'completed' || current.status === 'aborted') {
      throw new WorkflowError('RUN_TERMINAL', '该工作流已终结，无法继续。', 409)
    }
    if (current.approvals.some((a) => a.status === 'pending')) {
      throw new WorkflowError('PENDING_APPROVAL', '当前存在待处理人工审批，请先处理审批卡片。', 409)
    }

    const now = new Date().toISOString()
    const nextSteps: Record<string, WorkflowStepState> = { ...current.steps }
    for (const [nodeId, st] of Object.entries(current.steps)) {
      if (st.status === 'paused_interrupted' || st.status === 'failed') {
        nextSteps[nodeId] = {
          ...st,
          status: 'pending',
          error: undefined,
        }
      }
    }

    const resumed = this.updateRun(runId, (r) => ({
      ...r,
      status: 'running',
      steps: nextSteps,
      updatedAt: now,
      error: undefined,
      events: this.appendEvent(r, 'run/resumed', '已从断点恢复执行（保留既有工作树与打回计数）。'),
    }))

    this.scheduleRun(runId)
    return this.store.getRun(runId) ?? resumed
  }

  /**
   * Abort a run immediately: cancel live step agents, dispose handles, and
   * reject any pending runtime tool approvals.
   */
  async abortRun(runId: string, reason: string = '用户中止工作流'): Promise<WorkflowRun> {
    const current = this.store.getRun(runId)
    if (!current) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)

    const now = new Date().toISOString()

    // Reject any pending runtime tool approvals tied to this run
    for (const [apId, resolver] of [...this.pendingToolApprovals.entries()]) {
      if (resolver.runId === runId) {
        this.pendingToolApprovals.delete(apId)
        try { resolver.resolve('rejected') } catch { /* ignore */ }
      }
    }

    // Cancel & dispose any active handles belonging to this run
    const disposePromises: Promise<void>[] = []
    for (const [key, handle] of [...this.activeHandlesByStep.entries()]) {
      if (key.startsWith(`${runId}:`)) {
        this.activeHandlesByStep.delete(key)
        try { handle.agent.cancel?.('aborted') } catch { /* ignore */ }
        disposePromises.push(handle.dispose().catch(() => {}))
      }
    }

    const nextSteps: Record<string, WorkflowStepState> = { ...current.steps }
    for (const [nodeId, st] of Object.entries(current.steps)) {
      if (
        st.status === 'pending' ||
        st.status === 'queued' ||
        st.status === 'running' ||
        st.status === 'waiting_approval' ||
        st.status === 'paused_interrupted'
      ) {
        nextSteps[nodeId] = { ...st, status: 'aborted', finishedAt: now }
      }
    }

    const nextApprovals = current.approvals.map((ap) =>
      ap.status === 'pending'
        ? { ...ap, status: 'aborted' as const, feedback: reason, resolvedAt: now }
        : ap,
    )

    const aborted = this.updateRun(runId, (r) => ({
      ...r,
      status: 'aborted',
      steps: nextSteps,
      approvals: nextApprovals,
      updatedAt: now,
      finishedAt: now,
      error: reason,
      events: this.appendEvent(r, 'run/aborted', reason),
    }))

    await Promise.all(disposePromises)
    return aborted
  }

  /**
   * Unified HITL approval resolution handler for `gate`, `tool_approval`, and `circuit_breaker`.
   */
  async resolveApproval(runId: string, approvalId: string, input: ResolveApprovalInput): Promise<WorkflowRun> {
    const run = this.store.getRun(runId)
    if (!run) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)

    const approval = run.approvals.find((a) => a.id === approvalId && a.status === 'pending')
    if (!approval) {
      throw new WorkflowError('APPROVAL_NOT_FOUND', `Pending approval '${approvalId}' not found.`, 404)
    }

    if (input.decision === 'abort') {
      return this.abortRun(runId, input.feedback?.trim() || '审批阶段已中止工作流')
    }

    const now = new Date().toISOString()
    const feedback = input.feedback?.trim() || ''

    // Case A: Runtime `approval/request` waterfall item inside a running agent step
    if (approval.kind === 'tool_approval') {
      const resolver = this.pendingToolApprovals.get(approvalId)
      this.pendingToolApprovals.delete(approvalId)
      const outcome = input.decision === 'approve' ? 'allowed-once' : 'rejected'
      const updated = this.updateRun(runId, (r) => {
        const nextApprovals = r.approvals.map((a) =>
          a.id === approvalId
            ? {
                ...a,
                status: (input.decision === 'approve' ? 'approved' : 'sent_back') as 'approved' | 'sent_back',
                ...(feedback ? { feedback } : {}),
                resolvedAt: now,
              }
            : a,
        )
        const stillPending = nextApprovals.some((a) => a.status === 'pending')
        return {
          ...r,
          status: stillPending ? 'waiting_approval' : 'running',
          approvals: nextApprovals,
          updatedAt: now,
          events: this.appendEvent(
            r,
            'approval/resolved',
            input.decision === 'approve'
              ? `已批准工具「${approval.toolName ?? approval.stepId}」执行。`
              : `已拒绝工具「${approval.toolName ?? approval.stepId}」执行。`,
            approval.stepId,
          ),
        }
      })
      resolver?.resolve(outcome)
      return updated
    }

    // Case B: Gate node or Circuit-breaker pause
    if (input.decision === 'approve') {
      this.updateRun(runId, (r) => {
        const step = r.steps[approval.stepId]
        const nextSteps: Record<string, WorkflowStepState> = {
          ...r.steps,
          [approval.stepId]: {
            ...(step ?? { nodeId: approval.stepId, status: 'waiting_approval', attempts: 1 }),
            status: 'completed',
            finishedAt: now,
            handoff: {
              summary: step?.handoff?.summary || (feedback || '人工审批通过'),
              approval: feedback || 'approved',
              updatedAt: now,
            },
          },
        }
        const nextApprovals = r.approvals.map((a) =>
          a.id === approvalId
            ? { ...a, status: 'approved' as const, ...(feedback ? { feedback } : {}), resolvedAt: now }
            : a,
        )
        const stillPending = nextApprovals.some((a) => a.status === 'pending')
        return {
          ...r,
          status: stillPending ? 'waiting_approval' : 'running',
          steps: nextSteps,
          approvals: nextApprovals,
          updatedAt: now,
          events: this.appendEvent(
            r,
            'approval/approved',
            `人工审批通过「${approval.title}」${feedback ? `：${feedback}` : ''}。`,
            approval.stepId,
          ),
        }
      })
      this.scheduleRun(runId)
      return this.store.getRun(runId)!
    }

    // `decision === 'send_back'` from a gate or circuit breaker
    // Strict guardrail: circuit_breaker approvals already hit edge limit or global maxRounds
    if (approval.kind === 'circuit_breaker') {
      throw new WorkflowError(
        'SEND_BACK_LIMIT_EXCEEDED',
        '该步骤已触发打回超限熔断，不能继续退回；请批准继续或中止工作流。',
        409,
      )
    }

    const declaredSendBacks = run.definition.edges.filter(
      (e) => e.kind === 'send-back' && e.from === approval.stepId,
    )
    const requestedTarget = input.targetStepId?.trim() || ''

    let matchedEdge: WorkflowEdge | undefined
    let targetStepId: string | undefined

    if (declaredSendBacks.length > 0) {
      if (requestedTarget) {
        matchedEdge = declaredSendBacks.find((e) => e.to === requestedTarget)
        if (!matchedEdge) {
          throw new WorkflowError(
            'INVALID_SEND_BACK_TARGET',
            `目标步骤「${requestedTarget}」未在步骤「${approval.stepId}」的受控打回边中声明。`,
            400,
          )
        }
      } else {
        matchedEdge =
          (approval.targetStepId
            ? declaredSendBacks.find((e) => e.to === approval.targetStepId)
            : undefined) ?? declaredSendBacks[0]
      }
      targetStepId = matchedEdge?.to
    } else {
      // Gate with no explicit send-back edge: restrict strictly to forward topological upstream ancestors
      targetStepId =
        requestedTarget ||
        approval.targetStepId ||
        run.definition.edges.find((e) => e.kind === 'forward' && e.to === approval.stepId)?.from
    }

    if (!targetStepId || !run.steps[targetStepId]) {
      throw new WorkflowError('INVALID_SEND_BACK_TARGET', '当前审批缺少可退回的合法上游步骤。', 400)
    }

    // Strict topological upstream check: forbid self, downstream, or unrelated sibling targets
    const forwardEdges = run.definition.edges.filter((e) => e.kind === 'forward')
    const ancestors = computeForwardAncestors(
      run.definition.nodes.map((n) => n.id),
      forwardEdges,
    )
    if (!ancestors.get(approval.stepId)?.has(targetStepId)) {
      throw new WorkflowError(
        'INVALID_SEND_BACK_TARGET',
        `目标步骤「${targetStepId}」不是「${approval.stepId}」的前向拓扑上游祖先节点，禁止越界重置。`,
        400,
      )
    }

    const edgeKey = matchedEdge
      ? edgeStableKey(matchedEdge)
      : edgeStableKey({ from: approval.stepId, to: targetStepId, kind: 'send-back' })
    const used = run.edgeUsage[edgeKey] ?? 0
    const effectiveLimit = matchedEdge?.limit ?? run.definition.limits.sendBack
    const maxRounds = run.definition.limits.maxRounds

    if (used >= effectiveLimit) {
      throw new WorkflowError(
        'SEND_BACK_LIMIT_EXCEEDED',
        `打回边「${approval.stepId} → ${targetStepId}」已达上限（${used}/${effectiveLimit} 次），禁止继续退回。`,
        409,
      )
    }
    if (run.roundCount >= maxRounds) {
      throw new WorkflowError(
        'MAX_ROUNDS_EXCEEDED',
        `全局工作流总打回轮次已达上限（${run.roundCount}/${maxRounds} 轮），禁止继续退回。`,
        409,
      )
    }

    this.updateRun(runId, (r) => {
      const nextApprovals = r.approvals.map((a) =>
        a.id === approvalId
          ? { ...a, status: 'sent_back' as const, ...(feedback ? { feedback } : {}), resolvedAt: now }
          : a,
      )
      const resetClosure = computeForwardDownstreamClosure(r.definition, targetStepId)
      const nextSteps: Record<string, WorkflowStepState> = { ...r.steps }
      for (const nid of resetClosure) {
        const prev = r.steps[nid]
        nextSteps[nid] = {
          ...(prev ?? { nodeId: nid, status: 'pending', attempts: 0 }),
          status: 'pending',
          finishedAt: undefined,
          error: undefined,
          ...(nid === targetStepId && feedback ? { lastFeedback: feedback } : {}),
        }
      }
      const nextEdgeUsage = {
        ...r.edgeUsage,
        [edgeKey]: used + 1,
      }
      return {
        ...r,
        status: 'running',
        roundCount: r.roundCount + 1,
        edgeUsage: nextEdgeUsage,
        steps: nextSteps,
        approvals: nextApprovals,
        updatedAt: now,
        events: this.appendEvent(
          r,
          'approval/sent-back',
          `人工附意见退回至步骤「${targetStepId}」（${used + 1}/${effectiveLimit}）${feedback ? `：${feedback}` : ''}。`,
          approval.stepId,
        ),
      }
    })

    this.scheduleRun(runId)
    return this.store.getRun(runId)!
  }

  /**
   * Manually trigger a controlled send-back along a declared `send-back` edge.
   */
  async triggerSendBack(runId: string, fromStepId: string, toStepId: string, feedback: string): Promise<WorkflowRun> {
    const run = this.store.getRun(runId)
    if (!run) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)
    const edge = run.definition.edges.find(
      (e) => e.kind === 'send-back' && e.from === fromStepId && e.to === toStepId,
    )
    if (!edge) {
      throw new WorkflowError('SEND_BACK_EDGE_NOT_FOUND', `未找到从 ${fromStepId} 到 ${toStepId} 的受控打回边。`, 400)
    }
    this.applySendBackOrTripBreaker(runId, fromStepId, edge, feedback.trim() || '手动触发打回重跑')
    this.scheduleRun(runId)
    return this.store.getRun(runId)!
  }

  /**
   * Bridge for upstream `approval/request` waterfall: if the requesting agent
   * belongs to a managed workflow step, suspend in HITL approval queue until
   * the user approves or rejects in the workflow card.
   */
  handleRuntimeApprovalRequest(
    sessionId: string,
    req: { readonly toolName: string; readonly reason?: string; readonly signal?: AbortSignal },
  ): Promise<'allowed-once' | 'rejected' | 'cancelled'> | null {
    const binding = this.stepIdBySessionId.get(sessionId)
    if (!binding) return null

    const run = this.store.getRun(binding.runId)
    if (!run || run.status === 'aborted' || run.status === 'completed') return null

    const step = run.steps[binding.stepId]
    const node = run.definition.nodes.find((n) => n.id === binding.stepId)
    const approvalId = `wfap_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`
    const now = new Date().toISOString()

    const item: WorkflowApprovalItem = {
      id: approvalId,
      runId: binding.runId,
      stepId: binding.stepId,
      kind: 'tool_approval',
      title: `工具权限审批：${node?.label ?? binding.stepId} (${req.toolName})`,
      reason: req.reason?.trim() || `步骤「${node?.label ?? binding.stepId}」请求执行高危操作 ${req.toolName}。`,
      toolName: req.toolName,
      ...(step?.worktreePath ? { worktreePath: step.worktreePath } : {}),
      ...(step?.branch ? { branch: step.branch } : {}),
      createdAt: now,
      status: 'pending',
    }

    return new Promise<'allowed-once' | 'rejected' | 'cancelled'>((resolvePromise) => {
      let settled = false
      const settle = (outcome: 'allowed-once' | 'rejected' | 'cancelled'): void => {
        if (settled) return
        settled = true
        this.pendingToolApprovals.delete(approvalId)
        resolvePromise(outcome)
      }

      this.pendingToolApprovals.set(approvalId, {
        approvalId,
        runId: binding.runId,
        stepId: binding.stepId,
        resolve: settle,
      })

      if (req.signal) {
        if (req.signal.aborted) {
          settle('cancelled')
          return
        }
        req.signal.addEventListener(
          'abort',
          () => {
            settle('cancelled')
          },
          { once: true },
        )
      }

      this.updateRun(binding.runId, (r) => ({
        ...r,
        status: 'waiting_approval',
        approvals: [...r.approvals, item],
        updatedAt: now,
        events: this.appendEvent(
          r,
          'approval/requested',
          `步骤「${node?.label ?? binding.stepId}」触发工具审批：${req.toolName}`,
          binding.stepId,
        ),
      }))
    })
  }

  /**
   * Wait until all currently running async step tasks for `runId` settle
   * (e.g. finished, paused in approval, or aborted). Handy for tests & clean shutdown.
   */
  async waitForIdle(runId: string): Promise<WorkflowRun | undefined> {
    while (true) {
      const set = this.runDrainPromises.get(runId)
      if (!set || set.size === 0) break
      await Promise.all([...set])
    }
    return this.store.getRun(runId)
  }

  private trackTask(runId: string, promise: Promise<void>): void {
    let set = this.runDrainPromises.get(runId)
    if (!set) {
      set = new Set()
      this.runDrainPromises.set(runId, set)
    }
    set.add(promise)
    void promise.finally(() => {
      set?.delete(promise)
      if (set && set.size === 0) {
        this.runDrainPromises.delete(runId)
      }
    })
  }

  private scheduleRun(runId: string): void {
    if (this.disposed) return
    const run = this.store.getRun(runId)
    if (!run) return
    if (run.status === 'aborted' || run.status === 'completed' || run.status === 'failed' || run.status === 'paused_interrupted') {
      return
    }

    // Find all `pending` nodes whose forward predecessors are all `completed`
    const forwardParents = new Map<string, string[]>()
    for (const node of run.definition.nodes) forwardParents.set(node.id, [])
    for (const edge of run.definition.edges) {
      if (edge.kind === 'forward') {
        forwardParents.get(edge.to)?.push(edge.from)
      }
    }

    const readyNodes: WorkflowNode[] = []
    for (const node of run.definition.nodes) {
      const st = run.steps[node.id]
      if (!st || st.status !== 'pending') continue
      const parents = forwardParents.get(node.id) ?? []
      const allParentsCompleted = parents.every((pid) => run.steps[pid]?.status === 'completed')
      if (allParentsCompleted) {
        readyNodes.push(node)
      }
    }

    // 1. Activate ready `gate` nodes immediately into HITL approval queue (gates consume 0 VDI agent slots)
    for (const node of readyNodes) {
      if (node.kind === 'gate') {
        this.enterGateNode(runId, node)
      }
    }

    // 2. Enforce VDI concurrency cap `limits.parallel` (1..4) for `agent` nodes
    const refreshed = this.store.getRun(runId)
    if (!refreshed || refreshed.status === 'aborted' || refreshed.status === 'failed') return

    const maxParallel = Math.min(4, Math.max(1, refreshed.definition.limits.parallel))
    let activeSlots = this.activeRunSlotCounts.get(runId) ?? 0
    const readyAgentNodes = readyNodes.filter(
      (n) => n.kind === 'agent' && refreshed.steps[n.id]?.status === 'pending',
    )

    for (const node of readyAgentNodes) {
      if (activeSlots >= maxParallel) {
        // Mark queued so UI clearly shows VDI concurrency slot queueing
        this.updateRun(runId, (r) => ({
          ...r,
          steps: {
            ...r.steps,
            [node.id]: { ...r.steps[node.id]!, status: 'queued' },
          },
        }))
        continue
      }
      activeSlots += 1
      this.activeRunSlotCounts.set(runId, activeSlots)
      const task = this.executeAgentNode(runId, node)
      this.trackTask(runId, task)
    }

    // 3. Check if queued steps can now start or if the entire workflow is complete
    this.checkRunCompletion(runId)
  }

  private enterGateNode(runId: string, node: WorkflowNode): void {
    const run = this.store.getRun(runId)
    if (!run) return
    const now = new Date().toISOString()
    const vars = this.collectPromptVariables(run, node.id)
    const renderedReason = node.prompt
      ? renderPromptTemplate(node.prompt, vars)
      : `步骤「${node.label}」等待人工确认后继续。`

    // Find upstream worktree if any coding step ran prior to this gate so user can click "右侧看 Diff"
    const latestWorktreeStep = [...Object.values(run.steps)]
      .reverse()
      .find((s) => typeof s.worktreePath === 'string' && s.worktreePath.length > 0)

    const approvalId = `wfap_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`
    const sendBackEdge = run.definition.edges.find((e) => e.kind === 'send-back' && e.from === node.id)

    const item: WorkflowApprovalItem = {
      id: approvalId,
      runId,
      stepId: node.id,
      kind: 'gate',
      title: node.label,
      reason: renderedReason,
      ...(latestWorktreeStep?.worktreePath ? { worktreePath: latestWorktreeStep.worktreePath } : {}),
      ...(latestWorktreeStep?.branch ? { branch: latestWorktreeStep.branch } : {}),
      ...(sendBackEdge ? { edgeKey: edgeStableKey(sendBackEdge), targetStepId: sendBackEdge.to } : {}),
      createdAt: now,
      status: 'pending',
    }

    this.updateRun(runId, (r) => ({
      ...r,
      status: 'waiting_approval',
      steps: {
        ...r.steps,
        [node.id]: {
          ...r.steps[node.id]!,
          status: 'waiting_approval',
          attempts: (r.steps[node.id]?.attempts ?? 0) + 1,
          startedAt: r.steps[node.id]?.startedAt ?? now,
        },
      },
      approvals: [...r.approvals, item],
      updatedAt: now,
      events: this.appendEvent(r, 'gate/waiting', `门禁「${node.label}」已暂停，等待人工审批。`, node.id),
    }))
  }

  private collectPromptVariables(run: WorkflowRun, currentNodeId: string, gitDiffText: string = ''): Record<string, string> {
    const vars: Record<string, string> = {
      task: run.task,
      'git.diff': gitDiffText,
      feedback: run.steps[currentNodeId]?.lastFeedback ?? '',
    }
    for (const [nid, st] of Object.entries(run.steps)) {
      if (st.handoff?.summary) vars[`${nid}.summary`] = st.handoff.summary
      if (st.handoff?.approval) vars[`${nid}.approval`] = st.handoff.approval
    }
    return vars
  }

  private async executeAgentNode(runId: string, node: WorkflowNode): Promise<void> {
    const stepKey = `${runId}:${node.id}`
    const now = new Date().toISOString()
    let handle: AgentHandleLike | undefined
    let createdSessionId: string | undefined

    try {
      const initialRun = this.store.getRun(runId)
      if (!initialRun || initialRun.status === 'aborted') return

      const existingStep = initialRun.steps[node.id]
      let stepCwd = initialRun.cwd
      let worktreePath = existingStep?.worktreePath
      let branch = existingStep?.branch
      let worktreeFallbackReason: WorktreeFallbackReason | undefined = existingStep?.worktreeFallbackReason

      // On-demand Worktree isolation: ONLY for write-capable agent nodes with `worktree: true`.
      // Read-only nodes & gates NEVER invoke `createWorktree`.
      // In non-Git directories (`!isGitRepo` or `NOT_A_GIT_REPO`), gracefully fall back to executing
      // directly in `initialRun.cwd` instead of failing the step; real Git failures (permissions,
      // invalid branch, disk full, security blocks) are NEVER swallowed.
      if (node.kind === 'agent' && node.worktree === true && node.mode === 'workspace-write') {
        if (worktreePath) {
          stepCwd = worktreePath
        } else if (worktreeFallbackReason === 'NOT_A_GIT_REPO') {
          stepCwd = initialRun.cwd
        } else {
          const gitSvc = this.getGitWorkbench?.()
          const gitProbe = await probeGitRepoState(gitSvc, initialRun.cwd)
          if (gitProbe.state === 'confirmed_not_git') {
            worktreeFallbackReason = 'NOT_A_GIT_REPO'
            stepCwd = initialRun.cwd
          } else if (gitProbe.state === 'error') {
            throw new WorkflowError('GIT_METADATA_UNREADABLE', gitProbe.error, 500)
          } else {
            if (!gitSvc) {
              throw new WorkflowError('GIT_WORKBENCH_UNAVAILABLE', 'Git 工作台服务不可用，无法创建隔离工作树。', 503)
            }
            const branchName = renderBranchTemplate(node.branch, { runId, stepId: node.id })
            try {
              const created = await gitSvc.createWorktree(initialRun.cwd, {
                branch: branchName,
                ...(initialRun.baseBranch ? { baseBranch: initialRun.baseBranch } : {}),
                ownerRef: `${runId}:${node.id}`,
              })
              worktreePath = created.path
              branch = created.branch
              stepCwd = created.path
              worktreeFallbackReason = undefined
            } catch (err) {
              if (isNotAGitRepoError(err)) {
                worktreeFallbackReason = 'NOT_A_GIT_REPO'
                stepCwd = initialRun.cwd
              } else {
                throw err
              }
            }
          }
        }
      }

      // Optionally gather git diff snippet for review steps referencing `{{git.diff}}`
      let gitDiffText = ''
      if (node.prompt?.includes('{{git.diff}}')) {
        const diffTargetCwd =
          worktreePath ||
          [...Object.values(initialRun.steps)].reverse().find((s) => s.worktreePath)?.worktreePath ||
          initialRun.cwd
        const gitSvc = this.getGitWorkbench?.()
        const diffProbe = await probeGitRepoState(gitSvc, diffTargetCwd)
        if (diffProbe.state === 'confirmed_not_git') {
          gitDiffText = NON_GIT_DIFF_FALLBACK_TEXT
        } else if (diffProbe.state === 'error') {
          throw new WorkflowError('GIT_METADATA_UNREADABLE', diffProbe.error, 500)
        } else if (gitSvc?.status && gitSvc?.diff) {
          try {
            const st = await gitSvc.status(diffTargetCwd)
            const changedFiles = [...st.staged, ...st.unstaged].slice(0, 8)
            const parts: string[] = []
            for (const f of changedFiles) {
              const d = await gitSvc.diff(diffTargetCwd, f.path, { staged: false })
              if (d.diff) parts.push(`--- ${f.path} ---\n${d.diff.slice(0, 2000)}`)
            }
            gitDiffText = parts.join('\n').slice(0, 12_000)
          } catch (err) {
            if (isNotAGitRepoError(err)) {
              gitDiffText = NON_GIT_DIFF_FALLBACK_TEXT
            } else if ((err as { readonly code?: unknown } | null)?.code === 'GIT_METADATA_UNREADABLE') {
              throw err
            } else {
              gitDiffText = ''
            }
          }
        }
      }

      const attemptNum = (existingStep?.attempts ?? 0) + 1
      const sessionId = `wf_${runId}_${node.id}_a${attemptNum}`
      createdSessionId = sessionId

      const promptVars = this.collectPromptVariables(initialRun, node.id, gitDiffText)
      const basePrompt = node.prompt
        ? renderPromptTemplate(node.prompt, promptVars)
        : `执行步骤「${node.label}」：\n任务：${initialRun.task}`
      const renderedPrompt =
        worktreeFallbackReason === 'NOT_A_GIT_REPO'
          ? `${basePrompt}${NON_GIT_WORKTREE_FALLBACK_NOTICE}`
          : basePrompt

      this.updateRun(runId, (r) => ({
        ...r,
        status: r.approvals.some((a) => a.status === 'pending') ? 'waiting_approval' : 'running',
        steps: {
          ...r.steps,
          [node.id]: {
            ...r.steps[node.id]!,
            status: 'running',
            attempts: attemptNum,
            sessionId,
            ...(worktreePath ? { worktreePath } : {}),
            ...(branch ? { branch } : {}),
            ...(worktreeFallbackReason ? { worktreeFallbackReason } : {}),
            startedAt: now,
            error: undefined,
          },
        },
        updatedAt: now,
        events: this.appendEvent(
          r,
          'step/started',
          worktreeFallbackReason === 'NOT_A_GIT_REPO'
            ? `步骤「${node.label}」开始执行（非 Git 目录，已自动跳过隔离工作树并在原工作区执行）。`
            : `步骤「${node.label}」开始执行${branch ? `（分支 ${branch}）` : ''}。`,
          node.id,
        ),
      }))

      this.stepIdBySessionId.set(sessionId, { runId, stepId: node.id })

      let outputText = ''
      if (this.customStepExecutor) {
        outputText = await this.customStepExecutor({
          run: this.store.getRun(runId) ?? initialRun,
          node,
          prompt: renderedPrompt,
          cwd: stepCwd,
          sessionId,
        })
      } else {
        const agents = this.getAgents?.()
        if (!agents || typeof agents.create !== 'function') {
          throw new WorkflowError('AGENTS_UNAVAILABLE', '当前环境未挂载 Agent 执行器（ctx.agents）。', 503)
        }

        // Deterministic 4-level `(provider, model, reasoningEffort?)` resolution
        // BEFORE calling `ctx.agents.create(...)` (fail-fast if zero models configured).
        const resolvedModel = await resolveStepModelSelection({
          node,
          sourceSessionId: initialRun.sourceSessionId,
          runModelSelection: initialRun.modelSelection,
          llm: this.getLlm?.(),
          agentDefaultModel: this.getAgentDefaultModel?.(),
          getSessionModel: this.getSessionModel,
        })
        if (!resolvedModel) {
          throw new WorkflowError(
            'NO_MODEL_CONFIGURED',
            '未检测到可用模型配置（provider/model），请先在对话右下角或「设置 › 模型」中选择一个可用模型后再重试。',
            422,
          )
        }

        const liveFold = new WorkflowAssistantOutputFold()
        let policyApplied = false
        let modelRecorded = false
        let unsubscribeSessionEvent: (() => void) | undefined

        const attachSessionObserver = (agentCtx: AgentScopedContextLike | undefined): void => {
          if (unsubscribeSessionEvent || !agentCtx || typeof agentCtx.on !== 'function') return
          const off = agentCtx.on('session/event', (_sess: unknown, event: unknown) => {
            liveFold.push(event as AgentSessionEventLike)
          })
          if (typeof off === 'function') unsubscribeSessionEvent = off
        }

        // CRITICAL:
        // 1. Root Session invariant — NEVER pass `origin: 'subagent'`.
        // 2. Always supply complete `agentOptions: { provider, model, reasoningEffort? }`
        //    AND record durable `model/selection` inside `setup` so upstream
        //    `@deepseek-ai/dsh-agent-loop` never throws `has no provider/model`.
        // 3. Map `node.mode` onto real upstream `sandbox/mode` + `approval/policy`
        //    inside `setup(agentCtx, agent)` (which runs AFTER `session/created`
        //    and BEFORE `agent/created`, overriding any host default preset).
        // 4. Subscribe to live `session/event` inside `setup` before first turn.
        handle = await agents.create({
          sessionId,
          meta: {
            cwd: stepCwd,
          },
          agentOptions: {
            provider: resolvedModel.provider,
            model: resolvedModel.model,
            ...(resolvedModel.reasoningEffort ? { reasoningEffort: resolvedModel.reasoningEffort } : {}),
          },
          setup: (agentCtx, agent) => {
            applyWorkflowStepPolicy(agentCtx, agent, node.mode)
            policyApplied = true
            applyWorkflowStepModel(agent, resolvedModel)
            modelRecorded = true
            attachSessionObserver(agentCtx)
          },
        })
        this.activeHandlesByStep.set(stepKey, handle)

        // Fallback if a custom AgentRegistry implementation did not invoke `setup`
        if (!policyApplied) {
          applyWorkflowStepPolicy(handle.agent.ctx, handle.agent, node.mode)
          policyApplied = true
        }
        if (!modelRecorded) {
          applyWorkflowStepModel(handle.agent, resolvedModel)
          modelRecorded = true
        }
        attachSessionObserver(handle.agent.ctx)

        try {
          const msg = {
            id: `msg_${randomUUID()}`,
            role: 'user' as const,
            content: [{ type: 'text' as const, text: renderedPrompt }],
            source: { kind: 'workflow' },
            createdAt: Date.now(),
          }
          if (typeof handle.agent.followup === 'function') {
            handle.agent.followup(msg)
          } else if (typeof handle.agent.send === 'function') {
            handle.agent.send(msg, 'next-turn', true)
          }
          if (typeof handle.agent.whenIdle === 'function') {
            await handle.agent.whenIdle()
          }
          outputText = extractAssistantTextFromSession(handle.agent, liveFold)
        } finally {
          if (unsubscribeSessionEvent) {
            try { unsubscribeSessionEvent() } catch { /* ignore */ }
          }
        }
      }

      const afterRun = this.store.getRun(runId)
      if (!afterRun || afterRun.status === 'aborted') return

      const outgoingSendBacks = afterRun.definition.edges.filter(
        (e) => e.kind === 'send-back' && e.from === node.id,
      )
      const handoff = parseStepHandoff(outputText, outgoingSendBacks)
      const finishedAt = new Date().toISOString()

      this.updateRun(runId, (r) => ({
        ...r,
        steps: {
          ...r.steps,
          [node.id]: {
            ...r.steps[node.id]!,
            status: 'completed',
            finishedAt,
            handoff,
          },
        },
        updatedAt: finishedAt,
        events: this.appendEvent(r, 'step/completed', `步骤「${node.label}」执行完成。`, node.id),
      }))

      // Controlled send-back evaluation
      if (handoff.sendBackRequested && outgoingSendBacks.length > 0) {
        const matchedEdge =
          outgoingSendBacks.find((e) => e.to === handoff.sendBackTarget) ?? outgoingSendBacks[0]!
        this.applySendBackOrTripBreaker(
          runId,
          node.id,
          matchedEdge,
          handoff.sendBackReason || handoff.summary.slice(0, 400),
        )
      }
    } catch (err) {
      const current = this.store.getRun(runId)
      if (current && current.status !== 'aborted') {
        const msg = err instanceof Error ? err.message : String(err)
        const failedAt = new Date().toISOString()
        this.updateRun(runId, (r) => ({
          ...r,
          status: 'failed',
          steps: {
            ...r.steps,
            [node.id]: {
              ...r.steps[node.id]!,
              status: 'failed',
              finishedAt: failedAt,
              error: msg,
            },
          },
          updatedAt: failedAt,
          error: msg,
          events: this.appendEvent(r, 'step/failed', `步骤「${node.label}」失败：${msg}`, node.id),
        }))
      }
    } finally {
      if (createdSessionId) {
        this.stepIdBySessionId.delete(createdSessionId)
      }
      // CRITICAL: Immediately dispose live AgentHandle to release memory stream
      // while preserving durable JSONL session log on disk!
      if (handle) {
        this.activeHandlesByStep.delete(stepKey)
        try {
          await handle.dispose()
        } catch { /* ignore */ }
      }
      const prevSlots = this.activeRunSlotCounts.get(runId) ?? 1
      const nextSlots = Math.max(0, prevSlots - 1)
      if (nextSlots === 0) this.activeRunSlotCounts.delete(runId)
      else this.activeRunSlotCounts.set(runId, nextSlots)

      // Promote any queued steps back to pending and continue scheduling
      const latest = this.store.getRun(runId)
      if (latest && (latest.status === 'running' || latest.status === 'waiting_approval')) {
        let promoted = false
        const nextSteps: Record<string, WorkflowStepState> = { ...latest.steps }
        for (const [nid, st] of Object.entries(latest.steps)) {
          if (st.status === 'queued') {
            nextSteps[nid] = { ...st, status: 'pending' }
            promoted = true
          }
        }
        if (promoted) {
          this.updateRun(runId, (r) => ({ ...r, steps: nextSteps }))
        }
        this.scheduleRun(runId)
      }
    }
  }

  private applySendBackOrTripBreaker(
    runId: string,
    fromNodeId: string,
    edge: WorkflowEdge,
    reason: string,
  ): void {
    const run = this.store.getRun(runId)
    if (!run) return
    const key = edgeStableKey(edge)
    const used = run.edgeUsage[key] ?? 0
    const edgeLimit = edge.limit ?? run.definition.limits.sendBack
    const maxRounds = run.definition.limits.maxRounds
    const now = new Date().toISOString()

    // Circuit breaker: trip into HITL approval takeover whenever edge limit OR global maxRounds reached
    if (used >= edgeLimit || run.roundCount >= maxRounds) {
      const approvalId = `wfap_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`
      const targetNode = run.definition.nodes.find((n) => n.id === edge.to)
      const fromNode = run.definition.nodes.find((n) => n.id === fromNodeId)
      const latestWorktreeStep =
        run.steps[edge.to]?.worktreePath
          ? run.steps[edge.to]
          : [...Object.values(run.steps)].reverse().find((s) => s.worktreePath)

      const breakerReason =
        used >= edgeLimit
          ? `打回边「${fromNode?.label ?? fromNodeId} → ${targetNode?.label ?? edge.to}」已达上限（${used}/${edgeLimit} 次），已触发防死循环熔断，转交人工审批接管。最新意见：${reason}`
          : `全局工作流总打回轮次已达上限（${run.roundCount}/${maxRounds} 轮），已触发熔断转交人工审批。最新意见：${reason}`

      const item: WorkflowApprovalItem = {
        id: approvalId,
        runId,
        stepId: fromNodeId,
        kind: 'circuit_breaker',
        title: `熔断审批：${fromNode?.label ?? fromNodeId}`,
        reason: breakerReason,
        edgeKey: key,
        targetStepId: edge.to,
        ...(latestWorktreeStep?.worktreePath ? { worktreePath: latestWorktreeStep.worktreePath } : {}),
        ...(latestWorktreeStep?.branch ? { branch: latestWorktreeStep.branch } : {}),
        createdAt: now,
        status: 'pending',
      }

      this.updateRun(runId, (r) => ({
        ...r,
        status: 'waiting_approval',
        steps: {
          ...r.steps,
          [fromNodeId]: {
            ...r.steps[fromNodeId]!,
            status: 'waiting_approval',
          },
        },
        approvals: [...r.approvals, item],
        updatedAt: now,
        events: this.appendEvent(r, 'send-back/circuit-breaker', breakerReason, fromNodeId),
      }))
      return
    }

    // Within budget: increment counters, reset target + forward-reachable downstream closure to `pending`
    const closure = computeForwardDownstreamClosure(run.definition, edge.to)
    this.updateRun(runId, (r) => {
      const nextSteps: Record<string, WorkflowStepState> = { ...r.steps }
      for (const nid of closure) {
        const prev = r.steps[nid]
        nextSteps[nid] = {
          ...(prev ?? { nodeId: nid, status: 'pending', attempts: 0 }),
          status: 'pending',
          finishedAt: undefined,
          error: undefined,
          ...(nid === edge.to ? { lastFeedback: reason } : {}),
        }
      }
      return {
        ...r,
        status: 'running',
        roundCount: r.roundCount + 1,
        edgeUsage: {
          ...r.edgeUsage,
          [key]: used + 1,
        },
        steps: nextSteps,
        updatedAt: now,
        events: this.appendEvent(
          r,
          'send-back/triggered',
          `步骤「${fromNodeId}」触发受控打回至「${edge.to}」（${used + 1}/${edgeLimit}）：${reason}`,
          fromNodeId,
        ),
      }
    })
  }

  private checkRunCompletion(runId: string): void {
    const run = this.store.getRun(runId)
    if (!run) return
    if (run.status === 'aborted' || run.status === 'failed' || run.status === 'completed') return

    const hasPendingApproval = run.approvals.some((a) => a.status === 'pending')
    const allCompleted = run.definition.nodes.every((n) => run.steps[n.id]?.status === 'completed')

    if (allCompleted && !hasPendingApproval) {
      const now = new Date().toISOString()
      this.updateRun(runId, (r) => ({
        ...r,
        status: 'completed',
        updatedAt: now,
        finishedAt: now,
        events: this.appendEvent(r, 'run/completed', `工作流「${r.workflowName}」已全部完成。`),
      }))
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const resolver of this.pendingToolApprovals.values()) {
      try { resolver.resolve('cancelled') } catch { /* ignore */ }
    }
    this.pendingToolApprovals.clear()
    const handles = [...this.activeHandlesByStep.values()]
    this.activeHandlesByStep.clear()
    await Promise.all(handles.map((h) => h.dispose().catch(() => {})))
  }
}

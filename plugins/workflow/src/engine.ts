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
import {
  edgeStableKey,
  renderBranchTemplate,
  renderPromptTemplate,
  WorkflowError,
  type WorkflowApprovalItem,
  type WorkflowApprovalKind,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowRun,
  type WorkflowRunEvent,
  type WorkflowRunStatus,
  type WorkflowStepHandoff,
  type WorkflowStepState,
  type WorkflowTrayMetrics,
} from './schema.ts'
import type { WorkflowStore } from './store.ts'
import { computeForwardDownstreamClosure, validateWorkflowDefinition } from './validator.ts'

export interface AgentSessionEventLike {
  readonly type: string
  readonly data?: {
    readonly message?: {
      readonly content?: readonly { readonly type?: string; readonly text?: string }[]
    }
    readonly stream?: readonly { readonly type?: string; readonly text?: string; readonly delta?: string }[]
  }
}

export interface LiveAgentLike {
  readonly id: string
  readonly session?: {
    readonly events?: readonly AgentSessionEventLike[]
    getEvents?(): readonly AgentSessionEventLike[]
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
  create(options: {
    readonly sessionId: string
    readonly meta?: {
      readonly cwd?: string
      // Intentionally NEVER passing `origin: 'subagent'`
      readonly origin?: undefined
    }
    readonly agentOptions?: {
      readonly model?: string
    }
  }): Promise<AgentHandleLike>
}

export interface GitWorkbenchServiceLike {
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

export interface StartRunInput {
  readonly workflowId?: string
  readonly definition?: WorkflowDefinition
  readonly task: string
  readonly cwd: string
  readonly baseBranch?: string
  readonly sourceSessionId?: string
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

export function extractAssistantTextFromSession(agent: LiveAgentLike): string {
  const events: readonly AgentSessionEventLike[] =
    typeof agent.session?.getEvents === 'function'
      ? agent.session.getEvents()
      : Array.isArray(agent.session?.events)
        ? agent.session.events
        : []

  let lastAssistantText = ''
  const streamedParts: string[] = []
  for (const ev of events) {
    if (ev?.type === 'assistant/message') {
      const blocks = ev.data?.message?.content
      if (Array.isArray(blocks)) {
        const text = blocks
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text as string)
          .join('')
          .trim()
        if (text) lastAssistantText = text
      }
    }
    if (ev?.type === 'assistant/message' || ev?.type === 'assistant/attempt') {
      const stream = ev.data?.stream
      if (Array.isArray(stream)) {
        for (const chunk of stream) {
          if (typeof chunk?.text === 'string') streamedParts.push(chunk.text)
          else if (typeof chunk?.delta === 'string') streamedParts.push(chunk.delta)
        }
      }
    }
  }
  return lastAssistantText || streamedParts.join('').trim()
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

    const run: WorkflowRun = {
      id: runId,
      workflowId: def.id,
      workflowName: def.name,
      definition: def,
      task,
      cwd,
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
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
    const targetStepId =
      input.targetStepId?.trim() ||
      approval.targetStepId ||
      run.definition.edges.find((e) => e.kind === 'send-back' && e.from === approval.stepId)?.to ||
      run.definition.edges.find((e) => e.kind === 'forward' && e.to === approval.stepId)?.from

    if (!targetStepId || !run.steps[targetStepId]) {
      throw new WorkflowError('NO_SEND_BACK_TARGET', '当前门禁缺少可退回的上游步骤。', 400)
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
      const edgeKey = approval.edgeKey ?? edgeStableKey({ from: approval.stepId, to: targetStepId, kind: 'send-back' })
      const nextEdgeUsage = {
        ...r.edgeUsage,
        [edgeKey]: (r.edgeUsage[edgeKey] ?? 0) + 1,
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
          `人工附意见退回至步骤「${targetStepId}」${feedback ? `：${feedback}` : ''}。`,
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

      // On-demand Worktree isolation: ONLY for write-capable agent nodes with `worktree: true`.
      // Read-only nodes & gates NEVER invoke `createWorktree`.
      if (node.kind === 'agent' && node.worktree === true && node.mode === 'workspace-write') {
        if (worktreePath) {
          stepCwd = worktreePath
        } else {
          const gitSvc = this.getGitWorkbench?.()
          if (!gitSvc) {
            throw new WorkflowError('GIT_WORKBENCH_UNAVAILABLE', 'Git 工作台服务不可用，无法创建隔离工作树。', 503)
          }
          const branchName = renderBranchTemplate(node.branch, { runId, stepId: node.id })
          const created = await gitSvc.createWorktree(initialRun.cwd, {
            branch: branchName,
            ...(initialRun.baseBranch ? { baseBranch: initialRun.baseBranch } : {}),
            ownerRef: `${runId}:${node.id}`,
          })
          worktreePath = created.path
          branch = created.branch
          stepCwd = created.path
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
        if (gitSvc?.status && gitSvc?.diff) {
          try {
            const st = await gitSvc.status(diffTargetCwd)
            const changedFiles = [...st.staged, ...st.unstaged].slice(0, 8)
            const parts: string[] = []
            for (const f of changedFiles) {
              const d = await gitSvc.diff(diffTargetCwd, f.path, { staged: false })
              if (d.diff) parts.push(`--- ${f.path} ---\n${d.diff.slice(0, 2000)}`)
            }
            gitDiffText = parts.join('\n').slice(0, 12_000)
          } catch { /* non-fatal */ }
        }
      }

      const attemptNum = (existingStep?.attempts ?? 0) + 1
      const sessionId = `wf_${runId}_${node.id}_a${attemptNum}`
      createdSessionId = sessionId

      const promptVars = this.collectPromptVariables(initialRun, node.id, gitDiffText)
      const renderedPrompt = node.prompt
        ? renderPromptTemplate(node.prompt, promptVars)
        : `执行步骤「${node.label}」：\n任务：${initialRun.task}`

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
            startedAt: now,
            error: undefined,
          },
        },
        updatedAt: now,
        events: this.appendEvent(
          r,
          'step/started',
          `步骤「${node.label}」开始执行${branch ? `（分支 ${branch}）` : ''}。`,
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
        // CRITICAL: Root Session invariant — NEVER pass `origin: 'subagent'`!
        handle = await agents.create({
          sessionId,
          meta: {
            cwd: stepCwd,
          },
          ...(node.model ? { agentOptions: { model: node.model } } : {}),
        })
        this.activeHandlesByStep.set(stepKey, handle)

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
        outputText = extractAssistantTextFromSession(handle.agent)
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

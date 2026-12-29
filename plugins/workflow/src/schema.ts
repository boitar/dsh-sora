/**
 * Declarative workflow DSL (`format: 2`, zero pixel coordinates) and runtime
 * state machine contracts for `@dsh-sora/dsh-workflow`.
 *
 * Strictly zero `node:*` imports so pure DSL types, defaults, and template
 * interpolation helpers can also be reused by browser/client bundles safely.
 *
 * @module @dsh-sora/dsh-workflow/schema
 */

export const WORKFLOW_DSL_FORMAT = 2 as const

export const DEFAULT_PARALLEL_LIMIT = 2
export const MIN_PARALLEL_LIMIT = 1
export const MAX_PARALLEL_LIMIT = 4

export const DEFAULT_SEND_BACK_LIMIT = 2
export const MIN_SEND_BACK_LIMIT = 1
export const MAX_SEND_BACK_LIMIT = 5

export const DEFAULT_MAX_ROUNDS = 12
export const MIN_MAX_ROUNDS = 1
export const MAX_MAX_ROUNDS = 30

export const MAX_WORKFLOW_NODES = 40
export const MAX_WORKFLOW_EDGES = 120
export const MAX_ID_LENGTH = 48
export const MAX_LABEL_LENGTH = 80
export const MAX_DESCRIPTION_LENGTH = 400
export const MAX_PROMPT_LENGTH = 16_000
export const MAX_BRANCH_LENGTH = 120

export type WorkflowNodeKind = 'agent' | 'gate'
export type WorkflowNodeMode = 'read-only' | 'workspace-write' | 'approval' | 'gate'
export type WorkflowEdgeKind = 'forward' | 'send-back'

export interface WorkflowLimits {
  readonly parallel: number
  readonly sendBack: number
  readonly maxRounds: number
}

export interface WorkflowNode {
  readonly id: string
  readonly label: string
  readonly kind: WorkflowNodeKind
  readonly role?: string
  readonly provider?: string
  readonly model?: string
  readonly mode: WorkflowNodeMode
  readonly worktree?: boolean
  readonly branch?: string
  readonly prompt?: string
}

export interface WorkflowModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface WorkflowEdge {
  readonly id?: string
  readonly from: string
  readonly to: string
  readonly kind: WorkflowEdgeKind
  readonly label?: string
  readonly limit?: number
}

export interface WorkflowDefinition {
  readonly format: 2
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly builtin?: boolean
  readonly updatedAt?: string
  readonly limits: WorkflowLimits
  readonly nodes: readonly WorkflowNode[]
  readonly edges: readonly WorkflowEdge[]
}

export type WorkflowValidationCode =
  | 'INVALID_FORMAT'
  | 'INVALID_WORKFLOW_ID'
  | 'INVALID_WORKFLOW_NAME'
  | 'INVALID_DESCRIPTION'
  | 'INVALID_LIMITS'
  | 'EMPTY_NODES'
  | 'TOO_MANY_NODES'
  | 'TOO_MANY_EDGES'
  | 'INVALID_NODE'
  | 'INVALID_NODE_ID'
  | 'DUPLICATE_NODE_ID'
  | 'INVALID_NODE_KIND'
  | 'INVALID_NODE_MODE'
  | 'INVALID_NODE_LABEL'
  | 'INVALID_PROMPT'
  | 'INVALID_BRANCH_NAME'
  | 'INVALID_EDGE'
  | 'INVALID_EDGE_KIND'
  | 'UNKNOWN_EDGE_NODE'
  | 'SELF_LOOP_EDGE'
  | 'DUPLICATE_EDGE'
  | 'FORWARD_CYCLE'
  | 'MISSING_SEND_BACK_LIMIT'
  | 'INVALID_SEND_BACK_LIMIT'
  | 'SEND_BACK_NOT_UPSTREAM'
  | 'PRIVILEGE_ESCALATION'
  | 'FORBIDDEN_WORKTREE_ON_NON_WRITE'
  | 'INVALID_GATE_MODE'
  | 'INVALID_AGENT_MODE'

export interface WorkflowValidationIssue {
  readonly layer: 1 | 2 | 3 | 4 | 5
  readonly code: WorkflowValidationCode
  readonly message: string
  readonly path?: string
  readonly nodeId?: string
  readonly edgeKey?: string
}

export interface WorkflowValidationResult {
  readonly ok: boolean
  readonly issues: readonly WorkflowValidationIssue[]
  readonly topoOrder: readonly string[]
  readonly normalized?: WorkflowDefinition
}

export class WorkflowError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: unknown

  constructor(code: string, message: string, status: number = 400, details?: unknown) {
    super(message)
    this.name = 'WorkflowError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export type WorkflowRunStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'paused_interrupted'
  | 'completed'
  | 'failed'
  | 'aborted'

export type WorkflowStepStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'paused_interrupted'
  | 'completed'
  | 'failed'
  | 'aborted'

export interface WorkflowStepHandoff {
  readonly summary: string
  readonly approval?: string
  readonly sendBackRequested?: boolean
  readonly sendBackTarget?: string
  readonly sendBackReason?: string
  readonly updatedAt: string
}

export type WorktreeFallbackReason = 'NOT_A_GIT_REPO'

export interface WorkflowStepState {
  readonly nodeId: string
  readonly status: WorkflowStepStatus
  readonly attempts: number
  readonly sessionId?: string
  readonly worktreePath?: string
  readonly branch?: string
  readonly worktreeFallbackReason?: WorktreeFallbackReason
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly handoff?: WorkflowStepHandoff
  readonly lastFeedback?: string
  readonly error?: string
}

export type WorkflowApprovalKind = 'gate' | 'tool_approval' | 'circuit_breaker'

export interface WorkflowApprovalItem {
  readonly id: string
  readonly runId: string
  readonly stepId: string
  readonly kind: WorkflowApprovalKind
  readonly title: string
  readonly reason: string
  readonly toolName?: string
  readonly worktreePath?: string
  readonly branch?: string
  readonly edgeKey?: string
  readonly targetStepId?: string
  readonly createdAt: string
  readonly status: 'pending' | 'approved' | 'sent_back' | 'aborted'
  readonly feedback?: string
  readonly resolvedAt?: string
}

export interface WorkflowRunEvent {
  readonly at: string
  readonly type: string
  readonly stepId?: string
  readonly message: string
}

export interface WorkflowRun {
  readonly id: string
  readonly workflowId: string
  readonly workflowName: string
  readonly definition: WorkflowDefinition
  readonly task: string
  readonly cwd: string
  readonly baseBranch?: string
  readonly sourceSessionId?: string
  readonly suggestionId?: string
  readonly modelSelection?: WorkflowModelSelection
  readonly status: WorkflowRunStatus
  readonly roundCount: number
  readonly edgeUsage: Readonly<Record<string, number>>
  readonly steps: Readonly<Record<string, WorkflowStepState>>
  readonly approvals: readonly WorkflowApprovalItem[]
  readonly events: readonly WorkflowRunEvent[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt?: string
  readonly error?: string
}

export type WorkflowSuggestionStatus = 'pending' | 'starting' | 'started' | 'saved' | 'revoked'

export interface WorkflowSuggestionTraceItem {
  readonly step: string
  readonly ok: boolean
  readonly detail: string
}

export interface WorkflowSuggestion {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly rationale: string
  readonly task: string
  readonly definition: WorkflowDefinition
  readonly yaml: string
  readonly keep?: boolean
  readonly status: WorkflowSuggestionStatus
  readonly trace: readonly WorkflowSuggestionTraceItem[]
  readonly guardrails: {
    readonly parallel: number
    readonly maxSendBack: number
    readonly maxRounds: number
    readonly worktreeNodes: readonly string[]
    readonly gateNodes: readonly string[]
  }
  readonly createdAt: string
  readonly updatedAt: string
  readonly runId?: string
}

export interface WorkflowSettings {
  readonly autoSuggestInChat: boolean
}

export interface WorkflowTrayMetrics {
  readonly activeWorkflows: number
  readonly pendingApprovals: number
}

export const DEFAULT_WORKFLOW_SETTINGS: WorkflowSettings = {
  autoSuggestInChat: true,
}

export function edgeStableKey(edge: Pick<WorkflowEdge, 'from' | 'to' | 'kind'>): string {
  return `${edge.from}->${edge.to}:${edge.kind}`
}

export function defaultLimits(partial?: Partial<WorkflowLimits>): WorkflowLimits {
  return {
    parallel: typeof partial?.parallel === 'number' ? partial.parallel : DEFAULT_PARALLEL_LIMIT,
    sendBack: typeof partial?.sendBack === 'number' ? partial.sendBack : DEFAULT_SEND_BACK_LIMIT,
    maxRounds: typeof partial?.maxRounds === 'number' ? partial.maxRounds : DEFAULT_MAX_ROUNDS,
  }
}

/**
 * Single-pass deterministic prompt variable interpolation.
 * Supports `{{task}}`, `{{git.diff}}`, `{{<stepId>.summary}}`, `{{<stepId>.approval}}`,
 * and `{{feedback}}`. Substituted content is never re-scanned.
 */
export function renderPromptTemplate(
  template: string,
  variables: Readonly<Record<string, string | undefined>>,
): string {
  if (!template) return ''
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (raw, key: string) => {
    if (Object.prototype.hasOwnProperty.call(variables, key)) {
      const val = variables[key]
      return typeof val === 'string' ? val : ''
    }
    return raw
  })
}

/**
 * Resolve a workflow branch template (e.g. `wf/{{run.shortId}}/code`) into a
 * deterministic git-safe branch name.
 */
export function renderBranchTemplate(
  branchTemplate: string | undefined,
  vars: { readonly runId: string; readonly stepId: string; readonly slug?: string },
): string {
  const shortRun = vars.runId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'run'
  const safeStep = vars.stepId.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'step'
  const safeSlug = (vars.slug ?? shortRun).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || shortRun
  const raw = branchTemplate?.trim() || `wf/${shortRun}/${safeStep}`
  const rendered = raw.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    if (key === 'run.shortId' || key === 'runId') return shortRun
    if (key === 'step.id' || key === 'stepId') return safeStep
    if (key === 'slug') return safeSlug
    return safeStep
  })
  return rendered
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\.+/g, '-')
}

/**
 * Native main-agent tools (`list_workflows`, `create_workflow`,
 * `suggest_workflow`, `revoke_workflow_suggestion`) and conservative system
 * prompt guidance for `@dsh-sora/dsh-workflow`.
 *
 * Uses strongly-typed JSON Schema parameters (never asking models to write
 * indent-sensitive YAML or pixel coordinates), runs the 5-layer deterministic
 * validator on every definition, returns precise error codes on failure to
 * guide model self-healing, auto-revokes prior pending suggestions in the same
 * session, and NEVER auto-starts a workflow without explicit user confirmation.
 *
 * @module @dsh-sora/dsh-workflow/tools
 */

import { randomUUID } from 'node:crypto'
import {
  MAX_MAX_ROUNDS,
  MAX_PARALLEL_LIMIT,
  MAX_SEND_BACK_LIMIT,
  MIN_MAX_ROUNDS,
  MIN_PARALLEL_LIMIT,
  MIN_SEND_BACK_LIMIT,
  WORKFLOW_DSL_FORMAT,
  type WorkflowDefinition,
  type WorkflowSuggestion,
  type WorkflowSuggestionTraceItem,
} from './schema.ts'
import type { WorkflowStore } from './store.ts'
import { validateWorkflowDefinition } from './validator.ts'
import { serializeWorkflowToYaml } from './yaml.ts'

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }>
  presentationMeta?(args: unknown, value: unknown): unknown
}

export interface DshToolRunContextLike {
  readonly agent?: {
    readonly id?: string
    readonly session?: { readonly id?: string }
  }
  readonly signal?: AbortSignal
}

export interface DshToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: DshToolOutputDefinition
  execute(args: unknown, exec: DshToolRunContextLike): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

export interface DshToolsRegistryLike {
  register(definition: DshToolDefinitionLike, options?: Record<string, unknown>): () => void
}

export interface DshSystemPromptLike {
  section(spec: {
    readonly name: string
    readonly order: number
    readonly text: string | ((ctx: unknown) => string)
    readonly interpolate?: boolean
  }): () => void
}

export interface WorkflowToolsDeps {
  readonly store: WorkflowStore
  readonly onSuggestionChanged?: () => void
}

const WORKFLOW_DEFINITION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: true,
  required: ['id', 'name', 'nodes', 'edges'],
  properties: {
    format: { type: 'integer', const: WORKFLOW_DSL_FORMAT },
    id: { type: 'string', description: 'Unique workflow slug (e.g. wf-auth-upgrade).' },
    name: { type: 'string', description: 'Human-readable Chinese or English workflow title.' },
    description: { type: 'string', description: 'Brief explanation of what the workflow achieves.' },
    limits: {
      type: 'object',
      additionalProperties: true,
      properties: {
        parallel: { type: 'integer', minimum: MIN_PARALLEL_LIMIT, maximum: MAX_PARALLEL_LIMIT },
        sendBack: { type: 'integer', minimum: MIN_SEND_BACK_LIMIT, maximum: MAX_SEND_BACK_LIMIT },
        maxRounds: { type: 'integer', minimum: MIN_MAX_ROUNDS, maximum: MAX_MAX_ROUNDS },
      },
    },
    nodes: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: true,
        required: ['id', 'label', 'kind', 'mode'],
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          kind: { type: 'string', enum: ['agent', 'gate'] },
          role: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          mode: { type: 'string', enum: ['read-only', 'workspace-write', 'approval', 'gate'] },
          worktree: { type: 'boolean' },
          branch: { type: 'string' },
          prompt: { type: 'string' },
        },
      },
    },
    edges: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        required: ['from', 'to', 'kind'],
        properties: {
          id: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
          kind: { type: 'string', enum: ['forward', 'send-back'] },
          label: { type: 'string' },
          limit: { type: 'integer', minimum: MIN_SEND_BACK_LIMIT, maximum: MAX_SEND_BACK_LIMIT },
        },
      },
    },
  },
}

const GENERIC_JSON_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
  },
}

function renderJsonOutput(_args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

export function buildWorkflowSuggestionRecord(params: {
  readonly sessionId: string
  readonly title: string
  readonly rationale: string
  readonly task: string
  readonly definition: WorkflowDefinition
  readonly keep?: boolean
  readonly trace?: readonly WorkflowSuggestionTraceItem[]
}): WorkflowSuggestion {
  const now = new Date().toISOString()
  const yaml = serializeWorkflowToYaml(params.definition)
  const sendBackLimits = params.definition.edges
    .filter((e) => e.kind === 'send-back' && typeof e.limit === 'number')
    .map((e) => e.limit as number)

  return {
    id: `wfsug_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    sessionId: params.sessionId,
    title: params.title.trim() || params.definition.name,
    rationale: params.rationale.trim() || params.definition.description || '多阶段编排建议',
    task: params.task.trim(),
    definition: params.definition,
    yaml,
    ...(params.keep ? { keep: true } : {}),
    status: 'pending',
    trace: params.trace ?? [
      {
        step: '5重确定性校验',
        ok: true,
        detail: `通过（${params.definition.nodes.length} 节点 / ${params.definition.edges.length} 连线，无前向环路，零提权）`,
      },
    ],
    guardrails: {
      parallel: params.definition.limits.parallel,
      maxSendBack: sendBackLimits.length > 0 ? Math.max(...sendBackLimits) : params.definition.limits.sendBack,
      maxRounds: params.definition.limits.maxRounds,
      worktreeNodes: params.definition.nodes.filter((n) => n.worktree === true).map((n) => n.label),
      gateNodes: params.definition.nodes.filter((n) => n.kind === 'gate').map((n) => n.label),
    },
    createdAt: now,
    updatedAt: now,
  }
}

export const WORKFLOW_PROMPT_GUIDANCE_TEXT = [
  '## 可视化工作流编排（DSH Sora Workflow）',
  '你拥有 `list_workflows`、`create_workflow`、`suggest_workflow` 与 `revoke_workflow_suggestion` 工具。',
  '默认保守策略：',
  '1. 如果任务可以在单轮对话内直接完成（例如单文件问答、小改动、查日志），请直接执行，不要主动建议工作流。',
  '2. 仅当任务明显包含多阶段串/并行协作、需要隔离 Worktree 编码 + 独立审查打回、或需要人工审批门禁（HITL）时，才调用 `list_workflows` / `create_workflow` 并通过 `suggest_workflow` 在当前会话生成待确认建议卡。',
  '3. 严禁私自启动工作流；必须由用户在建议卡上点击「立即启动」后才执行。',
  '4. 调用 `create_workflow` 必须严格使用 JSON 结构（format: 2，不要手写 YAML 或像素坐标）；若校验返回错误码，请根据错误码自愈重试。',
].join('\n')

/**
 * Create the 4 native tool definitions for `@dsh-sora/dsh-workflow`.
 */
export function createWorkflowToolDefinitions(deps: WorkflowToolsDeps): readonly DshToolDefinitionLike[] {
  const listWorkflowsTool: DshToolDefinitionLike = {
    name: 'list_workflows',
    description: '列出当前所有内置及用户保存的可视化工作流模板摘要（ID、名称、节点数、并行上限与简介）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: GENERIC_JSON_OUTPUT_SCHEMA,
      render: renderJsonOutput,
    },
    isConcurrencySafe: () => true,
    async execute() {
      const templates = deps.store.listTemplates()
      return {
        ok: true,
        count: templates.length,
        workflows: templates.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description ?? '',
          builtin: Boolean(t.builtin),
          nodeCount: t.nodes.length,
          edgeCount: t.edges.length,
          limits: t.limits,
        })),
      }
    },
  }

  const createWorkflowTool: DshToolDefinitionLike = {
    name: 'create_workflow',
    description:
      '使用强类型 JSON Schema（format: 2，零像素坐标）校验并创建一个工作流定义。若校验失败会返回精确错误码以供自愈修正；keep: true 时同时持久化保存到模板库。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['workflow'],
      properties: {
        workflow: WORKFLOW_DEFINITION_JSON_SCHEMA,
        keep: {
          type: 'boolean',
          description: 'When true, persist the validated workflow into the template library; otherwise keep as validated draft.',
        },
      },
    },
    output: {
      schema: GENERIC_JSON_OUTPUT_SCHEMA,
      render: renderJsonOutput,
    },
    async execute(rawArgs) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
        workflow?: Record<string, unknown>
        keep?: boolean
      }
      const candidate = args.workflow
        ? { ...args.workflow, format: args.workflow.format ?? WORKFLOW_DSL_FORMAT }
        : args.workflow
      const validation = validateWorkflowDefinition(candidate)
      if (!validation.ok || !validation.normalized) {
        return {
          ok: false,
          error: 'VALIDATION_FAILED',
          issues: validation.issues,
          hint: '请根据 issues 中的 layer/code 修复后重新调用 create_workflow。',
        }
      }

      const def = validation.normalized
      let saved = false
      if (args.keep === true) {
        deps.store.saveTemplate({ ...def, builtin: false })
        saved = true
        deps.onSuggestionChanged?.()
      }

      return {
        ok: true,
        saved,
        workflow: def,
        yaml: serializeWorkflowToYaml(def),
        topoOrder: validation.topoOrder,
      }
    },
  }

  const suggestWorkflowTool: DshToolDefinitionLike = {
    name: 'suggest_workflow',
    description:
      '在当前会话中向用户展示一张结构化「工作流建议卡」（自动作废同会话旧的未启动建议卡，绝不私自启动）。可传入已有 workflowId 或完整 workflow JSON 定义。无需传 sessionId，系统自动绑定当前会话。',
    parameters: {
      type: 'object',
      additionalProperties: true,
      required: ['task'],
      properties: {
        workflowId: { type: 'string', description: 'Existing template id from list_workflows.' },
        workflow: WORKFLOW_DEFINITION_JSON_SCHEMA,
        title: { type: 'string', description: 'Card heading shown to the user.' },
        rationale: { type: 'string', description: 'Why a multi-stage workflow fits this task.' },
        task: { type: 'string', description: 'Concrete task prompt that will feed {{task}} when the user clicks Start.' },
        keep: { type: 'boolean', description: 'Whether the user is also recommended to save this custom workflow.' },
      },
    },
    output: {
      schema: GENERIC_JSON_OUTPUT_SCHEMA,
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
        workflowId?: string
        workflow?: Record<string, unknown>
        title?: string
        rationale?: string
        task?: string
        keep?: boolean
        sessionId?: string
      }

      // CRITICAL: Fail-closed caller session binding — `suggest_workflow` MUST run
      // inside a real calling agent (`exec.agent.id` / `exec.agent.session.id`).
      // NEVER fall back to model-supplied `args.sessionId` or `'default'`.
      const callerSessionId =
        (typeof exec?.agent?.id === 'string' && exec.agent.id.trim()) ||
        (typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id.trim()) ||
        ''
      if (!callerSessionId) {
        return {
          ok: false,
          error: 'CALLER_SESSION_REQUIRED',
          message: 'suggest_workflow 必须在真实会话上下文（exec.agent）中调用，禁止使用外部传入的 sessionId。',
        }
      }
      const sessionId = callerSessionId

      let def: WorkflowDefinition | undefined
      if (args.workflow) {
        const validation = validateWorkflowDefinition({
          ...args.workflow,
          format: args.workflow.format ?? WORKFLOW_DSL_FORMAT,
        })
        if (!validation.ok || !validation.normalized) {
          return {
            ok: false,
            error: 'VALIDATION_FAILED',
            issues: validation.issues,
            hint: '请先修复 issues 中的错误码后重新调用 suggest_workflow。',
          }
        }
        def = validation.normalized
      } else if (typeof args.workflowId === 'string' && args.workflowId.trim()) {
        def = deps.store.getTemplate(args.workflowId.trim())
        if (!def) {
          return {
            ok: false,
            error: 'WORKFLOW_NOT_FOUND',
            message: `未找到模板 '${args.workflowId}'，请先调用 list_workflows 查看可用模板。`,
          }
        }
      } else {
        return {
          ok: false,
          error: 'MISSING_WORKFLOW',
          message: '必须提供 workflowId 或 workflow 定义之一。',
        }
      }

      const task = typeof args.task === 'string' ? args.task.trim() : ''
      if (!task) {
        return { ok: false, error: 'EMPTY_TASK', message: 'task 不能为空。' }
      }

      // Auto-revoke any older unstarted pending suggestion in the same session!
      const revokedCount = deps.store.revokePendingSuggestionsForSession(sessionId)
      const suggestion = buildWorkflowSuggestionRecord({
        sessionId,
        title: typeof args.title === 'string' && args.title.trim() ? args.title : def.name,
        rationale: typeof args.rationale === 'string' && args.rationale.trim()
          ? args.rationale
          : def.description || '多阶段编排建议',
        task,
        definition: def,
        keep: Boolean(args.keep),
      })
      deps.store.saveSuggestion(suggestion)
      deps.onSuggestionChanged?.()

      return {
        ok: true,
        suggestionId: suggestion.id,
        sessionId,
        title: suggestion.title,
        nodeCount: def.nodes.length,
        revokedPreviousCount: revokedCount,
        status: suggestion.status,
        note: '工作流建议卡已呈现在当前会话中，等待用户确认点击「立即启动」或在画布中微调，切勿自动执行。',
      }
    },
  }

  const revokeSuggestionTool: DshToolDefinitionLike = {
    name: 'revoke_workflow_suggestion',
    description: '撤回/作废当前会话中尚未启动的工作流建议卡。',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        suggestionId: { type: 'string', description: 'Specific suggestion id to revoke; omit to revoke all pending in session.' },
      },
    },
    output: {
      schema: GENERIC_JSON_OUTPUT_SCHEMA,
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
        suggestionId?: string
        sessionId?: string
      }
      const callerSessionId =
        (typeof exec?.agent?.id === 'string' && exec.agent.id.trim()) ||
        (typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id.trim()) ||
        ''
      if (!callerSessionId) {
        return {
          ok: false,
          error: 'CALLER_SESSION_REQUIRED',
          message: 'revoke_workflow_suggestion 必须在真实会话上下文（exec.agent）中调用。',
        }
      }

      if (typeof args.suggestionId === 'string' && args.suggestionId.trim()) {
        const existing = deps.store.getSuggestion(args.suggestionId.trim())
        if (!existing) {
          return { ok: false, error: 'SUGGESTION_NOT_FOUND', message: `未找到建议卡 '${args.suggestionId}'。` }
        }
        if (existing.sessionId !== callerSessionId) {
          return {
            ok: false,
            error: 'CROSS_SESSION_FORBIDDEN',
            message: '禁止跨会话撤回其他会话的工作流建议卡。',
          }
        }
        if (existing.status === 'pending') {
          deps.store.saveSuggestion({
            ...existing,
            status: 'revoked',
            updatedAt: new Date().toISOString(),
          })
          deps.onSuggestionChanged?.()
          return { ok: true, revokedCount: 1, suggestionId: existing.id }
        }
        return {
          ok: false,
          error: 'SUGGESTION_NOT_PENDING',
          revokedCount: 0,
          suggestionId: existing.id,
          status: existing.status,
        }
      }

      const revokedCount = deps.store.revokePendingSuggestionsForSession(callerSessionId)
      if (revokedCount > 0) deps.onSuggestionChanged?.()
      return { ok: true, revokedCount, sessionId: callerSessionId }
    },
  }

  return [listWorkflowsTool, createWorkflowTool, suggestWorkflowTool, revokeSuggestionTool]
}

export function registerWorkflowTools(
  tools: DshToolsRegistryLike,
  deps: WorkflowToolsDeps,
): () => void {
  const disposers: Array<() => void> = []
  for (const def of createWorkflowToolDefinitions(deps)) {
    try {
      const off = tools.register(def)
      if (typeof off === 'function') disposers.push(off)
    } catch {
      // Avoid crashing host if another plugin already registered the same tool name
    }
  }
  return () => {
    for (const d of disposers.reverse()) {
      try { d() } catch { /* ignore */ }
    }
  }
}

export function registerWorkflowSystemPrompt(
  systemPrompt: DshSystemPromptLike,
  store: WorkflowStore,
): () => void {
  try {
    return systemPrompt.section({
      name: 'dsh-sora:workflow-guidance',
      order: 2610,
      interpolate: false,
      text: () => (store.getSettings().autoSuggestInChat ? WORKFLOW_PROMPT_GUIDANCE_TEXT : ''),
    })
  } catch {
    return () => {}
  }
}

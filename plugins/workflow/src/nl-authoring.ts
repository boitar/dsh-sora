/**
 * Natural-language workflow authoring & incremental canvas patching engine
 * (`mode: 'generate' | 'patch'`) with up to 2 deterministic self-healing
 * validation repair rounds.
 *
 * Calls upstream `ctx.llm` so every outbound prompt & inbound completion
 * automatically passes through `@dsh-sora/dsh-privacy-mask`.
 *
 * @module @dsh-sora/dsh-workflow/nl-authoring
 */

import {
  WORKFLOW_DSL_FORMAT,
  type WorkflowDefinition,
  type WorkflowValidationIssue,
} from './schema.ts'
import { validateWorkflowDefinition } from './validator.ts'
import { serializeWorkflowToYaml } from './yaml.ts'

export interface WorkflowLlmStreamChunkLike {
  readonly type?: string
  readonly text?: string
  readonly delta?: string
  readonly message?: string
  readonly error?: string | { readonly message?: string; readonly code?: string }
  readonly failure?: { readonly message?: string; readonly code?: string }
  readonly reason?: {
    readonly kind?: string
    readonly failure?: { readonly message?: string; readonly code?: string }
  }
}

export interface WorkflowLlmServiceLike {
  listProviders?(): readonly {
    readonly id: string
    readonly name?: string
    readonly models?: readonly (string | { readonly id: string })[]
  }[]
  listModels?(provider: string): Promise<readonly { readonly id: string; readonly provider?: string }[]>
  stream?(
    options: Record<string, unknown>,
  ): AsyncIterable<WorkflowLlmStreamChunkLike>
  generate?(options: Record<string, unknown>): Promise<{ readonly text?: string; readonly content?: string }>
  complete?(options: Record<string, unknown>): Promise<{ readonly text?: string; readonly content?: string }>
}

export interface AgentDefaultModelLike {
  currentSelection?(): { readonly provider?: string; readonly model?: string } | undefined
}

export interface ModelResolverContextLike {
  readonly getAgentDefaultModel?: () => AgentDefaultModelLike | undefined
  readonly getSessionModel?: (sessionId: string) => { readonly provider?: string; readonly model?: string } | undefined
}

export interface AiAuthorRequest {
  readonly mode: 'generate' | 'patch'
  readonly instruction: string
  readonly currentDefinition?: WorkflowDefinition
  readonly sessionId?: string
  readonly provider?: string
  readonly model?: string
  readonly maxRepairRounds?: number
  readonly modelContext?: ModelResolverContextLike
}

export interface ResolvedModelRoute {
  readonly provider: string
  readonly model: string
}

/**
 * Resolve a complete, valid `(provider, model)` pair strictly compatible with
 * real DSH v0.2.2-rc.5 `LlmRuntime` (where `listProviders()` omits `.models`
 * and models are fetched via `await llm.listModels(providerId)`):
 *   1. Explicit `(provider, model)` in request;
 *   2. Active session's recorded/current model selection;
 *   3. Host `ctx.agentDefaultModel.currentSelection()`;
 *   4. Async `ctx.llm.listModels(provider.id)` across `ctx.llm.listProviders()`;
 *   5. Legacy `.models` fallback on provider entry (minimal test doubles).
 */
export async function resolveLlmModelRoute(
  llm: WorkflowLlmServiceLike,
  req: Pick<AiAuthorRequest, 'provider' | 'model' | 'sessionId' | 'modelContext'>,
): Promise<ResolvedModelRoute | null> {
  const cleanPair = (
    p: unknown,
    m: unknown,
  ): ResolvedModelRoute | null => {
    const provider = typeof p === 'string' ? p.trim() : ''
    const model = typeof m === 'string' ? m.trim() : ''
    return provider && model ? { provider, model } : null
  }

  // 1. Explicit request override
  const explicit = cleanPair(req.provider, req.model)
  if (explicit) return explicit

  // 2. Active session model selection (if sessionId provided)
  if (req.sessionId && typeof req.modelContext?.getSessionModel === 'function') {
    try {
      const fromSession = req.modelContext.getSessionModel(req.sessionId)
      const pair = cleanPair(fromSession?.provider, fromSession?.model)
      if (pair) return pair
    } catch { /* ignore */ }
  }

  // 3. Host `ctx.agentDefaultModel.currentSelection()`
  try {
    const defSel = req.modelContext?.getAgentDefaultModel?.()?.currentSelection?.()
    const pair = cleanPair(defSel?.provider, defSel?.model)
    if (pair) return pair
  } catch { /* ignore */ }

  // 4. Real upstream `llm.listProviders()` + async `await llm.listModels(provider.id)`
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  if (Array.isArray(providers)) {
    if (typeof llm.listModels === 'function') {
      for (const p of providers) {
        if (!p || typeof p.id !== 'string' || !p.id.trim()) continue
        try {
          const models = await llm.listModels(p.id)
          if (Array.isArray(models)) {
            const first = models.find((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
            if (first) {
              return { provider: p.id.trim(), model: first.id.trim() }
            }
          }
        } catch {
          // Try next registered provider
        }
      }
    }

    // 5. Fallback for non-standard provider descriptors embedding `.models`
    for (const p of providers) {
      if (!p || typeof p.id !== 'string' || !p.id.trim()) continue
      if (Array.isArray(p.models) && p.models.length > 0) {
        const first = p.models[0]
        const modelId = typeof first === 'string' ? first : first?.id
        const pair = cleanPair(p.id, modelId)
        if (pair) return pair
      }
    }
  }

  return null
}

export interface AiAuthorTraceEntry {
  readonly attempt: number
  readonly ok: boolean
  readonly summary?: string
  readonly issues: readonly WorkflowValidationIssue[]
  readonly error?: string
}

export interface AiAuthorResult {
  readonly ok: boolean
  readonly mode: 'generate' | 'patch'
  readonly definition?: WorkflowDefinition
  readonly yaml?: string
  readonly summary: string
  readonly healed: boolean
  readonly attempts: number
  readonly trace: readonly AiAuthorTraceEntry[]
  readonly issues?: readonly WorkflowValidationIssue[]
  readonly error?: string
}

const MAX_REPAIR_ROUNDS_DEFAULT = 2

const SYSTEM_PROMPT = [
  '你是 DSH Sora 可视化工作流编排引擎（format: 2）的专业架构师。',
  '请严格仅输出一个 JSON 对象，不要附加解释或多余文本，格式如下：',
  '{',
  '  "summary": "一句话中文变更摘要",',
  '  "workflow": {',
  '    "format": 2,',
  '    "id": "wf-xxx",',
  '    "name": "工作流名称",',
  '    "description": "简短中文说明",',
  '    "limits": { "parallel": 2, "sendBack": 2, "maxRounds": 12 },',
  '    "nodes": [',
  '      { "id": "step_1", "label": "步骤名称", "kind": "agent", "role": "角色", "mode": "read-only", "worktree": false, "prompt": "..." }',
  '    ],',
  '    "edges": [',
  '      { "from": "step_1", "to": "step_2", "kind": "forward" },',
  '      { "from": "step_3", "to": "step_2", "kind": "send-back", "label": "整改打回", "limit": 2 }',
  '    ]',
  '  }',
  '}',
  '必须遵守的硬性规则：',
  '1. format 必须为 2，绝不输出 x/y 像素坐标；',
  '2. 节点 kind 仅允许 "agent" 或 "gate"；mode 仅允许 "read-only" | "workspace-write" | "approval" | "gate"（严禁 full-access 或任何提权模式）；',
  '3. gate 节点与 read-only 节点严禁设置 worktree: true；',
  '4. forward 前向边必须无环（DAG）；',
  '5. 所有 send-back 边必须指向前向拓扑上游节点，且必须提供整数 limit（1..5）；',
  '6. limits 范围：parallel 1..4，sendBack 1..5，maxRounds 1..30；',
  '7. branch 字段如填写必须是合法 Git 分支名或含 {{run.shortId}} 占位符的合法模板。',
].join('\n')

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed

  // Try direct parse first
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* fall through to balanced brace scan */ }

  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch { /* ignore */ }
  }
  return null
}

function extractStreamChunkError(chunk: WorkflowLlmStreamChunkLike | undefined): string | null {
  if (!chunk || typeof chunk !== 'object') return null
  if (chunk.type === 'error') {
    if (typeof chunk.error === 'string' && chunk.error.trim()) return chunk.error.trim()
    if (chunk.error && typeof chunk.error === 'object' && typeof chunk.error.message === 'string' && chunk.error.message.trim()) {
      return chunk.error.message.trim()
    }
    if (chunk.failure && typeof chunk.failure.message === 'string' && chunk.failure.message.trim()) {
      return chunk.failure.message.trim()
    }
    if (typeof chunk.message === 'string' && chunk.message.trim()) return chunk.message.trim()
    return 'LLM stream returned error chunk'
  }
  if (chunk.type === 'finish' && chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
    const detail = chunk.reason.failure?.message?.trim()
    return detail || `LLM stream finished with ${chunk.reason.kind}`
  }
  return null
}

async function callLlmOnce(
  llm: WorkflowLlmServiceLike,
  messages: readonly { readonly role: 'user'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }[],
  route: ResolvedModelRoute | null,
  sessionId?: string,
): Promise<string> {
  if (typeof llm.stream === 'function' && (!route || !route.provider || !route.model)) {
    throw new Error('未能解析到有效的模型路由（provider/model），请先在设置中配置默认模型后再使用 AI 编排。')
  }

  const reqOpts: Record<string, unknown> = {
    ...(route ? { provider: route.provider, model: route.model } : {}),
    ...(sessionId ? { sessionId } : {}),
    purpose: 'workflow-ai-author',
    system: SYSTEM_PROMPT,
    messages,
  }

  let output = ''
  if (typeof llm.stream === 'function') {
    for await (const chunk of llm.stream(reqOpts)) {
      const errMsg = extractStreamChunkError(chunk)
      if (errMsg !== null) {
        throw new Error(errMsg)
      }
      // Do not mix reasoning/thinking tokens into the structured JSON output buffer
      if (chunk?.type === 'reasoning-delta') continue
      if (typeof chunk?.text === 'string') output += chunk.text
      else if (typeof chunk?.delta === 'string') output += chunk.delta
    }
    return output
  }
  if (typeof llm.generate === 'function') {
    const res = await llm.generate(reqOpts)
    return res?.text ?? res?.content ?? ''
  }
  if (typeof llm.complete === 'function') {
    const res = await llm.complete(reqOpts)
    return res?.text ?? res?.content ?? ''
  }
  throw new Error('当前模型服务不支持文本生成接口。')
}

function buildInitialUserPrompt(req: AiAuthorRequest): string {
  if (req.mode === 'patch' && req.currentDefinition) {
    return [
      '请基于以下现有工作流 JSON，按用户指令进行增量改图（保留未被要求删除的节点与合理连线）：',
      '',
      '现有工作流：',
      JSON.stringify(req.currentDefinition, null, 2),
      '',
      `用户改图指令：${req.instruction}`,
    ].join('\n')
  }
  return [
    '请根据以下自然语言需求，从零设计一个安全、结构清晰的工作流（format: 2，零像素坐标）：',
    '',
    `用户需求：${req.instruction}`,
  ].join('\n')
}

function buildRepairUserPrompt(
  initialPrompt: string,
  previousOutput: string,
  issues: readonly WorkflowValidationIssue[],
  parseError?: string,
): string {
  const clippedDraft = previousOutput.trim().slice(0, 6000)
  if (parseError) {
    return [
      initialPrompt,
      '',
      '上一轮草稿输出：',
      clippedDraft || '(空输出)',
      '',
      `上一轮输出无法解析为合法 JSON（${parseError}）。`,
      '请仅返回一个合法 JSON 对象，包含 "summary" 与 "workflow"（format: 2）。',
    ].join('\n')
  }
  const lines = issues.map(
    (it, idx) => `${idx + 1}. [Layer ${it.layer} / ${it.code}] ${it.path ? `(${it.path}) ` : ''}${it.message}`,
  )
  return [
    initialPrompt,
    '',
    '上一轮草稿输出（未通过校验）：',
    clippedDraft,
    '',
    '上一轮生成的工作流未通过 5 重确定性校验器，请严格修复以下全部错误后重新输出完整 JSON：',
    ...lines,
    '',
    '注意：仅返回修复后的完整 JSON 对象（包含 summary 与 workflow），不要解释。',
  ].join('\n')
}

/**
 * Generate or incrementally patch a workflow via `ctx.llm`, running up to
 * `maxRepairRounds` (default 2) deterministic validation self-healing retries.
 */
export async function authorWorkflowWithLlm(
  llm: WorkflowLlmServiceLike | undefined,
  req: AiAuthorRequest,
): Promise<AiAuthorResult> {
  const instruction = typeof req.instruction === 'string' ? req.instruction.trim() : ''
  if (!instruction) {
    return {
      ok: false,
      mode: req.mode,
      summary: '',
      healed: false,
      attempts: 0,
      trace: [],
      error: '请输入自然语言编排需求。',
    }
  }
  if (!llm) {
    return {
      ok: false,
      mode: req.mode,
      summary: '',
      healed: false,
      attempts: 0,
      trace: [],
      error: '当前未检测到可用模型服务，请先在设置中配置模型或手动编排画布。',
    }
  }

  const maxRepairRounds =
    typeof req.maxRepairRounds === 'number' && Number.isInteger(req.maxRepairRounds) && req.maxRepairRounds >= 0
      ? Math.min(2, req.maxRepairRounds)
      : MAX_REPAIR_ROUNDS_DEFAULT
  const maxAttempts = 1 + maxRepairRounds

  const initialPrompt = buildInitialUserPrompt(req)
  // Always keep repair prompts inside a clean single `user` turn (RequestUserInput) so
  // upstream `@deepseek-ai/dsh-llm-pi-ai` `toPiAssistant()` never crashes on synthetic
  // assistant turns lacking adapter `source` / `replayState` across any provider.
  let currentPrompt = initialPrompt

  const resolvedRoute = await resolveLlmModelRoute(llm, req)

  const trace: AiAuthorTraceEntry[] = []
  let lastIssues: readonly WorkflowValidationIssue[] = []
  let lastError: string | undefined

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let rawText = ''
    try {
      rawText = await callLlmOnce(
        llm,
        [{ role: 'user', content: [{ type: 'text', text: currentPrompt }] }],
        resolvedRoute,
        req.sessionId,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      trace.push({ attempt, ok: false, issues: [], error: msg })
      return {
        ok: false,
        mode: req.mode,
        summary: '',
        healed: false,
        attempts: attempt,
        trace,
        error: `调用模型编排失败：${msg}`,
      }
    }

    const parsed = extractJsonObject(rawText)
    if (!parsed) {
      lastError = '模型输出不是合法 JSON 对象'
      trace.push({ attempt, ok: false, issues: [], error: lastError })
      if (attempt < maxAttempts) {
        currentPrompt = buildRepairUserPrompt(initialPrompt, rawText, [], lastError)
      }
      continue
    }

    const candidateWorkflow =
      parsed.workflow && typeof parsed.workflow === 'object' && !Array.isArray(parsed.workflow)
        ? (parsed.workflow as Record<string, unknown>)
        : parsed
    const summary =
      typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim().slice(0, 240)
        : req.mode === 'patch'
          ? '已按指令完成增量改图'
          : '已根据自然语言生成工作流'

    // Ensure format defaults to 2 only if already numeric 2; otherwise validator flags INVALID_FORMAT
    const validation = validateWorkflowDefinition({
      ...candidateWorkflow,
      format: candidateWorkflow.format ?? WORKFLOW_DSL_FORMAT,
    })

    if (validation.ok && validation.normalized) {
      trace.push({ attempt, ok: true, summary, issues: [] })
      const yaml = serializeWorkflowToYaml(validation.normalized)
      return {
        ok: true,
        mode: req.mode,
        definition: validation.normalized,
        yaml,
        summary,
        healed: attempt > 1,
        attempts: attempt,
        trace,
      }
    }

    lastIssues = validation.issues
    lastError = validation.issues.map((i) => `${i.code}: ${i.message}`).join('; ')
    trace.push({ attempt, ok: false, summary, issues: validation.issues, error: lastError })

    if (attempt < maxAttempts) {
      currentPrompt = buildRepairUserPrompt(initialPrompt, rawText, validation.issues)
    }
  }

  return {
    ok: false,
    mode: req.mode,
    summary: '',
    healed: false,
    attempts: trace.length,
    trace,
    issues: lastIssues,
    error: lastError || '工作流生成未通过 5 重校验，请调整描述后重试。',
  }
}

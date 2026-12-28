/**
 * Complete bilingual (zh-CN + en-US) copy dictionary for `@dsh-sora/dsh-workflow`.
 *
 * Strictly zero bare JSX text literals in UI components: every visible string,
 * tooltip, badge, and aria-label resolves through `t(locale, key, params)`.
 * Chinese copy uses clear, approachable phrasing for developers unfamiliar with
 * English workflow jargon.
 *
 * Strictly zero `node:*` imports.
 *
 * @module @dsh-sora/dsh-workflow/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const WORKFLOW_MESSAGES = {
  zh: {
    'nav.panelTitle': '工作流',
    'nav.panelDesc': '可视化编排多步骤自动化任务、审批门禁与隔离分支执行',
    'cmd.workflow.label': '工作流',
    'cmd.workflow.desc': '选择一个工作流模板并在当前工作区发起执行',
    'cmd.workflow.searchPlaceholder': '搜索工作流模板…',
    'cmd.workflow.empty': '暂无可用工作流模板',
    'cmd.workflow.noResults': '没有匹配的工作流模板',
    'cmd.workflow.openStudio': '打开工作流可视化画布',

    'header.templateSelect': '切换工作流模板',
    'header.renamePlaceholder': '输入工作流名称',
    'header.modeEdit': '编排模式',
    'header.modeRun': '运行态',
    'header.parallelLabel': '并发上限',
    'header.parallelValue': '{count} 并发',
    'header.yamlBtn': 'YAML / JSON',
    'header.runBtn': '启动试跑',
    'header.runningBtn': '启动中…',
    'header.saveBtn': '保存模板',
    'header.savedToast': '工作流模板已保存',

    'toolbar.addAgent': '+ Agent 步骤',
    'toolbar.addGate': '+ 审批门禁',
    'toolbar.addParallel': '+ 并行支路',
    'toolbar.autoLayout': '自动排版',
    'toolbar.undo': '撤销',
    'toolbar.redo': '重做',
    'toolbar.newBlank': '新建空白',
    'toolbar.saveCopy': '另存副本',

    'ai.badge': 'AI 编排',
    'ai.placeholder': '用自然语言描述流程，例如「在编码后增加安全审查和最多 2 次打回」…',
    'ai.patchBtn': '增量改图',
    'ai.generateBtn': '从零生成',
    'ai.working': '正在编排并校验…',
    'ai.chip1': '增加安全审查与打回',
    'ai.chip2': '拆成 3 路并行只读审计',
    'ai.chip3': '编码前加人工方案门禁',
    'ai.receiptPrefix': 'AI 变更回执：',
    'ai.healedBadge': '已自动修复校验问题（第 {attempts} 轮通过）',
    'ai.viewYaml': '查看 YAML',
    'ai.undoChange': '撤销这次修改',

    'canvas.hint': '拖拽节点自动吸附 6px 网格；从右侧圆点拖向左侧节点可连线，反向连线自动转为琥珀虚线受控打回边。',
    'canvas.empty': '画布为空，点击上方「+ Agent 步骤」或用 AI 编排快速生成。',
    'canvas.portOut': '拖出连线',
    'canvas.portIn': '连线目标',
    'canvas.sendBackBadge': '≤{limit}次',
    'canvas.sendBackUsedBadge': '{used}/{limit}次',
    'canvas.worktreeBadge': '隔离工作树',
    'canvas.focusGitTitle': '点击在右侧 Git 工作台查看此隔离工作树',

    'node.kind.agent': '执行步骤',
    'node.kind.gate': '人工门禁',
    'node.mode.read-only': '只读分析',
    'node.mode.workspace-write': '可写代码',
    'node.mode.approval': '需审批',
    'node.mode.gate': '审批拦截',

    'status.pending': '待执行',
    'status.queued': '并发排队中',
    'status.running': '执行中',
    'status.waiting_approval': '待人工审批',
    'status.paused_interrupted': '断点已暂停',
    'status.completed': '已完成',
    'status.failed': '执行失败',
    'status.aborted': '已中止',

    'inspector.title': '节点属性检查器',
    'inspector.edgeTitle': '连线属性',
    'inspector.selectHint': '点击画布中的节点或连线即可编辑属性与提示词模板。',
    'inspector.label': '节点标题',
    'inspector.kind': '节点类型',
    'inspector.role': '执行角色',
    'inspector.rolePlaceholder': '如：安全审查员、实现工程师',
    'inspector.model': '指定模型（可选）',
    'inspector.modelPlaceholder': '留空则继承默认模型',
    'inspector.mode': '权限边界',
    'inspector.worktree': '开启隔离工作树（Worktree）',
    'inspector.worktreeBlocked': '只读步骤与人工门禁禁止开启工作树（权限只缩不扩）',
    'inspector.branch': '隔离分支模板',
    'inspector.branchPlaceholder': 'wf/{{run.shortId}}/step',
    'inspector.prompt': '提示词模板',
    'inspector.insertVar': '一键插入变量：',
    'inspector.edgesOut': '出发连线',
    'inspector.deleteNode': '删除此节点',
    'inspector.edgeFromTo': '方向：{from} → {to}',
    'inspector.edgeKind': '连线类型',
    'inspector.edgeKind.forward': '前向依赖边',
    'inspector.edgeKind.send-back': '受控打回边（虚线）',
    'inspector.edgeLimit': '最大打回次数（1–5）',
    'inspector.edgeLabel': '连线标签',
    'inspector.deleteEdge': '删除连线',

    'run.panelTitle': '运行状态与控制',
    'run.taskLabel': '本次任务说明',
    'run.taskPlaceholder': '输入要交给工作流执行的完整任务需求…',
    'run.cwdLabel': '当前工作区',
    'run.cwdMissing': '请先打开一个本地工作区会话后再启动工作流',
    'run.noRuns': '尚未启动过工作流运行记录。点击右上角「启动试跑」开始。',
    'run.selectRun': '切换运行记录',
    'run.resumeBtn': '从断点继续',
    'run.abortBtn': '中止运行',
    'run.roundInfo': '打回轮次 {used}/{max}',
    'run.eventsTitle': '执行轨迹',
    'run.openWorktree': '右侧看 Diff',
    'run.triggerSendBack': '模拟打回',

    'yaml.modalTitle': '声明式定义（format: 2 · 零坐标）',
    'yaml.tabYaml': 'YAML 视图',
    'yaml.tabJson': 'JSON 视图',
    'yaml.copyBtn': '复制内容',
    'yaml.copied': '已复制到剪贴板',
    'yaml.importBtn': '校验并导入画布',
    'yaml.closeBtn': '关闭',
    'yaml.validationOk': '5 重确定性校验全部通过',

    'card.suggestion.badge': '工作流建议',
    'card.suggestion.guardrails': '安全护栏：并行 ≤{parallel} · 打回 ≤{sendBack} 次 · 总轮次 ≤{maxRounds}',
    'card.suggestion.worktrees': '隔离工作树节点：{nodes}',
    'card.suggestion.gates': '人工门禁节点：{nodes}',
    'card.suggestion.traceToggle': '展开工具与校验轨迹（{count}）',
    'card.suggestion.traceHide': '收起校验轨迹',
    'card.suggestion.yamlToggle': '查看声明式 YAML（format: 2）',
    'card.suggestion.yamlHide': '收起 YAML',
    'card.suggestion.startNow': '立即启动',
    'card.suggestion.saveTemplate': '保存到模板库',
    'card.suggestion.editInCanvas': '在画布中微调',
    'card.suggestion.cancel': '取消',
    'card.suggestion.savedNotice': '已保存到模板库',

    'card.run.badge': '工作流运行中',
    'card.run.openCanvas': '打开完整画布',
    'card.run.stepCount': '{done}/{total} 步完成',

    'hitl.badge': '工作流人工审批接管',
    'hitl.kind.gate': '人工门禁',
    'hitl.kind.tool_approval': '高危工具审批',
    'hitl.kind.circuit_breaker': '打回超限熔断',
    'hitl.feedbackPlaceholder': '可选：填写审批备注或退回修改意见…',
    'hitl.approve': '批准继续',
    'hitl.sendBack': '附意见退回修改',
    'hitl.viewDiff': '右侧看 Diff',
    'hitl.abort': '中止工作流',

    'settings.autoSuggest.title': '对话自动建议工作流',
    'settings.autoSuggest.desc': '开启后，当你在对话中提出明显的多阶段、并行审查或需要审批门禁的任务时，助手会保守地生成待确认建议卡（绝不私自启动）。',
    'settings.autoSuggest.on': '已开启',
    'settings.autoSuggest.off': '已关闭',

    'error.prefix': '操作失败：{msg}',
  },
  en: {
    'nav.panelTitle': 'Workflows',
    'nav.panelDesc': 'Visual durable multi-step workflows, approval gates, and isolated worktrees',
    'cmd.workflow.label': 'Workflow',
    'cmd.workflow.desc': 'Pick a workflow template and start it in the active workspace',
    'cmd.workflow.searchPlaceholder': 'Search workflow templates…',
    'cmd.workflow.empty': 'No workflow templates available',
    'cmd.workflow.noResults': 'No matching workflow templates',
    'cmd.workflow.openStudio': 'Open Visual Workflow Canvas',

    'header.templateSelect': 'Switch workflow template',
    'header.renamePlaceholder': 'Workflow name',
    'header.modeEdit': 'Author',
    'header.modeRun': 'Runtime',
    'header.parallelLabel': 'Concurrency',
    'header.parallelValue': '{count}x parallel',
    'header.yamlBtn': 'YAML / JSON',
    'header.runBtn': 'Run',
    'header.runningBtn': 'Starting…',
    'header.saveBtn': 'Save Template',
    'header.savedToast': 'Workflow template saved',

    'toolbar.addAgent': '+ Agent Step',
    'toolbar.addGate': '+ Approval Gate',
    'toolbar.addParallel': '+ Parallel Branch',
    'toolbar.autoLayout': 'Auto Layout',
    'toolbar.undo': 'Undo',
    'toolbar.redo': 'Redo',
    'toolbar.newBlank': 'New Blank',
    'toolbar.saveCopy': 'Save Copy',

    'ai.badge': 'AI Author',
    'ai.placeholder': 'Describe edits in plain language, e.g. "Add security review with max 2 send-backs"…',
    'ai.patchBtn': 'Patch Graph',
    'ai.generateBtn': 'Generate New',
    'ai.working': 'Authoring & validating…',
    'ai.chip1': 'Add security review + send-back',
    'ai.chip2': 'Split into 3 parallel read-only audits',
    'ai.chip3': 'Insert plan approval gate before coding',
    'ai.receiptPrefix': 'AI Change Receipt: ',
    'ai.healedBadge': 'Auto-healed validation (passed on attempt {attempts})',
    'ai.viewYaml': 'View YAML',
    'ai.undoChange': 'Undo This Edit',

    'canvas.hint': 'Drag nodes with 6px grid snap; drag from right port to another node to connect. Reverse links automatically become dashed amber send-back edges.',
    'canvas.empty': 'Canvas is empty. Click "+ Agent Step" or use AI Author to generate a graph.',
    'canvas.portOut': 'Drag to connect',
    'canvas.portIn': 'Drop target',
    'canvas.sendBackBadge': '≤{limit}x',
    'canvas.sendBackUsedBadge': '{used}/{limit}x',
    'canvas.worktreeBadge': 'Worktree',
    'canvas.focusGitTitle': 'Click to inspect this isolated worktree in the Git Workbench sidebar',

    'node.kind.agent': 'Agent Step',
    'node.kind.gate': 'Approval Gate',
    'node.mode.read-only': 'Read-only',
    'node.mode.workspace-write': 'Write',
    'node.mode.approval': 'Approval',
    'node.mode.gate': 'Gate',

    'status.pending': 'Pending',
    'status.queued': 'Queued',
    'status.running': 'Running',
    'status.waiting_approval': 'Awaiting Approval',
    'status.paused_interrupted': 'Paused (Checkpoint)',
    'status.completed': 'Completed',
    'status.failed': 'Failed',
    'status.aborted': 'Aborted',

    'inspector.title': 'Node Inspector',
    'inspector.edgeTitle': 'Edge Inspector',
    'inspector.selectHint': 'Select any node or edge on the canvas to edit its properties and prompt template.',
    'inspector.label': 'Label',
    'inspector.kind': 'Kind',
    'inspector.role': 'Role',
    'inspector.rolePlaceholder': 'e.g. Security Reviewer, Engineer',
    'inspector.model': 'Model Override (optional)',
    'inspector.modelPlaceholder': 'Inherit active default model',
    'inspector.mode': 'Permission Mode',
    'inspector.worktree': 'Use Isolated Git Worktree',
    'inspector.worktreeBlocked': 'Read-only and gate nodes cannot enable worktree (non-escalation guardrail)',
    'inspector.branch': 'Branch Template',
    'inspector.branchPlaceholder': 'wf/{{run.shortId}}/step',
    'inspector.prompt': 'Prompt Template',
    'inspector.insertVar': 'Insert variable:',
    'inspector.edgesOut': 'Outgoing Edges',
    'inspector.deleteNode': 'Delete Node',
    'inspector.edgeFromTo': 'Route: {from} → {to}',
    'inspector.edgeKind': 'Edge Kind',
    'inspector.edgeKind.forward': 'Forward Dependency',
    'inspector.edgeKind.send-back': 'Controlled Send-Back (Dashed)',
    'inspector.edgeLimit': 'Send-Back Limit (1–5)',
    'inspector.edgeLabel': 'Edge Label',
    'inspector.deleteEdge': 'Delete Edge',

    'run.panelTitle': 'Run Status & Controls',
    'run.taskLabel': 'Task Prompt',
    'run.taskPlaceholder': 'Describe the concrete task for this workflow run…',
    'run.cwdLabel': 'Active Workspace',
    'run.cwdMissing': 'Open a local workspace session first to launch a workflow',
    'run.noRuns': 'No workflow runs yet. Click "Run" above to start.',
    'run.selectRun': 'Select Run',
    'run.resumeBtn': 'Resume Checkpoint',
    'run.abortBtn': 'Abort Run',
    'run.roundInfo': 'Send-back rounds {used}/{max}',
    'run.eventsTitle': 'Execution Trace',
    'run.openWorktree': 'Inspect Diff',
    'run.triggerSendBack': 'Send Back',

    'yaml.modalTitle': 'Declarative DSL (format: 2 · zero coordinates)',
    'yaml.tabYaml': 'YAML',
    'yaml.tabJson': 'JSON',
    'yaml.copyBtn': 'Copy',
    'yaml.copied': 'Copied',
    'yaml.importBtn': 'Validate & Import',
    'yaml.closeBtn': 'Close',
    'yaml.validationOk': 'All 5 deterministic validation layers passed',

    'card.suggestion.badge': 'Workflow Suggestion',
    'card.suggestion.guardrails': 'Guardrails: parallel ≤{parallel} · send-back ≤{sendBack} · max rounds ≤{maxRounds}',
    'card.suggestion.worktrees': 'Worktree steps: {nodes}',
    'card.suggestion.gates': 'Approval gates: {nodes}',
    'card.suggestion.traceToggle': 'Show tool & validation trace ({count})',
    'card.suggestion.traceHide': 'Hide trace',
    'card.suggestion.yamlToggle': 'Show YAML (format: 2)',
    'card.suggestion.yamlHide': 'Hide YAML',
    'card.suggestion.startNow': 'Start Now',
    'card.suggestion.saveTemplate': 'Save Template',
    'card.suggestion.editInCanvas': 'Tweak in Canvas',
    'card.suggestion.cancel': 'Dismiss',
    'card.suggestion.savedNotice': 'Saved to template library',

    'card.run.badge': 'Workflow Run',
    'card.run.openCanvas': 'Open Canvas',
    'card.run.stepCount': '{done}/{total} steps done',

    'hitl.badge': 'Workflow HITL Approval',
    'hitl.kind.gate': 'Approval Gate',
    'hitl.kind.tool_approval': 'High-Risk Tool Approval',
    'hitl.kind.circuit_breaker': 'Send-Back Limit Tripped',
    'hitl.feedbackPlaceholder': 'Optional note or revision feedback…',
    'hitl.approve': 'Approve & Continue',
    'hitl.sendBack': 'Send Back with Feedback',
    'hitl.viewDiff': 'Inspect Diff',
    'hitl.abort': 'Abort Workflow',

    'settings.autoSuggest.title': 'Auto-suggest workflows in chat',
    'settings.autoSuggest.desc': 'Conservatively propose a confirmation workflow card when a request clearly needs multi-stage orchestration, parallel review, or approval gates (never auto-starts).',
    'settings.autoSuggest.on': 'Enabled',
    'settings.autoSuggest.off': 'Disabled',

    'error.prefix': 'Action failed: {msg}',
  },
} as const

export type WorkflowLocaleKey = keyof typeof WORKFLOW_MESSAGES.zh

export function resolveLocale(raw: unknown): SupportedLocale {
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase()
    if (low.startsWith('en')) return 'en'
    if (low.startsWith('zh')) return 'zh'
  }
  return 'zh'
}

export function t(
  locale: SupportedLocale,
  key: WorkflowLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = WORKFLOW_MESSAGES[locale] ?? WORKFLOW_MESSAGES.zh
  let text: string = dict[key] ?? WORKFLOW_MESSAGES.zh[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

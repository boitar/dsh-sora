/**
 * 4 built-in ready-to-use workflow templates (`format: 2`, zero coordinates)
 * for `@dsh-sora/dsh-workflow`.
 *
 * Strictly zero `node:*` imports (browser + Node 24 safe).
 *
 * @module @dsh-sora/dsh-workflow/templates
 */

import { WORKFLOW_DSL_FORMAT, type WorkflowDefinition } from './schema.ts'

export const BUILTIN_WORKFLOW_TEMPLATES: readonly WorkflowDefinition[] = [
  {
    format: WORKFLOW_DSL_FORMAT,
    id: 'wf-feature-delivery',
    name: '标准功能交付流',
    description: '只读调研 → 方案审批门禁 → 隔离编码与单测（Worktree）→ 独立安全审查（含受控打回边，限 2 次）→ 门禁终审与本地合入。',
    builtin: true,
    limits: {
      parallel: 2,
      sendBack: 2,
      maxRounds: 12,
    },
    nodes: [
      {
        id: 'research',
        label: '只读调研与方案',
        kind: 'agent',
        role: '架构调研员',
        mode: 'read-only',
        prompt: [
          '请在不修改代码的前提下调研任务：{{task}}',
          '输出：1) 受影响的模块与关键文件；2) 改动方案与风险边界；3) 验收测试计划。',
        ].join('\n'),
      },
      {
        id: 'plan_gate',
        label: '方案审批门禁',
        kind: 'gate',
        mode: 'gate',
        prompt: '请确认上游调研与实施方案，通过后进入隔离工作树编码：\n\n{{research.summary}}',
      },
      {
        id: 'implement',
        label: '隔离编码与单测',
        kind: 'agent',
        role: '实现工程师',
        mode: 'workspace-write',
        worktree: true,
        branch: 'wf/{{run.shortId}}/implement',
        prompt: [
          '请在当前隔离工作树中实现任务：{{task}}',
          '调研方案：{{research.summary}}',
          '方案审批意见：{{plan_gate.approval}}',
          '如收到审查打回意见请优先逐条修复：{{feedback}}',
          '完成后运行相关单元测试，并输出简洁的改动摘要与测试结果。',
        ].join('\n'),
      },
      {
        id: 'security_review',
        label: '独立安全审查',
        kind: 'agent',
        role: '安全审查员',
        mode: 'read-only',
        prompt: [
          '请独立审查以下实现改动与代码差异，检查权限边界、输入校验、回归风险与脱敏红线：',
          '实现摘要：{{implement.summary}}',
          'Git Diff：{{git.diff}}',
          '如发现阻断性问题，请在回复末尾输出 `[SEND_BACK: implement] 具体整改意见`；否则给出明确通过结论。',
        ].join('\n'),
      },
      {
        id: 'final_gate',
        label: '终审与本地合入',
        kind: 'gate',
        mode: 'gate',
        prompt: [
          '请复核独立安全审查结论，确认无误后批准收尾或在右侧 Git 工作台完成本地合入：',
          '实现摘要：{{implement.summary}}',
          '审查报告：{{security_review.summary}}',
        ].join('\n'),
      },
    ],
    edges: [
      { from: 'research', to: 'plan_gate', kind: 'forward' },
      { from: 'plan_gate', to: 'implement', kind: 'forward' },
      { from: 'implement', to: 'security_review', kind: 'forward' },
      { from: 'security_review', to: 'implement', kind: 'send-back', label: '安全整改打回', limit: 2 },
      { from: 'security_review', to: 'final_gate', kind: 'forward' },
    ],
  },
  {
    format: WORKFLOW_DSL_FORMAT,
    id: 'wf-bugfix',
    name: 'Bug 快速定位修复流',
    description: '根因复现 → 隔离修复与回归单测（Worktree）→ 合入审批门禁。',
    builtin: true,
    limits: {
      parallel: 2,
      sendBack: 2,
      maxRounds: 8,
    },
    nodes: [
      {
        id: 'reproduce',
        label: '根因复现定位',
        kind: 'agent',
        role: '故障排查员',
        mode: 'read-only',
        prompt: [
          '请先只读排查并复现以下问题：{{task}}',
          '明确指出根因位置、触发条件与最小修复思路。',
        ].join('\n'),
      },
      {
        id: 'fix',
        label: '隔离修复与回归单测',
        kind: 'agent',
        role: '修复工程师',
        mode: 'workspace-write',
        worktree: true,
        branch: 'wf/{{run.shortId}}/bugfix',
        prompt: [
          '请根据根因分析在隔离工作树中完成修复并补齐回归单测：{{task}}',
          '根因分析：{{reproduce.summary}}',
          '审核退回意见：{{feedback}}',
        ].join('\n'),
      },
      {
        id: 'merge_gate',
        label: '合入审批门禁',
        kind: 'gate',
        mode: 'gate',
        prompt: '请检查修复改动与回归测试结果，确认后批准合入：\n\n{{fix.summary}}',
      },
    ],
    edges: [
      { from: 'reproduce', to: 'fix', kind: 'forward' },
      { from: 'fix', to: 'merge_gate', kind: 'forward' },
      { from: 'merge_gate', to: 'fix', kind: 'send-back', label: '退回补修', limit: 2 },
    ],
  },
  {
    format: WORKFLOW_DSL_FORMAT,
    id: 'wf-parallel-review',
    name: '多视角并行审查流',
    description: '变更范围解析 → 安全边界审计 ∥ 性能并发体检 ∥ 架构兼容审查（全程只读、零 Worktree）→ 汇总审查报告。',
    builtin: true,
    limits: {
      parallel: 3,
      sendBack: 1,
      maxRounds: 8,
    },
    nodes: [
      {
        id: 'scope',
        label: '变更范围解析',
        kind: 'agent',
        role: '范围分析师',
        mode: 'read-only',
        prompt: [
          '请梳理本次待审查任务的变更范围、核心文件与调用链：{{task}}',
          'Git Diff：{{git.diff}}',
        ].join('\n'),
      },
      {
        id: 'audit_security',
        label: '安全边界审计',
        kind: 'agent',
        role: '安全审计员',
        mode: 'read-only',
        prompt: '基于变更范围聚焦鉴权、输入校验、路径边界与敏感信息防泄漏进行只读审计：\n{{scope.summary}}\n{{git.diff}}',
      },
      {
        id: 'audit_perf',
        label: '性能并发体检',
        kind: 'agent',
        role: '性能工程师',
        mode: 'read-only',
        prompt: '基于变更范围聚焦锁竞争、内存泄漏、热点路径与 VDI 低配渲染开销进行只读体检：\n{{scope.summary}}\n{{git.diff}}',
      },
      {
        id: 'audit_arch',
        label: '架构兼容审查',
        kind: 'agent',
        role: '架构审查员',
        mode: 'read-only',
        prompt: '基于变更范围聚焦模块解耦、API 向后兼容与错误处理一致性进行只读审查：\n{{scope.summary}}\n{{git.diff}}',
      },
      {
        id: 'summary',
        label: '汇总审查报告',
        kind: 'agent',
        role: '审查主笔',
        mode: 'read-only',
        prompt: [
          '请汇总三路并行只读审查结果，按严重级别（P0/P1/P2）输出最终可执行审查报告：',
          '安全审计：{{audit_security.summary}}',
          '性能体检：{{audit_perf.summary}}',
          '架构兼容：{{audit_arch.summary}}',
        ].join('\n'),
      },
    ],
    edges: [
      { from: 'scope', to: 'audit_security', kind: 'forward' },
      { from: 'scope', to: 'audit_perf', kind: 'forward' },
      { from: 'scope', to: 'audit_arch', kind: 'forward' },
      { from: 'audit_security', to: 'summary', kind: 'forward' },
      { from: 'audit_perf', to: 'summary', kind: 'forward' },
      { from: 'audit_arch', to: 'summary', kind: 'forward' },
    ],
  },
  {
    format: WORKFLOW_DSL_FORMAT,
    id: 'wf-blank',
    name: '空白自定义模板',
    description: '单一起始分析节点，适合从零拖拽编排或用自然语言让 AI 增量扩图。',
    builtin: true,
    limits: {
      parallel: 2,
      sendBack: 2,
      maxRounds: 12,
    },
    nodes: [
      {
        id: 'analyze',
        label: '起始分析步骤',
        kind: 'agent',
        role: '分析助手',
        mode: 'read-only',
        prompt: '请先分析任务目标并给出拆解建议：{{task}}',
      },
    ],
    edges: [],
  },
]

export function cloneWorkflowDefinition(def: WorkflowDefinition): WorkflowDefinition {
  return {
    format: WORKFLOW_DSL_FORMAT,
    id: def.id,
    name: def.name,
    ...(def.description ? { description: def.description } : {}),
    ...(def.builtin ? { builtin: true } : {}),
    ...(def.updatedAt ? { updatedAt: def.updatedAt } : {}),
    limits: { ...def.limits },
    nodes: def.nodes.map((n) => ({ ...n })),
    edges: def.edges.map((e) => ({ ...e })),
  }
}

export function getBuiltinTemplateById(id: string): WorkflowDefinition | undefined {
  const found = BUILTIN_WORKFLOW_TEMPLATES.find((t) => t.id === id)
  return found ? cloneWorkflowDefinition(found) : undefined
}

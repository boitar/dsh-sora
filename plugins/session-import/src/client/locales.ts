/**
 * Bilingual (zh / en) UI copy for `@dsh-mygo/dsh-session-import`.
 * All visible UI strings MUST be resolved through this module (zero bare text).
 * @module @dsh-mygo/dsh-session-import/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const SESSION_IMPORT_MESSAGES = {
  zh: {
    'panel.title': '会话导入',
    'panel.subtitle': '只读扫描 7 个本地 AI 编程工具历史会话，精准归属工作区并转换为 DSH v4 归档。',
    'actions.scanAll': '一键扫描 7 源',
    'actions.scanning': '正在扫描…',
    'actions.selectActionable': '勾选新增与增量',
    'actions.clearSelection': '清空勾选',
    'actions.importSelected': '导入已勾选 ({count})',
    'actions.importing': '正在导入…',
    'actions.pickDirectory': '选择目录…',
    'actions.scanCustomDir': '扫描指定目录',
    'actions.viewGrouped': '按项目分组',
    'actions.viewFlat': '平铺列表',
    'actions.settleAfterImport': '导入后放入「已收尾」',
    'customDir.label': '手选备份或会话目录',
    'customDir.placeholder': '输入本地目录路径（非桌面壳环境支持手动输入）',
    'customDir.dialogTitle': '选择要导入的会话目录',
    'customDir.fallbackNotice': '当前未运行在桌面壳环境，请手动输入目录路径。',
    'sources.all': '全部来源',
    'sources.pi': 'Pi Agent',
    'sources.omp': 'OMP (oh-my-pi)',
    'sources.pi-desktop': 'Pi Desktop',
    'sources.opencode': 'OpenCode',
    'sources.claude-code': 'Claude Code',
    'sources.codex': 'Codex CLI',
    'sources.dsh': 'DSH 备份',
    'status.new': '新增',
    'status.appendable': '可增量追加',
    'status.imported': '已导入（跳过）',
    'status.similar': '疑似重复 ({source})',
    'workspace.matched': '归入已有工作区',
    'workspace.create': '将自动建工作区',
    'workspace.missing': '目录缺失 → 未分组',
    'workspace.nocwd': '无路径 → 未分组',
    'workspace.worktreeMerged': '已归并主仓',
    'workspace.ungrouped': '未分组',
    'stats.summary': '共发现 {total} 条：新增 {newCount} · 可追加 {appendableCount} · 已导入 {importedCount}',
    'sticky.selectionSummary': '已选 {count} 条（新增 {newCount} · 增量 {appendableCount}）',
    'result.summary': '本次导入完成：新增 {imported} · 追加 {appended} · 跳过 {skipped} · 失败 {failed}',
    'result.settledHint': '已将 {count} 条新导入会话自动放入「已收尾」分区，侧栏列表已刷新。',
    'result.refreshedHint': '侧栏会话列表已即时刷新。',
    'table.select': '选择',
    'table.source': '来源',
    'table.project': '项目 / 工作区归属',
    'table.title': '会话标题',
    'table.messages': '消息数',
    'table.status': '状态',
    'table.empty': '尚未扫描到可导入会话，请点击「一键扫描 7 源」或手选目录。',
    'warnings.heading': '扫描提示 ({count})',
    'errors.scanFailed': '扫描失败：{reason}',
    'errors.importFailed': '导入失败：{reason}',
    'errors.pickFailed': '目录选择失败：{reason}',
  },
  en: {
    'panel.title': 'Import',
    'panel.subtitle': 'Read-only scan across 7 local coding agent histories with accurate workspace assignment and DSH v4 persistence.',
    'actions.scanAll': 'Scan All 7 Sources',
    'actions.scanning': 'Scanning...',
    'actions.selectActionable': 'Select New & Appendable',
    'actions.clearSelection': 'Clear Selection',
    'actions.importSelected': 'Import Selected ({count})',
    'actions.importing': 'Importing...',
    'actions.pickDirectory': 'Choose Folder...',
    'actions.scanCustomDir': 'Scan Custom Folder',
    'actions.viewGrouped': 'Group by Project',
    'actions.viewFlat': 'Flat List',
    'actions.settleAfterImport': 'Place imported sessions into Settled',
    'customDir.label': 'Custom Session or Backup Directory',
    'customDir.placeholder': 'Enter local directory path (manual fallback outside desktop shell)',
    'customDir.dialogTitle': 'Select Session Directory to Import',
    'customDir.fallbackNotice': 'Desktop shell bridge unavailable; enter a directory path manually.',
    'sources.all': 'All Sources',
    'sources.pi': 'Pi Agent',
    'sources.omp': 'OMP (oh-my-pi)',
    'sources.pi-desktop': 'Pi Desktop',
    'sources.opencode': 'OpenCode',
    'sources.claude-code': 'Claude Code',
    'sources.codex': 'Codex CLI',
    'sources.dsh': 'DSH Backup',
    'status.new': 'New',
    'status.appendable': 'Appendable',
    'status.imported': 'Imported (Skip)',
    'status.similar': 'Possible duplicate ({source})',
    'workspace.matched': 'Matched Workspace',
    'workspace.create': 'New Workspace',
    'workspace.missing': 'Missing Dir -> Ungrouped',
    'workspace.nocwd': 'No CWD -> Ungrouped',
    'workspace.worktreeMerged': 'Worktree Folded',
    'workspace.ungrouped': 'Ungrouped',
    'stats.summary': 'Found {total}: {newCount} new · {appendableCount} appendable · {importedCount} imported',
    'sticky.selectionSummary': 'Selected {count} ({newCount} new · {appendableCount} appendable)',
    'result.summary': 'Import finished: {imported} new · {appended} appended · {skipped} skipped · {failed} failed',
    'result.settledHint': 'Placed {count} newly imported session(s) into Settled and refreshed sidebar.',
    'result.refreshedHint': 'Sidebar session list refreshed.',
    'table.select': 'Select',
    'table.source': 'Source',
    'table.project': 'Project / Workspace',
    'table.title': 'Session Title',
    'table.messages': 'Messages',
    'table.status': 'Status',
    'table.empty': 'No sessions scanned yet. Click "Scan All 7 Sources" or choose a custom directory.',
    'warnings.heading': 'Scan Warnings ({count})',
    'errors.scanFailed': 'Scan failed: {reason}',
    'errors.importFailed': 'Import failed: {reason}',
    'errors.pickFailed': 'Directory picker failed: {reason}',
  },
} as const

export type SessionImportLocaleKey = keyof typeof SESSION_IMPORT_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function t(
  locale: SupportedLocale,
  key: SessionImportLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = SESSION_IMPORT_MESSAGES[locale] ?? SESSION_IMPORT_MESSAGES.en
  let text: string = dict[key] ?? SESSION_IMPORT_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

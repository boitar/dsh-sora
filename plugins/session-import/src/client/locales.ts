/**
 * Bilingual (zh / en) UI copy for `@dsh-mygo/dsh-session-import`.
 * All visible UI strings MUST be resolved through this module (zero bare text).
 * @module @dsh-mygo/dsh-session-import/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const SESSION_IMPORT_MESSAGES = {
  zh: {
    'panel.title': '会话导入',
    'panel.subtitle': '只读扫描本地 AI 编程工具历史会话，去重并转换为 DSH v4 归档。',
    'sidebar.button': '导入会话',
    'sidebar.tooltip': '从 Pi / OpenCode / Claude Code / Codex / DSH 备份导入历史会话',
    'modal.close': '关闭',
    'actions.scanAll': '一键扫描 6 源',
    'actions.scanning': '正在扫描…',
    'actions.selectActionable': '勾选新增与增量',
    'actions.clearSelection': '清空勾选',
    'actions.importSelected': '导入已勾选 ({count})',
    'actions.importing': '正在导入…',
    'actions.pickDirectory': '选择目录…',
    'actions.scanCustomDir': '扫描指定目录',
    'customDir.label': '手选备份或会话目录',
    'customDir.placeholder': '输入本地目录路径（非桌面壳环境支持手动输入）',
    'customDir.dialogTitle': '选择要导入的会话目录',
    'customDir.fallbackNotice': '当前未运行在桌面壳环境，请手动输入目录路径。',
    'sources.all': '全部来源',
    'sources.pi': 'Pi Agent',
    'sources.pi-desktop': 'Pi Desktop',
    'sources.opencode': 'OpenCode',
    'sources.claude-code': 'Claude Code',
    'sources.codex': 'Codex CLI',
    'sources.dsh': 'DSH 备份',
    'status.new': '新增',
    'status.appendable': '可增量追加',
    'status.imported': '已导入（跳过）',
    'stats.summary': '共发现 {total} 条：新增 {newCount} · 可追加 {appendableCount} · 已导入 {importedCount}',
    'result.summary': '本次导入完成：新增 {imported} · 追加 {appended} · 跳过 {skipped} · 失败 {failed}',
    'result.refreshHint': '如左侧会话列表尚未刷新，请刷新页面或重新打开工作区即可看到新导入会话。',
    'table.select': '选择',
    'table.source': '来源',
    'table.title': '会话标题',
    'table.messages': '消息数',
    'table.status': '状态',
    'table.empty': '尚未扫描到可导入会话，请点击「一键扫描 6 源」或手选目录。',
    'warnings.heading': '扫描提示 ({count})',
    'errors.scanFailed': '扫描失败：{reason}',
    'errors.importFailed': '导入失败：{reason}',
    'errors.pickFailed': '目录选择失败：{reason}',
  },
  en: {
    'panel.title': 'Session Import',
    'panel.subtitle': 'Read-only scan of local coding agent histories with SHA-256 deduplication and DSH v4 persistence.',
    'sidebar.button': 'Import Sessions',
    'sidebar.tooltip': 'Import local histories from Pi, OpenCode, Claude Code, Codex CLI, or DSH backups',
    'modal.close': 'Close',
    'actions.scanAll': 'Scan All 6 Sources',
    'actions.scanning': 'Scanning...',
    'actions.selectActionable': 'Select New & Appendable',
    'actions.clearSelection': 'Clear Selection',
    'actions.importSelected': 'Import Selected ({count})',
    'actions.importing': 'Importing...',
    'actions.pickDirectory': 'Choose Folder...',
    'actions.scanCustomDir': 'Scan Custom Folder',
    'customDir.label': 'Custom Session or Backup Directory',
    'customDir.placeholder': 'Enter local directory path (manual fallback outside desktop shell)',
    'customDir.dialogTitle': 'Select Session Directory to Import',
    'customDir.fallbackNotice': 'Desktop shell bridge unavailable; enter a directory path manually.',
    'sources.all': 'All Sources',
    'sources.pi': 'Pi Agent',
    'sources.pi-desktop': 'Pi Desktop',
    'sources.opencode': 'OpenCode',
    'sources.claude-code': 'Claude Code',
    'sources.codex': 'Codex CLI',
    'sources.dsh': 'DSH Backup',
    'status.new': 'New',
    'status.appendable': 'Appendable',
    'status.imported': 'Imported (Skip)',
    'stats.summary': 'Found {total}: {newCount} new · {appendableCount} appendable · {importedCount} imported',
    'result.summary': 'Import finished: {imported} new · {appended} appended · {skipped} skipped · {failed} failed',
    'result.refreshHint': 'Reload the page if newly imported sessions do not appear in the sidebar immediately.',
    'table.select': 'Select',
    'table.source': 'Source',
    'table.title': 'Session Title',
    'table.messages': 'Messages',
    'table.status': 'Status',
    'table.empty': 'No sessions scanned yet. Click "Scan All 6 Sources" or choose a custom directory.',
    'warnings.heading': 'Scan Warnings ({count})',
    'errors.scanFailed': 'Scan failed: {reason}',
    'errors.importFailed': 'Import failed: {reason}',
    'errors.pickFailed': 'Directory picker failed: {reason}',
  },
} as const

export type SessionImportLocaleKey = keyof typeof SESSION_IMPORT_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'zh'
  return raw.toLowerCase().startsWith('en') ? 'en' : 'zh'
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

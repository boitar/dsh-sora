/**
 * Bilingual (`zh` / `en`) UI copy for `@dsh-sora/dsh-prompt-stash`.
 * Strictly zero bare text literals allowed.
 * @module @dsh-sora/dsh-prompt-stash/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const PROMPT_STASH_MESSAGES = {
  zh: {
    'drawer.title': '暂存草稿箱',
    'drawer.tabTitle': '暂存箱',
    'drawer.tabDescription': '暂存并无损回填输入框中的文本、@引用、图片和文件',
    'drawer.earLabel': '打开提示词暂存草稿箱',
    'drawer.closeLabel': '收起暂存草稿箱',
    'drawer.stashCurrent': '暂存当前',
    'drawer.stashEmptyHint': '当前输入框为空',
    'drawer.stashing': '暂存中…',
    'drawer.newDraft': '新建暂存',
    'drawer.newDraftTitle': '新建一条暂存草稿',
    'drawer.searchPlaceholder': '搜索暂存内容…',
    'drawer.emptyTitle': '还没有暂存提示词',
    'drawer.emptyDesc': '可将输入框中的文本、@引用、图片和文件一键暂存，随时无损回填。',
    'drawer.emptyStashBtn': '暂存当前输入',
    'drawer.emptyNewBtn': '新建暂存',
    'drawer.noMatch': '没有匹配的暂存草稿',
    'drawer.restoreModeLabel': '回填模式',
    'drawer.restoreMode.keep': '插入并保留草稿',
    'drawer.restoreMode.pop': '插入并移出',
    'drawer.restoreMode.append': '总是追加',
    'drawer.shortcutMac': '⇧⌘S 展开/收起 · ⌥⇧S 暂存',
    'drawer.shortcutWin': 'Ctrl+Shift+S 展开/收起 · Alt+Shift+S 暂存',
    'card.insert': '插入输入框',
    'card.inserting': '回填中…',
    'card.edit': '编辑',
    'card.copy': '复制',
    'card.delete': '删除',
    'card.save': '保存',
    'card.cancel': '取消',
    'card.titlePlaceholder': '草稿标题（可选，留空自动提取）',
    'card.textPlaceholder': '输入要暂存的提示词内容…',
    'card.summaryImages': '{count} 张图片',
    'card.summaryFiles': '{count} 个文件',
    'card.summaryRefs': '{count} 个引用',
    'card.summaryQuotes': '{count} 段引用',
    'card.summarySep': ' · ',
    'card.removeAttachment': '移除附件',
    'age.justNow': '刚刚',
    'age.minutes': '{count} 分钟前',
    'age.hours': '{count} 小时前',
    'age.days': '{count} 天前',
    'toast.stashed': '已暂存到草稿箱',
    'toast.stashedEmpty': '当前输入框为空，无内容可暂存',
    'toast.restored': '已无损回填到输入框',
    'toast.restoredAutoStashed': '旧草稿已自动暂存，并已无损回填到输入框',
    'toast.restoredPopped': '已回填并移出草稿箱',
    'toast.restoredPoppedAutoStashed': '旧草稿已自动暂存，并已回填且移出草稿箱',
    'toast.restoreBlocked': '当前会话正在发送或处理中，请稍后再回填',
    'toast.copied': '已复制提示词文本',
    'toast.deleted': '已删除暂存草稿',
    'toast.saved': '已保存修改',
    'toast.created': '已新建暂存草稿',
    'toast.error': '操作失败：{reason}',
  },
  en: {
    'drawer.title': 'Prompt Stash',
    'drawer.tabTitle': 'Stash',
    'drawer.tabDescription': 'Stash and losslessly restore composer text, @references, images, and files',
    'drawer.earLabel': 'Toggle Prompt Stash',
    'drawer.closeLabel': 'Close Prompt Stash',
    'drawer.stashCurrent': 'Stash Current',
    'drawer.stashEmptyHint': 'Composer input is empty',
    'drawer.stashing': 'Stashing...',
    'drawer.newDraft': 'New Stash',
    'drawer.newDraftTitle': 'Create a new stashed prompt',
    'drawer.searchPlaceholder': 'Filter stashed prompts...',
    'drawer.emptyTitle': 'No stashed prompts yet',
    'drawer.emptyDesc': 'Stash text, @references, images, and files from the composer and restore them anytime.',
    'drawer.emptyStashBtn': 'Stash Current Input',
    'drawer.emptyNewBtn': 'New Stash',
    'drawer.noMatch': 'No matching stashed prompts',
    'drawer.restoreModeLabel': 'Restore Mode',
    'drawer.restoreMode.keep': 'Insert & Keep',
    'drawer.restoreMode.pop': 'Insert & Remove',
    'drawer.restoreMode.append': 'Always Append',
    'drawer.shortcutMac': '⇧⌘S Toggle · ⌥⇧S Stash',
    'drawer.shortcutWin': 'Ctrl+Shift+S Toggle · Alt+Shift+S Stash',
    'card.insert': 'Insert',
    'card.inserting': 'Restoring...',
    'card.edit': 'Edit',
    'card.copy': 'Copy',
    'card.delete': 'Delete',
    'card.save': 'Save',
    'card.cancel': 'Cancel',
    'card.titlePlaceholder': 'Optional title (auto-derived if blank)',
    'card.textPlaceholder': 'Enter prompt text to stash...',
    'card.summaryImages': '{count} image(s)',
    'card.summaryFiles': '{count} file(s)',
    'card.summaryRefs': '{count} ref(s)',
    'card.summaryQuotes': '{count} quote(s)',
    'card.summarySep': ' · ',
    'card.removeAttachment': 'Remove attachment',
    'age.justNow': 'Just now',
    'age.minutes': '{count}m ago',
    'age.hours': '{count}h ago',
    'age.days': '{count}d ago',
    'toast.stashed': 'Stashed current composer draft',
    'toast.stashedEmpty': 'Composer is empty — nothing to stash',
    'toast.restored': 'Restored into composer',
    'toast.restoredAutoStashed': 'Previous draft auto-stashed; restored into composer',
    'toast.restoredPopped': 'Restored and removed from stash',
    'toast.restoredPoppedAutoStashed': 'Previous draft auto-stashed; restored and removed',
    'toast.restoreBlocked': 'Composer is busy — wait before restoring',
    'toast.copied': 'Copied prompt text',
    'toast.deleted': 'Deleted stashed prompt',
    'toast.saved': 'Saved changes',
    'toast.created': 'Created stashed prompt',
    'toast.error': 'Action failed: {reason}',
  },
} as const

export type PromptStashLocaleKey = keyof typeof PROMPT_STASH_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function t(
  locale: SupportedLocale,
  key: PromptStashLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = PROMPT_STASH_MESSAGES[locale] ?? PROMPT_STASH_MESSAGES.en
  let text: string = dict[key] ?? PROMPT_STASH_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

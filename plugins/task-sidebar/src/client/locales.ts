/**
 * Bilingual (`zh` / `en`) dictionary for `@dsh-sora/dsh-task-sidebar`.
 * Keys in `zh` and `en` are strictly aligned and verified by unit tests.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const TASK_SIDEBAR_MESSAGES = {
  zh: {
    'header.title': '工作区',
    'header.modeGroupLabel': '切换侧栏视图模式',
    'header.modeWorkspace': '工作区项目树',
    'header.modeStatus': '任务状态流',
    'header.search': '搜索会话 (⌘K)',
    'header.addWorkspace': '添加工作区',
    'header.options': '视图选项',
    'header.newSession': '新建会话',
    'header.readonlyHint': '状态存储不可用，当前仅只读展示',
    'sync.retrying': '同步冲突，正在重试 ({attempt}/{max})，更改尚未保存…',
    'sync.conflictExhausted': '同步冲突重试已耗尽，已回滚至服务端最新状态',
    'sync.failed': '保存失败，已回滚至服务端状态',
    'sync.retry': '手动重试',
    'sync.dismiss': '关闭',

    'section.pinned': '置顶',
    'section.active': '活跃',
    'section.working': '进行中',
    'section.snoozed': '已暂缓',
    'section.settled': '已收尾',
    'section.archived': '已归档',
    'section.ungrouped': '未分组',

    'status.pendingApproval': '等待审批',
    'status.pendingPlan': '等待计划确认',
    'status.pendingQuestion': '等待回复',
    'status.error': '发生错误',
    'status.unread': '有新回复',
    'status.running': '运行中',
    'status.idle': '空闲',

    'action.pin': '置顶',
    'action.unpin': '取消置顶',
    'action.snooze': '暂缓',
    'action.wakeNow': '立即唤醒',
    'action.settle': '收尾',
    'action.reopen': '移回活跃',
    'action.more': '更多操作',
    'action.blockedPending': '存在待处理交互，无法暂缓或收尾',
    'action.blockedError': '会话存在错误状态，无法暂缓或收尾',
    'action.loadMoreSettled': '加载更多已收尾 ({remaining})',
    'action.showWorking': '单独显示「进行中」分区',
    'action.autoNext': '收尾后自动打开下一条',
    'action.showArchived': '显示已归档会话',
    'action.renameWorkspace': '重命名工作区',
    'action.deleteWorkspace': '移除工作区',
    'action.unarchive': '取消归档',

    'snooze.title': '暂缓至',
    'snooze.3h': '3 小时后',
    'snooze.tonight': '今晚 20:00',
    'snooze.tomorrowMorning': '明早 09:00',
    'snooze.nextMonday': '下周一 09:00',
    'snooze.custom': '自定义时间…',
    'snooze.customApply': '确认',
    'snooze.inf': '无限期（手动唤醒）',
    'snooze.untilInf': '待定',

    'filter.allProjects': '全部项目',
    'filter.selectedCount': '已选 {count} 个项目',
    'filter.searchPlaceholder': '筛选项目…',
    'filter.onlyThis': '仅此',
    'filter.clearAll': '清空筛选',
    'filter.ungrouped': '未分组',
    'filter.empty': '无匹配项目',

    'search.placeholder': '搜索所有会话（含已收尾与已归档）…',
    'search.empty': '未找到匹配会话',
    'search.searching': '搜索中…',
    'search.clear': '清除搜索',
    'search.archivedBadge': '归档',
    'search.settledBadge': '已收尾',
    'search.snoozedBadge': '暂缓',

    'toast.settled': '已收尾「{title}」',
    'toast.snoozed': '已暂缓「{title}」',
    'toast.woken': '已唤醒「{title}」',
    'toast.reopened': '已移回活跃「{title}」',
    'toast.undo': '撤销 (⌘Z)',

    'rail.expand': '展开侧栏',
    'rail.search': '搜索会话',
    'rail.attentionCount': '{count} 条待关注',

    'empty.status': '当前没有待处理会话',
    'empty.workspace': '暂无工作区，点击右上角添加目录',
    'prompt.workspacePath': '输入工作区目录的绝对路径：',
    'prompt.renameWorkspace': '输入新的工作区名称：',

    'navSettings.nav': '左侧栏导航',
    'navSettings.title': '左侧栏导航',
    'navSettings.subtitle': '管理左侧栏顶部导航入口的置顶状态、顺序与折叠行为，所有更改实时生效。',
    'navSettings.collapseLabel': '收起顶部导航',
    'navSettings.collapseDesc': '将「新会话」下方的导航入口折叠收起，为工作区列表释放更多垂直空间。',
    'navSettings.reset': '恢复默认',
    'navSettings.listTitle': '导航入口',
    'navSettings.statusPinned': '已置顶',
    'navSettings.statusMore': '在更多中',
    'navSettings.pinAction': '置顶',
    'navSettings.unpinAction': '收入更多',
    'navSettings.moveUp': '上移',
    'navSettings.moveDown': '下移',
    'navSettings.empty': '当前没有已注册的左侧栏导航入口。',
    'navSettings.unavailable': '左侧栏导航配置服务尚未就绪。',
  },
  en: {
    'header.title': 'Workspaces',
    'header.modeGroupLabel': 'Switch sidebar view mode',
    'header.modeWorkspace': 'Workspace tree',
    'header.modeStatus': 'Task status stream',
    'header.search': 'Search sessions (⌘K)',
    'header.addWorkspace': 'Add workspace',
    'header.options': 'View options',
    'header.newSession': 'New session',
    'header.readonlyHint': 'State storage unavailable; running in read-only mode',
    'sync.retrying': 'Sync conflict, retrying ({attempt}/{max}) — changes unsaved…',
    'sync.conflictExhausted': 'Sync retries exhausted; reverted to latest server state',
    'sync.failed': 'Failed to save; reverted to server state',
    'sync.retry': 'Retry',
    'sync.dismiss': 'Dismiss',

    'section.pinned': 'Pinned',
    'section.active': 'Active',
    'section.working': 'Working',
    'section.snoozed': 'Snoozed',
    'section.settled': 'Settled',
    'section.archived': 'Archived',
    'section.ungrouped': 'Ungrouped',

    'status.pendingApproval': 'Approval required',
    'status.pendingPlan': 'Plan review required',
    'status.pendingQuestion': 'Waiting for answer',
    'status.error': 'Error',
    'status.unread': 'Unread reply',
    'status.running': 'Running',
    'status.idle': 'Idle',

    'action.pin': 'Pin',
    'action.unpin': 'Unpin',
    'action.snooze': 'Snooze',
    'action.wakeNow': 'Wake now',
    'action.settle': 'Settle',
    'action.reopen': 'Move to Active',
    'action.more': 'More actions',
    'action.blockedPending': 'Pending interaction cannot be snoozed or settled',
    'action.blockedError': 'Errored session cannot be snoozed or settled',
    'action.loadMoreSettled': 'Load more settled ({remaining})',
    'action.showWorking': 'Show separate Working section',
    'action.autoNext': 'Auto-select next after settle',
    'action.showArchived': 'Show archived sessions',
    'action.renameWorkspace': 'Rename workspace',
    'action.deleteWorkspace': 'Remove workspace',
    'action.unarchive': 'Unarchive',

    'snooze.title': 'Snooze until',
    'snooze.3h': 'In 3 hours',
    'snooze.tonight': 'Tonight 20:00',
    'snooze.tomorrowMorning': 'Tomorrow 09:00',
    'snooze.nextMonday': 'Next Monday 09:00',
    'snooze.custom': 'Custom time…',
    'snooze.customApply': 'Apply',
    'snooze.inf': 'Indefinitely (manual wake)',
    'snooze.untilInf': 'Manual',

    'filter.allProjects': 'All projects',
    'filter.selectedCount': '{count} projects',
    'filter.searchPlaceholder': 'Filter projects…',
    'filter.onlyThis': 'Only',
    'filter.clearAll': 'Clear',
    'filter.ungrouped': 'Ungrouped',
    'filter.empty': 'No matching projects',

    'search.placeholder': 'Search all sessions (incl. settled & archived)…',
    'search.empty': 'No matching sessions',
    'search.searching': 'Searching…',
    'search.clear': 'Clear search',
    'search.archivedBadge': 'Archived',
    'search.settledBadge': 'Settled',
    'search.snoozedBadge': 'Snoozed',

    'toast.settled': 'Settled "{title}"',
    'toast.snoozed': 'Snoozed "{title}"',
    'toast.woken': 'Woke "{title}"',
    'toast.reopened': 'Moved "{title}" to Active',
    'toast.undo': 'Undo (⌘Z)',

    'rail.expand': 'Expand sidebar',
    'rail.search': 'Search sessions',
    'rail.attentionCount': '{count} need attention',

    'empty.status': 'All clear — no active tasks',
    'empty.workspace': 'No workspaces yet. Click + to add a folder.',
    'prompt.workspacePath': 'Enter absolute workspace directory path:',
    'prompt.renameWorkspace': 'Enter new workspace title:',

    'navSettings.nav': 'Sidebar Navigation',
    'navSettings.title': 'Sidebar Navigation',
    'navSettings.subtitle': 'Manage pinned entries, ordering, and top navigation collapse in the left sidebar. Changes apply immediately.',
    'navSettings.collapseLabel': 'Collapse top navigation',
    'navSettings.collapseDesc': 'Collapse navigation entries below New Session to free vertical space for workspaces.',
    'navSettings.reset': 'Reset to defaults',
    'navSettings.listTitle': 'Navigation entries',
    'navSettings.statusPinned': 'Pinned',
    'navSettings.statusMore': 'In More',
    'navSettings.pinAction': 'Pin',
    'navSettings.unpinAction': 'Move to More',
    'navSettings.moveUp': 'Move up',
    'navSettings.moveDown': 'Move down',
    'navSettings.empty': 'No sidebar navigation entries registered.',
    'navSettings.unavailable': 'Sidebar navigation preferences service is not ready yet.',
  },
} as const

export type TaskSidebarLocaleKey = keyof typeof TASK_SIDEBAR_MESSAGES.zh

export function resolveLocale(raw?: string | null): SupportedLocale {
  if (typeof raw === 'string' && raw.toLowerCase().startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

export function t(
  locale: SupportedLocale,
  key: TaskSidebarLocaleKey,
  params?: Record<string, string | number>,
): string {
  const dict = TASK_SIDEBAR_MESSAGES[locale] ?? TASK_SIDEBAR_MESSAGES.en
  let msg: string = dict[key] ?? TASK_SIDEBAR_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      msg = msg.replaceAll(`{${k}}`, String(v))
    }
  }
  return msg
}

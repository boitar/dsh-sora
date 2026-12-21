/**
 * Bilingual (zh / en) UI copy for `@dsh-sora/dsh-session-grants`.
 * @module @dsh-sora/dsh-session-grants/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const SESSION_GRANTS_MESSAGES = {
  zh: {
    'pill.label': '会话授权 {count}',
    'pill.unavailable': '会话授权不可用',
    'pill.aria': '当前会话授权列表',
    'popover.title': '本次会话授权',
    'popover.subtitle': '仅在当前会话内存中生效，重启、归档或切换权限后自动清空',
    'popover.empty': '当前会话暂无显式授权',
    'popover.unavailable': '会话授权服务暂不可用，请稍后重试',
    'popover.retry': '重新加载',
    'popover.revoke': '撤销',
    'popover.revoking': '撤销中…',
    'popover.clearAll': '一键清空',
    'popover.clearing': '清空中…',
    'popover.close': '关闭',
    'popover.conflictReloaded': '授权列表已同步更新',
    'kind.edit': '目录写入',
    'kind.exec': '命令执行',
    'mode.target': '目标权限：{mode}',
    'source.pre-execute': '工具审批',
    'source.sandbox-escalation': '沙箱提权',
  },
  en: {
    'pill.label': 'Session grants {count}',
    'pill.unavailable': 'Grants unavailable',
    'pill.aria': 'Active session grants',
    'popover.title': 'Session Grants',
    'popover.subtitle': 'In-memory only for this session; cleared on restart, archive, or permission switch',
    'popover.empty': 'No active session grants',
    'popover.unavailable': 'Session grants service is unavailable',
    'popover.retry': 'Retry',
    'popover.revoke': 'Revoke',
    'popover.revoking': 'Revoking...',
    'popover.clearAll': 'Clear all',
    'popover.clearing': 'Clearing...',
    'popover.close': 'Close',
    'popover.conflictReloaded': 'Grant list refreshed',
    'kind.edit': 'Directory Write',
    'kind.exec': 'Command Exec',
    'mode.target': 'Target mode: {mode}',
    'source.pre-execute': 'Tool approval',
    'source.sandbox-escalation': 'Sandbox escalation',
  },
} as const

export type SessionGrantsLocaleKey = keyof typeof SESSION_GRANTS_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function t(
  locale: SupportedLocale,
  key: SessionGrantsLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = SESSION_GRANTS_MESSAGES[locale] ?? SESSION_GRANTS_MESSAGES.en
  let template: string = dict[key] ?? SESSION_GRANTS_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, String(v))
    }
  }
  return template
}

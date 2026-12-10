/**
 * Bilingual (zh / en) UI copy for `@dsh-mygo/dsh-offline-skins`.
 * Zero bare JSX text literals allowed in TSX components.
 * @module @dsh-mygo/dsh-offline-skins/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const OFFLINE_SKINS_MESSAGES = {
  zh: {
    'panel.title': '离线皮肤与配色',
    'panel.subtitle': '100% 本地离线运行，彻底禁用在线工坊外联，切换时自动同步原生标题栏配色。',
    'badge.offlineOnly': '已开启纯离线保护（零外联）',
    'section.builtinThemes': '轻量 CSS 配色（10 套内置）',
    'section.localSkins': '本地精选皮肤（$DSH_HOME/skins）',
    'appearance.label': '皮肤亮暗模式',
    'appearance.dark': '暗色模式',
    'appearance.light': '亮色模式',
    'status.active': '使用中',
    'actions.apply': '应用',
    'empty.localSkins': '当前未检测到本地扩展皮肤包，可直接使用上方 10 套轻量配色，或将皮肤目录放入 $DSH_HOME/skins/。',
    'themeColor.label': '当前标题栏同步色：{color}',
  },
  en: {
    'panel.title': 'Offline Skins & Themes',
    'panel.subtitle': '100% local offline styling with online marketplace requests disabled and automatic native titlebar theme-color sync.',
    'badge.offlineOnly': 'Strict Offline Mode Active (Zero Outbound)',
    'section.builtinThemes': 'Lightweight CSS Token Themes (10 Built-in)',
    'section.localSkins': 'Local Curated Skins ($DSH_HOME/skins)',
    'appearance.label': 'Skin Appearance',
    'appearance.dark': 'Dark',
    'appearance.light': 'Light',
    'status.active': 'Active',
    'actions.apply': 'Apply',
    'empty.localSkins': 'No local skin bundles found in $DSH_HOME/skins/. Use the 10 built-in lightweight themes above or install offline skins locally.',
    'themeColor.label': 'Synced Titlebar Color: {color}',
  },
} as const

export type OfflineSkinsLocaleKey = keyof typeof OFFLINE_SKINS_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'zh'
  return raw.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

export function t(
  locale: SupportedLocale,
  key: OfflineSkinsLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = OFFLINE_SKINS_MESSAGES[locale] ?? OFFLINE_SKINS_MESSAGES.en
  let text: string = dict[key] ?? OFFLINE_SKINS_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

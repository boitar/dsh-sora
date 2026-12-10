/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-offline-skins`.
 *
 * Registers the offline themes & skins settings panel and applies the default
 * lightweight theme with `<meta name="theme-color">` sync. Never references
 * `@deepseek-ai/dsh-client-runtime` or `dsh-market.com`.
 * @module @dsh-mygo/dsh-offline-skins/client
 */

import { BUILTIN_THEMES } from '../themes.ts'
import { OFFLINE_SKINS_MESSAGES } from './locales.ts'
import {
  applyBuiltinTheme,
  applyOfflineSkin,
  createOfflineSafeFetch,
  syncThemeColorMeta,
  type MinimalDocumentLike,
} from './theme-color.ts'

export * from './locales.ts'
export * from './theme-color.ts'

export const SETTINGS_PANEL_ID = 'dsh-mygo-offline-skins'
export const LOCALE_NAMESPACE = 'offlineSkins'

export interface OfflineSkinsClientContext {
  readonly document?: MinimalDocumentLike
  readonly defaultTheme?: string
  readonly locale?: {
    registerNamespace?: (namespace: string, messages: Record<string, Record<string, string>>) => (() => void) | void
  }
  readonly settings?: {
    registerPanel?: (panel: {
      readonly id: string
      readonly titleKey: string
      readonly namespace: string
      readonly order?: number
      readonly themes: typeof BUILTIN_THEMES
    }) => (() => void) | void
  }
}

export function apply(ctx: OfflineSkinsClientContext): () => void {
  const disposers: Array<() => void> = []

  if (ctx.locale?.registerNamespace) {
    const d = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
      zh: { ...OFFLINE_SKINS_MESSAGES.zh },
      en: { ...OFFLINE_SKINS_MESSAGES.en },
    })
    if (typeof d === 'function') disposers.push(d)
  }

  if (ctx.settings?.registerPanel) {
    const d = ctx.settings.registerPanel({
      id: SETTINGS_PANEL_ID,
      titleKey: 'panel.title',
      namespace: LOCALE_NAMESPACE,
      order: 65,
      themes: BUILTIN_THEMES,
    })
    if (typeof d === 'function') disposers.push(d)
  }

  if (ctx.document) {
    applyBuiltinTheme(ctx.document, ctx.defaultTheme ?? 'catppuccin-mocha')
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

export { applyBuiltinTheme, applyOfflineSkin, createOfflineSafeFetch, syncThemeColorMeta }

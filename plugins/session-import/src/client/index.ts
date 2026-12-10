/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * Registers the "Session Import" settings panel and bilingual `sessionImport`
 * locale namespace without referencing removed `@deepseek-ai/dsh-client-runtime`.
 * @module @dsh-mygo/dsh-session-import/client
 */

import { DesktopShellBridge } from './bridge.ts'
import {
  resolveLocale,
  SESSION_IMPORT_MESSAGES,
  t,
  type SupportedLocale,
} from './locales.ts'

export { DesktopShellBridge } from './bridge.ts'
export {
  resolveLocale,
  SESSION_IMPORT_MESSAGES,
  t,
  type SessionImportLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export interface ClientPluginContext {
  readonly locale?: {
    registerNamespace?: (namespace: string, messages: Record<string, Record<string, string>>) => (() => void) | void
    current?: () => string
  }
  readonly settings?: {
    registerPanel?: (panel: {
      readonly id: string
      readonly titleKey: string
      readonly namespace: string
      readonly order?: number
      readonly bridge: DesktopShellBridge
    }) => (() => void) | void
  }
}

export const SETTINGS_PANEL_ID = 'dsh-mygo-session-import'
export const LOCALE_NAMESPACE = 'sessionImport'

export function apply(ctx: ClientPluginContext): () => void {
  const disposers: Array<() => void> = []
  const bridge = new DesktopShellBridge()

  if (ctx.locale?.registerNamespace) {
    const d = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
      zh: { ...SESSION_IMPORT_MESSAGES.zh },
      en: { ...SESSION_IMPORT_MESSAGES.en },
    })
    if (typeof d === 'function') disposers.push(d)
  }

  if (ctx.settings?.registerPanel) {
    const d = ctx.settings.registerPanel({
      id: SETTINGS_PANEL_ID,
      titleKey: 'panel.title',
      namespace: LOCALE_NAMESPACE,
      order: 60,
      bridge,
    })
    if (typeof d === 'function') disposers.push(d)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

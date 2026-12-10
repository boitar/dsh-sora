/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-offline-skins`.
 *
 * Serves local skins from `$DSH_HOME/skins` and bundled offline skins while
 * strictly forbidding any outbound traffic to `dsh-market.com`.
 * @module @dsh-mygo/dsh-offline-skins
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BLOCKED_MARKET_HOSTS,
  isBlockedMarketUrl,
  scanOfflineSkins,
} from './skin-loader.ts'
import { BUILTIN_THEMES, renderAllBuiltinThemesCss } from './themes.ts'

export * from './themes.ts'
export * from './skin-loader.ts'

export const name = 'dsh-mygo-offline-skins'
export const API_CATALOG_PATH = '/api/dsh-mygo/offline-skins/catalog'

export interface OfflineSkinsPluginConfig {
  readonly offlineOnly?: boolean
  readonly defaultTheme?: string
  readonly dshHome?: string
  readonly bundledSkinsDir?: string
  readonly blockedMarketHosts?: readonly string[]
}

export interface OfflineSkinsHostContext {
  readonly web?: {
    registerRoute?: (
      method: string,
      path: string,
      handler: () => Promise<{ status?: number; body: unknown }>,
    ) => (() => void) | void
  }
}

export function apply(ctx: OfflineSkinsHostContext, config: OfflineSkinsPluginConfig = {}): () => void {
  const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dirs = [
    ...(config.bundledSkinsDir ? [config.bundledSkinsDir] : []),
    join(dshHome, 'skins'),
  ]

  const disposers: Array<() => void> = []
  if (ctx.web?.registerRoute) {
    const d = ctx.web.registerRoute('GET', API_CATALOG_PATH, async () => {
      const { skins, errors } = await scanOfflineSkins(dirs)
      return {
        status: 200,
        body: {
          ok: true,
          offlineOnly: config.offlineOnly !== false,
          blockedMarketHosts: config.blockedMarketHosts ?? BLOCKED_MARKET_HOSTS,
          defaultTheme: config.defaultTheme ?? 'catppuccin-mocha',
          themes: BUILTIN_THEMES,
          themesCss: renderAllBuiltinThemesCss(),
          skins: skins.map((s) => ({
            id: s.id,
            name: s.name,
            nameEn: s.nameEn,
            version: s.version,
            accent: s.accent,
            themeColorLight: s.themeColorLight,
            themeColorDark: s.themeColorDark,
            cssText: s.cssText,
            patchesCssText: s.patchesCssText,
          })),
          warnings: errors,
        },
      }
    })
    if (typeof d === 'function') disposers.push(d)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

export { isBlockedMarketUrl }

/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-offline-skins`.
 *
 * Serves local skins from bundled `runtime/skins` and `$DSH_HOME/skins` over
 * DSH's authenticated `webServer` while strictly forbidding any outbound
 * traffic to `dsh-market.com`.
 * @module @dsh-mygo/dsh-offline-skins
 */

import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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

interface HostWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface HostConnection {
  admit?(req: IncomingMessage):
    | { readonly rejection: number }
    | { readonly peer?: { readonly principal?: { readonly kind?: string } } }
  requestRejection?(req: IncomingMessage): number | undefined
}

export interface OfflineSkinsHostContext {
  readonly webServer?: HostWebServer
  readonly connection?: HostConnection
  readonly reflect?: { get?(key: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (child: OfflineSkinsHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly web?: {
    registerRoute?: (
      method: string,
      path: string,
      handler: () => Promise<{ status?: number; body: unknown }>,
    ) => (() => void) | void
  }
}

function discoverBundledSkinsDir(explicit?: string): string | undefined {
  if (explicit && existsSync(explicit)) return explicit
  if (process.env.DSH_MYGO_SKINS_DIR && existsSync(process.env.DSH_MYGO_SKINS_DIR)) {
    return process.env.DSH_MYGO_SKINS_DIR
  }
  try {
    // Installed layout: runtime/dsh/node_modules/@dsh-mygo/dsh-offline-skins/lib/index.js
    const here = dirname(fileURLToPath(import.meta.url))
    const candidate = resolve(here, '..', '..', '..', '..', '..', 'skins')
    if (existsSync(candidate)) return candidate
  } catch {
    // Ignore when URL cannot be mapped to filesystem path.
  }
  return undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

export function apply(ctx: OfflineSkinsHostContext, config: OfflineSkinsPluginConfig = {}): () => void {
  const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const bundledDir = discoverBundledSkinsDir(config.bundledSkinsDir)
  const dirs = [
    ...(bundledDir ? [bundledDir] : []),
    join(dshHome, 'skins'),
  ]

  const buildCatalogPayload = async () => {
    const { skins, errors } = await scanOfflineSkins(dirs)
    return {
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
    }
  }

  const disposers: Array<() => void> = []

  const isCordisContext = typeof ctx.inject === 'function'

  const resolveConnection = (wsCtx: OfflineSkinsHostContext): HostConnection | undefined => {
    try {
      if (typeof wsCtx.reflect?.get === 'function') {
        return wsCtx.reflect.get('connection') as HostConnection | undefined
      }
      if (typeof ctx.reflect?.get === 'function') {
        return ctx.reflect.get('connection') as HostConnection | undefined
      }
      if (!isCordisContext) {
        return wsCtx.connection ?? ctx.connection
      }
    } catch {
      return undefined
    }
    return undefined
  }

  const mountWebServer = (wsCtx: OfflineSkinsHostContext): void => {
    if (!wsCtx.webServer || typeof wsCtx.webServer.register !== 'function') return
    const registerRoute = () => wsCtx.webServer!.register({
      kind: 'exact',
      path: API_CATALOG_PATH,
      handler: async (req, res) => {
        try {
          const conn = resolveConnection(wsCtx)
          if (conn && typeof conn.admit === 'function') {
            const admission = conn.admit(req)
            if ('rejection' in admission) {
              sendJson(res, admission.rejection, {
                ok: false,
                error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
              })
              return
            }
          } else if (conn && typeof conn.requestRejection === 'function') {
            const rej = conn.requestRejection(req)
            if (rej !== undefined) {
              sendJson(res, rej, { ok: false, error: rej === 401 ? 'Unauthorized' : 'Forbidden' })
              return
            }
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          const payload = await buildCatalogPayload()
          sendJson(res, 200, payload)
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
    })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoute, 'dsh-mygo-offline-skins: catalog route')
    } else {
      const off = registerRoute()
      if (typeof off === 'function') disposers.push(off)
    }
  }

  if (isCordisContext) {
    ctx.inject!(['webServer'], (child) => {
      mountWebServer(child)
    })
  } else {
    if (ctx.webServer) {
      mountWebServer(ctx)
    }
    if (ctx.web?.registerRoute) {
      const d = ctx.web.registerRoute('GET', API_CATALOG_PATH, async () => ({
        status: 200,
        body: await buildCatalogPayload(),
      }))
      if (typeof d === 'function') disposers.push(d)
    }
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

export { isBlockedMarketUrl }

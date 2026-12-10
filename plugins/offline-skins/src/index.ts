/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-offline-skins`.
 *
 * Serves local skins from bundled `runtime/skins` and `$DSH_HOME/skins` plus
 * authenticated static skin assets (`/api/dsh-mygo/offline-skins/assets/<skinId>/<relPath>`)
 * over DSH's `webServer` with strict fail-closed `owner` authentication and
 * canonical realpath containment while forbidding any outbound `dsh-market.com` traffic.
 * @module @dsh-mygo/dsh-offline-skins
 */

import { constants as fsConstants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  API_ASSETS_PREFIX,
  BLOCKED_MARKET_HOSTS,
  buildSkinAssetUrl,
  isBlockedMarketUrl,
  resolveSafeSkinAsset,
  rewriteSkinCssAssetUrls,
  scanOfflineSkins,
} from './skin-loader.ts'
import { BUILTIN_THEMES, renderAllBuiltinThemesCss } from './themes.ts'

export * from './themes.ts'
export * from './skin-loader.ts'

export const name = 'dsh-mygo-offline-skins'
export const API_CATALOG_PATH = '/api/dsh-mygo/offline-skins/catalog'
export { API_ASSETS_PREFIX }

const SKIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const MAX_SKIN_ASSET_BYTES = 16 * 1024 * 1024 // 16 MiB cap per local asset
export const SKIN_ASSET_READ_CHUNK_BYTES = 64 * 1024 // 64 KiB fixed chunk size

export type BoundedAssetErrorCode = 'TOO_LARGE' | 'NOT_FILE'

export class BoundedAssetReadError extends Error {
  readonly code: BoundedAssetErrorCode
  readonly maxBytes: number | undefined
  readonly actualBytes: number | undefined

  constructor(
    code: BoundedAssetErrorCode,
    message: string,
    details?: { readonly maxBytes?: number; readonly actualBytes?: number },
  ) {
    super(message)
    this.name = 'BoundedAssetReadError'
    this.code = code
    this.maxBytes = details?.maxBytes
    this.actualBytes = details?.actualBytes
  }
}

export interface BoundedAssetFileHandle {
  stat(): Promise<{ readonly size: number; isFile(): boolean }>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ readonly bytesRead: number }>
  close(): Promise<void>
}

export interface ReadBoundedAssetOptions {
  readonly chunkSize?: number
  readonly openHandle?: (filePath: string, flags: number) => Promise<BoundedAssetFileHandle>
}

/**
 * Open and read a regular asset file with a strict byte bound to prevent
 * unbounded memory allocation from oversized or concurrently growing files.
 * Uses `O_RDONLY | O_NOFOLLOW` on Unix to guard against symlink swaps after `realpath`.
 */
export async function readBoundedAssetFile(
  filePath: string,
  maxBytes: number = MAX_SKIN_ASSET_BYTES,
  options: ReadBoundedAssetOptions = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`Invalid maxBytes limit: ${maxBytes}`)
  }
  const chunkSize = options.chunkSize ?? SKIN_ASSET_READ_CHUNK_BYTES
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(`Invalid chunkSize: ${chunkSize}`)
  }

  const openFlags = fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const openFn = options.openHandle ?? ((targetPath: string, flags: number) => open(targetPath, flags))
  const handle = await openFn(filePath, openFlags)

  try {
    const st = await handle.stat()
    if (!st.isFile()) {
      throw new BoundedAssetReadError('NOT_FILE', 'Skin asset is not a regular file')
    }
    if (st.size > maxBytes) {
      throw new BoundedAssetReadError('TOO_LARGE', 'Skin asset exceeds maximum size limit', {
        maxBytes,
        actualBytes: st.size,
      })
    }

    const readLimit = maxBytes + 1
    const scratch = Buffer.allocUnsafe(Math.min(chunkSize, readLimit))
    const chunks: Buffer[] = []
    let totalBytes = 0

    while (true) {
      const remaining = readLimit - totalBytes
      const toRead = Math.min(scratch.length, remaining)
      const { bytesRead } = await handle.read(scratch, 0, toRead, null)
      if (bytesRead <= 0) break
      totalBytes += bytesRead
      if (totalBytes > maxBytes) {
        throw new BoundedAssetReadError('TOO_LARGE', 'Skin asset exceeds maximum size limit', {
          maxBytes,
          actualBytes: totalBytes,
        })
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }

    if (chunks.length === 0) return Buffer.alloc(0)
    if (chunks.length === 1) return chunks[0]!
    return Buffer.concat(chunks, totalBytes)
  } finally {
    await handle.close()
  }
}

const ALLOWED_ASSET_MIME: Readonly<Record<string, string>> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

export interface OfflineSkinsPluginConfig {
  readonly offlineOnly?: boolean
  readonly defaultTheme?: string
  readonly dshHome?: string
  readonly bundledSkinsDir?: string
  readonly blockedMarketHosts?: readonly string[]
  readonly maxAssetBytes?: number
  readonly assetReadOptions?: ReadBoundedAssetOptions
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
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Strictly fail-closed owner authentication guard for offline-skins HTTP endpoints.
 * Rejects missing connection service (503), rejected admissions (401/403), and any
 * non-owner or undefined principal kind (403).
 */
export function enforceSkinsOwnerAdmission(
  conn: HostConnection | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  const admission = conn.admit(req)
  if (!admission || typeof admission !== 'object') {
    return { status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return { status: 403, error: 'Owner privilege required for offline skins' }
  }
  return null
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
      skins: skins.map((s) => {
        const bgLight = s.backgroundMedia.light
          ? {
              url: buildSkinAssetUrl(s.id, s.backgroundMedia.light.relPath),
              ...(s.backgroundMedia.light.scrim ? { scrim: s.backgroundMedia.light.scrim } : {}),
            }
          : undefined
        const bgDark = s.backgroundMedia.dark
          ? {
              url: buildSkinAssetUrl(s.id, s.backgroundMedia.dark.relPath),
              ...(s.backgroundMedia.dark.scrim ? { scrim: s.backgroundMedia.dark.scrim } : {}),
            }
          : undefined
        return {
          id: s.id,
          name: s.name,
          nameEn: s.nameEn,
          version: s.version,
          accent: s.accent,
          themeColorLight: s.themeColorLight,
          themeColorDark: s.themeColorDark,
          cssText: rewriteSkinCssAssetUrls(s.cssText, s.id),
          patchesCssText: rewriteSkinCssAssetUrls(s.patchesCssText, s.id),
          ...((bgLight || bgDark)
            ? {
                backgroundMedia: {
                  ...(bgLight ? { light: bgLight } : {}),
                  ...(bgDark ? { dark: bgDark } : {}),
                },
              }
            : {}),
        }
      }),
      warnings: errors,
    }
  }

  const maxAssetBytes = (
    typeof config.maxAssetBytes === 'number'
    && Number.isSafeInteger(config.maxAssetBytes)
    && config.maxAssetBytes >= 0
  )
    ? Math.min(config.maxAssetBytes, MAX_SKIN_ASSET_BYTES)
    : MAX_SKIN_ASSET_BYTES

  const serveSkinAsset = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      return
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const prefix = `${API_ASSETS_PREFIX}/`
    if (!pathname.startsWith(prefix)) {
      sendJson(res, 404, { ok: false, error: 'Asset not found' })
      return
    }
    const rest = pathname.slice(prefix.length)
    const slashIdx = rest.indexOf('/')
    if (slashIdx <= 0 || slashIdx >= rest.length - 1) {
      sendJson(res, 400, { ok: false, error: 'Invalid skin asset path' })
      return
    }

    let skinId: string
    let relPath: string
    try {
      skinId = decodeURIComponent(rest.slice(0, slashIdx))
      const rawSegments = rest.slice(slashIdx + 1).split('/')
      const decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg))
      if (
        decodedSegments.length === 0
        || decodedSegments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0'))
      ) {
        sendJson(res, 403, { ok: false, error: 'Refused unsafe asset subpath' })
        return
      }
      relPath = decodedSegments.join('/')
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed URL encoding in asset path' })
      return
    }

    if (!SKIN_ID_RE.test(skinId)) {
      sendJson(res, 400, { ok: false, error: 'Invalid skin id' })
      return
    }

    const mime = ALLOWED_ASSET_MIME[extname(relPath).toLowerCase()]
    if (!mime) {
      sendJson(res, 415, { ok: false, error: 'Unsupported skin asset media type' })
      return
    }

    const { skins } = await scanOfflineSkins(dirs)
    const skin = skins.find((s) => s.id === skinId)
    if (!skin) {
      sendJson(res, 404, { ok: false, error: `Unknown skin: ${skinId}` })
      return
    }

    let safeFilePath: string
    try {
      safeFilePath = await resolveSafeSkinAsset(skin.rootDir, relPath)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const isNotFound = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      sendJson(res, isNotFound ? 404 : 403, { ok: false, error: isNotFound ? 'Asset not found' : msg })
      return
    }

    let data: Buffer
    try {
      data = await readBoundedAssetFile(safeFilePath, maxAssetBytes, config.assetReadOptions)
    } catch (err) {
      if (err instanceof BoundedAssetReadError) {
        if (err.code === 'TOO_LARGE') {
          sendJson(res, 413, { ok: false, error: 'Skin asset exceeds maximum size limit' })
          return
        }
        sendJson(res, 404, { ok: false, error: 'Asset not found' })
        return
      }
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendJson(res, 404, { ok: false, error: 'Asset not found' })
        return
      }
      if (code === 'ELOOP' || code === 'EMLINK') {
        sendJson(res, 403, { ok: false, error: 'Refused symlink skin asset' })
        return
      }
      throw err
    }

    const headers: Record<string, string> = {
      'content-type': mime,
      'content-length': String(data.length),
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
    }
    if (mime === 'image/svg+xml') {
      headers['content-security-policy'] = "default-src 'none'; sandbox"
    }
    res.writeHead(200, headers)
    res.end(req.method === 'HEAD' ? undefined : data)
  }

  const disposers: Array<() => void> = []
  const isCordisContext = typeof ctx.inject === 'function'

  const resolveConnection = (wsCtx: OfflineSkinsHostContext): HostConnection | undefined => {
    try {
      if (typeof wsCtx.reflect?.get === 'function') {
        const val = wsCtx.reflect.get('connection')
        if (val !== undefined) return val as HostConnection
      }
      if (typeof ctx.reflect?.get === 'function') {
        const val = ctx.reflect.get('connection')
        if (val !== undefined) return val as HostConnection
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

    const registerCatalog = () => wsCtx.webServer!.register({
      kind: 'exact',
      path: API_CATALOG_PATH,
      handler: async (req, res) => {
        try {
          const authError = enforceSkinsOwnerAdmission(resolveConnection(wsCtx), req)
          if (authError) {
            sendJson(res, authError.status, { ok: false, error: authError.error })
            return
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

    const registerAssets = () => wsCtx.webServer!.register({
      kind: 'prefix',
      path: API_ASSETS_PREFIX,
      handler: async (req, res) => {
        try {
          const authError = enforceSkinsOwnerAdmission(resolveConnection(wsCtx), req)
          if (authError) {
            sendJson(res, authError.status, { ok: false, error: authError.error })
            return
          }
          await serveSkinAsset(req, res)
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
    })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerCatalog, 'dsh-mygo-offline-skins: catalog route')
      wsCtx.effect(registerAssets, 'dsh-mygo-offline-skins: asset route')
    } else {
      const off1 = registerCatalog()
      if (typeof off1 === 'function') disposers.push(off1)
      const off2 = registerAssets()
      if (typeof off2 === 'function') disposers.push(off2)
    }
  }

  if (isCordisContext) {
    ctx.inject!(['webServer', 'connection'], (child) => {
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

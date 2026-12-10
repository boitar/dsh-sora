/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-brand`.
 *
 * Injects brand metadata (`window.__DSH_MYGO_BRAND__`) and favicon markup into
 * DSH's `index.html` via `webserver/index-inject`, and serves a static SVG
 * favicon route at `/api/dsh-mygo/brand/favicon.svg`.
 * @module @dsh-mygo/dsh-brand
 */

import { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, svgToDataUri } from './logo.ts'

export { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, svgToDataUri }

export const name = 'dsh-mygo-brand'
export const FAVICON_ROUTE_PATH = '/api/dsh-mygo/brand/favicon.svg'

export interface BrandPluginConfig {
  readonly brandName?: string
  readonly svgIcon?: string
}

interface IndexInjection {
  readonly kind: string
  readonly [key: string]: unknown
}

interface HostWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (
      req: { method?: string },
      res: {
        writeHead: (status: number, headers?: Record<string, string>) => void
        end: (body?: string) => void
      },
    ) => void
  }): () => void
}

export interface BrandHostContext {
  readonly webServer?: HostWebServer
  readonly inject?: (deps: readonly string[], callback: (child: BrandHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: (table: IndexInjection[]) => void) => (() => void) | void
}

function resolveSvg(customSvg?: string): string {
  if (typeof customSvg === 'string') {
    const trimmed = customSvg.trim()
    if (trimmed.startsWith('<svg') && !/<script[\s>]/i.test(trimmed)) {
      return trimmed
    }
  }
  return DEFAULT_BRAND_SVG
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function apply(ctx: BrandHostContext, config: BrandPluginConfig = {}): () => void {
  const brandName = (typeof config.brandName === 'string' && config.brandName.trim())
    ? config.brandName.trim()
    : DEFAULT_BRAND_NAME
  const svgMarkup = resolveSvg(config.svgIcon)
  const svgDataUri = svgToDataUri(svgMarkup)

  const disposers: Array<() => void> = []

  const mountOnContext = (hostCtx: BrandHostContext): void => {
    if (typeof hostCtx.on === 'function') {
      const off = hostCtx.on('webserver/index-inject', (table) => {
        if (!Array.isArray(table)) return
        table.push({
          kind: 'global',
          name: '__DSH_MYGO_BRAND__',
          value: {
            name: brandName,
            svgDataUri,
            faviconPath: FAVICON_ROUTE_PATH,
          },
        })
        table.push({
          kind: 'html',
          placement: 'head',
          html: `<link rel="icon" type="image/svg+xml" href="${escapeHtmlAttr(svgDataUri)}" />`,
        })
      })
      if (typeof off === 'function') disposers.push(off)
    }

    if (hostCtx.webServer && typeof hostCtx.webServer.register === 'function') {
      const registerRoute = () => hostCtx.webServer!.register({
        kind: 'exact',
        path: FAVICON_ROUTE_PATH,
        handler(req, res) {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('Method Not Allowed')
            return
          }
          res.writeHead(200, {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=3600',
            'content-security-policy': "script-src 'none'",
          })
          res.end(req.method === 'HEAD' ? undefined : svgMarkup)
        },
      })

      if (typeof hostCtx.effect === 'function') {
        hostCtx.effect(registerRoute, 'dsh-mygo-brand: favicon route')
      } else {
        const off = registerRoute()
        if (typeof off === 'function') disposers.push(off)
      }
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (child) => {
      mountOnContext(child)
    })
  } else {
    mountOnContext(ctx)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

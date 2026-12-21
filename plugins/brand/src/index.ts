/**
 * Cordis host plugin entrypoint for `@dsh-sora/dsh-brand`.
 *
 * Injects brand metadata (`window.__DSH_SORA_BRAND__`) and favicon markup into
 * DSH's `index.html` via `webserver/index-inject`, and serves a static SVG
 * favicon route at `/api/dsh-sora/brand/favicon.svg`.
 * @module @dsh-sora/dsh-brand
 */

import { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, svgToDataUri } from './logo.ts'

export { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, svgToDataUri }

export const name = 'dsh-sora-brand'
export const BRAND_RELEASE_VERSION = 'v0.2.5-rc'
export const FAVICON_ROUTE_PATH = '/api/dsh-sora/brand/favicon.svg'
export const MAX_FEEDBACK_LENGTH = 120

export interface BrandPluginConfig {
  readonly brandName?: string
  readonly svgIcon?: string
  /** Optional preferred initial locale (e.g. "zh"); omitted follows browser language. Never overrides user-saved preference. */
  readonly defaultLocale?: string
  /** Optional feedback or contact value displayed on the About page (trimmed, max 120 chars; defaults to ""). */
  readonly feedback?: string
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

/**
 * Resolve the brand SVG icon from build-time trusted configuration.
 * Custom SVGs are injected only at build/packaging time via local trusted
 * overlay assets (`apply_overlay.py` / `brand_icons.py`); the `<svg` / `<script`
 * guard below is a defense-in-depth sanity check, not a general-purpose XSS sanitizer.
 */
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

/**
 * Safely serialize arbitrary JSON data for embedding inside an inline HTML
 * `<script>` tag, escaping `<`, `>`, `&`, U+2028, and U+2029 so `</script>`
 * or JS line-separator breakout is impossible.
 */
export function serializeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

export function buildBrandHeadBootstrapScript(payload: {
  readonly name: string
  readonly version: string
  readonly svgDataUri: string
  readonly faviconPath: string
  readonly defaultLocale?: string
  readonly feedback?: string
}): string {
  const payloadJson = serializeJsonForInlineScript(payload)
  const nameJson = serializeJsonForInlineScript(payload.name)
  return (
    '(function(){'
    + `var b=${payloadJson};`
    + 'globalThis.__DSH_SORA_BRAND__=b;'
    + `if(typeof document!=="undefined"){document.title=${nameJson};}`
    + '})();'
  )
}

function resolveDefaultLocale(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(trimmed)) {
    return trimmed
  }
  return undefined
}

export function resolveFeedback(raw?: string): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  if (!cleaned) return ''
  return cleaned.length > MAX_FEEDBACK_LENGTH
    ? cleaned.slice(0, MAX_FEEDBACK_LENGTH).trim()
    : cleaned
}

function buildLocaleBootstrapScript(defaultLocale?: string): string {
  const preferredJson = defaultLocale ? serializeJsonForInlineScript(defaultLocale) : 'null'
  return (
    '(function(){'
    + 'if(globalThis.__DSH_LOCALE__!==undefined)return;'
    + `var pref=${preferredJson};`
    + 'globalThis.__DSH_LOCALE__={'
    + 'read:async function(){'
    + 'var langs=[];'
    + 'if(pref)langs.push(pref);'
    + 'var nav=typeof navigator!=="undefined"?navigator:null;'
    + 'if(nav&&Array.isArray(nav.languages)){for(var i=0;i<nav.languages.length;i++){if(typeof nav.languages[i]==="string"&&nav.languages[i])langs.push(nav.languages[i]);}}'
    + 'if(nav&&typeof nav.language==="string"&&nav.language)langs.push(nav.language);'
    + 'return{languages:langs,preference:null};'
    + '},'
    + 'onChange:function(){}'
    + '};'
    + '})();'
  )
}

export function apply(ctx: BrandHostContext, config: BrandPluginConfig = {}): () => void {
  const brandName = (typeof config.brandName === 'string' && config.brandName.trim())
    ? config.brandName.trim()
    : DEFAULT_BRAND_NAME
  const svgMarkup = resolveSvg(config.svgIcon)
  const svgDataUri = svgToDataUri(svgMarkup)
  const defaultLocale = resolveDefaultLocale(config.defaultLocale)
  const feedback = resolveFeedback(config.feedback)

  const disposers: Array<() => void> = []

  const mountOnContext = (hostCtx: BrandHostContext): void => {
    if (typeof hostCtx.on === 'function') {
      const off = hostCtx.on('webserver/index-inject', (table) => {
        if (!Array.isArray(table)) return
        const brandPayload = {
          name: brandName,
          version: BRAND_RELEASE_VERSION,
          svgDataUri,
          faviconPath: FAVICON_ROUTE_PATH,
          ...(defaultLocale ? { defaultLocale } : {}),
          ...(feedback ? { feedback } : {}),
        }
        table.push({
          kind: 'global',
          name: '__DSH_SORA_BRAND__',
          value: brandPayload,
        })
        table.push({
          kind: 'script',
          placement: 'head',
          text: buildBrandHeadBootstrapScript(brandPayload),
        })
        table.push({
          kind: 'script',
          placement: 'head',
          text: buildLocaleBootstrapScript(defaultLocale),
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
        hostCtx.effect(registerRoute, 'dsh-sora-brand: favicon route')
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

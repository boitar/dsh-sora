/**
 * Offline local skin loader compatible with `@linxin666/dsh-client-ui-skin-center@0.4.24`
 * (`$DSH_HOME/skins/<id>/skin.json` + scoped CSS + local background media).
 *
 * Strictly zero external network calls: blocks `dsh-market.com` and any remote
 * URLs in skin manifests or CSS references.
 * @module @dsh-mygo/dsh-offline-skins/skin-loader
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ThemeAppearance } from './themes.ts'

export const BLOCKED_MARKET_HOSTS: readonly string[] = [
  'dsh-market.com',
  'www.dsh-market.com',
  'api.dsh-market.com',
] as const

export interface SkinBackgroundVariant {
  readonly type: string
  readonly src: string
  readonly scrim?: string
}

export interface SkinManifestV2 {
  readonly skinManifestVersion?: number
  readonly id: string
  readonly name: string
  readonly nameEn?: string
  readonly author?: string
  readonly tagline?: string
  readonly description?: string
  readonly version?: string
  readonly accent?: string
  readonly order?: number
  readonly contributes?: {
    readonly stylesheet?: string
    readonly patches?: string
    readonly backgroundMedia?: {
      readonly light?: SkinBackgroundVariant
      readonly dark?: SkinBackgroundVariant
    }
  }
}

export const API_ASSETS_PREFIX = '/api/dsh-mygo/offline-skins/assets'

export interface LoadedOfflineSkin {
  readonly id: string
  readonly name: string
  readonly nameEn: string
  readonly version: string
  readonly accent: string
  readonly rootDir: string
  readonly cssText: string
  readonly patchesCssText: string
  readonly backgroundMedia: {
    readonly light?: { readonly filePath: string; readonly relPath: string; readonly scrim?: string }
    readonly dark?: { readonly filePath: string; readonly relPath: string; readonly scrim?: string }
  }
  readonly themeColorLight: string
  readonly themeColorDark: string
}

/** Return true if a URL targets a blocked online skin marketplace or non-loopback remote origin. */
export function isBlockedMarketUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) return false
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (BLOCKED_MARKET_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) {
      return true
    }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return trimmed.toLowerCase().includes('dsh-market.com')
  }
}

/** Validate a relative asset path inside a skin directory (no traversal, no external URLs). */
export async function resolveSafeSkinAsset(skinDir: string, relAsset: string): Promise<string> {
  if (!relAsset || relAsset.includes('\0') || isAbsolute(relAsset) || isBlockedMarketUrl(relAsset)) {
    throw new Error(`Refusing unsafe or remote skin asset path: ${relAsset}`)
  }
  const realRoot = await realpath(skinDir)
  const candidate = resolve(realRoot, relAsset)
  const realCand = await realpath(candidate)
  const rel = relative(realRoot, realCand)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refusing skin asset escaping directory: ${relAsset}`)
  }
  const st = await stat(realCand)
  if (!st.isFile()) {
    throw new Error(`Skin asset is not a file: ${relAsset}`)
  }
  return realCand
}

/** Build the authenticated local API asset URL for a validated relative path inside a skin directory. */
export function buildSkinAssetUrl(skinId: string, relPath: string, assetBasePrefix: string = API_ASSETS_PREFIX): string {
  const cleanRel = relPath
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
  const segments = cleanRel.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (segments.length === 0 || segments.some((seg) => seg === '..')) {
    return 'none'
  }
  const encodedRel = segments.map((seg) => encodeURIComponent(seg)).join('/')
  return `${assetBasePrefix.replace(/\/+$/, '')}/${encodeURIComponent(skinId)}/${encodedRel}`
}

/**
 * Sanitize offline CSS and rewrite every safe local relative `url(...)`
 * (e.g. `url(assets/foo.webp)` or `url("./assets/foo.webp")`) to the authenticated
 * local asset route `/api/dsh-mygo/offline-skins/assets/<skinId>/<relPath>`.
 * All remote (`http:`, `https:`, `//`), `dsh-market.com`, and traversal URLs stay blocked as `none`.
 */
export function rewriteSkinCssAssetUrls(
  css: string,
  skinId: string,
  assetBasePrefix: string = API_ASSETS_PREFIX,
): string {
  const sanitized = sanitizeOfflineCss(css)
  return sanitized.replace(
    /url\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\s*\)/gi,
    (fullMatch, rawArg: string) => {
      if (!isSafeOfflineCssUrl(rawArg)) return 'none'
      let unquoted = rawArg.trim()
      if (
        (unquoted.startsWith('"') && unquoted.endsWith('"'))
        || (unquoted.startsWith("'") && unquoted.endsWith("'"))
      ) {
        unquoted = unquoted.slice(1, -1)
      }
      const decoded = decodeCssEscapes(unquoted).replace(/[\u0000-\u001f\u007f]/g, '').trim()
      if (decoded.startsWith('#') || /^data:/i.test(decoded)) {
        return fullMatch
      }
      // Strip optional query/hash from local relative file path when building route URL.
      const [filePart] = decoded.split(/[?#]/)
      const rewritten = buildSkinAssetUrl(skinId, filePart ?? '', assetBasePrefix)
      return rewritten === 'none' ? 'none' : `url("${rewritten}")`
    },
  )
}

/** Decode CSS backslash escapes (CSS Syntax Level 3) to defeat obfuscated URL schemes. */
export function decodeCssEscapes(input: string): string {
  // Drop escaped line breaks first.
  const unfolded = input.replace(/\\\r?\n/g, '')
  return unfolded.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f])/g, (_m, hex?: string, ch?: string) => {
    if (hex) {
      const codePoint = parseInt(hex, 16)
      if (!Number.isFinite(codePoint) || codePoint === 0 || codePoint > 0x10ffff) {
        return '\uFFFD'
      }
      return String.fromCodePoint(codePoint)
    }
    return ch ?? ''
  })
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i

/**
 * Strict allowlist for CSS URLs in offline mode:
 * - Decodes CSS escapes and strips comments/control chars before inspection.
 * - Rejects `http:`, `https:`, protocol-relative `//host`, `javascript:`, `file:`,
 *   `ftp:`, `ws:`, `data:image/svg+xml`, path traversal `..`, and any `dsh-market.com`.
 * - Allows only safe local relative paths, `#fragment` refs, or raster `data:image/*;base64,`.
 */
export function isSafeOfflineCssUrl(rawValue: string): boolean {
  const withoutComments = rawValue.replace(/\/\*[\s\S]*?\*\//g, '').trim()
  let unquoted = withoutComments
  if (
    (unquoted.startsWith('"') && unquoted.endsWith('"'))
    || (unquoted.startsWith("'") && unquoted.endsWith("'"))
  ) {
    unquoted = unquoted.slice(1, -1)
  }

  const decoded = decodeCssEscapes(unquoted).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (decoded.length === 0) return false
  if (decoded.toLowerCase().includes('dsh-market.com')) return false

  // Fragment-only local references (e.g. clip-path: url(#mask))
  if (decoded.startsWith('#')) return true

  // Block protocol-relative URLs (`//evil.com/...` or `\\evil.com/...`) and root-absolute paths
  if (decoded.startsWith('//') || decoded.startsWith('\\\\') || decoded.startsWith('/')) {
    return false
  }

  // Block all schemes except strict raster base64 data URIs (no SVG scripts)
  if (SCHEME_PREFIX_RE.test(decoded)) {
    return SAFE_DATA_IMAGE_RE.test(decoded)
  }

  // Relative local asset path: forbid path traversal segments (`..`) and Windows drive prefixes
  if (/^[a-z]:/i.test(decoded)) return false
  const normalizedSegments = decoded.replace(/\\/g, '/').split(/[?#]/)[0]!.split('/')
  if (normalizedSegments.some((seg) => seg === '..')) {
    return false
  }
  return true
}

/**
 * Sanitize loaded CSS by stripping comment obfuscation, removing any external or
 * unsafe `@import` rules (including `//host` and CSS-escaped schemes), and replacing
 * any disallowed `url(...)` with `none`.
 */
export function sanitizeOfflineCss(css: string): string {
  // 1. Remove CSS comments so comment-split tokens (`u/*x*/rl(...)`, `ht/*x*/tp://`) cannot bypass guards.
  let out = css.replace(/\/\*[\s\S]*?\*\//g, '')

  // 2. Decode escaped `@import` / `url` keywords if obfuscated with CSS hex escapes.
  out = out.replace(/@(?:[a-zA-Z]|\\[0-9a-fA-F]{1,6}[ \t]?|\\[^\r\n])+/g, (tok) => {
    const decoded = decodeCssEscapes(tok)
    return decoded.toLowerCase() === '@import' ? '@import' : tok
  })
  out = out.replace(/(?:[a-zA-Z]|\\[0-9a-fA-F]{1,6}[ \t]?|\\[^\r\n])+\s*\(/g, (tok) => {
    const parenIdx = tok.lastIndexOf('(')
    const name = decodeCssEscapes(tok.slice(0, parenIdx)).trim()
    return name.toLowerCase() === 'url' ? 'url(' : tok
  })

  // 3. Sanitize `@import url(...)` and `@import "..."` / `@import '...'` (handling quotes with parens).
  out = out.replace(
    /@import\s+(?:url\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\s*\)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))[^;]*;?/gi,
    (fullMatch, urlArg?: string, strArg?: string) => {
      const target = (urlArg ?? strArg ?? '').trim()
      return isSafeOfflineCssUrl(target) ? fullMatch : '/* blocked remote @import */'
    },
  )

  // 4. Sanitize every `url(...)` value against the offline allowlist (properly matching quoted strings containing `)`).
  out = out.replace(
    /url\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*)\s*\)/gi,
    (fullMatch, arg: string) => {
      return isSafeOfflineCssUrl(arg) ? fullMatch : 'none'
    },
  )

  return out
}

function normalizeHexColor(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase()
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]!
    const g = trimmed[2]!
    const b = trimmed[3]!
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  return fallback
}

/**
 * Compute light & dark base background colors for `<meta name="theme-color">`
 * from a skin's accent or CSS `--dsh-bg` declarations.
 */
export function deriveSkinThemeColors(
  manifest: SkinManifestV2,
  cssText: string,
): { readonly light: string; readonly dark: string } {
  const accent = normalizeHexColor(manifest.accent, '#4a5fa8')
  const r = parseInt(accent.slice(1, 3), 16)
  const g = parseInt(accent.slice(3, 5), 16)
  const b = parseInt(accent.slice(5, 7), 16)

  // Softly tinted light/dark chrome colors derived from accent when CSS lacks explicit overrides.
  const mix = (a: number, target: number, ratio: number): string =>
    Math.round(a * ratio + target * (1 - ratio)).toString(16).padStart(2, '0')

  const defaultLight = `#${mix(r, 248, 0.08)}${mix(g, 250, 0.08)}${mix(b, 252, 0.08)}`
  const defaultDark = `#${mix(r, 15, 0.14)}${mix(g, 18, 0.14)}${mix(b, 28, 0.14)}`

  const explicitBg = /--dsh-bg\s*:\s*(#[0-9a-fA-F]{3,6})/.exec(cssText)?.[1]
  if (explicitBg) {
    const hex = normalizeHexColor(explicitBg, defaultDark)
    const lum = hexLuminance(hex)
    return lum < 128
      ? { light: defaultLight, dark: hex }
      : { light: hex, dark: defaultDark }
  }

  return { light: defaultLight, dark: defaultDark }
}

export function hexLuminance(hex: string): number {
  const norm = normalizeHexColor(hex, '#0f172a')
  const r = parseInt(norm.slice(1, 3), 16)
  const g = parseInt(norm.slice(3, 5), 16)
  const b = parseInt(norm.slice(5, 7), 16)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function pickSkinThemeColor(skin: LoadedOfflineSkin, appearance: ThemeAppearance): string {
  return appearance === 'light' ? skin.themeColorLight : skin.themeColorDark
}

/** Load one offline skin directory (`<skinsDir>/<id>/skin.json`). */
export async function loadOfflineSkin(skinDir: string): Promise<LoadedOfflineSkin> {
  const realSkinDir = await realpath(skinDir)
  const manifestPath = join(realSkinDir, 'skin.json')
  const rawManifest = await readFile(manifestPath, 'utf8')
  const manifest = JSON.parse(rawManifest) as SkinManifestV2

  if (!manifest || typeof manifest.id !== 'string' || manifest.id.trim().length === 0) {
    throw new Error(`Invalid skin.json in ${realSkinDir}: missing id`)
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(manifest.id)) {
    throw new Error(`Unsafe skin id in ${manifestPath}: ${manifest.id}`)
  }

  let cssText = ''
  if (manifest.contributes?.stylesheet) {
    const cssPath = await resolveSafeSkinAsset(realSkinDir, manifest.contributes.stylesheet)
    cssText = sanitizeOfflineCss(await readFile(cssPath, 'utf8'))
  }

  let patchesCssText = ''
  if (manifest.contributes?.patches) {
    const patchesPath = await resolveSafeSkinAsset(realSkinDir, manifest.contributes.patches)
    patchesCssText = sanitizeOfflineCss(await readFile(patchesPath, 'utf8'))
  }

  const bgMedia: {
    light?: { readonly filePath: string; readonly relPath: string; readonly scrim?: string }
    dark?: { readonly filePath: string; readonly relPath: string; readonly scrim?: string }
  } = {}

  for (const variant of ['light', 'dark'] as const) {
    const media = manifest.contributes?.backgroundMedia?.[variant]
    if (media?.src) {
      const assetPath = await resolveSafeSkinAsset(realSkinDir, media.src)
      bgMedia[variant] = {
        filePath: assetPath,
        relPath: media.src.replace(/\\/g, '/').replace(/^\.\/+/, ''),
        ...(media.scrim ? { scrim: media.scrim } : {}),
      }
    }
  }

  const colors = deriveSkinThemeColors(manifest, `${cssText}\n${patchesCssText}`)
  return {
    id: manifest.id,
    name: manifest.name || manifest.id,
    nameEn: manifest.nameEn || manifest.name || manifest.id,
    version: manifest.version || '0.1.0',
    accent: normalizeHexColor(manifest.accent, '#4a5fa8'),
    rootDir: realSkinDir,
    cssText,
    patchesCssText,
    backgroundMedia: bgMedia,
    themeColorLight: colors.light,
    themeColorDark: colors.dark,
  }
}

/** Discover all valid offline skins installed under `$DSH_HOME/skins/` (plus optional bundled dir). */
export async function scanOfflineSkins(
  skinsDirs: readonly string[],
): Promise<{ readonly skins: LoadedOfflineSkin[]; readonly errors: Array<{ dir: string; message: string }> }> {
  const byId = new Map<string, LoadedOfflineSkin>()
  const errors: Array<{ dir: string; message: string }> = []

  for (const baseDir of skinsDirs) {
    let entries
    try {
      entries = await readdir(baseDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const fullDir = join(baseDir, entry.name)
      try {
        const skin = await loadOfflineSkin(fullDir)
        byId.set(skin.id, skin)
      } catch (err) {
        errors.push({
          dir: fullDir,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  return {
    skins: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
    errors,
  }
}

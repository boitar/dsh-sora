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
    readonly light?: { readonly filePath: string; readonly scrim?: string }
    readonly dark?: { readonly filePath: string; readonly scrim?: string }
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
async function resolveSafeSkinAsset(skinDir: string, relAsset: string): Promise<string> {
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

/** Sanitize loaded CSS to strip any remote `url(https://...)` or `@import` external pings. */
export function sanitizeOfflineCss(css: string): string {
  return css
    .replace(/@import\s+(?:url\()?['"]?https?:\/\/[^;]+;?/gi, '/* blocked remote @import */')
    .replace(/url\(\s*['"]?https?:\/\/[^)]+\)/gi, 'none')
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
    light?: { readonly filePath: string; readonly scrim?: string }
    dark?: { readonly filePath: string; readonly scrim?: string }
  } = {}

  for (const variant of ['light', 'dark'] as const) {
    const media = manifest.contributes?.backgroundMedia?.[variant]
    if (media?.src) {
      const assetPath = await resolveSafeSkinAsset(realSkinDir, media.src)
      bgMedia[variant] = {
        filePath: assetPath,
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

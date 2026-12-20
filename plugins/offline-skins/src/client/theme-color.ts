/**
 * Zero-flicker DOM theme injector, custom offline background CSS variable
 * controller, & `<meta name="theme-color">` synchronizer for
 * `@dsh-sora/dsh-offline-skins`.
 *
 * Updates `<style id="dsh-sora-offline-theme-css">` in-place so live slider
 * and color-picker dragging never detaches DOM nodes or interrupts pointer
 * focus/capture. Hand-tuned flagship themes apply their curated tokens
 * directly without re-deriving.
 *
 * @module @dsh-sora/dsh-offline-skins/client/theme-color
 */

import {
  derivePaletteTokens,
  validatePaletteContrast,
  type CorePalette,
  type DerivedPaletteTokens,
  type ThemeAppearance,
} from '../color-engine.ts'
import {
  CUSTOM_BACKGROUND_CSS,
  CUSTOM_THEME_ID,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  MINIMAL_SHELL_CSS,
  getBuiltinThemeById,
  renderPaletteVariablesCss,
  resolveMigratedThemeId,
} from '../themes.ts'

export const THEME_STYLE_ELEMENT_ID = 'dsh-sora-offline-theme-css'
export const SHELL_STYLE_ELEMENT_ID = 'dsh-sora-minimal-shell-css'
export const CUSTOM_BG_STYLE_ELEMENT_ID = 'dsh-sora-custom-bg-override-css'
export const API_BACKGROUND_CURRENT_URL = './api/dsh-sora/offline-skins/background/current'

export interface ClientCustomBackground {
  readonly fileName: string
  readonly mimeType: string
  readonly revision: string
  readonly opacity: number
  readonly blurPx: number
  readonly surfaceOpacity: number
}

export interface DocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    style: {
      colorScheme?: string
      setProperty?(name: string, value: string): void
      removeProperty?(name: string): void
    }
  }
  readonly body?: {
    toggleAttribute?(name: string, force?: boolean): boolean
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
  } | null
  readonly head?: {
    appendChild(node: unknown): unknown
  } | null
  getElementById(id: string): { id: string; textContent: string | null } | null
  querySelector?(selector: string): { setAttribute(name: string, value: string): void; getAttribute?(name: string): string | null } | null
  createElement(tag: string): {
    id: string
    textContent: string | null
    setAttribute(name: string, value: string): void
  }
}

export function ensureStyleTag(doc: DocumentLike, id: string, cssText: string): void {
  let el = doc.getElementById(id)
  if (!el && doc.head) {
    el = doc.createElement('style')
    el.id = id
    doc.head.appendChild(el)
  }
  if (el && el.textContent !== cssText) {
    el.textContent = cssText
  }
}

export function syncThemeColorMeta(doc: DocumentLike, hexColor: string): void {
  if (!doc.head) return
  let meta = doc.querySelector ? doc.querySelector('meta[name="theme-color"]') : null
  if (!meta) {
    const created = doc.createElement('meta')
    created.setAttribute('name', 'theme-color')
    doc.head.appendChild(created)
    meta = created
  }
  meta.setAttribute('content', hexColor)
}

export function syncDshAppearance(doc: DocumentLike, appearance: ThemeAppearance): void {
  const isDark = appearance === 'dark'
  doc.documentElement.setAttribute('data-dsh-appearance', appearance)
  doc.documentElement.setAttribute('data-ds-theme-source', appearance)
  doc.documentElement.style.colorScheme = appearance
  if (doc.body) {
    if (typeof doc.body.toggleAttribute === 'function') {
      doc.body.toggleAttribute('data-ds-dark-theme', isDark)
    } else if (isDark) {
      doc.body.setAttribute('data-ds-dark-theme', '')
    } else {
      doc.body.removeAttribute('data-ds-dark-theme')
    }
  }
}

function clampVal(v: number, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  if (v < min) return min
  if (v > max) return max
  return v
}

export function buildBackgroundImageUrl(revision: string): string {
  const safeRev = /^[a-zA-Z0-9_-]{4,64}$/.test(revision) ? revision : ''
  return safeRev
    ? `${API_BACKGROUND_CURRENT_URL}?v=${encodeURIComponent(safeRev)}`
    : API_BACKGROUND_CURRENT_URL
}

/**
 * Apply or clear custom offline background image CSS variables on `<html>`.
 * Preserves VDI zero-filter default: `data-dsh-bg-blur="on"` is set ONLY when
 * `blurPx > 0` so `blurPx === 0` keeps `filter: none; inset: 0`.
 */
export function applyCustomBackgroundToDocument(
  doc: DocumentLike | undefined,
  bg: ClientCustomBackground | null | undefined,
): void {
  if (!doc) return
  const root = doc.documentElement
  const style = root.style

  if (!bg || typeof bg.revision !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(bg.revision)) {
    root.removeAttribute('data-dsh-bg')
    root.removeAttribute('data-dsh-bg-blur')
    style.removeProperty?.('--dsh-custom-bg-image')
    style.removeProperty?.('--dsh-custom-bg-opacity')
    style.removeProperty?.('--dsh-custom-bg-blur')
    style.removeProperty?.('--dsh-bg-surface-alpha')
    return
  }

  const opacity = clampVal(bg.opacity, 0.04, 0.45, 0.18)
  const blurPx = Math.round(clampVal(bg.blurPx, 0, 24, 0))
  const surfaceAlpha = clampVal(bg.surfaceOpacity, 0.78, 0.98, 0.88)
  const imgUrl = buildBackgroundImageUrl(bg.revision)

  root.setAttribute('data-dsh-bg', 'custom')
  if (blurPx > 0) {
    root.setAttribute('data-dsh-bg-blur', 'on')
  } else {
    root.removeAttribute('data-dsh-bg-blur')
  }

  style.setProperty?.('--dsh-custom-bg-image', `url("${imgUrl}")`)
  style.setProperty?.('--dsh-custom-bg-opacity', String(opacity))
  style.setProperty?.('--dsh-custom-bg-blur', `${blurPx}px`)
  style.setProperty?.('--dsh-bg-surface-alpha', String(surfaceAlpha))
}

/**
 * Apply pre-resolved (hand-tuned or derived) semantic tokens to the document
 * in-place with zero flash and native titlebar `<meta name="theme-color">` sync.
 * Ensures `CUSTOM_BACKGROUND_CSS` is always mounted AFTER theme variables.
 */
export function applyDerivedTokensToDocument(
  doc: DocumentLike,
  themeId: string,
  tokens: DerivedPaletteTokens,
): DerivedPaletteTokens {
  ensureStyleTag(doc, SHELL_STYLE_ELEMENT_ID, MINIMAL_SHELL_CSS)
  ensureStyleTag(doc, THEME_STYLE_ELEMENT_ID, renderPaletteVariablesCss(themeId, tokens))
  ensureStyleTag(doc, CUSTOM_BG_STYLE_ELEMENT_ID, CUSTOM_BACKGROUND_CSS)
  doc.documentElement.removeAttribute('data-dsh-skin')
  doc.documentElement.setAttribute('data-dsh-theme', themeId)
  syncDshAppearance(doc, tokens.appearance)
  // Sync Go desktop shell native titlebar color with elevated chrome tone
  syncThemeColorMeta(doc, tokens.bgElevated)
  return tokens
}

/**
 * Resolve tokens for a 4-color core palette, optionally falling back safely to
 * the matching-polarity flagship palette when a legacy persisted custom theme
 * fails hard WCAG contrast gates.
 */
export function resolveRenderablePaletteTokens(
  palette: CorePalette,
  options?: { readonly enforceReadableFallback?: boolean },
): { readonly tokens: DerivedPaletteTokens; readonly fellBack: boolean } {
  const derived = derivePaletteTokens(palette)
  if (options?.enforceReadableFallback && !validatePaletteContrast(derived).ok) {
    const fallbackId = palette.appearance === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID
    const fallbackTheme = getBuiltinThemeById(fallbackId)!
    return { tokens: fallbackTheme.tokens, fellBack: true }
  }
  return { tokens: derived, fellBack: false }
}

/**
 * Apply any 4-color core palette (local JSON or custom live draft)
 * in-place with zero flash and native titlebar `<meta name="theme-color">` sync.
 */
export function applyPaletteTheme(
  doc: DocumentLike,
  themeId: string,
  palette: CorePalette,
  options?: { readonly enforceReadableFallback?: boolean },
): DerivedPaletteTokens {
  const { tokens } = resolveRenderablePaletteTokens(palette, options)
  return applyDerivedTokensToDocument(doc, themeId, tokens)
}

export function applyBuiltinTheme(
  doc: DocumentLike,
  themeId: string,
): { readonly themeId: string; readonly tokens: DerivedPaletteTokens } {
  const resolved = resolveMigratedThemeId(themeId)
  const theme = getBuiltinThemeById(resolved.themeId)!
  // Flagship palettes apply their hand-tuned tokens directly (taking priority over derivation).
  const tokens = applyDerivedTokensToDocument(doc, theme.id, theme.tokens)
  return { themeId: theme.id, tokens }
}

export function applyCustomPalette(
  doc: DocumentLike,
  palette: CorePalette,
  options?: { readonly enforceReadableFallback?: boolean },
): DerivedPaletteTokens {
  return applyPaletteTheme(doc, CUSTOM_THEME_ID, palette, options)
}

export function setPeekShellMode(doc: DocumentLike | undefined, active: boolean): void {
  if (!doc) return
  if (active) {
    doc.documentElement.setAttribute('data-dsh-peek-shell', 'true')
  } else {
    doc.documentElement.removeAttribute('data-dsh-peek-shell')
  }
}

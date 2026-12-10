/**
 * Zero-flicker DOM theme injector & `<meta name="theme-color">` synchronizer
 * for `@dsh-mygo/dsh-offline-skins`.
 *
 * Updates `<style id="dsh-mygo-offline-theme-css">` in-place so live slider
 * dragging never detaches DOM nodes or interrupts pointer capture.
 *
 * @module @dsh-mygo/dsh-offline-skins/client/theme-color
 */

import {
  derivePaletteTokens,
  type CorePalette,
  type DerivedPaletteTokens,
  type ThemeAppearance,
} from '../color-engine.ts'
import {
  CUSTOM_THEME_ID,
  MINIMAL_SHELL_CSS,
  getBuiltinThemeById,
  renderPaletteVariablesCss,
  resolveMigratedThemeId,
} from '../themes.ts'

export const THEME_STYLE_ELEMENT_ID = 'dsh-mygo-offline-theme-css'
export const SHELL_STYLE_ELEMENT_ID = 'dsh-mygo-minimal-shell-css'

export interface DocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    style: { colorScheme?: string }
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

/**
 * Apply any 4-color core palette (builtin, local JSON, or custom live draft)
 * in-place with zero flash and native titlebar `<meta name="theme-color">` sync.
 */
export function applyPaletteTheme(
  doc: DocumentLike,
  themeId: string,
  palette: CorePalette,
): DerivedPaletteTokens {
  const tokens = derivePaletteTokens(palette)
  ensureStyleTag(doc, SHELL_STYLE_ELEMENT_ID, MINIMAL_SHELL_CSS)
  ensureStyleTag(doc, THEME_STYLE_ELEMENT_ID, renderPaletteVariablesCss(themeId, tokens))
  doc.documentElement.removeAttribute('data-dsh-skin')
  doc.documentElement.setAttribute('data-dsh-theme', themeId)
  syncDshAppearance(doc, tokens.appearance)
  // Sync Go desktop shell native titlebar color with elevated chrome tone
  syncThemeColorMeta(doc, tokens.bgElevated)
  return tokens
}

export function applyBuiltinTheme(
  doc: DocumentLike,
  themeId: string,
): { readonly themeId: string; readonly tokens: DerivedPaletteTokens } {
  const resolved = resolveMigratedThemeId(themeId)
  const theme = getBuiltinThemeById(resolved.themeId)!
  const tokens = applyPaletteTheme(doc, theme.id, theme)
  return { themeId: theme.id, tokens }
}

export function applyCustomPalette(
  doc: DocumentLike,
  palette: CorePalette,
): DerivedPaletteTokens {
  return applyPaletteTheme(doc, CUSTOM_THEME_ID, palette)
}

export function setPeekShellMode(doc: DocumentLike | undefined, active: boolean): void {
  if (!doc) return
  if (active) {
    doc.documentElement.setAttribute('data-dsh-peek-shell', 'true')
  } else {
    doc.documentElement.removeAttribute('data-dsh-peek-shell')
  }
}

/**
 * Browser `<meta name="theme-color">` synchronization and offline stylesheet
 * injection for `@dsh-mygo/dsh-offline-skins`.
 *
 * Updating `<meta name="theme-color">` automatically triggers the Go desktop
 * shell's `egoist/mygo` `OnThemeColorChanged` -> `Theme.SetSource` native
 * titlebar synchronization.
 * @module @dsh-mygo/dsh-offline-skins/client/theme-color
 */

import {
  BUILTIN_THEMES,
  findBuiltinTheme,
  renderBuiltinThemeCss,
  type BuiltinThemeDefinition,
  type ThemeAppearance,
} from '../themes.ts'

export const THEME_STYLE_ELEMENT_ID = 'dsh-mygo-offline-theme-css'
export const SKIN_STYLE_ELEMENT_ID = 'dsh-mygo-offline-skin-css'

export interface MinimalMetaElement {
  name?: string
  content: string
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
}

export interface MinimalStyleElement {
  id: string
  textContent: string | null
}

export interface MinimalDocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    style: { colorScheme?: string }
  }
  readonly head: {
    querySelector(selector: string): MinimalMetaElement | MinimalStyleElement | null
    appendChild(node: unknown): void
  }
  createElement(tag: 'meta'): MinimalMetaElement
  createElement(tag: 'style'): MinimalStyleElement
}

export interface ClientSkinDescriptor {
  readonly id: string
  readonly name: string
  readonly nameEn: string
  readonly accent: string
  readonly themeColorLight: string
  readonly themeColorDark: string
  readonly cssText: string
  readonly patchesCssText?: string
}

/** Update or create `<meta name="theme-color">` with the resolved hex background color. */
export function syncThemeColorMeta(doc: MinimalDocumentLike, colorHex: string): string {
  const normalized = /^#[0-9a-fA-F]{6}$/.test(colorHex.trim())
    ? colorHex.trim().toLowerCase()
    : '#0f172a'

  let meta = doc.head.querySelector('meta[name="theme-color"]') as MinimalMetaElement | null
  if (!meta) {
    meta = doc.createElement('meta')
    meta.setAttribute('name', 'theme-color')
    doc.head.appendChild(meta)
  }
  meta.content = normalized
  meta.setAttribute('content', normalized)
  return normalized
}

function upsertStyleTag(doc: MinimalDocumentLike, id: string, cssText: string): void {
  let styleEl = doc.head.querySelector(`style#${id}`) as MinimalStyleElement | null
  if (!styleEl) {
    styleEl = doc.createElement('style')
    styleEl.id = id
    doc.head.appendChild(styleEl)
  }
  styleEl.textContent = cssText
}

/** Apply one of the 10 lightweight CSS token themes and sync `<meta name="theme-color">`. */
export function applyBuiltinTheme(
  doc: MinimalDocumentLike,
  themeId: string,
): { readonly theme: BuiltinThemeDefinition; readonly themeColor: string } {
  const theme = findBuiltinTheme(themeId) ?? BUILTIN_THEMES[0]!
  doc.documentElement.setAttribute('data-dsh-theme', theme.id)
  doc.documentElement.removeAttribute('data-dsh-skin')
  doc.documentElement.setAttribute('data-dsh-appearance', theme.appearance)
  doc.documentElement.style.colorScheme = theme.appearance

  upsertStyleTag(doc, THEME_STYLE_ELEMENT_ID, renderBuiltinThemeCss(theme))
  upsertStyleTag(doc, SKIN_STYLE_ELEMENT_ID, '')

  const synced = syncThemeColorMeta(doc, theme.themeColor)
  return { theme, themeColor: synced }
}

/** Apply an offline local skin, clearing any active built-in theme state, and sync `<meta name="theme-color">`. */
export function applyOfflineSkin(
  doc: MinimalDocumentLike,
  skin: ClientSkinDescriptor,
  appearance: ThemeAppearance = 'dark',
): { readonly skinId: string; readonly appearance: ThemeAppearance; readonly themeColor: string } {
  doc.documentElement.removeAttribute('data-dsh-theme')
  doc.documentElement.setAttribute('data-dsh-skin', skin.id)
  doc.documentElement.setAttribute('data-dsh-appearance', appearance)
  doc.documentElement.style.colorScheme = appearance

  upsertStyleTag(doc, THEME_STYLE_ELEMENT_ID, '')
  const combinedCss = [skin.cssText, skin.patchesCssText ?? ''].filter(Boolean).join('\n\n')
  upsertStyleTag(doc, SKIN_STYLE_ELEMENT_ID, combinedCss)

  const targetColor = appearance === 'light' ? skin.themeColorLight : skin.themeColorDark
  const synced = syncThemeColorMeta(doc, targetColor)
  return { skinId: skin.id, appearance, themeColor: synced }
}

/**
 * Offline-safe fetch wrapper that refuses any request targeting `dsh-market.com`
 * so offline deployments never stall or error on online marketplace pings.
 */
export function createOfflineSafeFetch(
  baseFetch: (input: string | URL, init?: RequestInit) => Promise<Response>,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const raw = typeof input === 'string' ? input : input.toString()
    if (/(?:^|\/\/|[\w.-]+\.)dsh-market\.com(?:[:/]|$)/i.test(raw)) {
      throw new Error(`Offline mode blocked external skin market request: ${raw}`)
    }
    return await baseFetch(input, init)
  }
}

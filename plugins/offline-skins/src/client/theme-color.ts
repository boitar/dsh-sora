/**
 * Browser `<meta name="theme-color">` synchronization, DSH `data-ds-dark-theme`
 * appearance syncing, and offline stylesheet + backgroundMedia injection for
 * `@dsh-mygo/dsh-offline-skins`.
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

export interface MinimalBodyLike {
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  hasAttribute?(name: string): boolean
}

export interface MinimalDocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    style: { colorScheme?: string }
  }
  readonly body?: MinimalBodyLike | null
  readonly head: {
    querySelector(selector: string): MinimalMetaElement | MinimalStyleElement | null
    appendChild(node: unknown): void
  }
  createElement(tag: 'meta'): MinimalMetaElement
  createElement(tag: 'style'): MinimalStyleElement
}

export interface ClientSkinBackgroundMediaVariant {
  readonly url: string
  readonly scrim?: string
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
  readonly backgroundMedia?: {
    readonly light?: ClientSkinBackgroundMediaVariant
    readonly dark?: ClientSkinBackgroundMediaVariant
  }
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

/**
 * Synchronize DSH's native light/dark DOM attributes (`body[data-ds-dark-theme]`
 * and `html[data-ds-theme-source]`) so sidebar/popover/design-platform tokens
 * never mismatch our active dark or light theme/skin.
 */
export function syncDshAppearance(doc: MinimalDocumentLike, appearance: ThemeAppearance): void {
  doc.documentElement.setAttribute('data-dsh-appearance', appearance)
  doc.documentElement.setAttribute('data-ds-theme-source', appearance)
  doc.documentElement.style.colorScheme = appearance
  if (doc.body) {
    if (appearance === 'dark') {
      doc.body.setAttribute('data-ds-dark-theme', '')
    } else {
      doc.body.removeAttribute('data-ds-dark-theme')
    }
  }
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

/** Apply one of the 10 lightweight CSS token themes and sync DSH appearance + `<meta name="theme-color">`. */
export function applyBuiltinTheme(
  doc: MinimalDocumentLike,
  themeId: string,
): { readonly theme: BuiltinThemeDefinition; readonly themeColor: string } {
  const theme = findBuiltinTheme(themeId) ?? BUILTIN_THEMES[0]!
  doc.documentElement.setAttribute('data-dsh-theme', theme.id)
  doc.documentElement.removeAttribute('data-dsh-skin')
  syncDshAppearance(doc, theme.appearance)

  upsertStyleTag(doc, THEME_STYLE_ELEMENT_ID, renderBuiltinThemeCss(theme))
  upsertStyleTag(doc, SKIN_STYLE_ELEMENT_ID, '')

  const synced = syncThemeColorMeta(doc, theme.themeColor)
  return { theme, themeColor: synced }
}

/**
 * Build offline compatibility CSS for local skins:
 *  - Renders `contributes.backgroundMedia[appearance]` cleanly behind the translucent DSH shell.
 *  - Supplies static asset CSS variables that upstream `hooks.mjs` sets at runtime (e.g. blueprint).
 *  - Protects `[data-composer-card]` controls in `maid-atelier` so the decorative border-image frame
 *    never flashes solid black or obscures workspace/mode selector buttons.
 */
function buildSkinCompatCss(skin: ClientSkinDescriptor, appearance: ThemeAppearance): string {
  const blocks: string[] = []
  const bg = skin.backgroundMedia?.[appearance] ?? skin.backgroundMedia?.dark ?? skin.backgroundMedia?.light

  // Ensure DSH body/root tokens yield cleanly to the skin palette and backdrop.
  if (bg?.url) {
    const safeUrl = bg.url.replace(/"/g, '%22')
    const bgLayer = bg.scrim ? `${bg.scrim}, url("${safeUrl}")` : `url("${safeUrl}")`
    blocks.push(`
html[data-dsh-skin="${skin.id}"] {
  --dsw-skin-scrim: 0.45;
}
html[data-dsh-skin="${skin.id}"] body {
  background-color: transparent !important;
  position: relative;
}
html[data-dsh-skin="${skin.id}"] body::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background-image: ${bgLayer};
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
}
html[data-dsh-skin="${skin.id}"] body > #root,
html[data-dsh-skin="${skin.id}"] body > #app,
html[data-dsh-skin="${skin.id}"] [data-shell] {
  position: relative;
  z-index: 1;
}
`)
  }

  // Blueprint skin expects --dsh-bp-fill-url / --dsh-bp-line-url (normally set by hooks.mjs).
  if (skin.id === 'blueprint') {
    blocks.push(`
html[data-dsh-skin="blueprint"] body {
  --dsh-bp-fill-url: url("/api/dsh-mygo/offline-skins/assets/blueprint/assets/whale-fill.png");
  --dsh-bp-line-url: url("/api/dsh-mygo/offline-skins/assets/blueprint/assets/whale-line.png");
}
`)
  }

  // Maid Atelier: keep decorative composer border transparent as fallback and ensure interactive
  // composer buttons (workspace picker, mode selector, send button) stay above decorative pseudo-elements.
  if (skin.id === 'maid-atelier') {
    blocks.push(`
html[data-dsh-skin="maid-atelier"] [data-composer-card] {
  position: relative;
}
html[data-dsh-skin="maid-atelier"] [data-composer-card]::before {
  border-color: transparent !important;
  z-index: 0 !important;
  pointer-events: none !important;
}
html[data-dsh-skin="maid-atelier"] [data-composer-card] > * {
  position: relative;
  z-index: 2;
}
html[data-dsh-skin="maid-atelier"] [data-composer-dock],
html[data-dsh-skin="maid-atelier"] [data-composer-card] button {
  position: relative;
  z-index: 3;
}
`)
  }

  return blocks.join('\n')
}

/** Apply an offline local skin, clearing any active built-in theme state, and sync DSH appearance + `<meta name="theme-color">`. */
export function applyOfflineSkin(
  doc: MinimalDocumentLike,
  skin: ClientSkinDescriptor,
  appearance: ThemeAppearance = 'dark',
): { readonly skinId: string; readonly appearance: ThemeAppearance; readonly themeColor: string } {
  doc.documentElement.removeAttribute('data-dsh-theme')
  doc.documentElement.setAttribute('data-dsh-skin', skin.id)
  syncDshAppearance(doc, appearance)

  upsertStyleTag(doc, THEME_STYLE_ELEMENT_ID, '')
  const compatCss = buildSkinCompatCss(skin, appearance)
  const combinedCss = [skin.cssText, skin.patchesCssText ?? '', compatCss].filter(Boolean).join('\n\n')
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

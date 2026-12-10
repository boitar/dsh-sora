/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-offline-skins`.
 *
 * Mounts two prominent bilingual UI entrypoints using real DSH `slots` & `locale`:
 *   1. Sidebar quick button (`sidebar.footer.action`) -> opens theme/skin picker modal
 *   2. Settings section (`settings.section`) -> full offline theme & skin gallery
 *
 * Applying any theme or local skin immediately updates CSS custom properties and
 * `<meta name="theme-color">` (which triggers native titlebar color sync in Go MyGo).
 * @module @dsh-mygo/dsh-offline-skins/client
 */

import { BUILTIN_THEMES, type ThemeAppearance } from '../themes.ts'
import { OFFLINE_SKINS_MESSAGES, resolveLocale, t, type SupportedLocale } from './locales.ts'
import {
  applyBuiltinTheme,
  applyOfflineSkin,
  createOfflineSafeFetch,
  SKIN_STYLE_ELEMENT_ID,
  syncDshAppearance,
  syncThemeColorMeta,
  THEME_STYLE_ELEMENT_ID,
  type ClientSkinDescriptor,
  type MinimalDocumentLike,
} from './theme-color.ts'

export * from './locales.ts'
export * from './theme-color.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const SETTINGS_PANEL_ID = 'dsh-mygo-offline-skins'
export const SIDEBAR_TRIGGER_ID = 'dsh-mygo-offline-skins-trigger'
export const LOCALE_NAMESPACE = 'offlineSkins'

const STORAGE_KEY = 'dsh-mygo:offline-skins:selection:v1'
const STYLE_TAG_ID = 'dsh-mygo-offline-skins-ui-styles'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

interface LocaleServiceLike {
  register?(
    ns: string,
    langOrMap: string | Record<string, Record<string, string>>,
    dict?: Record<string, string>,
  ): (() => void) | void
  registerNamespace?(ns: string, messages: Record<string, Record<string, string>>): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

export interface OfflineSkinsClientContext {
  readonly document?: MinimalDocumentLike
  readonly defaultTheme?: string
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly settings?: {
    registerPanel?: (panel: {
      readonly id: string
      readonly titleKey: string
      readonly namespace: string
      readonly order?: number
      readonly themes: typeof BUILTIN_THEMES
    }) => (() => void) | void
  }
}

interface PersistedSelection {
  readonly kind: 'none' | 'theme' | 'skin'
  readonly id: string
  readonly appearance: ThemeAppearance
}

function readSelection(): PersistedSelection | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedSelection>
    if (parsed.kind === 'none' || parsed.kind === 'theme' || parsed.kind === 'skin') {
      return {
        kind: parsed.kind,
        id: typeof parsed.id === 'string' ? parsed.id : '',
        appearance: parsed.appearance === 'light' ? 'light' : 'dark',
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return null
}

function writeSelection(sel: PersistedSelection): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sel))
  } catch {
    // Ignore storage write errors
  }
}

function detectCurrentDomAppearance(doc?: MinimalDocumentLike): ThemeAppearance {
  try {
    if (doc?.body?.hasAttribute?.('data-ds-dark-theme')) return 'dark'
    const attr = doc?.documentElement?.getAttribute?.('data-dsh-appearance')
    if (attr === 'dark' || attr === 'light') return attr
  } catch {
    // Ignore DOM inspection errors
  }
  return 'light'
}

export function resetOfflineAppearance(doc: MinimalDocumentLike): void {
  doc.documentElement.removeAttribute('data-dsh-theme')
  doc.documentElement.removeAttribute('data-dsh-skin')
  doc.documentElement.removeAttribute('data-dsh-appearance')
  doc.documentElement.removeAttribute('data-ds-theme-source')
  doc.documentElement.style.colorScheme = ''
  const tEl = doc.head.querySelector(`style#${THEME_STYLE_ELEMENT_ID}`) as { textContent: string | null } | null
  if (tEl) tEl.textContent = ''
  const sEl = doc.head.querySelector(`style#${SKIN_STYLE_ELEMENT_ID}`) as { textContent: string | null } | null
  if (sEl) sEl.textContent = ''
}

function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    if (typeof localeSvc?.getSnapshot === 'function') {
      const snap = localeSvc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof localeSvc?.current === 'function') return resolveLocale(localeSvc.current())
    if (typeof localeSvc?.current === 'string') return resolveLocale(localeSvc.current)
    if (typeof localeSvc?.locale === 'string') return resolveLocale(localeSvc.locale)
  } catch {
    // Fallback
  }
  const navLang = typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'
  return resolveLocale(navLang)
}

function resolveCatalogUrl(): string {
  if (typeof window !== 'undefined' && window.location) {
    return new URL('./api/dsh-mygo/offline-skins/catalog', window.location.href).toString()
  }
  return '/api/dsh-mygo/offline-skins/catalog'
}

const UI_CSS = `
.dsh-mygo-os-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 6px 10px;
  border: none;
  border-radius: var(--dsw-radius-md, 10px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-mygo-os-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
}
.dsh-mygo-os-btn--rail {
  justify-content: center;
  padding: 6px 0;
}
.dsh-mygo-os-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9998;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.55));
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.dsh-mygo-os-modal {
  width: min(820px, 94vw);
  max-height: 86vh;
  overflow-y: auto;
  background: var(--dsw-alias-bg-layer-2, var(--dsh-bg-elevated, #181b22));
  color: var(--dsw-alias-label-primary, var(--dsh-fg, #eef2f6));
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  border-radius: var(--dsw-radius-panel, 16px);
  box-shadow: var(--dsw-elevation-prominent, 0 24px 60px rgba(0, 0, 0, 0.45));
  padding: 22px 24px;
}
.dsh-mygo-os-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
}
.dsh-mygo-os-panel h2 { margin: 0; font-size: 17px; font-weight: 600; }
.dsh-mygo-os-panel h3 { margin: 0 0 8px; font-size: 13.5px; font-weight: 600; }
.dsh-mygo-os-sub {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary, #94a3b8);
  font-size: 12.5px;
}
.dsh-mygo-os-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-mygo-os-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-mygo-os-chip {
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  cursor: pointer;
}
.dsh-mygo-os-chip[aria-pressed="true"] {
  background: var(--dsh-accent, #3b82f6);
  color: var(--dsh-accent-fg, #ffffff);
  border-color: transparent;
}
.dsh-mygo-os-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 10px;
}
.dsh-mygo-os-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
  min-width: 0;
}
.dsh-mygo-os-card strong {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-mygo-os-card--active {
  border-color: var(--dsh-accent, #3b82f6);
  box-shadow: 0 0 0 1px var(--dsh-accent, #3b82f6);
}
.dsh-mygo-os-swatches {
  display: flex;
  align-items: center;
  gap: 5px;
}
.dsh-mygo-os-dot {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.35);
}
`

function ensureUiStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(STYLE_TAG_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_TAG_ID
  style.textContent = UI_CSS
  document.head.appendChild(style)
}

function renderPaletteIcon(React: ReactLike, size: number) {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      style: { flexShrink: 0, display: 'block' },
    },
    React.createElement('path', {
      d: 'M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z',
    }),
    React.createElement('circle', { cx: 13.5, cy: 6.5, r: 0.75, fill: 'currentColor' }),
    React.createElement('circle', { cx: 17.5, cy: 10.5, r: 0.75, fill: 'currentColor' }),
    React.createElement('circle', { cx: 8.5, cy: 7.5, r: 0.75, fill: 'currentColor' }),
    React.createElement('circle', { cx: 6.5, cy: 12.5, r: 0.75, fill: 'currentColor' }),
  )
}

function createInteractiveSkinsPanel(localeSvc?: LocaleServiceLike) {
  return function OfflineSkinsInteractivePanel(props?: { readonly hideHeading?: boolean }) {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)

    const initial = readSelection()
    const liveDoc = typeof document !== 'undefined' ? (document as unknown as MinimalDocumentLike) : undefined
    const [activeThemeId, setActiveThemeId] = React.useState<string | null>(
      initial?.kind === 'theme' ? initial.id : null,
    )
    const [activeSkinId, setActiveSkinId] = React.useState<string | null>(
      initial?.kind === 'skin' ? initial.id : null,
    )
    const [appearance, setAppearance] = React.useState<ThemeAppearance>(
      initial && initial.kind !== 'none'
        ? initial.appearance
        : detectCurrentDomAppearance(liveDoc),
    )
    const [themeColor, setThemeColor] = React.useState<string>(() => {
      const meta = liveDoc?.head?.querySelector?.('meta[name="theme-color"]') as { content?: string } | null
      return meta?.content && /^#[0-9a-f]{6}$/i.test(meta.content) ? meta.content : '#1e1e2e'
    })
    const [localSkins, setLocalSkins] = React.useState<readonly ClientSkinDescriptor[]>([])

    React.useEffect(() => {
      ensureUiStyles()
      let alive = true
      const safeFetch = createOfflineSafeFetch(fetch.bind(globalThis))
      safeFetch(resolveCatalogUrl(), { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { skins?: ClientSkinDescriptor[] } | null) => {
          if (!alive || !data || !Array.isArray(data.skins)) return
          setLocalSkins(data.skins)
        })
        .catch(() => {
          // Offline catalog unavailable; built-in 10 themes remain available.
        })
      return () => { alive = false }
    }, [])

    const handleSelectTheme = (themeId: string) => {
      if (typeof document === 'undefined') return
      const res = applyBuiltinTheme(document as unknown as MinimalDocumentLike, themeId)
      setActiveThemeId(res.theme.id)
      setActiveSkinId(null)
      setAppearance(res.theme.appearance)
      setThemeColor(res.themeColor)
      writeSelection({ kind: 'theme', id: res.theme.id, appearance: res.theme.appearance })
    }

    const handleSelectSkin = (skin: ClientSkinDescriptor, nextAppearance: ThemeAppearance = appearance) => {
      if (typeof document === 'undefined') return
      const res = applyOfflineSkin(document as unknown as MinimalDocumentLike, skin, nextAppearance)
      setActiveSkinId(res.skinId)
      setActiveThemeId(null)
      setAppearance(res.appearance)
      setThemeColor(res.themeColor)
      writeSelection({ kind: 'skin', id: res.skinId, appearance: res.appearance })
    }

    const handleAppearanceToggle = (next: ThemeAppearance) => {
      setAppearance(next)
      if (activeSkinId) {
        const found = localSkins.find((s) => s.id === activeSkinId)
        if (found) handleSelectSkin(found, next)
      } else if (!activeThemeId && typeof document !== 'undefined') {
        syncDshAppearance(document as unknown as MinimalDocumentLike, next)
        writeSelection({ kind: 'none', id: '', appearance: next })
      }
    }

    const handleResetDefault = () => {
      if (typeof document === 'undefined') return
      resetOfflineAppearance(document as unknown as MinimalDocumentLike)
      setActiveThemeId(null)
      setActiveSkinId(null)
      writeSelection({ kind: 'none', id: '', appearance })
    }

    return h(
      'section',
      { className: 'dsh-mygo-os-panel', 'aria-label': t(locale, 'panel.title') },
      !props?.hideHeading
        ? h(
            'header',
            null,
            h('h2', null, t(locale, 'panel.title')),
            h('p', { className: 'dsh-mygo-os-sub' }, t(locale, 'panel.subtitle')),
          )
        : null,
      h(
        'div',
        { className: 'dsh-mygo-os-bar' },
        h('span', { className: 'dsh-mygo-os-badge' }, t(locale, 'badge.offlineOnly')),
        h('span', { className: 'dsh-mygo-os-badge' }, t(locale, 'themeColor.label', { color: themeColor })),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-os-chip',
            'aria-pressed': appearance === 'dark',
            onClick: () => handleAppearanceToggle('dark'),
          },
          t(locale, 'appearance.dark'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-os-chip',
            'aria-pressed': appearance === 'light',
            onClick: () => handleAppearanceToggle('light'),
          },
          t(locale, 'appearance.light'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-os-chip',
            onClick: handleResetDefault,
          },
          t(locale, 'actions.resetDefault'),
        ),
      ),
      h(
        'div',
        null,
        h('h3', null, t(locale, 'section.builtinThemes')),
        h(
          'div',
          { className: 'dsh-mygo-os-grid' },
          ...BUILTIN_THEMES.map((theme) => {
            const isActive = activeThemeId === theme.id
            const label = locale === 'en' ? theme.nameEn : theme.nameZh
            return h(
              'div',
              {
                key: theme.id,
                className: isActive ? 'dsh-mygo-os-card dsh-mygo-os-card--active' : 'dsh-mygo-os-card',
              },
              h('strong', { style: { fontSize: '12.5px' } }, label),
              h(
                'div',
                { className: 'dsh-mygo-os-swatches' },
                h('span', { className: 'dsh-mygo-os-dot', style: { background: theme.tokens.bg } }),
                h('span', { className: 'dsh-mygo-os-dot', style: { background: theme.tokens.surface } }),
                h('span', { className: 'dsh-mygo-os-dot', style: { background: theme.tokens.accent } }),
                h('span', { className: 'dsh-mygo-os-dot', style: { background: theme.tokens.fg } }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-mygo-os-chip',
                  'aria-pressed': isActive,
                  onClick: () => handleSelectTheme(theme.id),
                },
                isActive ? t(locale, 'status.active') : t(locale, 'actions.apply'),
              ),
            )
          }),
        ),
      ),
      h(
        'div',
        null,
        h('h3', null, t(locale, 'section.localSkins')),
        localSkins.length === 0
          ? h('p', { className: 'dsh-mygo-os-sub' }, t(locale, 'empty.localSkins'))
          : h(
              'div',
              { className: 'dsh-mygo-os-grid' },
              ...localSkins.map((skin) => {
                const isActive = activeSkinId === skin.id
                const label = locale === 'en' ? skin.nameEn : skin.name
                return h(
                  'div',
                  {
                    key: skin.id,
                    className: isActive ? 'dsh-mygo-os-card dsh-mygo-os-card--active' : 'dsh-mygo-os-card',
                  },
                  h('strong', { style: { fontSize: '12.5px' } }, label),
                  h(
                    'div',
                    { className: 'dsh-mygo-os-swatches' },
                    h('span', { className: 'dsh-mygo-os-dot', style: { background: skin.accent } }),
                    h('span', { className: 'dsh-mygo-os-dot', style: { background: skin.themeColorDark } }),
                    h('span', { className: 'dsh-mygo-os-dot', style: { background: skin.themeColorLight } }),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-mygo-os-chip',
                      'aria-pressed': isActive,
                      onClick: () => handleSelectSkin(skin),
                    },
                    isActive ? t(locale, 'status.active') : t(locale, 'actions.apply'),
                  ),
                )
              }),
            ),
      ),
    )
  }
}

function createSidebarTrigger(
  PanelComponent: (props?: { readonly hideHeading?: boolean }) => unknown,
  localeSvc?: LocaleServiceLike,
) {
  return function OfflineSkinsSidebarTrigger(props: { readonly wide?: boolean }) {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)
    const wide = props?.wide !== false
    const [open, setOpen] = React.useState(false)

    React.useEffect(() => {
      ensureUiStyles()
      if (!open || typeof window === 'undefined') return
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') setOpen(false)
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [open])

    return h(
      'div',
      { style: { width: '100%' } },
      h(
        'button',
        {
          type: 'button',
          className: wide ? 'dsh-mygo-os-btn' : 'dsh-mygo-os-btn dsh-mygo-os-btn--rail',
          title: t(locale, 'sidebar.tooltip'),
          'aria-label': t(locale, 'sidebar.button'),
          'data-dsh-mygo-action': 'offline-skins',
          onClick: () => setOpen(true),
        },
        renderPaletteIcon(React, wide ? 16 : 18),
        wide ? h('span', null, t(locale, 'sidebar.button')) : null,
      ),
      open
        ? h(
            'div',
            {
              className: 'dsh-mygo-os-backdrop',
              role: 'dialog',
              'aria-modal': true,
              'aria-label': t(locale, 'panel.title'),
              onClick: (ev: { target: unknown; currentTarget: unknown }) => {
                if (ev.target === ev.currentTarget) setOpen(false)
              },
            },
            h(
              'div',
              { className: 'dsh-mygo-os-modal' },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' } },
                h(
                  'div',
                  null,
                  h('h2', { style: { margin: 0, fontSize: '18px' } }, t(locale, 'panel.title')),
                  h('p', { className: 'dsh-mygo-os-sub' }, t(locale, 'panel.subtitle')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-mygo-os-chip',
                    onClick: () => setOpen(false),
                  },
                  t(locale, 'modal.close'),
                ),
              ),
              h(PanelComponent, { hideHeading: true }),
            ),
          )
        : null,
    )
  }
}

export function apply(ctx: OfflineSkinsClientContext): () => void {
  const disposers: Array<() => void> = []

  // 1. Register zh/en dictionaries
  if (ctx.locale?.register) {
    const registerDicts = () => {
      const offZh = ctx.locale!.register!(LOCALE_NAMESPACE, 'zh', { ...OFFLINE_SKINS_MESSAGES.zh })
      const offEn = ctx.locale!.register!(LOCALE_NAMESPACE, 'en', { ...OFFLINE_SKINS_MESSAGES.en })
      return () => {
        if (typeof offZh === 'function') offZh()
        if (typeof offEn === 'function') offEn()
      }
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerDicts, 'dsh-mygo-offline-skins: dictionaries')
    } else {
      disposers.push(registerDicts())
    }
  } else if (ctx.locale?.registerNamespace) {
    const d = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
      zh: { ...OFFLINE_SKINS_MESSAGES.zh },
      en: { ...OFFLINE_SKINS_MESSAGES.en },
    })
    if (typeof d === 'function') disposers.push(d)
  }

  // 2. Restore previously chosen offline theme on real browser load
  // Note: never touch uninjected `ctx.document` / `ctx.settings` on a live Cordis context!
  const isCordisClient = Boolean(ctx.slots)
  const targetDoc = !isCordisClient && ctx.document
    ? ctx.document
    : (typeof document !== 'undefined' ? (document as unknown as MinimalDocumentLike) : undefined)
  if (targetDoc) {
    const saved = readSelection()
    if (saved?.kind === 'theme' && saved.id) {
      applyBuiltinTheme(targetDoc, saved.id)
    } else if (saved?.kind === 'skin' && saved.id) {
      // P1-3: Asynchronously restore previously selected offline skin across page reloads.
      if (typeof fetch === 'function') {
        const safeFetch = createOfflineSafeFetch(fetch.bind(globalThis))
        void safeFetch(resolveCatalogUrl(), { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { skins?: ClientSkinDescriptor[] } | null) => {
            if (!data || !Array.isArray(data.skins)) return
            const matched = data.skins.find((s) => s.id === saved.id)
            if (matched) {
              applyOfflineSkin(targetDoc, matched, saved.appearance)
            }
          })
          .catch(() => {
            // Best-effort offline skin restore; ignore transient boot fetch failure.
          })
      }
    } else if (!isCordisClient && ctx.document && ctx.defaultTheme) {
      applyBuiltinTheme(ctx.document, ctx.defaultTheme)
    }
  }

  // 3. Mount real DSH v0.2.2-rc.5 slots: sidebar footer quick button + Settings section
  if (ctx.slots?.inject && ctx.slots?.register) {
    const PanelComponent = createInteractiveSkinsPanel(ctx.locale)
    const SidebarTrigger = createSidebarTrigger(PanelComponent, ctx.locale)

    ctx.slots.inject('sidebar.footer.action', () =>
      ctx.slots!.register(
        {
          name: 'sidebar.footer.action',
          id: SIDEBAR_TRIGGER_ID,
          order: 20,
        },
        SidebarTrigger,
      ),
    )

    ctx.slots.inject('settings.section', () =>
      ctx.slots!.register(
        {
          name: 'settings.section',
          id: SETTINGS_PANEL_ID,
          order: 220,
          label: () => t(detectActiveLocale(ctx.locale), 'panel.title'),
        },
        PanelComponent,
      ),
    )
  }

  // Legacy test-harness compatibility (non-Cordis unit tests only)
  if (!isCordisClient && ctx.settings?.registerPanel) {
    const d = ctx.settings.registerPanel({
      id: SETTINGS_PANEL_ID,
      titleKey: 'panel.title',
      namespace: LOCALE_NAMESPACE,
      order: 65,
      themes: BUILTIN_THEMES,
    })
    if (typeof d === 'function') disposers.push(d)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

export { applyBuiltinTheme, applyOfflineSkin, createOfflineSafeFetch, syncThemeColorMeta }

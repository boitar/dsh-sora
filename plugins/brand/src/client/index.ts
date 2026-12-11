/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-brand`.
 *
 * Replaces official sidebar & hero brand artwork with the customizable emblem,
 * updates document title & favicon, and registers a bilingual "About / 关于"
 * settings section with release metadata and highlights.
 * @module @dsh-sora/dsh-brand/client
 */

import { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, svgToDataUri } from '../logo.ts'
import {
  BRAND_ABOUT_MESSAGES,
  resolveLocale,
  t,
  type BrandAboutLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export { BRAND_ABOUT_MESSAGES, resolveLocale, t } from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshSoraAbout'
export const ABOUT_SECTION_ID = 'dsh-sora-about'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useEffect?(effect: () => void | (() => void), deps?: readonly unknown[]): void
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

interface BrandRuntimePayload {
  readonly name?: string
  readonly svgDataUri?: string
  readonly feedback?: string
}

const MAX_FEEDBACK_LENGTH = 120

interface LocaleServiceLike {
  register?(
    ns: string,
    langOrMap: string | Record<string, Record<string, string>>,
    dict?: Record<string, string>,
  ): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

export interface BrandClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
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
    // Fallback to browser language
  }
  const navLang = typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'
  return resolveLocale(navLang)
}

export function readBrandRuntime(): {
  readonly name: string
  readonly svgDataUri: string
  readonly feedback: string
} {
  const g = globalThis as { __DSH_SORA_BRAND__?: BrandRuntimePayload }
  const payload = g.__DSH_SORA_BRAND__
  const name = typeof payload?.name === 'string' && payload.name.trim()
    ? payload.name.trim()
    : DEFAULT_BRAND_NAME
  const svgDataUri = typeof payload?.svgDataUri === 'string' && payload.svgDataUri.startsWith('data:image/svg+xml')
    ? payload.svgDataUri
    : svgToDataUri(DEFAULT_BRAND_SVG)
  const rawFeedback = typeof payload?.feedback === 'string'
    ? payload.feedback.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
    : ''
  const feedback = rawFeedback.length > MAX_FEEDBACK_LENGTH
    ? rawFeedback.slice(0, MAX_FEEDBACK_LENGTH).trim()
    : rawFeedback
  return { name, svgDataUri, feedback }
}

export function syncDocumentBrand(name: string, svgDataUri: string): void {
  if (typeof document === 'undefined') return
  try {
    document.title = name
    const existingIcons = document.querySelectorAll('link[rel~="icon"]')
    if (existingIcons.length > 0) {
      for (const el of existingIcons) {
        el.setAttribute('href', svgDataUri)
        el.setAttribute('type', 'image/svg+xml')
        el.removeAttribute('media')
      }
    } else if (document.head) {
      const link = document.createElement('link')
      link.rel = 'icon'
      link.type = 'image/svg+xml'
      link.href = svgDataUri
      document.head.appendChild(link)
    }
  } catch {
    // Non-fatal in headless / test DOM environments.
  }
}

export function BrandMark(props: { readonly size?: number }) {
  const React = getReact()
  const brand = readBrandRuntime()
  const px = typeof props?.size === 'number' && props.size > 0 ? props.size : 22
  const radius = Math.max(4, Math.round(px * 0.22))
  return React.createElement('img', {
    src: brand.svgDataUri,
    alt: brand.name,
    width: px,
    height: px,
    draggable: false,
    style: {
      width: `${px}px`,
      height: `${px}px`,
      borderRadius: `${radius}px`,
      display: 'block',
      flexShrink: 0,
      objectFit: 'contain',
    },
  })
}

export function BrandName() {
  const React = getReact()
  const brand = readBrandRuntime()
  return React.createElement(
    'span',
    {
      style: {
        fontWeight: 600,
        fontSize: '14px',
        lineHeight: '20px',
        letterSpacing: '-0.015em',
        color: 'var(--dsw-alias-label-primary, currentColor)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
    },
    brand.name,
  )
}

const ABOUT_STYLE_ID = 'dsh-sora-about-styles'
const ABOUT_CSS = `
.dsh-sora-about {
  display: flex;
  flex-direction: column;
  gap: 18px;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 1.6;
}
.dsh-sora-about__hero {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px 18px;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
}
.dsh-sora-about__title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.dsh-sora-about__sub {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, #94a3b8);
}
.dsh-sora-about__meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.dsh-sora-about__meta-card {
  padding: 11px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.05));
}
.dsh-sora-about__meta-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #94a3b8);
  margin-bottom: 3px;
}
.dsh-sora-about__meta-val {
  font-size: 13px;
  font-weight: 600;
  word-break: break-word;
}
.dsh-sora-about__card {
  padding: 15px 18px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.05));
}
.dsh-sora-about__card h3 {
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 600;
}
.dsh-sora-about__list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
`

function ensureAboutStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(ABOUT_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = ABOUT_STYLE_ID
  style.textContent = ABOUT_CSS
  document.head.appendChild(style)
}

const HIGHLIGHT_KEYS: readonly BrandAboutLocaleKey[] = [
  'about.highlight.1',
  'about.highlight.2',
  'about.highlight.3',
  'about.highlight.4',
  'about.highlight.5',
  'about.highlight.6',
]

function createAboutSection(localeSvc?: LocaleServiceLike) {
  return function AboutSettingsSection() {
    const React = getReact()
    const h = React.createElement
    const brand = readBrandRuntime()
    const locale = detectActiveLocale(localeSvc)

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        ensureAboutStyles()
      }, [])
    } else {
      ensureAboutStyles()
    }

    const metaRows: ReadonlyArray<readonly [BrandAboutLocaleKey, BrandAboutLocaleKey]> = [
      ['about.versionLabel', 'about.versionValue'],
      ['about.authorLabel', 'about.authorValue'],
      ['about.upstreamLabel', 'about.upstreamValue'],
      ['about.shellLabel', 'about.shellValue'],
      ['about.licenseLabel', 'about.licenseValue'],
    ]

    return h(
      'section',
      { className: 'dsh-sora-about', 'aria-label': t(locale, 'about.nav') },
      h(
        'header',
        { className: 'dsh-sora-about__hero' },
        h(BrandMark, { size: 56 }),
        h(
          'div',
          null,
          h('h2', { className: 'dsh-sora-about__title' }, brand.name),
          h('p', { className: 'dsh-sora-about__sub' }, t(locale, 'about.subtitle')),
        ),
      ),
      h(
        'div',
        { className: 'dsh-sora-about__meta' },
        ...metaRows.map(([labelKey, valKey]) =>
          h(
            'div',
            { key: labelKey, className: 'dsh-sora-about__meta-card' },
            h('div', { className: 'dsh-sora-about__meta-label' }, t(locale, labelKey)),
            h('div', { className: 'dsh-sora-about__meta-val' }, t(locale, valKey)),
          ),
        ),
        ...(brand.feedback
          ? [
              h(
                'div',
                { key: 'about.feedbackLabel', className: 'dsh-sora-about__meta-card' },
                h('div', { className: 'dsh-sora-about__meta-label' }, t(locale, 'about.feedbackLabel')),
                h(
                  'div',
                  { className: 'dsh-sora-about__meta-val', 'data-selectable': 'true' },
                  brand.feedback,
                ),
              ),
            ]
          : []),
      ),
      h(
        'div',
        { className: 'dsh-sora-about__card' },
        h('h3', null, t(locale, 'about.highlightsTitle')),
        h(
          'ul',
          { className: 'dsh-sora-about__list' },
          ...HIGHLIGHT_KEYS.map((key) => h('li', { key }, t(locale, key))),
        ),
      ),
    )
  }
}

export function apply(ctx: BrandClientContext): void {
  const brand = readBrandRuntime()
  syncDocumentBrand(brand.name, brand.svgDataUri)

  if (ctx.locale?.register) {
    const registerDicts = () => {
      const offZh = ctx.locale!.register!(LOCALE_NAMESPACE, 'zh', { ...BRAND_ABOUT_MESSAGES.zh })
      const offEn = ctx.locale!.register!(LOCALE_NAMESPACE, 'en', { ...BRAND_ABOUT_MESSAGES.en })
      return () => {
        if (typeof offZh === 'function') offZh()
        if (typeof offEn === 'function') offEn()
      }
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerDicts, 'dsh-sora-brand: about dictionaries')
    } else {
      registerDicts()
    }
  }

  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark', id: 'dsh-sora-brand-mark' }, BrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name', id: 'dsh-sora-brand-name' }, BrandName)
    }),
  )

  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark', id: 'dsh-sora-hero-mark' }, BrandMark),
  )

  const AboutSection = createAboutSection(ctx.locale)
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: ABOUT_SECTION_ID,
        order: 990,
        label: () => t(detectActiveLocale(ctx.locale), 'about.nav'),
      },
      AboutSection,
    ),
  )
}

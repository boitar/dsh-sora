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
  applyDshHome,
  waitForDshHome,
  fetchBridgeConfig,
  formatByteSize,
  inspectDshHome,
  pickTargetDirectory,
  type BridgeConfigState,
  type DSHHomeApplyMode,
  type DSHHomeInspectReport,
  type DSHHomeSource,
} from './dsh-home-bridge.ts'
import {
  BRAND_ABOUT_MESSAGES,
  resolveLocale,
  t,
  type BrandAboutLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export { BRAND_ABOUT_MESSAGES, resolveLocale, t } from './locales.ts'
export {
  applyDshHome,
  waitForDshHome,
  fetchBridgeConfig,
  formatByteSize,
  inspectDshHome,
  pickTargetDirectory,
} from './dsh-home-bridge.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshSoraAbout'
export const ABOUT_SECTION_ID = 'dsh-sora-about'
export const DATA_DIR_SETTING_ID = 'dsh-sora-data-dir'
export const DATA_DIR_SETTING_ORDER = 80

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState?<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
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
.dsh-sora-datadir {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 0;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
}
.dsh-sora-datadir__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.dsh-sora-datadir__title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-sora-datadir__title {
  font-size: 14px;
  font-weight: 600;
}
.dsh-sora-datadir__badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.1));
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-sora-datadir__desc {
  margin-top: 3px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #94a3b8);
}
.dsh-sora-datadir__path {
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06));
}
.dsh-sora-datadir__btn {
  padding: 6px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.32));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-sora-datadir__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-sora-datadir__btn--primary {
  background: var(--dsw-alias-brand-primary, #2563eb);
  border-color: transparent;
  color: #ffffff;
}
.dsh-sora-datadir__panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.26));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06));
}
.dsh-sora-datadir__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #94a3b8);
}
.dsh-sora-datadir__radio {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12.5px;
  cursor: pointer;
}
.dsh-sora-datadir__radio[data-disabled="true"] {
  opacity: 0.55;
  cursor: not-allowed;
}
.dsh-sora-datadir__warn {
  font-size: 12px;
  color: #d97706;
}
.dsh-sora-datadir__err {
  font-size: 12px;
  color: #dc2626;
}
.dsh-sora-datadir__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-sora-datadir-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.72);
  backdrop-filter: blur(6px);
  padding: 24px;
}
.dsh-sora-datadir-overlay__card {
  max-width: 440px;
  width: 100%;
  padding: 24px 26px;
  border-radius: 16px;
  background: var(--dsw-alias-bg-base, #111827);
  color: var(--dsw-alias-label-primary, #f8fafc);
  border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.28));
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: center;
}
.dsh-sora-datadir-overlay__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.dsh-sora-datadir-overlay__sub {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, #cbd5e1);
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

function sourceBadgeKey(source: DSHHomeSource): BrandAboutLocaleKey {
  switch (source) {
    case 'shell-config':
      return 'dataDir.source.shell-config'
    case 'env':
      return 'dataDir.source.env'
    case 'cli':
      return 'dataDir.source.cli'
    default:
      return 'dataDir.source.default'
  }
}

export function createDataDirectoryRow(localeSvc?: LocaleServiceLike) {
  return function DataDirectorySettingRow() {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)
    const useState = React.useState
      ?? (<T,>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => [
        typeof init === 'function' ? (init as () => T)() : init,
        () => {},
      ])

    const [bridge, setBridge] = useState<BridgeConfigState | null>(null)
    const [picking, setPicking] = useState(false)
    const [inspecting, setInspecting] = useState(false)
    const [report, setReport] = useState<DSHHomeInspectReport | null>(null)
    const [mode, setMode] = useState<DSHHomeApplyMode>('migrate')
    const [applying, setApplying] = useState(false)
    const [reconnecting, setReconnecting] = useState(false)
    const [errorText, setErrorText] = useState<string | null>(null)

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        ensureAboutStyles()
        let active = true
        void fetchBridgeConfig().then((cfg) => {
          if (active) setBridge(cfg)
        })
        return () => {
          active = false
        }
      }, [])
    } else {
      ensureAboutStyles()
    }

    if (!bridge || !bridge.available || !bridge.manageDshHome) {
      return null
    }

    const lockedHintKey: BrandAboutLocaleKey | null = !bridge.canChangeDshHome
      ? (bridge.dshHomeSource === 'cli' ? 'dataDir.lockedHint.cli' : 'dataDir.lockedHint.env')
      : null

    const onChooseFolder = async () => {
      if (!bridge.canChangeDshHome || !bridge.pickDirectory || picking || inspecting || applying) return
      setPicking(true)
      setErrorText(null)
      try {
        const picked = await pickTargetDirectory(bridge.csrfToken, t(locale, 'dataDir.pickerTitle'))
        if (picked.canceled || !picked.path) return
        setInspecting(true)
        const diag = await inspectDshHome(bridge.csrfToken, picked.path)
        setReport(diag)
        setMode(diag.canMigrate ? 'migrate' : 'switch')
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : t(locale, 'dataDir.error.pickFailed')
        setErrorText(msg)
      } finally {
        setPicking(false)
        setInspecting(false)
      }
    }

    const onApply = async () => {
      if (!report || applying) return
      const allowed = mode === 'migrate' ? report.canMigrate : report.canSwitch
      if (!allowed) return
      setApplying(true)
      setErrorText(null)
      try {
        const { opId } = await applyDshHome(bridge.csrfToken, report.targetDir, mode)
        if (opId) await waitForDshHome(bridge.csrfToken, opId)
        setReconnecting(true)
      } catch (err) {
        setApplying(false)
        const msg = err instanceof Error && err.message ? err.message : t(locale, 'dataDir.error.generic')
        setErrorText(msg)
      }
    }

    const onCancel = () => {
      if (applying) return
      setReport(null)
      setErrorText(null)
    }

    const canConfirm = Boolean(report && (mode === 'migrate' ? report.canMigrate : report.canSwitch))

    return h(
      'div',
      { className: 'dsh-sora-datadir', 'data-dsh-home-setting': 'true' },
      h(
        'div',
        { className: 'dsh-sora-datadir__head' },
        h(
          'div',
          { style: { flex: '1 1 260px', minWidth: 0 } },
          h(
            'div',
            { className: 'dsh-sora-datadir__title-row' },
            h('span', { className: 'dsh-sora-datadir__title' }, t(locale, 'dataDir.title')),
            h(
              'span',
              {
                className: 'dsh-sora-datadir__badge',
                'data-dsh-home-source': bridge.dshHomeSource,
              },
              t(locale, sourceBadgeKey(bridge.dshHomeSource)),
            ),
          ),
          h('div', { className: 'dsh-sora-datadir__desc' }, t(locale, 'dataDir.description')),
          h(
            'div',
            {
              className: 'dsh-sora-datadir__path',
              'data-selectable': 'true',
              'data-dsh-home-path': 'true',
            },
            bridge.dshHome,
          ),
          lockedHintKey
            ? h('div', { className: 'dsh-sora-datadir__warn', style: { marginTop: '6px' } }, t(locale, lockedHintKey))
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-sora-datadir__btn',
            'data-dsh-home-change': 'true',
            disabled: !bridge.canChangeDshHome || !bridge.pickDirectory || picking || inspecting || applying,
            onClick: () => {
              void onChooseFolder()
            },
          },
          picking ? t(locale, 'dataDir.picking') : t(locale, 'dataDir.changeButton'),
        ),
      ),
      inspecting ? h('div', { className: 'dsh-sora-datadir__desc' }, t(locale, 'dataDir.inspecting')) : null,
      report
        ? h(
            'div',
            { className: 'dsh-sora-datadir__panel', 'data-dsh-home-inspect': 'true' },
            h(
              'div',
              null,
              h('strong', { style: { fontSize: '12px' } }, t(locale, 'dataDir.targetLabel')),
              h(
                'div',
                { className: 'dsh-sora-datadir__path', 'data-selectable': 'true' },
                report.targetDir,
              ),
            ),
            h(
              'div',
              { className: 'dsh-sora-datadir__meta' },
              h('span', null, `${t(locale, 'dataDir.sourceSize')}: ${formatByteSize(report.sourceBytes)}`),
              h('span', null, `${t(locale, 'dataDir.freeSpace')}: ${formatByteSize(report.freeBytes)}`),
            ),
            report.blockedReason
              ? h('div', { className: 'dsh-sora-datadir__err' }, report.blockedReason)
              : report.targetExists && !report.targetEmpty
                ? h('div', { className: 'dsh-sora-datadir__warn' }, t(locale, 'dataDir.targetNonEmpty'))
                : report.migrateBlockedReason
                  ? h('div', { className: 'dsh-sora-datadir__warn' }, report.migrateBlockedReason)
                  : h('div', { className: 'dsh-sora-datadir__desc' }, t(locale, 'dataDir.targetEmpty')),
            !report.blockedReason
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                  h(
                    'label',
                    {
                      className: 'dsh-sora-datadir__radio',
                      'data-disabled': report.canMigrate ? undefined : 'true',
                    },
                    h('input', {
                      type: 'radio',
                      name: 'dsh-sora-dsh-home-mode',
                      value: 'migrate',
                      checked: mode === 'migrate',
                      disabled: !report.canMigrate || applying,
                      onChange: () => setMode('migrate'),
                    }),
                    h('span', null, t(locale, 'dataDir.mode.migrate')),
                  ),
                  h(
                    'label',
                    {
                      className: 'dsh-sora-datadir__radio',
                      'data-disabled': report.canSwitch ? undefined : 'true',
                    },
                    h('input', {
                      type: 'radio',
                      name: 'dsh-sora-dsh-home-mode',
                      value: 'switch',
                      checked: mode === 'switch',
                      disabled: !report.canSwitch || applying,
                      onChange: () => setMode('switch'),
                    }),
                    h('span', null, t(locale, 'dataDir.mode.switch')),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'dsh-sora-datadir__actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sora-datadir__btn dsh-sora-datadir__btn--primary',
                  'data-dsh-home-confirm': 'true',
                  disabled: !canConfirm || applying,
                  onClick: () => {
                    void onApply()
                  },
                },
                t(locale, 'dataDir.confirm'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sora-datadir__btn',
                  disabled: applying,
                  onClick: onCancel,
                },
                t(locale, 'dataDir.cancel'),
              ),
            ),
          )
        : null,
      errorText ? h('div', { className: 'dsh-sora-datadir__err' }, errorText) : null,
      applying
        ? h(
            'div',
            {
              className: 'dsh-sora-datadir-overlay',
              role: 'alertdialog',
              'aria-modal': 'true',
              'data-dsh-home-overlay': 'true',
            },
            h(
              'div',
              { className: 'dsh-sora-datadir-overlay__card' },
              h(
                'h3',
                { className: 'dsh-sora-datadir-overlay__title' },
                t(locale, reconnecting ? 'dataDir.overlay.reconnecting'
                  : mode === 'migrate' ? 'dataDir.overlay.title' : 'dataDir.overlay.switchTitle'),
              ),
              h('p', { className: 'dsh-sora-datadir-overlay__sub' }, t(locale, 'dataDir.overlay.subtitle')),
            ),
          )
        : null,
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

  const DataDirectoryRow = createDataDirectoryRow(ctx.locale)
  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register(
      {
        name: 'settings.general.item',
        id: DATA_DIR_SETTING_ID,
        order: DATA_DIR_SETTING_ORDER,
        locale: LOCALE_NAMESPACE,
      },
      DataDirectoryRow,
    ),
  )
}

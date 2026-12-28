/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-brand`.
 *
 * - Keeps `BrandMark` (`brand.svgDataUri` / `brand-logo.svg`) strictly scoped
 *   for favicon, desktop shell chrome, and the 56px About page hero emblem.
 * - Mounts the crisp theme-inverting geometric `SidebarBrandMark` (`›_` inside
 *   a rounded ink square driven by `--fg` / `--bg` / `--accent`) to
 *   `sidebar.brand.mark` and `conversation.hero.brand.mark`.
 * - Registers a high-craft bilingual "About / 关于" settings page with a
 *   rounded Hero card, responsive multi-column metadata grid (including
 *   conditional "问题反馈" card), and v0.3.0 highlights card.
 *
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
  computeTrayActivityStatus,
  createTrayStatusReporter,
  fetchTraySettings,
  normalizeWindowClosePolicy,
  syncTrayStatus,
  updateTrayPolicy,
  type RemoteScheduleCatalogLike,
  type RemoteScheduleSourceOptions,
  type SubscribableStoreLike,
  type TrayActivitySources,
  type TraySettingsState,
  type TrayStatusReporter,
  type TrayStatusSnapshot,
  type WindowClosePolicy,
} from './tray-bridge.ts'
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
export {
  TRAY_SETTINGS_PATH,
  TRAY_STATUS_PATH,
  computeTrayActivityStatus,
  createTrayStatusReporter,
  fetchTraySettings,
  normalizeWindowClosePolicy,
  syncTrayStatus,
  updateTrayPolicy,
  type SubscribableStoreLike,
  type TrayActivitySources,
  type TraySettingsState,
  type TrayStatusReporter,
  type TrayStatusSnapshot,
  type WindowClosePolicy,
} from './tray-bridge.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshSoraAbout'
export const ABOUT_SECTION_ID = 'dsh-sora-about'
export const WINDOW_CLOSE_POLICY_SETTING_ID = 'dsh-sora-window-close-policy'
export const WINDOW_CLOSE_POLICY_SETTING_ORDER = 70
export const DATA_DIR_SETTING_ID = 'dsh-sora-data-dir'
export const DATA_DIR_SETTING_ORDER = 80

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState?<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect?(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useRef?<T>(initial: T): { current: T }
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
  readonly version?: string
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

export interface RemoteServiceLike {
  readonly schedule?: RemoteScheduleCatalogLike
  $on?(event: string, listener: () => void): (() => void) | void
}

export interface BrandClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly sessions?: SubscribableStoreLike
  readonly sessionStatus?: SubscribableStoreLike
  readonly schedules?: SubscribableStoreLike
  readonly remote?: RemoteServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly on?: (event: string, listener: () => void) => (() => void) | void
  readonly inject?: (deps: readonly string[], callback: (scoped: BrandClientContext) => unknown) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

function safeGetClientService<T>(ctx: BrandClientContext, name: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(name)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(name)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  if (!ctx.reflect && typeof ctx.get !== 'function') {
    return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
  }
  return undefined
}

let activeTrayReporter: TrayStatusReporter | null = null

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
  readonly version: string
  readonly svgDataUri: string
  readonly feedback: string
} {
  const g = globalThis as { __DSH_SORA_BRAND__?: BrandRuntimePayload }
  const payload = g.__DSH_SORA_BRAND__
  const name = typeof payload?.name === 'string' && payload.name.trim()
    ? payload.name.trim()
    : DEFAULT_BRAND_NAME
  const version = typeof payload?.version === 'string' && payload.version.trim()
    ? payload.version.trim()
    : BRAND_ABOUT_MESSAGES.en['about.versionValue']
  const svgDataUri = typeof payload?.svgDataUri === 'string' && payload.svgDataUri.startsWith('data:image/svg+xml')
    ? payload.svgDataUri
    : svgToDataUri(DEFAULT_BRAND_SVG)
  const rawFeedback = typeof payload?.feedback === 'string'
    ? payload.feedback.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
    : ''
  const feedback = rawFeedback.length > MAX_FEEDBACK_LENGTH
    ? rawFeedback.slice(0, MAX_FEEDBACK_LENGTH).trim()
    : rawFeedback
  return { name, version, svgDataUri, feedback }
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

/**
 * Full brand artwork emblem (`brand.svgDataUri` / `brand-logo.svg`).
 * Scoped to the 56px About page hero while preserving desktop/favicon artwork.
 */
export function BrandMark(props: { readonly size?: number }) {
  const React = getReact()
  const brand = readBrandRuntime()
  const px = typeof props?.size === 'number' && props.size > 0 ? props.size : 56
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

/**
 * Theme-inverting geometric brand mark for `sidebar.brand.mark` and
 * `conversation.hero.brand.mark`: rounded ink square + `›` prompt + accent
 * cursor block, driven purely by CSS variables `--fg`, `--bg`, and `--accent`
 * so it stays crisp at 18px, 22px, and 32px in both light and dark themes.
 */
export function SidebarBrandMark(props: {
  readonly size?: number
  readonly className?: string
  readonly useSessions?: <T>(selector: (s: unknown) => T) => T
  readonly useSessionStatus?: <T>(selector: (m: unknown) => T) => T
  readonly useSchedules?: <T>(selector: (sc: unknown) => T) => T
}) {
  const React = getReact()
  const brand = readBrandRuntime()
  const px = typeof props?.size === 'number' && props.size > 0 ? props.size : 22

  // Passively bridge root slot hooks (`useSessions` / `useSessionStatus` / `useSchedules`)
  // into the persistent desktop TrayStatusReporter whenever SidebarBrandMark renders.
  const hasRootHooks =
    typeof props?.useSessions === 'function' ||
    typeof props?.useSessionStatus === 'function' ||
    typeof props?.useSchedules === 'function'
  const sessionsSnap = typeof props?.useSessions === 'function' ? props.useSessions((s) => s) : undefined
  const statusSnap = typeof props?.useSessionStatus === 'function' ? props.useSessionStatus((m) => m) : undefined
  const schedulesSnap = typeof props?.useSchedules === 'function' ? props.useSchedules((sc) => sc) : undefined

  if (hasRootHooks && typeof React.useEffect === 'function') {
    React.useEffect(() => {
      if (!activeTrayReporter) return
      activeTrayReporter.pushSnapshots({
        ...(typeof props?.useSessions === 'function' ? { sessionsSnapshot: sessionsSnap } : {}),
        ...(typeof props?.useSessionStatus === 'function' ? { sessionStatusSnapshot: statusSnap } : {}),
        ...(typeof props?.useSchedules === 'function' ? { schedulesSnapshot: schedulesSnap } : {}),
      })
    }, [sessionsSnap, statusSnap, schedulesSnap])
  }
  return React.createElement(
    'svg',
    {
      width: px,
      height: px,
      viewBox: '0 0 24 24',
      fill: 'none',
      role: 'img',
      'aria-label': brand.name,
      'data-brand-mark': 'geometric',
      className: props?.className,
      shapeRendering: 'geometricPrecision',
      style: {
        width: `${px}px`,
        height: `${px}px`,
        display: 'block',
        flexShrink: 0,
      },
    },
    React.createElement('rect', {
      x: 1,
      y: 1,
      width: 22,
      height: 22,
      rx: 5.5,
      fill: 'var(--fg, var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19)))',
    }),
    React.createElement('path', {
      d: 'M6.5 8.5L10.75 12L6.5 15.5',
      fill: 'none',
      stroke: 'var(--bg, var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9)))',
      strokeWidth: 2.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    React.createElement('rect', {
      x: 12.5,
      y: 13.5,
      width: 5.5,
      height: 2.4,
      rx: 1,
      fill: 'var(--accent, var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8)))',
    }),
  )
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

/**
 * Format the one-click copy string for the About hero button:
 * - With feedback configured: `<productName> <version> · 问题反馈 <feedback>` (localized prefix)
 * - Without feedback: `<productName> <version>`
 */
export function formatAboutCopyText(
  productName: string,
  version: string,
  feedback: string,
  locale: SupportedLocale = 'zh',
): string {
  const head = `${productName.trim()} ${version.trim()}`.trim()
  const fb = feedback.trim()
  if (!fb) return head
  return `${head} · ${t(locale, 'about.copyFeedbackPrefix')} ${fb}`
}

export interface ClipboardCopyDeps {
  readonly clipboard?: { writeText?(text: string): Promise<void> } | null
  readonly document?: {
    body?: {
      appendChild(node: unknown): unknown
      removeChild?(node: unknown): unknown
    } | null
    createElement?(tag: string): {
      value: string
      style: Record<string, string>
      setAttribute?(name: string, value: string): void
      focus?(): void
      select?(): void
      setSelectionRange?(start: number, end: number): void
      remove?(): void
    }
    execCommand?(commandId: string): boolean
  } | null
}

/**
 * Copy text to clipboard via `navigator.clipboard.writeText` with a safe
 * offscreen `<textarea>` + `document.execCommand('copy')` fallback for WebViews.
 */
export async function copyTextWithFallback(
  text: string,
  deps?: ClipboardCopyDeps,
): Promise<boolean> {
  const clipboard =
    deps && 'clipboard' in deps
      ? deps.clipboard
      : (typeof navigator !== 'undefined' ? navigator.clipboard : null)
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback
    }
  }

  const doc =
    deps && 'document' in deps
      ? deps.document
      : (typeof document !== 'undefined' ? (document as unknown as NonNullable<ClipboardCopyDeps['document']>) : null)
  if (!doc || !doc.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return false
  }

  const ta = doc.createElement('textarea')
  ta.value = text
  ta.setAttribute?.('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '-9999px'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  doc.body.appendChild(ta)
  try {
    ta.focus?.()
    ta.select?.()
    ta.setSelectionRange?.(0, text.length)
    return Boolean(doc.execCommand('copy'))
  } catch {
    return false
  } finally {
    try {
      if (typeof ta.remove === 'function') {
        ta.remove()
      } else {
        doc.body.removeChild?.(ta)
      }
    } catch {
      // ignore cleanup error
    }
  }
}

const ABOUT_STYLE_ID = 'dsh-sora-about-styles'
const ABOUT_CSS = `
.dsh-sora-about {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  line-height: 1.6;
}
.dsh-sora-about__hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 16px 20px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-sora-about__hero-left {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
  flex: 1 1 260px;
}
.dsh-sora-about__head-main {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-sora-about__title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.25;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-sora-about__sub {
  margin: 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-sora-about__copy-btn {
  appearance: none;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-sora-about__copy-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-sora-about__copy-btn:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: 1px;
}
.dsh-sora-about__copy-btn[data-copied="true"] {
  border-color: var(--dsh-ok, #2f7d4f);
  color: var(--dsh-ok, #2f7d4f);
}
.dsh-sora-about__meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}
.dsh-sora-about__meta-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
}
.dsh-sora-about__meta-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-sora-about__meta-val {
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  word-break: break-word;
}
.dsh-sora-about__meta-val--mono {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dsh-sora-about__card {
  padding: 16px 20px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-sora-about__card-title {
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-sora-about__list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 13px;
  line-height: 1.55;
}
html[data-motion="off"] .dsh-sora-about,
html[data-motion="off"] .dsh-sora-about * {
  transition: none !important;
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-sora-about__copy-btn {
    transition: none;
  }
}
.dsh-sora-datadir {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 0;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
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
  font-size: 13px;
  font-weight: 500;
}
.dsh-sora-datadir__badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-sora-datadir__desc {
  margin-top: 3px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-sora-datadir__path {
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
}
.dsh-sora-datadir__btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-sora-datadir__btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-sora-datadir__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-sora-datadir__btn--primary {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  border-color: transparent;
  color: var(--dsh-accent-fg, #ffffff);
}
.dsh-sora-datadir__panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-sora-datadir__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-sora-datadir__radio {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}
.dsh-sora-datadir__radio[data-disabled="true"] {
  opacity: 0.55;
  cursor: not-allowed;
}
.dsh-sora-datadir__warn {
  font-size: 12px;
  color: var(--dsh-warn, #9a5b07);
}
.dsh-sora-datadir__err {
  font-size: 12px;
  color: var(--dsh-danger, #c0392f);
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
  background: var(--dsw-alias-bg-mask-1, rgba(24, 24, 20, 0.28));
  padding: 24px;
}
.dsh-sora-datadir-overlay__card {
  max-width: 440px;
  width: 100%;
  padding: 24px 26px;
  border-radius: 16px;
  background: var(--dsh-raised, var(--dsw-alias-bg-overlay, #1d1d20));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #ececee));
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #38383e));
  box-shadow: var(--dsh-shadow-modal, 0 0 0 1px #38383e, 0 10px 20px rgba(0, 0, 0, 0.45));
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
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #a5a5ad));
}
.dsh-sora-close-policy {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 0;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
}
.dsh-sora-close-policy__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh-sora-close-policy__cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px;
}
.dsh-sora-close-policy__card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  cursor: pointer;
  transition: border-color var(--dsh-dur-fast, 100ms) ease, background-color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-sora-close-policy__card:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-sora-close-policy__card[data-selected="true"] {
  border-color: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  background: color-mix(in srgb, var(--dsh-accent, #2f5bd8) 6%, var(--dsh-raised, #ffffff));
}
body[data-ds-dark-theme] .dsh-sora-close-policy__card[data-selected="true"] {
  background: color-mix(in srgb, var(--dsh-accent, #4f82f7) 12%, var(--dsh-raised, #242529));
}
.dsh-sora-close-policy__card-top {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
}
.dsh-sora-close-policy__card-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-sora-close-policy__desktop-only {
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px dashed var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 12px;
}
`

function ensureAboutStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  let style = document.getElementById(ABOUT_STYLE_ID)
  if (!style) {
    style = document.createElement('style')
    style.id = ABOUT_STYLE_ID
    document.head.appendChild(style)
  }
  if (style.textContent !== ABOUT_CSS) {
    style.textContent = ABOUT_CSS
  }
}

function createAboutSection(localeSvc?: LocaleServiceLike) {
  return function AboutSettingsSection() {
    const React = getReact()
    const h = React.createElement
    const brand = readBrandRuntime()
    const locale = detectActiveLocale(localeSvc)
    const useState = React.useState
      ?? (<T,>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => [
        typeof init === 'function' ? (init as () => T)() : init,
        () => {},
      ])
    const [copied, setCopied] = useState(false)
    const [dataDir, setDataDir] = useState<string>('')
    const copyTimerRef = React.useRef
      ? React.useRef<ReturnType<typeof setTimeout> | null>(null)
      : { current: null as ReturnType<typeof setTimeout> | null }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        ensureAboutStyles()
        let active = true
        void fetchBridgeConfig().then((cfg) => {
          if (active && cfg.available && cfg.dshHome) {
            setDataDir(cfg.dshHome)
          }
        })
        return () => {
          active = false
          if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current)
            copyTimerRef.current = null
          }
        }
      }, [])
    } else {
      ensureAboutStyles()
    }

    const versionText = brand.version || t(locale, 'about.versionValue')
    const copyPayload = formatAboutCopyText(brand.name, versionText, brand.feedback, locale)

    const onCopyIdentity = async () => {
      const ok = await copyTextWithFallback(copyPayload)
      if (!ok) return
      setCopied(true)
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1800)
    }

    const metaCards: Array<{
      readonly key: BrandAboutLocaleKey
      readonly value: string
      readonly mono?: boolean
      readonly dataAttr?: Record<string, string>
    }> = [
      {
        key: 'about.versionLabel',
        value: versionText,
        mono: true,
        dataAttr: { 'data-copy-version': 'true' },
      },
      { key: 'about.upstreamLabel', value: t(locale, 'about.upstreamValue'), mono: true },
      { key: 'about.shellLabel', value: t(locale, 'about.shellValue') },
      { key: 'about.dataDirLabel', value: dataDir || t(locale, 'about.dataDirFallback'), mono: true },
      { key: 'about.licenseLabel', value: t(locale, 'about.licenseValue') },
    ]
    if (brand.feedback) {
      metaCards.push({
        key: 'about.feedbackLabel',
        value: brand.feedback,
        mono: true,
        dataAttr: { 'data-about-feedback': 'true' },
      })
    }

    const highlightKeys: readonly BrandAboutLocaleKey[] = [
      'about.highlight.1',
      'about.highlight.2',
      'about.highlight.3',
      'about.highlight.4',
      'about.highlight.5',
      'about.highlight.6',
    ]

    return h(
      'section',
      { className: 'dsh-sora-about', 'aria-label': t(locale, 'about.nav'), 'data-about-section': 'true' },
      h(
        'header',
        { className: 'dsh-sora-about__hero', 'data-about-hero': 'true' },
        h(
          'div',
          { className: 'dsh-sora-about__hero-left' },
          h(BrandMark, { size: 56 }),
          h(
            'div',
            { className: 'dsh-sora-about__head-main' },
            h('h2', { className: 'dsh-sora-about__title' }, brand.name),
            h('p', { className: 'dsh-sora-about__sub' }, t(locale, 'about.subtitle')),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-sora-about__copy-btn',
            'data-about-copy': 'true',
            'data-copied': copied ? 'true' : undefined,
            'data-copy-text': copyPayload,
            onClick: () => {
              void onCopyIdentity()
            },
          },
          copied ? t(locale, 'about.copiedButton') : t(locale, 'about.copyButton'),
        ),
      ),
      h(
        'div',
        { className: 'dsh-sora-about__meta', 'data-about-meta': 'true' },
        ...metaCards.map((card) =>
          h(
            'div',
            {
              key: card.key,
              className: 'dsh-sora-about__meta-card',
              ...(card.dataAttr ?? {}),
            },
            h('span', { className: 'dsh-sora-about__meta-label' }, t(locale, card.key)),
            h(
              'span',
              {
                className: card.mono
                  ? 'dsh-sora-about__meta-val dsh-sora-about__meta-val--mono'
                  : 'dsh-sora-about__meta-val',
                'data-selectable': 'true',
              },
              card.value,
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'dsh-sora-about__card', 'data-about-highlights': 'true' },
        h('h3', { className: 'dsh-sora-about__card-title' }, t(locale, 'about.highlightsTitle')),
        h(
          'ul',
          { className: 'dsh-sora-about__list' },
          ...highlightKeys.map((hk) => h('li', { key: hk }, t(locale, hk))),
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

export function createWindowClosePolicyRow(localeSvc?: LocaleServiceLike) {
  return function WindowClosePolicySettingRow() {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)
    const useState = React.useState
      ?? (<T,>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => [
        typeof init === 'function' ? (init as () => T)() : init,
        () => {},
      ])

    const [loaded, setLoaded] = useState(false)
    const [supported, setSupported] = useState(false)
    const [csrfToken, setCsrfToken] = useState('')
    const [policy, setPolicy] = useState<WindowClosePolicy>('auto')
    const [saving, setSaving] = useState(false)
    const [savedHint, setSavedHint] = useState(false)
    const [errorText, setErrorText] = useState<string | null>(null)

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        ensureAboutStyles()
        let active = true
        void Promise.all([fetchBridgeConfig(), fetchTraySettings()]).then(([bridgeCfg, trayState]) => {
          if (!active) return
          const ok = Boolean(bridgeCfg.available && bridgeCfg.csrfToken && trayState.supported)
          setSupported(ok)
          setCsrfToken(bridgeCfg.csrfToken)
          setPolicy(trayState.policy)
          setLoaded(true)
        })
        return () => {
          active = false
        }
      }, [])
    } else {
      ensureAboutStyles()
    }

    const onSelect = async (next: WindowClosePolicy) => {
      if (!supported || !csrfToken || saving || next === policy) return
      const prev = policy
      setPolicy(next)
      setSaving(true)
      setSavedHint(false)
      setErrorText(null)
      try {
        const res = await updateTrayPolicy(csrfToken, next)
        setPolicy(res.policy)
        setSavedHint(true)
      } catch (err) {
        setPolicy(prev)
        setErrorText(err instanceof Error && err.message ? err.message : t(locale, 'closePolicy.saveError'))
      } finally {
        setSaving(false)
      }
    }

    const options: ReadonlyArray<{
      readonly value: WindowClosePolicy
      readonly titleKey: BrandAboutLocaleKey
      readonly descKey: BrandAboutLocaleKey
      readonly badgeKey?: BrandAboutLocaleKey
    }> = [
      {
        value: 'auto',
        titleKey: 'closePolicy.auto.title',
        badgeKey: 'closePolicy.auto.badge',
        descKey: 'closePolicy.auto.desc',
      },
      {
        value: 'always',
        titleKey: 'closePolicy.always.title',
        descKey: 'closePolicy.always.desc',
      },
      {
        value: 'quit',
        titleKey: 'closePolicy.quit.title',
        descKey: 'closePolicy.quit.desc',
      },
    ]

    return h(
      'div',
      { className: 'dsh-sora-close-policy', 'data-window-close-policy-setting': 'true' },
      h(
        'div',
        { className: 'dsh-sora-close-policy__head' },
        h(
          'div',
          null,
          h('div', { className: 'dsh-sora-datadir__title' }, t(locale, 'closePolicy.title')),
          h('div', { className: 'dsh-sora-datadir__desc' }, t(locale, 'closePolicy.description')),
        ),
        saving
          ? h('span', { className: 'dsh-sora-datadir__badge' }, t(locale, 'closePolicy.saving'))
          : savedHint
            ? h('span', { className: 'dsh-sora-datadir__badge' }, t(locale, 'closePolicy.saved'))
            : null,
      ),
      !loaded || !supported
        ? h(
            'div',
            {
              className: 'dsh-sora-close-policy__desktop-only',
              'data-window-close-policy-desktop-only': 'true',
            },
            t(locale, 'closePolicy.desktopOnly'),
          )
        : h(
            'div',
            { className: 'dsh-sora-close-policy__cards', role: 'radiogroup', 'aria-label': t(locale, 'closePolicy.title') },
            ...options.map((opt) =>
              h(
                'label',
                {
                  key: opt.value,
                  className: 'dsh-sora-close-policy__card',
                  'data-policy-option': opt.value,
                  'data-selected': policy === opt.value ? 'true' : 'false',
                },
                h(
                  'div',
                  { className: 'dsh-sora-close-policy__card-top' },
                  h('input', {
                    type: 'radio',
                    name: 'dsh-sora-window-close-policy',
                    value: opt.value,
                    checked: policy === opt.value,
                    disabled: saving,
                    onChange: () => {
                      void onSelect(opt.value)
                    },
                  }),
                  h('span', null, t(locale, opt.titleKey)),
                  opt.badgeKey ? h('span', { className: 'dsh-sora-datadir__badge' }, t(locale, opt.badgeKey)) : null,
                ),
                h('div', { className: 'dsh-sora-close-policy__card-desc' }, t(locale, opt.descKey)),
              ),
            ),
          ),
      errorText ? h('div', { className: 'dsh-sora-datadir__err' }, errorText) : null,
    )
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

export function apply(ctx: BrandClientContext): () => void {
  const brand = readBrandRuntime()
  syncDocumentBrand(brand.name, brand.svgDataUri)
  const cleanupFns: Array<() => void> = []

  // Long-lived desktop tray activity status reporter (graceful no-op in Web mode)
  const startTrayReporter = (): (() => void) => {
    const reporter = createTrayStatusReporter()
    activeTrayReporter = reporter
    const localUnsubs: Array<() => void> = []

    const bindService = (kind: 'sessions' | 'sessionStatus' | 'schedules', svc: SubscribableStoreLike | undefined): void => {
      if (svc) localUnsubs.push(reporter.attachStore(kind, svc))
    }

    bindService('sessions', safeGetClientService<SubscribableStoreLike>(ctx, 'sessions'))
    bindService('sessionStatus', safeGetClientService<SubscribableStoreLike>(ctx, 'sessionStatus'))
    bindService(
      'schedules',
      safeGetClientService<SubscribableStoreLike>(ctx, 'schedules') ??
        safeGetClientService<SubscribableStoreLike>(ctx, 'routines'),
    )

    // Wire real upstream DSH schedule catalog (`remote.schedule.catalog()` + `schedule/changed` + `connection/reset`)
    let scheduleAttached = false
    const tryAttachRemoteSchedule = (scopeCtx: BrandClientContext): (() => void) | undefined => {
      if (scheduleAttached) return undefined
      const remoteSvc =
        safeGetClientService<RemoteServiceLike>(scopeCtx, 'remote') ??
        safeGetClientService<RemoteServiceLike>(ctx, 'remote')
      const schedSvc =
        safeGetClientService<RemoteScheduleCatalogLike>(scopeCtx, 'remote.schedule') ??
        safeGetClientService<RemoteScheduleCatalogLike>(ctx, 'remote.schedule') ??
        remoteSvc?.schedule
      if (!schedSvc || typeof schedSvc.catalog !== 'function') return undefined
      scheduleAttached = true
      const off = reporter.attachRemoteSchedule({
        catalog: () => schedSvc.catalog!(),
        subscribeChanged:
          typeof remoteSvc?.$on === 'function'
            ? (listener) => remoteSvc.$on!('schedule/changed', listener)
            : undefined,
        subscribeReset:
          typeof scopeCtx.on === 'function'
            ? (listener) => scopeCtx.on!('connection/reset', listener)
            : typeof ctx.on === 'function'
              ? (listener) => ctx.on!('connection/reset', listener)
              : undefined,
      })
      return () => {
        scheduleAttached = false
        off()
      }
    }

    const immediateSchedOff = tryAttachRemoteSchedule(ctx)
    if (immediateSchedOff) localUnsubs.push(immediateSchedOff)

    // Listen to Phase 2 `@dsh-sora/dsh-workflow` tray status events (`{ activeWorkflows, pendingApprovals }`)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onWorkflowTrayStatus = (ev: Event): void => {
        const detail = (ev as CustomEvent<{ activeWorkflows?: number; pendingApprovals?: number }>).detail
        if (detail && typeof detail === 'object') {
          reporter.pushSnapshots({
            workflowSnapshot: {
              activeWorkflows: detail.activeWorkflows,
              pendingApprovals: detail.pendingApprovals,
            },
          })
        }
      }
      window.addEventListener('dsh-sora:workflow-tray-status', onWorkflowTrayStatus)
      localUnsubs.push(() => {
        window.removeEventListener('dsh-sora:workflow-tray-status', onWorkflowTrayStatus)
      })
    }

    if (typeof ctx.inject === 'function') {
      for (const svcName of ['sessions', 'sessionStatus', 'schedules'] as const) {
        try {
          ctx.inject([svcName], (scoped) => {
            const svc = safeGetClientService<SubscribableStoreLike>(scoped, svcName)
            return reporter.attachStore(svcName, svc)
          })
        } catch { /* optional service */ }
      }
      try {
        ctx.inject(['remote', 'remote.schedule'], (scoped) => tryAttachRemoteSchedule(scoped))
      } catch { /* optional schedule service */ }
    }

    void reporter.start()

    return () => {
      for (const fn of localUnsubs) {
        try { fn() } catch { /* ignore */ }
      }
      reporter.dispose()
      if (activeTrayReporter === reporter) activeTrayReporter = null
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(startTrayReporter, 'dsh-sora-brand: tray status sync')
  } else {
    cleanupFns.push(startTrayReporter())
  }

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

  // Mount theme-inverting geometric SidebarBrandMark for sidebar & empty-state hero;
  // keep BrandMark (brand.svgDataUri) isolated for desktop/favicon/About 52px header.
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark', id: 'dsh-sora-brand-mark' }, SidebarBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name', id: 'dsh-sora-brand-name' }, BrandName)
    }),
  )

  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark', id: 'dsh-sora-hero-mark' }, SidebarBrandMark),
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

  const WindowClosePolicyRow = createWindowClosePolicyRow(ctx.locale)
  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register(
      {
        name: 'settings.general.item',
        id: WINDOW_CLOSE_POLICY_SETTING_ID,
        order: WINDOW_CLOSE_POLICY_SETTING_ORDER,
        locale: LOCALE_NAMESPACE,
      },
      WindowClosePolicyRow,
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

  return () => {
    for (const fn of cleanupFns.reverse()) {
      try { fn() } catch { /* ignore */ }
    }
  }
}

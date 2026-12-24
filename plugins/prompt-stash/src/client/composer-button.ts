/**
 * Composer quick-stash button (`conversation.input.right`, `order: 100`) &
 * lightweight quick-restore popover for `@dsh-sora/dsh-prompt-stash`.
 *
 * Sits immediately to the left of the unified model capsule on both Hero
 * (new chat) and active conversation composers:
 * - Non-empty composer draft -> one-click stash & clear with brief ✓ feedback.
 * - Empty composer -> opens a lightweight theme-matched quick-restore popover
 *   so Hero (which has no rightbar) and active conversations both support
 *   one-click restore, delete, and (on active conversations) "Open Sidebar".
 * - Instant custom hover card (120ms, zero native `title`, `pointer-events: none`,
 *   white `#ffffff` in Light mode and elevated dark gray in Dark mode).
 *
 * @module @dsh-sora/dsh-prompt-stash/client/composer-button
 */

import type { PromptStashDraftReference, PromptStashDraftSnapshot, PromptStashItem } from '../store.ts'
import {
  resolveLocale,
  t,
  type SupportedLocale,
} from './locales.ts'
import type {
  LiveComposer,
  PromptStashBridge,
  PromptStashClientContext,
  RestoreMode,
  RestoreTransactionDeps,
} from './index.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const COMPOSER_RIGHT_SLOT = 'conversation.input.right'
export const COMPOSER_STASH_BTN_ID = 'dsh-sora-prompt-stash-btn'
export const COMPOSER_STASH_BTN_ORDER = 100
export const COMPOSER_STASH_STYLE_ID = '@dsh-sora/dsh-prompt-stash/composer-btn'

export interface PromptStashComposerButtonDeps {
  readonly apiItemsUrl: string
  readonly tabKind: string
  readonly restoreModeStorageKey: string
  readonly canRestoreInPhase: (phase: string | undefined) => boolean
  readonly hasLiveDraftContent: (
    snapshot: PromptStashDraftSnapshot | undefined,
    attachmentIds: readonly string[] | undefined,
  ) => boolean
  readonly stashComposer: (read: () => LiveComposer, fetchImpl?: typeof fetch) => Promise<PromptStashItem | null>
  readonly restoreTransactionally: (
    deps: RestoreTransactionDeps,
  ) => Promise<{ readonly popped: boolean; readonly autoStashedItem?: PromptStashItem | null }>
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useRef<T>(initial: T): { current: T }
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
}

interface ReactDomLike {
  createPortal?(children: unknown, container: Element): unknown
}

interface ComposerButtonSlotProps {
  readonly sessionId?: string
  readonly useInput?: <T>(selector: (state: {
    readonly draft?: string
    readonly attachmentIds?: readonly string[]
    readonly phase?: string
    readonly occurrences?: readonly PromptStashDraftReference[]
  } | undefined) => T) => T
  readonly useSession?: <T>(selector: (session: {
    readonly blank?: boolean
    readonly messageCount?: number
  } | undefined) => T) => T
  readonly inputActions?: {
    setDraft?(draft: string | import('../store.ts').PromptStashDraftSnapshot): void
    persistDraft?(): void
    addAttachments?(ids: readonly string[]): boolean
    removeAttachment?(id: string): void
  }
}

interface SidebarRightLike {
  openTab?(kind: string, options?: Record<string, unknown>): void
  openTabIn?(sessionId: string, kind: string, options?: Record<string, unknown>): void
}

interface FloatingRect {
  readonly top: number
  readonly left: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function getReactDom(): ReactDomLike | undefined {
  if (typeof __dshRequire === 'function') {
    try {
      const dom = __dshRequire('react-dom') as ReactDomLike | undefined
      if (dom && typeof dom.createPortal === 'function') return dom
    } catch {
      // fallback
    }
  }
  const g = globalThis as { __DSH_TEST_REACT_DOM__?: ReactDomLike }
  if (g.__DSH_TEST_REACT_DOM__ && typeof g.__DSH_TEST_REACT_DOM__.createPortal === 'function') {
    return g.__DSH_TEST_REACT_DOM__
  }
  return undefined
}

function portalOrInline(node: unknown): unknown {
  const reactDom = getReactDom()
  if (reactDom?.createPortal && typeof document !== 'undefined' && document.body) {
    return reactDom.createPortal(node, document.body)
  }
  return node
}

function detectActiveLocale(ctx: PromptStashClientContext): SupportedLocale {
  try {
    const loc = ctx.locale
    if (typeof loc?.getSnapshot === 'function') {
      const snap = loc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof loc?.current === 'function') return resolveLocale(loc.current())
    if (typeof loc?.current === 'string') return resolveLocale(loc.current)
    if (typeof loc?.locale === 'string') return resolveLocale(loc.locale)
  } catch {
    // fallback
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
}

function loadSavedRestoreMode(storageKey: string): RestoreMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null
    if (raw === 'keep' || raw === 'pop' || raw === 'append') return raw
  } catch {
    // ignore
  }
  return 'keep'
}

function formatAgeShort(locale: SupportedLocale, iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return t(locale, 'age.justNow')
  const diff = Math.max(0, Date.now() - ms)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return t(locale, 'age.justNow')
  if (mins < 60) return t(locale, 'age.minutes', { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t(locale, 'age.hours', { count: hours })
  return t(locale, 'age.days', { count: Math.floor(hours / 24) })
}

function buildQuickMeta(locale: SupportedLocale, item: PromptStashItem): string {
  const parts: string[] = []
  const imgCount = item.attachments.filter((a) => a.kind === 'image').length
  const fileCount = item.attachments.filter((a) => a.kind !== 'image').length
  const refCount = item.draftSnapshot?.references?.length ?? 0
  const quoteCount = item.draftSnapshot?.quotes?.length ?? 0
  if (imgCount > 0) parts.push(t(locale, 'card.summaryImages', { count: imgCount }))
  if (fileCount > 0) parts.push(t(locale, 'card.summaryFiles', { count: fileCount }))
  if (refCount > 0) parts.push(t(locale, 'card.summaryRefs', { count: refCount }))
  if (quoteCount > 0) parts.push(t(locale, 'card.summaryQuotes', { count: quoteCount }))
  return parts.join(t(locale, 'card.summarySep'))
}

export function computeQuickAnchorPos(
  rect: FloatingRect,
  panelWidth: number,
  viewportW: number,
  viewportH: number,
  gap: number = 10,
): { readonly left: number; readonly bottom: number } {
  const margin = 12
  const effW = Math.min(panelWidth, Math.max(160, viewportW - margin * 2))
  const center = rect.left + rect.width / 2
  let left = center - effW / 2
  if (left < margin) left = margin
  if (left + effW > viewportW - margin) {
    left = Math.max(margin, viewportW - margin - effW)
  }
  const bottom = Math.max(margin, Math.min(viewportH - margin - 48, viewportH - rect.top + gap))
  return { left: Math.round(left), bottom: Math.round(bottom) }
}

function focusActiveComposer(): void {
  if (typeof document === 'undefined') return
  const fn = () => {
    try {
      const editor = document.querySelector<HTMLElement>(
        '[data-composer-card] [contenteditable="true"], [data-composer-seat] [contenteditable="true"]',
      )
      if (editor && editor.isConnected) editor.focus({ preventScroll: true })
    } catch {
      // non-fatal
    }
  }
  if (typeof queueMicrotask === 'function') queueMicrotask(fn)
  else fn()
}

export const COMPOSER_STASH_CSS = `
.dsh-ps-cbtn-wrap{
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  margin:0;
  padding:0;
}
.dsh-ps-cbtn{
  appearance:none;
  -webkit-appearance:none;
  box-sizing:border-box;
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:4px;
  width:28px;
  min-width:28px;
  height:28px;
  padding:0;
  margin:0;
  flex:0 0 auto;
  border-radius:var(--dsh-radius-md,8px);
  border:1px solid transparent;
  background:transparent;
  box-shadow:none;
  outline:none;
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  cursor:pointer;
  transition:background-color var(--dsh-dur-fast,100ms) ease,border-color var(--dsh-dur-fast,100ms) ease,color var(--dsh-dur-fast,100ms) ease;
}
.dsh-ps-cbtn[data-stash-count]:not([data-stash-count="0"]):not([data-stash-feedback="saved"]){
  width:auto;
  padding:0 6px;
}
.dsh-ps-cbtn:hover:not(:disabled),
.dsh-ps-cbtn[data-open="true"]{
  background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
}
body[data-ds-dark-theme] .dsh-ps-cbtn:hover:not(:disabled),
body[data-ds-dark-theme] .dsh-ps-cbtn[data-open="true"]{
  background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#1e1e22));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#ececee));
}
.dsh-ps-cbtn[data-has-draft="true"]{
  color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2f5bd8));
}
.dsh-ps-cbtn[data-stash-feedback="saved"]{
  color:var(--dsh-ok,#2f7d4f);
  background:var(--dsh-ok-soft,#e6f4ec);
  border-color:color-mix(in srgb,var(--dsh-ok,#2f7d4f) 28%,transparent);
}
.dsh-ps-cbtn:focus-visible{
  outline:none;
  box-shadow:0 0 0 2px var(--dsh-accent,var(--dsw-focus-ring-color,#2f5bd8));
}
.dsh-ps-cbtn:disabled{
  opacity:.52;
  cursor:default;
}
.dsh-ps-cbtn-badge{
  position:static;
  min-width:0;
  height:auto;
  padding:0;
  border-radius:0;
  background:transparent;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
  font-size:12px;
  font-weight:500;
  line-height:16px;
  font-variant-numeric:tabular-nums;
  box-shadow:none;
  pointer-events:none;
}

/* ── Theme-Matched Raised Floating Surface (Option B6 Kettu Elevation) ─────── */
.dsh-ps-float-surface{
  box-sizing:border-box;
  background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#ffffff));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
  border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
  box-shadow:var(--dsh-shadow-popover,0 0 0 1px #e6e4df,0 6px 16px -6px rgba(24,24,20,.2));
  font-family:inherit;
}
body[data-ds-dark-theme] .dsh-ps-float-surface{
  background:var(--dsh-raised,var(--dsw-alias-bg-overlay,#1d1d20));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#ececee));
  border:1px solid var(--dsh-line-2,var(--dsw-alias-border-l3,#38383e));
  box-shadow:var(--dsh-shadow-popover,0 0 0 1px #38383e,0 6px 16px -6px rgba(0,0,0,.6));
}
.dsh-ps-float-surface *,
.dsh-ps-float-surface *::before,
.dsh-ps-float-surface *::after{
  box-sizing:border-box;
}

/* ── Custom Hover Explanation Card ─────────────────────────────────────────── */
.dsh-ps-hover-card{
  position:fixed;
  z-index:1255;
  width:258px;
  max-width:calc(100vw - 24px);
  padding:9px 11px;
  border-radius:12px;
  pointer-events:none;
  animation:dsh-ps-fade-in var(--dsh-dur-fast,100ms) ease both;
}
@keyframes dsh-ps-fade-in{
  from{opacity:0;transform:translate3d(0,4px,0);}
  to{opacity:1;transform:translate3d(0,0,0);}
}
.dsh-ps-hover-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  margin-bottom:4px;
}
.dsh-ps-hover-title{
  font-size:12px;
  font-weight:600;
  line-height:16px;
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
}
.dsh-ps-hover-pill{
  display:inline-flex;
  align-items:center;
  padding:1px 6px;
  border-radius:999px;
  font-size:11px;
  font-weight:500;
  font-variant-numeric:tabular-nums;
  background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  white-space:nowrap;
}
.dsh-ps-hover-desc{
  font-size:12px;
  line-height:16px;
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
}
.dsh-ps-hover-hint{
  margin-top:6px;
  padding-top:5px;
  border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
  font-size:11px;
  line-height:15px;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
}

/* ── Quick-Restore Popover (Hero + Active Conversation) ────────────────────── */
.dsh-ps-quick-pop{
  position:fixed;
  z-index:1265;
  width:316px;
  max-width:calc(100vw - 24px);
  max-height:min(380px,calc(100dvh - 96px));
  border-radius:12px;
  display:flex;
  flex-direction:column;
  overflow:hidden;
  user-select:none;
  animation:dsh-ps-fade-in var(--dsh-dur-base,140ms) ease both;
}
.dsh-ps-quick-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:9px 11px;
  border-bottom:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
  flex-shrink:0;
}
.dsh-ps-quick-title-wrap{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.dsh-ps-quick-title{
  font-size:13px;
  font-weight:600;
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
}
.dsh-ps-quick-count{
  font-size:11px;
  font-weight:500;
  padding:1px 6px;
  border-radius:999px;
  background:var(--dsh-sunken,var(--dsw-alias-bg-layer-1,#f5f4f1));
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  font-variant-numeric:tabular-nums;
}
.dsh-ps-quick-sidebar-btn{
  appearance:none;
  -webkit-appearance:none;
  height:24px;
  padding:0 8px;
  border-radius:6px;
  border:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
  background:transparent;
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  font-size:11px;
  font-weight:500;
  cursor:pointer;
  white-space:nowrap;
}
.dsh-ps-quick-sidebar-btn:hover{
  background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
}
.dsh-ps-quick-list{
  max-height:270px;
  overflow-y:auto;
  overflow-x:hidden;
  padding:6px;
  display:flex;
  flex-direction:column;
  gap:4px;
}
.dsh-ps-quick-empty{
  padding:20px 14px;
  text-align:center;
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:5px;
}
.dsh-ps-quick-empty-title{
  font-size:13px;
  font-weight:600;
}
.dsh-ps-quick-empty-desc{
  font-size:12px;
  line-height:16px;
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  max-width:240px;
}
.dsh-ps-quick-item{
  position:relative;
  display:flex;
  align-items:flex-start;
  gap:6px;
  padding:8px 9px;
  border-radius:8px;
  border:1px solid transparent;
  background:transparent;
  cursor:pointer;
  transition:background-color var(--dsh-dur-fast,100ms) ease,border-color var(--dsh-dur-fast,100ms) ease;
}
.dsh-ps-quick-item:hover{
  background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));
  border-color:var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
}
.dsh-ps-quick-item-main{
  appearance:none;
  -webkit-appearance:none;
  flex:1 1 auto;
  min-width:0;
  padding:0;
  border:none;
  background:transparent;
  color:inherit;
  text-align:left;
  cursor:pointer;
  display:flex;
  flex-direction:column;
  gap:3px;
}
.dsh-ps-quick-item-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  min-width:0;
}
.dsh-ps-quick-item-title{
  font-size:12px;
  font-weight:600;
  line-height:16px;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.dsh-ps-quick-item-age{
  font-size:11px;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
  white-space:nowrap;
  flex:0 0 auto;
  font-variant-numeric:tabular-nums;
}
.dsh-ps-quick-item-preview{
  margin:0;
  font-size:12px;
  line-height:16px;
  color:var(--dsh-fg-2,var(--dsw-alias-label-secondary,#5c5a54));
  display:-webkit-box;
  -webkit-line-clamp:2;
  -webkit-box-orient:vertical;
  overflow:hidden;
  overflow-wrap:anywhere;
}
.dsh-ps-quick-item-meta{
  font-size:11px;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
}
.dsh-ps-quick-del{
  appearance:none;
  -webkit-appearance:none;
  width:22px;
  height:22px;
  padding:0;
  border:none;
  border-radius:6px;
  background:transparent;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
  font-size:14px;
  line-height:1;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  cursor:pointer;
  flex:0 0 22px;
}
.dsh-ps-quick-del:hover{
  background:var(--dsh-danger-soft,#f9e6e4);
  color:var(--dsh-danger,#c0392f);
}
.dsh-ps-quick-foot{
  padding:6px 11px;
  border-top:1px solid var(--dsh-line,var(--dsw-alias-border-l1,#e6e4df));
  font-size:11px;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
  flex-shrink:0;
}

html[data-motion="off"] .dsh-ps-cbtn,
html[data-motion="off"] .dsh-ps-hover-card,
html[data-motion="off"] .dsh-ps-quick-pop,
html[data-motion="off"] .dsh-ps-quick-item{
  transition:none!important;
  animation:none!important;
}
@media (prefers-reduced-motion:reduce){
  .dsh-ps-cbtn,
  .dsh-ps-hover-card,
  .dsh-ps-quick-pop,
  .dsh-ps-quick-item{
    transition:none!important;
    animation:none!important;
  }
}
`

export function ensureComposerStashStyles(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = document.querySelector(
    `style[data-plugin-css=${JSON.stringify(COMPOSER_STASH_STYLE_ID)}]`,
  )
  if (existing !== null) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = '@dsh-sora/dsh-prompt-stash'
  tag.dataset.pluginCss = COMPOSER_STASH_STYLE_ID
  tag.textContent = COMPOSER_STASH_CSS
  document.head.appendChild(tag)
  return () => {
    try {
      if (tag.parentNode) tag.parentNode.removeChild(tag)
    } catch {
      // ignore
    }
  }
}

/**
 * Kettu-inspired inbox tray + downward drop arrow icon (15×15, strokeWidth 1.35).
 */
function InboxDropIcon(React: ReactLike, size: number = 15): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.35,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', pointerEvents: 'none', flexShrink: 0 },
    },
    // Downward arrow dropping into the stash tray
    React.createElement('path', { d: 'M8 2.25v6.1' }),
    React.createElement('path', { d: 'M5.65 6.1 8 8.45 10.35 6.1' }),
    // Rounded open inbox tray below
    React.createElement('path', {
      d: 'M2.25 9.35v2.4A1.75 1.75 0 0 0 4 13.5h8a1.75 1.75 0 0 0 1.75-1.75v-2.4',
    }),
    React.createElement('path', {
      d: 'M2.25 9.6h3.1l.95 1.35h3.4l.95-1.35h3.1',
    }),
  )
}

function SavedCheckIcon(React: ReactLike, size: number = 15): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', pointerEvents: 'none', flexShrink: 0 },
    },
    React.createElement('path', { d: 'M3.25 8.5 6.4 11.65 12.75 4.75' }),
  )
}

export function createPromptStashComposerButton(
  ctx: PromptStashClientContext,
  bridge: PromptStashBridge,
  getSidebarRight: () => SidebarRightLike | undefined,
  resolveServices: (sessionId?: string) => {
    readonly conversation?: unknown
    readonly sessions?: unknown
    readonly shell?: {
      readonly draftSnapshot?: PromptStashDraftSnapshot
      setDraft?(draft: string | PromptStashDraftSnapshot): void
      addAttachments?(ids: readonly string[]): boolean
      removeAttachment?(id: string): boolean
      persistCurrentDraft?(): void
    }
  },
  deps: PromptStashComposerButtonDeps,
) {
  return function PromptStashComposerButton(slotProps: ComposerButtonSlotProps): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx)
    const sessionId = slotProps?.sessionId
    const inputState = typeof slotProps?.useInput === 'function'
      ? slotProps.useInput((s) => s)
      : undefined
    const sessionSnap = typeof slotProps?.useSession === 'function'
      ? slotProps.useSession((s) => s)
      : undefined

    const [, setTick] = React.useState(0)
    const [popoverOpen, setPopoverOpen] = React.useState(false)
    const [hoverVisible, setHoverVisible] = React.useState(false)
    const [stashing, setStashing] = React.useState(false)
    const [restoringId, setRestoringId] = React.useState<string | null>(null)
    const [savedFlash, setSavedFlash] = React.useState(false)
    const [anchorRect, setAnchorRect] = React.useState<FloatingRect | null>(null)

    const wrapRef = React.useRef<HTMLSpanElement | null>(null)
    const btnRef = React.useRef<HTMLButtonElement | null>(null)
    const popRef = React.useRef<HTMLDivElement | null>(null)
    const hoverTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const flashTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

    React.useEffect(() => {
      ensureComposerStashStyles()
      const unsub = bridge.subscribe(() => setTick((n) => n + 1))
      return () => {
        unsub()
        if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
        if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
      }
    }, [])

    const measureAnchor = React.useCallback((): FloatingRect | null => {
      const el = btnRef.current
      if (!el || typeof el.getBoundingClientRect !== 'function') return null
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const next: FloatingRect = {
        top: r.top,
        left: r.left,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      }
      setAnchorRect(next)
      return next
    }, [])

    React.useEffect(() => {
      if (!popoverOpen && !hoverVisible) return
      const update = () => { measureAnchor() }
      update()
      if (typeof window !== 'undefined') {
        window.addEventListener('resize', update, { passive: true })
        window.addEventListener('scroll', update, { passive: true, capture: true })
      }
      return () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }
    }, [popoverOpen, hoverVisible, measureAnchor])

    React.useEffect(() => {
      if (!popoverOpen) return
      const onMouseDown = (ev: MouseEvent) => {
        const target = ev.target as Node | null
        if (!target) return
        if (wrapRef.current?.contains(target)) return
        if (popRef.current?.contains(target)) return
        setPopoverOpen(false)
      }
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          setPopoverOpen(false)
          btnRef.current?.focus()
        }
      }
      document.addEventListener('mousedown', onMouseDown)
      document.addEventListener('keydown', onKeyDown)
      return () => {
        document.removeEventListener('mousedown', onMouseDown)
        document.removeEventListener('keydown', onKeyDown)
      }
    }, [popoverOpen])

    const items = bridge.getItems()
    const count = items.length
    const sessionBridge = bridge.getSession(sessionId)

    const resolvedNow = resolveServices(sessionId)
    const liveSnapshot = resolvedNow.shell?.draftSnapshot ?? {
      text: inputState?.draft ?? '',
      references: inputState?.occurrences ?? [],
    }
    const hasDraft = Boolean(
      sessionBridge?.hasDraft
      || deps.hasLiveDraftContent(liveSnapshot, inputState?.attachmentIds),
    )

    const readActiveComposer = React.useCallback((): LiveComposer => {
      const activeBridge = bridge.getSession(sessionId)
      if (activeBridge) return activeBridge.readComposer()
      const { shell } = resolveServices(sessionId)
      return {
        sessionId,
        snapshot: shell?.draftSnapshot ?? {
          text: inputState?.draft ?? '',
          references: inputState?.occurrences ?? [],
        },
        ids: inputState?.attachmentIds ?? [],
        attachments: [],
        clear() {
          if (shell?.setDraft) shell.setDraft('')
          else slotProps?.inputActions?.setDraft?.('')
          slotProps?.inputActions?.persistDraft?.()
        },
      }
    }, [sessionId, inputState, slotProps])

    const triggerSavedFlash = () => {
      setSavedFlash(true)
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = setTimeout(() => {
        flashTimerRef.current = null
        setSavedFlash(false)
      }, 1400)
    }

    const handleClick = () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoverVisible(false)

      if (hasDraft) {
        if (stashing) return
        setPopoverOpen(false)
        setStashing(true)
        bridge.bumpItemsEpoch()
        void deps.stashComposer(readActiveComposer)
          .then((item) => {
            if (!item) return
            bridge.setItems((prev) => [item, ...prev.filter((it) => it.id !== item.id)])
            bridge.setToast(t(locale, 'toast.stashed'))
            triggerSavedFlash()
          })
          .catch((err) => {
            bridge.setToast(
              t(locale, 'toast.error', {
                reason: err instanceof Error ? err.message : String(err),
              }),
            )
          })
          .finally(() => {
            setStashing(false)
          })
        return
      }

      // Composer is empty -> toggle lightweight quick-restore popover
      if (popoverOpen) {
        setPopoverOpen(false)
      } else {
        measureAnchor()
        setPopoverOpen(true)
        void bridge.fetchItems()
      }
    }

    const handleRestoreItem = (item: PromptStashItem) => {
      if (restoringId !== null) return
      const activeBridge = bridge.getSession(sessionId)
      const curInputState = activeBridge?.inputState ?? inputState
      if (!deps.canRestoreInPhase(curInputState?.phase)) {
        bridge.setToast(t(locale, 'toast.restoreBlocked'))
        return
      }
      const restoreMode = loadSavedRestoreMode(deps.restoreModeStorageKey)
      setRestoringId(item.id)
      bridge.bumpItemsEpoch()
      const targetSid = activeBridge?.sessionId ?? sessionId
      const { conversation, sessions, shell } = resolveServices(targetSid)
      void deps.restoreTransactionally({
        item,
        restoreMode,
        sessionId: targetSid,
        inputState: curInputState,
        shell,
        conversation: conversation as RestoreTransactionDeps['conversation'],
        sessions: sessions as RestoreTransactionDeps['sessions'],
        slotProps: activeBridge?.slotProps ?? { inputActions: slotProps?.inputActions },
        autoStashCurrent: async () =>
          deps.stashComposer(() => {
            const live = readActiveComposer()
            return { ...live, clear() {} }
          }),
      })
        .then(({ popped, autoStashedItem }) => {
          if (autoStashedItem) {
            bridge.setItems((prev) => [autoStashedItem, ...prev.filter((it) => it.id !== autoStashedItem.id)])
          }
          if (restoreMode === 'pop' && popped) {
            bridge.setItems((prev) => prev.filter((it) => it.id !== item.id))
          }
          bridge.setToast(
            t(
              locale,
              restoreMode === 'pop'
                ? (autoStashedItem ? 'toast.restoredPoppedAutoStashed' : 'toast.restoredPopped')
                : (autoStashedItem ? 'toast.restoredAutoStashed' : 'toast.restored'),
            ),
          )
          setPopoverOpen(false)
          focusActiveComposer()
        })
        .catch((err) => {
          bridge.setToast(
            t(locale, 'toast.error', {
              reason: err instanceof Error ? err.message : String(err),
            }),
          )
        })
        .finally(() => {
          setRestoringId(null)
        })
    }

    const handleDeleteItem = (ev: MouseEvent, id: string) => {
      ev.stopPropagation()
      bridge.bumpItemsEpoch()
      void fetch(`${deps.apiItemsUrl}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
        .then((resp) => {
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
          bridge.setItems((prev) => prev.filter((it) => it.id !== id))
          bridge.setToast(t(locale, 'toast.deleted'))
        })
        .catch((err) => {
          bridge.setToast(
            t(locale, 'toast.error', {
              reason: err instanceof Error ? err.message : String(err),
            }),
          )
        })
    }

    const handleEnter = () => {
      if (popoverOpen) return
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null
        measureAnchor()
        setHoverVisible(true)
      }, 120)
    }

    const handleLeave = () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoverVisible(false)
    }

    const sidebarRight = getSidebarRight()
    const canOpenSidebar = Boolean(
      sidebarRight
      && (typeof sidebarRight.openTab === 'function' || typeof sidebarRight.openTabIn === 'function')
      && sessionSnap?.blank !== true,
    )

    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1440
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
    const hoverPos = anchorRect ? computeQuickAnchorPos(anchorRect, 258, viewportW, viewportH, 10) : null
    const popPos = anchorRect ? computeQuickAnchorPos(anchorRect, 316, viewportW, viewportH, 10) : null

    const hoverTitle = hasDraft
      ? t(locale, 'composer.hover.stashTitle')
      : t(locale, 'composer.hover.openTitle')
    const hoverBadge = hasDraft
      ? (count > 0 ? t(locale, 'composer.hover.stashBadge', { count }) : null)
      : (count > 0
          ? t(locale, 'composer.hover.openBadgeCount', { count })
          : t(locale, 'composer.hover.openBadgeEmpty'))
    const hoverDesc = hasDraft
      ? t(locale, 'composer.hover.stashDesc')
      : t(locale, 'composer.hover.openDesc')
    const hoverHint = hasDraft
      ? t(locale, 'composer.hover.stashHint')
      : t(locale, 'composer.hover.openHint')

    const badgeText = count > 99 ? '99+' : String(count)

    return React.createElement(
      'span',
      {
        ref: wrapRef,
        className: 'dsh-ps-cbtn-wrap',
        'data-prompt-stash-composer-wrap': 'true',
      },
      React.createElement(
        'button',
        {
          ref: btnRef,
          type: 'button',
          className: 'dsh-ps-cbtn',
          'data-prompt-stash-composer-btn': 'true',
          'data-has-draft': hasDraft ? 'true' : 'false',
          'data-open': popoverOpen ? 'true' : 'false',
          'data-stash-feedback': savedFlash ? 'saved' : 'idle',
          'data-stash-count': String(count),
          'aria-label': hasDraft ? t(locale, 'composer.ariaStash') : t(locale, 'composer.ariaOpen'),
          'aria-haspopup': hasDraft ? undefined : 'dialog',
          'aria-expanded': hasDraft ? undefined : popoverOpen,
          disabled: stashing,
          onClick: handleClick,
          onMouseEnter: handleEnter,
          onMouseLeave: handleLeave,
          onFocus: handleEnter,
          onBlur: handleLeave,
        },
        savedFlash ? SavedCheckIcon(React, 15) : InboxDropIcon(React, 15),
        count > 0 && !savedFlash
          ? React.createElement(
              'span',
              {
                className: 'dsh-ps-cbtn-badge',
                'data-prompt-stash-badge': 'true',
                'aria-hidden': 'true',
              },
              badgeText,
            )
          : null,
      ),

      // ── Custom Theme-Matched Hover Explanation Card ─────────────────────────
      !popoverOpen && hoverVisible && hoverPos
        ? portalOrInline(
            React.createElement(
              'div',
              {
                className: 'dsh-ps-float-surface dsh-ps-hover-card',
                role: 'tooltip',
                'data-prompt-stash-hover-card': 'true',
                'data-hover-mode': hasDraft ? 'stash' : 'open',
                style: {
                  left: `${hoverPos.left}px`,
                  bottom: `${hoverPos.bottom}px`,
                },
              },
              React.createElement(
                'div',
                { className: 'dsh-ps-hover-head' },
                React.createElement('span', { className: 'dsh-ps-hover-title' }, hoverTitle),
                hoverBadge
                  ? React.createElement('span', { className: 'dsh-ps-hover-pill' }, hoverBadge)
                  : null,
              ),
              React.createElement('div', { className: 'dsh-ps-hover-desc' }, hoverDesc),
              React.createElement('div', { className: 'dsh-ps-hover-hint' }, hoverHint),
            ),
          )
        : null,

      // ── Lightweight Quick-Restore Popover (Hero & Active Conversations) ────
      popoverOpen && popPos
        ? portalOrInline(
            React.createElement(
              'div',
              {
                ref: popRef,
                className: 'dsh-ps-float-surface dsh-ps-quick-pop',
                role: 'dialog',
                'aria-label': t(locale, 'composer.popover.title'),
                'data-prompt-stash-quick-popover': 'true',
                style: {
                  left: `${popPos.left}px`,
                  bottom: `${popPos.bottom}px`,
                },
              },
              React.createElement(
                'div',
                { className: 'dsh-ps-quick-head' },
                React.createElement(
                  'div',
                  { className: 'dsh-ps-quick-title-wrap' },
                  InboxDropIcon(React, 14),
                  React.createElement('span', { className: 'dsh-ps-quick-title' }, t(locale, 'composer.popover.title')),
                  count > 0
                    ? React.createElement('span', { className: 'dsh-ps-quick-count' }, String(count))
                    : null,
                ),
                canOpenSidebar
                  ? React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ps-quick-sidebar-btn',
                        'data-prompt-stash-open-sidebar': 'true',
                        onClick: () => {
                          setPopoverOpen(false)
                          try {
                            if (typeof sidebarRight?.openTab === 'function') {
                              sidebarRight.openTab(deps.tabKind)
                            } else if (sessionId && typeof sidebarRight?.openTabIn === 'function') {
                              sidebarRight.openTabIn(sessionId, deps.tabKind)
                            }
                          } catch {
                            // non-fatal
                          }
                        },
                      },
                      t(locale, 'composer.popover.openSidebar'),
                    )
                  : null,
              ),
              count === 0
                ? React.createElement(
                    'div',
                    { className: 'dsh-ps-quick-empty', 'data-prompt-stash-quick-empty': 'true' },
                    React.createElement(
                      'div',
                      { className: 'dsh-ps-quick-empty-title' },
                      t(locale, 'composer.popover.emptyTitle'),
                    ),
                    React.createElement(
                      'div',
                      { className: 'dsh-ps-quick-empty-desc' },
                      t(locale, 'composer.popover.emptyDesc'),
                    ),
                  )
                : React.createElement(
                    'div',
                    { className: 'dsh-ps-quick-list' },
                    ...items.map((item) => {
                      const meta = buildQuickMeta(locale, item)
                      return React.createElement(
                        'div',
                        {
                          key: item.id,
                          className: 'dsh-ps-quick-item',
                          'data-prompt-stash-quick-item': item.id,
                        },
                        React.createElement(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-ps-quick-item-main',
                            'data-prompt-stash-quick-restore': item.id,
                            disabled: restoringId === item.id,
                            onClick: () => handleRestoreItem(item),
                          },
                          React.createElement(
                            'span',
                            { className: 'dsh-ps-quick-item-head' },
                            React.createElement('span', { className: 'dsh-ps-quick-item-title' }, item.title),
                            React.createElement(
                              'span',
                              { className: 'dsh-ps-quick-item-age' },
                              formatAgeShort(locale, item.updatedAt),
                            ),
                          ),
                          item.text.trim().length > 0
                            ? React.createElement('p', { className: 'dsh-ps-quick-item-preview' }, item.text)
                            : null,
                          meta
                            ? React.createElement('span', { className: 'dsh-ps-quick-item-meta' }, meta)
                            : null,
                        ),
                        React.createElement(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-ps-quick-del',
                            'data-prompt-stash-quick-delete': item.id,
                            'aria-label': t(locale, 'composer.popover.deleteAria'),
                            onClick: (ev: MouseEvent) => handleDeleteItem(ev, item.id),
                          },
                          '×',
                        ),
                      )
                    }),
                  ),
              count > 0
                ? React.createElement(
                    'div',
                    { className: 'dsh-ps-quick-foot' },
                    t(locale, 'composer.popover.restoreHint'),
                  )
                : null,
            ),
          )
        : null,
    )
  }
}

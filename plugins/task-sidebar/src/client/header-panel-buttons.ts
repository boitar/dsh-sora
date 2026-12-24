/**
 * Topbar 4-panel button group (`conversation.session.header.utilities`, `order: 5`).
 *
 * - Registers in `conversation.session.header.utilities` ahead of context
 *   diagnostics (`order: 20`), the session overflow menu `⋯` (`order: 500`),
 *   and BetterSidebar's bottom-bar toggle `⬓` (`order: 990`), returning the
 *   single `conversation.session.header.corner` slot to upstream
 *   `dsh-client-ui-sidebar-right`'s native `ExpandButton` (`◨`, `⌘⌥B`) so
 *   both layout toggles (`⬓` & `◨`) sit side by side at the far right.
 * - Renders up to 4 equal-width `15×15` (`viewBox="0 0 16 16"`, `1.15px` stroke)
 *   SVG icon buttons optically aligned to native DSH product icons:
 *   1. Context (`dsh-context`)
 *   2. Artifacts (`artifact`, opened without `params.path` for session list view)
 *   3. Memory (`dsh-mneme:memory`)
 *   4. Prompt Stash (`prompt-stash`, with subtle indicator dot when drafts exist)
 * - Dynamically probes registered rightbar tab kinds via `sidebarRightTabs` so
 *   `minimal` presets missing community plugins degrade gracefully with zero
 *   dead buttons or crashes.
 * - Highlights the active tab when the rightbar is expanded and closes the
 *   rightbar when clicking the already-active button.
 * - Hides cleanly on empty Hero (`hideChrome` / blank session) and global pages
 *   (`activePanelId !== null`).
 *
 * @module @dsh-sora/dsh-task-sidebar/client/header-panel-buttons
 */

import { resolveLocale, t, type SupportedLocale, type TaskSidebarLocaleKey } from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const HEADER_UTILITIES_SLOT = 'conversation.session.header.utilities'
export const HEADER_PANELS_ID = 'dsh-sora-header-panels'
export const HEADER_PANELS_ORDER = 5
export const HEADER_PANELS_STYLE_ID = 'dsh-sora-header-panel-buttons-styles'
export const PROMPT_STASH_COUNT_EVENT = 'dsh-sora:prompt-stash:count'

export type HeaderPanelKind =
  | 'dsh-context'
  | 'artifact'
  | 'dsh-mneme:memory'
  | 'prompt-stash'

export interface HeaderPanelDescriptor {
  readonly kind: HeaderPanelKind
  readonly labelKey: TaskSidebarLocaleKey
  readonly dataKey: 'context' | 'artifact' | 'memory' | 'prompt-stash'
}

export const HEADER_PANEL_DESCRIPTORS: readonly HeaderPanelDescriptor[] = [
  { kind: 'dsh-context', labelKey: 'headerPanels.context', dataKey: 'context' },
  { kind: 'artifact', labelKey: 'headerPanels.artifact', dataKey: 'artifact' },
  { kind: 'dsh-mneme:memory', labelKey: 'headerPanels.memory', dataKey: 'memory' },
  { kind: 'prompt-stash', labelKey: 'headerPanels.promptStash', dataKey: 'prompt-stash' },
]

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
}

interface LocaleServiceLike {
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): (() => void) | unknown
  register(spec: Record<string, unknown>, component: unknown): (() => void) | unknown
}

export interface SidebarRightTabsRegistryLike {
  get?(kind: string): unknown
  subscribe?(listener: () => void): () => void
  guide?(): readonly { readonly id?: string; readonly kind?: string }[]
}

export interface SidebarRightPresentationSnapshot {
  readonly sessionId?: string
  readonly expanded: boolean
  readonly activeKind?: string
}

export interface SidebarRightControllerLike {
  openTab?(kind: string, options?: Record<string, unknown>): void
  openTabIn?(sessionId: string, kind: string, options?: Record<string, unknown>): void
  toggleExpanded?(): void
  isExpanded?(): boolean
  active?(): { readonly id: string; readonly kind: string } | undefined
  readonly mounted?: {
    getSnapshot?(): string | undefined
    subscribe?(listener: () => void): () => void
  }
  readonly openTabs?: {
    getSnapshot?(): readonly { readonly id: string; readonly kind: string }[]
    subscribe?(listener: () => void): () => void
  }
  readonly presentation?: {
    getSnapshot?(): SidebarRightPresentationSnapshot
    subscribe?(listener: () => void): () => void
  }
}

interface LayoutPanelInfoLike {
  readonly activePanelId?: string | null
}

interface LayoutServiceLike {
  readonly panelInfo?: {
    getSnapshot?(): LayoutPanelInfoLike
    subscribe?(listener: () => void): () => void
  }
}

interface PromptStashCountServiceLike {
  getCount(): number
  subscribe?(listener: () => void): () => void
}

export interface HeaderPanelButtonsContextLike {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
  readonly inject?: (
    deps: readonly string[],
    callback: (scoped: HeaderPanelButtonsContextLike) => (() => void) | void,
  ) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

export interface HeaderPanelSlotProps {
  readonly sessionId?: string
  readonly hideChrome?: boolean
  readonly usePanelInfo?: <T>(selector: (info: LayoutPanelInfoLike) => T) => T
  readonly useSession?: <T>(selector: (session: { readonly blank?: boolean; readonly messageCount?: number } | undefined) => T) => T
  readonly useConversation?: <T>(selector: (conv: Record<string, unknown> | undefined) => T) => T
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function safeGetService<T>(ctx: HeaderPanelButtonsContextLike | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(name)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore isolated scope lookup error
  }
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(name)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore isolated scope lookup error
  }
  return undefined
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
    // fallback
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
}

/**
 * Pure helper resolving which of the 4 curated header panels are currently
 * registered in `sidebarRightTabs` (progressive degradation for `minimal`
 * presets lacking community plugins).
 */
export function resolveAvailableHeaderPanels(
  tabsRegistry: SidebarRightTabsRegistryLike | undefined,
): readonly HeaderPanelDescriptor[] {
  if (!tabsRegistry || typeof tabsRegistry.get !== 'function') {
    return []
  }
  const available: HeaderPanelDescriptor[] = []
  for (const desc of HEADER_PANEL_DESCRIPTORS) {
    try {
      if (tabsRegistry.get(desc.kind) !== undefined) {
        available.push(desc)
      }
    } catch {
      // ignore registry lookup failure
    }
  }
  return available
}

/**
 * Pure helper computing whether the topbar 4-panel button group should hide
 * (empty Hero state, global panel view, or missing session).
 */
export function shouldHideHeaderPanels(input: {
  readonly sessionId?: string
  readonly hideChrome?: boolean
  readonly activePanelId?: string | null
  readonly sessionBlank?: boolean
  readonly hasConversationContent?: boolean
}): boolean {
  if (input.hideChrome === true) return true
  if (input.activePanelId !== undefined && input.activePanelId !== null) return true
  if (!input.sessionId) return true
  if (input.sessionBlank === true && input.hasConversationContent !== true) return true
  return false
}

/**
 * Pure helper reading current rightbar active presentation snapshot.
 */
export function readRightbarPresentation(
  sidebarRight: SidebarRightControllerLike | undefined,
): SidebarRightPresentationSnapshot {
  if (!sidebarRight) {
    return { expanded: false, activeKind: undefined }
  }
  try {
    if (typeof sidebarRight.presentation?.getSnapshot === 'function') {
      const snap = sidebarRight.presentation.getSnapshot()
      if (snap && typeof snap === 'object') {
        return {
          sessionId: snap.sessionId,
          expanded: snap.expanded === true,
          activeKind: snap.activeKind,
        }
      }
    }
  } catch {
    // fallback below
  }
  try {
    const expanded = sidebarRight.isExpanded?.() === true
    const activeKind = expanded ? sidebarRight.active?.()?.kind : undefined
    const sessionId = sidebarRight.mounted?.getSnapshot?.()
    return { sessionId, expanded, activeKind }
  } catch {
    return { expanded: false, activeKind: undefined }
  }
}

/**
 * Pure helper executing toggle/open for one of the 4 curated header panel buttons.
 * - Clicking the currently open & active panel closes the rightbar.
 * - Clicking any other panel opens it (for `artifact`, without `params.path` so
 *   the session artifact list view is presented).
 */
export function activateHeaderPanel(
  sidebarRight: SidebarRightControllerLike | undefined,
  kind: HeaderPanelKind,
  opts?: { readonly sessionId?: string },
): 'closed' | 'opened' | 'noop' {
  if (!sidebarRight) return 'noop'
  const current = readRightbarPresentation(sidebarRight)
  if (current.expanded && current.activeKind === kind) {
    sidebarRight.toggleExpanded?.()
    return 'closed'
  }
  // Passing `{ params: {} }` (no `path`) to real `SidebarRightController.openTab`
  // increments `tab.navigation.revision` cleanly while keeping `params.path` empty,
  // so `dsh-artifact` resets to the current session's artifact list view.
  const openOpts = kind === 'artifact' ? { params: {} } : undefined
  try {
    if (typeof sidebarRight.openTab === 'function') {
      if (openOpts) sidebarRight.openTab(kind, openOpts)
      else sidebarRight.openTab(kind)
      return 'opened'
    }
    if (opts?.sessionId && typeof sidebarRight.openTabIn === 'function') {
      if (openOpts) sidebarRight.openTabIn(opts.sessionId, kind, openOpts)
      else sidebarRight.openTabIn(opts.sessionId, kind)
      return 'opened'
    }
  } catch {
    // ignore if session surface not mounted yet
  }
  return 'noop'
}

function readPromptStashCount(): number {
  try {
    const svc = (globalThis as { __DSH_SORA_PROMPT_STASH__?: PromptStashCountServiceLike })
      .__DSH_SORA_PROMPT_STASH__
    if (svc && typeof svc.getCount === 'function') {
      const n = svc.getCount()
      return Number.isFinite(n) && n > 0 ? n : 0
    }
  } catch {
    // ignore
  }
  return 0
}

function renderPanelIcon(React: ReactLike, kind: HeaderPanelKind): unknown {
  const baseProps = {
    width: 15,
    height: 15,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.15,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  switch (kind) {
    case 'dsh-context':
      // Stacked context layers icon (optically matched to native 16×16 product icons)
      return React.createElement(
        'svg',
        baseProps,
        React.createElement('path', { d: 'M8 2.25 2 5.25 8 8.25 14 5.25 8 2.25Z' }),
        React.createElement('path', { d: 'M2 8.25 8 11.25 14 8.25' }),
        React.createElement('path', { d: 'M2 11 8 14 14 11' }),
      )
    case 'artifact':
      // Document / artifact card icon
      return React.createElement(
        'svg',
        baseProps,
        React.createElement('path', { d: 'M4.25 1.75h5L13 5.5v7.5a1.25 1.25 0 0 1-1.25 1.25h-7.5A1.25 1.25 0 0 1 3 13V3a1.25 1.25 0 0 1 1.25-1.25Z' }),
        React.createElement('path', { d: 'M9.25 1.75V5.5H13' }),
        React.createElement('path', { d: 'M5.5 8.5h5' }),
        React.createElement('path', { d: 'M5.5 11.25h3.25' }),
      )
    case 'dsh-mneme:memory':
      // Memory / semantic node icon
      return React.createElement(
        'svg',
        baseProps,
        React.createElement('circle', { cx: 8, cy: 8, r: 2 }),
        React.createElement('circle', { cx: 3.5, cy: 3.75, r: 1.25 }),
        React.createElement('circle', { cx: 12.5, cy: 3.75, r: 1.25 }),
        React.createElement('circle', { cx: 3.5, cy: 12.25, r: 1.25 }),
        React.createElement('circle', { cx: 12.5, cy: 12.25, r: 1.25 }),
        React.createElement('path', { d: 'M4.5 4.7 6.5 6.6' }),
        React.createElement('path', { d: 'M11.5 4.7 9.5 6.6' }),
        React.createElement('path', { d: 'M4.5 11.3 6.5 9.4' }),
        React.createElement('path', { d: 'M11.5 11.3 9.5 9.4' }),
      )
    case 'prompt-stash':
      // Stacked prompt cards icon
      return React.createElement(
        'svg',
        baseProps,
        React.createElement('rect', { x: 2.25, y: 2, width: 9, height: 10, rx: 1.5 }),
        React.createElement('path', { d: 'M4.75 5h4' }),
        React.createElement('path', { d: 'M4.75 7.5h4' }),
        React.createElement('path', { d: 'M11.25 4.75h1.25A1.25 1.25 0 0 1 13.75 6v6.75A1.25 1.25 0 0 1 12.5 14H5.75A1.25 1.25 0 0 1 4.5 12.75V12' }),
      )
  }
}

const HEADER_PANELS_CSS = `
.dsh-hdr-panels {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  --app-region: no-drag;
  -webkit-app-region: no-drag;
}
.dsh-hdr-panel-btn {
  position: relative;
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: var(--dsh-radius-md, 8px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-hdr-panel-btn svg {
  width: 15px;
  height: 15px;
  display: block;
}
.dsh-hdr-panel-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-hdr-panel-btn:active {
  background: var(--dsh-active, var(--dsw-alias-interactive-bg-active, #e2e1dc));
}
.dsh-hdr-panel-btn:focus-visible {
  outline: 2px solid var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  outline-offset: -1px;
}
.dsh-hdr-panel-btn[data-active="true"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
  border-color: color-mix(in srgb, var(--dsh-accent, #2f5bd8) 24%, transparent);
}
.dsh-hdr-panel-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  pointer-events: none;
}
/* Group bottom-bar toggle beside right-sidebar toggle with a restrained solid hairline divider */
.wSkVaW_headerUtilities [data-dsh-ctx-entry] {
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.wSkVaW_headerUtilities [data-dsh-ctx-entry]:hover:not(:disabled) {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.wSkVaW_headerUtilities [data-dsh-bottom-toggle] {
  position: relative;
  border-radius: var(--dsh-radius-md, 8px);
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.wSkVaW_headerUtilities [data-dsh-bottom-toggle]:not(:first-child) {
  margin-left: 9px;
}
.wSkVaW_headerUtilities [data-dsh-bottom-toggle]:not(:first-child)::before {
  content: "";
  position: absolute;
  left: -9px;
  top: 50%;
  transform: translateY(-50%);
  width: 1px;
  height: 14px;
  background: var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  pointer-events: none;
}
html[data-motion="off"] .dsh-hdr-panel-btn {
  transition: none !important;
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-hdr-panel-btn {
    transition: none !important;
    animation: none !important;
  }
}
`

function ensureHeaderPanelStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  let el = document.getElementById(HEADER_PANELS_STYLE_ID)
  if (!el) {
    el = document.createElement('style')
    el.id = HEADER_PANELS_STYLE_ID
    document.head.appendChild(el)
  }
  if (el.textContent !== HEADER_PANELS_CSS) el.textContent = HEADER_PANELS_CSS
}

function conversationHasActivity(conv: Record<string, unknown> | undefined): boolean {
  if (!conv || typeof conv !== 'object') return false
  if (conv.streaming === true || conv.running === true) return true
  if (typeof conv.phase === 'string' && conv.phase !== 'blank' && conv.phase !== 'empty') return true
  if (Array.isArray(conv.turns) && conv.turns.length > 0) return true
  if (Array.isArray(conv.entries) && conv.entries.length > 0) return true
  if (Array.isArray(conv.messages) && conv.messages.length > 0) return true
  if (typeof conv.turnCount === 'number' && conv.turnCount > 0) return true
  return false
}

export function createHeaderPanelButtonsComponent(
  ctx: HeaderPanelButtonsContextLike,
  getTabsRegistry: () => SidebarRightTabsRegistryLike | undefined,
  getSidebarRight: () => SidebarRightControllerLike | undefined,
) {
  return function HeaderPanelButtons(props: HeaderPanelSlotProps): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const hookPanelId = typeof props?.usePanelInfo === 'function'
      ? props.usePanelInfo((info) => info?.activePanelId ?? null)
      : undefined
    const sessionSnap = typeof props?.useSession === 'function'
      ? props.useSession((s) => s)
      : undefined
    const convSnap = typeof props?.useConversation === 'function'
      ? props.useConversation((c) => c)
      : undefined

    const [tick, setTick] = React.useState(0)
    const [stashCount, setStashCount] = React.useState<number>(() => readPromptStashCount())

    React.useEffect(() => {
      ensureHeaderPanelStyles()
    }, [])

    // Subscribe to tabs registry, rightbar presentation/openTabs, layout panelInfo, and prompt-stash count
    React.useEffect(() => {
      const cleanups: Array<() => void> = []
      const bump = () => setTick((n) => n + 1)

      const tabsReg = getTabsRegistry()
      if (typeof tabsReg?.subscribe === 'function') {
        const off = tabsReg.subscribe(bump)
        if (typeof off === 'function') cleanups.push(off)
      }

      const sr = getSidebarRight()
      if (typeof sr?.presentation?.subscribe === 'function') {
        const off = sr.presentation.subscribe(bump)
        if (typeof off === 'function') cleanups.push(off)
      }
      if (typeof sr?.openTabs?.subscribe === 'function') {
        const off = sr.openTabs.subscribe(bump)
        if (typeof off === 'function') cleanups.push(off)
      }
      if (typeof sr?.mounted?.subscribe === 'function') {
        const off = sr.mounted.subscribe(bump)
        if (typeof off === 'function') cleanups.push(off)
      }

      const layout = safeGetService<LayoutServiceLike>(ctx, 'layout')
      if (typeof layout?.panelInfo?.subscribe === 'function') {
        const off = layout.panelInfo.subscribe(bump)
        if (typeof off === 'function') cleanups.push(off)
      }

      const syncStashCount = () => setStashCount(readPromptStashCount())
      syncStashCount()
      const stashSvc = (globalThis as { __DSH_SORA_PROMPT_STASH__?: PromptStashCountServiceLike })
        .__DSH_SORA_PROMPT_STASH__
      if (typeof stashSvc?.subscribe === 'function') {
        const off = stashSvc.subscribe(syncStashCount)
        if (typeof off === 'function') cleanups.push(off)
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const onCountEvent = (ev: Event) => {
          const detailCount = (ev as CustomEvent<{ count?: number }>).detail?.count
          if (typeof detailCount === 'number' && Number.isFinite(detailCount)) {
            setStashCount(Math.max(0, detailCount))
          } else {
            syncStashCount()
          }
        }
        window.addEventListener(PROMPT_STASH_COUNT_EVENT, onCountEvent)
        cleanups.push(() => window.removeEventListener(PROMPT_STASH_COUNT_EVENT, onCountEvent))
      }

      return () => {
        for (const off of cleanups) {
          try {
            off()
          } catch {
            // ignore
          }
        }
      }
    }, [])

    const layoutFallbackPanelId = safeGetService<LayoutServiceLike>(ctx, 'layout')
      ?.panelInfo?.getSnapshot?.()?.activePanelId
    const activePanelId = hookPanelId !== undefined ? hookPanelId : (layoutFallbackPanelId ?? null)

    const sessionId = props?.sessionId ?? getSidebarRight()?.mounted?.getSnapshot?.()
    const hidden = shouldHideHeaderPanels({
      sessionId,
      hideChrome: props?.hideChrome,
      activePanelId,
      sessionBlank: sessionSnap?.blank === true,
      hasConversationContent:
        (typeof sessionSnap?.messageCount === 'number' && sessionSnap.messageCount > 0)
        || conversationHasActivity(convSnap),
    })

    const tabsReg = getTabsRegistry()
    const availablePanels = React.useMemo(
      () => resolveAvailableHeaderPanels(tabsReg),
      [tabsReg, tick],
    )

    if (hidden || availablePanels.length === 0) {
      return null
    }

    const sr = getSidebarRight()
    const presentation = readRightbarPresentation(sr)

    return React.createElement(
      'div',
      {
        className: 'dsh-hdr-panels',
        role: 'toolbar',
        'aria-label': t(locale, 'headerPanels.groupLabel'),
        'data-dsh-sora-header-panels': 'true',
      },
      ...availablePanels.map((panel) => {
        const isActive = presentation.expanded && presentation.activeKind === panel.kind
        const name = t(locale, panel.labelKey)
        const hasDraftDot = panel.kind === 'prompt-stash' && stashCount > 0
        const ariaLabel = isActive
          ? t(locale, 'headerPanels.closePanel', { name })
          : hasDraftDot
            ? t(locale, 'headerPanels.promptStashHasDrafts', { count: stashCount })
            : t(locale, 'headerPanels.openPanel', { name })
        const title = hasDraftDot
          ? t(locale, 'headerPanels.promptStashHasDrafts', { count: stashCount })
          : name

        return React.createElement(
          'button',
          {
            key: panel.kind,
            type: 'button',
            className: 'dsh-hdr-panel-btn',
            'data-header-panel': panel.dataKey,
            'data-header-panel-kind': panel.kind,
            'data-active': isActive ? 'true' : 'false',
            'aria-pressed': isActive ? 'true' : 'false',
            'aria-label': ariaLabel,
            title,
            onClick: () => {
              activateHeaderPanel(sr, panel.kind, { sessionId })
              setTick((n) => n + 1)
            },
          },
          renderPanelIcon(React, panel.kind),
          hasDraftDot
            ? React.createElement('span', {
                className: 'dsh-hdr-panel-dot',
                'data-prompt-stash-dot': 'true',
                'aria-hidden': 'true',
              })
            : null,
        )
      }),
    )
  }
}

export function registerHeaderPanelButtons(
  ctx: HeaderPanelButtonsContextLike,
): (() => void) {
  const slots = ctx.slots
  if (!slots) return () => {}

  let currentTabsReg = safeGetService<SidebarRightTabsRegistryLike>(ctx, 'sidebarRightTabs')
  let currentSidebarRight = safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')

  const HeaderPanelButtons = createHeaderPanelButtonsComponent(
    ctx,
    () => currentTabsReg ?? safeGetService<SidebarRightTabsRegistryLike>(ctx, 'sidebarRightTabs'),
    () => currentSidebarRight ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight'),
  )

  const mountSlot = (registerSlots: SlotRegistryLike): (() => void) => {
    const dispose = registerSlots.inject(HEADER_UTILITIES_SLOT, () =>
      registerSlots.register(
        {
          name: HEADER_UTILITIES_SLOT,
          id: HEADER_PANELS_ID,
          order: HEADER_PANELS_ORDER,
          locale: 'taskSidebar',
        },
        HeaderPanelButtons,
      ),
    )
    return typeof dispose === 'function' ? (dispose as () => void) : () => {}
  }

  if (typeof ctx.inject === 'function') {
    const seat = ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scoped) => {
      currentTabsReg = safeGetService<SidebarRightTabsRegistryLike>(scoped, 'sidebarRightTabs')
      currentSidebarRight = safeGetService<SidebarRightControllerLike>(scoped, 'sidebarRight')
      const disposeSlot = mountSlot(scoped.slots ?? slots)
      return () => {
        disposeSlot()
        currentTabsReg = undefined
        currentSidebarRight = undefined
      }
    })
    return typeof seat === 'function' ? (seat as () => void) : () => {}
  }

  return mountSlot(slots)
}

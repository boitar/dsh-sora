/**
 * Settings section ("左侧栏导航" / "Sidebar Navigation", `order: 105`) for
 * managing left-sidebar top navigation entries: pinning/unpinning (including
 * `plugins`), custom ordering, top-nav collapse sync with the Plan C Whisper
 * Chevron Line, and one-click reset to defaults.
 *
 * Shares the live `sidebarPanelPrefs` store exposed by
 * `@deepseek-ai/dsh-client-ui-sidebar` so every change applies on the next frame
 * with zero refresh.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/sidebar-nav-settings
 */

import { resolveLocale, t, type SupportedLocale } from './locales.ts'
import type { TaskSidebarClientBus } from './sidebar-state-bus.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const SIDEBAR_NAV_SETTINGS_SECTION_ID = 'dsh-sora-sidebar-nav'
export const SIDEBAR_NAV_SETTINGS_ORDER = 105
export const SIDEBAR_NAV_SETTINGS_STYLE_ID = 'dsh-sora-sidebar-nav-settings-styles'
export const MAX_PINNED_PANELS = 4
const TASK_SIDEBAR_STATE_API_URL = './api/dsh-sora/task-sidebar/state'

export interface SidebarPanelEntry {
  readonly id: string
  readonly order: number
  readonly label: string
}

export interface SidebarPanelPrefsSnapshot {
  readonly unpinned: readonly string[]
  readonly order: readonly string[]
  readonly navCollapsed: boolean
}

export interface SidebarPanelPrefsService {
  readonly maxPinned?: number
  getSnapshot(): SidebarPanelPrefsSnapshot
  subscribe(listener: () => void): () => void
  getPanels(): readonly SidebarPanelEntry[]
  subscribePanels(listener: () => void): () => void
  getVisiblePinnedIds?(): readonly string[]
  setPinned(id: string, pinned: boolean): void
  setOrder(order: readonly string[]): void
  setNavCollapsed(collapsed: boolean): void
  reset(): void
}

/**
 * Shared single-row top-capsule visibility rule (4-slot cap, identical to
 * `patch_sidebar_panel_prefs` v4 and `patch_entry_customization_visible_pin` v2):
 * returns at most `maxPinned` panel IDs from `orderedPanels` that are not in
 * `unpinned`.
 */
export function computeVisiblePinnedIds(
  orderedPanels: readonly SidebarPanelEntry[],
  unpinned: readonly string[],
  maxPinned: number = MAX_PINNED_PANELS,
): string[] {
  const unpinnedSet = new Set(unpinned)
  const cap = Math.max(1, maxPinned)
  const visible: string[] = []
  for (const panel of orderedPanels) {
    if (unpinnedSet.has(panel.id)) continue
    visible.push(panel.id)
    if (visible.length >= cap) break
  }
  return visible
}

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

export interface SidebarNavSettingsContextLike {
  readonly locale?: LocaleServiceLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
}

export interface SidebarNavSettingsProps {
  readonly renderFactorySlot?: (
    name: string,
    props?: Record<string, unknown>,
  ) => unknown
}

const DEFAULT_PREFS: SidebarPanelPrefsSnapshot = {
  unpinned: [],
  order: [],
  navCollapsed: false,
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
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
    // Fallback to navigator language
  }
  const navLang = typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'
  return resolveLocale(navLang)
}

function isSidebarPanelPrefsService(value: unknown): value is SidebarPanelPrefsService {
  if (!value || typeof value !== 'object') return false
  const cand = value as Record<string, unknown>
  return (
    typeof cand.getSnapshot === 'function' &&
    typeof cand.subscribe === 'function' &&
    typeof cand.getPanels === 'function' &&
    typeof cand.subscribePanels === 'function' &&
    typeof cand.setPinned === 'function' &&
    typeof cand.setOrder === 'function' &&
    typeof cand.setNavCollapsed === 'function' &&
    typeof cand.reset === 'function'
  )
}

export function resolveSidebarPanelPrefsService(
  ctx?: SidebarNavSettingsContextLike,
): SidebarPanelPrefsService | null {
  try {
    const viaReflect = ctx?.reflect?.get?.('sidebarPanelPrefs')
    if (isSidebarPanelPrefsService(viaReflect)) return viaReflect
  } catch {
    // Ignore isolated Cordis scope access errors
  }
  try {
    const viaGet = ctx?.get?.('sidebarPanelPrefs')
    if (isSidebarPanelPrefsService(viaGet)) return viaGet
  } catch {
    // Ignore isolated Cordis scope access errors
  }
  const viaGlobal = (globalThis as { __DSH_SORA_SIDEBAR_PREFS__?: unknown })
    .__DSH_SORA_SIDEBAR_PREFS__
  if (isSidebarPanelPrefsService(viaGlobal)) return viaGlobal
  return null
}

export function sortSidebarPanels(
  panels: readonly SidebarPanelEntry[],
  order: readonly string[],
): SidebarPanelEntry[] {
  if (!Array.isArray(order) || order.length === 0) {
    return [...panels]
  }
  const rank = new Map<string, number>()
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i]
    if (typeof id === 'string' && !rank.has(id)) {
      rank.set(id, i)
    }
  }
  return panels
    .map((item, idx) => ({
      item,
      pos: rank.has(item.id) ? (rank.get(item.id) as number) : 1_000_000_000 + idx,
    }))
    .sort((a, b) => a.pos - b.pos)
    .map((entry) => entry.item)
}

export function movePanelInOrder(
  orderedIds: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] {
  const targetIndex = index + delta
  if (index < 0 || index >= orderedIds.length || targetIndex < 0 || targetIndex >= orderedIds.length) {
    return [...orderedIds]
  }
  const next = [...orderedIds]
  const tmp = next[index]
  next[index] = next[targetIndex]
  next[targetIndex] = tmp
  return next
}

const SIDEBAR_NAV_SETTINGS_CSS = `
.dsh-ts-navset {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  line-height: 1.5;
}
.dsh-ts-navset__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.dsh-ts-navset__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
}
.dsh-ts-navset__sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-ts-navset__card {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  overflow: hidden;
}
.dsh-ts-navset__top-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
}
.dsh-ts-navset__top-info {
  min-width: 0;
  flex: 1;
}
.dsh-ts-navset__top-label {
  font-size: 13px;
  font-weight: 500;
}
.dsh-ts-navset__top-desc {
  margin-top: 2px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-ts-navset__top-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.dsh-ts-navset__reset-btn {
  appearance: none;
  height: 30px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, transparent);
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 13px;
  font-weight: 500;
  padding: 0 12px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-ts-navset__reset-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-ts-navset__list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-ts-navset__list-cap {
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-ts-navset__list-hint {
  padding: 8px 16px;
  font-size: 12px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-base, #f5f4f1));
}
.dsh-ts-navset__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-ts-navset__row:last-child {
  border-bottom: none;
}
.dsh-ts-navset__row-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}
.dsh-ts-navset__icon {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-ts-navset__name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ts-navset__badge {
  flex: none;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
.dsh-ts-navset__badge[data-pinned="true"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}
.dsh-ts-navset__badge[data-pinned="false"] {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-ts-navset__controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dsh-ts-navset__order-btn {
  appearance: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, color var(--dsh-dur-fast, 100ms) ease, opacity var(--dsh-dur-fast, 100ms) ease;
}
.dsh-ts-navset__order-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-ts-navset__order-btn:disabled {
  opacity: 0.32;
  cursor: not-allowed;
}
.dsh-ts-navset__switch {
  appearance: none;
  position: relative;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  border: none;
  padding: 0;
  cursor: pointer;
  background: var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  transition: background-color var(--dsh-dur-base, 140ms) ease;
  flex: none;
}
.dsh-ts-navset__switch[aria-checked="true"] {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}
.dsh-ts-navset__switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(24, 24, 20, 0.22);
  transition: transform var(--dsh-dur-base, 140ms) cubic-bezier(0.2, 0.8, 0.2, 1);
}
.dsh-ts-navset__switch[aria-checked="true"]::after {
  transform: translateX(16px);
}
.dsh-ts-navset__pin-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: 6px;
}
.dsh-ts-navset__pin-text {
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  min-width: 52px;
  text-align: right;
}
.dsh-ts-navset__empty {
  padding: 18px 16px;
  text-align: center;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  font-size: 12px;
}
html[data-motion="off"] .dsh-ts-navset,
html[data-motion="off"] .dsh-ts-navset *,
html[data-motion="off"] .dsh-ts-navset *::after {
  transition: none !important;
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ts-navset,
  .dsh-ts-navset *,
  .dsh-ts-navset *::after {
    transition: none !important;
    animation: none !important;
  }
}
`

function ensureSidebarNavSettingsStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  let style = document.getElementById(SIDEBAR_NAV_SETTINGS_STYLE_ID)
  if (!style) {
    style = document.createElement('style')
    style.id = SIDEBAR_NAV_SETTINGS_STYLE_ID
    document.head.appendChild(style)
  }
  if (style.textContent !== SIDEBAR_NAV_SETTINGS_CSS) {
    style.textContent = SIDEBAR_NAV_SETTINGS_CSS
  }
}

export function SidebarNavSectionIcon(props: { readonly size?: number; readonly active?: boolean }): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
    React.createElement('line', { x1: 6.25, y1: 2.5, x2: 6.25, y2: 13.5 }),
    React.createElement('line', { x1: 3.75, y1: 5.5, x2: 4.5, y2: 5.5 }),
    React.createElement('line', { x1: 3.75, y1: 8, x2: 4.5, y2: 8 }),
    React.createElement('line', { x1: 3.75, y1: 10.5, x2: 4.5, y2: 10.5 }),
  )
}

function FallbackPanelIcon(React: ReactLike): unknown {
  return React.createElement(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('rect', { x: 2.5, y: 2.5, width: 11, height: 11, rx: 2.25 }),
    React.createElement('line', { x1: 5.5, y1: 6.25, x2: 10.5, y2: 6.25 }),
    React.createElement('line', { x1: 5.5, y1: 9.75, x2: 9, y2: 9.75 }),
  )
}

function ChevronIcon(React: ReactLike, direction: 'up' | 'down'): unknown {
  return React.createElement(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('path', {
      d: direction === 'up' ? 'M4 10 L8 6 L12 10' : 'M4 6 L8 10 L12 6',
    }),
  )
}

export function createSidebarNavSettingsSection(
  ctx: SidebarNavSettingsContextLike,
  stateBus?: TaskSidebarClientBus,
) {
  return function SidebarNavSettingsSection(props?: SidebarNavSettingsProps): unknown {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(ctx.locale)

    const [service, setService] = React.useState<SidebarPanelPrefsService | null>(() =>
      resolveSidebarPanelPrefsService(ctx),
    )
    const [prefs, setPrefs] = React.useState<SidebarPanelPrefsSnapshot>(() =>
      service ? service.getSnapshot() : DEFAULT_PREFS,
    )
    const [panels, setPanels] = React.useState<readonly SidebarPanelEntry[]>(() =>
      service ? service.getPanels() : [],
    )
    const [pinDefaultWorkspaceTop, setPinDefaultWorkspaceTop] = React.useState<boolean>(() =>
      stateBus ? stateBus.getState().prefs.pinDefaultWorkspaceTop !== false : true,
    )
    const [sidebarStateReadOnly, setSidebarStateReadOnly] = React.useState<boolean>(() =>
      stateBus ? stateBus.isReadOnly() : false,
    )
    const [standaloneRevision, setStandaloneRevision] = React.useState<number | null>(null)

    React.useEffect(() => {
      ensureSidebarNavSettingsStyles()
    }, [])

    React.useEffect(() => {
      const current = resolveSidebarPanelPrefsService(ctx)
      if (current !== service) {
        setService(current)
      }
      if (!current) return undefined
      setPrefs(current.getSnapshot())
      setPanels(current.getPanels())
      const offPrefs = current.subscribe(() => {
        setPrefs(current.getSnapshot())
      })
      const offPanels = current.subscribePanels(() => {
        setPanels(current.getPanels())
      })
      return () => {
        if (typeof offPrefs === 'function') offPrefs()
        if (typeof offPanels === 'function') offPanels()
      }
    }, [service])

    React.useEffect(() => {
      if (stateBus) {
        const syncFromBus = () => {
          setPinDefaultWorkspaceTop(stateBus.getState().prefs.pinDefaultWorkspaceTop !== false)
          setSidebarStateReadOnly(stateBus.isReadOnly())
        }
        syncFromBus()
        return stateBus.subscribe(syncFromBus)
      }
      if (typeof fetch !== 'function') return undefined
      let cancelled = false
      ;(async () => {
        try {
          const resp = await fetch(TASK_SIDEBAR_STATE_API_URL, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!resp.ok) {
            if (!cancelled) setSidebarStateReadOnly(true)
            return
          }
          const data = (await resp.json().catch(() => null)) as {
            readonly revision?: number
            readonly prefs?: { readonly pinDefaultWorkspaceTop?: boolean }
          } | null
          if (!cancelled && data && typeof data === 'object') {
            if (typeof data.revision === 'number') setStandaloneRevision(data.revision)
            if (typeof data.prefs?.pinDefaultWorkspaceTop === 'boolean') {
              setPinDefaultWorkspaceTop(data.prefs.pinDefaultWorkspaceTop)
            }
            setSidebarStateReadOnly(false)
          }
        } catch {
          if (!cancelled) setSidebarStateReadOnly(true)
        }
      })()
      return () => {
        cancelled = true
      }
    }, [])

    const orderedPanels = React.useMemo(
      () => sortSidebarPanels(panels, prefs.order),
      [panels, prefs.order],
    )
    const maxPinned = typeof service?.maxPinned === 'number' && service.maxPinned > 0
      ? service.maxPinned
      : MAX_PINNED_PANELS
    const visiblePinnedIds = React.useMemo(() => {
      if (typeof service?.getVisiblePinnedIds === 'function') {
        const live = service.getVisiblePinnedIds()
        if (Array.isArray(live)) return live
      }
      return computeVisiblePinnedIds(orderedPanels, prefs.unpinned, maxPinned)
    }, [service, orderedPanels, prefs.unpinned, maxPinned])
    const visiblePinnedSet = React.useMemo(() => new Set(visiblePinnedIds), [visiblePinnedIds])

    const renderPanelIcon = (id: string): unknown => {
      if (typeof props?.renderFactorySlot === 'function') {
        try {
          const rendered = props.renderFactorySlot('sidebar.panel.icon', {
            id,
            size: 16,
            active: false,
          })
          if (rendered !== null && rendered !== undefined && rendered !== false) {
            return rendered
          }
        } catch {
          // Fallback to minimal SVG icon
        }
      }
      return FallbackPanelIcon(React)
    }

    const handleToggleCollapse = (): void => {
      if (!service) return
      service.setNavCollapsed(!prefs.navCollapsed)
    }

    const handleTogglePinDefaultWorkspaceTop = (): void => {
      if (sidebarStateReadOnly) return
      const next = !pinDefaultWorkspaceTop
      setPinDefaultWorkspaceTop(next)
      if (stateBus?.commitPatch({ prefs: { pinDefaultWorkspaceTop: next } })) {
        return
      }
      if (typeof fetch !== 'function') return
      void (async () => {
        try {
          let rev = standaloneRevision
          if (rev === null) {
            const getResp = await fetch(TASK_SIDEBAR_STATE_API_URL, {
              method: 'GET',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!getResp.ok) return
            const cur = (await getResp.json().catch(() => null)) as { readonly revision?: number } | null
            if (typeof cur?.revision !== 'number') return
            rev = cur.revision
          }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const patchResp = await fetch(TASK_SIDEBAR_STATE_API_URL, {
              method: 'PATCH',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({
                baseRevision: rev,
                prefs: { pinDefaultWorkspaceTop: next },
              }),
            })
            if (patchResp.ok) {
              const updated = (await patchResp.json().catch(() => null)) as {
                readonly revision?: number
                readonly prefs?: { readonly pinDefaultWorkspaceTop?: boolean }
              } | null
              if (typeof updated?.revision === 'number') setStandaloneRevision(updated.revision)
              if (typeof updated?.prefs?.pinDefaultWorkspaceTop === 'boolean') {
                setPinDefaultWorkspaceTop(updated.prefs.pinDefaultWorkspaceTop)
              }
              return
            }
            if (patchResp.status === 409) {
              const conflict = (await patchResp.json().catch(() => null)) as {
                readonly current?: { readonly revision?: number }
              } | null
              if (typeof conflict?.current?.revision === 'number') {
                rev = conflict.current.revision
                continue
              }
            }
            break
          }
        } catch {
          // ignore transient network failure
        }
      })()
    }

    const handleReset = (): void => {
      if (!service) return
      service.reset()
    }

    const handleTogglePin = (id: string, currentlyPinned: boolean): void => {
      if (!service) return
      service.setPinned(id, !currentlyPinned)
    }

    const handleMove = (index: number, delta: -1 | 1): void => {
      if (!service) return
      const currentIds = orderedPanels.map((panel) => panel.id)
      const nextOrder = movePanelInOrder(currentIds, index, delta)
      service.setOrder(nextOrder)
    }

    return h(
      'section',
      {
        className: 'dsh-ts-navset',
        'aria-label': t(locale, 'navSettings.nav'),
        'data-dsh-sora-sidebar-nav-settings': 'true',
      },
      h(
        'header',
        { className: 'dsh-ts-navset__header' },
        h(
          'div',
          null,
          h('h2', { className: 'dsh-ts-navset__title' }, t(locale, 'navSettings.title')),
          h('p', { className: 'dsh-ts-navset__sub' }, t(locale, 'navSettings.subtitle')),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-ts-navset__reset-btn',
            'data-nav-reset': 'true',
            disabled: !service,
            onClick: handleReset,
          },
          t(locale, 'navSettings.reset'),
        ),
      ),
      h(
        'div',
        { className: 'dsh-ts-navset__card' },
        h(
          'div',
          { className: 'dsh-ts-navset__top-row' },
          h(
            'div',
            { className: 'dsh-ts-navset__top-info' },
            h('div', { className: 'dsh-ts-navset__top-label' }, t(locale, 'navSettings.collapseLabel')),
            h('div', { className: 'dsh-ts-navset__top-desc' }, t(locale, 'navSettings.collapseDesc')),
          ),
          h(
            'div',
            { className: 'dsh-ts-navset__top-actions' },
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-ts-navset__switch',
              'aria-checked': prefs.navCollapsed ? 'true' : 'false',
              'aria-label': t(locale, 'navSettings.collapseLabel'),
              'data-nav-collapse-toggle': 'true',
              disabled: !service,
              onClick: handleToggleCollapse,
            }),
          ),
        ),
      ),
      h(
        'div',
        { className: 'dsh-ts-navset__card' },
        h(
          'div',
          { className: 'dsh-ts-navset__top-row' },
          h(
            'div',
            { className: 'dsh-ts-navset__top-info' },
            h(
              'div',
              { className: 'dsh-ts-navset__top-label' },
              t(locale, 'navSettings.pinDefaultWorkspaceTopLabel'),
            ),
            h(
              'div',
              { className: 'dsh-ts-navset__top-desc' },
              t(locale, 'navSettings.pinDefaultWorkspaceTopDesc'),
            ),
          ),
          h(
            'div',
            { className: 'dsh-ts-navset__top-actions' },
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-ts-navset__switch',
              'aria-checked': pinDefaultWorkspaceTop ? 'true' : 'false',
              'aria-label': t(locale, 'navSettings.pinDefaultWorkspaceTopLabel'),
              'data-pin-default-workspace-top-toggle': 'true',
              disabled: sidebarStateReadOnly,
              onClick: handleTogglePinDefaultWorkspaceTop,
            }),
          ),
        ),
      ),
      h(
        'div',
        { className: 'dsh-ts-navset__card' },
        h(
          'div',
          { className: 'dsh-ts-navset__list-head' },
          h('span', null, t(locale, 'navSettings.listTitle')),
          h(
            'span',
            {
              className: 'dsh-ts-navset__list-cap',
              'data-nav-pinned-count': `${visiblePinnedIds.length}/${maxPinned}`,
            },
            t(locale, 'navSettings.pinnedCount', {
              count: visiblePinnedIds.length,
              max: maxPinned,
            }),
          ),
        ),
        h(
          'div',
          { className: 'dsh-ts-navset__list-hint' },
          t(locale, 'navSettings.fifoHint', { max: maxPinned }),
        ),
        !service
          ? h('div', { className: 'dsh-ts-navset__empty' }, t(locale, 'navSettings.unavailable'))
          : orderedPanels.length === 0
            ? h('div', { className: 'dsh-ts-navset__empty' }, t(locale, 'navSettings.empty'))
            : orderedPanels.map((panel, index) => {
                const isPinned = visiblePinnedSet.has(panel.id)
                const isFirst = index === 0
                const isLast = index === orderedPanels.length - 1
                const pinActionLabel = isPinned
                  ? t(locale, 'navSettings.unpinAction')
                  : t(locale, 'navSettings.pinAction')
                return h(
                  'div',
                  {
                    key: panel.id,
                    className: 'dsh-ts-navset__row',
                    'data-sidebar-nav-row': panel.id,
                  },
                  h(
                    'div',
                    { className: 'dsh-ts-navset__row-main' },
                    h('span', { className: 'dsh-ts-navset__icon', 'aria-hidden': 'true' }, renderPanelIcon(panel.id)),
                    h('span', { className: 'dsh-ts-navset__name' }, panel.label || panel.id),
                    h(
                      'span',
                      {
                        className: 'dsh-ts-navset__badge',
                        'data-pinned': isPinned ? 'true' : 'false',
                      },
                      isPinned
                        ? t(locale, 'navSettings.statusPinned')
                        : t(locale, 'navSettings.statusMore'),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'dsh-ts-navset__controls' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ts-navset__order-btn',
                        'data-panel-move-up': panel.id,
                        'aria-label': `${t(locale, 'navSettings.moveUp')} ${panel.label || panel.id}`,
                        title: t(locale, 'navSettings.moveUp'),
                        disabled: isFirst,
                        onClick: () => handleMove(index, -1),
                      },
                      ChevronIcon(React, 'up'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ts-navset__order-btn',
                        'data-panel-move-down': panel.id,
                        'aria-label': `${t(locale, 'navSettings.moveDown')} ${panel.label || panel.id}`,
                        title: t(locale, 'navSettings.moveDown'),
                        disabled: isLast,
                        onClick: () => handleMove(index, 1),
                      },
                      ChevronIcon(React, 'down'),
                    ),
                    h(
                      'span',
                      { className: 'dsh-ts-navset__pin-wrap' },
                      h('span', { className: 'dsh-ts-navset__pin-text' }, pinActionLabel),
                      h('button', {
                        type: 'button',
                        role: 'switch',
                        className: 'dsh-ts-navset__switch',
                        'data-panel-pin-toggle': panel.id,
                        'aria-checked': isPinned ? 'true' : 'false',
                        'aria-label': `${pinActionLabel}: ${panel.label || panel.id}`,
                        title: pinActionLabel,
                        onClick: () => handleTogglePin(panel.id, isPinned),
                      }),
                    ),
                  ),
                )
              }),
      ),
    )
  }
}

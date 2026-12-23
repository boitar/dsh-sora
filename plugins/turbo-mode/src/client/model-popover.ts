/**
 * Unified Model · Precision Ruler Reasoning Effort · Turbo Mode Popover ("Plan A+").
 *
 * Shadows upstream `@deepseek-ai/dsh-client-ui-model-selection` on the single slot
 * `conversation.input.model` at `priority: -10` while sharing the exact per-session
 * `ModelDirectory` (`ctx.modelDirectories.directoryFor(sessionId)`) so `/model`,
 * Hero (new chat), and active conversation views stay 100% synchronized.
 *
 * Also integrates the Turbo Mode toggle directly into the unified capsule & popover
 * via the shared `TurboModeSyncHub` (real-time bidirectional sync with
 * Settings › Turbo Mode), freeing `conversation.input.right` for Prompt Stash.
 *
 * Strict theme & runtime invariants:
 * - Light mode uses crisp native `#ffffff` surfaces for the popover, hover quick-view
 *   card, and one-time coachmark bubble; dark mode (`body[data-ds-dark-theme]`) uses
 *   elevated dark surfaces — NEVER a dark-on-light popover.
 * - Zero capability comparison dot matrices; clean model list + precision vernier
 *   ruler (GPU `translate3d`) + integrated Turbo Mode switch.
 * - Native button reset (`appearance: none; border: 1px solid transparent; box-shadow: none`)
 *   to prevent Windows WebView2 black borders; zero native `title` attribute; respects
 *   `html[data-motion="off"]`.
 *
 * @module @dsh-sora/dsh-turbo-mode/client/model-popover
 */

import {
  t,
  type SupportedLocale,
  type TurboModeLocaleKey,
} from './locales.ts'
import type {
  TurboModeClientContext,
  TurboModeSyncHub,
  TurboSyncStateSnapshot,
} from './index.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const MODEL_SLOT_NAME = 'conversation.input.model'
export const MODEL_SLOT_PRIORITY = -10
export const MODEL_GUIDE_STORAGE_KEY = 'dsh-sora:model-popover-guide-v1'
export const MODEL_GUIDE_DISMISS_EVENT = 'dsh-sora:model-popover-guide-dismissed'
export const MODEL_POPOVER_STYLE_TAG_ID = '@dsh-sora/dsh-turbo-mode/model-popover'

export interface ModelReasoningEffortLike {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface ModelReasoningLike {
  readonly efforts: readonly ModelReasoningEffortLike[]
  readonly defaultEffort?: string
}

export interface ModelCatalogBadgeLike {
  readonly tone?: string
  readonly text: string | Record<string, string>
}

export interface ModelCatalogModelLike {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoningLike
  readonly badge?: ModelCatalogBadgeLike
}

export interface ModelProviderGroupLike {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModelLike[]
}

export interface ModelCatalogFailureLike {
  readonly id: string
  readonly name: string
  readonly message: string
}

export interface ModelSelectionLike {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface ModelDirectoryStateLike {
  readonly current: ModelSelectionLike | null
  readonly retainedEffort?: string
  readonly routable: boolean | null
  readonly groups: readonly ModelProviderGroupLike[]
  readonly failures: readonly ModelCatalogFailureLike[]
  readonly status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  readonly pending: ModelSelectionLike | null
  readonly error: string | null
}

export interface ModelDirectoryStoreLike {
  getSnapshot(): ModelDirectoryStateLike
  subscribe(listener: () => void): () => void
}

export type ModelSelectResultLike =
  | { readonly ok: true; readonly value?: void }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

export interface ModelDirectoryLike {
  readonly store: ModelDirectoryStoreLike
  load(): Promise<ModelDirectoryStateLike>
  select(selection: ModelSelectionLike): Promise<ModelSelectResultLike>
}

export interface ModelDirectoriesServiceLike {
  directoryFor(sessionId: string): ModelDirectoryLike
}

export interface SessionsServiceLike {
  subagentAddress?(sessionId: string): unknown
}

export interface UnifiedModelInjectedProps {
  readonly available: boolean
  readonly directory: ModelDirectoryStoreLike
  readonly load: () => void
  readonly resolveText: (text: ModelCatalogBadgeLike['text']) => string
  readonly select: (selection: ModelSelectionLike) => Promise<ModelSelectResultLike | undefined>
}

export interface UnifiedModelSlotProps extends UnifiedModelInjectedProps {
  readonly locked?: boolean
  readonly sessionId?: string
}

export interface EffortChoiceItem {
  readonly key: string
  readonly effort: string | undefined
  readonly label: string
  readonly rawName: string
}

export interface FloatingAnchorRect {
  readonly top: number
  readonly left: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

export interface FloatingAnchorPosition {
  readonly left: number
  readonly bottom: number
  readonly arrowRight: number
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useRef<T>(init: T): { current: T }
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
}

interface ReactDomLike {
  createPortal?(children: unknown, container: Element): unknown
}

interface SettingsShellStoreLike {
  create?(): {
    readonly actions?: {
      open?(): void
      openSection?(sectionId: string): void
    }
  }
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
      // fall through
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

export function orderModelProviders<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return [...groups].sort(
    (left, right) =>
      (left.id === 'deepseek-account' ? 0 : left.id === 'deepseek-official' ? 1 : 2)
      - (right.id === 'deepseek-account' ? 0 : right.id === 'deepseek-official' ? 1 : 2),
  )
}

const EFFORT_LABEL_KEY_MAP: Readonly<Record<string, TurboModeLocaleKey>> = {
  auto: 'model.effort.auto',
  default: 'model.effort.auto',
  off: 'model.effort.off',
  none: 'model.effort.off',
  disabled: 'model.effort.off',
  minimal: 'model.effort.minimal',
  min: 'model.effort.minimal',
  low: 'model.effort.low',
  medium: 'model.effort.medium',
  med: 'model.effort.medium',
  moderate: 'model.effort.medium',
  high: 'model.effort.high',
  xhigh: 'model.effort.xhigh',
  max: 'model.effort.xhigh',
  very_high: 'model.effort.xhigh',
  veryhigh: 'model.effort.xhigh',
  ultra: 'model.effort.xhigh',
}

export function formatEffortLabel(
  locale: SupportedLocale,
  effortId: string | undefined,
  fallbackName?: string,
): string {
  if (effortId === undefined) return t(locale, 'model.effort.auto')
  const normalized = effortId.trim().toLowerCase().replace(/[\s-]+/g, '_')
  const key = EFFORT_LABEL_KEY_MAP[normalized]
  if (key) return t(locale, key)
  const trimmedName = fallbackName?.trim()
  if (trimmedName) {
    const byName = EFFORT_LABEL_KEY_MAP[trimmedName.toLowerCase().replace(/[\s-]+/g, '_')]
    if (byName) return t(locale, byName)
    return trimmedName
  }
  return effortId
}

export function buildEffortChoices(
  locale: SupportedLocale,
  reasoning: ModelReasoningLike | undefined,
): readonly EffortChoiceItem[] {
  if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
    return []
  }
  const list: EffortChoiceItem[] = []
  if (reasoning.defaultEffort === undefined) {
    const autoLabel = t(locale, 'model.effort.auto')
    list.push({
      key: 'provider-default',
      effort: undefined,
      label: autoLabel,
      rawName: autoLabel,
    })
  }
  for (const eff of reasoning.efforts) {
    list.push({
      key: `effort:${eff.id}`,
      effort: eff.id,
      label: formatEffortLabel(locale, eff.id, eff.name),
      rawName: eff.name || eff.id,
    })
  }
  return list
}

export function computeRulerDragPosition(
  clientX: number,
  trackLeft: number,
  trackWidth: number,
  count: number,
): { readonly progress: number; readonly index: number } {
  if (count <= 1 || trackWidth <= 0) {
    return { progress: 0, index: 0 }
  }
  const slotWidth = trackWidth / count
  const halfSlot = slotWidth / 2
  const usable = Math.max(1, trackWidth - slotWidth)
  const raw = (clientX - (trackLeft + halfSlot)) / usable
  const clamped = Math.max(0, Math.min(1, raw))
  const progress = clamped * (count - 1)
  const index = Math.max(0, Math.min(count - 1, Math.round(progress)))
  return { progress, index }
}

export function computeFloatingAnchorPos(
  triggerRect: FloatingAnchorRect,
  panelWidth: number,
  viewportWidth: number,
  viewportHeight: number,
  gap: number = 10,
): FloatingAnchorPosition {
  const margin = 12
  const maxWidth = Math.max(160, viewportWidth - margin * 2)
  const effWidth = Math.min(panelWidth, maxWidth)
  let left = triggerRect.right - effWidth
  if (left < margin) left = margin
  if (left + effWidth > viewportWidth - margin) {
    left = Math.max(margin, viewportWidth - margin - effWidth)
  }
  const rawBottom = viewportHeight - triggerRect.top + gap
  const bottom = Math.max(margin, Math.min(viewportHeight - margin - 48, rawBottom))
  const triggerCenterX = triggerRect.left + triggerRect.width / 2
  const panelRight = left + effWidth
  const arrowRight = Math.max(14, Math.min(effWidth - 18, panelRight - triggerCenterX))
  return {
    left: Math.round(left),
    bottom: Math.round(bottom),
    arrowRight: Math.round(arrowRight),
  }
}

export function readGuideDismissed(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(MODEL_GUIDE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function markGuideDismissed(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MODEL_GUIDE_STORAGE_KEY, '1')
    }
  } catch {
    // ignore restricted storage
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(MODEL_GUIDE_DISMISS_EVENT))
    } catch {
      // ignore
    }
  }
}

export function openModelsSettings(ctx: TurboModeClientContext): boolean {
  try {
    const slots = ctx.slots as {
      entriesOfSlot?: (name: string) => readonly unknown[]
      entries?: (name: string) => readonly unknown[]
    }
    const entries = slots?.entriesOfSlot?.('sidebar.settings') ?? slots?.entries?.('sidebar.settings') ?? []
    for (const entry of entries) {
      const store = (entry as { store?: SettingsShellStoreLike; options?: { store?: SettingsShellStoreLike } })
        .options?.store
        ?? (entry as { store?: SettingsShellStoreLike }).store
      const inst = typeof store?.create === 'function' ? store.create() : undefined
      if (typeof inst?.actions?.openSection === 'function') {
        inst.actions.openSection('models')
        return true
      }
      if (typeof inst?.actions?.open === 'function') {
        inst.actions.open()
        return true
      }
    }
  } catch {
    // fallback below
  }
  if (typeof document !== 'undefined') {
    const trigger = document.querySelector<HTMLElement>(
      '[data-settings-trigger], button[aria-label*="Settings"], button[aria-label*="设置"]',
    )
    if (trigger) {
      trigger.click()
      return true
    }
  }
  return false
}

export const MODEL_POPOVER_CSS = `
.dsh-ump-root{
  position:relative;
  display:inline-flex;
  align-items:center;
  min-width:0;
  flex:0 1 auto;
}
.dsh-ump-trigger{
  appearance:none;
  -webkit-appearance:none;
  box-sizing:border-box;
  display:inline-flex;
  align-items:center;
  gap:5px;
  min-width:0;
  max-width:360px;
  height:28px;
  padding:0 7px 0 8px;
  margin:0;
  border-radius:var(--dsw-radius-sm,8px);
  border:1px solid transparent;
  background:transparent;
  box-shadow:none;
  outline:none;
  color:var(--dsw-alias-label-secondary,#52525b);
  font-family:inherit;
  font-size:12.5px;
  line-height:18px;
  font-weight:500;
  cursor:pointer;
  transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease;
}
.dsh-ump-trigger:hover:not(:disabled),
.dsh-ump-trigger[data-open="true"]{
  background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));
  color:var(--dsw-alias-label-primary,#18181b);
}
body[data-ds-dark-theme] .dsh-ump-trigger:hover:not(:disabled),
body[data-ds-dark-theme] .dsh-ump-trigger[data-open="true"]{
  background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));
  color:var(--dsw-alias-label-primary,#f4f4f5);
}
.dsh-ump-trigger[data-turbo-state="on"]{
  background:rgba(245,158,11,.10);
  border-color:rgba(245,158,11,.26);
}
.dsh-ump-trigger[data-turbo-state="on"]:hover:not(:disabled),
.dsh-ump-trigger[data-turbo-state="on"][data-open="true"]{
  background:rgba(245,158,11,.16);
  border-color:rgba(245,158,11,.38);
}
body[data-ds-dark-theme] .dsh-ump-trigger[data-turbo-state="on"]{
  background:rgba(245,158,11,.14);
  border-color:rgba(245,158,11,.30);
}
body[data-ds-dark-theme] .dsh-ump-trigger[data-turbo-state="on"]:hover:not(:disabled),
body[data-ds-dark-theme] .dsh-ump-trigger[data-turbo-state="on"][data-open="true"]{
  background:rgba(245,158,11,.20);
  border-color:rgba(245,158,11,.42);
}
.dsh-ump-trigger[data-turbo-state="degraded"]{
  background:rgba(180,83,9,.09);
  border-color:rgba(180,83,9,.24);
}
.dsh-ump-trigger:focus-visible{
  outline:none;
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsh-accent,#2b5ce6));
}
.dsh-ump-trigger:disabled{
  opacity:.52;
  cursor:default;
}
.dsh-ump-sparkle{
  flex:0 0 auto;
  color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
  opacity:.86;
  display:block;
}
.dsh-ump-model-name{
  display:var(--dsh-composer-model-text-display,inline);
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  color:var(--dsw-alias-label-primary,#18181b);
  font-weight:500;
}
body[data-ds-dark-theme] .dsh-ump-model-name{
  color:var(--dsw-alias-label-primary,#f4f4f5);
}
.dsh-ump-effort-badge{
  display:var(--dsh-composer-model-text-display,inline);
  flex-shrink:1000;
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  font-size:12px;
  font-weight:450;
  color:var(--dsw-alias-label-tertiary,#71717a);
}
.dsh-ump-vdiv{
  flex:0 0 1px;
  width:1px;
  height:12px;
  margin:0 1px;
  background:var(--dsw-alias-border-l2,rgba(128,128,128,.24));
  pointer-events:none;
}
.dsh-ump-bolt-wrap{
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  width:16px;
  height:16px;
  color:var(--dsw-alias-label-secondary,#71717a);
  opacity:.6;
  transition:color 140ms ease,opacity 140ms ease;
}
.dsh-ump-trigger[data-turbo-state="on"] .dsh-ump-bolt-wrap{
  color:#d97706;
  opacity:1;
}
body[data-ds-dark-theme] .dsh-ump-trigger[data-turbo-state="on"] .dsh-ump-bolt-wrap{
  color:#f59e0b;
  opacity:1;
}
.dsh-ump-trigger[data-turbo-state="degraded"] .dsh-ump-bolt-wrap{
  color:#b45309;
  opacity:1;
}
body[data-ds-dark-theme] .dsh-ump-trigger[data-turbo-state="degraded"] .dsh-ump-bolt-wrap{
  color:#d97706;
  opacity:1;
}
.dsh-ump-offline-dot{
  position:absolute;
  right:-1px;
  bottom:-1px;
  width:5px;
  height:5px;
  border-radius:999px;
  background:#9ca3af;
  box-shadow:0 0 0 1.5px var(--dsw-specific-input-major,#ffffff);
  pointer-events:none;
}
.dsh-ump-trigger[data-turbo-state="degraded"] .dsh-ump-offline-dot{
  background:#d97706;
}
body[data-ds-dark-theme] .dsh-ump-offline-dot{
  box-shadow:0 0 0 1.5px var(--dsw-specific-input-major,#18181b);
}
.dsh-ump-chevron{
  flex:0 0 auto;
  color:var(--dsw-alias-label-tertiary,#71717a);
  transition:transform 140ms ease;
  display:block;
}
.dsh-ump-trigger[data-open="true"] .dsh-ump-chevron{
  transform:rotate(180deg);
}
.dsh-ump-spinner{
  width:11px;
  height:11px;
  border-radius:999px;
  border:1.5px solid currentColor;
  border-top-color:transparent;
  animation:dsh-ump-spin 700ms linear infinite;
  flex:0 0 auto;
}
@keyframes dsh-ump-spin{
  to{transform:rotate(360deg);}
}

/* ── Theme-Matched Light White / Dark Gray Floating Surfaces ─────────────────── */
.dsh-ump-surface{
  box-sizing:border-box;
  background:#ffffff;
  color:#18181b;
  border:1px solid rgba(15,23,42,.10);
  box-shadow:0 12px 32px rgba(15,23,42,.12),0 2px 6px rgba(15,23,42,.06);
  font-family:inherit;
}
body[data-ds-dark-theme] .dsh-ump-surface{
  background:var(--dsw-alias-bg-elevated,#222226);
  color:#f4f4f5;
  border:1px solid rgba(255,255,255,.11);
  box-shadow:0 14px 36px rgba(0,0,0,.48),0 2px 8px rgba(0,0,0,.30);
}
.dsh-ump-surface *,
.dsh-ump-surface *::before,
.dsh-ump-surface *::after{
  box-sizing:border-box;
}

/* ── Tier 2: Hover 3-in-1 Quick-View Card (White in Light, Dark Gray in Dark) ── */
.dsh-ump-hover-card{
  position:fixed;
  z-index:1250;
  width:274px;
  max-width:calc(100vw - 24px);
  padding:10px 12px;
  border-radius:11px;
  pointer-events:none;
  animation:dsh-ump-fade-in 120ms ease both;
}
.dsh-ump-hover-rows{
  display:flex;
  flex-direction:column;
  gap:5px;
}
.dsh-ump-hover-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  font-size:12px;
  line-height:17px;
}
.dsh-ump-hover-key{
  color:#64748b;
  flex:0 0 auto;
}
body[data-ds-dark-theme] .dsh-ump-hover-key{
  color:#a1a1aa;
}
.dsh-ump-hover-val{
  color:#18181b;
  font-weight:550;
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  text-align:right;
  font-variant-numeric:tabular-nums;
}
body[data-ds-dark-theme] .dsh-ump-hover-val{
  color:#f4f4f5;
}
.dsh-ump-hover-val[data-turbo-on="true"]{
  color:#d97706;
}
body[data-ds-dark-theme] .dsh-ump-hover-val[data-turbo-on="true"]{
  color:#f59e0b;
}
.dsh-ump-hover-hint{
  margin-top:8px;
  padding-top:7px;
  border-top:1px solid rgba(15,23,42,.08);
  font-size:11px;
  line-height:15px;
  color:#64748b;
}
body[data-ds-dark-theme] .dsh-ump-hover-hint{
  border-top-color:rgba(255,255,255,.09);
  color:#a1a1aa;
}

/* ── Tier 3: One-Time Upgrade Coachmark Bubble (White in Light, Dark in Dark) ── */
.dsh-ump-guide{
  position:fixed;
  z-index:1240;
  width:292px;
  max-width:calc(100vw - 24px);
  padding:12px 13px 11px;
  border-radius:12px;
  pointer-events:auto;
  animation:dsh-ump-fade-in 160ms ease both;
}
.dsh-ump-guide-arrow{
  position:absolute;
  bottom:-5px;
  width:9px;
  height:9px;
  background:#ffffff;
  border-right:1px solid rgba(15,23,42,.10);
  border-bottom:1px solid rgba(15,23,42,.10);
  transform:rotate(45deg);
  pointer-events:none;
}
body[data-ds-dark-theme] .dsh-ump-guide-arrow{
  background:var(--dsw-alias-bg-elevated,#222226);
  border-right-color:rgba(255,255,255,.11);
  border-bottom-color:rgba(255,255,255,.11);
}
.dsh-ump-guide-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  margin-bottom:5px;
}
.dsh-ump-guide-title-wrap{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.dsh-ump-guide-badge{
  display:inline-flex;
  align-items:center;
  padding:1px 6px;
  border-radius:999px;
  font-size:10.5px;
  font-weight:650;
  line-height:15px;
  background:rgba(245,158,11,.14);
  color:#b45309;
  flex:0 0 auto;
}
body[data-ds-dark-theme] .dsh-ump-guide-badge{
  background:rgba(245,158,11,.20);
  color:#fbbf24;
}
.dsh-ump-guide-title{
  font-size:12.5px;
  font-weight:650;
  line-height:17px;
  color:#18181b;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
body[data-ds-dark-theme] .dsh-ump-guide-title{
  color:#f4f4f5;
}
.dsh-ump-guide-close{
  appearance:none;
  -webkit-appearance:none;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:22px;
  height:22px;
  padding:0;
  border:none;
  border-radius:6px;
  background:transparent;
  color:#64748b;
  font-size:15px;
  line-height:1;
  cursor:pointer;
  flex:0 0 auto;
}
.dsh-ump-guide-close:hover{
  background:rgba(15,23,42,.06);
  color:#18181b;
}
body[data-ds-dark-theme] .dsh-ump-guide-close{
  color:#a1a1aa;
}
body[data-ds-dark-theme] .dsh-ump-guide-close:hover{
  background:rgba(255,255,255,.08);
  color:#f4f4f5;
}
.dsh-ump-guide-body{
  margin:0 0 10px;
  font-size:12px;
  line-height:17.5px;
  color:#475569;
}
body[data-ds-dark-theme] .dsh-ump-guide-body{
  color:#d4d4d8;
}
.dsh-ump-guide-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
.dsh-ump-guide-once{
  font-size:11px;
  line-height:15px;
  color:#94a3b8;
}
body[data-ds-dark-theme] .dsh-ump-guide-once{
  color:#71717a;
}
.dsh-ump-guide-try{
  appearance:none;
  -webkit-appearance:none;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  height:25px;
  padding:0 10px;
  border-radius:7px;
  border:1px solid transparent;
  background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
  color:#ffffff;
  font-size:11.5px;
  font-weight:600;
  cursor:pointer;
  white-space:nowrap;
  flex:0 0 auto;
}
.dsh-ump-guide-try:hover{
  opacity:.92;
}

/* ── Unified Floating Popover Panel ─────────────────────────────────────────── */
.dsh-ump-popover{
  position:fixed;
  z-index:1260;
  width:328px;
  max-width:calc(100vw - 24px);
  max-height:min(540px,calc(100dvh - 88px));
  border-radius:14px;
  display:flex;
  flex-direction:column;
  overflow:hidden;
  user-select:none;
  animation:dsh-ump-pop-in 140ms cubic-bezier(.22,1,.36,1) both;
}
@keyframes dsh-ump-fade-in{
  from{opacity:0;transform:translate3d(0,4px,0);}
  to{opacity:1;transform:translate3d(0,0,0);}
}
@keyframes dsh-ump-pop-in{
  from{opacity:0;transform:translate3d(0,6px,0) scale(.985);}
  to{opacity:1;transform:translate3d(0,0,0) scale(1);}
}

/* Top Section: Clean Model List */
.dsh-ump-sec-models{
  display:flex;
  flex-direction:column;
  padding:8px 8px 6px;
  min-height:0;
}
.dsh-ump-search-wrap{
  padding:0 2px 6px;
}
.dsh-ump-search{
  width:100%;
  height:30px;
  padding:0 9px;
  border-radius:8px;
  border:1px solid rgba(15,23,42,.10);
  background:#f8fafc;
  color:#18181b;
  font-size:12px;
  outline:none;
  user-select:text;
}
.dsh-ump-search:focus{
  border-color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
body[data-ds-dark-theme] .dsh-ump-search{
  border-color:rgba(255,255,255,.12);
  background:rgba(255,255,255,.05);
  color:#f4f4f5;
}
.dsh-ump-model-list{
  max-height:240px;
  overflow-y:auto;
  overflow-x:hidden;
  display:flex;
  flex-direction:column;
  gap:2px;
}
.dsh-ump-group-label{
  padding:6px 8px 3px;
  font-size:11px;
  font-weight:600;
  color:#64748b;
  letter-spacing:.01em;
}
body[data-ds-dark-theme] .dsh-ump-group-label{
  color:#94a3b8;
}
.dsh-ump-model-row{
  appearance:none;
  -webkit-appearance:none;
  width:100%;
  display:flex;
  align-items:center;
  gap:9px;
  padding:7px 9px;
  border-radius:9px;
  border:1px solid transparent;
  background:transparent;
  color:inherit;
  text-align:left;
  cursor:pointer;
  transition:background-color 110ms ease;
}
.dsh-ump-model-row:hover:not(:disabled){
  background:rgba(15,23,42,.05);
}
body[data-ds-dark-theme] .dsh-ump-model-row:hover:not(:disabled){
  background:rgba(255,255,255,.07);
}
.dsh-ump-model-row[data-selected="true"]{
  background:color-mix(in srgb,var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6)) 9%,transparent);
}
.dsh-ump-model-row:disabled{
  opacity:.55;
  cursor:default;
}
.dsh-ump-model-icon{
  width:22px;
  height:22px;
  border-radius:7px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 22px;
  background:rgba(15,23,42,.05);
  color:#475569;
}
body[data-ds-dark-theme] .dsh-ump-model-icon{
  background:rgba(255,255,255,.07);
  color:#a1a1aa;
}
.dsh-ump-model-row[data-selected="true"] .dsh-ump-model-icon{
  background:color-mix(in srgb,var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6)) 14%,transparent);
  color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
.dsh-ump-model-copy{
  flex:1 1 auto;
  min-width:0;
  display:flex;
  flex-direction:column;
  gap:1px;
}
.dsh-ump-model-title-line{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.dsh-ump-model-row-name{
  font-size:13px;
  font-weight:550;
  line-height:18px;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.dsh-ump-model-provider-tag{
  font-size:10.5px;
  line-height:15px;
  padding:0 5px;
  border-radius:4px;
  background:rgba(15,23,42,.05);
  color:#64748b;
  flex:0 0 auto;
  max-width:96px;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
body[data-ds-dark-theme] .dsh-ump-model-provider-tag{
  background:rgba(255,255,255,.08);
  color:#a1a1aa;
}
.dsh-ump-model-desc{
  font-size:11.5px;
  line-height:15px;
  color:#64748b;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
body[data-ds-dark-theme] .dsh-ump-model-desc{
  color:#a1a1aa;
}
.dsh-ump-check{
  flex:0 0 16px;
  width:16px;
  height:16px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
.dsh-ump-empty{
  padding:14px 10px 12px;
  display:flex;
  flex-direction:column;
  align-items:center;
  text-align:center;
  gap:6px;
}
.dsh-ump-empty-title{
  font-size:13px;
  font-weight:600;
}
.dsh-ump-empty-desc{
  font-size:11.5px;
  line-height:16px;
  color:#64748b;
}
body[data-ds-dark-theme] .dsh-ump-empty-desc{
  color:#a1a1aa;
}
.dsh-ump-settings-btn{
  appearance:none;
  -webkit-appearance:none;
  margin-top:4px;
  height:28px;
  padding:0 12px;
  border-radius:8px;
  border:1px solid transparent;
  background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
  color:#ffffff;
  font-size:12px;
  font-weight:550;
  cursor:pointer;
}
.dsh-ump-settings-btn:hover{
  opacity:.92;
}
.dsh-ump-banner{
  margin:2px 2px 6px;
  padding:6px 8px;
  border-radius:8px;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  font-size:11.5px;
  line-height:15px;
  background:rgba(220,38,38,.08);
  color:#b91c1c;
}
body[data-ds-dark-theme] .dsh-ump-banner{
  background:rgba(248,113,113,.14);
  color:#fca5a5;
}
.dsh-ump-banner-warn{
  background:rgba(217,119,6,.10);
  color:#b45309;
}
body[data-ds-dark-theme] .dsh-ump-banner-warn{
  background:rgba(245,158,11,.16);
  color:#fcd34d;
}
.dsh-ump-retry{
  appearance:none;
  border:none;
  background:transparent;
  color:inherit;
  font-size:11.5px;
  font-weight:650;
  cursor:pointer;
  padding:0 4px;
  flex:0 0 auto;
}

.dsh-ump-divider{
  height:1px;
  background:rgba(15,23,42,.08);
  flex:0 0 1px;
}
body[data-ds-dark-theme] .dsh-ump-divider{
  background:rgba(255,255,255,.09);
}

/* ── Middle Section: Kettu-Style Precision Ruler Reasoning Effort ────────────── */
.dsh-ump-sec-effort{
  padding:10px 12px 11px;
  display:flex;
  flex-direction:column;
  gap:8px;
}
.dsh-ump-effort-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
.dsh-ump-effort-title-wrap{
  display:flex;
  align-items:baseline;
  gap:6px;
  min-width:0;
}
.dsh-ump-effort-title{
  font-size:12px;
  font-weight:600;
  color:#18181b;
}
body[data-ds-dark-theme] .dsh-ump-effort-title{
  color:#f4f4f5;
}
.dsh-ump-effort-hint{
  font-size:11px;
  color:#94a3b8;
}
body[data-ds-dark-theme] .dsh-ump-effort-hint{
  color:#71717a;
}
.dsh-ump-effort-meta{
  display:inline-flex;
  align-items:center;
  gap:7px;
  flex:0 0 auto;
}
.dsh-ump-effort-ratio{
  font-size:11.5px;
  font-weight:600;
  font-variant-numeric:tabular-nums;
  color:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
.dsh-ump-effort-dots{
  display:inline-flex;
  align-items:center;
  gap:3.5px;
}
.dsh-ump-effort-dot{
  width:5px;
  height:5px;
  border-radius:999px;
  background:rgba(15,23,42,.15);
  transition:background-color 140ms ease,transform 140ms ease;
}
body[data-ds-dark-theme] .dsh-ump-effort-dot{
  background:rgba(255,255,255,.18);
}
.dsh-ump-effort-dot[data-active="true"]{
  background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
  transform:scale(1.18);
}
.dsh-ump-effort-dot[data-filled="true"]:not([data-active="true"]){
  background:color-mix(in srgb,var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6)) 45%,transparent);
}

.dsh-ump-ruler{
  position:relative;
  height:66px;
  border-radius:10px;
  padding:4px;
  background:#f3f4f6;
  border:1px solid rgba(15,23,42,.08);
  box-shadow:inset 0 1px 2px rgba(15,23,42,.04);
  display:flex;
  flex-direction:column;
  justify-content:space-between;
  touch-action:none;
  cursor:grab;
  outline:none;
}
.dsh-ump-ruler[data-dragging="true"]{
  cursor:grabbing;
}
.dsh-ump-ruler:focus-visible{
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsh-accent,#2b5ce6));
}
body[data-ds-dark-theme] .dsh-ump-ruler{
  background:rgba(255,255,255,.05);
  border-color:rgba(255,255,255,.09);
  box-shadow:inset 0 1px 2px rgba(0,0,0,.25);
}
.dsh-ump-ruler-top{
  position:relative;
  height:34px;
  display:flex;
  align-items:center;
}
.dsh-ump-ruler-thumb{
  position:absolute;
  top:0;
  left:0;
  height:34px;
  border-radius:7px;
  background:#ffffff;
  border:1px solid rgba(15,23,42,.09);
  box-shadow:0 1px 4px rgba(15,23,42,.09),0 1px 1px rgba(15,23,42,.04);
  transform:translate3d(calc(var(--dsh-ruler-pos,0) * 100%),0,0);
  will-change:transform;
  transition:transform 160ms cubic-bezier(.22,1,.36,1);
  pointer-events:none;
  display:flex;
  align-items:flex-end;
  justify-content:center;
  padding-bottom:3px;
}
.dsh-ump-ruler[data-dragging="true"] .dsh-ump-ruler-thumb{
  transition:none;
}
body[data-ds-dark-theme] .dsh-ump-ruler-thumb{
  background:#303036;
  border-color:rgba(255,255,255,.13);
  box-shadow:0 2px 6px rgba(0,0,0,.38);
}
.dsh-ump-ruler-pointer{
  width:20px;
  height:2.5px;
  border-radius:999px;
  background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
.dsh-ump-ruler-seg{
  appearance:none;
  -webkit-appearance:none;
  position:relative;
  z-index:1;
  flex:1 1 0;
  min-width:0;
  height:34px;
  padding:0 2px 4px;
  border:none;
  background:transparent;
  color:#64748b;
  font-family:inherit;
  font-size:12px;
  font-weight:500;
  cursor:inherit;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  transition:color 120ms ease;
}
body[data-ds-dark-theme] .dsh-ump-ruler-seg{
  color:#a1a1aa;
}
.dsh-ump-ruler-seg[data-active="true"]{
  color:#18181b;
  font-weight:650;
}
body[data-ds-dark-theme] .dsh-ump-ruler-seg[data-active="true"]{
  color:#ffffff;
}
.dsh-ump-ruler-ticks{
  position:relative;
  height:20px;
  pointer-events:none;
}
.dsh-ump-tick{
  position:absolute;
  bottom:3px;
  width:1px;
  border-radius:999px;
  transform:translateX(-50%);
  background:rgba(15,23,42,.18);
  transition:height 140ms ease,background-color 140ms ease;
}
body[data-ds-dark-theme] .dsh-ump-tick{
  background:rgba(255,255,255,.20);
}
.dsh-ump-tick[data-kind="minor"]{
  height:5px;
}
.dsh-ump-tick[data-kind="major"]{
  height:10px;
  width:1.5px;
  background:rgba(15,23,42,.32);
}
body[data-ds-dark-theme] .dsh-ump-tick[data-kind="major"]{
  background:rgba(255,255,255,.34);
}
.dsh-ump-tick[data-kind="major"][data-active="true"]{
  height:14px;
  width:2px;
  background:var(--dsh-accent,var(--dsw-alias-state-business-primary,#2b5ce6));
}
.dsh-ump-effort-unsupported{
  padding:8px 12px;
  font-size:12px;
  color:#64748b;
  display:flex;
  align-items:center;
  justify-content:space-between;
}
body[data-ds-dark-theme] .dsh-ump-effort-unsupported{
  color:#a1a1aa;
}

/* ── Bottom Section: Integrated Turbo Mode Row ─────────────────────────────── */
.dsh-ump-sec-turbo{
  padding:7px 8px 8px;
}
.dsh-ump-turbo-row{
  appearance:none;
  -webkit-appearance:none;
  width:100%;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding:8px 9px;
  border-radius:10px;
  border:1px solid transparent;
  background:transparent;
  color:inherit;
  text-align:left;
  cursor:pointer;
  transition:background-color 130ms ease,border-color 130ms ease;
}
.dsh-ump-turbo-row:hover:not(:disabled){
  background:rgba(15,23,42,.045);
}
body[data-ds-dark-theme] .dsh-ump-turbo-row:hover:not(:disabled){
  background:rgba(255,255,255,.06);
}
.dsh-ump-turbo-row[data-turbo-state="on"]{
  background:rgba(245,158,11,.08);
  border-color:rgba(245,158,11,.22);
}
body[data-ds-dark-theme] .dsh-ump-turbo-row[data-turbo-state="on"]{
  background:rgba(245,158,11,.12);
  border-color:rgba(245,158,11,.26);
}
.dsh-ump-turbo-row[data-turbo-state="degraded"]{
  background:rgba(180,83,9,.08);
  border-color:rgba(180,83,9,.22);
}
.dsh-ump-turbo-row:disabled{
  opacity:.55;
  cursor:default;
}
.dsh-ump-turbo-left{
  display:flex;
  align-items:flex-start;
  gap:8px;
  min-width:0;
  flex:1 1 auto;
}
.dsh-ump-turbo-icon{
  width:24px;
  height:24px;
  border-radius:7px;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 24px;
  margin-top:1px;
  background:rgba(15,23,42,.05);
  color:#64748b;
  transition:background-color 140ms ease,color 140ms ease;
}
body[data-ds-dark-theme] .dsh-ump-turbo-icon{
  background:rgba(255,255,255,.08);
  color:#a1a1aa;
}
.dsh-ump-turbo-row[data-turbo-state="on"] .dsh-ump-turbo-icon{
  background:rgba(245,158,11,.18);
  color:#d97706;
}
body[data-ds-dark-theme] .dsh-ump-turbo-row[data-turbo-state="on"] .dsh-ump-turbo-icon{
  background:rgba(245,158,11,.24);
  color:#f59e0b;
}
.dsh-ump-turbo-row[data-turbo-state="degraded"] .dsh-ump-turbo-icon{
  background:rgba(180,83,9,.16);
  color:#b45309;
}
.dsh-ump-turbo-copy{
  display:flex;
  flex-direction:column;
  gap:2px;
  min-width:0;
  flex:1 1 auto;
}
.dsh-ump-turbo-title-line{
  display:flex;
  align-items:center;
  gap:6px;
}
.dsh-ump-turbo-title{
  font-size:12.5px;
  font-weight:600;
  line-height:17px;
}
.dsh-ump-turbo-pill{
  display:inline-flex;
  align-items:center;
  padding:0 6px;
  height:17px;
  border-radius:999px;
  font-size:10.5px;
  font-weight:600;
  font-variant-numeric:tabular-nums;
  background:rgba(245,158,11,.16);
  color:#b45309;
}
body[data-ds-dark-theme] .dsh-ump-turbo-pill{
  background:rgba(245,158,11,.24);
  color:#fbbf24;
}
.dsh-ump-turbo-desc{
  display:flex;
  align-items:center;
  gap:5px;
  font-size:11px;
  line-height:15px;
  color:#64748b;
}
body[data-ds-dark-theme] .dsh-ump-turbo-desc{
  color:#a1a1aa;
}
.dsh-ump-status-dot{
  width:6px;
  height:6px;
  border-radius:999px;
  flex:0 0 6px;
  background:#16a34a;
}
.dsh-ump-status-dot[data-status="offline"]{
  background:#d97706;
}
.dsh-ump-status-dot[data-status="checking"]{
  background:#94a3b8;
}

/* Warm Amber Pill Switch */
.dsh-ump-switch{
  position:relative;
  flex:0 0 36px;
  width:36px;
  height:20px;
  border-radius:999px;
  background:rgba(15,23,42,.16);
  transition:background-color 150ms ease;
  padding:2px;
}
body[data-ds-dark-theme] .dsh-ump-switch{
  background:rgba(255,255,255,.18);
}
.dsh-ump-switch[data-checked="true"]{
  background:#d97706;
}
body[data-ds-dark-theme] .dsh-ump-switch[data-checked="true"]{
  background:#f59e0b;
}
.dsh-ump-switch-knob{
  display:block;
  width:16px;
  height:16px;
  border-radius:999px;
  background:#ffffff;
  box-shadow:0 1px 2px rgba(0,0,0,.22);
  transform:translate3d(0,0,0);
  transition:transform 150ms cubic-bezier(.22,1,.36,1);
}
.dsh-ump-switch[data-checked="true"] .dsh-ump-switch-knob{
  transform:translate3d(16px,0,0);
}

html[data-motion="off"] .dsh-ump-trigger,
html[data-motion="off"] .dsh-ump-bolt-wrap,
html[data-motion="off"] .dsh-ump-chevron,
html[data-motion="off"] .dsh-ump-hover-card,
html[data-motion="off"] .dsh-ump-guide,
html[data-motion="off"] .dsh-ump-popover,
html[data-motion="off"] .dsh-ump-ruler-thumb,
html[data-motion="off"] .dsh-ump-tick,
html[data-motion="off"] .dsh-ump-effort-dot,
html[data-motion="off"] .dsh-ump-switch,
html[data-motion="off"] .dsh-ump-switch-knob{
  transition:none!important;
  animation:none!important;
}
@media (prefers-reduced-motion:reduce){
  .dsh-ump-trigger,
  .dsh-ump-hover-card,
  .dsh-ump-guide,
  .dsh-ump-popover,
  .dsh-ump-ruler-thumb,
  .dsh-ump-switch,
  .dsh-ump-switch-knob{
    transition:none!important;
    animation:none!important;
  }
}
`

export function ensureModelPopoverStylesInjected(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = document.querySelector(
    `style[data-plugin-css=${JSON.stringify(MODEL_POPOVER_STYLE_TAG_ID)}]`,
  )
  if (existing !== null) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = '@dsh-sora/dsh-turbo-mode'
  tag.dataset.pluginCss = MODEL_POPOVER_STYLE_TAG_ID
  tag.textContent = MODEL_POPOVER_CSS
  document.head.appendChild(tag)
  return () => {
    try {
      if (tag.parentNode) tag.parentNode.removeChild(tag)
    } catch {
      // ignore cleanup error
    }
  }
}

function SparkleIcon(React: ReactLike, size: number = 13): unknown {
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
      className: 'dsh-ump-sparkle',
      'aria-hidden': 'true',
    },
    React.createElement('path', {
      d: 'M8 1.75 9.55 6.45 14.25 8 9.55 9.55 8 14.25 6.45 9.55 1.75 8 6.45 6.45 8 1.75Z',
      fill: 'currentColor',
      fillOpacity: 0.14,
    }),
  )
}

function ModelChipIcon(React: ReactLike, size: number = 13): unknown {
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
    },
    React.createElement('path', {
      d: 'M8 2 13 4.85v6.3L8 14 3 11.15v-6.3L8 2Z',
    }),
    React.createElement('path', { d: 'M8 8.2 13 4.85M8 8.2 3 4.85M8 8.2V14' }),
  )
}

function BoltIcon(React: ReactLike, filled: boolean, size: number = 13): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', pointerEvents: 'none', flexShrink: 0 },
    },
    React.createElement('path', {
      d: 'M9.2 1.75L3.4 8.95h4.25l-.85 5.3 5.8-7.2H8.35l.85-5.3Z',
      fill: filled ? 'currentColor' : 'none',
      fillOpacity: filled ? 0.28 : 0,
    }),
  )
}

function ChevronDownIcon(React: ReactLike, size: number = 12): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className: 'dsh-ump-chevron',
      'aria-hidden': 'true',
    },
    React.createElement('path', { d: 'M4.25 6.25 8 10l3.75-3.75' }),
  )
}

function CheckIcon(React: ReactLike, size: number = 14): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.85,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('path', { d: 'M3.25 8.5 6.4 11.65 12.75 4.75' }),
  )
}

function buildVernierTicks(count: number): ReadonlyArray<{
  readonly key: string
  readonly kind: 'major' | 'minor'
  readonly percent: number
  readonly majorIndex?: number
}> {
  if (count <= 0) return []
  const ticks: Array<{
    readonly key: string
    readonly kind: 'major' | 'minor'
    readonly percent: number
    readonly majorIndex?: number
  }> = []
  const step = 100 / count
  const minorSubdivisions = count <= 3 ? 5 : 4
  for (let i = 0; i < count; i++) {
    const center = (i + 0.5) * step
    ticks.push({
      key: `major-${i}`,
      kind: 'major',
      percent: center,
      majorIndex: i,
    })
    if (i < count - 1) {
      for (let m = 1; m < minorSubdivisions; m++) {
        const pct = center + (step * m) / minorSubdivisions
        ticks.push({
          key: `minor-${i}-${m}`,
          kind: 'minor',
          percent: pct,
        })
      }
    }
  }
  return ticks
}

function detectLocale(ctx: TurboModeClientContext): SupportedLocale {
  try {
    const loc = ctx.locale
    if (typeof loc?.getSnapshot === 'function') {
      const snap = loc.getSnapshot()
      if (typeof snap === 'string') return snap.toLowerCase().startsWith('en') ? 'en' : 'zh'
      if (snap && typeof snap.active === 'string') return snap.active.toLowerCase().startsWith('en') ? 'en' : 'zh'
      if (snap && typeof snap.locale === 'string') return snap.locale.toLowerCase().startsWith('en') ? 'en' : 'zh'
    }
    if (typeof loc?.current === 'function') {
      return loc.current().toLowerCase().startsWith('en') ? 'en' : 'zh'
    }
    if (typeof loc?.current === 'string') {
      return loc.current.toLowerCase().startsWith('en') ? 'en' : 'zh'
    }
    if (typeof loc?.locale === 'string') {
      return loc.locale.toLowerCase().startsWith('en') ? 'en' : 'zh'
    }
  } catch {
    // fallback
  }
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

export function createUnifiedModelPopover(
  ctx: TurboModeClientContext,
  hub: TurboModeSyncHub,
): (props: UnifiedModelSlotProps) => unknown {
  return function UnifiedModelPopover(props: UnifiedModelSlotProps): unknown {
    const React = getReact()
    const locale = detectLocale(ctx)
    const { available, directory, load, select, locked = false } = props

    const [dirState, setDirState] = React.useState<ModelDirectoryStateLike>(() => directory.getSnapshot())
    const [turboSnap, setTurboSnap] = React.useState<TurboSyncStateSnapshot>(() => hub.getState())
    const [open, setOpen] = React.useState(false)
    const [searchQuery, setSearchQuery] = React.useState('')
    const [actionError, setActionError] = React.useState<string | null>(null)
    const [guideDismissed, setGuideDismissed] = React.useState<boolean>(() => readGuideDismissed())
    const [hoverVisible, setHoverVisible] = React.useState(false)
    const [anchorRect, setAnchorRect] = React.useState<FloatingAnchorRect | null>(null)

    // Precision ruler drag state
    const [dragging, setDragging] = React.useState(false)
    const [dragProgress, setDragProgress] = React.useState<number | null>(null)

    const rootRef = React.useRef<HTMLDivElement | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const popoverRef = React.useRef<HTMLDivElement | null>(null)
    const guideRef = React.useRef<HTMLDivElement | null>(null)
    const rulerRef = React.useRef<HTMLDivElement | null>(null)
    const hoverTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const suppressSegClickRef = React.useRef(false)
    const dragSessionRef = React.useRef<{
      readonly pointerId: number
      readonly trackLeft: number
      readonly trackWidth: number
      readonly startX: number
      lastProgress: number
      lastIndex: number
    } | null>(null)

    // Subscribe to shared per-session ModelDirectory store
    React.useEffect(() => {
      const sync = () => setDirState(directory.getSnapshot())
      sync()
      return directory.subscribe(sync)
    }, [directory])

    // Subscribe to shared TurboModeSyncHub
    React.useEffect(() => {
      ensureModelPopoverStylesInjected()
      const sync = () => setTurboSnap(hub.getState())
      const unsub = hub.subscribe(sync)
      sync()
      hub.ensureStatusLoaded()
      return unsub
    }, [])

    // Sync cross-instance one-time coachmark dismissal
    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
      const onDismissed = () => setGuideDismissed(true)
      window.addEventListener(MODEL_GUIDE_DISMISS_EVENT, onDismissed)
      return () => window.removeEventListener(MODEL_GUIDE_DISMISS_EVENT, onDismissed)
    }, [])

    const measureAnchor = React.useCallback((): FloatingAnchorRect | null => {
      const el = triggerRef.current
      if (!el || typeof el.getBoundingClientRect !== 'function') return null
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const next: FloatingAnchorRect = {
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

    // Measure trigger anchor for coachmark, hover card, and open popover
    React.useEffect(() => {
      if (!available) return
      const needsTracking = open || !guideDismissed || hoverVisible
      if (!needsTracking) return
      const update = () => {
        measureAnchor()
      }
      update()
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : null
      const settleTimer = !guideDismissed && !open ? setTimeout(update, 180) : null
      let ro: ResizeObserver | null = null
      if (typeof ResizeObserver === 'function' && triggerRef.current) {
        ro = new ResizeObserver(update)
        ro.observe(triggerRef.current)
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('resize', update, { passive: true })
        window.addEventListener('scroll', update, { passive: true, capture: true })
      }
      return () => {
        if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
        if (settleTimer !== null) clearTimeout(settleTimer)
        if (ro) ro.disconnect()
        if (typeof window !== 'undefined') {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }
    }, [available, open, guideDismissed, hoverVisible, measureAnchor])

    // Close popover on outside mousedown or Escape
    React.useEffect(() => {
      if (!open) return
      const onMouseDown = (ev: MouseEvent) => {
        const target = ev.target as Node | null
        if (!target) return
        if (rootRef.current?.contains(target)) return
        if (popoverRef.current?.contains(target)) return
        setOpen(false)
      }
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          setOpen(false)
          triggerRef.current?.focus()
        }
      }
      document.addEventListener('mousedown', onMouseDown)
      document.addEventListener('keydown', onKeyDown)
      return () => {
        document.removeEventListener('mousedown', onMouseDown)
        document.removeEventListener('keydown', onKeyDown)
      }
    }, [open])

    // Cleanup hover timer on unmount
    React.useEffect(() => {
      return () => {
        if (hoverTimerRef.current !== null) {
          clearTimeout(hoverTimerRef.current)
          hoverTimerRef.current = null
        }
      }
    }, [])

    const groups = React.useMemo(() => {
      const accountName = t(locale, 'model.provider.account')
      return orderModelProviders(dirState.groups).map((g) => ({
        ...g,
        displayName: g.id === 'deepseek-account' ? accountName : g.name,
      }))
    }, [dirState.groups, locale])

    const allChoices = React.useMemo(
      () =>
        groups.flatMap((group) =>
          group.models.map((model) => ({
            group,
            model,
          })),
        ),
      [groups],
    )

    const currentChoice = React.useMemo(() => {
      if (!dirState.current) return undefined
      return allChoices.find(
        (c) => c.group.id === dirState.current?.provider && c.model.id === dirState.current?.model,
      )
    }, [allChoices, dirState.current])

    const reasoning = currentChoice?.model.reasoning
    const effortChoices = React.useMemo(
      () => buildEffortChoices(locale, reasoning),
      [locale, reasoning],
    )

    const effectiveEffort = dirState.current?.reasoningEffort ?? reasoning?.defaultEffort
    const activeEffortIndex = React.useMemo(() => {
      if (effortChoices.length === 0) return -1
      const idx = effortChoices.findIndex((c) => c.effort === effectiveEffort)
      return idx >= 0 ? idx : 0
    }, [effortChoices, effectiveEffort])

    const activeEffortChoice = activeEffortIndex >= 0 ? effortChoices[activeEffortIndex] : undefined
    const triggerEffortLabel = currentChoice === undefined
      ? undefined
      : reasoning === undefined
        ? (dirState.retainedEffort ? formatEffortLabel(locale, dirState.retainedEffort, dirState.retainedEffort) : undefined)
        : activeEffortChoice?.label

    const showSearch = allChoices.length > 6
    const filteredGroups = React.useMemo(() => {
      const q = showSearch ? searchQuery.trim().toLowerCase() : ''
      if (!q) return groups
      return groups
        .map((g) => ({
          ...g,
          models: g.models.filter(
            (m) =>
              m.name.toLowerCase().includes(q)
              || m.id.toLowerCase().includes(q)
              || (m.description?.toLowerCase().includes(q) ?? false)
              || g.displayName.toLowerCase().includes(q),
          ),
        }))
        .filter((g) => g.models.length > 0)
    }, [groups, searchQuery, showSearch])

    if (!available) return null

    const busy = dirState.pending !== null
    const waiting = currentChoice === undefined && dirState.status === 'loading'
    const modelDisplayName = waiting
      ? t(locale, 'model.trigger.loading')
      : (currentChoice?.model.name ?? t(locale, 'model.trigger.unconfigured'))

    // Turbo Mode state from shared sync hub
    const turboForm = turboSnap.form
    const turboEnabled = Boolean(turboForm.value?.enabled ?? false)
    const turboMaxParallel =
      typeof turboForm.value?.maxParallel === 'number' ? turboForm.value.maxParallel : 4
    const helperOnline =
      typeof turboSnap.helper.data?.online === 'boolean' ? turboSnap.helper.data.online : null
    const helperOffline = helperOnline === false
    const turboDisabled =
      turboForm.status !== 'ready' || !turboForm.writable || turboSnap.toggleInFlight
    const turboVisualState: 'off' | 'on' | 'degraded' = !turboEnabled
      ? 'off'
      : helperOffline
        ? 'degraded'
        : 'on'

    const dismissGuide = () => {
      if (!guideDismissed) {
        setGuideDismissed(true)
        markGuideDismissed()
      }
    }

    const openPopover = () => {
      if (locked) return
      dismissGuide()
      setHoverVisible(false)
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setActionError(null)
      setSearchQuery('')
      measureAnchor()
      setOpen(true)
      load()
      hub.ensureStatusLoaded()
    }

    const handleTriggerClick = () => {
      if (locked) return
      if (open) {
        setOpen(false)
      } else {
        openPopover()
      }
    }

    const handlePointerEnterTrigger = () => {
      if (open || !guideDismissed || locked) return
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null
        measureAnchor()
        setHoverVisible(true)
      }, 120)
    }

    const handlePointerLeaveTrigger = () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = null
      }
      setHoverVisible(false)
    }

    const submitSelection = (selection: ModelSelectionLike) => {
      if (locked || busy) return
      setActionError(null)
      void select(selection).then((result) => {
        if (!result || result.ok) return
        const msg =
          result.error.code === 'session/writer-held'
            ? t(locale, 'model.error.sessionInUse')
            : `${result.error.code}: ${result.error.message}`
        setActionError(msg)
      })
    }

    const handleSelectModel = (groupId: string, model: ModelCatalogModelLike) => {
      if (locked || busy) return
      if (dirState.current?.provider === groupId && dirState.current?.model === model.id) {
        return
      }
      const nextEffort = model.reasoning?.defaultEffort
      submitSelection({
        provider: groupId,
        model: model.id,
        ...(nextEffort === undefined ? {} : { reasoningEffort: nextEffort }),
      })
    }

    const handleSelectEffortByIndex = (idx: number) => {
      if (locked || busy || !dirState.current) return
      const choice = effortChoices[idx]
      if (!choice) return
      if (choice.effort === effectiveEffort) return
      submitSelection({
        provider: dirState.current.provider,
        model: dirState.current.model,
        ...(choice.effort === undefined ? {} : { reasoningEffort: choice.effort }),
      })
    }

    // Precision ruler live display index/progress
    const displayProgress =
      dragging && dragProgress !== null
        ? dragProgress
        : Math.max(0, activeEffortIndex)
    const displayIndex =
      dragging && dragProgress !== null
        ? Math.max(0, Math.min(effortChoices.length - 1, Math.round(dragProgress)))
        : Math.max(0, activeEffortIndex)

    const onRulerPointerDown = (ev: PointerEvent) => {
      if (locked || busy || effortChoices.length <= 1) return
      if (ev.button !== 0) return
      const track = rulerRef.current
      if (!track) return
      ev.preventDefault()
      const rect = track.getBoundingClientRect()
      const innerLeft = rect.left + 4
      const innerWidth = Math.max(1, rect.width - 8)
      const pos = computeRulerDragPosition(ev.clientX, innerLeft, innerWidth, effortChoices.length)
      dragSessionRef.current = {
        pointerId: ev.pointerId,
        trackLeft: innerLeft,
        trackWidth: innerWidth,
        startX: ev.clientX,
        lastProgress: pos.progress,
        lastIndex: pos.index,
      }
      try {
        track.setPointerCapture(ev.pointerId)
      } catch {
        // synthetic pointer events in tests may not support capture
      }
      setDragging(true)
      setDragProgress(pos.progress)
    }

    const onRulerPointerMove = (ev: PointerEvent) => {
      const ds = dragSessionRef.current
      if (!ds || ev.pointerId !== ds.pointerId) return
      const pos = computeRulerDragPosition(ev.clientX, ds.trackLeft, ds.trackWidth, effortChoices.length)
      ds.lastProgress = pos.progress
      ds.lastIndex = pos.index
      setDragProgress(pos.progress)
    }

    const finishRulerDrag = (ev: PointerEvent, commit: boolean) => {
      const ds = dragSessionRef.current
      if (!ds || ev.pointerId !== ds.pointerId) return
      const finalIndex = ds.lastIndex
      dragSessionRef.current = null
      try {
        rulerRef.current?.releasePointerCapture(ev.pointerId)
      } catch {
        // ignore
      }
      setDragging(false)
      setDragProgress(null)
      suppressSegClickRef.current = true
      setTimeout(() => {
        suppressSegClickRef.current = false
      }, 0)
      if (commit) {
        handleSelectEffortByIndex(finalIndex)
      }
    }

    const onRulerKeyDown = (ev: KeyboardEvent) => {
      if (locked || busy || effortChoices.length <= 1) return
      const cur = Math.max(0, activeEffortIndex)
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
        ev.preventDefault()
        handleSelectEffortByIndex(Math.max(0, cur - 1))
      } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        handleSelectEffortByIndex(Math.min(effortChoices.length - 1, cur + 1))
      } else if (ev.key === 'Home') {
        ev.preventDefault()
        handleSelectEffortByIndex(0)
      } else if (ev.key === 'End') {
        ev.preventDefault()
        handleSelectEffortByIndex(effortChoices.length - 1)
      }
    }

    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1440
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 900
    const canShowFloating = anchorRect !== null && anchorRect.width > 0 && anchorRect.height > 0
    const showGuide = !open && !guideDismissed && !locked && canShowFloating
    const showHoverCard = !open && guideDismissed && hoverVisible && !locked && canShowFloating

    const hoverEffortSummary =
      effortChoices.length > 0 && activeEffortChoice
        ? activeEffortChoice.effort === undefined
          ? activeEffortChoice.label
          : t(locale, 'model.hover.effortWithRatio', {
              label: activeEffortChoice.label,
              index: activeEffortIndex + 1,
              total: effortChoices.length,
            })
        : t(locale, 'model.hover.effortNone')

    const hoverTurboSummary = !turboEnabled
      ? t(locale, 'model.hover.turboOff')
      : helperOffline
        ? t(locale, 'model.hover.turboOffline')
        : t(locale, 'model.hover.turboOn', { n: turboMaxParallel })

    const turboSubtitle = turboForm.status === 'unavailable'
      ? t(locale, 'model.turbo.desc.unavailable')
      : turboForm.status === 'ready' && !turboForm.writable
        ? t(locale, 'model.turbo.desc.readonly')
        : !turboEnabled
          ? t(locale, 'model.turbo.desc.off')
          : helperOnline === true
            ? t(locale, 'model.turbo.desc.onOnline')
            : helperOffline
              ? t(locale, 'model.turbo.desc.onOffline')
              : t(locale, 'model.turbo.desc.onChecking')

    const vernierTicks = buildVernierTicks(effortChoices.length)

    const popoverPos = anchorRect
      ? computeFloatingAnchorPos(anchorRect, 328, viewportW, viewportH, 10)
      : null
    const guidePos = anchorRect
      ? computeFloatingAnchorPos(anchorRect, 292, viewportW, viewportH, 12)
      : null
    const hoverPos = anchorRect
      ? computeFloatingAnchorPos(anchorRect, 274, viewportW, viewportH, 10)
      : null

    return React.createElement(
      'div',
      {
        ref: rootRef,
        className: 'dsh-ump-root',
        'data-unified-model-root': 'true',
      },
      // ── Unified Trigger Capsule ─────────────────────────────────────────────
      React.createElement(
        'button',
        {
          ref: triggerRef,
          type: 'button',
          className: 'dsh-ump-trigger',
          'data-unified-model-trigger': 'true',
          'data-open': open ? 'true' : 'false',
          'data-turbo-state': turboVisualState,
          'data-turbo-helper-online': helperOnline === null ? 'unknown' : String(helperOnline),
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-busy': busy,
          'aria-label': t(locale, 'model.trigger.aria', { model: modelDisplayName }),
          disabled: locked,
          onClick: handleTriggerClick,
          onMouseEnter: handlePointerEnterTrigger,
          onMouseLeave: handlePointerLeaveTrigger,
          onFocus: handlePointerEnterTrigger,
          onBlur: handlePointerLeaveTrigger,
        },
        SparkleIcon(React, 13),
        React.createElement(
          'span',
          { className: 'dsh-ump-model-name', 'data-unified-model-name': 'true' },
          modelDisplayName,
        ),
        triggerEffortLabel !== undefined
          ? React.createElement(
              'span',
              { className: 'dsh-ump-effort-badge', 'data-unified-model-effort': 'true' },
              triggerEffortLabel,
            )
          : null,
        React.createElement('span', { className: 'dsh-ump-vdiv', 'aria-hidden': 'true' }),
        React.createElement(
          'span',
          {
            className: 'dsh-ump-bolt-wrap',
            'data-unified-turbo-icon': 'true',
            'data-turbo-active': turboEnabled ? 'true' : 'false',
          },
          BoltIcon(React, turboEnabled, 13),
          helperOffline
            ? React.createElement('span', {
                className: 'dsh-ump-offline-dot',
                'data-turbo-offline-dot': 'true',
                'aria-hidden': 'true',
              })
            : null,
        ),
        busy
          ? React.createElement('span', { className: 'dsh-ump-spinner', 'aria-hidden': 'true' })
          : ChevronDownIcon(React, 12),
      ),

      // ── Tier 3: One-Time Upgrade Coachmark Bubble ───────────────────────────
      showGuide && guidePos
        ? portalOrInline(
            React.createElement(
              'div',
              {
                ref: guideRef,
                className: 'dsh-ump-surface dsh-ump-guide',
                role: 'status',
                'data-model-guide-bubble': 'true',
                style: {
                  left: `${guidePos.left}px`,
                  bottom: `${guidePos.bottom}px`,
                },
              },
              React.createElement(
                'div',
                { className: 'dsh-ump-guide-head' },
                React.createElement(
                  'div',
                  { className: 'dsh-ump-guide-title-wrap' },
                  React.createElement('span', { className: 'dsh-ump-guide-badge' }, t(locale, 'model.guide.badge')),
                  React.createElement('span', { className: 'dsh-ump-guide-title' }, t(locale, 'model.guide.title')),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ump-guide-close',
                    'data-model-guide-dismiss': 'true',
                    'aria-label': t(locale, 'model.guide.closeAria'),
                    onClick: dismissGuide,
                  },
                  '×',
                ),
              ),
              React.createElement('p', { className: 'dsh-ump-guide-body' }, t(locale, 'model.guide.body')),
              React.createElement(
                'div',
                { className: 'dsh-ump-guide-foot' },
                React.createElement('span', { className: 'dsh-ump-guide-once' }, t(locale, 'model.guide.onceNote')),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ump-guide-try',
                    'data-model-guide-try': 'true',
                    onClick: openPopover,
                  },
                  t(locale, 'model.guide.tryBtn'),
                ),
              ),
              React.createElement('span', {
                className: 'dsh-ump-guide-arrow',
                style: { right: `${guidePos.arrowRight}px` },
                'aria-hidden': 'true',
              }),
            ),
          )
        : null,

      // ── Tier 2: Hover 3-in-1 Quick-View Card ────────────────────────────────
      showHoverCard && hoverPos
        ? portalOrInline(
            React.createElement(
              'div',
              {
                className: 'dsh-ump-surface dsh-ump-hover-card',
                role: 'tooltip',
                'data-model-hover-card': 'true',
                style: {
                  left: `${hoverPos.left}px`,
                  bottom: `${hoverPos.bottom}px`,
                },
              },
              React.createElement(
                'div',
                { className: 'dsh-ump-hover-rows' },
                React.createElement(
                  'div',
                  { className: 'dsh-ump-hover-row' },
                  React.createElement('span', { className: 'dsh-ump-hover-key' }, t(locale, 'model.hover.modelLabel')),
                  React.createElement('span', { className: 'dsh-ump-hover-val' }, modelDisplayName),
                ),
                React.createElement(
                  'div',
                  { className: 'dsh-ump-hover-row' },
                  React.createElement('span', { className: 'dsh-ump-hover-key' }, t(locale, 'model.hover.effortLabel')),
                  React.createElement('span', { className: 'dsh-ump-hover-val' }, hoverEffortSummary),
                ),
                React.createElement(
                  'div',
                  { className: 'dsh-ump-hover-row' },
                  React.createElement('span', { className: 'dsh-ump-hover-key' }, t(locale, 'model.hover.turboLabel')),
                  React.createElement(
                    'span',
                    {
                      className: 'dsh-ump-hover-val',
                      'data-turbo-on': turboEnabled ? 'true' : 'false',
                    },
                    hoverTurboSummary,
                  ),
                ),
              ),
              React.createElement('div', { className: 'dsh-ump-hover-hint' }, t(locale, 'model.hover.footerHint')),
            ),
          )
        : null,

      // ── Unified Floating Popover ────────────────────────────────────────────
      open && popoverPos
        ? portalOrInline(
            React.createElement(
              'div',
              {
                ref: popoverRef,
                className: 'dsh-ump-surface dsh-ump-popover',
                role: 'dialog',
                'aria-label': t(locale, 'model.popover.aria'),
                'data-unified-model-popover': 'true',
                style: {
                  left: `${popoverPos.left}px`,
                  bottom: `${popoverPos.bottom}px`,
                },
              },

              // 1. Top · Clean Model List (ZERO capability comparison dots)
              React.createElement(
                'div',
                { className: 'dsh-ump-sec-models', 'data-unified-models-section': 'true' },
                showSearch
                  ? React.createElement(
                      'div',
                      { className: 'dsh-ump-search-wrap' },
                      React.createElement('input', {
                        type: 'text',
                        className: 'dsh-ump-search',
                        value: searchQuery,
                        placeholder: t(locale, 'model.list.searchPlaceholder'),
                        'aria-label': t(locale, 'model.list.searchPlaceholder'),
                        onChange: (ev: { target?: { value?: string } }) =>
                          setSearchQuery(ev?.target?.value ?? ''),
                      }),
                    )
                  : null,
                actionError
                  ? React.createElement('div', { className: 'dsh-ump-banner', role: 'alert' }, actionError)
                  : null,
                dirState.error
                  ? React.createElement(
                      'div',
                      { className: 'dsh-ump-banner' },
                      React.createElement('span', null, dirState.error),
                      React.createElement(
                        'button',
                        { type: 'button', className: 'dsh-ump-retry', onClick: () => load() },
                        t(locale, 'model.list.retry'),
                      ),
                    )
                  : null,
                ...dirState.failures.map((f) =>
                  React.createElement(
                    'div',
                    { key: f.id, className: 'dsh-ump-banner dsh-ump-banner-warn' },
                    React.createElement('span', null, `${f.name}: ${f.message}`),
                    React.createElement(
                      'button',
                      { type: 'button', className: 'dsh-ump-retry', onClick: () => load() },
                      t(locale, 'model.list.retry'),
                    ),
                  ),
                ),
                dirState.status === 'loading' && allChoices.length === 0
                  ? React.createElement(
                      'div',
                      { className: 'dsh-ump-empty' },
                      React.createElement('div', { className: 'dsh-ump-empty-desc' }, t(locale, 'model.list.loading')),
                    )
                  : allChoices.length === 0
                    ? React.createElement(
                        'div',
                        { className: 'dsh-ump-empty', 'data-model-empty-state': 'true' },
                        React.createElement('div', { className: 'dsh-ump-empty-title' }, t(locale, 'model.list.emptyTitle')),
                        React.createElement('div', { className: 'dsh-ump-empty-desc' }, t(locale, 'model.list.emptyDesc')),
                        React.createElement(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-ump-settings-btn',
                            'data-model-open-settings': 'true',
                            onClick: () => {
                              setOpen(false)
                              openModelsSettings(ctx)
                            },
                          },
                          t(locale, 'model.list.openSettings'),
                        ),
                      )
                    : filteredGroups.length === 0
                      ? React.createElement(
                          'div',
                          { className: 'dsh-ump-empty' },
                          React.createElement('div', { className: 'dsh-ump-empty-desc' }, t(locale, 'model.list.searchEmpty')),
                        )
                      : React.createElement(
                          'div',
                          { className: 'dsh-ump-model-list', role: 'menu' },
                          ...filteredGroups.map((group) =>
                            React.createElement(
                              'div',
                              { key: group.id },
                              filteredGroups.length > 1
                                ? React.createElement('div', { className: 'dsh-ump-group-label' }, group.displayName)
                                : null,
                              ...group.models.map((model) => {
                                const isSelected =
                                  dirState.current?.provider === group.id && dirState.current?.model === model.id
                                const isPending =
                                  dirState.pending?.provider === group.id && dirState.pending?.model === model.id
                                return React.createElement(
                                  'button',
                                  {
                                    key: `${group.id}/${model.id}`,
                                    type: 'button',
                                    role: 'menuitemradio',
                                    'aria-checked': isSelected,
                                    className: 'dsh-ump-model-row',
                                    'data-model-option': `${group.id}/${model.id}`,
                                    'data-selected': isSelected ? 'true' : 'false',
                                    disabled: busy || locked,
                                    onClick: () => handleSelectModel(group.id, model),
                                  },
                                  React.createElement(
                                    'span',
                                    { className: 'dsh-ump-model-icon' },
                                    ModelChipIcon(React, 13),
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'dsh-ump-model-copy' },
                                    React.createElement(
                                      'span',
                                      { className: 'dsh-ump-model-title-line' },
                                      React.createElement('span', { className: 'dsh-ump-model-row-name' }, model.name),
                                      filteredGroups.length === 1 && group.displayName
                                        ? React.createElement(
                                            'span',
                                            { className: 'dsh-ump-model-provider-tag' },
                                            group.displayName,
                                          )
                                        : null,
                                    ),
                                    model.description
                                      ? React.createElement('span', { className: 'dsh-ump-model-desc' }, model.description)
                                      : null,
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'dsh-ump-check' },
                                    isPending
                                      ? React.createElement('span', { className: 'dsh-ump-spinner', 'aria-hidden': 'true' })
                                      : isSelected
                                        ? CheckIcon(React, 14)
                                        : null,
                                  ),
                                )
                              }),
                            ),
                          ),
                        ),
              ),

              React.createElement('div', { className: 'dsh-ump-divider' }),

              // 2. Middle · Kettu-Style Precision Ruler Reasoning Effort
              effortChoices.length > 0
                ? React.createElement(
                    'div',
                    { className: 'dsh-ump-sec-effort', 'data-unified-effort-section': 'true' },
                    React.createElement(
                      'div',
                      { className: 'dsh-ump-effort-head' },
                      React.createElement(
                        'div',
                        { className: 'dsh-ump-effort-title-wrap' },
                        React.createElement('span', { className: 'dsh-ump-effort-title' }, t(locale, 'model.effort.title')),
                        React.createElement('span', { className: 'dsh-ump-effort-hint' }, t(locale, 'model.effort.hint')),
                      ),
                      React.createElement(
                        'div',
                        { className: 'dsh-ump-effort-meta' },
                        React.createElement(
                          'span',
                          { className: 'dsh-ump-effort-ratio', 'data-effort-ratio': 'true' },
                          `${displayIndex + 1}/${effortChoices.length}`,
                        ),
                        React.createElement(
                          'span',
                          { className: 'dsh-ump-effort-dots', 'aria-hidden': 'true' },
                          ...effortChoices.map((c, idx) =>
                            React.createElement('span', {
                              key: c.key,
                              className: 'dsh-ump-effort-dot',
                              'data-active': idx === displayIndex ? 'true' : 'false',
                              'data-filled': idx <= displayIndex ? 'true' : 'false',
                            }),
                          ),
                        ),
                      ),
                    ),
                    React.createElement(
                      'div',
                      {
                        ref: rulerRef,
                        className: 'dsh-ump-ruler',
                        role: 'slider',
                        tabIndex: 0,
                        'aria-label': t(locale, 'model.effort.title'),
                        'aria-valuemin': 1,
                        'aria-valuemax': effortChoices.length,
                        'aria-valuenow': displayIndex + 1,
                        'aria-valuetext': effortChoices[displayIndex]?.label ?? '',
                        'data-effort-ruler': 'true',
                        'data-dragging': dragging ? 'true' : 'false',
                        'data-active-index': String(displayIndex),
                        style: {
                          '--dsh-ruler-pos': String(displayProgress),
                        } as Record<string, string>,
                        onPointerDown: onRulerPointerDown,
                        onPointerMove: onRulerPointerMove,
                        onPointerUp: (ev: PointerEvent) => finishRulerDrag(ev, true),
                        onPointerCancel: (ev: PointerEvent) => finishRulerDrag(ev, false),
                        onKeyDown: onRulerKeyDown,
                      },
                      React.createElement(
                        'div',
                        { className: 'dsh-ump-ruler-top' },
                        React.createElement(
                          'div',
                          {
                            className: 'dsh-ump-ruler-thumb',
                            'data-effort-thumb': 'true',
                            style: {
                              width: `${100 / effortChoices.length}%`,
                            },
                          },
                          React.createElement('span', { className: 'dsh-ump-ruler-pointer' }),
                        ),
                        ...effortChoices.map((choice, idx) =>
                          React.createElement(
                            'button',
                            {
                              key: choice.key,
                              type: 'button',
                              tabIndex: -1,
                              className: 'dsh-ump-ruler-seg',
                              'data-effort-option': choice.effort ?? 'default',
                              'data-effort-index': String(idx),
                              'data-active': idx === displayIndex ? 'true' : 'false',
                              onClick: (ev: MouseEvent) => {
                                ev.stopPropagation()
                                if (suppressSegClickRef.current) return
                                handleSelectEffortByIndex(idx)
                              },
                            },
                            choice.label,
                          ),
                        ),
                      ),
                      React.createElement(
                        'div',
                        { className: 'dsh-ump-ruler-ticks', 'data-effort-ticks': 'true', 'aria-hidden': 'true' },
                        ...vernierTicks.map((tk) =>
                          React.createElement('span', {
                            key: tk.key,
                            className: 'dsh-ump-tick',
                            'data-kind': tk.kind,
                            'data-active': tk.kind === 'major' && tk.majorIndex === displayIndex ? 'true' : 'false',
                            style: { left: `${tk.percent}%` },
                          }),
                        ),
                      ),
                    ),
                  )
                : React.createElement(
                    'div',
                    { className: 'dsh-ump-effort-unsupported', 'data-effort-unsupported': 'true' },
                    t(locale, 'model.effort.unsupported'),
                  ),

              React.createElement('div', { className: 'dsh-ump-divider' }),

              // 3. Bottom · Integrated Turbo Mode Toggle Row
              React.createElement(
                'div',
                { className: 'dsh-ump-sec-turbo', 'data-unified-turbo-section': 'true' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': turboEnabled,
                    className: 'dsh-ump-turbo-row',
                    'data-turbo-popover-toggle': 'true',
                    'data-turbo-state': turboVisualState,
                    'data-turbo-helper-online': helperOnline === null ? 'unknown' : String(helperOnline),
                    'data-turbo-inflight': turboSnap.toggleInFlight ? 'true' : 'false',
                    disabled: turboDisabled,
                    onClick: () => {
                      if (turboDisabled) return
                      void hub.toggleEnabled()
                    },
                  },
                  React.createElement(
                    'span',
                    { className: 'dsh-ump-turbo-left' },
                    React.createElement(
                      'span',
                      { className: 'dsh-ump-turbo-icon' },
                      BoltIcon(React, turboEnabled, 14),
                    ),
                    React.createElement(
                      'span',
                      { className: 'dsh-ump-turbo-copy' },
                      React.createElement(
                        'span',
                        { className: 'dsh-ump-turbo-title-line' },
                        React.createElement('span', { className: 'dsh-ump-turbo-title' }, t(locale, 'model.turbo.title')),
                        turboEnabled
                          ? React.createElement(
                              'span',
                              { className: 'dsh-ump-turbo-pill', 'data-turbo-concurrency-pill': 'true' },
                              t(locale, 'model.turbo.concurrency', { n: turboMaxParallel }),
                            )
                          : null,
                      ),
                      React.createElement(
                        'span',
                        { className: 'dsh-ump-turbo-desc' },
                        turboEnabled
                          ? React.createElement('span', {
                              className: 'dsh-ump-status-dot',
                              'data-status':
                                helperOnline === true
                                  ? 'online'
                                  : helperOffline
                                    ? 'offline'
                                    : 'checking',
                              'aria-hidden': 'true',
                            })
                          : null,
                        React.createElement('span', null, turboSubtitle),
                      ),
                    ),
                  ),
                  React.createElement(
                    'span',
                    {
                      className: 'dsh-ump-switch',
                      'data-checked': turboEnabled ? 'true' : 'false',
                      'aria-hidden': 'true',
                    },
                    React.createElement('span', { className: 'dsh-ump-switch-knob' }),
                  ),
                ),
              ),
            ),
          )
        : null,
    )
  }
}

export function registerUnifiedModelPopover(
  ctx: TurboModeClientContext,
  hub: TurboModeSyncHub,
): () => void {
  const UnifiedModelPopover = createUnifiedModelPopover(ctx, hub)

  const mountWithServices = (
    slots: TurboModeClientContext['slots'],
    modelDirectories: ModelDirectoriesServiceLike | undefined,
    sessions: SessionsServiceLike | undefined,
  ): (() => void) => {
    if (!slots || !modelDirectories) return () => {}
    const dispose = slots.inject(MODEL_SLOT_NAME, () =>
      slots.register(
        {
          name: MODEL_SLOT_NAME,
          priority: MODEL_SLOT_PRIORITY,
          inject: (sessionId: string): UnifiedModelInjectedProps => {
            const directory = modelDirectories.directoryFor(sessionId)
            const available = typeof sessions?.subagentAddress === 'function'
              ? sessions.subagentAddress(sessionId) === undefined
              : true
            return {
              available,
              directory: directory.store,
              load: () => {
                if (available) {
                  void directory.load().catch(() => {
                    // surfaced on directory store
                  })
                }
              },
              resolveText: (text) => {
                if (typeof text === 'string') return text
                const loc = detectLocale(ctx)
                return text[loc] ?? text.zh ?? text.en ?? Object.values(text)[0] ?? ''
              },
              select: (selection) =>
                available ? directory.select(selection) : Promise.resolve(undefined),
            }
          },
        },
        UnifiedModelPopover,
      ),
    )
    return typeof dispose === 'function' ? (dispose as () => void) : () => {}
  }

  const ctxAny = ctx as TurboModeClientContext & {
    readonly inject?: (
      deps: readonly string[],
      cb: (scoped: TurboModeClientContext & {
        readonly modelDirectories?: ModelDirectoriesServiceLike
        readonly sessions?: SessionsServiceLike
      }) => (() => void) | void,
    ) => (() => void) | unknown
    readonly modelDirectories?: ModelDirectoriesServiceLike
    readonly sessions?: SessionsServiceLike
  }

  if (typeof ctxAny.inject === 'function') {
    const dispose = ctxAny.inject(['slots', 'modelDirectories', 'sessions'], (scoped) =>
      mountWithServices(scoped.slots ?? ctx.slots, scoped.modelDirectories, scoped.sessions),
    )
    return typeof dispose === 'function' ? (dispose as () => void) : () => {}
  }

  return mountWithServices(ctx.slots, ctxAny.modelDirectories, ctxAny.sessions)
}

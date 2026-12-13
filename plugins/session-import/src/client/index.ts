/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-session-import`.
 *
 * - Withdrawn from left sidebar (`sidebar.footer.action` removed).
 * - Registered exclusively in `settings.section` (`id: 'dsh-sora-session-import'`,
 *   `order: 210`) + `settings.section.icon` (`id: 'dsh-sora-session-import'`).
 * - Features 7 read-only sources (incl. OMP), Project / Workspace assignment badges
 *   (5 states incl. worktree folding), grouped/flat toggle with tri-state group
 *   checkboxes, `imported`/`similar` dedup badges, sticky bottom summary bar,
 *   default-checked "Place into Settled" integration with `task-sidebar`, and
 *   immediate `ctx.sessions.refresh()` upon import completion.
 *
 * @module @dsh-sora/dsh-session-import/client
 */

import type {
  ImportBatchResult,
  ImportSourceId,
  ScannedSessionItem,
  ScanProgress,
  ScanResult,
} from '../core/types.ts'
import {
  computeRelativeAgeParts,
  computeSettleSelectionSummary,
  DEFAULT_SETTLE_DAYS,
  isValidIsoUtcString,
  parseCustomSettleDays,
  policyFromPreset,
  resolveActivityMs,
  resolveSessionSettleDisposition,
  resolveSettledAtIso,
  toggleRowSettleOverride,
  type SettleDisposition,
  type SettlePolicy,
  type SettlePresetId,
  type SettleTarget,
} from '../core/settle-policy.ts'
import type { SavedDirEntry } from '../core/saved-dirs.ts'
import type {
  ScannedSkillItem,
  SkillConflictAction,
  SkillImportBatchResult,
  SkillScanResult,
  SkillSourceId,
} from '../core/skills-import.ts'
import type {
  McpConflictAction,
  McpImportBatchResult,
  McpScanResult,
  McpSourceId,
  ProbeMcpResult,
  ScannedMcpItem,
} from '../core/mcp-import.ts'
import { DesktopShellBridge, type PickDirectoryOutcome } from './bridge.ts'
import {
  resolveLocale,
  SESSION_IMPORT_MESSAGES,
  t,
  type SessionImportLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export { DesktopShellBridge } from './bridge.ts'
export {
  resolveLocale,
  SESSION_IMPORT_MESSAGES,
  t,
  type SessionImportLocaleKey,
  type SupportedLocale,
} from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const SETTINGS_PANEL_ID = 'dsh-sora-session-import'
export const LOCALE_NAMESPACE = 'sessionImport'
export const TASK_SIDEBAR_STATE_URL = './api/dsh-sora/task-sidebar/state'

interface ReactLike {
  memo?<T>(component: T): T
  useRef<T>(initial: T): { current: T }
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  Component?: new (props: Record<string, unknown>) => {
    props: Record<string, unknown>
    state: Record<string, unknown>
    setState(next: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)): void
    render(): unknown
  }
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
}

export function safeTrim(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export interface PickDirectoryDecision {
  readonly kind: 'unsupported' | 'error' | 'canceled' | 'selected'
  readonly path?: string
  readonly error?: string
}

/**
 * Pure 4-state reducer for `DesktopShellBridge.pickDirectory()` outcomes.
 * Guarantees non-string or object values can NEVER leak into `customDir`.
 */
export function evaluatePickDirectoryOutcome(outcome: PickDirectoryOutcome | null | undefined): PickDirectoryDecision {
  if (!outcome || !outcome.supported) {
    return { kind: 'unsupported' }
  }
  if (typeof outcome.error === 'string' && outcome.error.trim().length > 0) {
    return { kind: 'error', error: outcome.error.trim() }
  }
  const pickedPath = safeTrim(outcome.path)
  if (outcome.canceled || pickedPath.length === 0) {
    return { kind: 'canceled' }
  }
  return { kind: 'selected', path: pickedPath }
}

const errorBoundaryClassCache = new WeakMap<object, unknown>()

/**
 * Create (and cache per React runtime instance) a local React ErrorBoundary so
 * an unexpected render exception in the import panel NEVER blanks the entire
 * DSH settings slot.
 */
export function getImportSectionErrorBoundary(React: ReactLike): unknown {
  const cached = errorBoundaryClassCache.get(React as unknown as object)
  if (cached) return cached
  if (typeof React.Component !== 'function') {
    const Passthrough = (props: { readonly children?: unknown }) => props.children ?? null
    errorBoundaryClassCache.set(React as unknown as object, Passthrough)
    return Passthrough
  }
  const BaseComponent = React.Component
  class ImportSectionErrorBoundary extends BaseComponent {
    constructor(props: Record<string, unknown>) {
      super(props)
      this.state = { hasError: false, errorMessage: '', resetKey: 0 }
    }

    static getDerivedStateFromError(error: unknown): Record<string, unknown> {
      const msg = error instanceof Error ? error.message : String(error ?? 'Unknown error')
      return { hasError: true, errorMessage: msg }
    }

    componentDidCatch(_error: unknown): void {
      // Isolated locally; never bubble to DSH slot boundary.
    }

    render(): unknown {
      const st = this.state as { hasError?: boolean; errorMessage?: string; resetKey?: number }
      const locale = (this.props.locale as SupportedLocale | undefined) ?? 'zh'
      if (st?.hasError) {
        return React.createElement(
          'div',
          {
            className: 'dsh-si-wrap',
            'data-session-import-error-boundary': 'true',
            role: 'alert',
          },
          React.createElement(
            'div',
            { className: 'dsh-si-banner dsh-si-banner-err' },
            React.createElement(
              'div',
              { style: { fontWeight: 600, marginBottom: '4px' } },
              t(locale, 'errors.boundaryTitle'),
            ),
            React.createElement(
              'div',
              { style: { marginBottom: '6px' } },
              t(locale, 'errors.boundaryHint'),
            ),
            st.errorMessage
              ? React.createElement(
                  'div',
                  { style: { fontFamily: 'monospace', fontSize: '11.5px', opacity: 0.9, marginBottom: '8px' } },
                  st.errorMessage,
                )
              : null,
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-si-btn',
                onClick: () =>
                  this.setState((prev) => ({
                    hasError: false,
                    errorMessage: '',
                    resetKey: Number((prev as { resetKey?: number })?.resetKey ?? 0) + 1,
                  })),
              },
              t(locale, 'actions.resetPanel'),
            ),
          ),
        )
      }
      const renderChild = this.props.renderChild
      if (typeof renderChild === 'function') {
        return (renderChild as (resetKey: number) => unknown)(Number(st?.resetKey ?? 0))
      }
      return this.props.children ?? null
    }
  }
  errorBoundaryClassCache.set(React as unknown as object, ImportSectionErrorBoundary)
  return ImportSectionErrorBoundary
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

interface SessionsRefreshLike {
  refresh?(): Promise<void>
}

interface WorkspacesRefreshLike {
  refresh?(): Promise<void>
}

export interface ClientPluginContext {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly reflect?: { get?(name: string): unknown }
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly sessions?: SessionsRefreshLike
  readonly workspaces?: WorkspacesRefreshLike
}

const SOURCE_OPTIONS: readonly (ImportSourceId | 'all')[] = [
  'all',
  'pi',
  'omp',
  'pi-desktop',
  'opencode',
  'claude-code',
  'codex',
  'dsh',
]

function sourceLabelKey(source: ImportSourceId | 'all'): SessionImportLocaleKey {
  return `sources.${source}` as SessionImportLocaleKey
}

function statusLabelKey(status: ScannedSessionItem['status']): SessionImportLocaleKey {
  return `status.${status}` as SessionImportLocaleKey
}

function safeGetService<T>(ctx: ClientPluginContext, serviceName: string): T | undefined {
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore Cordis reflect error
  }
  if (!ctx.reflect) {
    return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined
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

const UI_STYLE_ID = 'dsh-sora-session-import-ui-styles'
const UI_CSS = `
.dsh-si-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 13px;
  padding-bottom: 64px;
  position: relative;
}
.dsh-si-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.dsh-si-sub {
  margin: 3px 0 0 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-si-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-si-btn {
  appearance: none;
  height: 30px;
  padding: 0 11px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-si-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
}
.dsh-si-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dsh-si-btn-primary {
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: var(--dsw-alias-label-on-color, #ffffff);
  border-color: transparent;
}
.dsh-si-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
}
.dsh-si-custom-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.dsh-si-input {
  flex: 1 1 220px;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
}
.dsh-si-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  justify-content: space-between;
}
.dsh-si-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dsh-si-pill {
  appearance: none;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 11.5px;
  cursor: pointer;
}
.dsh-si-pill[data-active="true"] {
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: var(--dsw-alias-label-on-color, #ffffff);
  border-color: transparent;
}
.dsh-si-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
}
.dsh-si-seg button {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 11.5px;
  padding: 3px 8px;
  border-radius: 5px;
  cursor: pointer;
}
.dsh-si-seg button[data-active="true"] {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 550;
}
.dsh-si-banner {
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dsh-si-banner-err {
  border-color: rgba(220, 38, 38, 0.4);
  background: rgba(220, 38, 38, 0.08);
  color: #dc2626;
}
.dsh-si-group-box {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2));
  border-radius: 10px;
  overflow: hidden;
  margin-bottom: 10px;
}
.dsh-si-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 11px;
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.06));
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16));
  font-size: 12.5px;
  font-weight: 550;
}
.dsh-si-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.dsh-si-table th,
.dsh-si-table td {
  padding: 7px 9px;
  text-align: left;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
  vertical-align: middle;
}
.dsh-si-table th {
  font-size: 11px;
  font-weight: 550;
  color: var(--dsw-alias-label-tertiary, #71717a);
}
.dsh-si-table tr:last-child td {
  border-bottom: 0;
}
.dsh-si-row-imported {
  opacity: 0.56;
}
.dsh-si-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 550;
  white-space: nowrap;
}
.dsh-si-badge[data-tone="matched"] {
  background: rgba(22, 163, 74, 0.14);
  color: #16a34a;
}
.dsh-si-badge[data-tone="create"] {
  background: rgba(37, 99, 235, 0.14);
  color: #2563eb;
}
.dsh-si-badge[data-tone="missing"] {
  background: rgba(217, 119, 6, 0.14);
  color: #d97706;
}
.dsh-si-badge[data-tone="nocwd"] {
  background: rgba(113, 113, 122, 0.14);
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-si-badge[data-tone="worktree"] {
  background: rgba(124, 58, 237, 0.14);
  color: #7c3aed;
}
.dsh-si-badge[data-tone="similar"] {
  background: rgba(217, 119, 6, 0.15);
  color: #b45309;
}
.dsh-si-sticky-bar {
  position: sticky;
  bottom: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, #ffffff));
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  box-shadow: 0 -4px 18px rgba(0, 0, 0, 0.08);
}
.dsh-si-check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
}
.dsh-si-main-tabs {
  display: flex;
  gap: 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22));
  padding-bottom: 8px;
}
.dsh-si-main-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: 7px;
  cursor: pointer;
}
.dsh-si-main-tab[data-active="true"] {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
  color: var(--dsw-alias-label-primary, inherit);
  border-color: var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  font-weight: 600;
}
.dsh-si-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.dsh-si-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dsh-si-chip button {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 11px;
  cursor: pointer;
  padding: 0 2px;
}
.dsh-si-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  word-break: break-all;
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-si-select {
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 11.5px;
}
.dsh-si-policy-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.04));
}
.dsh-si-policy-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-si-policy-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-si-policy-stats {
  font-size: 12px;
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-si-policy-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-si-policy-custom {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
}
.dsh-si-policy-custom input {
  width: 62px;
  height: 25px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.dsh-si-policy-custom input[data-invalid="true"] {
  border-color: #dc2626;
}
.dsh-si-policy-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-si-override-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(217, 119, 6, 0.12);
  color: #b45309;
  font-size: 11px;
  font-weight: 550;
}
.dsh-si-override-chip button {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 11px;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
}
.dsh-si-dest-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.dsh-si-dest-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 11px;
  font-weight: 550;
  cursor: pointer;
  transition: opacity 0.12s ease, border-color 0.12s ease;
}
.dsh-si-dest-pill[data-disposition="active"] {
  background: rgba(22, 163, 74, 0.14);
  color: #15803d;
  border-color: rgba(22, 163, 74, 0.28);
}
.dsh-si-dest-pill[data-disposition="settled"] {
  background: rgba(113, 113, 122, 0.14);
  color: var(--dsw-alias-label-secondary, #71717a);
  border-color: rgba(113, 113, 122, 0.24);
}
.dsh-si-dest-pill:hover:not(:disabled) {
  opacity: 0.85;
}
.dsh-si-dest-pill:disabled {
  cursor: default;
  opacity: 0.5;
}
.dsh-si-manual-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
  font-weight: 550;
}
`

function ensureUiStyles(doc: Document | undefined): void {
  if (!doc || !doc.head) return
  let el = doc.getElementById(UI_STYLE_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = UI_STYLE_ID
    doc.head.appendChild(el)
  }
  if (el.textContent !== UI_CSS) el.textContent = UI_CSS
}

function ImportSectionIcon(props: { readonly size?: number; readonly active?: boolean }): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' ? props.size : 16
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
    React.createElement('path', { d: 'M8 2.5v7.25' }),
    React.createElement('path', { d: 'M5.25 7.25 8 10l2.75-2.75' }),
    React.createElement('path', { d: 'M2.75 10.5v1.75A1.25 1.25 0 0 0 4 13.5h8a1.25 1.25 0 0 0 1.25-1.25V10.5' }),
  )
}

export function isCustomDaysInputInvalid(
  preset: SettlePresetId,
  rawInput: string,
): boolean {
  return preset === 'custom' && !parseCustomSettleDays(rawInput).ok
}

export function canExecuteSessionImport(state: {
  readonly importing: boolean
  readonly selectedCount: number
  readonly settlePreset: SettlePresetId
  readonly customDaysInput: string
}): boolean {
  if (state.importing || state.selectedCount <= 0) return false
  return !isCustomDaysInputInvalid(state.settlePreset, state.customDaysInput)
}

export interface PostImportSettlementPlan {
  readonly settleTargets: readonly SettleTarget[]
  readonly unsettleSessionIds: readonly string[]
  readonly keptActiveCount: number
}

/**
 * Compute post-import settlement & active/unsettle actions for every newly
 * imported or appended (`action === 'imported' || action === 'appended'`)
 * session, honoring the active window policy, per-row manual overrides, and
 * D2 historical `lastActivityAt` timestamps.
 */
export function buildPostImportSettlementPlan(
  results: readonly ImportBatchResult['results'][number][],
  scannedItems: readonly ScannedSessionItem[],
  activePolicy: SettlePolicy,
  rowOverrides: Readonly<Record<string, SettleDisposition>>,
  policyNowMs: number,
  importNowMs: number = Date.now(),
): PostImportSettlementPlan {
  const itemsByKey = new Map(scannedItems.map((it) => [it.key, it]))
  const settleTargets: SettleTarget[] = []
  const unsettleSessionIds: string[] = []
  let keptActiveCount = 0

  for (const r of results) {
    if ((r.action !== 'imported' && r.action !== 'appended') || !r.targetSessionId) {
      continue
    }
    const scanned = itemsByKey.get(r.key)
    const decision = resolveSessionSettleDisposition(
      scanned ?? { key: r.key },
      activePolicy,
      rowOverrides,
      policyNowMs,
    )
    if (decision.disposition === 'settled') {
      const settledAt = isValidIsoUtcString(r.lastActivityAt)
        ? r.lastActivityAt
        : resolveSettledAtIso(scanned ? resolveActivityMs(scanned) : null, importNowMs)
      settleTargets.push({ sessionId: r.targetSessionId, settledAt })
    } else {
      keptActiveCount += 1
      if (r.action === 'appended') {
        unsettleSessionIds.push(r.targetSessionId)
      }
    }
  }

  return { settleTargets, unsettleSessionIds, keptActiveCount }
}

/**
 * Batch-mark newly imported or appended sessions as `settled` (or clear prior
 * `settledAt` for appended sessions kept active) via `@dsh-sora/dsh-task-sidebar`'s
 * Host state route (best-effort with 409 retry; silently skipped if task-sidebar is disabled).
 *
 * Accepts either legacy `readonly string[]` session IDs (settled at current time)
 * or D2 `readonly SettleTarget[]` entries carrying each session's historical
 * `settledAt` ISO timestamp.
 */
export async function settleImportedSessionsInTaskSidebar(
  targets: ReadonlyArray<string | SettleTarget>,
  fetchImpl: typeof fetch = fetch,
  unsettleSessionIds: readonly string[] = [],
): Promise<number> {
  if (typeof fetchImpl !== 'function') return 0
  const fallbackIso = new Date().toISOString()
  const normalized: SettleTarget[] = []
  for (const entry of targets) {
    if (typeof entry === 'string') {
      const sid = entry.trim()
      if (sid) normalized.push({ sessionId: sid, settledAt: fallbackIso })
    } else if (entry && typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
      normalized.push({
        sessionId: entry.sessionId.trim(),
        settledAt: isValidIsoUtcString(entry.settledAt) ? entry.settledAt : fallbackIso,
      })
    }
  }
  const normalizedUnsettle = unsettleSessionIds
    .map((sid) => (typeof sid === 'string' ? sid.trim() : ''))
    .filter((sid) => sid.length > 0)
  if (normalized.length === 0 && normalizedUnsettle.length === 0) return 0

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const getRes = await fetchImpl(TASK_SIDEBAR_STATE_URL, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!getRes.ok) return 0
      const current = (await getRes.json()) as { revision?: number }
      if (typeof current?.revision !== 'number') return 0
      const sessionsPatch: Record<string, { snoozedUntil: null; settledAt: string | null }> = {}
      for (const sid of normalizedUnsettle) {
        sessionsPatch[sid] = { snoozedUntil: null, settledAt: null }
      }
      for (const item of normalized) {
        sessionsPatch[item.sessionId] = { snoozedUntil: null, settledAt: item.settledAt }
      }
      const patchRes = await fetchImpl(TASK_SIDEBAR_STATE_URL, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ baseRevision: current.revision, sessions: sessionsPatch }),
      })
      if (patchRes.ok) return normalized.length
      if (patchRes.status !== 409) return 0
    } catch {
      return 0
    }
  }
  return 0
}

const SETTLE_PRESET_OPTIONS: readonly SettlePresetId[] = [
  '1d',
  '3d',
  '7d',
  '30d',
  'all-active',
  'all-settled',
  'custom',
]

function formatRelativeActivityLabel(
  locale: SupportedLocale,
  activityMs: number | null,
  nowMs: number,
): string {
  const parts = computeRelativeAgeParts(activityMs, nowMs)
  switch (parts.kind) {
    case 'unknown':
      return t(locale, 'age.unknown')
    case 'justNow':
      return t(locale, 'age.justNow')
    case 'minutes':
      return t(locale, 'age.minutes', { count: parts.value })
    case 'hours':
      return t(locale, 'age.hours', { count: parts.value })
    case 'days':
      return t(locale, 'age.days', { count: parts.value })
  }
}

function projectGroupKeyOf(item: ScannedSessionItem): string {
  const ws = item.workspace
  if (!ws || ws.status === 'nocwd') return 'ungrouped:__nocwd'
  if (ws.status === 'matched' && ws.workspaceId) return `matched:${ws.workspaceId}`
  if (ws.status === 'create' && ws.resolvedCwd) return `create:${ws.resolvedCwd}`
  return `missing:${ws.projectLabel ?? ws.originalCwd ?? '__missing'}`
}

function mcpSourceLabelKey(source: McpSourceId | SkillSourceId): SessionImportLocaleKey {
  return `mcp.source.${source}` as SessionImportLocaleKey
}

export function projectImportResult(scan: ScanResult, result: ImportBatchResult): ScanResult {
  const byKey = new Map(result.results.map(r => [r.key, r]))
  const countsByStatus = { ...scan.countsByStatus }
  const items = scan.items.map(item => {
    const r = byKey.get(item.key)
    if (!r || r.action === 'failed' || !r.targetSessionId) return item
    countsByStatus[item.status]--
    countsByStatus.imported++
    return { ...item, status: 'imported' as const, existingCount: r.totalMessages, targetSessionId: r.targetSessionId }
  })
  return { ...scan, items, countsByStatus }
}

function SessionRow({ item, checked, locale, policyNowMs, activePolicy, override, toggleKey, toggleDisposition }: {
  item: ScannedSessionItem
  checked: boolean
  locale: SupportedLocale
  policyNowMs: number
  activePolicy: SettlePolicy
  override?: SettleDisposition
  toggleKey: (key: string) => void
  toggleDisposition: (key: string, decision: ReturnType<typeof resolveSessionSettleDisposition>) => void
}) {
  const React = getReact()
  const renderWorkspaceCell = (item: ScannedSessionItem) => {
    const ws = item.workspace
    const status = ws?.status ?? 'nocwd'
    const badgeKey = `workspace.${status}` as SessionImportLocaleKey
    const primaryName = ws?.workspaceTitle ?? ws?.projectLabel ?? t(locale, 'workspace.ungrouped')
    return React.createElement(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
        React.createElement('span', { style: { fontWeight: 500 }, title: item.cwd ?? '' }, primaryName),
        ws?.mergedFromWorktree
          ? React.createElement(
              'span',
              { className: 'dsh-si-badge', 'data-tone': 'worktree' },
              t(locale, 'workspace.worktreeMerged'),
            )
          : null,
      ),
      React.createElement(
        'span',
        { className: 'dsh-si-badge', 'data-tone': status, style: { alignSelf: 'flex-start' } },
        t(locale, badgeKey),
      ),
    )
  }

  const isImported = item.status === 'imported'
  const activityMs = resolveActivityMs(item)
  const relAgeLabel = formatRelativeActivityLabel(locale, activityMs, policyNowMs)
  const exactTimeTitle = activityMs !== null ? new Date(activityMs).toISOString() : ''
  const decision = resolveSessionSettleDisposition(item, activePolicy, override ? { [item.key]: override } : {}, policyNowMs)
  return React.createElement(
    'tr',
    { key: item.key, className: isImported ? 'dsh-si-row-imported' : undefined },
    React.createElement(
      'td',
      null,
      React.createElement('input', {
        type: 'checkbox',
        checked,
        disabled: isImported,
        onChange: () => toggleKey(item.key),
      }),
    ),
    React.createElement('td', null, t(locale, sourceLabelKey(item.source))),
    React.createElement('td', null, renderWorkspaceCell(item)),
    React.createElement(
      'td',
      null,
      React.createElement('div', { style: { fontWeight: 500 } }, item.title),
      item.similar
        ? React.createElement(
            'span',
            {
              className: 'dsh-si-badge',
              'data-tone': 'similar',
              style: { marginTop: '3px' },
              title: item.similar.matchedTitle,
            },
            t(locale, 'status.similar', { source: item.similar.matchedSource }),
          )
        : null,
    ),
    React.createElement(
      'td',
      {
        style: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary)' },
        title: exactTimeTitle,
      },
      relAgeLabel,
    ),
    React.createElement(
      'td',
      null,
      isImported
        ? React.createElement('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, '—')
        : React.createElement(
            'div',
            { className: 'dsh-si-dest-wrap' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-si-dest-pill',
                'data-disposition': decision.disposition,
                'data-settle-toggle': item.key,
                'data-settle-override': decision.overridden ? 'true' : undefined,
                title: t(locale, 'disposition.toggleTitle'),
                onClick: () => toggleDisposition(item.key, decision),
              },
              decision.disposition === 'active'
                ? t(locale, 'disposition.active')
                : t(locale, 'disposition.settled'),
            ),
            decision.overridden
              ? React.createElement(
                  'span',
                  { className: 'dsh-si-manual-tag' },
                  t(locale, 'disposition.manualTag'),
                )
              : null,
          ),
    ),
    React.createElement(
      'td',
      { style: { fontVariantNumeric: 'tabular-nums' } },
      String(item.messageCount),
    ),
    React.createElement('td', null, t(locale, statusLabelKey(item.status))),
  )
}

function GroupCheckbox({ indeterminate, ...props }: Record<string, unknown>) {
  const React = getReact()
  const ref = React.useRef<HTMLInputElement | null>(null)
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate)
  }, [indeterminate])
  return React.createElement('input', { ...props, ref })
}

function DirectoryInput({ initial, locale, scan, pick, disabled }: {
  initial: string; locale: SupportedLocale; scan: (dir: string) => void; pick: () => void; disabled: boolean
}) {
  const React = getReact()
  const [value, setValue] = React.useState(initial)
  return React.createElement('div', { style: { display: 'contents' } },
    React.createElement('input', {
      className: 'dsh-si-input', value, type: 'text', placeholder: t(locale, 'customDir.placeholder'),
      'aria-label': t(locale, 'customDir.label'),
      onChange: (e: Event) => setValue((e.target as HTMLInputElement).value),
    }),
    React.createElement('button', { type: 'button', className: 'dsh-si-btn', disabled, onClick: pick }, t(locale, 'actions.pickDirectory')),
    React.createElement('button', {
      type: 'button', className: 'dsh-si-btn', disabled: disabled || !value.trim(),
      onClick: () => scan(value.trim()),
    }, t(locale, 'actions.scanCustomDir')),
  )
}

function DaysInput({ initial, locale, onValue }: {
  initial: string; locale: SupportedLocale; onValue: (value: string) => void
}) {
  const React = getReact()
  const [value, setValue] = React.useState(initial)
  return React.createElement('input', {
    type: 'number', min: 1, max: 365, step: 1, value,
    placeholder: t(locale, 'policy.customPlaceholder'),
    'data-settle-custom-days': 'true',
    'data-invalid': !parseCustomSettleDays(value).ok || undefined,
    onChange: (e: Event) => {
      const raw = (e.target as HTMLInputElement).value
      setValue(raw)
      onValue(raw)
    },
  })
}

const CLIENT_SCAN_CACHE_LIMIT = 16

interface CachedClientScanState {
  readonly cacheKey: string
  readonly scanId?: string
  readonly customDir: string
  readonly scanResult: ScanResult
  readonly selectedKeys: readonly string[]
  readonly policyNowMs: number
  readonly cachedAt: number
}

const clientScanCache = new Map<string, CachedClientScanState>()
let lastClientScanKey: string | undefined

export function buildClientScanCacheKey(
  customDir: string,
  savedDirs: readonly SavedDirEntry[] = [],
  fixedDrives: readonly string[] = [],
): string {
  const normDir = customDir.trim()
  const enabledDirs = savedDirs
    .filter((d) => d.enabled)
    .map((d) => d.path.trim())
    .sort()
    .join('|')
  const drives = [...fixedDrives].sort().join(',')
  return `${normDir}::${enabledDirs}::${drives}`
}

export function getCachedClientScan(cacheKey?: string): CachedClientScanState | undefined {
  const key = cacheKey ?? lastClientScanKey
  if (!key) return undefined
  return clientScanCache.get(key)
}

export function setCachedClientScan(state: CachedClientScanState): void {
  if (clientScanCache.has(state.cacheKey)) {
    clientScanCache.delete(state.cacheKey)
  } else if (clientScanCache.size >= CLIENT_SCAN_CACHE_LIMIT) {
    const oldest = clientScanCache.keys().next().value
    if (oldest !== undefined) clientScanCache.delete(oldest)
  }
  clientScanCache.set(state.cacheKey, state)
  lastClientScanKey = state.cacheKey
}

export function clearClientScanCache(): void {
  clientScanCache.clear()
  lastClientScanKey = undefined
}

function formatScanProgressLabel(locale: SupportedLocale, progress: ScanProgress | null): string {
  if (!progress) return t(locale, 'actions.scanning')
  switch (progress.phase) {
    case 'preparing':
      return t(locale, 'scan.phase.preparing')
    case 'walking':
      return t(locale, 'scan.phase.walking')
    case 'parsing':
      return t(locale, 'scan.phase.parsing', {
        files: progress.scannedFiles,
        count: progress.discoveredSessions,
      })
    case 'sqlite':
      return t(locale, 'scan.phase.sqlite')
    case 'matching':
      return t(locale, 'scan.phase.matching', { count: progress.discoveredSessions })
    case 'cancelled':
      return t(locale, 'scan.phase.cancelled')
    case 'done':
      return t(locale, 'scan.phase.done')
    case 'error':
      return t(locale, 'scan.phase.error')
  }
}

function createSessionImportSettingsSection(ctx: ClientPluginContext, bridge: DesktopShellBridge) {
  return function SessionImportInteractivePanel(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const initialCached = React.useMemo(() => getCachedClientScan(), [])

    const [activeTab, setActiveTab] = React.useState<'sessions' | 'skills' | 'mcp'>('sessions')

    // Session tab state (hydrated instantaneously from module-level cache on reopen)
    const [scanResult, setScanResult] = React.useState<ScanResult | null>(initialCached?.scanResult ?? null)
    const [scanning, setScanning] = React.useState(false)
    const [importing, setImporting] = React.useState(false)
    const [sourceFilter, setSourceFilter] = React.useState<ImportSourceId | 'all'>('all')
    const [viewMode, setViewMode] = React.useState<'grouped' | 'flat'>('grouped')
    const [selectedKeys, setSelectedKeys] = React.useState<ReadonlySet<string>>(
      () => new Set(initialCached?.selectedKeys ?? []),
    )
    const [settlePreset, setSettlePreset] = React.useState<SettlePresetId>('7d')
    const [customDaysInput, setCustomDaysInput] = React.useState<string>(String(DEFAULT_SETTLE_DAYS))
    const [customDaysValue, setCustomDaysValue] = React.useState<number>(DEFAULT_SETTLE_DAYS)
    const [daysPending, setDaysPending] = React.useState(false)
    const daysTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const scanAbortRef = React.useRef<AbortController | null>(null)
    const scanPollTimerRef = React.useRef<ReturnType<typeof setInterval> | undefined>(undefined)
    const activeScanIdRef = React.useRef<string | null>(null)
    React.useEffect(() => () => {
      clearTimeout(daysTimer.current)
      if (scanPollTimerRef.current !== undefined) clearInterval(scanPollTimerRef.current)
      scanAbortRef.current?.abort()
    }, [])
    const [rowOverrides, setRowOverrides] = React.useState<Readonly<Record<string, SettleDisposition>>>({})
    const [policyNowMs, setPolicyNowMs] = React.useState<number>(() => initialCached?.policyNowMs ?? Date.now())
    const [customDir, setCustomDir] = React.useState(initialCached?.customDir ?? '')
    const [pickerRevision, setPickerRevision] = React.useState(0)
    const [limits, setLimits] = React.useState<Record<string, number>>({})
    const [savedDirs, setSavedDirs] = React.useState<readonly SavedDirEntry[]>([])
    const [canPickDirectory, setCanPickDirectory] = React.useState(false)
    const [fixedDrives, setFixedDrives] = React.useState<readonly string[]>([])
    const [bridgeNotice, setBridgeNotice] = React.useState(false)
    const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
    const [importResult, setImportResult] = React.useState<ImportBatchResult | null>(null)
    const [settledCount, setSettledCount] = React.useState(0)
    const [activeImportedCount, setActiveImportedCount] = React.useState(0)

    // Skills tab state
    const [skillScanResult, setSkillScanResult] = React.useState<SkillScanResult | null>(null)
    const [skillScanning, setSkillScanning] = React.useState(false)
    const [skillImporting, setSkillImporting] = React.useState(false)
    const [selectedSkillIds, setSelectedSkillIds] = React.useState<readonly string[]>([])
    const [skillConflictActions, setSkillConflictActions] = React.useState<Readonly<Record<string, SkillConflictAction>>>({})
    const [skillImportResult, setSkillImportResult] = React.useState<SkillImportBatchResult | null>(null)

    // MCP tab state
    const [mcpScanResult, setMcpScanResult] = React.useState<McpScanResult | null>(null)
    const [mcpScanning, setMcpScanning] = React.useState(false)
    const [mcpImporting, setMcpImporting] = React.useState(false)
    const [selectedMcpIds, setSelectedMcpIds] = React.useState<readonly string[]>([])
    const [mcpConflictActions, setMcpConflictActions] = React.useState<Readonly<Record<string, McpConflictAction>>>({})
    const [mcpLegacySseOptIn, setMcpLegacySseOptIn] = React.useState<Readonly<Record<string, boolean>>>({})
    const [mcpImportResult, setMcpImportResult] = React.useState<McpImportBatchResult | null>(null)
    const [probingServer, setProbingServer] = React.useState<string | null>(null)
    const [probeBanner, setProbeBanner] = React.useState<string | null>(null)
    const [scanProgress, setScanProgress] = React.useState<ScanProgress | null>(null)

    const refreshSavedDirs = async () => {
      try {
        const resp = await fetch('./api/dsh-sora/session-import/saved-dirs', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (!resp.ok) return
        const data = (await resp.json()) as { ok?: boolean; dirs?: SavedDirEntry[] }
        if (data?.ok && Array.isArray(data.dirs)) {
          setSavedDirs(data.dirs)
        }
      } catch {
        // Non-fatal
      }
    }

    const mutateSavedDir = async (action: 'add' | 'remove' | 'toggle', path: string, enabled?: boolean) => {
      try {
        const resp = await fetch('./api/dsh-sora/session-import/saved-dirs', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, path, ...(enabled !== undefined ? { enabled } : {}) }),
        })
        if (!resp.ok) return
        const data = (await resp.json()) as { ok?: boolean; dirs?: SavedDirEntry[] }
        if (data?.ok && Array.isArray(data.dirs)) {
          setSavedDirs(data.dirs)
        }
      } catch {
        // Non-fatal
      }
    }

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
      let cancelled = false
      void bridge.probe().then((caps) => {
        if (!cancelled) {
          setCanPickDirectory(Boolean(caps.available && caps.pickDirectory))
          setFixedDrives(Array.isArray(caps.fixedDrives) ? caps.fixedDrives : [])
        }
      })
      void refreshSavedDirs()
      return () => {
        cancelled = true
      }
    }, [])

    const stopProgressPolling = () => {
      if (scanPollTimerRef.current !== undefined) {
        clearInterval(scanPollTimerRef.current)
        scanPollTimerRef.current = undefined
      }
    }

    const cancelCurrentScan = () => {
      const scanId = activeScanIdRef.current
      stopProgressPolling()
      if (scanAbortRef.current) {
        scanAbortRef.current.abort()
        scanAbortRef.current = null
      }
      activeScanIdRef.current = null
      setScanning(false)
      setScanProgress(null)
      if (scanId) {
        void fetch('./api/dsh-sora/session-import/scan/cancel', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId }),
        }).catch(() => {})
      }
    }

    const runScan = async (overrideCustomDir?: string) => {
      // Cancel any prior in-flight scan cleanly before launching a new one.
      stopProgressPolling()
      if (scanAbortRef.current) {
        scanAbortRef.current.abort()
      }
      const controller = new AbortController()
      scanAbortRef.current = controller
      // Client correlation key for in-flight progress polling / cancel only;
      // POST /import always submits the server-minted snapshot credential `data.scanId`.
      const clientScanId = `scan-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      activeScanIdRef.current = clientScanId

      setScanning(true)
      setScanProgress({
        scanId: clientScanId,
        phase: 'preparing',
        scannedFiles: 0,
        discoveredSessions: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      })
      setErrorMsg(null)

      scanPollTimerRef.current = setInterval(() => {
        if (controller.signal.aborted || activeScanIdRef.current !== clientScanId) return
        void fetch(`./api/dsh-sora/session-import/scan/progress?scanId=${encodeURIComponent(clientScanId)}`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { ok?: boolean; progress?: ScanProgress | null } | null) => {
            if (d?.ok && d.progress && activeScanIdRef.current === clientScanId) {
              setScanProgress(d.progress)
            }
          })
          .catch(() => {})
      }, 250)

      try {
        const dirToUse = overrideCustomDir !== undefined ? safeTrim(overrideCustomDir) : ''
        const payload: Record<string, unknown> = { scanId: clientScanId }
        if (dirToUse) payload.customDir = dirToUse
        if (fixedDrives.length > 0) payload.fixedDrives = fixedDrives
        const resp = await fetch('./api/dsh-sora/session-import/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        const data = (await resp.json()) as ScanResult & { ok?: boolean; aborted?: boolean; error?: string }
        if (controller.signal.aborted || data.aborted) {
          return
        }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        const serverScanId = typeof data.scanId === 'string' && data.scanId.trim().length > 0
          ? data.scanId.trim()
          : undefined
        const normalizedScanResult: ScanResult = serverScanId
          ? { ...data, scanId: serverScanId }
          : data
        const nowMs = Date.now()
        const actionable = normalizedScanResult.items.filter((it) => it.status !== 'imported').map((it) => it.key)
        setScanResult(normalizedScanResult)
        setPolicyNowMs(nowMs)
        setRowOverrides({})
        setSelectedKeys(new Set(actionable))
        setLimits({})
        setCachedClientScan({
          cacheKey: buildClientScanCacheKey(dirToUse, savedDirs, fixedDrives),
          ...(serverScanId ? { scanId: serverScanId } : {}),
          customDir: dirToUse,
          scanResult: normalizedScanResult,
          selectedKeys: actionable,
          policyNowMs: nowMs,
          cachedAt: nowMs,
        })
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return
        }
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        if (activeScanIdRef.current === clientScanId) {
          stopProgressPolling()
          activeScanIdRef.current = null
          scanAbortRef.current = null
          setScanning(false)
          setScanProgress(null)
        }
      }
    }

    const handlePickDir = async () => {
      setErrorMsg(null)
      try {
        const outcome = await bridge.pickDirectory(t(locale, 'customDir.dialogTitle'))
        const decision = evaluatePickDirectoryOutcome(outcome)
        if (decision.kind === 'unsupported') {
          setBridgeNotice(true)
          return
        }
        if (decision.kind === 'error') {
          setErrorMsg(t(locale, 'errors.pickFailed', { reason: decision.error ?? 'Unknown error' }))
          return
        }
        if (decision.kind === 'canceled' || !decision.path) {
          return
        }
        setBridgeNotice(false)
        setCustomDir(decision.path)
        setPickerRevision(prev => prev + 1)
        await mutateSavedDir('add', decision.path, true)
        await runScan(decision.path)
      } catch (err) {
        setErrorMsg(t(locale, 'errors.pickFailed', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const runSkillsScan = async (overrideCustomDir?: string) => {
      setSkillScanning(true)
      setErrorMsg(null)
      try {
        const dirToUse = overrideCustomDir !== undefined ? safeTrim(overrideCustomDir) : ''
        const resp = await fetch('./api/dsh-sora/session-import/skills/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(dirToUse ? { customDir: dirToUse } : {}),
        })
        const data = (await resp.json()) as SkillScanResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setSkillScanResult(data)
        setSelectedSkillIds(data.items.filter((it) => it.status === 'new').map((it) => it.itemId))
        const defaults: Record<string, SkillConflictAction> = {}
        for (const it of data.items) {
          if (it.status === 'conflict') defaults[it.itemId] = 'skip'
        }
        setSkillConflictActions(defaults)
      } catch (err) {
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setSkillScanning(false)
      }
    }

    const handleSkillsImport = async () => {
      if (!skillScanResult || selectedSkillIds.length === 0) return
      setSkillImporting(true)
      setErrorMsg(null)
      try {
        const selections = selectedSkillIds.map((itemId) => ({
          itemId,
          conflictAction: skillConflictActions[itemId] ?? 'skip',
        }))
        const resp = await fetch('./api/dsh-sora/session-import/skills/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId: skillScanResult.scanId, selections }),
        })
        const data = (await resp.json()) as SkillImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setSkillImportResult(data)
        await runSkillsScan(safeTrim(customDir) || undefined)
      } catch (err) {
        setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setSkillImporting(false)
      }
    }

    const runMcpScan = async (overrideCustomDir?: string) => {
      setMcpScanning(true)
      setErrorMsg(null)
      setProbeBanner(null)
      try {
        const dirToUse = overrideCustomDir !== undefined ? safeTrim(overrideCustomDir) : ''
        const resp = await fetch('./api/dsh-sora/session-import/mcp/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(dirToUse ? { customDir: dirToUse } : {}),
        })
        const data = (await resp.json()) as McpScanResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setMcpScanResult(data)
        setSelectedMcpIds(data.items.filter((it) => it.defaultSelected).map((it) => it.itemId))
        const actions: Record<string, McpConflictAction> = {}
        for (const it of data.items) {
          if (it.status === 'conflict') actions[it.itemId] = 'skip'
          if (it.status === 'reserved') actions[it.itemId] = 'rename'
        }
        setMcpConflictActions(actions)
        setMcpLegacySseOptIn({})
      } catch (err) {
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setMcpScanning(false)
      }
    }

    const handleMcpImport = async () => {
      if (!mcpScanResult || selectedMcpIds.length === 0) return
      setMcpImporting(true)
      setErrorMsg(null)
      setProbeBanner(null)
      try {
        const byId = new Map(mcpScanResult.items.map((it) => [it.itemId, it]))
        const selections = selectedMcpIds.map((itemId) => {
          const item = byId.get(itemId)
          return {
            itemId,
            conflictAction: mcpConflictActions[itemId] ?? (item?.status === 'reserved' ? 'rename' : 'skip'),
            ...(item?.legacySse ? { allowLegacySseAsHttp: Boolean(mcpLegacySseOptIn[itemId]) } : {}),
          }
        })
        const resp = await fetch('./api/dsh-sora/session-import/mcp/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId: mcpScanResult.scanId, selections }),
        })
        const data = (await resp.json()) as McpImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setMcpImportResult(data)
        await runMcpScan(safeTrim(customDir) || undefined)
      } catch (err) {
        setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setMcpImporting(false)
      }
    }

    const handleMcpProbeAndEnable = async (serverName: string) => {
      setProbingServer(serverName)
      setProbeBanner(null)
      setErrorMsg(null)
      try {
        const resp = await fetch('./api/dsh-sora/session-import/mcp/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serverName, enableOnSuccess: true }),
        })
        const data = (await resp.json()) as ProbeMcpResult
        if (!resp.ok || !data.ok) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setProbeBanner(t(locale, 'mcp.probeOkEnabled', { name: serverName }))
      } catch (err) {
        setErrorMsg(t(locale, 'mcp.probeFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setProbingServer(null)
      }
    }

    const hasInvalidCustomDays = isCustomDaysInputInvalid(settlePreset, customDaysInput)
    const awaitingPolicy = settlePreset === 'custom' && daysPending

    const activePolicy: SettlePolicy = React.useMemo(
      () => policyFromPreset(settlePreset, customDaysValue),
      [settlePreset, customDaysValue],
    )

    const handleImport = async () => {
      if (hasInvalidCustomDays || awaitingPolicy || scanning) return
      if (!canExecuteSessionImport({ importing, selectedCount: selectedKeys.size, settlePreset, customDaysInput })) return
      setImporting(true)
      setErrorMsg(null)
      setSettledCount(0)
      setActiveImportedCount(0)
      try {
        const resp = await fetch('./api/dsh-sora/session-import/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(scanResult?.scanId ? { scanId: scanResult.scanId } : {}),
            keys: [...selectedKeys],
            settleTargets: (scanResult?.items ?? []).flatMap(item => {
              if (!selectedKeys.has(item.key)) return []
              const { disposition } = resolveSessionSettleDisposition(item, activePolicy, rowOverrides, policyNowMs)
              return disposition === 'settled' ? [{ key: item.key }]
                : item.status === 'appendable' ? [{ key: item.key, active: true }] : []
            }),
          }),
        })
        const data = (await resp.json()) as ImportBatchResult & { ok?: boolean; error?: string; settledCount?: number }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setImportResult(data)

        // D2: Apply global policy + per-row overrides to BOTH newly imported AND appended sessions,
        // preserving historical lastActivityAt ISO timestamps and unsettling appended active sessions.
        const plan = buildPostImportSettlementPlan(
          data.results,
          scanResult?.items ?? [],
          activePolicy,
          rowOverrides,
          policyNowMs,
          Date.now(),
        )
        setActiveImportedCount(plan.keptActiveCount)
        setSettledCount(data.settledCount ?? 0)
        setScanResult(prev => {
          if (prev !== scanResult || !prev) return prev
          const projected = projectImportResult(prev, data)
          const remaining = [...selectedKeys].filter((k) => !data.results.some((r) => r.key === k && r.action !== 'failed'))
          setCachedClientScan({
            cacheKey: buildClientScanCacheKey(customDir, savedDirs, fixedDrives),
            ...(projected.scanId ? { scanId: projected.scanId } : {}),
            customDir,
            scanResult: projected,
            selectedKeys: remaining,
            policyNowMs,
            cachedAt: Date.now(),
          })
          return projected
        })
        setSelectedKeys(prev => {
          const next = new Set(prev)
          for (const r of data.results) if (r.action !== 'failed') next.delete(r.key)
          return next
        })

        // Immediately refresh DSH sessions & workspaces so imported groups appear without reload
        const sessionsSvc = safeGetService<SessionsRefreshLike>(ctx, 'sessions')
        const workspacesSvc = safeGetService<WorkspacesRefreshLike>(ctx, 'workspaces')
        await Promise.allSettled([
          typeof sessionsSvc?.refresh === 'function' ? sessionsSvc.refresh() : Promise.resolve(),
          typeof workspacesSvc?.refresh === 'function' ? workspacesSvc.refresh() : Promise.resolve(),
        ])

      } catch (err) {
        setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setImporting(false)
      }
    }

    const allItems = scanResult?.items ?? []
    const visibleItems = React.useMemo(
      () => (sourceFilter === 'all' ? allItems : allItems.filter((it) => it.source === sourceFilter)),
      [allItems, sourceFilter],
    )

    const selectedSet = selectedKeys
    const toggleKey = React.useMemo(() => (key: string) => {
      setSelectedKeys(prev => {
        const next = new Set(prev)
        if (!next.delete(key)) next.add(key)
        return next
      })
    }, [])

    const toggleGroupKeys = (keys: readonly string[], checked: boolean) => {
      setSelectedKeys((prev) => {
        const set = new Set(prev)
        for (const k of keys) {
          if (checked) set.add(k)
          else set.delete(k)
        }
        return set
      })
    }

    const groupedItems = React.useMemo(() => {
      const map = new Map<string, { label: string; items: ScannedSessionItem[] }>()
      for (const item of visibleItems) {
        const gKey = projectGroupKeyOf(item)
        const existing = map.get(gKey)
        if (existing) {
          existing.items.push(item)
        } else {
          const label =
            item.workspace?.workspaceTitle
            ?? item.workspace?.projectLabel
            ?? t(locale, 'workspace.ungrouped')
          map.set(gKey, { label, items: [item] })
        }
      }
      return [...map.entries()]
    }, [visibleItems, locale])

    const selectedStats = React.useMemo(
      () => computeSettleSelectionSummary(allItems, selectedSet, activePolicy, rowOverrides, policyNowMs),
      [allItems, selectedSet, activePolicy, rowOverrides, policyNowMs],
    )

    const toggleDisposition = React.useMemo(() => (key: string, decision: ReturnType<typeof resolveSessionSettleDisposition>) => {
      setRowOverrides(prev => toggleRowSettleOverride(prev, key, decision.defaultDisposition, decision.disposition))
    }, [])

    const handleCustomDaysChange = (raw: string) => {
      clearTimeout(daysTimer.current)
      const parsed = parseCustomSettleDays(raw)
      if (!parsed.ok) {
        setCustomDaysInput(raw)
        setDaysPending(false)
        return
      }
      setDaysPending(true)
      daysTimer.current = setTimeout(() => {
        setCustomDaysInput(raw)
        setCustomDaysValue(parsed.days)
        setDaysPending(false)
      }, 180)
    }

    const Row = React.useMemo(() => React.memo ? React.memo(SessionRow) : SessionRow, [])
    const renderRow = (item: ScannedSessionItem) => React.createElement(Row, {
      key: item.key, item, checked: selectedSet.has(item.key), locale, policyNowMs, activePolicy,
      override: rowOverrides[item.key], toggleKey, toggleDisposition,
    })
    const more = (key: string, count: number, page: number) => {
      const limit = limits[key] ?? page
      if (limit >= count) return null
      const expand = (size: number) => setLimits(prev => ({ ...prev, [key]: size }))
      return React.createElement('div', { className: 'dsh-si-toolbar' },
        React.createElement('button', { type: 'button', className: 'dsh-si-btn', onClick: () => expand(limit + page) },
          t(locale, 'actions.more') + ' (' + limit + '/' + count + ')'),
        React.createElement('button', { type: 'button', className: 'dsh-si-btn', onClick: () => expand(count) },
          t(locale, 'actions.expand')),
      )
    }

    const renderSkillsTab = () => {
      const items = skillScanResult?.items ?? []
      const selectedSetSkills = new Set(selectedSkillIds)
      const toggleSkillId = (id: string) => {
        setSelectedSkillIds((prev) => (prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id]))
      }
      const newCount = items.filter((i) => i.status === 'new').length
      const conflictCount = items.filter((i) => i.status === 'conflict').length
      const nativeCount = items.filter((i) => i.status === 'already_loaded').length
      const invalidCount = items.filter((i) => i.status === 'invalid').length

      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '12px' }, 'data-import-tab-panel': 'skills' },
        React.createElement(
          'div',
          { className: 'dsh-si-toolbar' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-si-btn dsh-si-btn-primary',
              disabled: skillScanning,
              onClick: () => void runSkillsScan(''),
            },
            skillScanning ? t(locale, 'actions.scanning') : t(locale, 'skills.scanAll'),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-si-btn',
              disabled: skillImporting || selectedSkillIds.length === 0,
              onClick: () => void handleSkillsImport(),
            },
            skillImporting
              ? t(locale, 'actions.importing')
              : t(locale, 'skills.importSelected', { count: selectedSkillIds.length }),
          ),
        ),
        skillScanResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner' },
              t(locale, 'skills.summary', {
                total: items.length,
                newCount,
                conflictCount,
                nativeCount,
                invalidCount,
              }),
            )
          : null,
        skillImportResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner' },
              t(locale, 'skills.resultSummary', {
                imported: skillImportResult.summary.imported,
                overwritten: skillImportResult.summary.overwritten,
                renamed: skillImportResult.summary.renamed,
                skipped: skillImportResult.summary.skipped,
                failed: skillImportResult.summary.failed,
              }),
            )
          : null,
        items.length === 0
          ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'skills.empty'))
          : React.createElement(
              'div',
              { className: 'dsh-si-group-box' },
              React.createElement(
                'table',
                { className: 'dsh-si-table' },
                React.createElement(
                  'thead',
                  null,
                  React.createElement(
                    'tr',
                    null,
                    React.createElement('th', null, t(locale, 'table.select')),
                    React.createElement('th', null, t(locale, 'skills.table.name')),
                    React.createElement('th', null, t(locale, 'skills.table.source')),
                    React.createElement('th', null, t(locale, 'skills.table.desc')),
                    React.createElement('th', null, t(locale, 'skills.table.status')),
                  ),
                ),
                React.createElement(
                  'tbody',
                  null,
                  ...items.map((item: ScannedSkillItem) => {
                    const selectable = item.status === 'new' || item.status === 'conflict'
                    const checked = selectedSetSkills.has(item.itemId)
                    const statusKey = `skills.status.${item.status}` as SessionImportLocaleKey
                    return React.createElement(
                      'tr',
                      { key: item.itemId, className: !selectable ? 'dsh-si-row-imported' : undefined },
                      React.createElement(
                        'td',
                        null,
                        React.createElement('input', {
                          type: 'checkbox',
                          checked,
                          disabled: !selectable,
                          onChange: () => toggleSkillId(item.itemId),
                        }),
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement('div', { style: { fontWeight: 550 } }, item.targetName),
                        React.createElement('div', { className: 'dsh-si-code' }, item.sourceDir),
                      ),
                      React.createElement('td', null, t(locale, mcpSourceLabelKey(item.source))),
                      React.createElement(
                        'td',
                        null,
                        React.createElement('div', null, item.description || item.invalidReason || ''),
                        item.migratedKeys.length > 0
                          ? React.createElement(
                              'div',
                              { className: 'dsh-si-code', style: { marginTop: '3px' } },
                              t(locale, 'skills.migratedHint', { keys: item.migratedKeys.join(', ') }),
                            )
                          : null,
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                          React.createElement(
                            'span',
                            {
                              className: 'dsh-si-badge',
                              'data-tone':
                                item.status === 'new'
                                  ? 'matched'
                                  : item.status === 'conflict'
                                    ? 'missing'
                                    : item.status === 'already_loaded'
                                      ? 'create'
                                      : 'nocwd',
                            },
                            t(locale, statusKey),
                          ),
                          item.status === 'conflict'
                            ? React.createElement(
                                'select',
                                {
                                  className: 'dsh-si-select',
                                  value: skillConflictActions[item.itemId] ?? 'skip',
                                  onChange: (e: Event) => {
                                    const nextVal = (e.target as HTMLSelectElement).value as SkillConflictAction
                                    setSkillConflictActions((prev) => ({ ...prev, [item.itemId]: nextVal }))
                                  },
                                },
                                React.createElement('option', { value: 'skip' }, t(locale, 'skills.conflict.skip')),
                                React.createElement('option', { value: 'overwrite' }, t(locale, 'skills.conflict.overwrite')),
                                React.createElement('option', { value: 'rename' }, t(locale, 'skills.conflict.rename')),
                              )
                            : null,
                        ),
                      ),
                    )
                  }),
                ),
              ),
            ),
      )
    }

    const renderMcpTab = () => {
      const items = mcpScanResult?.items ?? []
      const selectedSetMcp = new Set(selectedMcpIds)
      const toggleMcpId = (id: string) => {
        setSelectedMcpIds((prev) => (prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id]))
      }
      const readyCount = items.filter((i) => i.status === 'new' && !i.legacySse).length
      const conflictCount = items.filter((i) => i.status === 'conflict' || i.status === 'reserved').length
      const blockedCount = items.filter((i) => i.status === 'blocked').length

      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '12px' }, 'data-import-tab-panel': 'mcp' },
        React.createElement(
          'div',
          { className: 'dsh-si-toolbar' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-si-btn dsh-si-btn-primary',
              disabled: mcpScanning,
              onClick: () => void runMcpScan(''),
            },
            mcpScanning ? t(locale, 'actions.scanning') : t(locale, 'mcp.scanAll'),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-si-btn',
              disabled: mcpImporting || selectedMcpIds.length === 0,
              onClick: () => void handleMcpImport(),
            },
            mcpImporting
              ? t(locale, 'actions.importing')
              : t(locale, 'mcp.importSelected', { count: selectedMcpIds.length }),
          ),
        ),
        React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'mcp.stdioNotice')),
        probeBanner
          ? React.createElement('div', { className: 'dsh-si-banner' }, probeBanner)
          : null,
        mcpScanResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner' },
              t(locale, 'mcp.summary', {
                total: items.length,
                readyCount,
                conflictCount,
                blockedCount,
              }),
            )
          : null,
        mcpImportResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner' },
              React.createElement(
                'div',
                null,
                t(locale, 'mcp.resultSummary', {
                  imported: mcpImportResult.summary.imported,
                  overwritten: mcpImportResult.summary.overwritten,
                  renamed: mcpImportResult.summary.renamed,
                  skipped: mcpImportResult.summary.skipped,
                  failed: mcpImportResult.summary.failed,
                }),
              ),
              React.createElement(
                'div',
                { className: 'dsh-si-chip-row', style: { marginTop: '6px' } },
                ...mcpImportResult.results
                  .filter((r) => r.action === 'imported' || r.action === 'overwritten' || r.action === 'renamed')
                  .map((r) =>
                    React.createElement(
                      'button',
                      {
                        key: `${r.itemId}-${r.targetName}`,
                        type: 'button',
                        className: 'dsh-si-btn',
                        disabled: probingServer === r.targetName,
                        onClick: () => void handleMcpProbeAndEnable(r.targetName),
                      },
                      probingServer === r.targetName
                        ? t(locale, 'mcp.probing')
                        : `${t(locale, 'mcp.probeAndEnable')}: ${r.targetName}`,
                    ),
                  ),
              ),
            )
          : null,
        items.length === 0
          ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'mcp.empty'))
          : React.createElement(
              'div',
              { className: 'dsh-si-group-box' },
              React.createElement(
                'table',
                { className: 'dsh-si-table' },
                React.createElement(
                  'thead',
                  null,
                  React.createElement(
                    'tr',
                    null,
                    React.createElement('th', null, t(locale, 'table.select')),
                    React.createElement('th', null, t(locale, 'mcp.table.name')),
                    React.createElement('th', null, t(locale, 'mcp.table.source')),
                    React.createElement('th', null, t(locale, 'mcp.table.preview')),
                    React.createElement('th', null, t(locale, 'mcp.table.status')),
                  ),
                ),
                React.createElement(
                  'tbody',
                  null,
                  ...items.map((item: ScannedMcpItem) => {
                    const selectable = item.status !== 'blocked' && (!item.legacySse || Boolean(mcpLegacySseOptIn[item.itemId]))
                    const checked = selectedSetMcp.has(item.itemId)
                    const statusKey = `mcp.status.${item.status}` as SessionImportLocaleKey
                    const previewLine = item.transport === 'stdio'
                      ? [item.preview.command ?? '', ...(item.preview.args ?? [])].filter(Boolean).join(' ')
                      : (item.preview.url ?? '')
                    return React.createElement(
                      'tr',
                      { key: item.itemId, className: item.status === 'blocked' ? 'dsh-si-row-imported' : undefined },
                      React.createElement(
                        'td',
                        null,
                        React.createElement('input', {
                          type: 'checkbox',
                          checked,
                          disabled: !selectable,
                          onChange: () => toggleMcpId(item.itemId),
                        }),
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement('div', { style: { fontWeight: 550 } }, item.targetName),
                        React.createElement('div', { className: 'dsh-si-code' }, item.sourceFile),
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement('div', null, t(locale, mcpSourceLabelKey(item.source))),
                        React.createElement(
                          'span',
                          { className: 'dsh-si-badge', 'data-tone': item.legacySse ? 'missing' : 'create' },
                          item.transport,
                        ),
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement('div', { className: 'dsh-si-code' }, previewLine),
                        item.credentialRefs.length > 0
                          ? React.createElement(
                              'div',
                              { className: 'dsh-si-code', style: { marginTop: '3px' } },
                              t(locale, 'mcp.credRefs', { refs: item.credentialRefs.join(', ') }),
                            )
                          : null,
                        item.missingEnvVars.length > 0
                          ? React.createElement(
                              'div',
                              { style: { color: '#d97706', fontSize: '11px', marginTop: '3px' } },
                              t(locale, 'mcp.missingEnv', { vars: item.missingEnvVars.join(', ') }),
                            )
                          : null,
                        item.unsupportedTemplates.length > 0
                          ? React.createElement(
                              'div',
                              { style: { color: '#d97706', fontSize: '11px', marginTop: '3px' } },
                              t(locale, 'mcp.unsupportedTpl', { tokens: item.unsupportedTemplates.join(', ') }),
                            )
                          : null,
                      ),
                      React.createElement(
                        'td',
                        null,
                        React.createElement(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                          React.createElement(
                            'span',
                            {
                              className: 'dsh-si-badge',
                              'data-tone':
                                item.status === 'new'
                                  ? 'matched'
                                  : item.status === 'blocked'
                                    ? 'nocwd'
                                    : 'missing',
                            },
                            t(locale, statusKey),
                          ),
                          item.legacySse
                            ? React.createElement(
                                'div',
                                { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                                React.createElement(
                                  'span',
                                  { className: 'dsh-si-badge', 'data-tone': 'missing' },
                                  t(locale, 'mcp.legacySseBadge'),
                                ),
                                React.createElement(
                                  'label',
                                  { className: 'dsh-si-check-label', style: { fontSize: '11px' } },
                                  React.createElement('input', {
                                    type: 'checkbox',
                                    checked: Boolean(mcpLegacySseOptIn[item.itemId]),
                                    onChange: (e: Event) => {
                                      const on = (e.target as HTMLInputElement).checked
                                      setMcpLegacySseOptIn((prev) => ({ ...prev, [item.itemId]: on }))
                                      if (!on) {
                                        setSelectedMcpIds((prev) => prev.filter((k) => k !== item.itemId))
                                      }
                                    },
                                  }),
                                  React.createElement('span', null, t(locale, 'mcp.legacySseOptIn')),
                                ),
                              )
                            : null,
                          item.status === 'conflict' || item.status === 'reserved'
                            ? React.createElement(
                                'select',
                                {
                                  className: 'dsh-si-select',
                                  value: mcpConflictActions[item.itemId] ?? (item.status === 'reserved' ? 'rename' : 'skip'),
                                  onChange: (e: Event) => {
                                    const nextVal = (e.target as HTMLSelectElement).value as McpConflictAction
                                    setMcpConflictActions((prev) => ({ ...prev, [item.itemId]: nextVal }))
                                  },
                                },
                                React.createElement('option', { value: 'skip' }, t(locale, 'skills.conflict.skip')),
                                item.status === 'conflict'
                                  ? React.createElement('option', { value: 'overwrite' }, t(locale, 'skills.conflict.overwrite'))
                                  : null,
                                React.createElement('option', { value: 'rename' }, t(locale, 'skills.conflict.rename')),
                              )
                            : null,
                        ),
                      ),
                    )
                  }),
                ),
              ),
            ),
      )
    }

    return React.createElement(
      'div',
      { className: 'dsh-si-wrap', 'data-session-import-settings': 'true' },
      React.createElement(
        'div',
        null,
        React.createElement('h3', { className: 'dsh-si-title' }, t(locale, 'panel.title')),
        React.createElement('p', { className: 'dsh-si-sub' }, t(locale, 'panel.subtitle')),
      ),

      // 3-Tab Switcher: Sessions / Skills / MCP
      React.createElement(
        'div',
        { className: 'dsh-si-main-tabs', role: 'tablist' },
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-active': activeTab === 'sessions' ? 'true' : undefined,
            onClick: () => setActiveTab('sessions'),
          },
          t(locale, 'tabs.sessions'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-active': activeTab === 'skills' ? 'true' : undefined,
            onClick: () => setActiveTab('skills'),
          },
          t(locale, 'tabs.skills'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-active': activeTab === 'mcp' ? 'true' : undefined,
            onClick: () => setActiveTab('mcp'),
          },
          t(locale, 'tabs.mcp'),
        ),
      ),

      errorMsg
        ? React.createElement('div', { className: 'dsh-si-banner dsh-si-banner-err', role: 'alert' }, errorMsg)
        : null,

      activeTab === 'skills'
        ? renderSkillsTab()
        : activeTab === 'mcp'
          ? renderMcpTab()
          : React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-import-tab-panel': 'sessions' },
              // Primary actions
              React.createElement(
                'div',
                { className: 'dsh-si-toolbar' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-primary',
                    disabled: scanning || importing,
                    onClick: () => void runScan(''),
                  },
                  scanning ? t(locale, 'actions.scanning') : t(locale, 'actions.scanAll'),
                ),
                scanning
                  ? React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-si-btn',
                        onClick: cancelCurrentScan,
                      },
                      t(locale, 'actions.cancelScan'),
                    )
                  : null,
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn',
                    disabled: visibleItems.length === 0,
                    onClick: () =>
                      setSelectedKeys(new Set(
                        visibleItems.filter((it) => it.status !== 'imported').map((it) => it.key),
                      )),
                  },
                  t(locale, 'actions.selectActionable'),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn',
                    disabled: selectedKeys.size === 0,
                    onClick: () => setSelectedKeys(new Set()),
                  },
                  t(locale, 'actions.clearSelection'),
                ),
              ),

              // Custom directory picker
              scanning && scanProgress
                ? React.createElement(
                    'div',
                    { className: 'dsh-si-banner', 'data-scan-phase': scanProgress.phase },
                    formatScanProgressLabel(locale, scanProgress),
                  )
                : null,
              React.createElement(
                'div',
                {
                  className: 'dsh-si-custom-row',
                  'data-can-pick-directory': canPickDirectory ? 'true' : 'false',
                },
                React.createElement(DirectoryInput, {
                  key: pickerRevision, initial: customDir, locale, pick: handlePickDir, disabled: scanning || importing,
                  scan: (dir: string) => { setCustomDir(dir); void runScan(dir) },
                }),
              ),
              bridgeNotice
                ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'customDir.fallbackNotice'))
                : null,

              // Saved directories chips
              savedDirs.length > 0
                ? React.createElement(
                    'div',
                    { className: 'dsh-si-banner' },
                    React.createElement(
                      'div',
                      { style: { fontWeight: 550, marginBottom: '6px' } },
                      t(locale, 'savedDirs.heading', { count: savedDirs.length }),
                    ),
                    React.createElement(
                      'div',
                      { className: 'dsh-si-chip-row' },
                      ...savedDirs.map((dir) =>
                        React.createElement(
                          'span',
                          { key: dir.path, className: 'dsh-si-chip', style: { opacity: dir.enabled ? 1 : 0.55 } },
                          React.createElement('span', { className: 'dsh-si-code' }, dir.label ? `${dir.label}: ${dir.path}` : dir.path),
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              onClick: () => void mutateSavedDir('toggle', dir.path, !dir.enabled),
                            },
                            dir.enabled ? t(locale, 'savedDirs.disable') : t(locale, 'savedDirs.enable'),
                          ),
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              onClick: () => void mutateSavedDir('remove', dir.path),
                            },
                            t(locale, 'savedDirs.remove'),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,

              // Scan / truncated / discovered / import banners
              scanResult?.truncated
                ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'warnings.truncated'))
                : null,
              scanResult && scanResult.discoveredRoots && scanResult.discoveredRoots.some((r) => r.layer === 'L4' || r.layer === 'L3')
                ? React.createElement(
                    'div',
                    { className: 'dsh-si-banner' },
                    React.createElement(
                      'div',
                      { style: { fontWeight: 550, marginBottom: '4px' } },
                      t(locale, 'savedDirs.discoveredHeading', {
                        count: scanResult.discoveredRoots.filter((r) => r.layer === 'L4' || r.layer === 'L3').length,
                      }),
                    ),
                    React.createElement(
                      'div',
                      { className: 'dsh-si-chip-row' },
                      ...scanResult.discoveredRoots
                        .filter((r) => r.layer === 'L4' || r.layer === 'L3')
                        .map((r) =>
                          React.createElement(
                            'span',
                            { key: `${r.source}:${r.path}`, className: 'dsh-si-chip' },
                            React.createElement('span', { className: 'dsh-si-code' }, `[${r.layer}] ${r.path}`),
                          ),
                        ),
                    ),
                  )
                : null,
              scanResult
                ? React.createElement(
                    'div',
                    { className: 'dsh-si-banner' },
                    t(locale, 'stats.summary', {
                      total: scanResult.items.length,
                      newCount: scanResult.countsByStatus.new,
                      appendableCount: scanResult.countsByStatus.appendable,
                      importedCount: scanResult.countsByStatus.imported,
                    }),
                  )
                : null,
              importResult
                ? React.createElement(
                    'div',
                    { className: 'dsh-si-banner' },
                    React.createElement(
                      'div',
                      null,
                      t(locale, 'result.summary', {
                        imported: importResult.summary.imported,
                        appended: importResult.summary.appended,
                        skipped: importResult.summary.skipped,
                        failed: importResult.summary.failed,
                      }),
                    ),
                    React.createElement(
                      'div',
                      { style: { marginTop: '3px', color: 'var(--dsw-alias-label-secondary)' } },
                      settledCount > 0 || activeImportedCount > 0
                        ? t(locale, 'result.settledSummary', {
                            activeCount: activeImportedCount,
                            settledCount,
                          })
                        : t(locale, 'result.refreshedHint'),
                    ),
                  )
                : null,

              // Post-Import Placement Policy Bar (#9, D2)
              React.createElement(
                'div',
                { className: 'dsh-si-policy-bar', 'data-settle-policy-bar': 'true' },
                React.createElement(
                  'div',
                  { className: 'dsh-si-policy-top' },
                  React.createElement('span', { className: 'dsh-si-policy-title' }, t(locale, 'policy.title')),
                  React.createElement(
                    'span',
                    {
                      className: 'dsh-si-policy-stats',
                      'data-settle-policy-stats': 'true',
                      'data-invalid': hasInvalidCustomDays ? 'true' : undefined,
                      style: hasInvalidCustomDays ? { color: '#dc2626', fontWeight: 550 } : undefined,
                    },
                    hasInvalidCustomDays
                      ? t(locale, 'policy.customInvalid')
                      : t(locale, 'policy.stats', {
                          activeCount: selectedStats.activeCount,
                          settledCount: selectedStats.settledCount,
                        }),
                  ),
                ),
                React.createElement(
                  'div',
                  { className: 'dsh-si-policy-controls' },
                  React.createElement(
                    'div',
                    { className: 'dsh-si-pill-row' },
                    ...SETTLE_PRESET_OPTIONS.map((preset) =>
                      React.createElement(
                        'button',
                        {
                          key: preset,
                          type: 'button',
                          className: 'dsh-si-pill',
                          'data-settle-preset': preset,
                          'data-active': settlePreset === preset ? 'true' : undefined,
                          onClick: () => setSettlePreset(preset),
                        },
                        t(locale, `policy.preset.${preset}` as SessionImportLocaleKey),
                      ),
                    ),
                  ),
                  settlePreset === 'custom'
                    ? React.createElement(
                        'label',
                        { className: 'dsh-si-policy-custom' },
                        React.createElement(DaysInput, { initial: customDaysInput, locale, onValue: handleCustomDaysChange }),
                        React.createElement('span', null, t(locale, 'policy.customUnit')),
                      )
                    : null,
                ),
                React.createElement(
                  'div',
                  { className: 'dsh-si-policy-meta' },
                  React.createElement(
                    'span',
                    { style: hasInvalidCustomDays ? { color: '#dc2626' } : undefined },
                    hasInvalidCustomDays
                      ? t(locale, 'policy.customInvalid')
                      : activePolicy.mode === 'all-active'
                        ? t(locale, 'policy.hintAllActive')
                        : activePolicy.mode === 'all-settled'
                          ? t(locale, 'policy.hintAllSettled')
                          : t(locale, 'policy.hintRecent', { days: activePolicy.days }),
                  ),
                  selectedStats.overrideCount > 0
                    ? React.createElement(
                        'span',
                        { className: 'dsh-si-override-chip', 'data-settle-override-summary': 'true' },
                        React.createElement(
                          'span',
                          null,
                          t(locale, 'policy.overridesNotice', { count: selectedStats.overrideCount }),
                        ),
                        React.createElement('span', null, '·'),
                        React.createElement(
                          'button',
                          {
                            type: 'button',
                            'data-settle-reset-overrides': 'true',
                            onClick: () => setRowOverrides({}),
                          },
                          t(locale, 'policy.resetOverrides'),
                        ),
                      )
                    : null,
                ),
              ),

              // Source filter tabs + Grouped/Flat view switcher
              React.createElement(
                'div',
                { className: 'dsh-si-tabs' },
                React.createElement(
                  'div',
                  { className: 'dsh-si-pill-row' },
                  ...SOURCE_OPTIONS.map((src) => {
                    const count =
                      src === 'all'
                        ? allItems.length
                        : (scanResult?.countsBySource?.[src] ?? 0)
                    return React.createElement(
                      'button',
                      {
                        key: src,
                        type: 'button',
                        className: 'dsh-si-pill',
                        'data-active': sourceFilter === src ? 'true' : undefined,
                        onClick: () => setSourceFilter(src),
                      },
                      `${t(locale, sourceLabelKey(src))} (${count})`,
                    )
                  }),
                ),
                React.createElement(
                  'div',
                  { className: 'dsh-si-seg' },
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      'data-active': viewMode === 'grouped' ? 'true' : undefined,
                      onClick: () => setViewMode('grouped'),
                    },
                    t(locale, 'actions.viewGrouped'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      'data-active': viewMode === 'flat' ? 'true' : undefined,
                      onClick: () => setViewMode('flat'),
                    },
                    t(locale, 'actions.viewFlat'),
                  ),
                ),
              ),

              // Sessions table (grouped with tri-state checkbox OR flat)
              visibleItems.length === 0
                ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'table.empty'))
                : viewMode === 'grouped'
                  ? React.createElement(
                      'div',
                      null,
                      ...groupedItems.map(([gKey, group]) => {
                        const actionableKeys = group.items
                          .filter((it) => it.status !== 'imported')
                          .map((it) => it.key)
                        const selectedInGroup = actionableKeys.filter((k) => selectedSet.has(k)).length
                        const allChecked = actionableKeys.length > 0 && selectedInGroup === actionableKeys.length
                        const indeterminate = selectedInGroup > 0 && selectedInGroup < actionableKeys.length
                        return React.createElement(
                          'div',
                          { key: gKey, className: 'dsh-si-group-box' },
                          React.createElement(
                            'div',
                            { className: 'dsh-si-group-head' },
                            React.createElement(
                              'label',
                              { className: 'dsh-si-check-label' },
                              React.createElement(GroupCheckbox, {
                                type: 'checkbox',
                                checked: allChecked,
                                disabled: actionableKeys.length === 0,
                                indeterminate,
                                onChange: () => toggleGroupKeys(actionableKeys, !allChecked),
                              }),
                              React.createElement('span', null, group.label),
                            ),
                            React.createElement(
                              'span',
                              { style: { fontVariantNumeric: 'tabular-nums', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
                              `${selectedInGroup}/${group.items.length}`,
                            ),
                          ),
                          React.createElement(
                            'table',
                            { className: 'dsh-si-table' },
                            React.createElement(
                              'thead',
                              null,
                              React.createElement(
                                'tr',
                                null,
                                React.createElement('th', null, t(locale, 'table.select')),
                                React.createElement('th', null, t(locale, 'table.source')),
                                React.createElement('th', null, t(locale, 'table.project')),
                                React.createElement('th', null, t(locale, 'table.title')),
                                React.createElement('th', null, t(locale, 'table.lastActivity')),
                                React.createElement('th', null, t(locale, 'table.destination')),
                                React.createElement('th', null, t(locale, 'table.messages')),
                                React.createElement('th', null, t(locale, 'table.status')),
                              ),
                            ),
                            React.createElement('tbody', null, ...group.items.slice(0, limits[gKey] ?? 20).map(renderRow)),
                          ),
                          more(gKey, group.items.length, 20),
                        )
                      }),
                    )
                  : React.createElement(
                      'div',
                      { className: 'dsh-si-group-box' },
                      React.createElement(
                        'table',
                        { className: 'dsh-si-table' },
                        React.createElement(
                          'thead',
                          null,
                          React.createElement(
                            'tr',
                            null,
                            React.createElement('th', null, t(locale, 'table.select')),
                            React.createElement('th', null, t(locale, 'table.source')),
                            React.createElement('th', null, t(locale, 'table.project')),
                            React.createElement('th', null, t(locale, 'table.title')),
                            React.createElement('th', null, t(locale, 'table.lastActivity')),
                            React.createElement('th', null, t(locale, 'table.destination')),
                            React.createElement('th', null, t(locale, 'table.messages')),
                            React.createElement('th', null, t(locale, 'table.status')),
                          ),
                        ),
                        React.createElement('tbody', null, ...visibleItems.slice(0, limits.flat ?? 50).map(renderRow)),
                      ),
                      more('flat', visibleItems.length, 50),
                    ),

              // Warnings disclosure
              scanResult && scanResult.warnings.length > 0
                ? React.createElement(
                    'details',
                    { className: 'dsh-si-banner' },
                    React.createElement(
                      'summary',
                      { style: { cursor: 'pointer', fontWeight: 550 } },
                      t(locale, 'warnings.heading', { count: scanResult.warnings.length }),
                    ),
                    React.createElement(
                      'ul',
                      { style: { margin: '6px 0 0 0', paddingLeft: '16px' } },
                      ...scanResult.warnings.map((w, idx) =>
                        React.createElement(
                          'li',
                          { key: `${w.source}-${idx}` },
                          `[${w.source}] ${w.path ? `${w.path}: ` : ''}${w.message}`,
                        ),
                      ),
                    ),
                  )
                : null,

              // Sticky bottom summary & import action bar
              React.createElement(
                'div',
                { className: 'dsh-si-sticky-bar' },
                React.createElement(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                  React.createElement(
                    'span',
                    {
                      style: {
                        fontSize: '12px',
                        fontWeight: 550,
                        fontVariantNumeric: 'tabular-nums',
                        ...(hasInvalidCustomDays ? { color: '#dc2626' } : {}),
                      },
                      'data-sticky-settle-summary': 'true',
                      'data-invalid': hasInvalidCustomDays ? 'true' : undefined,
                    },
                    hasInvalidCustomDays
                      ? t(locale, 'policy.customInvalid')
                      : t(locale, 'sticky.selectionSummaryV2', {
                          count: selectedStats.total,
                          activeCount: selectedStats.activeCount,
                          settledCount: selectedStats.settledCount,
                        }),
                  ),
                  React.createElement(
                    'span',
                    { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
                    t(locale, 'sticky.selectionSummary', {
                      count: selectedStats.total,
                      newCount: selectedStats.newCount,
                      appendableCount: selectedStats.appendableCount,
                    }),
                  ),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-primary',
                    'data-import-submit': 'true',
                    'data-invalid-custom-days': hasInvalidCustomDays ? 'true' : undefined,
                    disabled: scanning || awaitingPolicy || !canExecuteSessionImport({
                      importing,
                      selectedCount: selectedStats.total,
                      settlePreset,
                      customDaysInput,
                    }),
                    onClick: () => void handleImport(),
                  },
                  importing
                    ? t(locale, 'actions.importing')
                    : t(locale, 'actions.importSelected', { count: selectedStats.total }),
                ),
              ),
            ),
    )
  }
}

export function apply(ctx: ClientPluginContext): void {
  const bridge = new DesktopShellBridge()

  const registerLocales = () => {
    const cleanups: Array<() => void> = []
    if (ctx.locale && typeof ctx.locale.register === 'function') {
      const cZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...SESSION_IMPORT_MESSAGES.zh })
      const cEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...SESSION_IMPORT_MESSAGES.en })
      if (typeof cZh === 'function') cleanups.push(cZh)
      if (typeof cEn === 'function') cleanups.push(cEn)
    } else if (ctx.locale && typeof ctx.locale.registerNamespace === 'function') {
      const c = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
        zh: { ...SESSION_IMPORT_MESSAGES.zh },
        en: { ...SESSION_IMPORT_MESSAGES.en },
      })
      if (typeof c === 'function') cleanups.push(c)
    }
    return () => {
      for (const fn of cleanups) fn()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-session-import:locales')
  } else {
    registerLocales()
  }

  const slots = ctx.slots
  if (!slots) return
  const InnerPanel = createSessionImportSettingsSection(ctx, bridge)
  const Panel = function SessionImportSafeSettingsSection(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const Boundary = getImportSectionErrorBoundary(React)
    return React.createElement(Boundary, {
      locale,
      renderChild: (resetKey: number) => React.createElement(InnerPanel, { key: resetKey }),
    })
  }

  // Only settings.section + settings.section.icon (NO sidebar.footer.action)
  slots.inject('settings.section', () =>
    slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_PANEL_ID,
        order: 210,
        label: () => t(detectActiveLocale(ctx.locale), 'panel.title'),
      },
      Panel,
    ),
  )

  slots.inject('settings.section.icon', () =>
    slots.register(
      {
        name: 'settings.section.icon',
        id: SETTINGS_PANEL_ID,
      },
      ImportSectionIcon,
    ),
  )
}

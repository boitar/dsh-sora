/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-session-import` (v3).
 *
 * - Registered exclusively in `settings.section` (`id: 'dsh-sora-session-import'`,
 *   `order: 210`) + `settings.section.icon` (`id: 'dsh-sora-session-import'`).
 * - Three-stage flow ("Sources -> Policy -> Results") across Sessions, Skills, and MCP:
 *   - Shared Sources list with 7 built-in read-only sources, persisted custom sources
 *     from `$DSH_HOME/import.json` (`自定义` badge + Undo removal), and last-row
 *     three-state in-place custom path adder (directory + MCP `.json` single file,
 *     native Go bridge pickers, and real-time inline validation).
 *   - Two side-by-side policy segments with live placement preview and per-row override.
 *   - Result-driven rendering (zero clutter before scan), streaming scan progress +
 *     cancel + monotonic `scanSeq` epoch protection, `×n` cross-source duplicate merge
 *     disclosure for Skills/MCP, and default conflict-skip protection.
 *   - VDI guardrails: zero spinning animations, zero wide blurred shadows, flat
 *     continuous surfaces, `html[data-motion="off"]` full compliance, SSR safe.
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
import type {
  ConflictPolicyPreference,
  CustomSourceEntry,
  CustomSourceKind,
  ImportUserPreferences,
  SavedDirEntry,
} from '../core/saved-dirs.ts'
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
import {
  DesktopShellBridge,
  PICK_FILE_PURPOSE_MCP_JSON,
  type PickDirectoryOutcome,
} from './bridge.ts'
import {
  resolveLocale,
  SESSION_IMPORT_MESSAGES,
  t,
  type SessionImportLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export { DesktopShellBridge, PICK_FILE_PURPOSE_MCP_JSON } from './bridge.ts'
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
 * Pure 4-state reducer for `DesktopShellBridge.pickDirectory()` / `pickFile()` outcomes.
 * Guarantees non-string or object values can NEVER leak into path inputs.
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

export type ClientPathValidationResult =
  | { readonly valid: true; readonly normalized: string; readonly isNetworkPath: boolean }
  | { readonly valid: false; readonly errorKey: SessionImportLocaleKey }

const CLIENT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const CLIENT_INVALID_UNC_CHARS_RE = /[<>:"|?*]/

function normalizeClientPathKey(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Pure, browser-safe real-time inline path validator matching the host explicit-root
 * security boundary (allows local, Windows mapped drives, and valid UNC shares;
 * hard-rejects Win32 device namespaces `\\?\`/`\\.\`, control chars, traversal `..`,
 * bare drives, non-`.json` MCP files, and duplicates).
 */
export function validateCustomSourcePathClient(
  rawPath: string,
  kind: CustomSourceKind,
  existingSources: readonly CustomSourceEntry[] = [],
): ClientPathValidationResult {
  if (typeof rawPath !== 'string') {
    return { valid: false, errorKey: 'sources.validation.empty' }
  }
  if (CLIENT_CONTROL_CHARS_RE.test(rawPath)) {
    return { valid: false, errorKey: 'sources.validation.controlChars' }
  }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    return { valid: false, errorKey: 'sources.validation.empty' }
  }

  const normalizedSlashes = trimmed.replace(/\//g, '\\')
  if (/^\\\\[?.](?:\\|$)/.test(normalizedSlashes)) {
    return { valid: false, errorKey: 'sources.validation.devicePath' }
  }

  let isNetworkPath = false
  if (normalizedSlashes.startsWith('\\\\')) {
    const consistent = trimmed.startsWith('\\\\') || trimmed.startsWith('//')
    if (!consistent) {
      return { valid: false, errorKey: 'sources.validation.malformedUnc' }
    }
    const uncBody = normalizedSlashes.slice(2).replace(/\\+$/, '')
    const parts = uncBody.split('\\')
    const server = parts[0] ?? ''
    const share = parts[1] ?? ''
    if (
      parts.length < 2
      || !server
      || !share
      || server === '.'
      || server === '..'
      || server === '?'
      || share === '.'
      || share === '..'
      || CLIENT_INVALID_UNC_CHARS_RE.test(server)
      || CLIENT_INVALID_UNC_CHARS_RE.test(share)
    ) {
      return { valid: false, errorKey: 'sources.validation.incompleteUnc' }
    }
    for (let i = 2; i < parts.length; i += 1) {
      const seg = parts[i] ?? ''
      if (seg === '..') return { valid: false, errorKey: 'sources.validation.traversal' }
      if (seg && CLIENT_INVALID_UNC_CHARS_RE.test(seg)) {
        return { valid: false, errorKey: 'sources.validation.malformedUnc' }
      }
    }
    isNetworkPath = true
  } else {
    if (/^[A-Za-z]:(?!\\)/.test(normalizedSlashes)) {
      return { valid: false, errorKey: 'sources.validation.bareDrive' }
    }
    if (trimmed.split(/[/\\]/).includes('..')) {
      return { valid: false, errorKey: 'sources.validation.traversal' }
    }
  }

  if (kind === 'mcp-file' && !trimmed.toLowerCase().endsWith('.json')) {
    return { valid: false, errorKey: 'sources.validation.requireJson' }
  }

  const candidateKey = normalizeClientPathKey(trimmed)
  for (const s of existingSources) {
    if (s.kind !== kind) continue
    if (
      normalizeClientPathKey(s.displayPath) === candidateKey
      || normalizeClientPathKey(s.canonicalPath) === candidateKey
    ) {
      return { valid: false, errorKey: 'sources.validation.duplicate' }
    }
  }

  return { valid: true, normalized: trimmed, isNetworkPath }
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
                  { style: { fontFamily: 'monospace', fontSize: '12px', opacity: 0.9, marginBottom: '8px' } },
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

const BUILTIN_SESSION_SOURCES: readonly ImportSourceId[] = [
  'pi',
  'omp',
  'pi-desktop',
  'opencode',
  'claude-code',
  'codex',
  'dsh',
]

const BUILTIN_SKILL_SOURCES: readonly SkillSourceId[] = [
  'claude-code',
  'codex',
  'cursor',
  'opencode',
  'pi',
  'omp',
  'antigravity',
]

const BUILTIN_MCP_SOURCES: readonly McpSourceId[] = [
  'claude-code',
  'codex',
  'cursor',
  'opencode',
  'pi',
  'pi-desktop',
  'omp',
  'antigravity',
]

const SOURCE_OPTIONS: readonly (ImportSourceId | 'all')[] = [
  'all',
  ...BUILTIN_SESSION_SOURCES,
]

const CONFLICT_POLICY_OPTIONS: readonly ConflictPolicyPreference[] = ['skip', 'rename', 'overwrite']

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
  gap: 16px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  padding-bottom: 56px;
  position: relative;
}
html[data-motion="off"] .dsh-si-wrap,
html[data-motion="off"] .dsh-si-wrap * {
  transition: none !important;
  animation: none !important;
}
.dsh-si-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-si-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.dsh-si-sub {
  margin: 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-si-main-tabs {
  display: inline-flex;
  align-self: flex-start;
  gap: 2px;
  padding: 3px;
  border-radius: 8px;
  border: 0;
  background: var(--dsh-seg-track, var(--dsh-sunken, #edece8));
}
.dsh-si-main-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  height: 24px;
  padding: 0 12px;
  border-radius: 6px;
  cursor: pointer;
}
.dsh-si-main-tab[data-active="true"] {
  background: var(--dsh-seg-thumb, var(--dsh-raised, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  font-weight: 600;
}
.dsh-si-stage {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-si-stage:first-of-type {
  padding-top: 0;
  border-top: 0;
}
.dsh-si-stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-si-stage-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-si-source-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  overflow: hidden;
}
.dsh-si-source-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  flex-wrap: wrap;
}
.dsh-si-source-row:last-child {
  border-bottom: 0;
}
.dsh-si-source-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-si-source-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.dsh-si-adder-row {
  padding: 10px 14px;
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-si-adder-idle {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-si-adder-trigger {
  appearance: none;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px dashed var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-si-adder-trigger:hover:not(:disabled) {
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border-color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-si-adder-editor {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dsh-si-adder-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-si-inline-err {
  font-size: 12px;
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}
.dsh-si-undo-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  font-size: 12px;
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
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-si-btn-sm {
  height: 26px;
  padding: 0 9px;
  font-size: 12px;
}
.dsh-si-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-si-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dsh-si-btn-primary {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
  border-color: transparent;
}
.dsh-si-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}
.dsh-si-input {
  flex: 1 1 220px;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  color: inherit;
  font-size: 13px;
}
.dsh-si-input[data-invalid="true"] {
  border-color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}
.dsh-si-policy-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 720px) {
  .dsh-si-policy-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.dsh-si-policy-seg {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-si-policy-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-si-policy-stats {
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-si-policy-hint {
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-si-policy-custom {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
}
.dsh-si-policy-custom input {
  width: 62px;
  height: 28px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  color: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dsh-si-policy-custom input[data-invalid="true"] {
  border-color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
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
  gap: 6px;
  align-items: center;
}
.dsh-si-pill {
  appearance: none;
  height: 24px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-si-pill:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-si-pill[data-active="true"] {
  background: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  color: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  border-color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-si-seg {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: 8px;
  border: 0;
  background: var(--dsh-seg-track, var(--dsh-sunken, #edece8));
}
.dsh-si-seg button {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  height: 24px;
  padding: 0 10px;
  border-radius: 6px;
  cursor: pointer;
}
.dsh-si-seg button[data-active="true"] {
  background: var(--dsh-seg-thumb, var(--dsh-raised, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  font-weight: 600;
}
.dsh-si-banner {
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
}
.dsh-si-banner-err {
  border-color: color-mix(in srgb, var(--dsh-danger, #c0392f) 34%, transparent);
  background: var(--dsh-danger-soft, #f9e6e4);
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
}
.dsh-si-progress-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dsh-si-group-box {
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  overflow: hidden;
  margin-bottom: 10px;
}
.dsh-si-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  font-size: 13px;
  font-weight: 500;
}
.dsh-si-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.dsh-si-table th,
.dsh-si-table td {
  padding: 8px 10px;
  text-align: left;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  vertical-align: middle;
}
.dsh-si-table th {
  font-size: 11px;
  font-weight: 500;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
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
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}
.dsh-si-badge[data-tone="matched"] {
  background: var(--dsh-ok-soft, #e6f4ec);
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
}
.dsh-si-badge[data-tone="create"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}
.dsh-si-badge[data-tone="missing"] {
  background: var(--dsh-warn-soft, #f8efe1);
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
  border: 1px dashed color-mix(in srgb, var(--dsh-warn, #9a5b07) 48%, transparent);
}
.dsh-si-badge[data-tone="nocwd"] {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-si-badge[data-tone="worktree"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
}
.dsh-si-badge[data-tone="similar"] {
  background: var(--dsh-warn-soft, #f8efe1);
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
}
.dsh-si-badge[data-tone="custom"] {
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
  border: 1px solid color-mix(in srgb, var(--dsh-accent, #2f5bd8) 25%, transparent);
}
.dsh-si-badge[data-tone="network"] {
  background: var(--dsh-ok-soft, #e6f4ec);
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
  border: 1px solid color-mix(in srgb, var(--dsh-ok, #2f7d4f) 24%, transparent);
}
.dsh-si-dup-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  margin-left: 6px;
  border-radius: 999px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.dsh-si-dup-panel {
  margin-top: 5px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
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
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-si-check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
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
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
}
.dsh-si-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  word-break: break-all;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-si-select {
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: inherit;
  font-size: 12px;
}
.dsh-si-override-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--dsh-warn-soft, #f8efe1);
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
  font-size: 11px;
  font-weight: 500;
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
  font-weight: 500;
  cursor: pointer;
}
.dsh-si-dest-pill[data-disposition="active"] {
  background: var(--dsh-ok-soft, #e6f4ec);
  color: var(--dsh-ok, var(--dsw-alias-state-success-primary, #2f7d4f));
  border-color: color-mix(in srgb, var(--dsh-ok, #2f7d4f) 28%, transparent);
}
.dsh-si-dest-pill[data-disposition="settled"] {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-si-dest-pill:disabled {
  cursor: default;
  opacity: 0.5;
}
.dsh-si-manual-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsh-warn-soft, #f8efe1);
  color: var(--dsh-warn, var(--dsw-alias-state-warn-primary, #9a5b07));
  font-weight: 500;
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

export async function settleImportedSessionsInTaskSidebar(
  targets: ReadonlyArray<string | SettleTarget>,
  fetchImpl: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined,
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
  const byKey = new Map(result.results.map((r) => [r.key, r]))
  const countsByStatus = { ...scan.countsByStatus }
  const items = scan.items.map((item) => {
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
  const renderWorkspaceCell = (target: ScannedSessionItem) => {
    const ws = target.workspace
    const status = ws?.status ?? 'nocwd'
    const badgeKey = `workspace.${status}` as SessionImportLocaleKey
    const primaryName = ws?.workspaceTitle ?? ws?.projectLabel ?? t(locale, 'workspace.ungrouped')
    return React.createElement(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
        React.createElement('span', { style: { fontWeight: 500 }, title: target.cwd ?? '' }, primaryName),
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

function DaysInput({ initial, locale, onValue }: {
  initial: string; locale: SupportedLocale; onValue: (value: string) => void
}) {
  const React = getReact()
  const [value, setValue] = React.useState(initial)
  return React.createElement('input', {
    type: 'number',
    min: 1,
    max: 365,
    step: 1,
    value,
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
      if (typeof progress.totalFiles === 'number' && progress.totalFiles > 0) {
        return t(locale, 'scan.phase.parsingWithTotal', {
          files: progress.scannedFiles,
          total: progress.totalFiles,
          count: progress.discoveredSessions,
        })
      }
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

function toSavedDirEntries(sources: readonly CustomSourceEntry[]): SavedDirEntry[] {
  return sources
    .filter((s) => s.kind === 'directory')
    .map((s) => ({
      path: s.canonicalPath,
      displayPath: s.displayPath,
      canonicalPath: s.canonicalPath,
      kind: s.kind,
      addedAt: s.addedAt,
      ...(s.label ? { label: s.label } : {}),
      enabled: s.enabled,
      ...(s.isNetworkPath ? { isNetworkPath: true } : {}),
    }))
}

function createSessionImportSettingsSection(ctx: ClientPluginContext, bridge: DesktopShellBridge) {
  return function SessionImportInteractivePanel(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const initialCached = React.useMemo(() => getCachedClientScan(), [])

    // NOTE: Hook indices 0..14 MUST stay strictly stable for existing test harnesses!
    const [activeTab, setActiveTabState] = React.useState<'sessions' | 'skills' | 'mcp'>('sessions') // 0
    const [scanResult, setScanResult] = React.useState<ScanResult | null>(initialCached?.scanResult ?? null) // 1
    const [scanning, setScanning] = React.useState(false) // 2
    const [importing, setImporting] = React.useState(false) // 3
    const [sourceFilter, setSourceFilter] = React.useState<ImportSourceId | 'all'>('all') // 4
    const [viewMode, setViewMode] = React.useState<'grouped' | 'flat'>('grouped') // 5
    const [selectedKeys, setSelectedKeys] = React.useState<ReadonlySet<string>>( // 6
      () => new Set(initialCached?.selectedKeys ?? []),
    )
    const [settlePreset, setSettlePreset] = React.useState<SettlePresetId>('7d') // 7
    const [customDaysInput, setCustomDaysInput] = React.useState<string>(String(DEFAULT_SETTLE_DAYS)) // 8
    const [customDaysValue, setCustomDaysValue] = React.useState<number>(DEFAULT_SETTLE_DAYS) // 9
    const [daysPending, setDaysPending] = React.useState(false) // 10
    const daysTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined) // 11
    const scanAbortRef = React.useRef<AbortController | null>(null) // 12
    const scanPollTimerRef = React.useRef<ReturnType<typeof setInterval> | undefined>(undefined) // 13
    const activeScanIdRef = React.useRef<string | null>(null) // 14

    const [rowOverrides, setRowOverrides] = React.useState<Readonly<Record<string, SettleDisposition>>>({})
    const [policyNowMs, setPolicyNowMs] = React.useState<number>(() => initialCached?.policyNowMs ?? Date.now())
    const [customDir, setCustomDir] = React.useState(initialCached?.customDir ?? '')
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

    // v3 appended states & refs (strictly after existing hooks 0..14)
    const [customSources, setCustomSources] = React.useState<readonly CustomSourceEntry[]>([])
    const [canPickFile, setCanPickFile] = React.useState(false)
    const [adderState, setAdderState] = React.useState<'idle' | 'editing' | 'saving'>('idle')
    const [adderKind, setAdderKind] = React.useState<CustomSourceKind>('directory')
    const [adderPath, setAdderPath] = React.useState('')
    const [adderServerError, setAdderServerError] = React.useState<string | null>(null)
    const [undoRemovedSource, setUndoRemovedSource] = React.useState<CustomSourceEntry | null>(null)
    const [skillDefaultConflict, setSkillDefaultConflict] = React.useState<ConflictPolicyPreference>('skip')
    const [mcpDefaultConflict, setMcpDefaultConflict] = React.useState<ConflictPolicyPreference>('skip')
    const [expandedDupIds, setExpandedDupIds] = React.useState<ReadonlySet<string>>(() => new Set())
    const [lastCancelledTab, setLastCancelledTab] = React.useState<'sessions' | 'skills' | 'mcp' | null>(null)
    const scanSeqRef = React.useRef<number>(0)
    const skillAbortRef = React.useRef<AbortController | null>(null)
    const mcpAbortRef = React.useRef<AbortController | null>(null)
    const undoTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const mountedRef = React.useRef<boolean>(true)
    const skillScanSeqRef = React.useRef<number>(0)
    const mcpScanSeqRef = React.useRef<number>(0)
    const configRevisionRef = React.useRef<number>(0)
    const configQueueRef = React.useRef<Promise<void>>(Promise.resolve())
    const presetEpochRef = React.useRef<number>(0)
    const settlePresetRef = React.useRef<SettlePresetId>('7d')
    const [undoError, setUndoError] = React.useState<string | null>(null)
    const sourcesHydratedRef = React.useRef<boolean>(false)
    const dirtyPrefKeysRef = React.useRef<Set<keyof ImportUserPreferences>>(new Set())

    const getFetch = (): typeof fetch | undefined =>
      (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)

    const resolveEffectiveSkillConflict = (
      itemId: string,
      overrides: Readonly<Record<string, SkillConflictAction>>,
      batchDefault: ConflictPolicyPreference,
    ): SkillConflictAction => overrides[itemId] ?? batchDefault

    const resolveEffectiveMcpConflict = (
      item: Pick<ScannedMcpItem, 'itemId' | 'status'>,
      overrides: Readonly<Record<string, McpConflictAction>>,
      batchDefault: ConflictPolicyPreference,
    ): McpConflictAction => {
      if (item.status === 'reserved') {
        const batchSafe: McpConflictAction = batchDefault === 'rename' ? 'rename' : 'skip'
        const ov = overrides[item.itemId]
        return ov === 'rename' || ov === 'skip' ? ov : batchSafe
      }
      return overrides[item.itemId] ?? batchDefault
    }

    const stopProgressPolling = () => {
      if (scanPollTimerRef.current !== undefined) {
        clearInterval(scanPollTimerRef.current)
        scanPollTimerRef.current = undefined
      }
    }

    const cancelSessionScan = () => {
      scanSeqRef.current += 1
      stopProgressPolling()
      if (scanAbortRef.current) {
        scanAbortRef.current.abort()
        scanAbortRef.current = null
      }
      const prevSessionScanId = activeScanIdRef.current
      activeScanIdRef.current = null
      const fetchFn = getFetch()
      if (prevSessionScanId && fetchFn) {
        void fetchFn('./api/dsh-sora/session-import/scan/cancel', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId: prevSessionScanId }),
        }).catch(() => {})
      }
    }

    const cancelSkillScan = () => {
      skillScanSeqRef.current += 1
      if (skillAbortRef.current) {
        skillAbortRef.current.abort()
        skillAbortRef.current = null
      }
    }

    const cancelMcpScan = () => {
      mcpScanSeqRef.current += 1
      if (mcpAbortRef.current) {
        mcpAbortRef.current.abort()
        mcpAbortRef.current = null
      }
    }

    const abortAllInFlightScans = () => {
      stopProgressPolling()
      if (scanAbortRef.current) {
        scanAbortRef.current.abort()
        scanAbortRef.current = null
      }
      if (skillAbortRef.current) {
        skillAbortRef.current.abort()
        skillAbortRef.current = null
      }
      if (mcpAbortRef.current) {
        mcpAbortRef.current.abort()
        mcpAbortRef.current = null
      }
    }

    React.useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        clearTimeout(daysTimer.current)
        clearTimeout(undoTimerRef.current)
        abortAllInFlightScans()
        activeScanIdRef.current = null
      }
    }, [])

    const enqueueConfigMutation = (work: () => Promise<void>): Promise<void> => {
      const next = configQueueRef.current.then(work, work)
      configQueueRef.current = next.catch(() => {})
      return next
    }

    const applyConfigPayload = (
      data: {
        readonly revision?: number
        readonly sources?: CustomSourceEntry[]
        readonly dirs?: SavedDirEntry[]
        readonly preferences?: ImportUserPreferences
      },
      options: { readonly applyPreferences?: boolean; readonly isInitialHydration?: boolean } = {},
    ) => {
      if (!mountedRef.current) return
      const incomingRev = typeof data.revision === 'number' && Number.isFinite(data.revision)
        ? data.revision
        : undefined
      const isStaleRevision = incomingRev !== undefined && incomingRev < configRevisionRef.current

      // Separate `sources` hydration from local dirty `preferences` (R2-01):
      // - Never roll back `configRevisionRef` on an older revision;
      // - If initial GET arrives AFTER a preference POST (rev 5 < rev 6) while `sources`
      //   have not yet been hydrated, still hydrate `sources` so the list never ends up empty;
      // - Never overwrite any preference field the user has already edited locally (`dirtyPrefKeysRef`).
      if (!isStaleRevision && incomingRev !== undefined) {
        configRevisionRef.current = incomingRev
      }

      const shouldApplySources = !isStaleRevision || (Boolean(options.isInitialHydration) && !sourcesHydratedRef.current)
      if (shouldApplySources) {
        if (Array.isArray(data.sources)) {
          sourcesHydratedRef.current = true
          setCustomSources(data.sources)
          setSavedDirs(toSavedDirEntries(data.sources))
        } else if (Array.isArray(data.dirs)) {
          sourcesHydratedRef.current = true
          setSavedDirs(data.dirs)
          setCustomSources(
            data.dirs.map((d) => ({
              id: `dir-${d.path}`,
              kind: d.kind === 'mcp-file' ? 'mcp-file' : 'directory',
              displayPath: d.displayPath ?? d.path,
              canonicalPath: d.canonicalPath ?? d.path,
              path: d.path,
              addedAt: d.addedAt,
              ...(d.label ? { label: d.label } : {}),
              enabled: d.enabled,
              ...(d.isNetworkPath ? { isNetworkPath: true } : {}),
            })),
          )
        }
      }

      if (options.applyPreferences && data.preferences && typeof data.preferences === 'object') {
        const p = data.preferences
        const dirty = dirtyPrefKeysRef.current
        if (p.settlePreset && !dirty.has('settlePreset')) {
          settlePresetRef.current = p.settlePreset
          setSettlePreset(p.settlePreset)
        }
        if (typeof p.customSettleDays === 'number' && Number.isFinite(p.customSettleDays) && !dirty.has('customSettleDays')) {
          setCustomDaysValue(p.customSettleDays)
          setCustomDaysInput(String(p.customSettleDays))
        }
        if ((p.sessionViewMode === 'grouped' || p.sessionViewMode === 'flat') && !dirty.has('sessionViewMode')) {
          setViewMode(p.sessionViewMode)
        }
        if (p.skillConflictAction && !dirty.has('skillConflictAction')) {
          setSkillDefaultConflict(p.skillConflictAction)
        }
        if (p.mcpConflictAction && !dirty.has('mcpConflictAction')) {
          setMcpDefaultConflict(p.mcpConflictAction)
        }
      }
    }

    const refreshConfig = async () => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      const startRevision = configRevisionRef.current
      try {
        const resp = await fetchFn('./api/dsh-sora/session-import/config', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (resp.ok) {
          const data = (await resp.json()) as {
            ok?: boolean
            revision?: number
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            preferences?: ImportUserPreferences
          }
          if (data?.ok) {
            if (typeof data.revision !== 'number' && configRevisionRef.current !== startRevision && sourcesHydratedRef.current) return
            applyConfigPayload(data, { applyPreferences: true, isInitialHydration: true })
            return
          }
        }
        // Fallback for older mock harnesses exposing only /saved-dirs
        const fallback = await fetchFn('./api/dsh-sora/session-import/saved-dirs', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (!fallback.ok) return
        const fbData = (await fallback.json()) as {
          ok?: boolean
          revision?: number
          dirs?: SavedDirEntry[]
          sources?: CustomSourceEntry[]
        }
        if (fbData?.ok) {
          if (typeof fbData.revision !== 'number' && configRevisionRef.current !== startRevision && sourcesHydratedRef.current) return
          applyConfigPayload(fbData, { isInitialHydration: true })
        }
      } catch {
        // Non-fatal
      }
    }

    const persistPreferences = (patch: Partial<ImportUserPreferences>) => {
      // Mark all locally mutated preference keys dirty immediately so an in-flight
      // initial GET can NEVER roll back user choices (R2-01).
      for (const key of Object.keys(patch) as Array<keyof ImportUserPreferences>) {
        dirtyPrefKeysRef.current.add(key)
      }
      const fetchFn = getFetch()
      if (!fetchFn) return
      void enqueueConfigMutation(async () => {
        try {
          const resp = await fetchFn('./api/dsh-sora/session-import/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'update-preferences', preferences: patch }),
          })
          if (!resp.ok) return
          const data = (await resp.json().catch(() => null)) as {
            ok?: boolean
            revision?: number
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            preferences?: ImportUserPreferences
          } | null
          if (data?.ok) {
            // Apply authoritative `sources` + advance revision without clobbering local preferences (R2-01).
            applyConfigPayload(data, { applyPreferences: false })
          }
        } catch {
          // Non-fatal
        }
      })
    }

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
      let cancelled = false
      void bridge.probe().then((caps) => {
        if (!cancelled && mountedRef.current) {
          setCanPickDirectory(Boolean(caps.available && caps.pickDirectory))
          setCanPickFile(Boolean(caps.available && caps.pickFile))
          setFixedDrives(Array.isArray(caps.fixedDrives) ? caps.fixedDrives : [])
        }
      })
      void refreshConfig()
      return () => {
        cancelled = true
      }
    }, [])

    const switchTab = (nextTab: 'sessions' | 'skills' | 'mcp') => {
      if (nextTab === activeTab) return
      // Abort ONLY the outgoing tab's in-flight scan so independent per-tab epochs
      // never cancel a newly active tab or leave any tab stuck busy (I6).
      if (activeTab === 'sessions' && scanning) {
        cancelSessionScan()
        setScanning(false)
        setScanProgress(null)
      } else if (activeTab === 'skills' && skillScanning) {
        cancelSkillScan()
        setSkillScanning(false)
      } else if (activeTab === 'mcp' && mcpScanning) {
        cancelMcpScan()
        setMcpScanning(false)
      }
      setActiveTabState(nextTab)
      setErrorMsg(null)
      setBridgeNotice(false)
      if (nextTab !== 'mcp' && adderKind === 'mcp-file') {
        setAdderKind('directory')
      }
    }

    const cancelCurrentScan = () => {
      const currentTab = activeTab
      if (currentTab === 'sessions') {
        cancelSessionScan()
        setScanning(false)
        setScanProgress(null)
      } else if (currentTab === 'skills') {
        cancelSkillScan()
        setSkillScanning(false)
      } else {
        cancelMcpScan()
        setMcpScanning(false)
      }
      setLastCancelledTab(currentTab)
    }

    const runScan = async (overrideCustomDir?: string) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      cancelSessionScan()
      const mySeq = scanSeqRef.current
      const controller = new AbortController()
      scanAbortRef.current = controller
      const clientScanId = `scan-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      activeScanIdRef.current = clientScanId

      setScanning(true)
      setLastCancelledTab((prev) => (prev === 'sessions' ? null : prev))
      setScanProgress({
        scanId: clientScanId,
        phase: 'preparing',
        scannedFiles: 0,
        discoveredSessions: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      })
      setErrorMsg(null)

      // Monotonic poll guards so out-of-order responses never regress displayed progress (N2).
      let nextPollSeq = 0
      let appliedPollSeq = 0
      let maxUpdatedAt = 0
      let maxScannedFiles = 0

      scanPollTimerRef.current = setInterval(() => {
        if (!mountedRef.current || controller.signal.aborted || scanSeqRef.current !== mySeq || activeScanIdRef.current !== clientScanId) {
          return
        }
        const pollSeq = ++nextPollSeq
        void fetchFn(`./api/dsh-sora/session-import/scan/progress?scanId=${encodeURIComponent(clientScanId)}`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { ok?: boolean; progress?: ScanProgress | null } | null) => {
            if (!mountedRef.current || !d?.ok || !d.progress) return
            if (scanSeqRef.current !== mySeq || activeScanIdRef.current !== clientScanId) return
            if (pollSeq < appliedPollSeq) return
            const p = d.progress
            if (typeof p.updatedAt === 'number' && p.updatedAt < maxUpdatedAt) return
            if (
              p.phase === 'parsing'
              && typeof p.scannedFiles === 'number'
              && p.scannedFiles < maxScannedFiles
            ) {
              return
            }
            appliedPollSeq = pollSeq
            if (typeof p.updatedAt === 'number') maxUpdatedAt = Math.max(maxUpdatedAt, p.updatedAt)
            if (typeof p.scannedFiles === 'number') maxScannedFiles = Math.max(maxScannedFiles, p.scannedFiles)
            setScanProgress(p)
          })
          .catch(() => {})
      }, 250)

      try {
        const dirToUse = overrideCustomDir !== undefined ? safeTrim(overrideCustomDir) : ''
        const payload: Record<string, unknown> = { scanId: clientScanId }
        if (dirToUse) payload.customDir = dirToUse
        if (fixedDrives.length > 0) payload.fixedDrives = fixedDrives
        const resp = await fetchFn('./api/dsh-sora/session-import/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        const data = (await resp.json()) as ScanResult & { ok?: boolean; aborted?: boolean; error?: string }
        if (!mountedRef.current || scanSeqRef.current !== mySeq || controller.signal.aborted || data.aborted) {
          return
        }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        const serverScanId = typeof data.scanId === 'string' && data.scanId.trim().length > 0
          ? data.scanId.trim()
          : undefined
        const normalizedScanResult: ScanResult = serverScanId ? { ...data, scanId: serverScanId } : data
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
        if (!mountedRef.current || scanSeqRef.current !== mySeq || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return
        }
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        if (mountedRef.current && scanSeqRef.current === mySeq) {
          stopProgressPolling()
          activeScanIdRef.current = null
          scanAbortRef.current = null
          setScanning(false)
          setScanProgress(null)
        }
      }
    }

    const runSkillsScan = async (overrideCustomDir?: string) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      cancelSkillScan()
      const mySeq = skillScanSeqRef.current
      const controller = new AbortController()
      skillAbortRef.current = controller
      setSkillScanning(true)
      setLastCancelledTab((prev) => (prev === 'skills' ? null : prev))
      setErrorMsg(null)
      try {
        const dirToUse = overrideCustomDir !== undefined ? safeTrim(overrideCustomDir) : ''
        const resp = await fetchFn('./api/dsh-sora/session-import/skills/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(dirToUse ? { customDir: dirToUse } : {}),
          signal: controller.signal,
        })
        const data = (await resp.json()) as SkillScanResult & { ok?: boolean; error?: string }
        if (!mountedRef.current || skillScanSeqRef.current !== mySeq || controller.signal.aborted) return
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setSkillScanResult(data)
        setSelectedSkillIds(data.items.filter((it) => it.status === 'new').map((it) => it.itemId))
        // `skillConflictActions` stores ONLY manual per-item overrides; clear on fresh scan (B5).
        setSkillConflictActions({})
      } catch (err) {
        if (!mountedRef.current || skillScanSeqRef.current !== mySeq || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return
        }
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        if (mountedRef.current && skillScanSeqRef.current === mySeq) {
          skillAbortRef.current = null
          setSkillScanning(false)
        }
      }
    }

    const handleSkillsImport = async () => {
      const fetchFn = getFetch()
      if (!fetchFn || !skillScanResult || selectedSkillIds.length === 0) return
      setSkillImporting(true)
      setErrorMsg(null)
      try {
        const selections = selectedSkillIds.map((itemId) => ({
          itemId,
          conflictAction: resolveEffectiveSkillConflict(itemId, skillConflictActions, skillDefaultConflict),
        }))
        const resp = await fetchFn('./api/dsh-sora/session-import/skills/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId: skillScanResult.scanId, selections }),
        })
        const data = (await resp.json()) as SkillImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        if (!mountedRef.current) return
        setSkillImportResult(data)
        await runSkillsScan(safeTrim(customDir) || undefined)
      } catch (err) {
        if (mountedRef.current) {
          setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      } finally {
        if (mountedRef.current) setSkillImporting(false)
      }
    }

    const runMcpScan = async (override?: { readonly customDir?: string; readonly customFile?: string }) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      cancelMcpScan()
      const mySeq = mcpScanSeqRef.current
      const controller = new AbortController()
      mcpAbortRef.current = controller
      setMcpScanning(true)
      setLastCancelledTab((prev) => (prev === 'mcp' ? null : prev))
      setErrorMsg(null)
      setProbeBanner(null)
      try {
        const payload: Record<string, unknown> = {}
        const cFile = safeTrim(override?.customFile)
        const cDir = safeTrim(override?.customDir)
        if (cFile) payload.customFile = cFile
        else if (cDir) payload.customDir = cDir

        const resp = await fetchFn('./api/dsh-sora/session-import/mcp/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        const data = (await resp.json()) as McpScanResult & { ok?: boolean; error?: string }
        if (!mountedRef.current || mcpScanSeqRef.current !== mySeq || controller.signal.aborted) return
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setMcpScanResult(data)
        setSelectedMcpIds(data.items.filter((it) => it.defaultSelected).map((it) => it.itemId))
        // `mcpConflictActions` stores ONLY manual per-item overrides; clear on fresh scan (B5).
        setMcpConflictActions({})
        setMcpLegacySseOptIn({})
      } catch (err) {
        if (!mountedRef.current || mcpScanSeqRef.current !== mySeq || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return
        }
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        if (mountedRef.current && mcpScanSeqRef.current === mySeq) {
          mcpAbortRef.current = null
          setMcpScanning(false)
        }
      }
    }

    const handleMcpImport = async () => {
      const fetchFn = getFetch()
      if (!fetchFn || !mcpScanResult || selectedMcpIds.length === 0) return
      setMcpImporting(true)
      setErrorMsg(null)
      setProbeBanner(null)
      try {
        const byId = new Map(mcpScanResult.items.map((it) => [it.itemId, it]))
        const selections = selectedMcpIds.map((itemId) => {
          const item = byId.get(itemId)
          return {
            itemId,
            conflictAction: item
              ? resolveEffectiveMcpConflict(item, mcpConflictActions, mcpDefaultConflict)
              : mcpDefaultConflict,
            ...(item?.legacySse ? { allowLegacySseAsHttp: Boolean(mcpLegacySseOptIn[itemId]) } : {}),
          }
        })
        const resp = await fetchFn('./api/dsh-sora/session-import/mcp/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scanId: mcpScanResult.scanId, selections }),
        })
        const data = (await resp.json()) as McpImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        if (!mountedRef.current) return
        setMcpImportResult(data)
        await runMcpScan()
      } catch (err) {
        if (mountedRef.current) {
          setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      } finally {
        if (mountedRef.current) setMcpImporting(false)
      }
    }

    const handleMcpProbeAndEnable = async (serverName: string) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      setProbingServer(serverName)
      setProbeBanner(null)
      setErrorMsg(null)
      try {
        const resp = await fetchFn('./api/dsh-sora/session-import/mcp/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ serverName, enableOnSuccess: true }),
        })
        const data = (await resp.json()) as ProbeMcpResult
        if (!resp.ok || !data.ok) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        if (mountedRef.current) setProbeBanner(t(locale, 'mcp.probeOkEnabled', { name: serverName }))
      } catch (err) {
        if (mountedRef.current) {
          setErrorMsg(t(locale, 'mcp.probeFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      } finally {
        if (mountedRef.current) setProbingServer(null)
      }
    }

    // ─── Last-row 3-state custom source adder & Undo removal ───
    const openAdder = (kind: CustomSourceKind) => {
      setAdderKind(kind)
      setAdderPath('')
      setAdderServerError(null)
      setBridgeNotice(false)
      setAdderState('editing')
    }

    const cancelAdder = () => {
      setAdderState('idle')
      setAdderPath('')
      setAdderServerError(null)
      setBridgeNotice(false)
    }

    const handleAdderPick = async () => {
      setAdderServerError(null)
      try {
        const outcome = adderKind === 'mcp-file'
          ? await bridge.pickFile(PICK_FILE_PURPOSE_MCP_JSON)
          : await bridge.pickDirectory(t(locale, 'customDir.dialogTitle'))
        const decision = evaluatePickDirectoryOutcome(outcome)
        if (!mountedRef.current) return
        if (decision.kind === 'unsupported') {
          setBridgeNotice(true)
          return
        }
        if (decision.kind === 'error') {
          setAdderServerError(t(locale, 'errors.pickFailed', { reason: decision.error ?? 'Unknown error' }))
          return
        }
        if (decision.kind === 'canceled' || !decision.path) return
        setBridgeNotice(false)
        setAdderPath(decision.path)
      } catch (err) {
        if (mountedRef.current) {
          setAdderServerError(t(locale, 'errors.pickFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      }
    }

    const adderClientValidation = React.useMemo(
      () => validateCustomSourcePathClient(adderPath, adderKind, customSources),
      [adderPath, adderKind, customSources],
    )

    const handleSaveCustomSource = async () => {
      const fetchFn = getFetch()
      if (!fetchFn || adderState === 'saving') return
      if (!adderClientValidation.valid) return
      const kindToSave = adderKind
      const pathToSave = adderClientValidation.normalized
      setAdderState('saving')
      setAdderServerError(null)
      await enqueueConfigMutation(async () => {
        try {
          const resp = await fetchFn('./api/dsh-sora/session-import/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'add-source',
              kind: kindToSave,
              path: pathToSave,
              enabled: true,
              validate: true,
            }),
          })
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean
            revision?: number
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            error?: string
          }
          if (!mountedRef.current) return
          if (!resp.ok || data.ok === false) {
            setAdderServerError(data.error ?? `HTTP ${resp.status}`)
            setAdderState('editing')
            return
          }
          applyConfigPayload(data)
          setAdderPath('')
          setAdderServerError(null)
          setAdderState('idle')
          setUndoRemovedSource(null)
          setUndoError(null)
          clearTimeout(undoTimerRef.current)
        } catch (err) {
          if (!mountedRef.current) return
          setAdderServerError(err instanceof Error ? err.message : String(err))
          setAdderState('editing')
        }
      })
    }

    const handleToggleCustomSource = async (entry: CustomSourceEntry) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      await enqueueConfigMutation(async () => {
        try {
          const resp = await fetchFn('./api/dsh-sora/session-import/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'toggle-source',
              kind: entry.kind,
              path: entry.displayPath,
              enabled: !entry.enabled,
            }),
          })
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean
            revision?: number
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            error?: string
          }
          if (!mountedRef.current) return
          if (resp.ok && data?.ok) {
            applyConfigPayload(data)
          } else if (data?.error) {
            setErrorMsg(data.error)
          }
        } catch {
          // Non-fatal
        }
      })
    }

    const handleRemoveCustomSource = async (entry: CustomSourceEntry) => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      await enqueueConfigMutation(async () => {
        try {
          const resp = await fetchFn('./api/dsh-sora/session-import/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'remove-source',
              kind: entry.kind,
              path: entry.displayPath,
            }),
          })
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean
            revision?: number
            removed?: CustomSourceEntry
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            error?: string
          }
          if (!mountedRef.current || !resp.ok || !data?.ok) return
          applyConfigPayload(data)
          const removed = data.removed ?? entry
          setUndoError(null)
          setUndoRemovedSource(removed)
          clearTimeout(undoTimerRef.current)
          undoTimerRef.current = setTimeout(() => {
            if (mountedRef.current) {
              setUndoRemovedSource(null)
              setUndoError(null)
            }
          }, 10_000)
        } catch {
          // Non-fatal
        }
      })
    }

    const handleUndoRemoveSource = async () => {
      const fetchFn = getFetch()
      if (!fetchFn || !undoRemovedSource) return
      const toRestore = undoRemovedSource
      clearTimeout(undoTimerRef.current)
      setUndoError(null)
      await enqueueConfigMutation(async () => {
        try {
          const resp = await fetchFn('./api/dsh-sora/session-import/config', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'add-source',
              kind: toRestore.kind,
              path: toRestore.displayPath,
              ...(toRestore.label ? { label: toRestore.label } : {}),
              enabled: toRestore.enabled,
            }),
          })
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean
            revision?: number
            sources?: CustomSourceEntry[]
            dirs?: SavedDirEntry[]
            error?: string
          }
          if (!mountedRef.current) return
          if (!resp.ok || !data?.ok) {
            // Keep Undo strip active & retryable on restoration failure (I7).
            setUndoRemovedSource(toRestore)
            setUndoError(t(locale, 'sources.undoFailed', { reason: data?.error ?? `HTTP ${resp.status}` }))
            return
          }
          applyConfigPayload(data)
          setUndoRemovedSource(null)
          setUndoError(null)
        } catch (err) {
          if (!mountedRef.current) return
          setUndoRemovedSource(toRestore)
          setUndoError(t(locale, 'sources.undoFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      })
    }

    const toggleDupExpanded = (id: string) => {
      setExpandedDupIds((prev) => {
        const next = new Set(prev)
        if (!next.delete(id)) next.add(id)
        return next
      })
    }

    const hasInvalidCustomDays = isCustomDaysInputInvalid(settlePreset, customDaysInput)
    const awaitingPolicy = settlePreset === 'custom' && daysPending

    const activePolicy: SettlePolicy = React.useMemo(
      () => policyFromPreset(settlePreset, customDaysValue),
      [settlePreset, customDaysValue],
    )

    const handleImport = async () => {
      const fetchFn = getFetch()
      if (!fetchFn || hasInvalidCustomDays || awaitingPolicy || scanning) return
      if (!canExecuteSessionImport({ importing, selectedCount: selectedKeys.size, settlePreset, customDaysInput })) return
      setImporting(true)
      setErrorMsg(null)
      setSettledCount(0)
      setActiveImportedCount(0)
      try {
        const resp = await fetchFn('./api/dsh-sora/session-import/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(scanResult?.scanId ? { scanId: scanResult.scanId } : {}),
            keys: [...selectedKeys],
            settleTargets: (scanResult?.items ?? []).flatMap((item) => {
              if (!selectedKeys.has(item.key)) return []
              const { disposition } = resolveSessionSettleDisposition(item, activePolicy, rowOverrides, policyNowMs)
              return disposition === 'settled'
                ? [{ key: item.key }]
                : item.status === 'appendable' ? [{ key: item.key, active: true }] : []
            }),
          }),
        })
        const data = (await resp.json()) as ImportBatchResult & { ok?: boolean; error?: string; settledCount?: number }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        if (!mountedRef.current) return
        setImportResult(data)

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
        setScanResult((prev) => {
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
        setSelectedKeys((prev) => {
          const next = new Set(prev)
          for (const r of data.results) if (r.action !== 'failed') next.delete(r.key)
          return next
        })

        const sessionsSvc = safeGetService<SessionsRefreshLike>(ctx, 'sessions')
        const workspacesSvc = safeGetService<WorkspacesRefreshLike>(ctx, 'workspaces')
        await Promise.allSettled([
          typeof sessionsSvc?.refresh === 'function' ? sessionsSvc.refresh() : Promise.resolve(),
          typeof workspacesSvc?.refresh === 'function' ? workspacesSvc.refresh() : Promise.resolve(),
        ])
      } catch (err) {
        if (mountedRef.current) {
          setErrorMsg(t(locale, 'errors.importFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      } finally {
        if (mountedRef.current) setImporting(false)
      }
    }

    const allItems = scanResult?.items ?? []
    const visibleItems = React.useMemo(
      () => (sourceFilter === 'all' ? allItems : allItems.filter((it) => it.source === sourceFilter)),
      [allItems, sourceFilter],
    )

    const selectedSet = selectedKeys
    const toggleKey = React.useMemo(() => (key: string) => {
      setSelectedKeys((prev) => {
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
      setRowOverrides((prev) => toggleRowSettleOverride(prev, key, decision.defaultDisposition, decision.disposition))
    }, [])

    const selectSettlePreset = (preset: SettlePresetId) => {
      // Cancel pending custom-days debounce & bump preset epoch immediately so a stale
      // timer can never overwrite the newly selected preset (I8), and mark `settlePreset`
      // locally dirty immediately so a late initial GET cannot revert it (R2-01).
      clearTimeout(daysTimer.current)
      daysTimer.current = undefined
      presetEpochRef.current += 1
      settlePresetRef.current = preset
      dirtyPrefKeysRef.current.add('settlePreset')
      setDaysPending(false)
      setSettlePreset(preset)
      if (preset !== 'custom') {
        persistPreferences({ settlePreset: preset })
      }
    }

    const handleCustomDaysChange = (raw: string) => {
      clearTimeout(daysTimer.current)
      daysTimer.current = undefined
      const parsed = parseCustomSettleDays(raw)
      if (!parsed.ok) {
        setCustomDaysInput(raw)
        setDaysPending(false)
        return
      }
      const myEpoch = presetEpochRef.current
      setDaysPending(true)
      daysTimer.current = setTimeout(() => {
        daysTimer.current = undefined
        if (!mountedRef.current || presetEpochRef.current !== myEpoch || settlePresetRef.current !== 'custom') {
          return
        }
        setCustomDaysInput(raw)
        setCustomDaysValue(parsed.days)
        setDaysPending(false)
        persistPreferences({ settlePreset: 'custom', customSettleDays: parsed.days })
      }, 180)
    }

    const Row = React.useMemo(() => (React.memo ? React.memo(SessionRow) : SessionRow), [])
    const renderRow = (item: ScannedSessionItem) => React.createElement(Row, {
      key: item.key,
      item,
      checked: selectedSet.has(item.key),
      locale,
      policyNowMs,
      activePolicy,
      override: rowOverrides[item.key],
      toggleKey,
      toggleDisposition,
    })

    const more = (key: string, count: number, page: number) => {
      const limit = limits[key] ?? page
      if (limit >= count) return null
      const expand = (size: number) => setLimits((prev) => ({ ...prev, [key]: size }))
      return React.createElement(
        'div',
        { className: 'dsh-si-toolbar', style: { padding: '8px 10px' } },
        React.createElement(
          'button',
          { type: 'button', className: 'dsh-si-btn dsh-si-btn-sm', onClick: () => expand(limit + page) },
          `${t(locale, 'actions.more')} (${limit}/${count})`,
        ),
        React.createElement(
          'button',
          { type: 'button', className: 'dsh-si-btn dsh-si-btn-sm', onClick: () => expand(count) },
          t(locale, 'actions.expand'),
        ),
      )
    }

    const activeBusy = activeTab === 'sessions'
      ? (scanning || importing)
      : activeTab === 'skills'
        ? (skillScanning || skillImporting)
        : (mcpScanning || mcpImporting)

    const visibleCustomSources = React.useMemo(
      () => (activeTab === 'mcp' ? customSources : customSources.filter((s) => s.kind === 'directory')),
      [activeTab, customSources],
    )

    const inlineErrorText = adderServerError
      ?? (adderState !== 'idle' && adderPath.length > 0 && !adderClientValidation.valid
        ? t(locale, adderClientValidation.errorKey)
        : null)

    // ─── Stage 1: Shared Sources Section ───
    const renderSourcesStage = () => {
      const builtinChips = activeTab === 'sessions'
        ? BUILTIN_SESSION_SOURCES.map((src) => {
            const cnt = scanResult?.countsBySource?.[src]
            return React.createElement(
              'span',
              { key: src, className: 'dsh-si-chip', 'data-builtin-source': src },
              cnt !== undefined ? `${t(locale, sourceLabelKey(src))} · ${cnt}` : t(locale, sourceLabelKey(src)),
            )
          })
        : activeTab === 'skills'
          ? BUILTIN_SKILL_SOURCES.map((src) =>
              React.createElement(
                'span',
                { key: src, className: 'dsh-si-chip', 'data-builtin-source': src },
                t(locale, mcpSourceLabelKey(src)),
              ),
            )
          : BUILTIN_MCP_SOURCES.map((src) =>
              React.createElement(
                'span',
                { key: src, className: 'dsh-si-chip', 'data-builtin-source': src },
                t(locale, mcpSourceLabelKey(src)),
              ),
            )

      const isScanningNow = activeTab === 'sessions' ? scanning : (activeTab === 'skills' ? skillScanning : mcpScanning)
      const primaryScanLabel = activeTab === 'sessions'
        ? t(locale, 'actions.scanAll')
        : activeTab === 'skills'
          ? t(locale, 'skills.scanAll')
          : t(locale, 'mcp.scanAll')

      const triggerPrimaryScan = () => {
        if (activeTab === 'sessions') {
          setCustomDir('')
          void runScan('')
        } else if (activeTab === 'skills') {
          void runSkillsScan('')
        } else {
          void runMcpScan()
        }
      }

      return React.createElement(
        'section',
        { className: 'dsh-si-stage', 'data-import-stage': 'sources' },
        React.createElement(
          'div',
          { className: 'dsh-si-stage-head' },
          React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.sources')),
          React.createElement(
            'div',
            { className: 'dsh-si-toolbar' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-si-btn dsh-si-btn-primary',
                'data-scan-trigger': 'true',
                disabled: activeBusy,
                onClick: triggerPrimaryScan,
              },
              isScanningNow ? t(locale, 'actions.scanning') : primaryScanLabel,
            ),
            isScanningNow
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn',
                    'data-scan-cancel': 'true',
                    onClick: cancelCurrentScan,
                  },
                  t(locale, 'actions.cancelScan'),
                )
              : null,
          ),
        ),

        // Unified Source List (built-in + persisted custom sources + last-row 3-state adder)
        React.createElement(
          'div',
          {
            className: 'dsh-si-source-list',
            'data-can-pick-directory': canPickDirectory ? 'true' : 'false',
            'data-can-pick-file': canPickFile ? 'true' : 'false',
          },
          // Built-in read-only sources row
          React.createElement(
            'div',
            { className: 'dsh-si-source-row', 'data-builtin-sources-row': 'true' },
            React.createElement(
              'div',
              { className: 'dsh-si-source-main' },
              React.createElement(
                'span',
                { style: { fontSize: '12px', fontWeight: 500, color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))', marginRight: '4px' } },
                t(locale, 'sources.builtinSummary'),
              ),
              ...builtinChips,
            ),
          ),

          // Custom sources persisted in $DSH_HOME/import.json
          ...visibleCustomSources.map((src) =>
            React.createElement(
              'div',
              {
                key: `${src.kind}:${src.canonicalPath}`,
                className: 'dsh-si-source-row',
                'data-custom-source-row': src.displayPath,
                style: { opacity: src.enabled ? 1 : 0.55 },
              },
              React.createElement(
                'div',
                { className: 'dsh-si-source-main' },
                React.createElement(
                  'span',
                  { className: 'dsh-si-badge', 'data-tone': 'custom', 'data-custom-source-badge': 'true' },
                  t(locale, 'sources.customBadge'),
                ),
                src.kind === 'mcp-file'
                  ? React.createElement(
                      'span',
                      { className: 'dsh-si-badge', 'data-tone': 'create' },
                      t(locale, 'sources.mcpFileBadge'),
                    )
                  : null,
                src.isNetworkPath
                  ? React.createElement(
                      'span',
                      { className: 'dsh-si-badge', 'data-tone': 'network' },
                      t(locale, 'sources.networkBadge'),
                    )
                  : null,
                React.createElement(
                  'span',
                  {
                    className: 'dsh-si-code',
                    title: src.canonicalPath !== src.displayPath ? `${src.displayPath} -> ${src.canonicalPath}` : src.displayPath,
                  },
                  src.label ? `${src.label}: ${src.displayPath}` : src.displayPath,
                ),
              ),
              React.createElement(
                'div',
                { className: 'dsh-si-source-actions' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-sm',
                    'data-custom-source-toggle': src.displayPath,
                    onClick: () => void handleToggleCustomSource(src),
                  },
                  src.enabled ? t(locale, 'savedDirs.disable') : t(locale, 'savedDirs.enable'),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-sm',
                    'data-custom-source-remove': src.displayPath,
                    onClick: () => void handleRemoveCustomSource(src),
                  },
                  t(locale, 'savedDirs.remove'),
                ),
              ),
            ),
          ),

          // Last-row 3-state in-place custom path adder (idle -> editing -> saving)
          React.createElement(
            'div',
            {
              className: 'dsh-si-adder-row',
              'data-custom-adder': 'true',
              'data-adder-state': adderState,
            },
            adderState === 'idle'
              ? React.createElement(
                  'div',
                  { className: 'dsh-si-adder-idle' },
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-si-adder-trigger',
                      'data-custom-adder-open': 'directory',
                      disabled: activeBusy,
                      onClick: () => openAdder('directory'),
                    },
                    t(locale, 'sources.addRowBtn'),
                  ),
                  activeTab === 'mcp'
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-si-adder-trigger',
                          'data-custom-adder-open': 'mcp-file',
                          disabled: activeBusy,
                          onClick: () => openAdder('mcp-file'),
                        },
                        t(locale, 'sources.addMcpFileBtn'),
                      )
                    : null,
                )
              : React.createElement(
                  'div',
                  { className: 'dsh-si-adder-editor' },
                  React.createElement(
                    'div',
                    { className: 'dsh-si-adder-controls' },
                    activeTab === 'mcp'
                      ? React.createElement(
                          'div',
                          { className: 'dsh-si-seg' },
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              'data-adder-kind': 'directory',
                              'data-active': adderKind === 'directory' ? 'true' : undefined,
                              disabled: adderState === 'saving',
                              onClick: () => {
                                setAdderKind('directory')
                                setAdderServerError(null)
                              },
                            },
                            t(locale, 'sources.kindDirectory'),
                          ),
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              'data-adder-kind': 'mcp-file',
                              'data-active': adderKind === 'mcp-file' ? 'true' : undefined,
                              disabled: adderState === 'saving',
                              onClick: () => {
                                setAdderKind('mcp-file')
                                setAdderServerError(null)
                              },
                            },
                            t(locale, 'sources.kindMcpFile'),
                          ),
                        )
                      : null,
                    React.createElement('input', {
                      type: 'text',
                      className: 'dsh-si-input',
                      value: adderPath,
                      disabled: adderState === 'saving',
                      'data-custom-path-input': 'true',
                      'data-invalid': inlineErrorText ? 'true' : undefined,
                      'aria-label': t(locale, 'customDir.label'),
                      placeholder: adderKind === 'mcp-file'
                        ? t(locale, 'sources.inputPlaceholderFile')
                        : t(locale, 'sources.inputPlaceholderDir'),
                      onChange: (e: Event) => {
                        setAdderPath((e.target as HTMLInputElement).value)
                        setAdderServerError(null)
                      },
                    }),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-si-btn dsh-si-btn-sm',
                        'data-custom-pick-btn': adderKind === 'mcp-file' ? 'file' : 'directory',
                        disabled: adderState === 'saving',
                        onClick: () => void handleAdderPick(),
                      },
                      adderKind === 'mcp-file'
                        ? t(locale, 'sources.pickFile')
                        : t(locale, 'actions.pickDirectory'),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-si-btn dsh-si-btn-sm dsh-si-btn-primary',
                        'data-custom-save-btn': 'true',
                        disabled: adderState === 'saving' || !adderClientValidation.valid,
                        onClick: () => void handleSaveCustomSource(),
                      },
                      adderState === 'saving' ? t(locale, 'sources.saving') : t(locale, 'sources.save'),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-si-btn dsh-si-btn-sm',
                        'data-custom-cancel-btn': 'true',
                        disabled: adderState === 'saving',
                        onClick: cancelAdder,
                      },
                      t(locale, 'sources.cancel'),
                    ),
                  ),
                  inlineErrorText
                    ? React.createElement(
                        'div',
                        { className: 'dsh-si-inline-err', 'data-inline-validation-error': 'true', role: 'alert' },
                        inlineErrorText,
                      )
                    : null,
                  bridgeNotice
                    ? React.createElement(
                        'div',
                        { className: 'dsh-si-policy-hint' },
                        adderKind === 'mcp-file'
                          ? t(locale, 'sources.pickFileFallback')
                          : t(locale, 'customDir.fallbackNotice'),
                      )
                    : null,
                ),
          ),
        ),

        // Undo removal strip (retains retryable state & inline error on restore failure, I7)
        undoRemovedSource
          ? React.createElement(
              'div',
              { className: 'dsh-si-undo-bar', 'data-custom-source-undo': 'true', role: 'status' },
              React.createElement(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                React.createElement(
                  'span',
                  null,
                  t(locale, 'sources.removedUndo', { path: undoRemovedSource.displayPath }),
                ),
                undoError
                  ? React.createElement(
                      'span',
                      { className: 'dsh-si-inline-err', 'data-custom-undo-error': 'true', role: 'alert' },
                      undoError,
                    )
                  : null,
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-si-btn dsh-si-btn-sm',
                  'data-custom-undo-btn': 'true',
                  onClick: () => void handleUndoRemoveSource(),
                },
                t(locale, 'sources.undo'),
              ),
            )
          : null,

        // Streaming scan progress / cancelled-retry strip
        isScanningNow
          ? React.createElement(
              'div',
              {
                className: 'dsh-si-progress-strip',
                'data-scan-progress': 'true',
                'data-scan-phase': scanProgress?.phase ?? 'preparing',
              },
              React.createElement(
                'span',
                null,
                activeTab === 'sessions'
                  ? formatScanProgressLabel(locale, scanProgress)
                  : t(locale, 'actions.scanning'),
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-si-btn dsh-si-btn-sm',
                  onClick: cancelCurrentScan,
                },
                t(locale, 'actions.cancelScan'),
              ),
            )
          : lastCancelledTab === activeTab
            ? React.createElement(
                'div',
                { className: 'dsh-si-progress-strip', 'data-scan-cancelled': 'true' },
                React.createElement('span', null, t(locale, 'scan.phase.cancelled')),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-sm',
                    'data-scan-retry': 'true',
                    onClick: triggerPrimaryScan,
                  },
                  t(locale, 'actions.retryScan'),
                ),
              )
            : null,
      )
    }

    // ─── Stage 2: Side-by-Side Policy Segments ───
    const renderPolicyStage = () => {
      if (activeTab === 'sessions') {
        return React.createElement(
          'section',
          { className: 'dsh-si-stage', 'data-import-stage': 'policy', 'data-settle-policy-bar': 'true' },
          React.createElement(
            'div',
            { className: 'dsh-si-stage-head' },
            React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.policy')),
          ),
          React.createElement(
            'div',
            { className: 'dsh-si-policy-grid' },
            // Segment 1: Activity time window
            React.createElement(
              'div',
              { className: 'dsh-si-policy-seg', 'data-policy-segment': 'window' },
              React.createElement('div', { className: 'dsh-si-policy-title' }, t(locale, 'policy.windowTitle')),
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
                      onClick: () => selectSettlePreset(preset),
                    },
                    t(locale, `policy.preset.${preset}` as SessionImportLocaleKey),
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
                { className: 'dsh-si-policy-hint', style: hasInvalidCustomDays ? { color: 'var(--dsh-danger, #c0392f)' } : undefined },
                hasInvalidCustomDays
                  ? t(locale, 'policy.customInvalid')
                  : activePolicy.mode === 'all-active'
                    ? t(locale, 'policy.hintAllActive')
                    : activePolicy.mode === 'all-settled'
                      ? t(locale, 'policy.hintAllSettled')
                      : t(locale, 'policy.hintRecent', { days: activePolicy.days }),
              ),
            ),

            // Segment 2: Placement preview & grouping view
            React.createElement(
              'div',
              { className: 'dsh-si-policy-seg', 'data-policy-segment': 'placement' },
              React.createElement('div', { className: 'dsh-si-policy-title' }, t(locale, 'policy.placementTitle')),
              React.createElement(
                'div',
                {
                  className: 'dsh-si-policy-stats',
                  'data-settle-policy-stats': 'true',
                  'data-invalid': hasInvalidCustomDays ? 'true' : undefined,
                  style: hasInvalidCustomDays ? { color: 'var(--dsh-danger, #c0392f)' } : undefined,
                },
                hasInvalidCustomDays
                  ? t(locale, 'policy.customInvalid')
                  : t(locale, 'policy.stats', {
                      activeCount: selectedStats.activeCount,
                      settledCount: selectedStats.settledCount,
                    }),
              ),
              React.createElement(
                'div',
                { className: 'dsh-si-toolbar' },
                React.createElement(
                  'div',
                  { className: 'dsh-si-seg' },
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      'data-active': viewMode === 'grouped' ? 'true' : undefined,
                      onClick: () => {
                        setViewMode('grouped')
                        persistPreferences({ sessionViewMode: 'grouped' })
                      },
                    },
                    t(locale, 'actions.viewGrouped'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      'data-active': viewMode === 'flat' ? 'true' : undefined,
                      onClick: () => {
                        setViewMode('flat')
                        persistPreferences({ sessionViewMode: 'flat' })
                      },
                    },
                    t(locale, 'actions.viewFlat'),
                  ),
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
          ),
        )
      }

      const isSkillTab = activeTab === 'skills'
      const currentConflict = isSkillTab ? skillDefaultConflict : mcpDefaultConflict
      const manualConflictOverrideCount = isSkillTab
        ? Object.keys(skillConflictActions).length
        : Object.keys(mcpConflictActions).length
      // Batch conflict default is strictly separated from per-item manual overrides (B5):
      // switching batch policy NEVER overwrites items the user manually configured.
      const onChangeConflict = (nextPolicy: ConflictPolicyPreference) => {
        if (isSkillTab) {
          setSkillDefaultConflict(nextPolicy)
          persistPreferences({ skillConflictAction: nextPolicy })
        } else {
          setMcpDefaultConflict(nextPolicy)
          persistPreferences({ mcpConflictAction: nextPolicy })
        }
      }

      return React.createElement(
        'section',
        { className: 'dsh-si-stage', 'data-import-stage': 'policy' },
        React.createElement(
          'div',
          { className: 'dsh-si-stage-head' },
          React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.policy')),
        ),
        React.createElement(
          'div',
          { className: 'dsh-si-policy-grid' },
          React.createElement(
            'div',
            { className: 'dsh-si-policy-seg', 'data-policy-segment': 'conflict' },
            React.createElement('div', { className: 'dsh-si-policy-title' }, t(locale, 'policy.conflictTitle')),
            React.createElement(
              'div',
              { className: 'dsh-si-pill-row' },
              ...CONFLICT_POLICY_OPTIONS.map((opt) =>
                React.createElement(
                  'button',
                  {
                    key: opt,
                    type: 'button',
                    className: 'dsh-si-pill',
                    'data-conflict-policy': opt,
                    'data-active': currentConflict === opt ? 'true' : undefined,
                    onClick: () => onChangeConflict(opt),
                  },
                  t(locale, `skills.conflict.${opt}` as SessionImportLocaleKey),
                ),
              ),
              manualConflictOverrideCount > 0
                ? React.createElement(
                    'span',
                    {
                      className: 'dsh-si-override-chip',
                      'data-conflict-override-summary': isSkillTab ? 'skills' : 'mcp',
                    },
                    React.createElement(
                      'span',
                      null,
                      t(locale, 'policy.overridesNotice', { count: manualConflictOverrideCount }),
                    ),
                    React.createElement('span', null, '·'),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        ...(isSkillTab
                          ? { 'data-skill-reset-overrides': 'true' }
                          : { 'data-mcp-reset-overrides': 'true' }),
                        onClick: () => {
                          if (isSkillTab) setSkillConflictActions({})
                          else setMcpConflictActions({})
                        },
                      },
                      t(locale, 'policy.resetOverrides'),
                    ),
                  )
                : null,
            ),
            React.createElement('div', { className: 'dsh-si-policy-hint' }, t(locale, 'policy.conflictHint')),
          ),
          React.createElement(
            'div',
            { className: 'dsh-si-policy-seg', 'data-policy-segment': 'merge-safety' },
            React.createElement('div', { className: 'dsh-si-policy-title' }, t(locale, 'policy.mergeNoteTitle')),
            React.createElement(
              'div',
              { className: 'dsh-si-policy-hint' },
              t(locale, isSkillTab ? 'policy.mergeNoteSkills' : 'policy.mergeNoteMcp'),
            ),
          ),
        ),
      )
    }

    // ─── Stage 3: Result-Driven Results Section ───
    const renderSkillsResults = () => {
      const items = skillScanResult?.items ?? []
      const hasResults = items.length > 0
      const selectedSetSkills = new Set(selectedSkillIds)
      const toggleSkillId = (id: string) => {
        setSelectedSkillIds((prev) => (prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id]))
      }
      const newCount = items.filter((i) => i.status === 'new').length
      const conflictCount = items.filter((i) => i.status === 'conflict').length
      const nativeCount = items.filter((i) => i.status === 'already_loaded').length
      const invalidCount = items.filter((i) => i.status === 'invalid').length

      return React.createElement(
        'section',
        {
          className: 'dsh-si-stage',
          'data-import-stage': 'results',
          'data-import-tab-panel': 'skills',
          'data-has-results': hasResults ? 'true' : 'false',
        },
        React.createElement(
          'div',
          { className: 'dsh-si-stage-head' },
          React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.results')),
        ),
        skillImportResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-skills-import-result': 'true' },
              t(locale, 'skills.resultSummary', {
                imported: skillImportResult.summary.imported,
                overwritten: skillImportResult.summary.overwritten,
                renamed: skillImportResult.summary.renamed,
                skipped: skillImportResult.summary.skipped,
                failed: skillImportResult.summary.failed,
              }),
            )
          : null,
        !hasResults
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-results-empty': 'true' },
              skillScanResult ? t(locale, 'skills.emptyAfterScan') : t(locale, 'skills.empty'),
            )
          : React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              React.createElement(
                'div',
                { className: 'dsh-si-banner' },
                t(locale, 'skills.summary', {
                  total: items.length,
                  newCount,
                  conflictCount,
                  nativeCount,
                  invalidCount,
                }),
              ),
              React.createElement(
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
                    ...items.slice(0, limits.skills ?? 30).map((item: ScannedSkillItem) => {
                      const selectable = item.status === 'new' || item.status === 'conflict'
                      const checked = selectedSetSkills.has(item.itemId)
                      const statusKey = `skills.status.${item.status}` as SessionImportLocaleKey
                      const dupCount = item.duplicateCount ?? 1
                      const dupExpanded = expandedDupIds.has(item.itemId)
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
                          React.createElement(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' } },
                            React.createElement('span', { style: { fontWeight: 500 } }, item.targetName),
                            dupCount > 1
                              ? React.createElement(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-si-dup-btn',
                                    'data-duplicate-badge': item.targetName,
                                    'aria-expanded': dupExpanded ? 'true' : 'false',
                                    title: t(locale, 'duplicate.badgeTitle', { count: dupCount }),
                                    onClick: () => toggleDupExpanded(item.itemId),
                                  },
                                  `×${dupCount}`,
                                )
                              : null,
                          ),
                          React.createElement('div', { className: 'dsh-si-code' }, item.sourceDir),
                          dupCount > 1 && dupExpanded && Array.isArray(item.mergedSources)
                            ? React.createElement(
                                'div',
                                { className: 'dsh-si-dup-panel', 'data-duplicate-details': item.targetName },
                                React.createElement(
                                  'div',
                                  { style: { fontWeight: 500 } },
                                  t(locale, 'duplicate.sourcesHeading', { count: item.mergedSources.length }),
                                ),
                                ...item.mergedSources.map((occ) =>
                                  React.createElement(
                                    'div',
                                    { key: occ.itemId, className: 'dsh-si-code' },
                                    `${t(locale, mcpSourceLabelKey(occ.source))} · ${occ.sourceDir}`,
                                  ),
                                ),
                              )
                            : null,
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
                                  'div',
                                  { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                                  React.createElement(
                                    'select',
                                    {
                                      className: 'dsh-si-select',
                                      'data-skill-conflict-select': item.targetName,
                                      value: resolveEffectiveSkillConflict(item.itemId, skillConflictActions, skillDefaultConflict),
                                      onChange: (e: Event) => {
                                        const nextVal = (e.target as HTMLSelectElement).value as SkillConflictAction
                                        setSkillConflictActions((prev) => {
                                          const next = { ...prev }
                                          if (nextVal === skillDefaultConflict) delete next[item.itemId]
                                          else next[item.itemId] = nextVal
                                          return next
                                        })
                                      },
                                    },
                                    React.createElement('option', { value: 'skip' }, t(locale, 'skills.conflict.skip')),
                                    React.createElement('option', { value: 'rename' }, t(locale, 'skills.conflict.rename')),
                                    React.createElement('option', { value: 'overwrite' }, t(locale, 'skills.conflict.overwrite')),
                                  ),
                                  skillConflictActions[item.itemId] !== undefined
                                    ? React.createElement(
                                        'span',
                                        { className: 'dsh-si-badge', 'data-tone': 'create', 'data-conflict-manual': item.targetName },
                                        t(locale, 'disposition.manualTag'),
                                      )
                                    : null,
                                )
                              : null,
                          ),
                        ),
                      )
                    }),
                  ),
                ),
                more('skills', items.length, 30),
              ),
              React.createElement(
                'div',
                { className: 'dsh-si-sticky-bar' },
                React.createElement(
                  'span',
                  { style: { fontSize: '12px', fontVariantNumeric: 'tabular-nums' } },
                  t(locale, 'skills.summary', {
                    total: items.length,
                    newCount,
                    conflictCount,
                    nativeCount,
                    invalidCount,
                  }),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-primary',
                    'data-skills-import-submit': 'true',
                    disabled: skillImporting || selectedSkillIds.length === 0,
                    onClick: () => void handleSkillsImport(),
                  },
                  skillImporting
                    ? t(locale, 'actions.importing')
                    : t(locale, 'skills.importSelected', { count: selectedSkillIds.length }),
                ),
              ),
            ),
      )
    }

    const renderMcpResults = () => {
      const items = mcpScanResult?.items ?? []
      const hasResults = items.length > 0
      const selectedSetMcp = new Set(selectedMcpIds)
      const toggleMcpId = (id: string) => {
        setSelectedMcpIds((prev) => (prev.includes(id) ? prev.filter((k) => k !== id) : [...prev, id]))
      }
      const readyCount = items.filter((i) => i.status === 'new' && !i.legacySse).length
      const conflictCount = items.filter((i) => i.status === 'conflict' || i.status === 'reserved').length
      const blockedCount = items.filter((i) => i.status === 'blocked').length

      return React.createElement(
        'section',
        {
          className: 'dsh-si-stage',
          'data-import-stage': 'results',
          'data-import-tab-panel': 'mcp',
          'data-has-results': hasResults ? 'true' : 'false',
        },
        React.createElement(
          'div',
          { className: 'dsh-si-stage-head' },
          React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.results')),
        ),
        probeBanner
          ? React.createElement('div', { className: 'dsh-si-banner' }, probeBanner)
          : null,
        mcpImportResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-mcp-import-result': 'true' },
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
                        className: 'dsh-si-btn dsh-si-btn-sm',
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
        !hasResults
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-results-empty': 'true' },
              mcpScanResult ? t(locale, 'mcp.emptyAfterScan') : t(locale, 'mcp.empty'),
            )
          : React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              React.createElement(
                'div',
                { className: 'dsh-si-banner' },
                t(locale, 'mcp.summary', {
                  total: items.length,
                  readyCount,
                  conflictCount,
                  blockedCount,
                }),
              ),
              React.createElement(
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
                    ...items.slice(0, limits.mcp ?? 30).map((item: ScannedMcpItem) => {
                      const selectable = item.status !== 'blocked' && (!item.legacySse || Boolean(mcpLegacySseOptIn[item.itemId]))
                      const checked = selectedSetMcp.has(item.itemId)
                      const statusKey = `mcp.status.${item.status}` as SessionImportLocaleKey
                      const dupCount = item.duplicateCount ?? 1
                      const dupExpanded = expandedDupIds.has(item.itemId)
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
                          React.createElement(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' } },
                            React.createElement('span', { style: { fontWeight: 500 } }, item.targetName),
                            dupCount > 1
                              ? React.createElement(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-si-dup-btn',
                                    'data-duplicate-badge': item.targetName,
                                    'aria-expanded': dupExpanded ? 'true' : 'false',
                                    title: t(locale, 'duplicate.badgeTitle', { count: dupCount }),
                                    onClick: () => toggleDupExpanded(item.itemId),
                                  },
                                  `×${dupCount}`,
                                )
                              : null,
                          ),
                          React.createElement('div', { className: 'dsh-si-code' }, item.sourceFile),
                          dupCount > 1 && dupExpanded && Array.isArray(item.mergedSources)
                            ? React.createElement(
                                'div',
                                { className: 'dsh-si-dup-panel', 'data-duplicate-details': item.targetName },
                                React.createElement(
                                  'div',
                                  { style: { fontWeight: 500 } },
                                  t(locale, 'duplicate.sourcesHeading', { count: item.mergedSources.length }),
                                ),
                                ...item.mergedSources.map((occ) =>
                                  React.createElement(
                                    'div',
                                    { key: occ.itemId, className: 'dsh-si-code' },
                                    `${t(locale, mcpSourceLabelKey(occ.source))} (${occ.transport}) · ${occ.sourceFile}`,
                                  ),
                                ),
                              )
                            : null,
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
                                { style: { color: 'var(--dsh-warn, #9a5b07)', fontSize: '11px', marginTop: '3px' } },
                                t(locale, 'mcp.missingEnv', { vars: item.missingEnvVars.join(', ') }),
                              )
                            : null,
                          item.unsupportedTemplates.length > 0
                            ? React.createElement(
                                'div',
                                { style: { color: 'var(--dsh-warn, #9a5b07)', fontSize: '11px', marginTop: '3px' } },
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
                                  'div',
                                  { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                                  React.createElement(
                                    'select',
                                    {
                                      className: 'dsh-si-select',
                                      'data-mcp-conflict-select': item.targetName,
                                      value: resolveEffectiveMcpConflict(item, mcpConflictActions, mcpDefaultConflict),
                                      onChange: (e: Event) => {
                                        const rawVal = (e.target as HTMLSelectElement).value as McpConflictAction
                                        const nextVal: McpConflictAction = item.status === 'reserved' && rawVal === 'overwrite'
                                          ? 'skip'
                                          : rawVal
                                        const batchEff: McpConflictAction = item.status === 'reserved'
                                          ? (mcpDefaultConflict === 'rename' ? 'rename' : 'skip')
                                          : mcpDefaultConflict
                                        setMcpConflictActions((prev) => {
                                          const next = { ...prev }
                                          if (nextVal === batchEff) delete next[item.itemId]
                                          else next[item.itemId] = nextVal
                                          return next
                                        })
                                      },
                                    },
                                    React.createElement('option', { value: 'skip' }, t(locale, 'skills.conflict.skip')),
                                    React.createElement('option', { value: 'rename' }, t(locale, 'skills.conflict.rename')),
                                    item.status === 'conflict'
                                      ? React.createElement('option', { value: 'overwrite' }, t(locale, 'skills.conflict.overwrite'))
                                      : null,
                                  ),
                                  mcpConflictActions[item.itemId] !== undefined
                                    ? React.createElement(
                                        'span',
                                        { className: 'dsh-si-badge', 'data-tone': 'create', 'data-conflict-manual': item.targetName },
                                        t(locale, 'disposition.manualTag'),
                                      )
                                    : null,
                                )
                              : null,
                          ),
                        ),
                      )
                    }),
                  ),
                ),
                more('mcp', items.length, 30),
              ),
              React.createElement(
                'div',
                { className: 'dsh-si-sticky-bar' },
                React.createElement(
                  'span',
                  { style: { fontSize: '12px', fontVariantNumeric: 'tabular-nums' } },
                  t(locale, 'mcp.summary', {
                    total: items.length,
                    readyCount,
                    conflictCount,
                    blockedCount,
                  }),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-primary',
                    'data-mcp-import-submit': 'true',
                    disabled: mcpImporting || selectedMcpIds.length === 0,
                    onClick: () => void handleMcpImport(),
                  },
                  mcpImporting
                    ? t(locale, 'actions.importing')
                    : t(locale, 'mcp.importSelected', { count: selectedMcpIds.length }),
                ),
              ),
            ),
      )
    }

    const renderSessionResults = () => {
      const hasResults = allItems.length > 0

      return React.createElement(
        'section',
        {
          className: 'dsh-si-stage',
          'data-import-stage': 'results',
          'data-import-tab-panel': 'sessions',
          'data-has-results': hasResults ? 'true' : 'false',
        },
        React.createElement(
          'div',
          { className: 'dsh-si-stage-head' },
          React.createElement('h4', { className: 'dsh-si-stage-title' }, t(locale, 'stage.results')),
          hasResults
            ? React.createElement(
                'div',
                { className: 'dsh-si-toolbar' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-si-btn dsh-si-btn-sm',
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
                    className: 'dsh-si-btn dsh-si-btn-sm',
                    disabled: selectedKeys.size === 0,
                    onClick: () => setSelectedKeys(new Set()),
                  },
                  t(locale, 'actions.clearSelection'),
                ),
              )
            : null,
        ),

        scanResult?.truncated
          ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'warnings.truncated'))
          : null,

        importResult
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-sessions-import-result': 'true' },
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

        // Result-driven display: zero clutter when no results exist yet!
        !hasResults
          ? React.createElement(
              'div',
              { className: 'dsh-si-banner', 'data-results-empty': 'true' },
              scanResult ? t(locale, 'table.emptyAfterScan') : t(locale, 'table.empty'),
            )
          : React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              React.createElement(
                'div',
                { className: 'dsh-si-banner' },
                t(locale, 'stats.summary', {
                  total: scanResult!.items.length,
                  newCount: scanResult!.countsByStatus.new,
                  appendableCount: scanResult!.countsByStatus.appendable,
                  importedCount: scanResult!.countsByStatus.imported,
                }),
              ),

              // Lightweight source filter pills (only rendered once results exist)
              React.createElement(
                'div',
                { className: 'dsh-si-tabs', 'data-result-filters': 'true' },
                React.createElement(
                  'div',
                  { className: 'dsh-si-pill-row' },
                  ...SOURCE_OPTIONS.filter(
                    (src) => src === 'all' || (scanResult?.countsBySource?.[src] ?? 0) > 0 || sourceFilter === src,
                  ).map((src) => {
                    const count = src === 'all' ? allItems.length : (scanResult?.countsBySource?.[src] ?? 0)
                    return React.createElement(
                      'button',
                      {
                        key: src,
                        type: 'button',
                        className: 'dsh-si-pill',
                        'data-source-filter': src,
                        'data-active': sourceFilter === src ? 'true' : undefined,
                        onClick: () => setSourceFilter(src),
                      },
                      `${t(locale, sourceLabelKey(src))} (${count})`,
                    )
                  }),
                ),
              ),

              visibleItems.length === 0
                ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'table.filteredEmpty'))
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
                              { style: { fontVariantNumeric: 'tabular-nums', fontSize: '12px', color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))' } },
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

              // Bottom execution bar (rendered ONLY when results exist)
              React.createElement(
                'div',
                { className: 'dsh-si-sticky-bar', 'data-import-exec-bar': 'true' },
                React.createElement(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                  React.createElement(
                    'span',
                    {
                      style: {
                        fontSize: '12px',
                        fontWeight: 500,
                        fontVariantNumeric: 'tabular-nums',
                        ...(hasInvalidCustomDays ? { color: 'var(--dsh-danger, #c0392f)' } : {}),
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
                    { style: { fontSize: '12px', color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))', fontVariantNumeric: 'tabular-nums' } },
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

        // Warnings disclosure (shown when present even if 0 sessions)
        scanResult && scanResult.warnings.length > 0
          ? React.createElement(
              'details',
              { className: 'dsh-si-banner' },
              React.createElement(
                'summary',
                { style: { cursor: 'pointer', fontWeight: 500 } },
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
      )
    }

    return React.createElement(
      'div',
      { className: 'dsh-si-wrap', 'data-session-import-settings': 'true', 'data-import-ui-version': '3' },
      React.createElement(
        'div',
        { className: 'dsh-si-header' },
        React.createElement('h3', { className: 'dsh-si-title' }, t(locale, 'panel.title')),
        React.createElement('p', { className: 'dsh-si-sub' }, t(locale, 'panel.subtitle')),
      ),

      // Top Type Switcher: Sessions / Skills / MCP
      React.createElement(
        'div',
        { className: 'dsh-si-main-tabs', role: 'tablist' },
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-import-tab': 'sessions',
            'data-active': activeTab === 'sessions' ? 'true' : undefined,
            onClick: () => switchTab('sessions'),
          },
          t(locale, 'tabs.sessions'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-import-tab': 'skills',
            'data-active': activeTab === 'skills' ? 'true' : undefined,
            onClick: () => switchTab('skills'),
          },
          t(locale, 'tabs.skills'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'dsh-si-main-tab',
            'data-import-tab': 'mcp',
            'data-active': activeTab === 'mcp' ? 'true' : undefined,
            onClick: () => switchTab('mcp'),
          },
          t(locale, 'tabs.mcp'),
        ),
      ),

      errorMsg
        ? React.createElement('div', { className: 'dsh-si-banner dsh-si-banner-err', role: 'alert' }, errorMsg)
        : null,

      // Stage 1: Sources -> Stage 2: Policy -> Stage 3: Results
      renderSourcesStage(),
      renderPolicyStage(),
      activeTab === 'skills'
        ? renderSkillsResults()
        : activeTab === 'mcp'
          ? renderMcpResults()
          : renderSessionResults(),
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

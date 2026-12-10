/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * Mounts two prominent, zero-bare-text bilingual UI entrypoints using real DSH
 * `slots` & `locale` services (zero dependency on removed `dsh-client-runtime`):
 *   1. Sidebar quick button (`sidebar.footer.action`) -> opens interactive modal
 *   2. Settings section (`settings.section`) -> full interactive import panel
 * @module @dsh-mygo/dsh-session-import/client
 */

import type {
  ImportBatchResult,
  ImportSourceId,
  ScannedSessionItem,
  ScanResult,
} from '../core/types.ts'
import { DesktopShellBridge } from './bridge.ts'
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
export const SETTINGS_PANEL_ID = 'dsh-mygo-session-import'
export const SIDEBAR_TRIGGER_ID = 'dsh-mygo-session-import-trigger'
export const LOCALE_NAMESPACE = 'sessionImport'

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

export interface ClientPluginContext {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly settings?: {
    registerPanel?: (panel: {
      readonly id: string
      readonly titleKey: string
      readonly namespace: string
      readonly order?: number
      readonly bridge: DesktopShellBridge
    }) => (() => void) | void
  }
}

const SOURCE_OPTIONS: readonly (ImportSourceId | 'all')[] = [
  'all',
  'pi',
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

function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    if (typeof localeSvc?.getSnapshot === 'function') {
      const snap = localeSvc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof localeSvc?.current === 'function') {
      return resolveLocale(localeSvc.current())
    }
    if (typeof localeSvc?.current === 'string') {
      return resolveLocale(localeSvc.current)
    }
    if (typeof localeSvc?.locale === 'string') {
      return resolveLocale(localeSvc.locale)
    }
  } catch {
    // Fall back to navigator language
  }
  const navLang = typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'
  return resolveLocale(navLang)
}

function resolveApiUrl(suffix: string): string {
  const clean = suffix.replace(/^\/+/, '')
  if (typeof window !== 'undefined' && window.location) {
    return new URL(`./api/dsh-mygo/session-import/${clean}`, window.location.href).toString()
  }
  return `/api/dsh-mygo/session-import/${clean}`
}

const STYLE_TAG_ID = 'dsh-mygo-session-import-styles'
const PANEL_CSS = `
.dsh-mygo-si-btn {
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
.dsh-mygo-si-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
}
.dsh-mygo-si-btn--rail {
  justify-content: center;
  padding: 6px 0;
}
.dsh-mygo-si-backdrop {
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
.dsh-mygo-si-modal {
  width: min(860px, 94vw);
  max-height: 86vh;
  overflow-y: auto;
  background: var(--dsw-alias-bg-layer-2, var(--dsh-bg-elevated, #181b22));
  color: var(--dsw-alias-label-primary, var(--dsh-fg, #eef2f6));
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  border-radius: var(--dsw-radius-panel, 16px);
  box-shadow: var(--dsw-elevation-prominent, 0 24px 60px rgba(0, 0, 0, 0.45));
  padding: 22px 24px;
}
.dsh-mygo-si-modal-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.dsh-mygo-si-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 1.5;
}
.dsh-mygo-si-panel h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}
.dsh-mygo-si-sub {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary, #94a3b8);
  font-size: 12.5px;
}
.dsh-mygo-si-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-mygo-si-action {
  padding: 7px 13px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-mygo-si-action:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.18));
}
.dsh-mygo-si-action:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.dsh-mygo-si-action--primary {
  background: var(--dsh-accent, #3b82f6);
  border-color: transparent;
  color: var(--dsh-accent-fg, #ffffff);
}
.dsh-mygo-si-action--primary:hover:not(:disabled) {
  filter: brightness(1.08);
  background: var(--dsh-accent, #3b82f6);
}
.dsh-mygo-si-input {
  flex: 1;
  min-width: 220px;
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-base, rgba(0, 0, 0, 0.14));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12.5px;
}
.dsh-mygo-si-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh-mygo-si-tab {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px;
  cursor: pointer;
}
.dsh-mygo-si-tab[aria-selected="true"] {
  background: var(--dsh-accent, #3b82f6);
  color: var(--dsh-accent-fg, #ffffff);
  border-color: transparent;
}
.dsh-mygo-si-table-wrap {
  max-height: 320px;
  overflow-y: auto;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  border-radius: 10px;
}
.dsh-mygo-si-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.dsh-mygo-si-table th,
.dsh-mygo-si-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.15));
  text-align: left;
}
.dsh-mygo-si-table th {
  font-weight: 600;
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
  position: sticky;
  top: 0;
}
.dsh-mygo-si-banner {
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
}
.dsh-mygo-si-banner--error {
  border-color: #ef4444;
  color: #f87171;
}
.dsh-mygo-si-banner--ok {
  border-color: #22c55e;
}
`

function ensureStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(STYLE_TAG_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_TAG_ID
  style.textContent = PANEL_CSS
  document.head.appendChild(style)
}

function renderImportIcon(React: ReactLike, size: number) {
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
    React.createElement('path', { d: 'M12 3v12' }),
    React.createElement('path', { d: 'm7 10 5 5 5-5' }),
    React.createElement('path', { d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }),
  )
}

function createInteractivePanel(bridge: DesktopShellBridge, localeSvc?: LocaleServiceLike) {
  return function SessionImportInteractivePanel(props?: { readonly hideHeading?: boolean }) {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)

    const [scanning, setScanning] = React.useState(false)
    const [importing, setImporting] = React.useState(false)
    const [activeSource, setActiveSource] = React.useState<ImportSourceId | 'all'>('all')
    const [customDir, setCustomDir] = React.useState('')
    const [nativePickerAvailable, setNativePickerAvailable] = React.useState(false)
    const [scanResult, setScanResult] = React.useState<ScanResult | null>(null)
    const [selectedKeys, setSelectedKeys] = React.useState<readonly string[]>([])
    const [importResult, setImportResult] = React.useState<ImportBatchResult | null>(null)
    const [errorMessage, setErrorMessage] = React.useState<string | null>(null)

    React.useEffect(() => {
      ensureStyles()
      let alive = true
      bridge.probe().then((res) => {
        if (alive) setNativePickerAvailable(res.available)
      }).catch(() => {
        if (alive) setNativePickerAvailable(false)
      })
      return () => { alive = false }
    }, [])

    const runScan = async (overrideCustomDir?: string) => {
      setErrorMessage(null)
      setImportResult(null)
      setScanning(true)
      try {
        const body: Record<string, unknown> = {}
        const targetDir = (overrideCustomDir ?? '').trim()
        if (targetDir) body.customDir = targetDir
        const resp = await fetch(resolveApiUrl('scan'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const data = await resp.json() as ScanResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setScanResult(data)
        const actionable = (data.items ?? [])
          .filter((item) => item.status !== 'imported')
          .map((item) => item.key)
        setSelectedKeys(actionable)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        setErrorMessage(t(locale, 'errors.scanFailed', { reason }))
      } finally {
        setScanning(false)
      }
    }

    const handlePickDirectory = async () => {
      setErrorMessage(null)
      const outcome = await bridge.pickDirectory(t(locale, 'customDir.dialogTitle'))
      if (outcome.error) {
        setErrorMessage(t(locale, 'errors.pickFailed', { reason: outcome.error }))
        return
      }
      if (!outcome.canceled && outcome.path) {
        setCustomDir(outcome.path)
        await runScan(outcome.path)
      }
    }

    const handleImportSelected = async () => {
      if (selectedKeys.length === 0) return
      setErrorMessage(null)
      setImporting(true)
      try {
        const resp = await fetch(resolveApiUrl('import'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: [...selectedKeys] }),
        })
        const data = await resp.json() as ImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setImportResult(data)
        // Refresh scan table statuses after import
        const refreshResp = await fetch(resolveApiUrl('scan'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(customDir.trim() ? { customDir: customDir.trim() } : {}),
        })
        if (refreshResp.ok) {
          const refreshed = await refreshResp.json() as ScanResult & { ok?: boolean }
          if (refreshed.ok !== false) {
            setScanResult(refreshed)
          }
        }
        setSelectedKeys([])
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        setErrorMessage(t(locale, 'errors.importFailed', { reason }))
      } finally {
        setImporting(false)
      }
    }

    const visibleItems = scanResult
      ? scanResult.items.filter((item) => activeSource === 'all' || item.source === activeSource)
      : []
    const selectedSet = new Set(selectedKeys)

    const toggleKey = (key: string) => {
      setSelectedKeys((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
      )
    }

    const selectActionable = () => {
      setSelectedKeys(visibleItems.filter((item) => item.status !== 'imported').map((item) => item.key))
    }

    return h(
      'section',
      { className: 'dsh-mygo-si-panel', 'aria-label': t(locale, 'panel.title') },
      !props?.hideHeading
        ? h(
            'header',
            null,
            h('h2', null, t(locale, 'panel.title')),
            h('p', { className: 'dsh-mygo-si-sub' }, t(locale, 'panel.subtitle')),
          )
        : null,
      h(
        'div',
        { className: 'dsh-mygo-si-row' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-si-action dsh-mygo-si-action--primary',
            disabled: scanning || importing,
            onClick: () => { void runScan() },
          },
          scanning ? t(locale, 'actions.scanning') : t(locale, 'actions.scanAll'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-si-action',
            disabled: scanning || importing || visibleItems.length === 0,
            onClick: selectActionable,
          },
          t(locale, 'actions.selectActionable'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-si-action',
            disabled: selectedKeys.length === 0 || importing,
            onClick: () => setSelectedKeys([]),
          },
          t(locale, 'actions.clearSelection'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-mygo-si-action dsh-mygo-si-action--primary',
            disabled: selectedKeys.length === 0 || importing,
            onClick: () => { void handleImportSelected() },
          },
          importing
            ? t(locale, 'actions.importing')
            : t(locale, 'actions.importSelected', { count: selectedKeys.length }),
        ),
      ),
      h(
        'div',
        null,
        h(
          'label',
          { htmlFor: 'dsh-mygo-custom-dir-input', style: { display: 'block', marginBottom: '6px', fontWeight: 500 } },
          t(locale, 'customDir.label'),
        ),
        h(
          'div',
          { className: 'dsh-mygo-si-row' },
          h('input', {
            id: 'dsh-mygo-custom-dir-input',
            className: 'dsh-mygo-si-input',
            type: 'text',
            value: customDir,
            placeholder: t(locale, 'customDir.placeholder'),
            onChange: (ev: { target: { value: string } }) => setCustomDir(ev.target.value),
          }),
          nativePickerAvailable
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-mygo-si-action',
                  disabled: scanning || importing,
                  onClick: () => { void handlePickDirectory() },
                },
                t(locale, 'actions.pickDirectory'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-mygo-si-action',
              disabled: scanning || importing || customDir.trim().length === 0,
              onClick: () => { void runScan(customDir) },
            },
            t(locale, 'actions.scanCustomDir'),
          ),
        ),
        !nativePickerAvailable
          ? h('p', { className: 'dsh-mygo-si-sub' }, t(locale, 'customDir.fallbackNotice'))
          : null,
      ),
      h(
        'div',
        { className: 'dsh-mygo-si-tabs', role: 'tablist' },
        ...SOURCE_OPTIONS.map((src) =>
          h(
            'button',
            {
              key: src,
              type: 'button',
              role: 'tab',
              className: 'dsh-mygo-si-tab',
              'aria-selected': activeSource === src,
              onClick: () => setActiveSource(src),
            },
            t(locale, sourceLabelKey(src)),
          ),
        ),
      ),
      scanResult
        ? h(
            'div',
            { className: 'dsh-mygo-si-banner' },
            t(locale, 'stats.summary', {
              total: scanResult.items.length,
              newCount: scanResult.countsByStatus.new,
              appendableCount: scanResult.countsByStatus.appendable,
              importedCount: scanResult.countsByStatus.imported,
            }),
          )
        : null,
      importResult
        ? h(
            'div',
            { className: 'dsh-mygo-si-banner dsh-mygo-si-banner--ok', role: 'status' },
            h(
              'div',
              null,
              t(locale, 'result.summary', {
                imported: importResult.summary.imported,
                appended: importResult.summary.appended,
                skipped: importResult.summary.skipped,
                failed: importResult.summary.failed,
              }),
            ),
            h('div', { className: 'dsh-mygo-si-sub' }, t(locale, 'result.refreshHint')),
          )
        : null,
      errorMessage
        ? h('div', { className: 'dsh-mygo-si-banner dsh-mygo-si-banner--error', role: 'alert' }, errorMessage)
        : null,
      visibleItems.length === 0
        ? h('p', { className: 'dsh-mygo-si-sub' }, t(locale, 'table.empty'))
        : h(
            'div',
            { className: 'dsh-mygo-si-table-wrap' },
            h(
              'table',
              { className: 'dsh-mygo-si-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', null, t(locale, 'table.select')),
                  h('th', null, t(locale, 'table.source')),
                  h('th', null, t(locale, 'table.title')),
                  h('th', null, t(locale, 'table.messages')),
                  h('th', null, t(locale, 'table.status')),
                ),
              ),
              h(
                'tbody',
                null,
                ...visibleItems.map((item) =>
                  h(
                    'tr',
                    { key: item.key },
                    h(
                      'td',
                      null,
                      h('input', {
                        type: 'checkbox',
                        'aria-label': item.title,
                        checked: selectedSet.has(item.key),
                        disabled: item.status === 'imported',
                        onChange: () => toggleKey(item.key),
                      }),
                    ),
                    h('td', null, t(locale, sourceLabelKey(item.source))),
                    h('td', null, item.title),
                    h('td', null, String(item.messageCount)),
                    h('td', null, t(locale, statusLabelKey(item.status))),
                  ),
                ),
              ),
            ),
          ),
      scanResult && scanResult.warnings.length > 0
        ? h(
            'details',
            null,
            h('summary', null, t(locale, 'warnings.heading', { count: scanResult.warnings.length })),
            h(
              'ul',
              null,
              ...scanResult.warnings.map((w, idx) =>
                h('li', { key: `${w.source}-${idx}` }, `${w.source}: ${w.message}`),
              ),
            ),
          )
        : null,
    )
  }
}

function createSidebarTrigger(
  PanelComponent: (props?: { readonly hideHeading?: boolean }) => unknown,
  localeSvc?: LocaleServiceLike,
) {
  return function SessionImportSidebarTrigger(props: { readonly wide?: boolean }) {
    const React = getReact()
    const h = React.createElement
    const locale = detectActiveLocale(localeSvc)
    const wide = props?.wide !== false
    const [open, setOpen] = React.useState(false)

    React.useEffect(() => {
      ensureStyles()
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
          className: wide ? 'dsh-mygo-si-btn' : 'dsh-mygo-si-btn dsh-mygo-si-btn--rail',
          title: t(locale, 'sidebar.tooltip'),
          'aria-label': t(locale, 'sidebar.button'),
          'data-dsh-mygo-action': 'session-import',
          onClick: () => setOpen(true),
        },
        renderImportIcon(React, wide ? 16 : 18),
        wide ? h('span', null, t(locale, 'sidebar.button')) : null,
      ),
      open
        ? h(
            'div',
            {
              className: 'dsh-mygo-si-backdrop',
              role: 'dialog',
              'aria-modal': true,
              'aria-label': t(locale, 'panel.title'),
              onClick: (ev: { target: unknown; currentTarget: unknown }) => {
                if (ev.target === ev.currentTarget) setOpen(false)
              },
            },
            h(
              'div',
              { className: 'dsh-mygo-si-modal' },
              h(
                'div',
                { className: 'dsh-mygo-si-modal-top' },
                h(
                  'div',
                  null,
                  h('h2', { style: { margin: 0, fontSize: '18px' } }, t(locale, 'panel.title')),
                  h('p', { className: 'dsh-mygo-si-sub' }, t(locale, 'panel.subtitle')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-mygo-si-action',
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

export function apply(ctx: ClientPluginContext): () => void {
  const disposers: Array<() => void> = []
  const bridge = new DesktopShellBridge()

  // 1. Register zh/en dictionaries with real DSH locale service
  if (ctx.locale?.register) {
    const registerDicts = () => {
      const offZh = ctx.locale!.register!(LOCALE_NAMESPACE, 'zh', { ...SESSION_IMPORT_MESSAGES.zh })
      const offEn = ctx.locale!.register!(LOCALE_NAMESPACE, 'en', { ...SESSION_IMPORT_MESSAGES.en })
      return () => {
        if (typeof offZh === 'function') offZh()
        if (typeof offEn === 'function') offEn()
      }
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerDicts, 'dsh-mygo-session-import: dictionaries')
    } else {
      disposers.push(registerDicts())
    }
  } else if (ctx.locale?.registerNamespace) {
    const d = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
      zh: { ...SESSION_IMPORT_MESSAGES.zh },
      en: { ...SESSION_IMPORT_MESSAGES.en },
    })
    if (typeof d === 'function') disposers.push(d)
  }

  // 2. Mount real DSH v0.2.2-rc.5 slots: sidebar footer quick button + Settings section
  if (ctx.slots?.inject && ctx.slots?.register) {
    const PanelComponent = createInteractivePanel(bridge, ctx.locale)
    const SidebarTrigger = createSidebarTrigger(PanelComponent, ctx.locale)

    ctx.slots.inject('sidebar.footer.action', () =>
      ctx.slots!.register(
        {
          name: 'sidebar.footer.action',
          id: SIDEBAR_TRIGGER_ID,
          order: 10,
        },
        SidebarTrigger,
      ),
    )

    ctx.slots.inject('settings.section', () =>
      ctx.slots!.register(
        {
          name: 'settings.section',
          id: SETTINGS_PANEL_ID,
          order: 210,
          label: () => t(detectActiveLocale(ctx.locale), 'panel.title'),
        },
        PanelComponent,
      ),
    )
  }

  // Legacy test-harness compatibility (non-Cordis unit tests only; never touch
  // uninjected `ctx.settings` on a live browser Cordis context).
  if (!ctx.slots && ctx.settings?.registerPanel) {
    const d = ctx.settings.registerPanel({
      id: SETTINGS_PANEL_ID,
      titleKey: 'panel.title',
      namespace: LOCALE_NAMESPACE,
      order: 60,
      bridge,
    })
    if (typeof d === 'function') disposers.push(d)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * - Withdrawn from left sidebar (`sidebar.footer.action` removed).
 * - Registered exclusively in `settings.section` (`id: 'dsh-mygo-session-import'`,
 *   `order: 210`) + `settings.section.icon` (`id: 'dsh-mygo-session-import'`).
 * - Features 7 read-only sources (incl. OMP), Project / Workspace assignment badges
 *   (5 states incl. worktree folding), grouped/flat toggle with tri-state group
 *   checkboxes, `imported`/`similar` dedup badges, sticky bottom summary bar,
 *   default-checked "Place into Settled" integration with `task-sidebar`, and
 *   immediate `ctx.sessions.refresh()` upon import completion.
 *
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
export const LOCALE_NAMESPACE = 'sessionImport'
export const TASK_SIDEBAR_STATE_URL = './api/dsh-mygo/task-sidebar/state'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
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

const UI_STYLE_ID = 'dsh-mygo-session-import-ui-styles'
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

/**
 * Batch-mark newly imported sessions as `settled` via `@dsh-mygo/dsh-task-sidebar`'s
 * Host state route (best-effort with 409 retry; silently skipped if task-sidebar is disabled).
 */
export async function settleImportedSessionsInTaskSidebar(
  sessionIds: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  if (sessionIds.length === 0 || typeof fetchImpl !== 'function') return 0
  const settledIso = new Date().toISOString()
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
      const sessionsPatch: Record<string, { snoozedUntil: null; settledAt: string }> = {}
      for (const sid of sessionIds) {
        sessionsPatch[sid] = { snoozedUntil: null, settledAt: settledIso }
      }
      const patchRes = await fetchImpl(TASK_SIDEBAR_STATE_URL, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ baseRevision: current.revision, sessions: sessionsPatch }),
      })
      if (patchRes.ok) return sessionIds.length
      if (patchRes.status !== 409) return 0
    } catch {
      return 0
    }
  }
  return 0
}

function projectGroupKeyOf(item: ScannedSessionItem): string {
  const ws = item.workspace
  if (!ws || ws.status === 'nocwd') return 'ungrouped:__nocwd'
  if (ws.status === 'matched' && ws.workspaceId) return `matched:${ws.workspaceId}`
  if (ws.status === 'create' && ws.resolvedCwd) return `create:${ws.resolvedCwd}`
  return `missing:${ws.projectLabel ?? ws.originalCwd ?? '__missing'}`
}

function createSessionImportSettingsSection(ctx: ClientPluginContext, bridge: DesktopShellBridge) {
  return function SessionImportInteractivePanel(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const [scanResult, setScanResult] = React.useState<ScanResult | null>(null)
    const [scanning, setScanning] = React.useState(false)
    const [importing, setImporting] = React.useState(false)
    const [sourceFilter, setSourceFilter] = React.useState<ImportSourceId | 'all'>('all')
    const [viewMode, setViewMode] = React.useState<'grouped' | 'flat'>('grouped')
    const [selectedKeys, setSelectedKeys] = React.useState<readonly string[]>([])
    const [settleAfterImport, setSettleAfterImport] = React.useState(true)
    const [customDir, setCustomDir] = React.useState('')
    const [canPickDirectory, setCanPickDirectory] = React.useState(false)
    const [bridgeNotice, setBridgeNotice] = React.useState(false)
    const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
    const [importResult, setImportResult] = React.useState<ImportBatchResult | null>(null)
    const [settledCount, setSettledCount] = React.useState(0)

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
      let cancelled = false
      void bridge.probe().then((caps) => {
        if (!cancelled) {
          setCanPickDirectory(Boolean(caps.pickDirectory))
        }
      })
      return () => {
        cancelled = true
      }
    }, [])

    const runScan = async (overrideCustomDir?: string) => {
      setScanning(true)
      setErrorMsg(null)
      try {
        const dirToUse = overrideCustomDir !== undefined ? overrideCustomDir.trim() : ''
        const resp = await fetch('./api/dsh-mygo/session-import/scan', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(dirToUse ? { customDir: dirToUse } : {}),
        })
        const data = (await resp.json()) as ScanResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setScanResult(data)
        const actionable = data.items.filter((it) => it.status !== 'imported').map((it) => it.key)
        setSelectedKeys(actionable)
      } catch (err) {
        setErrorMsg(t(locale, 'errors.scanFailed', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setScanning(false)
      }
    }

    const handlePickDir = async () => {
      setErrorMsg(null)
      try {
        const picked = await bridge.pickDirectory(t(locale, 'customDir.dialogTitle'))
        if (picked) {
          setCustomDir(picked)
          setBridgeNotice(false)
        } else if (!canPickDirectory) {
          setBridgeNotice(true)
        }
      } catch (err) {
        setErrorMsg(t(locale, 'errors.pickFailed', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleImport = async () => {
      if (selectedKeys.length === 0) return
      setImporting(true)
      setErrorMsg(null)
      setSettledCount(0)
      try {
        const resp = await fetch('./api/dsh-mygo/session-import/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keys: selectedKeys }),
        })
        const data = (await resp.json()) as ImportBatchResult & { ok?: boolean; error?: string }
        if (!resp.ok || data.ok === false) {
          throw new Error(data.error ?? `HTTP ${resp.status}`)
        }
        setImportResult(data)

        // Optionally place newly imported sessions into task-sidebar's Settled section
        if (settleAfterImport) {
          const newTargetIds = data.results
            .filter((r) => r.action === 'imported' && r.targetSessionId)
            .map((r) => r.targetSessionId)
          if (newTargetIds.length > 0) {
            const count = await settleImportedSessionsInTaskSidebar(newTargetIds)
            setSettledCount(count)
          }
        }

        // Immediately refresh DSH sessions & workspaces so imported groups appear without reload
        const sessionsSvc = safeGetService<SessionsRefreshLike>(ctx, 'sessions')
        const workspacesSvc = safeGetService<WorkspacesRefreshLike>(ctx, 'workspaces')
        await Promise.allSettled([
          typeof sessionsSvc?.refresh === 'function' ? sessionsSvc.refresh() : Promise.resolve(),
          typeof workspacesSvc?.refresh === 'function' ? workspacesSvc.refresh() : Promise.resolve(),
        ])

        await runScan(customDir || undefined)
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

    const selectedSet = React.useMemo(() => new Set(selectedKeys), [selectedKeys])

    const toggleKey = (key: string) => {
      setSelectedKeys((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
      )
    }

    const toggleGroupKeys = (keys: readonly string[], checked: boolean) => {
      setSelectedKeys((prev) => {
        const set = new Set(prev)
        for (const k of keys) {
          if (checked) set.add(k)
          else set.delete(k)
        }
        return [...set]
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

    const selectedStats = React.useMemo(() => {
      let newCount = 0
      let appendableCount = 0
      for (const it of allItems) {
        if (!selectedSet.has(it.key)) continue
        if (it.status === 'new') newCount += 1
        else if (it.status === 'appendable') appendableCount += 1
      }
      return { total: newCount + appendableCount, newCount, appendableCount }
    }, [allItems, selectedSet])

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

    const renderRow = (item: ScannedSessionItem) => {
      const isImported = item.status === 'imported'
      const checked = selectedSet.has(item.key)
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
          { style: { fontVariantNumeric: 'tabular-nums' } },
          String(item.messageCount),
        ),
        React.createElement('td', null, t(locale, statusLabelKey(item.status))),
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

      // Primary actions
      React.createElement(
        'div',
        { className: 'dsh-si-toolbar' },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-si-btn dsh-si-btn-primary',
            disabled: scanning,
            onClick: () => void runScan(''),
          },
          scanning ? t(locale, 'actions.scanning') : t(locale, 'actions.scanAll'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-si-btn',
            disabled: visibleItems.length === 0,
            onClick: () =>
              setSelectedKeys(
                visibleItems.filter((it) => it.status !== 'imported').map((it) => it.key),
              ),
          },
          t(locale, 'actions.selectActionable'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-si-btn',
            disabled: selectedKeys.length === 0,
            onClick: () => setSelectedKeys([]),
          },
          t(locale, 'actions.clearSelection'),
        ),
      ),

      // Custom directory picker
      React.createElement(
        'div',
        { className: 'dsh-si-custom-row' },
        React.createElement('input', {
          type: 'text',
          className: 'dsh-si-input',
          value: customDir,
          placeholder: t(locale, 'customDir.placeholder'),
          'aria-label': t(locale, 'customDir.label'),
          onChange: (e: Event) => setCustomDir((e.target as HTMLInputElement).value),
        }),
        React.createElement(
          'button',
          { type: 'button', className: 'dsh-si-btn', onClick: () => void handlePickDir() },
          t(locale, 'actions.pickDirectory'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-si-btn',
            disabled: scanning || !customDir.trim(),
            onClick: () => void runScan(customDir),
          },
          t(locale, 'actions.scanCustomDir'),
        ),
      ),
      bridgeNotice
        ? React.createElement('div', { className: 'dsh-si-banner' }, t(locale, 'customDir.fallbackNotice'))
        : null,

      // Error / scan / import banners
      errorMsg
        ? React.createElement('div', { className: 'dsh-si-banner dsh-si-banner-err', role: 'alert' }, errorMsg)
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
              settledCount > 0
                ? t(locale, 'result.settledHint', { count: settledCount })
                : t(locale, 'result.refreshedHint'),
            ),
          )
        : null,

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
                      React.createElement('input', {
                        type: 'checkbox',
                        checked: allChecked,
                        disabled: actionableKeys.length === 0,
                        ref: (el: HTMLInputElement | null) => {
                          if (el) el.indeterminate = indeterminate
                        },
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
                        React.createElement('th', null, t(locale, 'table.messages')),
                        React.createElement('th', null, t(locale, 'table.status')),
                      ),
                    ),
                    React.createElement('tbody', null, ...group.items.map(renderRow)),
                  ),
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
                    React.createElement('th', null, t(locale, 'table.messages')),
                    React.createElement('th', null, t(locale, 'table.status')),
                  ),
                ),
                React.createElement('tbody', null, ...visibleItems.map(renderRow)),
              ),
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
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          React.createElement(
            'span',
            { style: { fontSize: '12px', fontWeight: 550 } },
            t(locale, 'sticky.selectionSummary', {
              count: selectedStats.total,
              newCount: selectedStats.newCount,
              appendableCount: selectedStats.appendableCount,
            }),
          ),
          React.createElement(
            'label',
            { className: 'dsh-si-check-label' },
            React.createElement('input', {
              type: 'checkbox',
              checked: settleAfterImport,
              onChange: (e: Event) => setSettleAfterImport((e.target as HTMLInputElement).checked),
            }),
            React.createElement('span', null, t(locale, 'actions.settleAfterImport')),
          ),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-si-btn dsh-si-btn-primary',
            disabled: importing || selectedStats.total === 0,
            onClick: () => void handleImport(),
          },
          importing
            ? t(locale, 'actions.importing')
            : t(locale, 'actions.importSelected', { count: selectedStats.total }),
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
    ctx.effect(registerLocales, 'dsh-mygo-session-import:locales')
  } else {
    registerLocales()
  }

  if (!ctx.slots) return
  const Panel = createSessionImportSettingsSection(ctx, bridge)

  // Only settings.section + settings.section.icon (NO sidebar.footer.action)
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_PANEL_ID,
        order: 210,
        label: () => t(detectActiveLocale(ctx.locale), 'panel.title'),
      },
      Panel,
    ),
  )

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: SETTINGS_PANEL_ID,
      },
      ImportSectionIcon,
    ),
  )
}

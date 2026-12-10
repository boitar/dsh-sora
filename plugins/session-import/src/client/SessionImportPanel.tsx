/**
 * Settings panel component for multi-source session import.
 *
 * Strictly zero bare JSX text literals: every visible string is resolved from
 * `locales.ts` (`t(locale, key, params)`).
 * @module @dsh-mygo/dsh-session-import/client/SessionImportPanel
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
  t,
  type SessionImportLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export interface SessionImportPanelProps {
  readonly locale?: string
  readonly bridge?: DesktopShellBridge
  readonly onScan?: (params: { sources?: ImportSourceId[]; customDir?: string }) => Promise<ScanResult>
  readonly onImport?: (keys: string[]) => Promise<ImportBatchResult>
}

export interface SessionImportPanelState {
  readonly scanning: boolean
  readonly importing: boolean
  readonly activeSource: ImportSourceId | 'all'
  readonly customDir: string
  readonly nativePickerAvailable: boolean
  readonly scanResult: ScanResult | null
  readonly selectedKeys: readonly string[]
  readonly importResult: ImportBatchResult | null
  readonly errorMessage: string | null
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

export interface SessionImportViewProps {
  readonly locale?: string
  readonly state: SessionImportPanelState
  readonly onScanAll: () => void
  readonly onScanCustomDir: () => void
  readonly onPickDirectory: () => void
  readonly onCustomDirChange: (nextPath: string) => void
  readonly onSourceFilterChange: (source: ImportSourceId | 'all') => void
  readonly onToggleKey: (key: string) => void
  readonly onSelectActionable: () => void
  readonly onClearSelection: () => void
  readonly onImportSelected: () => void
}

/**
 * Pure presentational TSX settings panel (zero bare JSX text literals).
 * Compatible with React 18+ JSX runtimes mounted by DSH web client slots.
 */
export function SessionImportPanelView(props: SessionImportViewProps) {
  const locale: SupportedLocale = resolveLocale(props.locale)
  const { state } = props
  const visibleItems = state.scanResult
    ? state.scanResult.items.filter((item) =>
        state.activeSource === 'all' || item.source === state.activeSource,
      )
    : []

  const selectedSet = new Set(state.selectedKeys)

  return (
    <section className="dsh-mygo-session-import" aria-label={t(locale, 'panel.title')}>
      <header className="dsh-mygo-session-import__header">
        <h2>{t(locale, 'panel.title')}</h2>
        <p>{t(locale, 'panel.subtitle')}</p>
      </header>

      <div className="dsh-mygo-session-import__toolbar">
        <button
          type="button"
          disabled={state.scanning || state.importing}
          onClick={props.onScanAll}
        >
          {state.scanning ? t(locale, 'actions.scanning') : t(locale, 'actions.scanAll')}
        </button>

        <button
          type="button"
          disabled={state.scanning || state.importing || visibleItems.length === 0}
          onClick={props.onSelectActionable}
        >
          {t(locale, 'actions.selectActionable')}
        </button>

        <button
          type="button"
          disabled={state.selectedKeys.length === 0 || state.importing}
          onClick={props.onClearSelection}
        >
          {t(locale, 'actions.clearSelection')}
        </button>

        <button
          type="button"
          disabled={state.selectedKeys.length === 0 || state.importing}
          onClick={props.onImportSelected}
        >
          {state.importing
            ? t(locale, 'actions.importing')
            : t(locale, 'actions.importSelected', { count: state.selectedKeys.length })}
        </button>
      </div>

      <div className="dsh-mygo-session-import__custom-dir">
        <label htmlFor="dsh-mygo-custom-dir-input">{t(locale, 'customDir.label')}</label>
        <div className="dsh-mygo-session-import__custom-dir-row">
          <input
            id="dsh-mygo-custom-dir-input"
            type="text"
            value={state.customDir}
            placeholder={t(locale, 'customDir.placeholder')}
            onChange={(ev: { target: { value: string } }) => props.onCustomDirChange(ev.target.value)}
          />
          {state.nativePickerAvailable ? (
            <button
              type="button"
              disabled={state.scanning || state.importing}
              onClick={props.onPickDirectory}
            >
              {t(locale, 'actions.pickDirectory')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={state.scanning || state.importing || state.customDir.trim().length === 0}
            onClick={props.onScanCustomDir}
          >
            {t(locale, 'actions.scanCustomDir')}
          </button>
        </div>
        {!state.nativePickerAvailable ? (
          <p className="dsh-mygo-session-import__hint">{t(locale, 'customDir.fallbackNotice')}</p>
        ) : null}
      </div>

      <div className="dsh-mygo-session-import__filters" role="tablist">
        {SOURCE_OPTIONS.map((src) => (
          <button
            key={src}
            type="button"
            role="tab"
            aria-selected={state.activeSource === src}
            onClick={() => props.onSourceFilterChange(src)}
          >
            {t(locale, sourceLabelKey(src))}
          </button>
        ))}
      </div>

      {state.scanResult ? (
        <p className="dsh-mygo-session-import__stats">
          {t(locale, 'stats.summary', {
            total: state.scanResult.items.length,
            newCount: state.scanResult.countsByStatus.new,
            appendableCount: state.scanResult.countsByStatus.appendable,
            importedCount: state.scanResult.countsByStatus.imported,
          })}
        </p>
      ) : null}

      {state.importResult ? (
        <p className="dsh-mygo-session-import__result" role="status">
          {t(locale, 'result.summary', {
            imported: state.importResult.summary.imported,
            appended: state.importResult.summary.appended,
            skipped: state.importResult.summary.skipped,
            failed: state.importResult.summary.failed,
          })}
        </p>
      ) : null}

      {state.errorMessage ? (
        <p className="dsh-mygo-session-import__error" role="alert">
          {state.errorMessage}
        </p>
      ) : null}

      {visibleItems.length === 0 ? (
        <p className="dsh-mygo-session-import__empty">{t(locale, 'table.empty')}</p>
      ) : (
        <table className="dsh-mygo-session-import__table">
          <thead>
            <tr>
              <th>{t(locale, 'table.select')}</th>
              <th>{t(locale, 'table.source')}</th>
              <th>{t(locale, 'table.title')}</th>
              <th>{t(locale, 'table.messages')}</th>
              <th>{t(locale, 'table.status')}</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.map((item) => (
              <tr key={item.key}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={item.title}
                    checked={selectedSet.has(item.key)}
                    disabled={item.status === 'imported'}
                    onChange={() => props.onToggleKey(item.key)}
                  />
                </td>
                <td>{t(locale, sourceLabelKey(item.source))}</td>
                <td>{item.title}</td>
                <td>{String(item.messageCount)}</td>
                <td>{t(locale, statusLabelKey(item.status))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {state.scanResult && state.scanResult.warnings.length > 0 ? (
        <details className="dsh-mygo-session-import__warnings">
          <summary>
            {t(locale, 'warnings.heading', { count: state.scanResult.warnings.length })}
          </summary>
          <ul>
            {state.scanResult.warnings.map((w, idx) => (
              <li key={`${w.source}-${idx}`}>{`${w.source}: ${w.message}`}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}

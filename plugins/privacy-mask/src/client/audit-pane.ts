/**
 * Right Sidebar "Mask Audit" Tab (`sidebar.right.pane.tab` +
 * `sidebar.right.pane.tab.title`) for `@dsh-sora/dsh-privacy-mask`.
 *
 * Features:
 * - 7 / 30 day summary cards (Masked / Restored / Blocked)
 * - Segmented mode switch: By Request (`req`) vs By Value (`val`)
 * - In-memory raw value & metadata search box + Clear All
 * - Single request detail view:
 *     - "Original / Masked" diff vs "Model View Only" toggle
 *     - Blue / Amber / Red placeholder pill highlighting
 *     - Per-hit actions: Eye button (`POST /reveal`) & Never Mask (`POST /allow`)
 *     - Graceful notice when `inMemory === false` after restart/eviction
 *
 * @module @dsh-sora/dsh-privacy-mask/client/audit-pane
 */

import {
  renderHighlightedTokens,
  type AuditRecordItem,
  type AuditSummaryData,
  type AuditValueItem,
  type MaskAction,
  type PrivacyMaskSyncHub,
} from './api.ts'
import { ArrowLeftIcon, AuditIcon, EyeIcon, EyeOffIcon, TrashIcon } from './icons.ts'
import { kindLabel, t, type PrivacyMaskLocaleKey, type SupportedLocale } from './locales.ts'
import type { ReactHooksLike } from './settings-section.ts'

export interface AuditPaneDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: PrivacyMaskSyncHub
}

function formatTs(ts: number): string {
  try {
    const d = new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return ''
  }
}

export function createPrivacyAuditPaneTitle(deps: AuditPaneDeps): () => unknown {
  return function PrivacyAuditPaneTitle(): unknown {
    const React = deps.getReact()
    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    return React.createElement(
      'span',
      {
        title: t(locale, 'audit.tabTitle'),
        style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap', flexShrink: 0 },
      },
      AuditIcon(React, 14),
      React.createElement('span', null, t(locale, 'audit.tabShortTitle')),
    )
  }
}

export function createPrivacyAuditPane(deps: AuditPaneDeps): () => unknown {
  return function PrivacyAuditPane(): unknown {
    const React = deps.getReact()
    const h = React.createElement

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [days, setDays] = React.useState<7 | 30>(7)
    const [mode, setMode] = React.useState<'req' | 'val'>('req')
    const [query, setQuery] = React.useState<string>('')
    const [summary, setSummary] = React.useState<AuditSummaryData | null>(null)
    const [records, setRecords] = React.useState<readonly AuditRecordItem[]>([])
    const [values, setValues] = React.useState<readonly AuditValueItem[]>([])
    const [selectedDetail, setSelectedDetail] = React.useState<AuditRecordItem | null>(null)
    const [viewMode, setViewMode] = React.useState<'diff' | 'model'>('diff')
    const [revealedMap, setRevealedMap] = React.useState<Record<string, string | null>>({})
    const [allowedSet, setAllowedSet] = React.useState<Record<string, boolean>>({})
    const [confirmClear, setConfirmClear] = React.useState<boolean>(false)

    const mountedRef = React.useRef<boolean>(true)
    const tr = (key: PrivacyMaskLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
      t(locale, key, params)

    const refresh = React.useCallback(async () => {
      const [sumRes, listRes] = await Promise.all([
        deps.hub.loadSummary(days),
        deps.hub.loadRecords({ mode, q: query.trim() || undefined, limit: 80 }),
      ])
      if (!mountedRef.current) return
      if (sumRes.ok) setSummary(sumRes.summary)
      if (listRes.ok) {
        if (listRes.mode === 'req') setRecords(listRes.records ?? [])
        else setValues(listRes.values ?? [])
      }
    }, [days, mode, query])

    React.useEffect(() => {
      mountedRef.current = true
      const timer = setTimeout(() => {
        void refresh()
      }, query ? 180 : 0)
      return () => {
        clearTimeout(timer)
      }
    }, [refresh, query])

    React.useEffect(() => {
      mountedRef.current = true
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      const unsubHub = deps.hub.subscribe(() => {
        if (mountedRef.current) void refresh()
      })
      return () => {
        mountedRef.current = false
        unsubLocale()
        unsubHub()
      }
    }, [refresh])

    const handleOpenDetail = async (id: string): Promise<void> => {
      const res = await deps.hub.loadRecordDetail(id)
      if (!mountedRef.current || !res.ok) return
      setSelectedDetail(res.record)
      setRevealedMap({})
    }

    const handleToggleReveal = async (placeholder: string, sessionId?: string): Promise<void> => {
      if (Object.prototype.hasOwnProperty.call(revealedMap, placeholder)) {
        setRevealedMap((prev) => {
          const next = { ...prev }
          delete next[placeholder]
          return next
        })
        return
      }
      const res = await deps.hub.revealPlaceholder(placeholder, sessionId)
      if (!mountedRef.current || !res.ok) return
      setRevealedMap((prev) => ({
        ...prev,
        [placeholder]: res.inMemory ? (res.raw ?? '') : null,
      }))
    }

    const handleAllowPlaceholder = async (placeholder: string, sessionId?: string): Promise<void> => {
      const res = await deps.hub.allowValue({ placeholder, sessionId })
      if (!mountedRef.current || !res.ok) return
      setAllowedSet((prev) => ({ ...prev, [placeholder]: true }))
    }

    const handleClear = async (): Promise<void> => {
      if (!confirmClear) {
        setConfirmClear(true)
        return
      }
      setConfirmClear(false)
      await deps.hub.clearRecords()
      if (!mountedRef.current) return
      setSelectedDetail(null)
      setRecords([])
      setValues([])
      void refresh()
    }

    // ── Single Request Detail View ──────────────────────────────────────────
    if (selectedDetail) {
      const actionMap: Record<string, MaskAction> = {}
      for (const hit of selectedDetail.hits) actionMap[hit.placeholder] = hit.action

      return h(
        'div',
        { className: 'dsh-pm-audit', 'data-pm-audit-detail': selectedDetail.id },
        h(
          'div',
          { className: 'dsh-pm-audit-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              onClick: () => setSelectedDetail(null),
            },
            ArrowLeftIcon(React, 13),
            tr('audit.back'),
          ),
          h('span', { className: 'dsh-pm-notice' }, `${selectedDetail.provider} / ${selectedDetail.model}`),
        ),

        selectedDetail.rulesOnly
          ? h('div', { className: 'dsh-pm-rules-only-badge', 'data-pm-rules-only': 'true' }, tr('audit.rulesOnlyNotice'))
          : null,

        !selectedDetail.inMemory
          ? h('div', { className: 'dsh-pm-notice', 'data-pm-evicted-notice': 'true' }, tr('audit.evictedNotice'))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h(
                'div',
                { className: 'dsh-pm-seg' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-seg-btn',
                    'data-active': viewMode === 'diff' ? 'true' : 'false',
                    onClick: () => setViewMode('diff'),
                  },
                  tr('audit.viewDiff'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-seg-btn',
                    'data-active': viewMode === 'model' ? 'true' : 'false',
                    onClick: () => setViewMode('model'),
                  },
                  tr('audit.viewModel'),
                ),
              ),
              viewMode === 'diff' && selectedDetail.originalPreview
                ? h(
                    'div',
                    null,
                    h('div', { className: 'dsh-pm-pop-label' }, tr('audit.originalLabel')),
                    h('div', { className: 'dsh-pm-preview-box' }, selectedDetail.originalPreview),
                  )
                : null,
              selectedDetail.maskedPreview
                ? h(
                    'div',
                    null,
                    h('div', { className: 'dsh-pm-pop-label' }, tr('audit.maskedLabel')),
                    h(
                      'div',
                      { className: 'dsh-pm-preview-box' },
                      ...renderHighlightedTokens(selectedDetail.maskedPreview, actionMap, (nk, content, act, idx) =>
                        nk === 'text'
                          ? content
                          : h('span', { key: `dt-${idx}`, className: `dsh-pm-tok dsh-pm-tok-${act ?? 'mask'}` }, content),
                      ),
                    ),
                  )
                : null,
            ),

        h('div', { className: 'dsh-pm-pop-label' }, tr('audit.hitsHeading')),
        h(
          'div',
          { className: 'dsh-pm-audit-list' },
          ...selectedDetail.hits.map((hit) => {
            const hasRevealed = Object.prototype.hasOwnProperty.call(revealedMap, hit.placeholder)
            const revealedVal = revealedMap[hit.placeholder]
            const isAllowed = Boolean(allowedSet[hit.placeholder])
            return h(
              'div',
              { key: hit.placeholder, className: 'dsh-pm-hit-card' },
              h(
                'div',
                { className: 'dsh-pm-hit-top' },
                h('span', { className: `dsh-pm-tok dsh-pm-tok-${hit.action}` }, hit.placeholder),
                h('span', { className: 'dsh-pm-notice' }, kindLabel(locale, hit.kind)),
                h('span', { className: 'dsh-pm-badge-ext', style: { marginLeft: 0 } }, tr(`sandbox.source.${hit.by}` as PrivacyMaskLocaleKey)),
                h('code', { style: { fontSize: '11px' } }, hit.headPreview),
              ),
              h(
                'div',
                { className: 'dsh-pm-toolbar' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-btn dsh-pm-btn-sm',
                    'data-pm-reveal': hit.placeholder,
                    onClick: () => { void handleToggleReveal(hit.placeholder, selectedDetail.sessionId) },
                  },
                  hasRevealed ? EyeOffIcon(React, 12) : EyeIcon(React, 12),
                  hasRevealed ? tr('audit.hideRaw') : tr('audit.reveal'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-btn dsh-pm-btn-sm',
                    disabled: isAllowed || !selectedDetail.inMemory,
                    'data-pm-allow': hit.placeholder,
                    onClick: () => { void handleAllowPlaceholder(hit.placeholder, selectedDetail.sessionId) },
                  },
                  isAllowed ? tr('audit.allowed') : tr('audit.allow'),
                ),
              ),
              hasRevealed
                ? h(
                    'div',
                    { className: 'dsh-pm-raw-reveal', 'data-pm-revealed-value': hit.placeholder },
                    revealedVal === null ? tr('audit.notInMemory') : revealedVal,
                  )
                : null,
            )
          }),
        ),
      )
    }

    // ── Summary & List View ─────────────────────────────────────────────────
    return h(
      'div',
      { className: 'dsh-pm-audit', 'data-pm-audit-pane': 'true' },
      h(
        'div',
        { className: 'dsh-pm-audit-head' },
        h(
          'div',
          { className: 'dsh-pm-seg', style: { width: '140px' } },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-seg-btn',
              'data-active': days === 7 ? 'true' : 'false',
              onClick: () => setDays(7),
            },
            tr('audit.days7'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-seg-btn',
              'data-active': days === 30 ? 'true' : 'false',
              onClick: () => setDays(30),
            },
            tr('audit.days30'),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-pm-btn dsh-pm-btn-sm dsh-pm-btn-danger',
            'data-pm-clear-records': 'true',
            onClick: () => { void handleClear() },
          },
          TrashIcon(React, 12),
          confirmClear ? tr('audit.clearConfirm') : tr('audit.clear'),
        ),
      ),

      h(
        'div',
        { className: 'dsh-pm-stats-grid' },
        h(
          'div',
          { className: 'dsh-pm-stat-card' },
          h('span', { className: 'dsh-pm-stat-val' }, String(summary?.totalMasked ?? 0)),
          h('span', { className: 'dsh-pm-stat-lbl' }, tr('audit.statMasked')),
        ),
        h(
          'div',
          { className: 'dsh-pm-stat-card' },
          h('span', { className: 'dsh-pm-stat-val' }, String(summary?.totalPutBack ?? 0)),
          h('span', { className: 'dsh-pm-stat-lbl' }, tr('audit.statPutBack')),
        ),
        h(
          'div',
          { className: 'dsh-pm-stat-card' },
          h('span', { className: 'dsh-pm-stat-val' }, String(summary?.blockedRequests ?? 0)),
          h('span', { className: 'dsh-pm-stat-lbl' }, tr('audit.statBlocked')),
        ),
      ),

      h(
        'div',
        { className: 'dsh-pm-seg' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-pm-seg-btn',
            'data-active': mode === 'req' ? 'true' : 'false',
            onClick: () => setMode('req'),
          },
          tr('audit.modeReq'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-pm-seg-btn',
            'data-active': mode === 'val' ? 'true' : 'false',
            onClick: () => setMode('val'),
          },
          tr('audit.modeVal'),
        ),
      ),

      h('input', {
        type: 'search',
        className: 'dsh-pm-input',
        value: query,
        placeholder: tr('audit.searchPlaceholder'),
        'data-pm-audit-search': 'true',
        onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
      }),

      mode === 'req'
        ? records.length === 0
          ? h('div', { className: 'dsh-pm-notice', style: { textAlign: 'center', padding: '16px 8px' } }, tr('audit.empty'))
          : h(
              'div',
              { className: 'dsh-pm-audit-list' },
              ...records.map((rec) =>
                h(
                  'button',
                  {
                    key: rec.id,
                    type: 'button',
                    className: 'dsh-pm-audit-row',
                    'data-pm-audit-row': rec.id,
                    onClick: () => { void handleOpenDetail(rec.id) },
                  },
                  h(
                    'div',
                    { className: 'dsh-pm-audit-meta' },
                    h('span', null, `${rec.provider} · ${rec.model}`),
                    h('span', null, formatTs(rec.ts)),
                  ),
                  h(
                    'div',
                    { className: 'dsh-pm-chips' },
                    rec.blocked
                      ? h('span', { className: 'dsh-pm-tok dsh-pm-tok-block' }, tr('audit.blockedTag'))
                      : null,
                    ...rec.hits.slice(0, 4).map((hit) =>
                      h('span', { key: hit.placeholder, className: `dsh-pm-tok dsh-pm-tok-${hit.action}` }, hit.kind),
                    ),
                    h(
                      'span',
                      { className: 'dsh-pm-notice' },
                      tr('audit.hitsCount', { count: rec.maskedCount + (rec.blocked ? 1 : 0) }),
                    ),
                  ),
                ),
              ),
            )
        : values.length === 0
          ? h('div', { className: 'dsh-pm-notice', style: { textAlign: 'center', padding: '16px 8px' } }, tr('audit.empty'))
          : h(
              'div',
              { className: 'dsh-pm-audit-list' },
              ...values.map((val) => {
                const hasRevealed = Object.prototype.hasOwnProperty.call(revealedMap, val.placeholder)
                const revealedVal = revealedMap[val.placeholder]
                const isAllowed = Boolean(allowedSet[val.placeholder])
                return h(
                  'div',
                  { key: val.placeholder, className: 'dsh-pm-hit-card' },
                  h(
                    'div',
                    { className: 'dsh-pm-hit-top' },
                    h('span', { className: `dsh-pm-tok dsh-pm-tok-${val.action}` }, val.placeholder),
                    h('span', { className: 'dsh-pm-notice' }, kindLabel(locale, val.kind)),
                    h('span', { className: 'dsh-pm-badge-ext', style: { marginLeft: 0 } }, tr(`sandbox.source.${val.by}` as PrivacyMaskLocaleKey)),
                  ),
                  h(
                    'div',
                    { className: 'dsh-pm-audit-meta' },
                    h('code', null, val.headPreview),
                    h('span', null, `${tr('audit.hitsCount', { count: val.totalCount })} · ${tr('audit.reqCount', { count: val.requestCount })}`),
                  ),
                  h(
                    'div',
                    { className: 'dsh-pm-toolbar' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-pm-btn dsh-pm-btn-sm',
                        onClick: () => { void handleToggleReveal(val.placeholder, val.sessionId) },
                      },
                      hasRevealed ? EyeOffIcon(React, 12) : EyeIcon(React, 12),
                      hasRevealed ? tr('audit.hideRaw') : tr('audit.reveal'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-pm-btn dsh-pm-btn-sm',
                        disabled: isAllowed || !val.inMemory,
                        onClick: () => { void handleAllowPlaceholder(val.placeholder, val.sessionId) },
                      },
                      isAllowed ? tr('audit.allowed') : tr('audit.allow'),
                    ),
                  ),
                  hasRevealed
                    ? h(
                        'div',
                        { className: 'dsh-pm-raw-reveal' },
                        revealedVal === null ? tr('audit.notInMemory') : revealedVal,
                      )
                    : null,
                )
              }),
            ),
    )
  }
}

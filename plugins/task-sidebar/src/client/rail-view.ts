/**
 * Dedicated 56px collapsed Rail component (`TaskSidebarRail`) for
 * `@dsh-sora/dsh-task-sidebar`.
 *
 * Isolating Rail rendering into its own child component ensures parent
 * `TaskSidebarBrowser` never executes conditional Hooks when toggling
 * `wide: true <-> false` (#7 P0 Rules of Hooks fix).
 *
 * @module @dsh-sora/dsh-task-sidebar/client/rail-view
 */

import { type ViewMode } from '../core/rules.ts'
import { t, type SupportedLocale } from './locales.ts'
import { getReact, ICONS, IconSvg, type EnrichedSession } from './react-bridge.ts'

export interface TaskSidebarRailProps {
  readonly locale: SupportedLocale
  readonly viewMode: ViewMode
  readonly attentionCount: number
  readonly railSearchOpen: boolean
  readonly searchQuery: string
  readonly searchInputRef: { current: HTMLInputElement | null }
  readonly activePreview: readonly EnrichedSession[]
  readonly onExpandSidebar?: () => void
  readonly onToggleRailSearch: () => void
  readonly onCloseRailSearch: () => void
  readonly onChangeSearchQuery: (next: string) => void
  readonly renderSearchResults: () => unknown
  readonly renderPreviewRow: (session: EnrichedSession, idx: number) => unknown
}

export function TaskSidebarRail(props: TaskSidebarRailProps): unknown {
  const React = getReact()
  const {
    locale,
    viewMode,
    attentionCount,
    railSearchOpen,
    searchQuery,
    searchInputRef,
    activePreview,
    onExpandSidebar,
    onToggleRailSearch,
    onCloseRailSearch,
    onChangeSearchQuery,
    renderSearchResults,
    renderPreviewRow,
  } = props

  return React.createElement(
    'div',
    { className: 'dsh-ts-rail', 'data-task-sidebar-rail': 'true' },
    React.createElement(
      'button',
      {
        type: 'button',
        className: 'dsh-ts-rail-btn',
        title:
          attentionCount > 0
            ? `${t(locale, 'rail.expand')} · ${t(locale, 'rail.attentionCount', { count: attentionCount })}`
            : t(locale, 'rail.expand'),
        'aria-label': t(locale, 'rail.expand'),
        onClick: () => onExpandSidebar?.(),
      },
      IconSvg(React, 16, viewMode === 'status' ? ICONS.inbox : ICONS.folder),
      attentionCount > 0
        ? React.createElement(
            'span',
            { className: 'dsh-ts-rail-badge' },
            attentionCount > 99 ? '99+' : String(attentionCount),
          )
        : null,
    ),
    React.createElement(
      'button',
      {
        type: 'button',
        className: 'dsh-ts-rail-btn',
        title: t(locale, 'rail.search'),
        'aria-label': t(locale, 'rail.search'),
        onClick: onToggleRailSearch,
      },
      IconSvg(React, 16, ICONS.search),
    ),
    railSearchOpen
      ? React.createElement(
          'div',
          {
            className: 'dsh-ts-rail-flyout',
            'data-dsh-ts-popover': 'true',
            onBlur: (e: FocusEvent) => {
              const nextTarget = e.relatedTarget as Node | null
              if (
                !(e.currentTarget as HTMLElement).contains(nextTarget) &&
                !searchQuery.trim()
              ) {
                onCloseRailSearch()
              }
            },
          },
          React.createElement(
            'div',
            { className: 'dsh-ts-search-bar', style: { margin: '0 0 6px 0' } },
            IconSvg(React, 13, ICONS.search),
            React.createElement('input', {
              ref: searchInputRef,
              type: 'text',
              className: 'dsh-ts-search-input',
              value: searchQuery,
              placeholder: t(locale, 'search.placeholder'),
              onChange: (e: Event) => onChangeSearchQuery((e.target as HTMLInputElement).value),
              onKeyDown: (e: KeyboardEvent) => {
                if (e.key === 'Escape') {
                  onCloseRailSearch()
                }
              },
            }),
            searchQuery
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ts-icon-btn',
                    title: t(locale, 'search.clear'),
                    'aria-label': t(locale, 'search.clear'),
                    onClick: () => onChangeSearchQuery(''),
                  },
                  IconSvg(React, 12, ICONS.close),
                )
              : null,
          ),
          React.createElement(
            'div',
            { className: 'dsh-ts-list', style: { padding: 0 } },
            searchQuery.trim()
              ? renderSearchResults()
              : activePreview.slice(0, 8).map((s, idx) => renderPreviewRow(s, idx)),
          ),
        )
      : null,
  )
}

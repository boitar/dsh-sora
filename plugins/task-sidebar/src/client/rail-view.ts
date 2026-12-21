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
import { getReact, ICONS, IconSvg } from './react-bridge.ts'

export interface TaskSidebarRailProps {
  readonly locale: SupportedLocale
  readonly viewMode: ViewMode
  readonly attentionCount: number
  readonly onExpandSidebar?: () => void
  readonly onOpenCommandSearch: () => void
}

export function TaskSidebarRail(props: TaskSidebarRailProps): unknown {
  const React = getReact()
  const {
    locale,
    viewMode,
    attentionCount,
    onExpandSidebar,
    onOpenCommandSearch,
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
        title: t(locale, 'header.search'),
        'aria-label': t(locale, 'header.search'),
        onClick: onOpenCommandSearch,
      },
      IconSvg(React, 16, ICONS.search),
    ),
  )
}

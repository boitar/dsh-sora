/**
 * 350ms delayed session detail hover card rendered safely outside the sidebar
 * via `document.body` Portal (with viewport-boundary clamping and zero
 * `dangerouslySetInnerHTML`).
 *
 * @module @dsh-sora/dsh-task-sidebar/client/hover-card
 */

import { parseIsoMs, type TaskSessionMeta } from '../core/rules.ts'
import type { SidebarGitHeadInfo } from './git-heads-client.ts'
import { t, type SupportedLocale } from './locales.ts'
import {
  formatExactDateTime,
  formatSnoozeTarget,
  getReact,
  getReactDom,
  type EnrichedSession,
} from './react-bridge.ts'

export const HOVER_CARD_DELAY_MS = 350
export const HOVER_CARD_WIDTH = 284
export const HOVER_CARD_EST_HEIGHT = 176
export const HOVER_CARD_MARGIN = 10

export interface HoverAnchorRect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

export interface HoverCardPosition {
  readonly left: number
  readonly top: number
}

export function computeHoverCardPosition(
  anchor: HoverAnchorRect,
  viewportWidth: number,
  viewportHeight: number,
  cardWidth: number = HOVER_CARD_WIDTH,
  cardHeight: number = HOVER_CARD_EST_HEIGHT,
): HoverCardPosition {
  const vw = Math.max(320, viewportWidth)
  const vh = Math.max(240, viewportHeight)

  // Prefer placing outside the sidebar to the right; flip left if clipped
  let left = anchor.right + HOVER_CARD_MARGIN
  if (left + cardWidth > vw - 8) {
    left = Math.max(8, anchor.left - cardWidth - HOVER_CARD_MARGIN)
  }
  left = Math.max(8, Math.min(left, vw - cardWidth - 8))

  // Align top with row, clamping inside viewport height
  const maxTop = Math.max(8, vh - cardHeight - 8)
  const top = Math.max(8, Math.min(anchor.top - 4, maxTop))

  return { left, top }
}

export interface SessionHoverCardProps {
  readonly session: EnrichedSession
  readonly meta: TaskSessionMeta | undefined
  readonly statusLabel: string
  readonly anchor: HoverAnchorRect
  readonly locale: SupportedLocale
  readonly gitHead?: SidebarGitHeadInfo | null
}

export function SessionHoverCard(props: SessionHoverCardProps): unknown {
  const React = getReact()
  const { session, meta, statusLabel, anchor, locale, gitHead } = props
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const pos = computeHoverCardPosition(anchor, vw, vh)

  const settledMs = parseIsoMs(meta?.settledAt)
  // Prefer session.cwd over workspacePath so isolated worktree sessions display their real worktree directory
  const pathText = session.cwd || session.workspacePath || null
  const hasGitHead = Boolean(gitHead && gitHead.isGitRepo && (gitHead.currentBranch || gitHead.detached))
  const branchText = hasGitHead
    ? t(
        locale,
        gitHead!.isWorktree ? 'hover.envWorktreeBranch' : 'hover.envLocalBranch',
        { branch: gitHead!.currentBranch || t(locale, 'git.detachedShort') },
      )
    : null
  const errorText = session.hasError
    ? session.errorSummary || t(locale, 'hover.defaultErrorSummary')
    : null

  const card = React.createElement(
    'div',
    {
      className: 'dsh-ts-hover-card',
      role: 'tooltip',
      'data-dsh-ts-hover-card': 'true',
      style: {
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        width: `${HOVER_CARD_WIDTH}px`,
      },
    },
    React.createElement('div', { className: 'dsh-ts-hover-card-title' }, session.title),
    React.createElement(
      'div',
      { className: 'dsh-ts-hover-card-grid' },
      React.createElement(
        'div',
        { className: 'dsh-ts-hover-card-row' },
        React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.status')),
        React.createElement(
          'span',
          {
            className: 'dsh-ts-hover-card-value',
            'data-error': session.hasError ? 'true' : undefined,
          },
          statusLabel,
        ),
      ),
      React.createElement(
        'div',
        { className: 'dsh-ts-hover-card-row' },
        React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.workspace')),
        React.createElement('span', { className: 'dsh-ts-hover-card-value' }, session.workspaceTitle),
      ),
      branchText
        ? React.createElement(
            'div',
            { className: 'dsh-ts-hover-card-row', 'data-dsh-ts-hover-branch-row': 'true' },
            React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.branchEnv')),
            React.createElement(
              'span',
              {
                className: 'dsh-ts-hover-card-value dsh-ts-hover-card-branch',
                'data-dsh-ts-hover-branch': 'true',
                'data-worktree': gitHead?.isWorktree ? 'true' : 'false',
                title: branchText,
              },
              branchText,
            ),
          )
        : null,
      pathText
        ? React.createElement(
            'div',
            { className: 'dsh-ts-hover-card-row' },
            React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.path')),
            React.createElement(
              'span',
              { className: 'dsh-ts-hover-card-value dsh-ts-hover-card-path' },
              pathText,
            ),
          )
        : null,
      React.createElement(
        'div',
        { className: 'dsh-ts-hover-card-row' },
        React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.lastActive')),
        React.createElement(
          'span',
          { className: 'dsh-ts-hover-card-value dsh-ts-tabular' },
          formatExactDateTime(session.lastActivityAt),
        ),
      ),
      settledMs !== null
        ? React.createElement(
            'div',
            { className: 'dsh-ts-hover-card-row' },
            React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.settledAt')),
            React.createElement(
              'span',
              { className: 'dsh-ts-hover-card-value dsh-ts-tabular' },
              formatExactDateTime(settledMs),
            ),
          )
        : null,
      meta?.snoozedUntil
        ? React.createElement(
            'div',
            { className: 'dsh-ts-hover-card-row' },
            React.createElement('span', { className: 'dsh-ts-hover-card-label' }, t(locale, 'hover.snoozedUntil')),
            React.createElement(
              'span',
              { className: 'dsh-ts-hover-card-value dsh-ts-tabular' },
              formatSnoozeTarget(meta.snoozedUntil, locale, { includeTime: true }),
            ),
          )
        : null,
    ),
    errorText
      ? React.createElement(
          'div',
          { className: 'dsh-ts-hover-card-error' },
          React.createElement('span', { className: 'dsh-ts-hover-card-error-label' }, t(locale, 'hover.errorSummary')),
          React.createElement('span', { className: 'dsh-ts-hover-card-error-text' }, errorText),
        )
      : null,
  )

  const reactDom = getReactDom()
  if (reactDom && typeof reactDom.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
    return reactDom.createPortal(card, document.body)
  }
  return card
}

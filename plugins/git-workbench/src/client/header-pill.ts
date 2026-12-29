/**
 * Compact session-header Git branch capsule (`conversation.session.header.utilities`,
 * `order: 12`) for `@dsh-sora/dsh-git-workbench`.
 *
 * Shows current Git branch + dirty/conflict dot when the active session is
 * inside a Git repository, and toggles the rightbar Git Workbench tab on click.
 * Hides cleanly on empty Hero, global panels, or non-Git directories.
 *
 * @module @dsh-sora/dsh-git-workbench/client/header-pill
 */

import {
  resolveSessionWorkingContext,
  type ClientGitInspect,
  type GitWorkbenchClientHub,
  type SessionScopedSlotProps,
} from './api.ts'
import type { ReactHooksLike } from './git-pane.ts'
import { GitBranchIcon } from './icons.ts'
import { t, type SupportedLocale } from './locales.ts'

export const HEADER_UTILITIES_SLOT = 'conversation.session.header.utilities'
export const HEADER_BRANCH_PILL_ID = 'dsh-sora-git-branch-pill'
export const HEADER_BRANCH_PILL_ORDER = 12

export interface HeaderPillSlotProps extends SessionScopedSlotProps {
  readonly hideChrome?: boolean
  readonly usePanelInfo?: <T>(selector: (info: { readonly activePanelId?: string | null }) => T) => T
}

export interface HeaderPillDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: GitWorkbenchClientHub
  readonly readFallbackCwd?: (sessionId?: string) => string
  readonly onToggleGitPane: () => void
  readonly isGitPaneActive: () => boolean
}

export function createGitHeaderBranchPill(deps: HeaderPillDeps): (props?: HeaderPillSlotProps) => unknown {
  return function GitHeaderBranchPill(props?: HeaderPillSlotProps): unknown {
    const React = deps.getReact()
    const h = React.createElement

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [inspect, setInspect] = React.useState<ClientGitInspect | null>(null)
    const mountedRef = React.useRef<boolean>(true)
    const requestGenRef = React.useRef<number>(0)
    const activeCwdRef = React.useRef<string>('')
    const activeSessionIdRef = React.useRef<string | undefined>(undefined)

    const panelInfo = typeof props?.usePanelInfo === 'function' ? props.usePanelInfo((info) => info) : undefined
    const sessionSnap = typeof props?.useSession === 'function' ? props.useSession((s) => s) : undefined
    const sessionsSnap = typeof props?.useSessions === 'function' ? props.useSessions((s) => s) : undefined
    const workspacesSnap = typeof props?.useWorkspaces === 'function' ? props.useWorkspaces((w) => w) : undefined

    const resolved = resolveSessionWorkingContext({
      propSessionId: props?.sessionId,
      injectedSessionId: props?.injectedSessionId,
      sessionSnap,
      sessionsSnap,
      workspacesSnap,
      readFallbackCwd: deps.readFallbackCwd,
    })
    const sessionId = resolved.sessionId
    const sessionCwd = resolved.cwd

    React.useEffect(() => {
      mountedRef.current = true
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      return () => {
        mountedRef.current = false
        requestGenRef.current += 1
        unsubLocale()
      }
    }, [])

    React.useEffect(() => {
      let cancelled = false
      const run = () => {
        const effectiveCwd = deps.hub.getEffectiveCwd() || sessionCwd
        const cwdChanged = activeCwdRef.current !== effectiveCwd
        const sessionChanged = activeSessionIdRef.current !== sessionId
        activeCwdRef.current = effectiveCwd
        activeSessionIdRef.current = sessionId
        const reqGen = ++requestGenRef.current
        if (cwdChanged || sessionChanged) {
          setInspect(null)
        }
        if (!effectiveCwd) {
          if (!cancelled && mountedRef.current) setInspect(null)
          return
        }
        void deps.hub
          .inspectCached(effectiveCwd)
          .then((res) => {
            if (
              !cancelled &&
              mountedRef.current &&
              requestGenRef.current === reqGen &&
              activeCwdRef.current === effectiveCwd &&
              activeSessionIdRef.current === sessionId
            ) {
              setInspect(res)
            }
          })
          .catch(() => {
            if (
              !cancelled &&
              mountedRef.current &&
              requestGenRef.current === reqGen &&
              activeCwdRef.current === effectiveCwd &&
              activeSessionIdRef.current === sessionId
            ) {
              setInspect(null)
            }
          })
      }
      const unsubHub = deps.hub.subscribe(run)
      const notified =
        sessionId || sessionCwd
          ? deps.hub.setActiveSessionContext(sessionId, sessionCwd)
          : false
      if (!notified) {
        run()
      }
      return () => {
        cancelled = true
        requestGenRef.current += 1
        unsubHub()
      }
    }, [sessionId, sessionCwd])

    const targetCwd = activeCwdRef.current || deps.hub.getEffectiveCwd() || sessionCwd
    const snapshotMatchesCwd = Boolean(
      inspect &&
        activeSessionIdRef.current === sessionId &&
        (!targetCwd || !inspect.cwd || inspect.cwd === targetCwd),
    )

    if (
      props?.hideChrome === true ||
      (panelInfo?.activePanelId !== undefined && panelInfo.activePanelId !== null) ||
      !sessionId ||
      resolved.blank === true ||
      !inspect ||
      !inspect.isGitRepo ||
      !snapshotMatchesCwd
    ) {
      return null
    }

    const branchLabel = inspect.detached ? t(locale, 'pane.detachedHead') : (inspect.currentBranch ?? '')
    const hasConflict = inspect.conflictKind !== 'none'
    const hasChanges = inspect.totalChanged > 0
    const active = deps.isGitPaneActive()

    return h(
      'button',
      {
        type: 'button',
        className: 'dsh-gw-header-pill',
        'data-gw-header-pill': 'true',
        'data-active': active ? 'true' : 'false',
        title: t(locale, 'pane.headerPillTitle', { branch: branchLabel }),
        'aria-label': t(locale, 'pane.headerPillTitle', { branch: branchLabel }),
        onClick: deps.onToggleGitPane,
      },
      GitBranchIcon(React, 13),
      h('span', { className: 'dsh-gw-header-pill-name' }, branchLabel),
      inspect.isWorktree
        ? h(
            'span',
            {
              className: 'dsh-gw-header-pill-wt',
              'data-gw-header-pill-wt': 'true',
              title: t(locale, 'pane.worktreeBadge'),
            },
            t(locale, 'pane.worktreeShort'),
          )
        : null,
      hasChanges
        ? h(
            'span',
            {
              className: 'dsh-gw-header-pill-count',
              'data-gw-header-pill-count': 'true',
              title: t(locale, 'pane.headerPillChanges', { count: inspect.totalChanged }),
            },
            String(inspect.totalChanged),
          )
        : null,
      hasConflict || hasChanges
        ? h('span', {
            className: 'dsh-gw-header-pill-dot',
            'data-conflict': hasConflict ? 'true' : 'false',
            title: t(locale, 'pane.headerPillChanges', { count: inspect.totalChanged }),
          })
        : null,
    )
  }
}

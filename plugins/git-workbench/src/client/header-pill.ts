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
  fastInspectToPartialInspect,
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

        const isFresh = (): boolean =>
          !cancelled &&
          mountedRef.current &&
          requestGenRef.current === reqGen &&
          activeCwdRef.current === effectiveCwd &&
          activeSessionIdRef.current === sessionId

        if (!effectiveCwd) {
          if (!cancelled && mountedRef.current) setInspect(null)
          return
        }

        const cachedFull = deps.hub.getCachedInspect(effectiveCwd)
        if (cwdChanged || sessionChanged) {
          setInspect(cachedFull ?? null)
        } else if (cachedFull) {
          setInspect(cachedFull)
        }

        let fullResolved = false
        if (!cachedFull) {
          void deps.hub
            .inspectFastCached(effectiveCwd)
            .then((fast) => {
              if (!fullResolved && fast && isFresh()) {
                setInspect(fastInspectToPartialInspect(fast))
              }
            })
            .catch(() => {})
        }

        const fullPromise = cachedFull
          ? deps.hub.inspect(effectiveCwd)
          : deps.hub.inspectCached(effectiveCwd)
        void fullPromise
          .then((res) => {
            fullResolved = true
            if (isFresh()) {
              setInspect(res)
            }
          })
          .catch(() => {
            fullResolved = true
            if (isFresh() && !cachedFull) {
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

    const switchingContext =
      activeSessionIdRef.current !== sessionId ||
      (Boolean(sessionCwd) &&
        Boolean(activeCwdRef.current) &&
        activeCwdRef.current !== sessionCwd &&
        deps.hub.getEffectiveCwd() === activeCwdRef.current)
    const swrCached = switchingContext && sessionCwd ? deps.hub.getCachedInspect(sessionCwd) : null
    const renderInspect = switchingContext ? swrCached : inspect
    const targetCwd = switchingContext
      ? sessionCwd
      : (activeCwdRef.current || deps.hub.getEffectiveCwd() || sessionCwd)
    const snapshotMatchesCwd = Boolean(
      renderInspect &&
        (!targetCwd || !renderInspect.cwd || renderInspect.cwd === targetCwd),
    )

    if (
      props?.hideChrome === true ||
      (panelInfo?.activePanelId !== undefined && panelInfo.activePanelId !== null) ||
      !sessionId ||
      resolved.blank === true ||
      !renderInspect ||
      !renderInspect.isGitRepo ||
      !snapshotMatchesCwd
    ) {
      return null
    }

    const branchLabel = renderInspect.detached
      ? (renderInspect.currentBranch && renderInspect.currentBranch !== 'HEAD'
          ? renderInspect.currentBranch
          : t(locale, 'pane.detachedHead'))
      : (renderInspect.currentBranch ?? '')
    const hasConflict = renderInspect.conflictKind !== 'none'
    const hasChanges = renderInspect.totalChanged > 0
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
      renderInspect.isWorktree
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
              title: t(locale, 'pane.headerPillChanges', { count: renderInspect.totalChanged }),
            },
            String(renderInspect.totalChanged),
          )
        : null,
      hasConflict || hasChanges
        ? h('span', {
            className: 'dsh-gw-header-pill-dot',
            'data-conflict': hasConflict ? 'true' : 'false',
            title: t(locale, 'pane.headerPillChanges', { count: renderInspect.totalChanged }),
          })
        : null,
    )
  }
}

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

import type { ClientGitInspect, GitWorkbenchClientHub } from './api.ts'
import type { ReactHooksLike } from './git-pane.ts'
import { GitBranchIcon } from './icons.ts'
import { t, type SupportedLocale } from './locales.ts'

export const HEADER_UTILITIES_SLOT = 'conversation.session.header.utilities'
export const HEADER_BRANCH_PILL_ID = 'dsh-sora-git-branch-pill'
export const HEADER_BRANCH_PILL_ORDER = 12

export interface HeaderPillSlotProps {
  readonly sessionId?: string
  readonly hideChrome?: boolean
  readonly usePanelInfo?: <T>(selector: (info: { readonly activePanelId?: string | null }) => T) => T
  readonly useSession?: <T>(
    selector: (session: { readonly blank?: boolean; readonly cwd?: string } | undefined) => T,
  ) => T
}

export interface HeaderPillDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: GitWorkbenchClientHub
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

    const panelInfo = typeof props?.usePanelInfo === 'function' ? props.usePanelInfo((info) => info) : undefined
    const sessionSnap = typeof props?.useSession === 'function' ? props.useSession((s) => s) : undefined
    const sessionId = props?.sessionId
    const sessionCwd = typeof sessionSnap?.cwd === 'string' ? sessionSnap.cwd : ''

    React.useEffect(() => {
      mountedRef.current = true
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      return () => {
        mountedRef.current = false
        unsubLocale()
      }
    }, [])

    React.useEffect(() => {
      if (sessionCwd) {
        deps.hub.setActiveSessionContext(sessionId, sessionCwd)
      }
    }, [sessionId, sessionCwd])

    React.useEffect(() => {
      const effectiveCwd = sessionCwd || deps.hub.getEffectiveCwd()
      if (!effectiveCwd) {
        setInspect(null)
        return
      }
      let cancelled = false
      const run = () => {
        void deps.hub
          .inspect(effectiveCwd)
          .then((res) => {
            if (!cancelled && mountedRef.current) setInspect(res)
          })
          .catch(() => {
            if (!cancelled && mountedRef.current) setInspect(null)
          })
      }
      run()
      const unsubHub = deps.hub.subscribe(run)
      return () => {
        cancelled = true
        unsubHub()
      }
    }, [sessionCwd])

    if (
      props?.hideChrome === true ||
      (panelInfo?.activePanelId !== undefined && panelInfo.activePanelId !== null) ||
      !sessionId ||
      sessionSnap?.blank === true ||
      !inspect ||
      !inspect.isGitRepo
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

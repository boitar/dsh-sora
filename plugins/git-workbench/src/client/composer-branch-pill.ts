/**
 * T3 Code-inspired persistent Composer Environment & Branch Pill
 * (`conversation.input.left`, `order: 62`) with Portaled viewport-clamped
 * auto-flip quick switcher & worktree manager for `@dsh-sora/dsh-git-workbench`.
 *
 * - Visible in Git repositories on BOTH 0-turn blank Hero welcome page AND
 *   active conversations (shares a single `GitWorkbenchClientHub` inspect cache
 *   with the header capsule to avoid duplicate polling).
 * - Dual semantic visual cue:
 *   * Isolated worktree: highlighted 「隔离工作树」 badge + branch + `+N` changes
 *   * Main local repo:   clean 「本地目录」 badge + branch + `+N` changes + amber dot
 * - Strictly zero `node:*` imports, zero blur filters, zero bare JSX text literals.
 *
 * @module @dsh-sora/dsh-git-workbench/client/composer-branch-pill
 */

import {
  resolveSessionWorkingContext,
  type ClientGitBranch,
  type ClientGitInspect,
  type GitWorkbenchClientHub,
  type SessionScopedSlotProps,
} from './api.ts'
import type { ReactHooksLike } from './git-pane.ts'
import { GitBranchIcon } from './icons.ts'
import { t, type SupportedLocale } from './locales.ts'

export const COMPOSER_LEFT_SLOT = 'conversation.input.left'
export const COMPOSER_BRANCH_PILL_ID = 'dsh-sora-git-branch-entry'
export const COMPOSER_BRANCH_PILL_ORDER = 62

export interface ReactDomPortalLike {
  createPortal?(children: unknown, container: Element): unknown
}

export interface GitPopoverGeometry {
  readonly placement: 'top' | 'bottom'
  readonly left: number
  readonly top?: number
  readonly bottom?: number
  readonly width: number
}

const POPOVER_GAP_PX = 8
const VIEWPORT_MARGIN_PX = 12
const POPOVER_PREFERRED_WIDTH_PX = 352
const POPOVER_ESTIMATED_HEIGHT_PX = 360

/**
 * Compute viewport-clamped fixed geometry for the portaled Git branch/worktree
 * quick panel. Automatically flips below on centered Hero screens so it never
 * obscures the welcome composer input, and flips above on bottom chat composers.
 */
export function computeGitPopoverBox(
  rect: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
    readonly bottom?: number
  },
  viewport: { readonly width: number; readonly height: number },
  options?: { readonly preferBelow?: boolean },
): GitPopoverGeometry | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null
  }
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  const width = Math.min(POPOVER_PREFERRED_WIDTH_PX, Math.max(248, viewport.width - VIEWPORT_MARGIN_PX * 2))
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewport.width - width - VIEWPORT_MARGIN_PX)
  const left = Math.round(Math.max(VIEWPORT_MARGIN_PX, Math.min(rect.left, maxLeft)))

  const rectBottom =
    typeof rect.bottom === 'number' && Number.isFinite(rect.bottom)
      ? rect.bottom
      : rect.top + rect.height
  const spaceBelow = viewport.height - rectBottom
  const spaceAbove = rect.top

  const flipBelow =
    (options?.preferBelow === true && spaceBelow >= 200) ||
    (spaceAbove < POPOVER_ESTIMATED_HEIGHT_PX && spaceBelow > spaceAbove && spaceBelow >= 180)

  if (flipBelow) {
    const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewport.height - VIEWPORT_MARGIN_PX - 120)
    const top = Math.round(Math.max(VIEWPORT_MARGIN_PX, Math.min(rectBottom + POPOVER_GAP_PX, maxTop)))
    return { placement: 'bottom', left, top, width: Math.round(width) }
  }

  const bottom = Math.round(Math.max(VIEWPORT_MARGIN_PX, viewport.height - rect.top + POPOVER_GAP_PX))
  return { placement: 'top', left, bottom, width: Math.round(width) }
}

function basenameOfPath(raw: string): string {
  const parts = raw.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || raw
}

export interface ComposerBranchPillDeps {
  readonly getReact: () => ReactHooksLike
  readonly getReactDom?: () => ReactDomPortalLike | undefined
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: GitWorkbenchClientHub
  readonly readFallbackCwd?: (sessionId?: string) => string
  readonly onOpenGitPane: (subTab?: 'changes' | 'merge' | 'worktrees', targetCwd?: string) => void
}

export function createGitComposerBranchPill(
  deps: ComposerBranchPillDeps,
): (props?: SessionScopedSlotProps) => unknown {
  return function GitComposerBranchPill(props?: SessionScopedSlotProps): unknown {
    const React = deps.getReact()
    const h = React.createElement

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

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [inspect, setInspect] = React.useState<ClientGitInspect | null>(null)
    const [open, setOpen] = React.useState<boolean>(false)
    const [box, setBox] = React.useState<GitPopoverGeometry | null>(null)
    const [branches, setBranches] = React.useState<readonly ClientGitBranch[]>([])
    const [branchQuery, setBranchQuery] = React.useState<string>('')
    const [switchingBranch, setSwitchingBranch] = React.useState<string | null>(null)
    const [newWtBranch, setNewWtBranch] = React.useState<string>('')
    const [creatingWt, setCreatingWt] = React.useState<boolean>(false)
    const [createdWt, setCreatedWt] = React.useState<{ readonly path: string; readonly branch: string } | null>(null)
    const [copiedPath, setCopiedPath] = React.useState<boolean>(false)
    const [popError, setPopError] = React.useState<string | null>(null)

    const mountedRef = React.useRef<boolean>(true)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const popoverRef = React.useRef<HTMLElement | null>(null)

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
      let cancelled = false
      const run = () => {
        const effectiveCwd = deps.hub.getEffectiveCwd() || sessionCwd
        if (!effectiveCwd) {
          if (!cancelled && mountedRef.current) setInspect(null)
          return
        }
        void deps.hub
          .inspectCached(effectiveCwd)
          .then((res) => {
            if (!cancelled && mountedRef.current) setInspect(res)
          })
          .catch(() => {
            if (!cancelled && mountedRef.current) setInspect(null)
          })
      }
      const unsubHub = deps.hub.subscribe(run)
      const notified =
        sessionId || sessionCwd
          ? deps.hub.setActiveSessionContext(sessionId, sessionCwd)
          : false
      if (!notified) run()
      return () => {
        cancelled = true
        unsubHub()
      }
    }, [sessionId, sessionCwd])

    const measure = React.useCallback(() => {
      if (!triggerRef.current || typeof window === 'undefined') return
      const rect = triggerRef.current.getBoundingClientRect()
      const computed = computeGitPopoverBox(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        { preferBelow: resolved.blank },
      )
      setBox(computed)
    }, [resolved.blank])

    React.useEffect(() => {
      if (!open) return
      measure()
      const effectiveCwd = deps.hub.getEffectiveCwd() || sessionCwd
      if (effectiveCwd) {
        void deps.hub
          .inspect(effectiveCwd)
          .then((res) => {
            if (mountedRef.current) setInspect(res)
          })
          .catch(() => {})
        void deps.hub
          .branches(effectiveCwd)
          .then((res) => {
            if (mountedRef.current) setBranches(Array.isArray(res.branches) ? res.branches : [])
          })
          .catch(() => {})
      }
      if (typeof window === 'undefined' || typeof document === 'undefined') return

      const onRelayout = (): void => measure()
      const onPointerDown = (ev: MouseEvent): void => {
        const target = ev.target as Node | null
        if (!target) return
        if (triggerRef.current?.contains(target)) return
        if (popoverRef.current?.contains(target)) return
        setOpen(false)
      }
      const onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape') setOpen(false)
      }
      window.addEventListener('resize', onRelayout)
      window.addEventListener('scroll', onRelayout, true)
      document.addEventListener('mousedown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown)
      return () => {
        window.removeEventListener('resize', onRelayout)
        window.removeEventListener('scroll', onRelayout, true)
        document.removeEventListener('mousedown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown)
      }
    }, [open, measure, sessionCwd])

    // Render on BOTH blank Hero welcome sessions and active sessions whenever bound to a Git repo
    if (!inspect || !inspect.isGitRepo) {
      return null
    }

    const effectiveCwd = inspect.cwd || deps.hub.getEffectiveCwd() || sessionCwd
    const isWorktree = inspect.isWorktree === true
    const envShort = t(locale, isWorktree ? 'composer.envWorktree' : 'composer.envLocal')
    const envFull = t(locale, isWorktree ? 'composer.envWorktreeFull' : 'composer.envLocalFull')
    const branchLabel = inspect.detached ? t(locale, 'pane.detachedHead') : (inspect.currentBranch ?? '')
    const baseBranch = inspect.baseBranch || 'main'
    const hasConflict = inspect.conflictKind !== 'none'
    const hasChanges = inspect.totalChanged > 0
    const ahead = inspect.ahead ?? 0
    const behind = inspect.behind ?? 0
    const showFinishActions = isWorktree && (ahead > 0 || hasChanges)

    const filteredBranches = branches.filter((b) => {
      const q = branchQuery.trim().toLowerCase()
      return !q || b.name.toLowerCase().includes(q)
    })

    const handleSwitchBranch = async (targetBranch: string): Promise<void> => {
      if (!effectiveCwd || switchingBranch || targetBranch === inspect.currentBranch) return
      setSwitchingBranch(targetBranch)
      setPopError(null)
      try {
        await deps.hub.switchBranch(effectiveCwd, targetBranch)
        deps.hub.notify()
        const fresh = await deps.hub.inspect(effectiveCwd)
        if (mountedRef.current) setInspect(fresh)
        setOpen(false)
      } catch (err) {
        if (mountedRef.current) {
          setPopError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setSwitchingBranch(null)
      }
    }

    const handleCreateWorktree = async (): Promise<void> => {
      if (!effectiveCwd || creatingWt) return
      const candidate =
        newWtBranch.trim() || `feat/wt-${Date.now().toString(36).slice(-4)}`
      setCreatingWt(true)
      setPopError(null)
      setCopiedPath(false)
      try {
        const res = await deps.hub.createWorktree(effectiveCwd, candidate, baseBranch)
        deps.hub.notify()
        if (mountedRef.current) {
          setCreatedWt({ path: res.path, branch: res.branch })
          setNewWtBranch('')
        }
      } catch (err) {
        if (mountedRef.current) {
          setPopError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setCreatingWt(false)
      }
    }

    const popoverStyle: Record<string, string | number> = box
      ? {
          left: `${box.left}px`,
          width: `${box.width}px`,
          ...(box.placement === 'bottom' && box.top !== undefined
            ? { top: `${box.top}px` }
            : { bottom: `${box.bottom ?? 56}px` }),
        }
      : {
          left: '16px',
          bottom: '56px',
          width: `${POPOVER_PREFERRED_WIDTH_PX}px`,
        }

    const popoverNode = open
      ? h(
          'div',
          {
            ref: popoverRef,
            className: 'dsh-gw-popover',
            role: 'dialog',
            'aria-label': t(locale, 'composer.popTitle'),
            'data-gw-composer-popover': 'true',
            'data-placement': box?.placement ?? 'top',
            style: popoverStyle,
          },
          // 1. Summary Header
          h(
            'div',
            { className: 'dsh-gw-pop-head' },
            h(
              'div',
              { className: 'dsh-gw-pop-head-row' },
              h(
                'span',
                {
                  className: `dsh-gw-env-tag ${isWorktree ? 'dsh-gw-env-tag--worktree' : 'dsh-gw-env-tag--local'}`,
                  'data-gw-pop-env': isWorktree ? 'worktree' : 'local',
                },
                envFull,
              ),
              h('span', { className: 'dsh-gw-muted' }, t(locale, 'pane.aheadBehind', { ahead, behind })),
            ),
            h(
              'div',
              { className: 'dsh-gw-pop-head-row' },
              h(
                'div',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 } },
                GitBranchIcon(React, 13),
                h('strong', { className: 'dsh-gw-composer-branch' }, branchLabel),
              ),
              h(
                'span',
                { className: 'dsh-gw-muted' },
                hasConflict
                  ? t(locale, 'composer.conflictStatus', { count: inspect.conflictFiles.length })
                  : hasChanges
                    ? t(locale, 'pane.headerPillChanges', { count: inspect.totalChanged })
                    : t(locale, 'composer.cleanStatus'),
              ),
            ),
            h('div', { className: 'dsh-gw-muted' }, t(locale, 'composer.dirLabel', { dir: basenameOfPath(effectiveCwd) })),
          ),

          // 2. Body: Switch Branch + Create Isolated Worktree
          h(
            'div',
            { className: 'dsh-gw-pop-body' },
            popError ? h('div', { className: 'dsh-gw-error', role: 'alert' }, popError) : null,

            // Quick Branch Switch
            h(
              'div',
              { className: 'dsh-gw-pop-section', 'data-gw-pop-branches': 'true' },
              h('div', { className: 'dsh-gw-pop-label' }, t(locale, 'composer.branchesTitle')),
              h('input', {
                className: 'dsh-gw-input',
                value: branchQuery,
                placeholder: t(locale, 'composer.searchBranches'),
                onChange: (ev: { target: { value: string } }) => setBranchQuery(ev.target.value),
              }),
              h(
                'div',
                { className: 'dsh-gw-pop-branch-list' },
                ...(filteredBranches.length === 0
                  ? [h('div', { key: 'empty', className: 'dsh-gw-muted' }, t(locale, 'composer.noBranchMatch'))]
                  : filteredBranches.slice(0, 12).map((b) =>
                      h(
                        'button',
                        {
                          key: b.name,
                          type: 'button',
                          className: 'dsh-gw-pop-branch-item',
                          'data-current': b.current ? 'true' : 'false',
                          'data-gw-switch-branch': b.name,
                          disabled: b.current || switchingBranch !== null,
                          onClick: () => void handleSwitchBranch(b.name),
                        },
                        h('span', { className: 'dsh-gw-composer-branch' }, b.name),
                        b.current
                          ? h('span', { className: 'dsh-gw-badge' }, t(locale, 'composer.currentBranchTag'))
                          : switchingBranch === b.name
                            ? h('span', { className: 'dsh-gw-muted' }, t(locale, 'composer.switching'))
                            : null,
                      ),
                    )),
              ),
            ),

            // Quick Create Isolated Worktree
            h(
              'div',
              { className: 'dsh-gw-pop-section', 'data-gw-pop-create-wt': 'true' },
              h('div', { className: 'dsh-gw-pop-label' }, t(locale, 'composer.createWtTitle')),
              h(
                'div',
                { className: 'dsh-gw-pop-wt-row' },
                h('input', {
                  className: 'dsh-gw-input',
                  value: newWtBranch,
                  placeholder: t(locale, 'composer.createWtPlaceholder'),
                  onChange: (ev: { target: { value: string } }) => setNewWtBranch(ev.target.value),
                  onKeyDown: (ev: { key: string }) => {
                    if (ev.key === 'Enter') void handleCreateWorktree()
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gw-btn dsh-gw-btn-primary',
                    disabled: creatingWt,
                    'data-gw-create-wt-btn': 'true',
                    onClick: () => void handleCreateWorktree(),
                  },
                  creatingWt ? t(locale, 'composer.createWtCreating') : t(locale, 'composer.createWtBtn'),
                ),
              ),
              createdWt
                ? h(
                    'div',
                    { className: 'dsh-gw-toast', 'data-gw-created-wt': createdWt.branch },
                    h('strong', null, t(locale, 'composer.createWtSuccess', { branch: createdWt.branch })),
                    h('div', { className: 'dsh-gw-path-mono' }, createdWt.path),
                    h('div', { className: 'dsh-gw-muted' }, t(locale, 'composer.createWtTip')),
                    h(
                      'div',
                      { className: 'dsh-gw-pop-actions-row', style: { marginTop: '5px' } },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gw-btn dsh-gw-btn-sm',
                          onClick: () => {
                            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                              void navigator.clipboard.writeText(createdWt.path).catch(() => {})
                            }
                            setCopiedPath(true)
                          },
                        },
                        copiedPath ? t(locale, 'composer.copiedPath') : t(locale, 'composer.copyPath'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gw-btn dsh-gw-btn-sm dsh-gw-btn-primary',
                          onClick: () => {
                            setOpen(false)
                            deps.onOpenGitPane('worktrees', createdWt.path)
                          },
                        },
                        t(locale, 'composer.inspectInRightbar'),
                      ),
                    ),
                  )
                : null,
            ),
          ),

          // 3. Footer Quick Finish & Direct Rightbar Actions
          h(
            'div',
            { className: 'dsh-gw-pop-actions' },
            showFinishActions
              ? h(
                  'div',
                  { className: 'dsh-gw-pop-actions-row', 'data-gw-pop-finish-actions': 'true' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-gw-btn dsh-gw-btn-primary',
                      'data-gw-quick-action': 'diff-commit',
                      onClick: () => {
                        setOpen(false)
                        deps.onOpenGitPane('changes', effectiveCwd)
                      },
                    },
                    t(locale, 'composer.viewDiffCommit'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-gw-btn',
                      'data-gw-quick-action': 'merge-clean',
                      onClick: () => {
                        setOpen(false)
                        deps.onOpenGitPane('merge', effectiveCwd)
                      },
                    },
                    t(locale, 'composer.mergeAndClean', { target: baseBranch }),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'dsh-gw-pop-actions-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gw-btn',
                  'data-gw-quick-action': 'open-workbench',
                  onClick: () => {
                    setOpen(false)
                    deps.onOpenGitPane('changes', effectiveCwd)
                  },
                },
                t(locale, 'composer.openWorkbench'),
              ),
            ),
          ),
        )
      : null

    const reactDom = deps.getReactDom?.()
    const renderedPopover =
      popoverNode && reactDom && typeof reactDom.createPortal === 'function' && typeof document !== 'undefined' && document.body
        ? reactDom.createPortal(popoverNode, document.body)
        : popoverNode

    return h(
      'div',
      { className: 'dsh-gw-composer-wrap', 'data-gw-composer-wrap': 'true' },
      h(
        'button',
        {
          ref: triggerRef,
          type: 'button',
          className: 'dsh-gw-composer-pill',
          'data-gw-composer-pill': 'true',
          'data-worktree': isWorktree ? 'true' : 'false',
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          'aria-label': t(locale, 'composer.pillAria', { env: envShort, branch: branchLabel }),
          onClick: () => {
            setPopError(null)
            setCreatedWt(null)
            setOpen((prev) => !prev)
          },
        },
        h(
          'span',
          {
            className: `dsh-gw-env-tag ${isWorktree ? 'dsh-gw-env-tag--worktree' : 'dsh-gw-env-tag--local'}`,
            'data-gw-env-badge': isWorktree ? 'worktree' : 'local',
          },
          envShort,
        ),
        GitBranchIcon(React, 12),
        h('span', { className: 'dsh-gw-composer-branch', 'data-gw-composer-branch': branchLabel }, branchLabel),
        hasChanges
          ? h('span', { className: 'dsh-gw-composer-count', 'data-gw-composer-count': String(inspect.totalChanged) }, `+${inspect.totalChanged}`)
          : null,
        hasConflict || hasChanges
          ? h('span', { className: 'dsh-gw-composer-dot', 'data-conflict': hasConflict ? 'true' : 'false' })
          : null,
      ),
      renderedPopover,
    )
  }
}

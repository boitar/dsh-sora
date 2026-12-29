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
  fastInspectToPartialInspect,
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
  readonly maxHeight: number
}

const POPOVER_GAP_PX = 8
const VIEWPORT_MARGIN_PX = 12
const POPOVER_PREFERRED_WIDTH_PX = 352
const POPOVER_ESTIMATED_HEIGHT_PX = 360
const POPOVER_MAX_HEIGHT_PX = 480
const POPOVER_MIN_HEIGHT_PX = 180

/**
 * Compute viewport-clamped fixed geometry for the portaled Git branch/worktree
 * quick panel. Automatically flips below on centered Hero screens so it never
 * obscures the welcome composer input, flips above on bottom chat composers,
 * and computes a dynamic `maxHeight` so footer quick actions stay strictly
 * inside the viewport (e.g. 1280×800 Hero) while the middle body scrolls.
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
  const viewportInnerHeight = Math.max(120, viewport.height - VIEWPORT_MARGIN_PX * 2)

  const flipBelow =
    (options?.preferBelow === true && spaceBelow >= 200) ||
    (spaceAbove < POPOVER_ESTIMATED_HEIGHT_PX && spaceBelow > spaceAbove && spaceBelow >= 180)

  if (flipBelow) {
    const minVisible = Math.min(POPOVER_MIN_HEIGHT_PX, viewportInnerHeight)
    const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewport.height - VIEWPORT_MARGIN_PX - minVisible)
    const top = Math.round(Math.max(VIEWPORT_MARGIN_PX, Math.min(rectBottom + POPOVER_GAP_PX, maxTop)))
    const availableBelow = Math.max(minVisible, viewport.height - top - VIEWPORT_MARGIN_PX)
    const maxHeight = Math.round(Math.min(POPOVER_MAX_HEIGHT_PX, availableBelow, viewportInnerHeight))
    return { placement: 'bottom', left, top, width: Math.round(width), maxHeight }
  }

  const minVisible = Math.min(POPOVER_MIN_HEIGHT_PX, viewportInnerHeight)
  const maxBottom = Math.max(VIEWPORT_MARGIN_PX, viewport.height - VIEWPORT_MARGIN_PX - minVisible)
  const bottom = Math.round(
    Math.max(VIEWPORT_MARGIN_PX, Math.min(viewport.height - rect.top + POPOVER_GAP_PX, maxBottom)),
  )
  const availableAbove = Math.max(minVisible, viewport.height - bottom - VIEWPORT_MARGIN_PX)
  const maxHeight = Math.round(Math.min(POPOVER_MAX_HEIGHT_PX, availableAbove, viewportInnerHeight))
  return { placement: 'top', left, bottom, width: Math.round(width), maxHeight }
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
    const [inspect, setInspect] = React.useState<ClientGitInspect | null>(() => {
      const initialCwd = deps.hub.getEffectiveCwd() || sessionCwd
      return initialCwd ? deps.hub.getCachedInspect(initialCwd) : null
    })
    const [open, setOpen] = React.useState<boolean>(false)
    const [box, setBox] = React.useState<GitPopoverGeometry | null>(null)
    const [branches, setBranches] = React.useState<readonly ClientGitBranch[]>([])
    const [branchQuery, setBranchQuery] = React.useState<string>('')
    const [switchingBranch, setSwitchingBranch] = React.useState<string | null>(null)
    const [newWtBranch, setNewWtBranch] = React.useState<string>('')
    const [creatingWt, setCreatingWt] = React.useState<boolean>(false)
    const [createdWt, setCreatedWt] = React.useState<{ readonly path: string; readonly branch: string } | null>(null)
    const [copiedPath, setCopiedPath] = React.useState<boolean>(false)
    const [copiedCurrentPath, setCopiedCurrentPath] = React.useState<boolean>(false)
    const [popError, setPopError] = React.useState<string | null>(null)

    const mountedRef = React.useRef<boolean>(true)
    const requestGenRef = React.useRef<number>(0)
    const activeCwdRef = React.useRef<string>(deps.hub.getEffectiveCwd() || sessionCwd)
    const activeSessionIdRef = React.useRef<string | undefined>(sessionId)
    const copyPathTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const popoverRef = React.useRef<HTMLElement | null>(null)

    React.useEffect(() => {
      mountedRef.current = true
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      return () => {
        mountedRef.current = false
        requestGenRef.current += 1
        if (copyPathTimerRef.current) {
          clearTimeout(copyPathTimerRef.current)
          copyPathTimerRef.current = null
        }
        unsubLocale()
      }
    }, [])

    React.useEffect(() => {
      let cancelled = false
      const resetPopoverState = () => {
        setBranches([])
        setBranchQuery('')
        setOpen(false)
        setSwitchingBranch(null)
        setNewWtBranch('')
        setCreatingWt(false)
        setCreatedWt(null)
        setCopiedPath(false)
        setCopiedCurrentPath(false)
        setPopError(null)
        if (copyPathTimerRef.current) {
          clearTimeout(copyPathTimerRef.current)
          copyPathTimerRef.current = null
        }
      }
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
          if (cwdChanged || sessionChanged) resetPopoverState()
          if (!cancelled && mountedRef.current) setInspect(null)
          return
        }

        // Strict per-cwd SWR lookup (`cached.cwd === effectiveCwd`) — NEVER shows a stale cwd's snapshot!
        const cachedFull = deps.hub.getCachedInspect(effectiveCwd)
        if (cwdChanged || sessionChanged) {
          resetPopoverState()
          if (cachedFull) {
            // 0 ms instant render from newCwd's own cache, followed by silent background full refresh
            setInspect(cachedFull)
          } else {
            // Cache miss: clear previous cwd immediately to prevent cross-workspace bleed
            setInspect(null)
          }
        } else if (cachedFull) {
          setInspect(cachedFull)
        }

        let fullResolved = false
        if (!cachedFull) {
          // Stage 1 (< 50 ms): pure-FS HEAD/worktree fast path
          void deps.hub
            .inspectFastCached(effectiveCwd)
            .then((fast) => {
              if (!fullResolved && fast && isFresh()) {
                setInspect(fastInspectToPartialInspect(fast))
              }
            })
            .catch(() => {})
        }

        // Stage 2: background full inspect (fills +N dirty count, ahead/behind, baseBranch)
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
      if (!notified) run()
      return () => {
        cancelled = true
        requestGenRef.current += 1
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
      let cancelled = false
      measure()
      const effectiveCwd = deps.hub.getEffectiveCwd() || sessionCwd
      const openSessionId = sessionId
      activeCwdRef.current = effectiveCwd
      activeSessionIdRef.current = openSessionId
      const reqGen = ++requestGenRef.current
      const isFresh = (): boolean =>
        !cancelled &&
        mountedRef.current &&
        requestGenRef.current === reqGen &&
        activeCwdRef.current === effectiveCwd &&
        activeSessionIdRef.current === openSessionId

      if (effectiveCwd) {
        void deps.hub
          .inspect(effectiveCwd)
          .then((res) => {
            if (isFresh()) setInspect(res)
          })
          .catch(() => {})
        void deps.hub
          .branches(effectiveCwd)
          .then((res) => {
            if (isFresh()) setBranches(Array.isArray(res.branches) ? res.branches : [])
          })
          .catch(() => {})
      }
      if (typeof window === 'undefined' || typeof document === 'undefined') {
        return () => {
          cancelled = true
        }
      }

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
        cancelled = true
        window.removeEventListener('resize', onRelayout)
        window.removeEventListener('scroll', onRelayout, true)
        document.removeEventListener('mousedown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown)
      }
    }, [open, measure, sessionId, sessionCwd])

    // Render on BOTH blank Hero welcome sessions and active sessions whenever bound to a Git repo,
    // NEVER rendering a stale snapshot belonging to a previous cwd/session while switching.
    // On a transition frame where newCwd ALREADY has its own cached inspect (`cached.cwd === sessionCwd`),
    // render newCwd's cached pill immediately (0 ms SWR) while keeping any prior popover closed.
    const switchingContext =
      activeSessionIdRef.current !== sessionId ||
      (Boolean(sessionCwd) &&
        Boolean(activeCwdRef.current) &&
        activeCwdRef.current !== sessionCwd &&
        deps.hub.getEffectiveCwd() === activeCwdRef.current)

    const swrCachedForSession =
      switchingContext && sessionCwd ? deps.hub.getCachedInspect(sessionCwd) : null
    const renderInspect: ClientGitInspect | null = switchingContext ? swrCachedForSession : inspect
    const targetCwd = switchingContext
      ? sessionCwd
      : (activeCwdRef.current || deps.hub.getEffectiveCwd() || sessionCwd)

    const snapshotMatchesCwd = Boolean(
      renderInspect &&
        (!targetCwd || !renderInspect.cwd || renderInspect.cwd === targetCwd) &&
        (!sessionCwd || !renderInspect.cwd || renderInspect.cwd === sessionCwd || deps.hub.getEffectiveCwd() === renderInspect.cwd),
    )
    if (!renderInspect || !renderInspect.isGitRepo || !snapshotMatchesCwd) {
      return null
    }

    const effectiveCwd = targetCwd || renderInspect.cwd
    const effectiveOpen = open && !switchingContext
    const isWorktree = renderInspect.isWorktree === true
    const envShort = t(locale, isWorktree ? 'composer.envWorktree' : 'composer.envLocal')
    const envFull = t(locale, isWorktree ? 'composer.envWorktreeFull' : 'composer.envLocalFull')
    const branchLabel = renderInspect.detached
      ? (renderInspect.currentBranch && renderInspect.currentBranch !== 'HEAD'
          ? renderInspect.currentBranch
          : t(locale, 'pane.detachedHead'))
      : (renderInspect.currentBranch ?? '')
    const baseBranch = renderInspect.baseBranch || 'main'
    const hasConflict = renderInspect.conflictKind !== 'none'
    const hasChanges = renderInspect.totalChanged > 0
    const ahead = renderInspect.ahead ?? 0
    const behind = renderInspect.behind ?? 0
    const showFinishActions = isWorktree && (ahead > 0 || hasChanges)

    const filteredBranches = branches.filter((b) => {
      const q = branchQuery.trim().toLowerCase()
      return !q || b.name.toLowerCase().includes(q)
    })

    const resolveGuardedOpCwd = (): string | null => {
      const opCwd = activeCwdRef.current
      if (!opCwd) return null
      if (activeSessionIdRef.current !== sessionId) return null
      if (renderInspect.cwd && renderInspect.cwd !== opCwd) return null
      return opCwd
    }

    const handleCopyCurrentPath = (): void => {
      if (!effectiveCwd) return
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(effectiveCwd).catch(() => {})
      }
      setCopiedCurrentPath(true)
      if (copyPathTimerRef.current) clearTimeout(copyPathTimerRef.current)
      copyPathTimerRef.current = setTimeout(() => {
        copyPathTimerRef.current = null
        if (mountedRef.current) setCopiedCurrentPath(false)
      }, 1800)
    }

    const handleSwitchBranch = async (targetBranch: string): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd || switchingBranch || targetBranch === renderInspect.currentBranch) return
      const opSessionId = sessionId
      setSwitchingBranch(targetBranch)
      setPopError(null)
      try {
        await deps.hub.switchBranch(opCwd, targetBranch)
        if (!mountedRef.current || activeCwdRef.current !== opCwd || activeSessionIdRef.current !== opSessionId) {
          return
        }
        deps.hub.notify(opCwd)
        const fresh = await deps.hub.inspect(opCwd, { force: true })
        if (mountedRef.current && activeCwdRef.current === opCwd && activeSessionIdRef.current === opSessionId) {
          setInspect(fresh)
          setOpen(false)
        }
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd && activeSessionIdRef.current === opSessionId) {
          setPopError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setSwitchingBranch(null)
      }
    }

    const handleCreateWorktree = async (): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd || creatingWt) return
      const opSessionId = sessionId
      const candidate =
        newWtBranch.trim() || `feat/wt-${Date.now().toString(36).slice(-4)}`
      setCreatingWt(true)
      setPopError(null)
      setCopiedPath(false)
      try {
        const res = await deps.hub.createWorktree(opCwd, candidate, baseBranch)
        if (!mountedRef.current || activeCwdRef.current !== opCwd || activeSessionIdRef.current !== opSessionId) {
          return
        }
        deps.hub.notify()
        setCreatedWt({ path: res.path, branch: res.branch })
        setNewWtBranch('')
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd && activeSessionIdRef.current === opSessionId) {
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
          maxHeight: `${box.maxHeight}px`,
          ...(box.placement === 'bottom' && box.top !== undefined
            ? { top: `${box.top}px` }
            : { bottom: `${box.bottom ?? 56}px` }),
        }
      : {
          left: '16px',
          bottom: '56px',
          width: `${POPOVER_PREFERRED_WIDTH_PX}px`,
          maxHeight: `${POPOVER_MAX_HEIGHT_PX}px`,
        }

    const popoverNode = effectiveOpen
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
                  ? t(locale, 'composer.conflictStatus', { count: renderInspect.conflictFiles.length })
                  : hasChanges
                    ? t(locale, 'pane.headerPillChanges', { count: renderInspect.totalChanged })
                    : t(locale, 'composer.cleanStatus'),
              ),
            ),
            h(
              'div',
              { className: 'dsh-gw-pop-path-row', 'data-gw-pop-path-row': 'true' },
              h(
                'span',
                {
                  className: 'dsh-gw-pop-path-text',
                  'data-gw-pop-full-path': effectiveCwd,
                  title: effectiveCwd,
                },
                effectiveCwd || basenameOfPath(effectiveCwd),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gw-btn dsh-gw-btn-sm',
                  'data-gw-copy-current-path': 'true',
                  'aria-label': t(locale, 'composer.copyCurrentPathAria'),
                  onClick: handleCopyCurrentPath,
                },
                copiedCurrentPath ? t(locale, 'composer.copiedPath') : t(locale, 'composer.copyPath'),
              ),
            ),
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
          'aria-expanded': effectiveOpen,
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
          ? h('span', { className: 'dsh-gw-composer-count', 'data-gw-composer-count': String(renderInspect.totalChanged) }, `+${renderInspect.totalChanged}`)
          : null,
        hasConflict || hasChanges
          ? h('span', { className: 'dsh-gw-composer-dot', 'data-conflict': hasConflict ? 'true' : 'false' })
          : null,
      ),
      renderedPopover,
    )
  }
}

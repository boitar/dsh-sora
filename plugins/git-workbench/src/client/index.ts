/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-git-workbench`.
 *
 * Mounts three synchronized surfaces with zero left-sidebar pollution:
 * 1. Native Right Sidebar Git Workbench Tab (`sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`)
 * 2. Compact Session Header Branch Capsule (`conversation.session.header.utilities`, `order: 12`)
 * 3. UI-less Composer Overlay Bridge (`conversation.input.overlay`, `order: 25`, returns `null`)
 *    capturing active session `cwd` and allowing one-click conflict prompt insertion.
 *
 * Strictly zero `node:*` imports, zero `backdrop-filter`, zero `html[data-platform]`,
 * and 100% i18n copy sourced from `./locales.ts`.
 *
 * @module @dsh-sora/dsh-git-workbench/client
 */

import {
  createGitWorkbenchClientHub,
  resolveSessionWorkingContext,
  type GitWorkbenchClientHub,
  type SessionListSnapshotLike,
  type SessionScopedSlotProps,
  type WorkspaceSnapshotLike,
} from './api.ts'
import {
  COMPOSER_BRANCH_PILL_ID,
  COMPOSER_BRANCH_PILL_ORDER,
  COMPOSER_LEFT_SLOT,
  createGitComposerBranchPill,
  type ReactDomPortalLike,
} from './composer-branch-pill.ts'
import {
  createGitWorkbenchPane,
  createGitWorkbenchPaneTitle,
  type ReactHooksLike,
} from './git-pane.ts'
import {
  createGitHeaderBranchPill,
  HEADER_BRANCH_PILL_ID,
  HEADER_BRANCH_PILL_ORDER,
  HEADER_UTILITIES_SLOT,
} from './header-pill.ts'
import { GitBranchIcon } from './icons.ts'
import { GIT_WORKBENCH_MESSAGES, resolveLocale, t, type SupportedLocale } from './locales.ts'
import { ensureGitWorkbenchStylesInjected } from './styles.ts'

export * from './locales.ts'
export * from './api.ts'
export * from './styles.ts'
export * from './icons.ts'
export * from './git-pane.ts'
export * from './header-pill.ts'
export * from './composer-branch-pill.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale'] as const
export const LOCALE_NAMESPACE = 'dshSoraGitWorkbench'
export const GIT_TAB_ID = 'dsh-sora:git-workbench'
export const GIT_TAB_KIND = 'dsh-sora-git-workbench'
export const RIGHTBAR_TAB_SLOT = 'sidebar.right.pane.tab'
export const RIGHTBAR_TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
export const COMPOSER_OVERLAY_SLOT = 'conversation.input.overlay'
export const COMPOSER_OVERLAY_ID = 'dsh-sora-git-workbench-bridge'
export const COMPOSER_OVERLAY_ORDER = 25

function getReact(): ReactHooksLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactHooksLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactHooksLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function getReactDom(): ReactDomPortalLike | undefined {
  if (typeof __dshRequire === 'function') {
    try {
      const dom = __dshRequire('react-dom') as ReactDomPortalLike | undefined
      if (dom && typeof dom.createPortal === 'function') return dom
    } catch { /* fall through */ }
  }
  const g = globalThis as { __DSH_TEST_REACT_DOM__?: ReactDomPortalLike }
  if (g.__DSH_TEST_REACT_DOM__ && typeof g.__DSH_TEST_REACT_DOM__.createPortal === 'function') {
    return g.__DSH_TEST_REACT_DOM__
  }
  return undefined
}

interface LocaleServiceLike {
  register?(
    ns: string,
    langOrDict: string | Record<string, Record<string, string>>,
    dict?: Record<string, string>,
  ): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
  subscribe?: (listener: () => void) => () => void
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

interface SidebarRightTabsLike {
  get?(kind: string): unknown
  register?(spec: Record<string, unknown>): (() => void) | void
}

interface SidebarRightControllerLike {
  openTab?(kind: string, options?: Record<string, unknown>): void
  toggleExpanded?(): void
  isExpanded?(): boolean
  active?(): { readonly id?: string; readonly kind?: string } | undefined
}

interface OverlayBridgeProps extends SessionScopedSlotProps {
  readonly inputActions?: {
    setDraft?(draft: string): void
    persistDraft?(): void
  }
}

interface SessionsServiceLike {
  readonly list?: { getSnapshot?(): SessionListSnapshotLike }
}

interface WorkspacesServiceLike {
  readonly list?: { getSnapshot?(): WorkspaceSnapshotLike }
  getSnapshot?(): WorkspaceSnapshotLike
}

export interface GitWorkbenchClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly sidebarRightTabs?: SidebarRightTabsLike
  readonly sidebarRight?: SidebarRightControllerLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (scoped: GitWorkbenchClientContext) => unknown) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

function safeGetService<T>(ctx: GitWorkbenchClientContext, serviceName: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  if (!ctx.reflect && typeof ctx.get !== 'function') {
    try {
      return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined
    } catch { /* ignore */ }
  }
  return undefined
}

function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    if (typeof localeSvc?.getSnapshot === 'function') {
      const snap = localeSvc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof localeSvc?.current === 'function') return resolveLocale(localeSvc.current())
    if (typeof localeSvc?.current === 'string') return resolveLocale(localeSvc.current)
    if (typeof localeSvc?.locale === 'string') return resolveLocale(localeSvc.locale)
  } catch { /* ignore */ }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return resolveLocale(navigator.language)
  }
  return 'zh'
}

function createComposerBridge(
  hub: GitWorkbenchClientHub,
  readFallbackCwd: (sessionId?: string) => string,
): (props?: OverlayBridgeProps) => unknown {
  return function GitWorkbenchComposerBridge(props?: OverlayBridgeProps): unknown {
    const React = getReact()
    const sessionSnap = typeof props?.useSession === 'function' ? props.useSession((s) => s) : undefined
    const sessionsSnap = typeof props?.useSessions === 'function' ? props.useSessions((s) => s) : undefined
    const workspacesSnap = typeof props?.useWorkspaces === 'function' ? props.useWorkspaces((w) => w) : undefined

    const resolved = resolveSessionWorkingContext({
      propSessionId: props?.sessionId,
      injectedSessionId: props?.injectedSessionId,
      sessionSnap,
      sessionsSnap,
      workspacesSnap,
      readFallbackCwd,
    })
    const sessionId = resolved.sessionId
    const cwd = resolved.cwd

    React.useEffect(() => {
      if (sessionId || cwd) {
        hub.setActiveSessionContext(sessionId, cwd)
      }
    }, [sessionId, cwd])

    React.useEffect(() => {
      if (!sessionId || !props?.inputActions?.setDraft) return
      return hub.registerComposerInjector(sessionId, (text: string) => {
        try {
          props.inputActions?.setDraft?.(text)
          props.inputActions?.persistDraft?.()
          return true
        } catch {
          return false
        }
      })
    }, [sessionId, props?.inputActions])

    return null
  }
}

export function apply(ctx: GitWorkbenchClientContext): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: unknown): void => {
    if (typeof fn === 'function') disposers.push(fn as () => void)
  }

  addDisposer(ensureGitWorkbenchStylesInjected())

  if (ctx.locale && typeof ctx.locale.register === 'function') {
    if (ctx.locale.register.length >= 3) {
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...GIT_WORKBENCH_MESSAGES.zh }))
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...GIT_WORKBENCH_MESSAGES.en }))
    } else {
      addDisposer(
        ctx.locale.register(LOCALE_NAMESPACE, {
          zh: { ...GIT_WORKBENCH_MESSAGES.zh },
          en: { ...GIT_WORKBENCH_MESSAGES.en },
        }),
      )
    }
  }

  const hub: GitWorkbenchClientHub = createGitWorkbenchClientHub()
  const readFallbackCwd = (sessionId?: string): string => {
    try {
      const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
      const workspacesSvc = safeGetService<WorkspacesServiceLike>(ctx, 'workspaces')
      const sessionsSnap = sessionsSvc?.list?.getSnapshot?.()
      const workspacesSnap =
        workspacesSvc?.list?.getSnapshot?.() ?? workspacesSvc?.getSnapshot?.()
      if (!sessionsSnap && !workspacesSnap) return ''
      return resolveSessionWorkingContext({
        propSessionId: sessionId,
        sessionsSnap,
        workspacesSnap,
      }).cwd
    } catch {
      return ''
    }
  }
  const injectSessionId = (sessionId?: string): Record<string, unknown> =>
    typeof sessionId === 'string' && sessionId.length > 0
      ? { sessionId, injectedSessionId: sessionId }
      : {}
  const readLocale = (): SupportedLocale => detectActiveLocale(ctx.locale)
  const subscribeLocale = (listener: () => void): (() => void) => {
    if (typeof ctx.locale?.subscribe === 'function') {
      return ctx.locale.subscribe(listener)
    }
    return () => {}
  }

  let sidebarRightRef: SidebarRightControllerLike | undefined = safeGetService<SidebarRightControllerLike>(
    ctx,
    'sidebarRight',
  )

  const isGitPaneActive = (): boolean => {
    const sr = sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    if (!sr) return false
    return sr.isExpanded?.() === true && sr.active?.()?.kind === GIT_TAB_KIND
  }

  const toggleGitPane = (): void => {
    const sr = sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    if (!sr) return
    if (sr.isExpanded?.() === true && sr.active?.()?.kind === GIT_TAB_KIND) {
      sr.toggleExpanded?.()
      return
    }
    sr.openTab?.(GIT_TAB_KIND)
  }

  const openGitPane = (subTab?: 'changes' | 'merge' | 'worktrees', targetCwd?: string): void => {
    if (targetCwd && targetCwd.trim()) {
      hub.setCwdOverride(targetCwd.trim())
    }
    if (subTab) {
      hub.requestSubTab(subTab)
    }
    const sr = sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    sr?.openTab?.(GIT_TAB_KIND)
  }

  // Listen for Phase 2 workflow worktree focus events to open Git Workbench rightbar on that worktree
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onFocusWorktree = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ readonly cwd?: string; readonly subTab?: 'changes' | 'merge' | 'worktrees' }>).detail
      const targetCwd = typeof detail?.cwd === 'string' ? detail.cwd.trim() : ''
      if (!targetCwd) return
      const tab =
        detail?.subTab === 'changes' || detail?.subTab === 'merge' || detail?.subTab === 'worktrees'
          ? detail.subTab
          : 'changes'
      openGitPane(tab, targetCwd)
    }
    window.addEventListener('dsh-sora:git-focus-worktree', onFocusWorktree)
    addDisposer(() => window.removeEventListener('dsh-sora:git-focus-worktree', onFocusWorktree))
  }

  // 1. UI-less Composer bridge on `conversation.input.overlay`
  const ComposerBridge = createComposerBridge(hub, readFallbackCwd)
  addDisposer(
    ctx.slots.inject(COMPOSER_OVERLAY_SLOT, () =>
      ctx.slots.register(
        {
          name: COMPOSER_OVERLAY_SLOT,
          id: COMPOSER_OVERLAY_ID,
          order: COMPOSER_OVERLAY_ORDER,
          inject: injectSessionId,
        },
        ComposerBridge,
      ),
    ),
  )

  // 1b. T3 Code-inspired Persistent Composer Environment & Branch Pill (`conversation.input.left`, `order: 62`)
  const ComposerBranchPill = createGitComposerBranchPill({
    getReact,
    getReactDom,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    onOpenGitPane: openGitPane,
  })
  addDisposer(
    ctx.slots.inject(COMPOSER_LEFT_SLOT, () =>
      ctx.slots.register(
        {
          name: COMPOSER_LEFT_SLOT,
          id: COMPOSER_BRANCH_PILL_ID,
          order: COMPOSER_BRANCH_PILL_ORDER,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        ComposerBranchPill,
      ),
    ),
  )

  // 2. Compact Session Header Branch Capsule (`conversation.session.header.utilities`, `order: 12`)
  const HeaderBranchPill = createGitHeaderBranchPill({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    onToggleGitPane: toggleGitPane,
    isGitPaneActive,
  })
  addDisposer(
    ctx.slots.inject(HEADER_UTILITIES_SLOT, () =>
      ctx.slots.register(
        {
          name: HEADER_UTILITIES_SLOT,
          id: HEADER_BRANCH_PILL_ID,
          order: HEADER_BRANCH_PILL_ORDER,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        HeaderBranchPill,
      ),
    ),
  )

  // 3. Independent Right Sidebar Git Workbench Tab
  const GitPane = createGitWorkbenchPane({ getReact, readLocale, subscribeLocale, hub, readFallbackCwd })
  const GitPaneTitle = createGitWorkbenchPaneTitle({ getReact, readLocale, subscribeLocale, hub })

  const mountRightbarTab = (
    tabsReg: SidebarRightTabsLike | undefined,
    rightCtrl: SidebarRightControllerLike | undefined,
    registerSlots: SlotRegistryLike,
  ): (() => void) => {
    const tabDisposers: Array<() => void> = []
    sidebarRightRef = rightCtrl ?? sidebarRightRef

    if (tabsReg && typeof tabsReg.register === 'function') {
      try {
        const already = typeof tabsReg.get === 'function' ? tabsReg.get(GIT_TAB_KIND) : undefined
        if (!already) {
          const offType = tabsReg.register({
            id: GIT_TAB_ID,
            kind: GIT_TAB_KIND,
            priority: 'extension',
            title: () => t(readLocale(), 'pane.tabTitle'),
            guide: [
              {
                id: GIT_TAB_ID,
                order: 35,
                title: () => t(readLocale(), 'pane.tabTitle'),
                description: () => t(readLocale(), 'pane.tabDesc'),
                icon: (iconProps: { readonly size?: number }) =>
                  GitBranchIcon(getReact(), typeof iconProps?.size === 'number' ? iconProps.size : 18),
              },
            ],
          })
          if (typeof offType === 'function') tabDisposers.push(offType)
        }
      } catch { /* ignore duplicate registration */ }
    }

    const dBody = registerSlots.inject(RIGHTBAR_TAB_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_SLOT,
          key: GIT_TAB_ID,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        GitPane,
      ),
    )
    if (typeof dBody === 'function') tabDisposers.push(dBody as () => void)

    const dTitle = registerSlots.inject(RIGHTBAR_TAB_TITLE_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_TITLE_SLOT,
          key: GIT_TAB_ID,
          locale: LOCALE_NAMESPACE,
        },
        GitPaneTitle,
      ),
    )
    if (typeof dTitle === 'function') tabDisposers.push(dTitle as () => void)

    return () => {
      if (sidebarRightRef === rightCtrl) sidebarRightRef = undefined
      for (const d of tabDisposers.reverse()) {
        try { d() } catch { /* ignore */ }
      }
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scoped) => {
      const tabsReg = safeGetService<SidebarRightTabsLike>(scoped, 'sidebarRightTabs')
      const rightCtrl = safeGetService<SidebarRightControllerLike>(scoped, 'sidebarRight')
      return mountRightbarTab(tabsReg, rightCtrl, scoped.slots ?? ctx.slots)
    })
  } else {
    const tabsReg = safeGetService<SidebarRightTabsLike>(ctx, 'sidebarRightTabs')
    const rightCtrl = safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    if (tabsReg || rightCtrl) {
      addDisposer(mountRightbarTab(tabsReg, rightCtrl, ctx.slots))
    }
  }

  const disposeAll = (): void => {
    for (const d of disposers.reverse()) {
      try { d() } catch { /* ignore */ }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'dsh-sora-git-workbench: client cleanup')
  }
  return disposeAll
}

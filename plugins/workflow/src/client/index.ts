/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-workflow`.
 *
 * Mounts cleanly with zero left-sidebar pollution and instant proactive discovery:
 * 1. Single `sidebar.panellist` entry ("工作流" + live running/approval status dot)
 *    paired with top-level `main` page (`key: 'dsh-sora-workflow'`).
 * 2. Proactive Composer Left "工作流" pill (`conversation.input.left`, `order: 58`)
 *    with portaled auto-flip quick menu (My Templates, Built-in Templates, AI Generate,
 *    Open Canvas) visible on both Hero welcome page and active sessions.
 * 3. Session-scoped Kettu suggestion & run progress cards (`conversation.chat.turnTail`,
 *    deduplicated to the latest mounted turn, `inject: (sessionId) => ...`).
 * 4. Flow-layout Composer Dock (`conversation.input.dock`, `order: 15`) hosting
 *    100% opaque non-overlapping HITL approval gate cards directly above InputBar
 *    (plus blank-session card fallback when no `turnTail` exists yet).
 * 5. Settings › General row (`settings.general.item`, `order: 75`) for
 *    「对话自动建议工作流」.
 * 6. `/workflow` command via `ctx.commandUi.register(...)` (`kind: 'popupSelect'`).
 *
 * Reactive multi-signal synchronization (`api-session/status`, `dsh-sora/workflow-changed`,
 * `sessions.list`, window `focus`/`visibilitychange`, and adaptive 1.5s/10s polling)
 * ensures cards appear within seconds without manual reloads.
 *
 * Strictly zero `node:*` imports, zero blur filters, zero root platform overrides,
 * zero bare JSX text literals, and safe free-function `fetch` wrapper.
 *
 * @module @dsh-sora/dsh-workflow/client
 */

import type { WorkflowModelSelection } from '../schema.ts'
import { BUILTIN_WORKFLOW_TEMPLATES } from '../templates.ts'
import {
  createWorkflowClientHub,
  resolveSessionWorkingContext,
  type SessionListSnapshotLike,
  type WorkflowClientHub,
  type WorkspaceOptionItem,
  type WorkspaceSnapshotLike,
} from './api.ts'
import { createWorkflowComposerEntry, type ReactDomPortalLike } from './composer-entry.ts'
import { WorkflowPanelIconSvg } from './icons.ts'
import { resolveLocale, t, WORKFLOW_MESSAGES, type SupportedLocale } from './locales.ts'
import {
  createAutoSuggestSettingRow,
  createWorkflowComposerDock,
  createWorkflowTurnTailCards,
} from './session-cards.ts'
import { ensureWorkflowStylesInjected } from './styles.ts'
import type { ReactHooksLike } from './svg-canvas.ts'
import { createWorkflowMainPage } from './workflow-page.ts'

export * from './locales.ts'
export * from './api.ts'
export * from './styles.ts'
export * from './icons.ts'
export * from './svg-canvas.ts'
export * from './composer-entry.ts'
export * from './workflow-page.ts'
export * from './session-cards.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale'] as const
export const LOCALE_NAMESPACE = 'dshSoraWorkflow'
export const WORKFLOW_PANEL_ID = 'dsh-sora-workflow'
export const WORKFLOW_PANELLIST_ORDER = 25
export const WORKFLOW_TURN_TAIL_ID = 'dsh-sora-workflow-cards'
export const WORKFLOW_DOCK_ID = 'dsh-sora-workflow-dock'
/** Backward-compatible export pointing to the non-overlapping dock slot id. */
export const WORKFLOW_OVERLAY_ID = WORKFLOW_DOCK_ID
export const WORKFLOW_COMPOSER_PILL_ID = 'dsh-sora-workflow-entry'
export const WORKFLOW_COMPOSER_PILL_ORDER = 58
export const WORKFLOW_SETTING_ID = 'dsh-sora-workflow-auto-suggest'
export const WORKFLOW_SETTING_ORDER = 75
export const WORKFLOW_CHANGED_EVENT = 'dsh-sora/workflow-changed'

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

interface LayoutServiceLike {
  selectPanel?(panelId: string | null): void
}

interface UiWorkspaceServiceLike {
  openSession?(sessionId: string): unknown
  openWorkspace?(workspaceId: string): Promise<unknown> | unknown
  startSession?(workspaceId?: string): unknown
}

interface RemoteServiceLike {
  $on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
}

interface CommandUiServiceLike {
  register?(contribution: {
    readonly name: string
    label?(): string
    description?(): string
    available(session: unknown): boolean
    readonly ui: {
      readonly kind: 'popupSelect'
      readonly searchMode?: 'substring' | 'fuzzy-label'
      searchLabels?(): { readonly placeholder: string; readonly empty: string; readonly noResults: string }
      options(session: unknown, signal: AbortSignal): Promise<readonly { readonly id: string; readonly label: string; readonly detail?: string }[]>
      onSelect(option: { readonly id: string; readonly label: string }, session: unknown): void | Promise<void>
    }
  }): () => void
}

interface SessionsServiceLike {
  readonly list?: {
    getSnapshot?(): SessionListSnapshotLike
    subscribe?(listener: () => void): () => void
  }
  binding?(sessionId: string): {
    readonly session?: {
      readonly projections?: {
        faceOf?(key: string): { getSnapshot?(): unknown } | undefined
      }
    }
  } | undefined
}

interface WorkspacesServiceLike {
  readonly list?: {
    getSnapshot?(): WorkspaceSnapshotLike
    subscribe?(listener: () => void): () => void
  }
  getSnapshot?(): WorkspaceSnapshotLike
}

export interface WorkflowClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly layout?: LayoutServiceLike
  readonly uiWorkspace?: UiWorkspaceServiceLike
  readonly remote?: RemoteServiceLike
  readonly commandUi?: CommandUiServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (scoped: WorkflowClientContext) => unknown) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

function safeGetService<T>(ctx: WorkflowClientContext, serviceName: string): T | undefined {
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

function createSidebarWorkflowIcon(hub: WorkflowClientHub): (props?: { readonly size?: number }) => unknown {
  return function SidebarWorkflowIcon(props?: { readonly size?: number }): unknown {
    const React = getReact()
    const [metrics, setMetrics] = React.useState(() => hub.getState().trayMetrics)

    React.useEffect(() => {
      const unsub = hub.subscribe(() => setMetrics(hub.getState().trayMetrics))
      return unsub
    }, [])

    const dot: 'running' | 'approval' | 'none' =
      metrics.pendingApprovals > 0 ? 'approval' : metrics.activeWorkflows > 0 ? 'running' : 'none'
    const size = typeof props?.size === 'number' ? props.size : 16
    return WorkflowPanelIconSvg(React, size, dot)
  }
}

export function apply(ctx: WorkflowClientContext): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: unknown): void => {
    if (typeof fn === 'function') disposers.push(fn as () => void)
  }

  addDisposer(ensureWorkflowStylesInjected())

  if (ctx.locale && typeof ctx.locale.register === 'function') {
    if (ctx.locale.register.length >= 3) {
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...WORKFLOW_MESSAGES.zh }))
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...WORKFLOW_MESSAGES.en }))
    } else {
      addDisposer(
        ctx.locale.register(LOCALE_NAMESPACE, {
          zh: { ...WORKFLOW_MESSAGES.zh },
          en: { ...WORKFLOW_MESSAGES.en },
        }),
      )
    }
  }

  const hub: WorkflowClientHub = createWorkflowClientHub()

  const readLocale = (): SupportedLocale => detectActiveLocale(ctx.locale)
  const subscribeLocale = (listener: () => void): (() => void) => {
    if (typeof ctx.locale?.subscribe === 'function') {
      return ctx.locale.subscribe(listener)
    }
    return () => {}
  }

  const readFallbackCwd = (sessionId?: string): string => {
    try {
      const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
      const workspacesSvc = safeGetService<WorkspacesServiceLike>(ctx, 'workspaces')
      const sessionsSnap = sessionsSvc?.list?.getSnapshot?.()
      const workspacesSnap = workspacesSvc?.list?.getSnapshot?.() ?? workspacesSvc?.getSnapshot?.()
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

  const readWorkspaceOptions = (): readonly WorkspaceOptionItem[] => {
    const out: WorkspaceOptionItem[] = []
    const seen = new Set<string>()
    try {
      const workspacesSvc = safeGetService<WorkspacesServiceLike>(ctx, 'workspaces')
      const wsSnap = workspacesSvc?.list?.getSnapshot?.() ?? workspacesSvc?.getSnapshot?.()
      const list = Array.isArray(wsSnap?.items)
        ? wsSnap.items
        : wsSnap?.byId
          ? Object.values(wsSnap.byId)
          : []
      for (const ws of list) {
        const p = typeof ws?.path === 'string' ? ws.path.trim() : ''
        if (!p || seen.has(p)) continue
        seen.add(p)
        const title =
          (typeof ws?.title === 'string' && ws.title.trim()) ||
          p.split(/[/\\]/).filter(Boolean).pop() ||
          p
        const sid =
          Array.isArray(ws?.sessionIds) && ws.sessionIds.length > 0
            ? ws.sessionIds[0]
            : undefined
        out.push({
          workspaceId: ws?.workspaceId,
          title,
          path: p,
          sessionId: sid,
        })
      }
    } catch { /* ignore */ }
    return out
  }

  const readSessionModelHint = (sessionId?: string): Partial<WorkflowModelSelection> | undefined => {
    try {
      const sid = sessionId || hub.getActiveSessionId()
      if (sid) {
        const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
        const face = sessionsSvc?.binding?.(sid)?.session?.projections?.faceOf?.('modelSelection')
        const snap = face?.getSnapshot?.() as
          | { readonly next?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | null }
          | undefined
        const sel = snap?.next
        if (sel?.provider && sel?.model) {
          return {
            provider: sel.provider,
            model: sel.model,
            ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          }
        }
      }
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        const el = document.querySelector<HTMLElement>('[data-provider-id][data-model-id]')
        const provider = el?.getAttribute('data-provider-id')?.trim()
        const model = el?.getAttribute('data-model-id')?.trim()
        if (provider && model) {
          return { provider, model }
        }
      }
    } catch { /* ignore */ }
    return undefined
  }

  const injectSessionId = (sessionId?: string): Record<string, unknown> =>
    typeof sessionId === 'string' && sessionId.length > 0
      ? { sessionId, injectedSessionId: sessionId }
      : {}

  const openWorkflowCanvas = (): void => {
    const layout = safeGetService<LayoutServiceLike>(ctx, 'layout')
    try {
      layout?.selectPanel?.(WORKFLOW_PANEL_ID)
    } catch { /* ignore if layout unavailable */ }
  }

  const returnToSession = async (sessionId?: string, workspaceId?: string): Promise<void> => {
    const uiWs = safeGetService<UiWorkspaceServiceLike>(ctx, 'uiWorkspace')
    const layout = safeGetService<LayoutServiceLike>(ctx, 'layout')
    try {
      if (sessionId && typeof uiWs?.openSession === 'function') {
        uiWs.openSession(sessionId)
      } else if (workspaceId && typeof uiWs?.openWorkspace === 'function') {
        await uiWs.openWorkspace(workspaceId)
      }
    } catch { /* ignore */ }
    try {
      layout?.selectPanel?.(null)
    } catch { /* ignore */ }
    void hub.refreshState().catch(() => {})
  }

  // ── Reactive real-time synchronization ────────────────────────────────────
  const runningSessions = new Set<string>()
  const followUpTimers = new Set<ReturnType<typeof setTimeout>>()

  const scheduleFollowUpRefresh = (delayMs: number): void => {
    const timer = setTimeout(() => {
      followUpTimers.delete(timer)
      void hub.refreshState().catch(() => {})
    }, delayMs)
    followUpTimers.add(timer)
  }

  addDisposer(() => {
    for (const timer of followUpTimers) clearTimeout(timer)
    followUpTimers.clear()
  })

  // Initial sync
  void hub.refreshState().catch(() => {})

  // Listen to upstream session turn start/end & backend workflow mutations
  const remoteSvc = safeGetService<RemoteServiceLike>(ctx, 'remote')
  if (remoteSvc && typeof remoteSvc.$on === 'function') {
    addDisposer(
      remoteSvc.$on('api-session/status', (rawSid: unknown, rawRunning: unknown) => {
        const sid = typeof rawSid === 'string' ? rawSid : ''
        const isRunning = rawRunning === true
        if (sid) {
          if (isRunning) runningSessions.add(sid)
          else runningSessions.delete(sid)
        }
        void hub.refreshState().catch(() => {})
        if (!isRunning) {
          // Catch final tool calls (`suggest_workflow`) right as a turn settles
          scheduleFollowUpRefresh(400)
        }
      }),
    )
    addDisposer(
      remoteSvc.$on(WORKFLOW_CHANGED_EVENT, () => {
        void hub.refreshState().catch(() => {})
      }),
    )
  }

  // Refresh when sessions list mutates (e.g. Hero -> real session creation or switch)
  const sessionsSvc = safeGetService<SessionsServiceLike>(ctx, 'sessions')
  if (typeof sessionsSvc?.list?.subscribe === 'function') {
    let lastListSync = 0
    addDisposer(
      sessionsSvc.list.subscribe(() => {
        const now = Date.now()
        if (now - lastListSync < 600) return
        lastListSync = now
        void hub.refreshState().catch(() => {})
      }),
    )
  }

  // Refresh immediately when window regains focus or becomes visible
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onFocus = (): void => {
      void hub.refreshState().catch(() => {})
    }
    window.addEventListener('focus', onFocus)
    addDisposer(() => window.removeEventListener('focus', onFocus))
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVis = (): void => {
      if (document.visibilityState === 'visible') {
        void hub.refreshState().catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', onVis)
    addDisposer(() => document.removeEventListener('visibilitychange', onVis))
  }

  // Adaptive polling: 1.5s while any session is running or any workflow is active/waiting approval;
  // 10s gentle heartbeat while idle (paused while tab hidden).
  if (typeof setInterval === 'function') {
    let ticks = 0
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      ticks += 1
      const metrics = hub.getState().trayMetrics
      const fastMode =
        runningSessions.size > 0 || metrics.activeWorkflows > 0 || metrics.pendingApprovals > 0
      if (fastMode || ticks % 7 === 0) {
        void hub.refreshState().catch(() => {})
      }
    }, 1500)
    addDisposer(() => clearInterval(timer))
  }

  // 1. Top-level `main` page + single `sidebar.panellist` entry
  const WorkflowMainPage = createWorkflowMainPage({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readWorkspaceOptions,
    readSessionModelHint,
    onReturnToSession: returnToSession,
  })
  const SidebarWorkflowIcon = createSidebarWorkflowIcon(hub)

  addDisposer(
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: WORKFLOW_PANEL_ID,
          locale: LOCALE_NAMESPACE,
        },
        WorkflowMainPage,
      ),
    ),
  )

  addDisposer(
    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: WORKFLOW_PANEL_ID,
          order: WORKFLOW_PANELLIST_ORDER,
          locale: LOCALE_NAMESPACE,
          label: () => t(readLocale(), 'nav.panelTitle'),
        },
        SidebarWorkflowIcon,
      ),
    ),
  )

  // 2. Proactive Composer Left "工作流" Pill (`conversation.input.left`, `order: 58`)
  const ComposerEntry = createWorkflowComposerEntry({
    getReact,
    getReactDom,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    readSessionModelHint,
    onOpenWorkflowCanvas: openWorkflowCanvas,
  })
  addDisposer(
    ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.left',
          id: WORKFLOW_COMPOSER_PILL_ID,
          order: WORKFLOW_COMPOSER_PILL_ORDER,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        ComposerEntry,
      ),
    ),
  )

  // 3. Session-scoped TurnTail Cards (Suggestion Card + Inline SVG Run Card)
  const TurnTailCards = createWorkflowTurnTailCards({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    readSessionModelHint,
    onOpenWorkflowCanvas: openWorkflowCanvas,
  })
  addDisposer(
    ctx.slots.inject('conversation.chat.turnTail', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.turnTail',
          id: WORKFLOW_TURN_TAIL_ID,
          order: 24,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        TurnTailCards,
      ),
    ),
  )

  // 4. Flow-layout Composer Dock (`conversation.input.dock`, `order: 15`)
  //    Hosts 100% opaque HITL Approval Card directly ABOVE InputBar (zero overlap!)
  //    plus blank-session card fallback when no `turnTail` is mounted yet.
  const ComposerDock = createWorkflowComposerDock({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    readSessionModelHint,
    onOpenWorkflowCanvas: openWorkflowCanvas,
  })
  addDisposer(
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.dock',
          id: WORKFLOW_DOCK_ID,
          order: 15,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        ComposerDock,
      ),
    ),
  )

  // 5. Settings › General › Auto-suggest workflows in chat toggle
  const AutoSuggestSettingRow = createAutoSuggestSettingRow({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
  })
  addDisposer(
    ctx.slots.inject('settings.general.item', () =>
      ctx.slots.register(
        {
          name: 'settings.general.item',
          id: WORKFLOW_SETTING_ID,
          order: WORKFLOW_SETTING_ORDER,
          locale: LOCALE_NAMESPACE,
        },
        AutoSuggestSettingRow,
      ),
    ),
  )

  // 6. `/workflow` slash command via native `ctx.commandUi.register`
  const registerSlashCommand = (cmdSvc: CommandUiServiceLike | undefined): (() => void) | undefined => {
    if (!cmdSvc || typeof cmdSvc.register !== 'function') return undefined
    try {
      return cmdSvc.register({
        name: 'workflow',
        label: () => t(readLocale(), 'cmd.workflow.label'),
        description: () => t(readLocale(), 'cmd.workflow.desc'),
        available: () => true,
        ui: {
          kind: 'popupSelect',
          searchMode: 'substring',
          searchLabels: () => ({
            placeholder: t(readLocale(), 'cmd.workflow.searchPlaceholder'),
            empty: t(readLocale(), 'cmd.workflow.empty'),
            noResults: t(readLocale(), 'cmd.workflow.noResults'),
          }),
          options: async () => {
            try {
              await hub.refreshState()
            } catch { /* fallback to local templates */ }
            const list = hub.getState().templates.length > 0 ? hub.getState().templates : BUILTIN_WORKFLOW_TEMPLATES
            return [
              ...list.map((tpl) => ({
                id: tpl.id,
                label: tpl.name,
                detail: tpl.description,
              })),
              {
                id: '__open_canvas__',
                label: t(readLocale(), 'cmd.workflow.openStudio'),
              },
            ]
          },
          onSelect: (option) => {
            if (option.id !== '__open_canvas__') {
              const list = hub.getState().templates.length > 0 ? hub.getState().templates : BUILTIN_WORKFLOW_TEMPLATES
              const matched = list.find((tpl) => tpl.id === option.id)
              if (matched) hub.queueDraftForCanvas(matched)
            }
            openWorkflowCanvas()
          },
        },
      })
    } catch {
      return undefined
    }
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['commandUi'], (scoped) => {
        const cmdSvc = safeGetService<CommandUiServiceLike>(scoped, 'commandUi')
        return registerSlashCommand(cmdSvc)
      })
    } catch { /* optional commandUi */ }
  } else {
    const cmdSvc = safeGetService<CommandUiServiceLike>(ctx, 'commandUi')
    addDisposer(registerSlashCommand(cmdSvc))
  }

  const disposeAll = (): void => {
    for (const d of disposers.reverse()) {
      try { d() } catch { /* ignore */ }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'dsh-sora-workflow: client cleanup')
  }
  return disposeAll
}

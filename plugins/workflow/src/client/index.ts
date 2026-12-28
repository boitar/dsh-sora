/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-workflow`.
 *
 * Mounts cleanly with zero left-sidebar pollution:
 * 1. Single `sidebar.panellist` entry ("工作流" + live running/approval status dot)
 *    paired with top-level `main` page (`key: 'dsh-sora-workflow'`).
 * 2. Session-scoped Kettu suggestion & run progress cards (`conversation.chat.turnTail`,
 *    explicit `inject: (sessionId) => ({ sessionId, injectedSessionId: sessionId })`).
 * 3. Session-scoped HITL approval takeover overlay (`conversation.input.overlay`,
 *    explicit `inject: (sessionId) => ({ sessionId, injectedSessionId: sessionId })`).
 * 4. Settings › General row (`settings.general.item`, `order: 75`) for
 *    「对话自动建议工作流」.
 * 5. `/workflow` command via `ctx.commandUi.register(...)` (`kind: 'popupSelect'`)
 *    for quick template selection inside any session.
 *
 * Strictly zero `node:*` imports, zero blur filters, zero root platform overrides,
 * zero bare JSX text literals, and safe free-function `fetch` wrapper.
 *
 * @module @dsh-sora/dsh-workflow/client
 */

import { BUILTIN_WORKFLOW_TEMPLATES } from '../templates.ts'
import {
  createWorkflowClientHub,
  resolveSessionWorkingContext,
  type SessionListSnapshotLike,
  type WorkflowClientHub,
  type WorkspaceSnapshotLike,
} from './api.ts'
import { WorkflowPanelIconSvg } from './icons.ts'
import { resolveLocale, t, WORKFLOW_MESSAGES, type SupportedLocale } from './locales.ts'
import {
  createAutoSuggestSettingRow,
  createWorkflowComposerOverlay,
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
export * from './workflow-page.ts'
export * from './session-cards.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale'] as const
export const LOCALE_NAMESPACE = 'dshSoraWorkflow'
export const WORKFLOW_PANEL_ID = 'dsh-sora-workflow'
export const WORKFLOW_PANELLIST_ORDER = 25
export const WORKFLOW_TURN_TAIL_ID = 'dsh-sora-workflow-cards'
export const WORKFLOW_OVERLAY_ID = 'dsh-sora-workflow-overlay'
export const WORKFLOW_SETTING_ID = 'dsh-sora-workflow-auto-suggest'
export const WORKFLOW_SETTING_ORDER = 75

function getReact(): ReactHooksLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactHooksLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactHooksLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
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
  readonly list?: { getSnapshot?(): SessionListSnapshotLike }
}

interface WorkspacesServiceLike {
  readonly list?: { getSnapshot?(): WorkspaceSnapshotLike }
  getSnapshot?(): WorkspaceSnapshotLike
}

export interface WorkflowClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly layout?: LayoutServiceLike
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

  // Initial background sync + gentle heartbeat to keep tray metrics & sidebar dot fresh
  void hub.refreshState().catch(() => {})
  if (typeof setInterval === 'function') {
    const timer = setInterval(() => {
      void hub.refreshState().catch(() => {})
    }, 15_000)
    addDisposer(() => clearInterval(timer))
  }

  // 1. Top-level `main` page + single `sidebar.panellist` entry (zero sidebar pollution)
  const WorkflowMainPage = createWorkflowMainPage({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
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

  // 2. Session-scoped TurnTail Cards (Suggestion Card + Inline SVG Run Card)
  const TurnTailCards = createWorkflowTurnTailCards({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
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

  // 3. Session-scoped Bottom HITL Approval Overlay
  const ComposerOverlay = createWorkflowComposerOverlay({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    readFallbackCwd,
    onOpenWorkflowCanvas: openWorkflowCanvas,
  })
  addDisposer(
    ctx.slots.inject('conversation.input.overlay', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.overlay',
          id: WORKFLOW_OVERLAY_ID,
          order: 15,
          locale: LOCALE_NAMESPACE,
          inject: injectSessionId,
        },
        ComposerOverlay,
      ),
    ),
  )

  // 4. Settings › General › Auto-suggest workflows in chat toggle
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

  // 5. `/workflow` slash command via native `ctx.commandUi.register`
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

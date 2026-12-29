/**
 * Proactive Composer Left Workflow Pill (`conversation.input.left`, `order: 58`)
 * with Portaled viewport-clamped auto-flip quick menu.
 *
 * Visible on both Hero welcome screen and active conversations so users never
 * have to hunt inside the left sidebar overflow menu (`···`) or guess natural
 * language triggers.
 *
 * Strictly zero `node:*` imports, zero blur filters, zero bare JSX text.
 *
 * @module @dsh-sora/dsh-workflow/client/composer-entry
 */

import type { WorkflowDefinition, WorkflowModelSelection } from '../schema.ts'
import { BUILTIN_WORKFLOW_TEMPLATES } from '../templates.ts'
import {
  resolveSessionWorkingContext,
  type SessionScopedSlotProps,
  type WorkflowClientHub,
} from './api.ts'
import { WorkflowPanelIconSvg } from './icons.ts'
import { t, type SupportedLocale } from './locales.ts'
import type { ReactHooksLike } from './svg-canvas.ts'

export interface ReactDomPortalLike {
  createPortal?(children: unknown, container: Element): unknown
}

export interface WorkflowPopoverGeometry {
  readonly placement: 'top' | 'bottom'
  readonly left: number
  readonly top?: number
  readonly bottom?: number
  readonly width: number
  readonly maxHeight: number
}

const POPOVER_GAP_PX = 8
const VIEWPORT_MARGIN_PX = 12
const POPOVER_PREFERRED_WIDTH_PX = 356
const POPOVER_ESTIMATED_HEIGHT_PX = 340
const POPOVER_MAX_HEIGHT_PX = 460
const POPOVER_MIN_HEIGHT_PX = 180

/**
 * Compute viewport-clamped fixed geometry for the portaled workflow quick menu.
 * Automatically flips below the trigger when centered in the Hero welcome screen
 * (sufficient vertical room below and limited room above, or centered hero) so it
 * never covers the Hero prompt input or gets clipped off-screen, and computes a
 * dynamic `maxHeight` so the footer actions never overflow tight viewports (e.g. 1280×800).
 */
export function computeWorkflowPopoverBox(
  rect: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
    readonly bottom?: number
  },
  viewport: { readonly width: number; readonly height: number },
  options?: { readonly preferBelow?: boolean },
): WorkflowPopoverGeometry | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null
  }
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  const width = Math.min(POPOVER_PREFERRED_WIDTH_PX, Math.max(240, viewport.width - VIEWPORT_MARGIN_PX * 2))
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

export interface WorkflowComposerEntryDeps {
  readonly getReact: () => ReactHooksLike
  readonly getReactDom?: () => ReactDomPortalLike | undefined
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: WorkflowClientHub
  readonly readFallbackCwd?: (sessionId?: string) => string
  readonly readSessionModelHint?: (sessionId?: string) => Partial<WorkflowModelSelection> | undefined
  readonly onOpenWorkflowCanvas: () => void
}

export function createWorkflowComposerEntry(
  deps: WorkflowComposerEntryDeps,
): (props?: SessionScopedSlotProps) => unknown {
  return function WorkflowComposerEntry(props?: SessionScopedSlotProps): unknown {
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

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [, setTick] = React.useState<number>(0)
    const [open, setOpen] = React.useState<boolean>(false)
    const [busyTplId, setBusyTplId] = React.useState<string | null>(null)
    const [menuError, setMenuError] = React.useState<string | null>(null)
    const [box, setBox] = React.useState<WorkflowPopoverGeometry | null>(null)

    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const popoverRef = React.useRef<HTMLElement | null>(null)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      if (resolved.sessionId || resolved.cwd) {
        deps.hub.setActiveSessionContext(resolved.sessionId, resolved.cwd)
      }
    }, [resolved.sessionId, resolved.cwd])
    React.useEffect(() => deps.hub.subscribe(() => setTick((v) => v + 1)), [])

    const measure = React.useCallback(() => {
      if (!triggerRef.current || typeof window === 'undefined') return
      const rect = triggerRef.current.getBoundingClientRect()
      const computed = computeWorkflowPopoverBox(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        { preferBelow: resolved.blank },
      )
      setBox(computed)
    }, [resolved.blank])

    React.useEffect(() => {
      if (!open) return
      measure()
      void deps.hub.refreshState().catch(() => {})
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
    }, [open, measure])

    const state = deps.hub.getState()
    const allTemplates = state.templates.length > 0 ? state.templates : BUILTIN_WORKFLOW_TEMPLATES
    const myTemplates = allTemplates.filter((tpl) => !tpl.builtin)
    const builtinTemplates = allTemplates.filter((tpl) => Boolean(tpl.builtin))

    const sessionRuns = state.runs.filter(
      (r) =>
        (!resolved.sessionId || !r.sourceSessionId || r.sourceSessionId === resolved.sessionId) &&
        (r.status === 'running' || r.status === 'waiting_approval' || r.status === 'paused_interrupted'),
    )
    const sessionPendingSuggestions = state.suggestions.filter(
      (s) => s.status === 'pending' && (!resolved.sessionId || s.sessionId === resolved.sessionId),
    )
    const pendingApprovalCount = sessionRuns.reduce(
      (sum, r) => sum + r.approvals.filter((a) => a.status === 'pending').length,
      0,
    )
    const runningCount = sessionRuns.filter((r) => r.status === 'running').length

    const statusDot: 'approval' | 'running' | 'none' =
      pendingApprovalCount > 0 ? 'approval' : runningCount > 0 ? 'running' : 'none'

    const handleSendToChat = async (tpl: WorkflowDefinition): Promise<void> => {
      const targetSessionId = resolved.sessionId || deps.hub.getActiveSessionId() || 'default'
      setBusyTplId(tpl.id)
      setMenuError(null)
      try {
        await deps.hub.createSuggestion({
          sessionId: targetSessionId,
          workflowId: tpl.id,
          workflow: tpl,
          title: tpl.name,
          rationale: tpl.description || tpl.name,
          task: tpl.description || tpl.name,
        })
        setOpen(false)
      } catch (err) {
        setMenuError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      } finally {
        setBusyTplId(null)
      }
    }

    const handleStartNow = async (tpl: WorkflowDefinition): Promise<void> => {
      const targetCwd = resolved.cwd || deps.hub.getActiveCwd()
      if (!targetCwd) {
        setMenuError(t(locale, 'entry.needWorkspace'))
        return
      }
      setBusyTplId(tpl.id)
      setMenuError(null)
      try {
        const modelHint = deps.readSessionModelHint?.(resolved.sessionId)
        await deps.hub.startRun({
          workflowId: tpl.id,
          definition: tpl,
          task: tpl.description || tpl.name,
          cwd: targetCwd,
          sessionId: resolved.sessionId || deps.hub.getActiveSessionId(),
          ...(modelHint ? { modelHint } : {}),
        })
        setOpen(false)
      } catch (err) {
        setMenuError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      } finally {
        setBusyTplId(null)
      }
    }

    const handleEditTemplate = (tpl: WorkflowDefinition): void => {
      deps.hub.queueDraftForCanvas(tpl)
      setOpen(false)
      deps.onOpenWorkflowCanvas()
    }

    const renderTemplateRow = (tpl: WorkflowDefinition, allowStartDirect: boolean): unknown => {
      const isBusy = busyTplId === tpl.id
      return h(
        'div',
        { key: tpl.id, className: 'dsh-wf-pop-row', 'data-workflow-menu-template': tpl.id },
        h(
          'div',
          { className: 'dsh-wf-pop-row-main' },
          h('div', { className: 'dsh-wf-pop-row-title' }, tpl.name),
          tpl.description ? h('div', { className: 'dsh-wf-pop-row-desc' }, tpl.description) : null,
        ),
        h(
          'div',
          { className: 'dsh-wf-pop-row-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-mini-btn dsh-wf-mini-btn--primary',
              disabled: isBusy,
              'data-menu-action': 'preview',
              onClick: () => void handleSendToChat(tpl),
            },
            t(locale, 'entry.sendToChat'),
          ),
          allowStartDirect
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wf-mini-btn',
                  disabled: isBusy,
                  'data-menu-action': 'start',
                  onClick: () => void handleStartNow(tpl),
                },
                t(locale, 'entry.startNow'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-mini-btn',
              'data-menu-action': 'edit',
              onClick: () => handleEditTemplate(tpl),
            },
            t(locale, 'entry.edit'),
          ),
        ),
      )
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

    const menuNode = open
      ? h(
          'div',
          {
            ref: popoverRef,
            className: 'dsh-wf-entry-popover',
            role: 'menu',
            'data-workflow-quick-menu': '1',
            'data-placement': box?.placement ?? 'top',
            style: popoverStyle,
          },
          h(
            'div',
            { className: 'dsh-wf-pop-head' },
            h('span', null, t(locale, 'entry.menuTitle')),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-mini-btn',
                'data-menu-action': 'open-canvas',
                onClick: () => {
                  setOpen(false)
                  deps.onOpenWorkflowCanvas()
                },
              },
              t(locale, 'entry.openCanvas'),
            ),
          ),
          h(
            'div',
            { className: 'dsh-wf-pop-body' },
            menuError ? h('div', { className: 'dsh-wf-error-banner', style: { margin: 0 }, role: 'alert' }, menuError) : null,

            // 1. Active / Waiting Approval runs in current session
            sessionRuns.length > 0 || sessionPendingSuggestions.length > 0
              ? h(
                  'div',
                  { className: 'dsh-wf-pop-section', 'data-menu-section': 'active' },
                  h('div', { className: 'dsh-wf-pop-section-title' }, t(locale, 'entry.activeSection')),
                  ...sessionRuns.slice(0, 3).map((r) =>
                    h(
                      'div',
                      { key: r.id, className: 'dsh-wf-pop-row' },
                      h(
                        'div',
                        { className: 'dsh-wf-pop-row-main' },
                        h('div', { className: 'dsh-wf-pop-row-title' }, r.workflowName),
                        h('div', { className: 'dsh-wf-pop-row-desc' }, t(locale, `status.${r.status}`)),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-wf-mini-btn',
                          onClick: () => {
                            setOpen(false)
                            deps.onOpenWorkflowCanvas()
                          },
                        },
                        t(locale, 'entry.viewActive'),
                      ),
                    ),
                  ),
                )
              : null,

            // 2. My Templates (pinned at top!)
            h(
              'div',
              { className: 'dsh-wf-pop-section', 'data-menu-section': 'my-templates' },
              h(
                'div',
                { className: 'dsh-wf-pop-section-title' },
                t(locale, 'entry.myTemplates', { count: myTemplates.length }),
              ),
              myTemplates.length === 0
                ? h('div', { className: 'dsh-wf-muted', style: { padding: '2px 4px' } }, t(locale, 'entry.myTemplatesEmpty'))
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, ...myTemplates.map((tpl) => renderTemplateRow(tpl, true))),
            ),

            // 3. Built-in Templates
            h(
              'div',
              { className: 'dsh-wf-pop-section', 'data-menu-section': 'builtin-templates' },
              h(
                'div',
                { className: 'dsh-wf-pop-section-title' },
                t(locale, 'entry.builtinTemplates', { count: builtinTemplates.length }),
              ),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                ...builtinTemplates.map((tpl) => renderTemplateRow(tpl, false)),
              ),
            ),
          ),
          // 4. Footer quick actions: AI Generate + Open Studio Canvas
          h(
            'div',
            { className: 'dsh-wf-pop-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-mini-btn dsh-wf-mini-btn--primary',
                'data-menu-action': 'ai-generate',
                onClick: () => {
                  deps.hub.queueAiGenerateForCanvas()
                  setOpen(false)
                  deps.onOpenWorkflowCanvas()
                },
              },
              t(locale, 'entry.aiGenerate'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-mini-btn',
                'data-menu-action': 'open-canvas-footer',
                onClick: () => {
                  setOpen(false)
                  deps.onOpenWorkflowCanvas()
                },
              },
              t(locale, 'entry.openCanvas'),
            ),
          ),
        )
      : null

    const reactDom = deps.getReactDom?.()
    const renderedMenu =
      menuNode && reactDom && typeof reactDom.createPortal === 'function' && typeof document !== 'undefined' && document.body
        ? reactDom.createPortal(menuNode, document.body)
        : menuNode

    return h(
      'div',
      { className: 'dsh-wf-entry-wrap', 'data-dsh-sora-workflow-entry': '1' },
      h(
        'button',
        {
          ref: triggerRef,
          type: 'button',
          className: 'dsh-wf-entry-pill',
          'aria-label': t(locale, 'entry.btnAria'),
          'aria-expanded': open,
          'aria-haspopup': 'menu',
          'data-active': open || statusDot !== 'none' ? 'true' : 'false',
          'data-workflow-entry-btn': '1',
          onClick: () => {
            setMenuError(null)
            setOpen((prev) => !prev)
          },
        },
        WorkflowPanelIconSvg(React, 14, statusDot),
        h('span', null, t(locale, 'entry.btnLabel')),
        pendingApprovalCount > 0
          ? h('span', { className: 'dsh-wf-entry-badge' }, t(locale, 'entry.pendingApprovalBadge', { count: pendingApprovalCount }))
          : runningCount > 0
            ? h(
                'span',
                { className: 'dsh-wf-entry-badge dsh-wf-entry-badge--running' },
                t(locale, 'entry.runningBadge', { count: runningCount }),
              )
            : sessionPendingSuggestions.length > 0
              ? h('span', { className: 'dsh-wf-entry-badge dsh-wf-entry-badge--running' }, t(locale, 'entry.suggestionBadge'))
              : null,
      ),
      renderedMenu,
    )
  }
}

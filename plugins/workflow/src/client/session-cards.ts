/**
 * Session-embedded UI surfaces for `@dsh-sora/dsh-workflow`:
 * 1. Kettu-style Workflow Suggestion Card (`conversation.chat.turnTail`, `scope: 'session'`)
 *    with compact SVG flow diagram (parallel forks + dashed send-back edges),
 *    collapsible tool/validation trace, security guardrail summary, expandable
 *    YAML (`format: 2`), and 4 actions: Start Now / Save Template / Tweak in Canvas / Dismiss.
 * 2. Inline SVG Run Progress Card (`conversation.chat.turnTail`, `scope: 'session'`)
 *    with clickable Worktree nodes focusing the right-side Git Workbench and
 *    one-click checkpoint resume for `paused_interrupted` runs.
 * 3. Bottom HITL Approval Takeover Card (`conversation.input.overlay`, `scope: 'session'`)
 *    for gate / tool_approval / circuit_breaker with Approve / Send Back with Feedback /
 *    Inspect Diff (rightbar Git focus) / Abort Workflow.
 * 4. Settings › General toggle row (`settings.general.item`, `order: 75`) for
 *    「对话自动建议工作流」(`autoSuggestInChat`).
 *
 * Strictly zero `node:*` imports, zero bare JSX text literals, and strictly
 * follows verified DSH v0.2.2-rc.5 `resolveSessionWorkingContext` (SessionSnapshot has NO `.cwd`).
 *
 * @module @dsh-sora/dsh-workflow/client/session-cards
 */

import type { WorkflowApprovalItem, WorkflowRun, WorkflowSuggestion } from '../schema.ts'
import {
  focusGitWorkbenchWorktree,
  resolveSessionWorkingContext,
  type SessionScopedSlotProps,
  type WorkflowClientHub,
} from './api.ts'
import { GateShieldIcon, GitBranchMiniIcon } from './icons.ts'
import { t, type SupportedLocale } from './locales.ts'
import { renderCompactWorkflowSvg, type ReactHooksLike } from './svg-canvas.ts'

export interface SessionCardsDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: WorkflowClientHub
  readonly readFallbackCwd?: (sessionId?: string) => string
  readonly onOpenWorkflowCanvas: () => void
}

export interface TurnTailSlotProps extends SessionScopedSlotProps {
  readonly turn?: { readonly isLast?: boolean; readonly index?: number }
}

export function createWorkflowTurnTailCards(deps: SessionCardsDeps): (props?: TurnTailSlotProps) => unknown {
  return function WorkflowTurnTailCards(props?: TurnTailSlotProps): unknown {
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
    const cwd = resolved.cwd

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [, setTick] = React.useState<number>(0)
    const [openTraceIds, setOpenTraceIds] = React.useState<Record<string, boolean>>({})
    const [openYamlIds, setOpenYamlIds] = React.useState<Record<string, boolean>>({})
    const [savedIds, setSavedIds] = React.useState<Record<string, boolean>>({})
    const [busyId, setBusyId] = React.useState<string | null>(null)
    const [cardError, setCardError] = React.useState<string | null>(null)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      if (sessionId || cwd) deps.hub.setActiveSessionContext(sessionId, cwd)
    }, [sessionId, cwd])
    React.useEffect(() => deps.hub.subscribe(() => setTick((v) => v + 1)), [])

    // Render only on the latest turn if `turn.isLast` is explicitly false
    if (props?.turn && props.turn.isLast === false) return null

    const state = deps.hub.getState()
    const pendingSuggestions: readonly WorkflowSuggestion[] = state.suggestions.filter(
      (s) => s.status === 'pending' && (!sessionId || s.sessionId === sessionId),
    )
    const sessionRuns: readonly WorkflowRun[] = state.runs
      .filter((r) => !sessionId || r.sourceSessionId === sessionId)
      .slice(0, 2)

    if (pendingSuggestions.length === 0 && sessionRuns.length === 0) {
      return null
    }

    const renderSuggestionCard = (sug: WorkflowSuggestion): unknown => {
      const showTrace = Boolean(openTraceIds[sug.id])
      const showYaml = Boolean(openYamlIds[sug.id])
      const isBusy = busyId === sug.id

      return h(
        'div',
        {
          key: sug.id,
          className: 'dsh-wf-chat-card',
          'data-workflow-suggestion-card': sug.id,
        },
        h(
          'div',
          { className: 'dsh-wf-chat-card-head' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('span', { className: 'dsh-wf-pill dsh-wf-pill--blue' }, t(locale, 'card.suggestion.badge')),
            h('strong', null, sug.title),
          ),
          h(
            'span',
            { className: 'dsh-wf-muted' },
            t(locale, 'card.suggestion.guardrails', {
              parallel: sug.guardrails.parallel,
              sendBack: sug.guardrails.maxSendBack,
              maxRounds: sug.guardrails.maxRounds,
            }),
          ),
        ),
        h('div', { className: 'dsh-wf-muted' }, sug.rationale),
        h(
          'div',
          { className: 'dsh-wf-compact-svg-box' },
          renderCompactWorkflowSvg({
            React,
            locale,
            definition: sug.definition,
          }),
        ),
        sug.guardrails.worktreeNodes.length > 0
          ? h(
              'div',
              { className: 'dsh-wf-muted' },
              t(locale, 'card.suggestion.worktrees', { nodes: sug.guardrails.worktreeNodes.join('、') }),
            )
          : null,
        sug.guardrails.gateNodes.length > 0
          ? h(
              'div',
              { className: 'dsh-wf-muted' },
              t(locale, 'card.suggestion.gates', { nodes: sug.guardrails.gateNodes.join('、') }),
            )
          : null,
        h(
          'div',
          { className: 'dsh-wf-ai-chips' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-chip',
              onClick: () => setOpenTraceIds((prev) => ({ ...prev, [sug.id]: !showTrace })),
            },
            showTrace
              ? t(locale, 'card.suggestion.traceHide')
              : t(locale, 'card.suggestion.traceToggle', { count: sug.trace.length }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-chip',
              onClick: () => setOpenYamlIds((prev) => ({ ...prev, [sug.id]: !showYaml })),
            },
            showYaml ? t(locale, 'card.suggestion.yamlHide') : t(locale, 'card.suggestion.yamlToggle'),
          ),
        ),
        showTrace
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              ...sug.trace.map((item, idx) =>
                h('div', { key: `tr-${idx}`, className: 'dsh-wf-muted' }, `${item.step}: ${item.detail}`),
              ),
            )
          : null,
        showYaml ? h('pre', { className: 'dsh-wf-pre' }, sug.yaml) : null,
        savedIds[sug.id] ? h('div', { className: 'dsh-wf-muted' }, t(locale, 'card.suggestion.savedNotice')) : null,
        h(
          'div',
          { className: 'dsh-wf-chat-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn dsh-wf-btn--primary',
              disabled: isBusy,
              'data-action': 'start-suggestion',
              onClick: () => {
                const targetCwd = cwd || deps.hub.getActiveCwd()
                if (!targetCwd) {
                  setCardError(t(locale, 'run.cwdMissing'))
                  return
                }
                setBusyId(sug.id)
                setCardError(null)
                void deps.hub
                  .startSuggestion(sug.id, targetCwd)
                  .catch((err) => setCardError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) })))
                  .finally(() => setBusyId(null))
              },
            },
            t(locale, 'card.suggestion.startNow'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn',
              disabled: isBusy,
              'data-action': 'save-suggestion',
              onClick: () => {
                setBusyId(sug.id)
                void deps.hub
                  .saveSuggestionTemplate(sug.id)
                  .then(() => setSavedIds((prev) => ({ ...prev, [sug.id]: true })))
                  .catch((err) => setCardError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) })))
                  .finally(() => setBusyId(null))
              },
            },
            t(locale, 'card.suggestion.saveTemplate'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn',
              'data-action': 'edit-in-canvas',
              onClick: () => {
                deps.hub.queueDraftForCanvas(sug.definition)
                deps.onOpenWorkflowCanvas()
              },
            },
            t(locale, 'card.suggestion.editInCanvas'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn',
              disabled: isBusy,
              'data-action': 'cancel-suggestion',
              onClick: () => {
                setBusyId(sug.id)
                void deps.hub
                  .revokeSuggestion(sug.id)
                  .finally(() => setBusyId(null))
              },
            },
            t(locale, 'card.suggestion.cancel'),
          ),
        ),
      )
    }

    const renderRunCard = (run: WorkflowRun): unknown => {
      const doneCount = Object.values(run.steps).filter((s) => s.status === 'completed').length
      const totalCount = run.definition.nodes.length
      const worktreeStep = Object.values(run.steps).find((s) => Boolean(s.worktreePath))

      return h(
        'div',
        {
          key: run.id,
          className: 'dsh-wf-chat-card',
          'data-workflow-run-card': run.id,
        },
        h(
          'div',
          { className: 'dsh-wf-chat-card-head' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h(
              'span',
              {
                className:
                  run.status === 'completed'
                    ? 'dsh-wf-pill dsh-wf-pill--green'
                    : run.status === 'waiting_approval' || run.status === 'paused_interrupted'
                      ? 'dsh-wf-pill dsh-wf-pill--amber'
                      : 'dsh-wf-pill dsh-wf-pill--blue',
              },
              t(locale, `status.${run.status}`),
            ),
            h('strong', null, run.workflowName),
          ),
          h(
            'span',
            { className: 'dsh-wf-muted' },
            t(locale, 'card.run.stepCount', { done: doneCount, total: totalCount }),
          ),
        ),
        h(
          'div',
          { className: 'dsh-wf-compact-svg-box' },
          renderCompactWorkflowSvg({
            React,
            locale,
            definition: run.definition,
            run,
            onFocusWorktree: (wtPath) => focusGitWorkbenchWorktree(wtPath, 'changes'),
          }),
        ),
        h(
          'div',
          { className: 'dsh-wf-chat-actions' },
          run.status === 'paused_interrupted'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wf-btn dsh-wf-btn--primary',
                  onClick: () => void deps.hub.resumeRun(run.id),
                },
                t(locale, 'run.resumeBtn'),
              )
            : null,
          worktreeStep?.worktreePath
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wf-btn',
                  onClick: () => focusGitWorkbenchWorktree(worktreeStep.worktreePath!, 'changes'),
                },
                GitBranchMiniIcon(React, 13),
                t(locale, 'run.openWorktree'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn',
              onClick: () => deps.onOpenWorkflowCanvas(),
            },
            t(locale, 'card.run.openCanvas'),
          ),
        ),
      )
    }

    return h(
      'div',
      { 'data-dsh-sora-workflow-turn-tail': '1' },
      cardError ? h('div', { className: 'dsh-wf-error-banner', role: 'alert' }, cardError) : null,
      ...pendingSuggestions.map(renderSuggestionCard),
      ...sessionRuns.map(renderRunCard),
    )
  }
}

/**
 * Bottom HITL Approval Takeover Card mounted at `conversation.input.overlay`
 * (`scope: 'session'`). Also keeps active session `sessionId` & `cwd` synced
 * into `WorkflowClientHub`.
 */
export function createWorkflowComposerOverlay(deps: SessionCardsDeps): (props?: SessionScopedSlotProps) => unknown {
  return function WorkflowComposerOverlay(props?: SessionScopedSlotProps): unknown {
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
    const [feedback, setFeedback] = React.useState<string>('')
    const [submitting, setSubmitting] = React.useState<boolean>(false)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      if (resolved.sessionId || resolved.cwd) {
        deps.hub.setActiveSessionContext(resolved.sessionId, resolved.cwd)
      }
    }, [resolved.sessionId, resolved.cwd])
    React.useEffect(() => deps.hub.subscribe(() => setTick((v) => v + 1)), [])

    const state = deps.hub.getState()
    let pending: { readonly run: WorkflowRun; readonly approval: WorkflowApprovalItem } | null = null
    for (const run of state.runs) {
      if (resolved.sessionId && run.sourceSessionId && run.sourceSessionId !== resolved.sessionId) {
        continue
      }
      const ap = run.approvals.find((a) => a.status === 'pending')
      if (ap) {
        pending = { run, approval: ap }
        break
      }
    }

    if (!pending) return null
    const { run, approval } = pending

    const submitDecision = (decision: 'approve' | 'send_back' | 'abort'): void => {
      setSubmitting(true)
      void deps.hub
        .resolveApproval(run.id, approval.id, {
          decision,
          ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
          ...(approval.targetStepId ? { targetStepId: approval.targetStepId } : {}),
        })
        .then(() => setFeedback(''))
        .finally(() => setSubmitting(false))
    }

    return h(
      'div',
      { className: 'dsh-wf-hitl-card', 'data-workflow-hitl-card': approval.id },
      h(
        'div',
        { className: 'dsh-wf-chat-card-head' },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          GateShieldIcon(React, 15),
          h('span', { className: 'dsh-wf-pill dsh-wf-pill--amber' }, t(locale, 'hitl.badge')),
          h('strong', null, approval.title),
        ),
        h('span', { className: 'dsh-wf-muted' }, t(locale, `hitl.kind.${approval.kind}`)),
      ),
      h('div', { style: { fontSize: '12px', whiteSpace: 'pre-wrap' } }, approval.reason),
      h('input', {
        className: 'dsh-wf-input',
        value: feedback,
        placeholder: t(locale, 'hitl.feedbackPlaceholder'),
        onChange: (ev: { target: { value: string } }) => setFeedback(ev.target.value),
      }),
      h(
        'div',
        { className: 'dsh-wf-chat-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-wf-btn dsh-wf-btn--primary',
            disabled: submitting,
            'data-hitl-action': 'approve',
            onClick: () => submitDecision('approve'),
          },
          t(locale, 'hitl.approve'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-wf-btn dsh-wf-btn--amber',
            disabled: submitting,
            'data-hitl-action': 'send_back',
            onClick: () => submitDecision('send_back'),
          },
          t(locale, 'hitl.sendBack'),
        ),
        approval.worktreePath
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-btn',
                'data-hitl-action': 'view_diff',
                onClick: () => focusGitWorkbenchWorktree(approval.worktreePath!, 'changes'),
              },
              GitBranchMiniIcon(React, 13),
              t(locale, 'hitl.viewDiff'),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-wf-btn dsh-wf-btn--danger',
            disabled: submitting,
            'data-hitl-action': 'abort',
            onClick: () => submitDecision('abort'),
          },
          t(locale, 'hitl.abort'),
        ),
      ),
    )
  }
}

/**
 * Settings › General toggle row (`settings.general.item`, `order: 75`) for
 * 「对话自动建议工作流」(`autoSuggestInChat`).
 */
export function createAutoSuggestSettingRow(deps: {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: WorkflowClientHub
}): () => unknown {
  return function WorkflowAutoSuggestSettingRow(): unknown {
    const React = deps.getReact()
    const h = React.createElement
    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [enabled, setEnabled] = React.useState<boolean>(() => deps.hub.getState().settings.autoSuggestInChat)
    const [saving, setSaving] = React.useState<boolean>(false)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      const unsub = deps.hub.subscribe(() => {
        setEnabled(deps.hub.getState().settings.autoSuggestInChat)
      })
      void deps.hub.refreshState().catch(() => {})
      return unsub
    }, [])

    const toggle = (): void => {
      const next = !enabled
      setEnabled(next)
      setSaving(true)
      void deps.hub
        .updateSettings({ autoSuggestInChat: next })
        .catch(() => setEnabled(!next))
        .finally(() => setSaving(false))
    }

    return h(
      'div',
      { className: 'dsh-wf-setting-row', 'data-workflow-auto-suggest-setting': '1' },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('strong', { style: { fontSize: '13px' } }, t(locale, 'settings.autoSuggest.title')),
        h('span', { className: 'dsh-wf-muted' }, t(locale, 'settings.autoSuggest.desc')),
      ),
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          disabled: saving,
          className: enabled ? 'dsh-wf-btn dsh-wf-btn--primary' : 'dsh-wf-btn',
          onClick: toggle,
        },
        t(locale, enabled ? 'settings.autoSuggest.on' : 'settings.autoSuggest.off'),
      ),
    )
  }
}

/**
 * Session-embedded UI surfaces for `@dsh-sora/dsh-workflow`:
 * 1. Kettu-style Workflow Suggestion Card & Inline SVG Run Card
 *    (`conversation.chat.turnTail`, `scope: 'session'`) — deduplicated to ONLY
 *    render on the latest mounted turn (handling both upstream numeric `turn`
 *    and legacy `{ isLast }` test objects).
 * 2. Flow-layout Composer Dock (`conversation.input.dock`, `scope: 'session'`) —
 *    renders:
 *    (a) 100% opaque non-overlapping HITL Approval Gate Card in pure flex-column
 *        flow directly above the Composer InputBar (NEVER overlaps Composer!);
 *    (b) Guaranteed fallback Suggestion / Run Card when no `turnTail` is mounted
 *        yet (e.g., blank Hero session after picking a template from the Workflow
 *        button or Canvas, or mid-turn before `turn-tail` closes).
 * 3. Settings › General toggle row (`settings.general.item`, `order: 75`) for
 *    「对话自动建议工作流」(`autoSuggestInChat`).
 *
 * Strictly zero `node:*` imports, zero bare JSX text literals, and strictly
 * follows verified DSH v0.2.2-rc.5 `resolveSessionWorkingContext` (SessionSnapshot has NO `.cwd`).
 *
 * @module @dsh-sora/dsh-workflow/client/session-cards
 */

import type {
  WorkflowApprovalItem,
  WorkflowModelSelection,
  WorkflowRun,
  WorkflowSuggestion,
} from '../schema.ts'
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
  readonly readSessionModelHint?: (sessionId?: string) => Partial<WorkflowModelSelection> | undefined
  readonly onOpenWorkflowCanvas: () => void
}

export interface TurnTailSlotProps extends SessionScopedSlotProps {
  readonly turn?:
    | number
    | {
        readonly turn?: number
        readonly isLast?: boolean
        readonly index?: number
      }
  readonly seq?: number
}

export function resolveTurnNumber(turn: TurnTailSlotProps['turn'], seq?: number): number | null {
  if (typeof turn === 'number' && Number.isFinite(turn)) return turn
  if (turn && typeof turn === 'object') {
    // Real upstream `@deepseek-ai/dsh-client-ui-chat` passes `TurnLocation { turn: number, start, end, ... }`
    if (typeof turn.turn === 'number' && Number.isFinite(turn.turn)) return turn.turn
    if (typeof turn.index === 'number' && Number.isFinite(turn.index)) return turn.index
  }
  if (typeof seq === 'number' && Number.isFinite(seq)) return seq
  return null
}

function renderSessionWorkflowCardsBlock(params: {
  readonly React: ReactHooksLike
  readonly locale: SupportedLocale
  readonly deps: SessionCardsDeps
  readonly sessionId: string | undefined
  readonly cwd: string
  readonly pendingSuggestions: readonly WorkflowSuggestion[]
  readonly sessionRuns: readonly WorkflowRun[]
  readonly openTraceIds: Record<string, boolean>
  readonly setOpenTraceIds: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void
  readonly openYamlIds: Record<string, boolean>
  readonly setOpenYamlIds: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void
  readonly savedIds: Record<string, boolean>
  readonly setSavedIds: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void
  readonly busyId: string | null
  readonly setBusyId: (id: string | null) => void
  readonly cardError: string | null
  readonly setCardError: (msg: string | null) => void
  readonly containerAttr: Record<string, string>
}): unknown {
  const {
    React,
    locale,
    deps,
    sessionId,
    cwd,
    pendingSuggestions,
    sessionRuns,
    openTraceIds,
    setOpenTraceIds,
    openYamlIds,
    setOpenYamlIds,
    savedIds,
    setSavedIds,
    busyId,
    setBusyId,
    cardError,
    setCardError,
    containerAttr,
  } = params
  const h = React.createElement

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
      savedIds[sug.id] ? h('div', { className: 'dsh-wf-toast', style: { margin: 0 } }, t(locale, 'card.suggestion.savedNotice')) : null,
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
              const modelHint = deps.readSessionModelHint?.(sessionId)
              setBusyId(sug.id)
              setCardError(null)
              void deps.hub
                .startSuggestion(sug.id, targetCwd, modelHint)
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
              deps.hub.queueSuggestionForCanvas(sug)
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
    const hasNonGitFallback =
      !worktreeStep?.worktreePath &&
      Object.values(run.steps).some((s) => !s.worktreePath && s.worktreeFallbackReason === 'NOT_A_GIT_REPO')
    const failedStep = Object.values(run.steps).find((s) => s.status === 'failed' && s.error)
    const runErrorText = run.error || failedStep?.error || ''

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
                  : run.status === 'failed'
                    ? 'dsh-wf-pill dsh-wf-pill--red'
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
      run.status === 'failed' && runErrorText
        ? h(
            'div',
            { className: 'dsh-wf-error-banner', style: { margin: 0 }, role: 'alert' },
            t(locale, 'card.run.errorPrefix', { msg: runErrorText }),
          )
        : null,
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
      worktreeStep?.worktreePath
        ? h(
            'div',
            {
              style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
              'data-workflow-run-worktree': worktreeStep.worktreePath,
            },
            h('span', { className: 'dsh-wf-pill dsh-wf-pill--green' }, t(locale, 'canvas.worktreeBadge')),
            worktreeStep.branch
              ? h(
                  'span',
                  {
                    className: 'dsh-wf-pill',
                    style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
                    'data-workflow-run-branch': worktreeStep.branch,
                  },
                  GitBranchMiniIcon(React, 12),
                  worktreeStep.branch,
                )
              : null,
          )
        : hasNonGitFallback
          ? h(
              'div',
              {
                style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
                'data-workflow-run-non-git-fallback': 'true',
              },
              h('span', { className: 'dsh-wf-pill' }, t(locale, 'card.run.nonGitFallbackNotice')),
            )
          : null,
      h(
        'div',
        { className: 'dsh-wf-chat-actions' },
        run.status === 'paused_interrupted' || run.status === 'failed'
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-btn dsh-wf-btn--primary',
                'data-action': run.status === 'failed' ? 'retry-run' : 'resume-run',
                onClick: () => {
                  setCardError(null)
                  void deps.hub
                    .resumeRun(run.id)
                    .catch((err) => setCardError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) })))
                },
              },
              t(locale, run.status === 'failed' ? 'card.run.retryBtn' : 'run.resumeBtn'),
            )
          : null,
        worktreeStep?.worktreePath
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-btn',
                'data-action': 'inspect-run-diff',
                onClick: () => focusGitWorkbenchWorktree(worktreeStep.worktreePath!, 'changes'),
              },
              GitBranchMiniIcon(React, 13),
              t(locale, 'run.openWorktree'),
            )
          : null,
        worktreeStep?.worktreePath
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-wf-btn',
                'data-action': 'merge-run-worktree',
                onClick: () => focusGitWorkbenchWorktree(worktreeStep.worktreePath!, 'merge'),
              },
              t(locale, 'card.run.mergeCleanup'),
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
    containerAttr,
    cardError ? h('div', { className: 'dsh-wf-error-banner', style: { margin: 0 }, role: 'alert' }, cardError) : null,
    ...pendingSuggestions.map(renderSuggestionCard),
    ...sessionRuns.map(renderRunCard),
  )
}

export function createWorkflowTurnTailCards(deps: SessionCardsDeps): (props?: TurnTailSlotProps) => unknown {
  return function WorkflowTurnTailCards(props?: TurnTailSlotProps): unknown {
    const React = deps.getReact()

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
    const turnNum = resolveTurnNumber(props?.turn, props?.seq)

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [, setTick] = React.useState<number>(0)
    const [openTraceIds, setOpenTraceIds] = React.useState<Record<string, boolean>>({})
    const [openYamlIds, setOpenYamlIds] = React.useState<Record<string, boolean>>({})
    const [savedIds, setSavedIds] = React.useState<Record<string, boolean>>({})
    const [busyId, setBusyId] = React.useState<string | null>(null)
    const [cardError, setCardError] = React.useState<string | null>(null)

    const instanceTokenRef = React.useRef<symbol | null>(null)
    if (instanceTokenRef.current === null) {
      instanceTokenRef.current = Symbol('turnTail')
    }
    const instanceToken = instanceTokenRef.current
    const effectiveTurnIndex = turnNum ?? 0

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      if (sessionId || cwd) deps.hub.setActiveSessionContext(sessionId, cwd)
    }, [sessionId, cwd])
    React.useEffect(() => deps.hub.subscribe(() => setTick((v) => v + 1)), [])
    React.useEffect(
      () => deps.hub.registerTurnTail(sessionId, effectiveTurnIndex, instanceToken),
      [sessionId, effectiveTurnIndex, instanceToken],
    )

    // Legacy object shape (`turn.isLast === false`) explicitly skips non-last turns
    if (props?.turn && typeof props.turn === 'object' && props.turn.isLast === false) return null

    // Deduplicate across ALL turn shapes (`TurnLocation { turn }`, bare `number`, `turn.index`, or `seq`)
    // AND tie-break duplicate same-turn instances via stable per-instance `token`.
    if (!deps.hub.isLatestTurnTail(sessionId, instanceToken, effectiveTurnIndex)) {
      return null
    }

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

    return renderSessionWorkflowCardsBlock({
      React,
      locale,
      deps,
      sessionId,
      cwd,
      pendingSuggestions,
      sessionRuns,
      openTraceIds,
      setOpenTraceIds,
      openYamlIds,
      setOpenYamlIds,
      savedIds,
      setSavedIds,
      busyId,
      setBusyId,
      cardError,
      setCardError,
      containerAttr: { 'data-dsh-sora-workflow-turn-tail': '1' },
    })
  }
}

/**
 * Flow-layout Composer Dock mounted at `conversation.input.dock` (`scope: 'session'`).
 *
 * Upstream `dsh-client-ui-conversation` places `conversation.input.dock` in normal
 * flex-column flow DIRECTLY ABOVE `inputBar` inside `composerStack` — completely
 * eliminating the P0 Composer overlap & bleed-through caused by `conversation.input.overlay`'s
 * `position: absolute; height: 0;` anchor!
 *
 * Also acts as a guaranteed fallback host for pending suggestion / run cards whenever
 * a session has 0 mounted `turnTail` nodes (e.g., blank Hero session or mid-turn).
 */
export function createWorkflowComposerDock(deps: SessionCardsDeps): (props?: SessionScopedSlotProps) => unknown {
  return function WorkflowComposerDock(props?: SessionScopedSlotProps): unknown {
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
    const [feedback, setFeedback] = React.useState<string>('')
    const [submitting, setSubmitting] = React.useState<boolean>(false)
    const [hitlError, setHitlError] = React.useState<string | null>(null)
    const [openTraceIds, setOpenTraceIds] = React.useState<Record<string, boolean>>({})
    const [openYamlIds, setOpenYamlIds] = React.useState<Record<string, boolean>>({})
    const [savedIds, setSavedIds] = React.useState<Record<string, boolean>>({})
    const [busyId, setBusyId] = React.useState<string | null>(null)
    const [cardError, setCardError] = React.useState<string | null>(null)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      if (sessionId || cwd) {
        deps.hub.setActiveSessionContext(sessionId, cwd)
      }
    }, [sessionId, cwd])
    React.useEffect(() => deps.hub.subscribe(() => setTick((v) => v + 1)), [])

    const state = deps.hub.getState()
    let pending: { readonly run: WorkflowRun; readonly approval: WorkflowApprovalItem } | null = null
    for (const run of state.runs) {
      if (sessionId && run.sourceSessionId && run.sourceSessionId !== sessionId) {
        continue
      }
      const ap = run.approvals.find((a) => a.status === 'pending')
      if (ap) {
        pending = { run, approval: ap }
        break
      }
    }

    // Fallback suggestion/run cards ONLY when no `turnTail` is mounted for this session
    // (for example, right after triggering a template from the Workflow button on a blank Hero session).
    const needDockFallback = !deps.hub.hasMountedTurnTail(sessionId)
    const fallbackSuggestions: readonly WorkflowSuggestion[] = needDockFallback
      ? state.suggestions.filter(
          (s) => s.status === 'pending' && (!sessionId || s.sessionId === sessionId),
        )
      : []
    const fallbackRuns: readonly WorkflowRun[] = needDockFallback
      ? state.runs.filter((r) => !sessionId || r.sourceSessionId === sessionId).slice(0, 1)
      : []

    if (!pending && fallbackSuggestions.length === 0 && fallbackRuns.length === 0) {
      return null
    }

    const hitlNode = pending
      ? (() => {
          const { run, approval } = pending
          const submitDecision = (decision: 'approve' | 'send_back' | 'abort'): void => {
            setSubmitting(true)
            setHitlError(null)
            void deps.hub
              .resolveApproval(run.id, approval.id, {
                decision,
                ...(feedback.trim() ? { feedback: feedback.trim() } : {}),
                ...(approval.targetStepId ? { targetStepId: approval.targetStepId } : {}),
              })
              .then(() => setFeedback(''))
              .catch((err) => setHitlError(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) })))
              .finally(() => setSubmitting(false))
          }

          return h(
            'div',
            {
              className: 'dsh-wf-hitl-card',
              'data-workflow-hitl-card': approval.id,
              'data-workflow-dock-layout': 'flow',
            },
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
            hitlError ? h('div', { className: 'dsh-wf-error-banner', style: { margin: 0 }, role: 'alert' }, hitlError) : null,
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
        })()
      : null

    const fallbackCardsNode =
      fallbackSuggestions.length > 0 || fallbackRuns.length > 0
        ? renderSessionWorkflowCardsBlock({
            React,
            locale,
            deps,
            sessionId,
            cwd,
            pendingSuggestions: fallbackSuggestions,
            sessionRuns: fallbackRuns,
            openTraceIds,
            setOpenTraceIds,
            openYamlIds,
            setOpenYamlIds,
            savedIds,
            setSavedIds,
            busyId,
            setBusyId,
            cardError,
            setCardError,
            containerAttr: { 'data-dsh-sora-workflow-dock-cards': '1' },
          })
        : null

    return h(
      'div',
      { className: 'dsh-wf-dock-stack', 'data-dsh-sora-workflow-dock': '1' },
      fallbackCardsNode,
      hitlNode,
    )
  }
}

/** Backward-compatible alias for `createWorkflowComposerDock`. */
export const createWorkflowComposerOverlay = createWorkflowComposerDock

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

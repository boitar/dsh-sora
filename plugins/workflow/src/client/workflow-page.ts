/**
 * Top-level `main` page ("工作流") for `@dsh-sora/dsh-workflow`.
 *
 * Includes:
 * - Header: template switcher, inline rename, Author/Runtime mode switch,
 *   VDI concurrency slider (1..4), YAML/JSON modal (view + copy + import),
 *   Save Template & Start Run buttons.
 * - Canvas toolbar: + Agent Step, + Approval Gate, + Parallel Branch,
 *   Auto Layout, Undo/Redo, New Blank, Save Copy.
 * - Minimalist AI Author bar (Author mode only, clean ink/paper chrome, zero
 *   purple gradients): NL prompt + Patch Graph / Generate New + quick chips +
 *   change receipt strip (View YAML + Undo This Edit).
 * - Interactive dot-grid SVG canvas + right-side Node/Edge Inspector (with
 *   one-click upstream variable insert chips) & Runtime Control Panel (with
 *   checkpoint resume, send-back simulation, and Git Workbench worktree focus).
 *
 * Strictly zero `node:*` imports, zero bare JSX text literals.
 *
 * @module @dsh-sora/dsh-workflow/client/workflow-page
 */

import {
  edgeStableKey,
  MAX_PARALLEL_LIMIT,
  MAX_SEND_BACK_LIMIT,
  MIN_PARALLEL_LIMIT,
  MIN_SEND_BACK_LIMIT,
  WORKFLOW_DSL_FORMAT,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeMode,
} from '../schema.ts'
import { BUILTIN_WORKFLOW_TEMPLATES, cloneWorkflowDefinition, getBuiltinTemplateById } from '../templates.ts'
import { validateWorkflowDefinition } from '../validator.ts'
import { serializeWorkflowToYaml } from '../yaml.ts'
import {
  focusGitWorkbenchWorktree,
  type WorkflowClientHub,
} from './api.ts'
import { t, type SupportedLocale } from './locales.ts'
import {
  renderInteractiveWorkflowCanvas,
  type NodeCoordOverride,
  type ReactHooksLike,
} from './svg-canvas.ts'

export interface WorkflowPageDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: WorkflowClientHub
}

function nextUniqueNodeId(def: WorkflowDefinition, prefix: string): string {
  const used = new Set(def.nodes.map((n) => n.id))
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `${prefix}_${i}`
    if (!used.has(candidate)) return candidate
  }
  return `${prefix}_${Date.now().toString(36)}`
}

export function createWorkflowMainPage(deps: WorkflowPageDeps): () => unknown {
  return function WorkflowMainPage(): unknown {
    const React = deps.getReact()
    const h = React.createElement

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [hubTick, setHubTick] = React.useState<number>(0)
    const [mode, setMode] = React.useState<'edit' | 'run'>('edit')

    const initialTemplate = React.useMemo(
      () =>
        deps.hub.consumeDraftForCanvas() ??
        deps.hub.getState().templates[0] ??
        cloneWorkflowDefinition(BUILTIN_WORKFLOW_TEMPLATES[0]!),
      [],
    )

    const [draft, setDraft] = React.useState<WorkflowDefinition>(() => cloneWorkflowDefinition(initialTemplate))
    const [history, setHistory] = React.useState<readonly WorkflowDefinition[]>([])
    const [future, setFuture] = React.useState<readonly WorkflowDefinition[]>([])
    const [coordOverrides, setCoordOverrides] = React.useState<Record<string, NodeCoordOverride>>({})

    const [selectedNodeId, setSelectedNodeId] = React.useState<string | null>(initialTemplate.nodes[0]?.id ?? null)
    const [selectedEdgeKey, setSelectedEdgeKey] = React.useState<string | null>(null)

    const [aiInput, setAiInput] = React.useState<string>('')
    const [aiWorking, setAiWorking] = React.useState<boolean>(false)
    const [aiReceipt, setAiReceipt] = React.useState<{
      readonly summary: string
      readonly healed: boolean
      readonly attempts: number
      readonly previousDraft: WorkflowDefinition
    } | null>(null)

    const [yamlModalOpen, setYamlModalOpen] = React.useState<boolean>(false)
    const [yamlTab, setYamlTab] = React.useState<'yaml' | 'json'>('yaml')
    const [yamlEditorText, setYamlEditorText] = React.useState<string>('')
    const [copiedYaml, setCopiedYaml] = React.useState<boolean>(false)

    const [taskInput, setTaskInput] = React.useState<string>('')
    const [startingRun, setStartingRun] = React.useState<boolean>(false)
    const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null)
    const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
    const [toastMsg, setToastMsg] = React.useState<string | null>(null)

    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    React.useEffect(() => {
      const unsub = deps.hub.subscribe(() => {
        const queued = deps.hub.consumeDraftForCanvas()
        if (queued) {
          setDraft(cloneWorkflowDefinition(queued))
          setCoordOverrides({})
          setMode('edit')
          setSelectedNodeId(queued.nodes[0]?.id ?? null)
          setSelectedEdgeKey(null)
        }
        setHubTick((v) => v + 1)
      })
      void deps.hub.refreshState().catch(() => {})
      return unsub
    }, [])

    // Poll while viewing runtime mode with active runs
    const state = deps.hub.getState()
    const templates = state.templates.length > 0 ? state.templates : BUILTIN_WORKFLOW_TEMPLATES
    const runs = state.runs
    const activeRun =
      runs.find((r) => r.id === selectedRunId) ??
      runs.find((r) => r.status === 'running' || r.status === 'waiting_approval' || r.status === 'paused_interrupted') ??
      runs[0] ??
      null

    React.useEffect(() => {
      if (mode !== 'run') return
      const timer = setInterval(() => {
        void deps.hub.refreshState().catch(() => {})
      }, 2500)
      return () => clearInterval(timer)
    }, [mode, hubTick])

    const commitDraft = (next: WorkflowDefinition, clearReceipt: boolean = true): void => {
      setHistory((prev) => [...prev.slice(-24), draft])
      setFuture([])
      setDraft(cloneWorkflowDefinition(next))
      if (clearReceipt) setAiReceipt(null)
      setErrorMsg(null)
    }

    const handleUndo = (): void => {
      if (history.length === 0) return
      const prev = history[history.length - 1]!
      setHistory((hList) => hList.slice(0, -1))
      setFuture((fList) => [draft, ...fList.slice(0, 24)])
      setDraft(cloneWorkflowDefinition(prev))
      setAiReceipt(null)
    }

    const handleRedo = (): void => {
      if (future.length === 0) return
      const next = future[0]!
      setFuture((fList) => fList.slice(1))
      setHistory((hList) => [...hList.slice(-24), draft])
      setDraft(cloneWorkflowDefinition(next))
    }

    const handleSwitchTemplate = (templateId: string): void => {
      const found = templates.find((item) => item.id === templateId)
      if (!found) return
      commitDraft(found)
      setCoordOverrides({})
      setSelectedNodeId(found.nodes[0]?.id ?? null)
      setSelectedEdgeKey(null)
    }

    const handleAddNode = (kind: WorkflowNodeKind): void => {
      const id = nextUniqueNodeId(draft, kind === 'gate' ? 'gate' : 'step')
      const newNode: WorkflowNode =
        kind === 'gate'
          ? {
              id,
              label: t(locale, 'node.kind.gate'),
              kind: 'gate',
              mode: 'gate',
              prompt: '{{task}}',
            }
          : {
              id,
              label: `${t(locale, 'node.kind.agent')} ${draft.nodes.length + 1}`,
              kind: 'agent',
              mode: 'read-only',
              prompt: '{{task}}',
            }

      const anchorId = selectedNodeId ?? draft.nodes[draft.nodes.length - 1]?.id
      const nextEdges = [...draft.edges]
      if (anchorId) {
        nextEdges.push({ from: anchorId, to: id, kind: 'forward' })
      }
      commitDraft({
        ...draft,
        nodes: [...draft.nodes, newNode],
        edges: nextEdges,
      })
      setSelectedNodeId(id)
      setSelectedEdgeKey(null)
    }

    const handleAddParallelBranch = (): void => {
      const forkSource = selectedNodeId ?? draft.nodes[0]?.id
      const branchA = nextUniqueNodeId(draft, 'branch_a')
      const branchB = nextUniqueNodeId({ ...draft, nodes: [...draft.nodes, { id: branchA, label: 'A', kind: 'agent', mode: 'read-only' }] }, 'branch_b')
      const joinId = nextUniqueNodeId(
        {
          ...draft,
          nodes: [
            ...draft.nodes,
            { id: branchA, label: 'A', kind: 'agent', mode: 'read-only' },
            { id: branchB, label: 'B', kind: 'agent', mode: 'read-only' },
          ],
        },
        'merge_summary',
      )

      const addedNodes: WorkflowNode[] = [
        { id: branchA, label: `${t(locale, 'node.kind.agent')} A`, kind: 'agent', mode: 'read-only', prompt: '{{task}}' },
        { id: branchB, label: `${t(locale, 'node.kind.agent')} B`, kind: 'agent', mode: 'read-only', prompt: '{{task}}' },
        {
          id: joinId,
          label: `${t(locale, 'node.kind.agent')} · Join`,
          kind: 'agent',
          mode: 'read-only',
          prompt: `{{${branchA}.summary}}\n{{${branchB}.summary}}`,
        },
      ]
      const addedEdges: WorkflowEdge[] = [
        ...(forkSource ? [{ from: forkSource, to: branchA, kind: 'forward' as const }, { from: forkSource, to: branchB, kind: 'forward' as const }] : []),
        { from: branchA, to: joinId, kind: 'forward' },
        { from: branchB, to: joinId, kind: 'forward' },
      ]
      commitDraft({
        ...draft,
        nodes: [...draft.nodes, ...addedNodes],
        edges: [...draft.edges, ...addedEdges],
      })
      setSelectedNodeId(joinId)
      setSelectedEdgeKey(null)
    }

    const handleNewBlank = (): void => {
      const blank = getBuiltinTemplateById('wf-blank') ?? cloneWorkflowDefinition(BUILTIN_WORKFLOW_TEMPLATES[3]!)
      const fresh: WorkflowDefinition = {
        ...blank,
        id: `wf-custom-${Date.now().toString(36)}`,
        builtin: false,
      }
      commitDraft(fresh)
      setCoordOverrides({})
      setSelectedNodeId(fresh.nodes[0]?.id ?? null)
    }

    const handleSaveCopy = async (): Promise<void> => {
      const copyDef: WorkflowDefinition = {
        ...draft,
        id: `wf-${Date.now().toString(36)}`,
        name: `${draft.name} (2)`,
        builtin: false,
      }
      try {
        const saved = await deps.hub.saveTemplate(copyDef)
        setDraft(cloneWorkflowDefinition(saved.template))
        setToastMsg(t(locale, 'header.savedToast'))
      } catch (err) {
        setErrorMsg(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleSaveTemplate = async (): Promise<void> => {
      const check = validateWorkflowDefinition(draft)
      if (!check.ok) {
        setErrorMsg(check.issues.map((i) => `[${i.code}] ${i.message}`).join(' ; '))
        return
      }
      try {
        const target: WorkflowDefinition = draft.builtin
          ? { ...draft, id: `wf-${Date.now().toString(36)}`, builtin: false }
          : draft
        const res = await deps.hub.saveTemplate(target)
        setDraft(cloneWorkflowDefinition(res.template))
        setToastMsg(t(locale, 'header.savedToast'))
      } catch (err) {
        setErrorMsg(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleAiAuthor = async (authorMode: 'generate' | 'patch', explicitPrompt?: string): Promise<void> => {
      const instruction = (explicitPrompt ?? aiInput).trim()
      if (!instruction || aiWorking) return
      setAiWorking(true)
      setErrorMsg(null)
      try {
        const res = await deps.hub.aiAuthor({
          mode: authorMode,
          instruction,
          currentDefinition: authorMode === 'patch' ? draft : undefined,
          sessionId: deps.hub.getActiveSessionId(),
        })
        if (!res.ok || !res.definition) {
          setErrorMsg(res.error || 'AI authoring failed')
          return
        }
        const prev = cloneWorkflowDefinition(draft)
        commitDraft(res.definition, false)
        setCoordOverrides({})
        setSelectedNodeId(res.definition.nodes[0]?.id ?? null)
        setSelectedEdgeKey(null)
        setAiReceipt({
          summary: res.summary,
          healed: res.healed,
          attempts: res.attempts,
          previousDraft: prev,
        })
      } catch (err) {
        setErrorMsg(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      } finally {
        setAiWorking(false)
      }
    }

    const openYamlModal = (tab: 'yaml' | 'json' = 'yaml'): void => {
      setYamlTab(tab)
      setYamlEditorText(tab === 'yaml' ? serializeWorkflowToYaml(draft) : JSON.stringify(draft, null, 2))
      setCopiedYaml(false)
      setYamlModalOpen(true)
    }

    const handleImportYaml = async (): Promise<void> => {
      try {
        const res = await deps.hub.importYaml(yamlEditorText)
        commitDraft(res.workflow)
        setCoordOverrides({})
        setYamlModalOpen(false)
        setToastMsg(t(locale, 'yaml.validationOk'))
      } catch (err) {
        setErrorMsg(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleStartRun = async (): Promise<void> => {
      const cwd = deps.hub.getActiveCwd()
      if (!cwd) {
        setErrorMsg(t(locale, 'run.cwdMissing'))
        return
      }
      const check = validateWorkflowDefinition(draft)
      if (!check.ok) {
        setErrorMsg(check.issues.map((i) => `[${i.code}] ${i.message}`).join(' ; '))
        return
      }
      setStartingRun(true)
      setErrorMsg(null)
      try {
        const run = await deps.hub.startRun({
          definition: draft,
          task: taskInput.trim() || draft.name,
          cwd,
          sessionId: deps.hub.getActiveSessionId(),
        })
        setSelectedRunId(run.id)
        setMode('run')
      } catch (err) {
        setErrorMsg(t(locale, 'error.prefix', { msg: err instanceof Error ? err.message : String(err) }))
      } finally {
        setStartingRun(false)
      }
    }

    const updateSelectedNode = (patch: Partial<WorkflowNode>): void => {
      if (!selectedNodeId) return
      const nextNodes = draft.nodes.map((n) => {
        if (n.id !== selectedNodeId) return n
        const merged: WorkflowNode = { ...n, ...patch }
        // Enforce privilege non-escalation right in the editor too
        if (merged.kind === 'gate' || merged.mode === 'read-only' || merged.mode === 'gate') {
          return {
            ...merged,
            mode: merged.kind === 'gate' ? (merged.mode === 'approval' ? 'approval' : 'gate') : merged.mode,
            worktree: false,
            branch: undefined,
          }
        }
        return merged
      })
      commitDraft({ ...draft, nodes: nextNodes })
    }

    const handleDeleteNode = (nodeId: string): void => {
      if (draft.nodes.length <= 1) return
      commitDraft({
        ...draft,
        nodes: draft.nodes.filter((n) => n.id !== nodeId),
        edges: draft.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
      })
      setSelectedNodeId(null)
    }

    const handleCreateEdge = (edge: WorkflowEdge): void => {
      const key = edgeStableKey(edge)
      if (draft.edges.some((e) => edgeStableKey(e) === key)) return
      const candidate: WorkflowDefinition = { ...draft, edges: [...draft.edges, edge] }
      const check = validateWorkflowDefinition(candidate)
      if (!check.ok) {
        setErrorMsg(check.issues.map((i) => `[${i.code}] ${i.message}`).join(' ; '))
        return
      }
      commitDraft(candidate)
      setSelectedEdgeKey(key)
      setSelectedNodeId(null)
    }

    const handleUpdateEdge = (edgeKey: string, patch: Partial<WorkflowEdge>): void => {
      const nextEdges = draft.edges.map((e) => (edgeStableKey(e) === edgeKey ? { ...e, ...patch } : e))
      commitDraft({ ...draft, edges: nextEdges })
    }

    const handleDeleteEdge = (edgeKey: string): void => {
      commitDraft({ ...draft, edges: draft.edges.filter((e) => edgeStableKey(e) !== edgeKey) })
      setSelectedEdgeKey(null)
    }

    const selectedNode = draft.nodes.find((n) => n.id === selectedNodeId) ?? null
    const selectedEdge = draft.edges.find((e) => edgeStableKey(e) === selectedEdgeKey) ?? null

    // Upstream variable chips for selected node prompt editing
    const variableChips = React.useMemo(() => {
      const chips = ['{{task}}', '{{git.diff}}', '{{feedback}}']
      if (selectedNode) {
        for (const n of draft.nodes) {
          if (n.id === selectedNode.id) continue
          chips.push(`{{${n.id}.summary}}`)
          if (n.kind === 'gate') chips.push(`{{${n.id}.approval}}`)
        }
      }
      return chips.slice(0, 10)
    }, [draft.nodes, selectedNode])

    const displayDef = mode === 'run' && activeRun ? activeRun.definition : draft

    return h(
      'div',
      { className: 'dsh-wf-page', 'data-dsh-sora-workflow-page': '1' },
      // ── 1. Top Header ───────────────────────────────────────────────────────
      h(
        'div',
        { className: 'dsh-wf-header' },
        h(
          'div',
          { className: 'dsh-wf-header-left' },
          h(
            'select',
            {
              className: 'dsh-wf-select',
              'aria-label': t(locale, 'header.templateSelect'),
              value: templates.some((item) => item.id === draft.id) ? draft.id : '',
              onChange: (ev: { target: { value: string } }) => handleSwitchTemplate(ev.target.value),
            },
            ...templates.map((tpl) => h('option', { key: tpl.id, value: tpl.id }, tpl.name)),
          ),
          h('input', {
            className: 'dsh-wf-input dsh-wf-name-input',
            value: draft.name,
            placeholder: t(locale, 'header.renamePlaceholder'),
            onChange: (ev: { target: { value: string } }) =>
              setDraft({ ...draft, name: ev.target.value }),
          }),
          h(
            'div',
            { className: 'dsh-wf-seg', role: 'tablist' },
            h(
              'button',
              {
                type: 'button',
                className: `dsh-wf-seg-btn ${mode === 'edit' ? 'dsh-wf-seg-btn--active' : ''}`,
                onClick: () => setMode('edit'),
              },
              t(locale, 'header.modeEdit'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: `dsh-wf-seg-btn ${mode === 'run' ? 'dsh-wf-seg-btn--active' : ''}`,
                onClick: () => setMode('run'),
              },
              t(locale, 'header.modeRun'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsh-wf-header-right' },
          h(
            'label',
            { className: 'dsh-wf-parallel-box' },
            h('span', null, t(locale, 'header.parallelLabel')),
            h('input', {
              type: 'range',
              min: MIN_PARALLEL_LIMIT,
              max: MAX_PARALLEL_LIMIT,
              value: draft.limits.parallel,
              onChange: (ev: { target: { value: string } }) => {
                const val = Math.min(MAX_PARALLEL_LIMIT, Math.max(MIN_PARALLEL_LIMIT, Number(ev.target.value) || 2))
                commitDraft({ ...draft, limits: { ...draft.limits, parallel: val } })
              },
            }),
            h('span', null, t(locale, 'header.parallelValue', { count: draft.limits.parallel })),
          ),
          h(
            'button',
            { type: 'button', className: 'dsh-wf-btn', onClick: () => openYamlModal('yaml') },
            t(locale, 'header.yamlBtn'),
          ),
          h(
            'button',
            { type: 'button', className: 'dsh-wf-btn', onClick: () => void handleSaveTemplate() },
            t(locale, 'header.saveBtn'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wf-btn dsh-wf-btn--primary',
              disabled: startingRun,
              onClick: () => void handleStartRun(),
            },
            startingRun ? t(locale, 'header.runningBtn') : t(locale, 'header.runBtn'),
          ),
        ),
      ),

      // ── 2. Canvas Action Toolbar (Edit Mode) ────────────────────────────────
      mode === 'edit'
        ? h(
            'div',
            { className: 'dsh-wf-toolbar' },
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: () => handleAddNode('agent') }, t(locale, 'toolbar.addAgent')),
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: () => handleAddNode('gate') }, t(locale, 'toolbar.addGate')),
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: handleAddParallelBranch }, t(locale, 'toolbar.addParallel')),
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: () => setCoordOverrides({}) }, t(locale, 'toolbar.autoLayout')),
            h('button', { type: 'button', className: 'dsh-wf-btn', disabled: history.length === 0, onClick: handleUndo }, t(locale, 'toolbar.undo')),
            h('button', { type: 'button', className: 'dsh-wf-btn', disabled: future.length === 0, onClick: handleRedo }, t(locale, 'toolbar.redo')),
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: handleNewBlank }, t(locale, 'toolbar.newBlank')),
            h('button', { type: 'button', className: 'dsh-wf-btn', onClick: () => void handleSaveCopy() }, t(locale, 'toolbar.saveCopy')),
          )
        : null,

      // ── 3. Minimalist AI Author Bar (Edit Mode Only) ────────────────────────
      mode === 'edit'
        ? h(
            'div',
            { className: 'dsh-wf-ai-bar', 'data-ai-author-bar': '1' },
            h(
              'div',
              { className: 'dsh-wf-ai-row' },
              h('span', { className: 'dsh-wf-ai-badge' }, t(locale, 'ai.badge')),
              h('input', {
                className: 'dsh-wf-input dsh-wf-ai-input',
                value: aiInput,
                placeholder: t(locale, 'ai.placeholder'),
                onChange: (ev: { target: { value: string } }) => setAiInput(ev.target.value),
                onKeyDown: (ev: { key: string }) => {
                  if (ev.key === 'Enter') void handleAiAuthor('patch')
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wf-btn dsh-wf-btn--primary',
                  disabled: aiWorking || !aiInput.trim(),
                  onClick: () => void handleAiAuthor('patch'),
                },
                aiWorking ? t(locale, 'ai.working') : t(locale, 'ai.patchBtn'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wf-btn',
                  disabled: aiWorking || !aiInput.trim(),
                  onClick: () => void handleAiAuthor('generate'),
                },
                t(locale, 'ai.generateBtn'),
              ),
            ),
            h(
              'div',
              { className: 'dsh-wf-ai-chips' },
              ...(['ai.chip1', 'ai.chip2', 'ai.chip3'] as const).map((chipKey) =>
                h(
                  'button',
                  {
                    key: chipKey,
                    type: 'button',
                    className: 'dsh-wf-chip',
                    onClick: () => {
                      const text = t(locale, chipKey)
                      setAiInput(text)
                      void handleAiAuthor('patch', text)
                    },
                  },
                  t(locale, chipKey),
                ),
              ),
            ),
            aiReceipt
              ? h(
                  'div',
                  { className: 'dsh-wf-receipt' },
                  h(
                    'span',
                    null,
                    `${t(locale, 'ai.receiptPrefix')}${aiReceipt.summary}`,
                    aiReceipt.healed
                      ? ` · ${t(locale, 'ai.healedBadge', { attempts: aiReceipt.attempts })}`
                      : '',
                  ),
                  h(
                    'div',
                    { style: { display: 'inline-flex', gap: '6px' } },
                    h(
                      'button',
                      { type: 'button', className: 'dsh-wf-btn', onClick: () => openYamlModal('yaml') },
                      t(locale, 'ai.viewYaml'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-wf-btn',
                        onClick: () => {
                          setDraft(cloneWorkflowDefinition(aiReceipt.previousDraft))
                          setAiReceipt(null)
                        },
                      },
                      t(locale, 'ai.undoChange'),
                    ),
                  ),
                )
              : null,
          )
        : null,

      errorMsg ? h('div', { className: 'dsh-wf-error-banner', role: 'alert' }, errorMsg) : null,
      toastMsg ? h('div', { className: 'dsh-wf-toast' }, toastMsg) : null,

      // ── 4. Split Canvas + Right Inspector / Runtime Panel ───────────────────
      h(
        'div',
        { className: 'dsh-wf-body' },
        h(
          'div',
          { className: 'dsh-wf-canvas-pane' },
          mode === 'edit' ? h('div', { className: 'dsh-wf-canvas-hint' }, t(locale, 'canvas.hint')) : null,
          renderInteractiveWorkflowCanvas({
            React,
            locale,
            definition: displayDef,
            mode,
            run: mode === 'run' ? activeRun : null,
            selectedNodeId,
            selectedEdgeKey,
            coordOverrides,
            onSelectNode: setSelectedNodeId,
            onSelectEdge: setSelectedEdgeKey,
            onMoveNode: (nid, pos) => setCoordOverrides((prev) => ({ ...prev, [nid]: pos })),
            onCreateEdge: handleCreateEdge,
            onFocusWorktree: (wtCwd) => focusGitWorkbenchWorktree(wtCwd, 'changes'),
          }),
        ),

        // Right Inspector (Edit) or Runtime Control Panel (Run)
        h(
          'aside',
          { className: 'dsh-wf-inspector' },
          mode === 'edit'
            ? selectedEdge
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                  h('h3', null, t(locale, 'inspector.edgeTitle')),
                  h(
                    'div',
                    { className: 'dsh-wf-muted' },
                    t(locale, 'inspector.edgeFromTo', { from: selectedEdge.from, to: selectedEdge.to }),
                  ),
                  h(
                    'div',
                    { className: 'dsh-wf-muted' },
                    t(
                      locale,
                      selectedEdge.kind === 'send-back'
                        ? 'inspector.edgeKind.send-back'
                        : 'inspector.edgeKind.forward',
                    ),
                  ),
                  h(
                    'div',
                    { className: 'dsh-wf-field' },
                    h('label', null, t(locale, 'inspector.edgeLabel')),
                    h('input', {
                      className: 'dsh-wf-input',
                      value: selectedEdge.label ?? '',
                      onChange: (ev: { target: { value: string } }) =>
                        handleUpdateEdge(edgeStableKey(selectedEdge), { label: ev.target.value || undefined }),
                    }),
                  ),
                  selectedEdge.kind === 'send-back'
                    ? h(
                        'div',
                        { className: 'dsh-wf-field' },
                        h('label', null, t(locale, 'inspector.edgeLimit')),
                        h('input', {
                          type: 'number',
                          min: MIN_SEND_BACK_LIMIT,
                          max: MAX_SEND_BACK_LIMIT,
                          className: 'dsh-wf-input',
                          value: selectedEdge.limit ?? draft.limits.sendBack,
                          onChange: (ev: { target: { value: string } }) => {
                            const val = Math.min(
                              MAX_SEND_BACK_LIMIT,
                              Math.max(MIN_SEND_BACK_LIMIT, Number.parseInt(ev.target.value, 10) || 1),
                            )
                            handleUpdateEdge(edgeStableKey(selectedEdge), { limit: val })
                          },
                        }),
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-wf-btn dsh-wf-btn--danger',
                      onClick: () => handleDeleteEdge(edgeStableKey(selectedEdge)),
                    },
                    t(locale, 'inspector.deleteEdge'),
                  ),
                )
              : selectedNode
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '9px' } },
                    h('h3', null, t(locale, 'inspector.title')),
                    h(
                      'div',
                      { className: 'dsh-wf-field' },
                      h('label', null, t(locale, 'inspector.label')),
                      h('input', {
                        className: 'dsh-wf-input',
                        value: selectedNode.label,
                        onChange: (ev: { target: { value: string } }) =>
                          updateSelectedNode({ label: ev.target.value }),
                      }),
                    ),
                    h(
                      'div',
                      { className: 'dsh-wf-field' },
                      h('label', null, t(locale, 'inspector.kind')),
                      h(
                        'select',
                        {
                          className: 'dsh-wf-select',
                          value: selectedNode.kind,
                          onChange: (ev: { target: { value: string } }) => {
                            const nextKind = ev.target.value === 'gate' ? 'gate' : 'agent'
                            updateSelectedNode({
                              kind: nextKind,
                              mode: nextKind === 'gate' ? 'gate' : 'read-only',
                            })
                          },
                        },
                        h('option', { value: 'agent' }, t(locale, 'node.kind.agent')),
                        h('option', { value: 'gate' }, t(locale, 'node.kind.gate')),
                      ),
                    ),
                    selectedNode.kind === 'agent'
                      ? h(
                          'div',
                          { className: 'dsh-wf-field' },
                          h('label', null, t(locale, 'inspector.role')),
                          h('input', {
                            className: 'dsh-wf-input',
                            value: selectedNode.role ?? '',
                            placeholder: t(locale, 'inspector.rolePlaceholder'),
                            onChange: (ev: { target: { value: string } }) =>
                              updateSelectedNode({ role: ev.target.value || undefined }),
                          }),
                        )
                      : null,
                    selectedNode.kind === 'agent'
                      ? h(
                          'div',
                          { className: 'dsh-wf-field' },
                          h('label', null, t(locale, 'inspector.model')),
                          h('input', {
                            className: 'dsh-wf-input',
                            value: selectedNode.model ?? '',
                            placeholder: t(locale, 'inspector.modelPlaceholder'),
                            onChange: (ev: { target: { value: string } }) =>
                              updateSelectedNode({ model: ev.target.value || undefined }),
                          }),
                        )
                      : null,
                    h(
                      'div',
                      { className: 'dsh-wf-field' },
                      h('label', null, t(locale, 'inspector.mode')),
                      h(
                        'select',
                        {
                          className: 'dsh-wf-select',
                          value: selectedNode.mode,
                          onChange: (ev: { target: { value: string } }) =>
                            updateSelectedNode({ mode: ev.target.value as WorkflowNodeMode }),
                        },
                        ...(selectedNode.kind === 'gate'
                          ? [
                              h('option', { key: 'gate', value: 'gate' }, t(locale, 'node.mode.gate')),
                              h('option', { key: 'approval', value: 'approval' }, t(locale, 'node.mode.approval')),
                            ]
                          : [
                              h('option', { key: 'ro', value: 'read-only' }, t(locale, 'node.mode.read-only')),
                              h('option', { key: 'ww', value: 'workspace-write' }, t(locale, 'node.mode.workspace-write')),
                              h('option', { key: 'ap', value: 'approval' }, t(locale, 'node.mode.approval')),
                            ]),
                      ),
                    ),
                    h(
                      'label',
                      { className: 'dsh-wf-checkbox-row' },
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(selectedNode.worktree),
                        disabled: selectedNode.kind === 'gate' || selectedNode.mode !== 'workspace-write',
                        onChange: (ev: { target: { checked: boolean } }) =>
                          updateSelectedNode({
                            worktree: ev.target.checked,
                            branch: ev.target.checked
                              ? selectedNode.branch || `wf/{{run.shortId}}/${selectedNode.id}`
                              : undefined,
                          }),
                      }),
                      h('span', null, t(locale, 'inspector.worktree')),
                    ),
                    selectedNode.kind === 'gate' || selectedNode.mode !== 'workspace-write'
                      ? h('div', { className: 'dsh-wf-muted' }, t(locale, 'inspector.worktreeBlocked'))
                      : null,
                    selectedNode.worktree
                      ? h(
                          'div',
                          { className: 'dsh-wf-field' },
                          h('label', null, t(locale, 'inspector.branch')),
                          h('input', {
                            className: 'dsh-wf-input',
                            value: selectedNode.branch ?? '',
                            placeholder: t(locale, 'inspector.branchPlaceholder'),
                            onChange: (ev: { target: { value: string } }) =>
                              updateSelectedNode({ branch: ev.target.value || undefined }),
                          }),
                        )
                      : null,
                    h(
                      'div',
                      { className: 'dsh-wf-field' },
                      h('label', null, t(locale, 'inspector.prompt')),
                      h('textarea', {
                        className: 'dsh-wf-textarea',
                        rows: 5,
                        value: selectedNode.prompt ?? '',
                        onChange: (ev: { target: { value: string } }) =>
                          updateSelectedNode({ prompt: ev.target.value }),
                      }),
                      h('div', { className: 'dsh-wf-muted' }, t(locale, 'inspector.insertVar')),
                      h(
                        'div',
                        { className: 'dsh-wf-ai-chips' },
                        ...variableChips.map((chip) =>
                          h(
                            'button',
                            {
                              key: chip,
                              type: 'button',
                              className: 'dsh-wf-chip',
                              onClick: () =>
                                updateSelectedNode({
                                  prompt: `${selectedNode.prompt ?? ''}${selectedNode.prompt ? '\n' : ''}${chip}`,
                                }),
                            },
                            chip,
                          ),
                        ),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'dsh-wf-field' },
                      h('label', null, t(locale, 'run.taskLabel')),
                      h('textarea', {
                        className: 'dsh-wf-textarea',
                        rows: 2,
                        value: taskInput,
                        placeholder: t(locale, 'run.taskPlaceholder'),
                        onChange: (ev: { target: { value: string } }) => setTaskInput(ev.target.value),
                      }),
                    ),
                    draft.nodes.length > 1
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-wf-btn dsh-wf-btn--danger',
                            onClick: () => handleDeleteNode(selectedNode.id),
                          },
                          t(locale, 'inspector.deleteNode'),
                        )
                      : null,
                  )
                : h('div', { className: 'dsh-wf-muted' }, t(locale, 'inspector.selectHint'))
            : // Runtime Panel
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                h('h3', null, t(locale, 'run.panelTitle')),
                runs.length === 0
                  ? h('div', { className: 'dsh-wf-muted' }, t(locale, 'run.noRuns'))
                  : h(
                      'select',
                      {
                        className: 'dsh-wf-select',
                        'aria-label': t(locale, 'run.selectRun'),
                        value: activeRun?.id ?? '',
                        onChange: (ev: { target: { value: string } }) => setSelectedRunId(ev.target.value),
                      },
                      ...runs.map((r) =>
                        h('option', { key: r.id, value: r.id }, `${r.workflowName} · ${t(locale, `status.${r.status}`)}`),
                      ),
                    ),
                activeRun
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                      h(
                        'div',
                        { className: 'dsh-wf-muted' },
                        `${t(locale, `status.${activeRun.status}`)} · ${t(locale, 'run.roundInfo', {
                          used: activeRun.roundCount,
                          max: activeRun.definition.limits.maxRounds,
                        })}`,
                      ),
                      h(
                        'div',
                        { className: 'dsh-wf-chat-actions' },
                        activeRun.status === 'paused_interrupted' || activeRun.status === 'failed'
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-wf-btn dsh-wf-btn--primary',
                                onClick: () => void deps.hub.resumeRun(activeRun.id),
                              },
                              t(locale, 'run.resumeBtn'),
                            )
                          : null,
                        activeRun.status === 'running' ||
                          activeRun.status === 'waiting_approval' ||
                          activeRun.status === 'paused_interrupted'
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-wf-btn dsh-wf-btn--danger',
                                onClick: () => void deps.hub.abortRun(activeRun.id),
                              },
                              t(locale, 'run.abortBtn'),
                            )
                          : null,
                      ),
                      // Worktree quick focus buttons
                      ...Object.values(activeRun.steps)
                        .filter((st) => Boolean(st.worktreePath))
                        .map((st) =>
                          h(
                            'button',
                            {
                              key: `wt-${st.nodeId}`,
                              type: 'button',
                              className: 'dsh-wf-btn',
                              onClick: () => focusGitWorkbenchWorktree(st.worktreePath!, 'changes'),
                            },
                            `${t(locale, 'run.openWorktree')} · ${st.branch ?? st.nodeId}`,
                          ),
                        ),
                      // Execution event trace
                      h('strong', { style: { fontSize: '12px' } }, t(locale, 'run.eventsTitle')),
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                        ...activeRun.events.slice(-12).reverse().map((ev, idx) =>
                          h(
                            'div',
                            { key: `ev-${idx}`, className: 'dsh-wf-muted' },
                            `${ev.at.slice(11, 19)} · ${ev.message}`,
                          ),
                        ),
                      ),
                    )
                  : null,
              ),
        ),
      ),

      // ── 5. YAML / JSON Dual-Format Modal ────────────────────────────────────
      yamlModalOpen
        ? h(
            'div',
            { className: 'dsh-wf-modal-mask', onClick: () => setYamlModalOpen(false) },
            h(
              'div',
              { className: 'dsh-wf-modal', onClick: (ev: { stopPropagation(): void }) => ev.stopPropagation() },
              h(
                'div',
                { className: 'dsh-wf-chat-card-head' },
                h('strong', null, t(locale, 'yaml.modalTitle')),
                h(
                  'div',
                  { className: 'dsh-wf-seg' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `dsh-wf-seg-btn ${yamlTab === 'yaml' ? 'dsh-wf-seg-btn--active' : ''}`,
                      onClick: () => {
                        setYamlTab('yaml')
                        setYamlEditorText(serializeWorkflowToYaml(draft))
                      },
                    },
                    t(locale, 'yaml.tabYaml'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `dsh-wf-seg-btn ${yamlTab === 'json' ? 'dsh-wf-seg-btn--active' : ''}`,
                      onClick: () => {
                        setYamlTab('json')
                        setYamlEditorText(JSON.stringify({ ...draft, format: WORKFLOW_DSL_FORMAT }, null, 2))
                      },
                    },
                    t(locale, 'yaml.tabJson'),
                  ),
                ),
              ),
              h('textarea', {
                className: 'dsh-wf-textarea dsh-wf-code-area',
                value: yamlEditorText,
                onChange: (ev: { target: { value: string } }) => setYamlEditorText(ev.target.value),
              }),
              h(
                'div',
                { className: 'dsh-wf-chat-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-wf-btn dsh-wf-btn--primary',
                    onClick: () => void handleImportYaml(),
                  },
                  t(locale, 'yaml.importBtn'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-wf-btn',
                    onClick: () => {
                      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                        void navigator.clipboard.writeText(yamlEditorText).catch(() => {})
                      }
                      setCopiedYaml(true)
                    },
                  },
                  copiedYaml ? t(locale, 'yaml.copied') : t(locale, 'yaml.copyBtn'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dsh-wf-btn', onClick: () => setYamlModalOpen(false) },
                  t(locale, 'yaml.closeBtn'),
                ),
              ),
            ),
          )
        : null,
    )
  }
}

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apply as applyClient,
  createWorkflowClientHub,
  resolveDraggedEdgeKind,
  resolveSessionWorkingContext,
  WORKFLOW_CSS,
  WORKFLOW_OVERLAY_ID,
  WORKFLOW_PANEL_ID,
  WORKFLOW_SETTING_ID,
  WORKFLOW_TURN_TAIL_ID,
} from '../src/client/index.ts'
import { BUILTIN_WORKFLOW_TEMPLATES, buildWorkflowSuggestionRecord } from '../src/index.ts'

const CLIENT_DIR = fileURLToPath(new URL('../src/client/', import.meta.url))

function createHookHarness() {
  const states = []
  const refs = []
  const effects = []
  let stateIdx = 0
  let refIdx = 0
  let effectIdx = 0

  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      const idx = stateIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const setter = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setter]
    },
    useEffect(fn, deps) {
      const idx = effectIdx++
      const prev = effects[idx]
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
      }
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useRef(init) {
      const idx = refIdx++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
  }

  return {
    render(component, props) {
      globalThis.__DSH_TEST_REACT__ = react
      stateIdx = 0
      refIdx = 0
      effectIdx = 0
      const tree = component(props)
      for (const eff of effects) {
        if (eff && eff.pending) {
          eff.pending = false
          if (typeof eff.cleanup === 'function') eff.cleanup()
          eff.cleanup = eff.fn()
        }
      }
      return tree
    },
    unmount() {
      for (const eff of effects) {
        if (eff && typeof eff.cleanup === 'function') eff.cleanup()
      }
    },
  }
}

function findInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findInTree(child, predicate)
      if (found) return found
    }
  }
  return null
}

describe('@dsh-sora/dsh-workflow — Client UI, Window.fetch safety & DSH v0.2.2-rc.5 slot contracts', () => {
  it('enforces zero backdrop-filter, zero html[data-platform], and zero node:* imports in client bundle', () => {
    assert.equal(WORKFLOW_CSS.includes('backdrop-filter'), false, 'VDI redline: zero backdrop-filter')
    assert.equal(WORKFLOW_CSS.includes('data-platform'), false, 'zero html[data-platform]')

    for (const file of readdirSync(CLIENT_DIR)) {
      if (!file.endsWith('.ts')) continue
      const content = readFileSync(join(CLIENT_DIR, file), 'utf8')
      assert.equal(/from\s+['"]node:/.test(content), false, `client file ${file} must not import node:*`)
      assert.equal(content.includes('backdrop-filter'), false, `client file ${file} must not use backdrop-filter`)
      assert.equal(content.includes('data-platform'), false, `client file ${file} must not touch data-platform`)
    }
  })

  it('invokes browser Window.fetch without Illegal invocation this-binding errors in WorkflowClientHub', async () => {
    const seen = []
    function strictWindowFetch(input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      seen.push({ url: String(input), method: init?.method ?? 'GET' })
      if (String(input).endsWith('/csrf')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, csrfToken: 'wf-strict-tok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }
      if (String(input).includes('/state')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              csrfToken: 'wf-strict-tok',
              templates: BUILTIN_WORKFLOW_TEMPLATES,
              runs: [],
              suggestions: [],
              settings: { autoSuggestInChat: true },
              trayMetrics: { activeWorkflows: 0, pendingApprovals: 0 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, settings: { autoSuggestInChat: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    }

    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = strictWindowFetch
      const defaultHub = createWorkflowClientHub()
      const st = await defaultHub.refreshState()
      assert.equal(st.templates.length, 4)
      await defaultHub.updateSettings({ autoSuggestInChat: false })

      const explicitHub = createWorkflowClientHub(strictWindowFetch)
      await explicitHub.refreshState()

      assert.equal(seen.filter((s) => s.url.includes('/state')).length, 2)
      assert.equal(seen.filter((s) => s.url.includes('/settings')).length, 1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('resolves sessionId & cwd with real DSH v0.2.2-rc.5 SessionSnapshot (NO .cwd) and renders all UI surfaces', async () => {
    // 1. Direct contract test: SessionSnapshot has NO `.cwd`, fallback to useSessions & useWorkspaces
    const r1 = resolveSessionWorkingContext({
      injectedSessionId: 'sess-1',
      sessionSnap: { sessionId: 'sess-1', blank: false }, // NO cwd!
      sessionsSnap: { byId: { 'sess-1': { id: 'sess-1', cwd: '/repo/from-sessions' } } },
      workspacesSnap: { items: [] },
    })
    assert.equal(r1.sessionId, 'sess-1')
    assert.equal(r1.cwd, '/repo/from-sessions')

    const r2 = resolveSessionWorkingContext({
      injectedSessionId: 'sess-2',
      sessionSnap: { sessionId: 'sess-2', blank: false }, // NO cwd!
      sessionsSnap: { byId: { 'sess-2': { id: 'sess-2' } } }, // NO cwd!
      workspacesSnap: { items: [{ workspaceId: 'w1', path: '/repo/from-workspaces', sessionIds: ['sess-2'] }] },
    })
    assert.equal(r2.cwd, '/repo/from-workspaces')

    // 2. Dragged reverse edge auto-detection
    const featureDef = BUILTIN_WORKFLOW_TEMPLATES[0]
    assert.equal(resolveDraggedEdgeKind(featureDef, 'security_review', 'implement'), 'send-back')
    assert.equal(resolveDraggedEdgeKind(featureDef, 'research', 'final_gate'), 'forward')

    // 3. Full client plugin mount + React 18 surface render & interactions
    const suggestion = buildWorkflowSuggestionRecord({
      sessionId: 'sess-ui-1',
      title: '功能交付建议',
      rationale: '包含多阶段与人工门禁',
      task: '实现 Phase 2',
      definition: featureDef,
    })
    const activeRun = {
      id: 'wfrun_ui_1',
      workflowId: featureDef.id,
      workflowName: featureDef.name,
      definition: featureDef,
      task: '实现 Phase 2',
      cwd: '/repo/ui-ws',
      sourceSessionId: 'sess-ui-1',
      status: 'waiting_approval',
      roundCount: 0,
      edgeUsage: {},
      steps: {
        research: { nodeId: 'research', status: 'completed', attempts: 1 },
        plan_gate: { nodeId: 'plan_gate', status: 'waiting_approval', attempts: 1 },
        implement: {
          nodeId: 'implement',
          status: 'pending',
          attempts: 0,
          worktreePath: '/repo/ui-ws/.agents/worktrees/wf-impl',
          branch: 'wf/1234/implement',
        },
        security_review: { nodeId: 'security_review', status: 'pending', attempts: 0 },
        final_gate: { nodeId: 'final_gate', status: 'pending', attempts: 0 },
      },
      approvals: [
        {
          id: 'wfap_ui_1',
          runId: 'wfrun_ui_1',
          stepId: 'plan_gate',
          kind: 'gate',
          title: '方案审批门禁',
          reason: '请确认调研方案',
          worktreePath: '/repo/ui-ws/.agents/worktrees/wf-impl',
          createdAt: new Date().toISOString(),
          status: 'pending',
        },
      ],
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    const postedCalls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(input)
      if ((init?.method ?? 'GET') === 'POST') {
        postedCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
      }
      if (url.includes('/state')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              csrfToken: 'tok-ui',
              templates: BUILTIN_WORKFLOW_TEMPLATES,
              runs: [activeRun],
              suggestions: [suggestion],
              settings: { autoSuggestInChat: true },
              trayMetrics: { activeWorkflows: 1, pendingApprovals: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, csrfToken: 'tok-ui', run: activeRun, settings: { autoSuggestInChat: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    }

    const registeredSlots = []
    const registeredCommands = []
    const selectedPanels = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      layout: { selectPanel: (id) => selectedPanels.push(id) },
      commandUi: { register: (c) => { registeredCommands.push(c); return () => {} } },
      slots: {
        inject(_slot, fn) {
          return fn()
        },
        register(spec, component) {
          registeredSlots.push({ spec, component })
          return () => {}
        },
      },
    }

    const pageHarness = createHookHarness()
    const tailHarness = createHookHarness()
    const overlayHarness = createHookHarness()
    const settingHarness = createHookHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      await new Promise((r) => setTimeout(r, 15))

      // Verify exact slot registrations & zero sidebar pollution (only 1 sidebar.panellist entry)
      const panelEntries = registeredSlots.filter((s) => s.spec.name === 'sidebar.panellist')
      assert.equal(panelEntries.length, 1)
      assert.equal(panelEntries[0].spec.id, WORKFLOW_PANEL_ID)

      const mainEntry = registeredSlots.find((s) => s.spec.name === 'main' && s.spec.key === WORKFLOW_PANEL_ID)
      const tailEntry = registeredSlots.find((s) => s.spec.name === 'conversation.chat.turnTail' && s.spec.id === WORKFLOW_TURN_TAIL_ID)
      const overlayEntry = registeredSlots.find((s) => s.spec.name === 'conversation.input.overlay' && s.spec.id === WORKFLOW_OVERLAY_ID)
      const settingEntry = registeredSlots.find((s) => s.spec.name === 'settings.general.item' && s.spec.id === WORKFLOW_SETTING_ID)

      assert.ok(mainEntry)
      assert.ok(tailEntry && typeof tailEntry.spec.inject === 'function', 'turnTail slot must declare inject(sessionId)')
      assert.ok(overlayEntry && typeof overlayEntry.spec.inject === 'function', 'input.overlay slot must declare inject(sessionId)')
      assert.ok(settingEntry)
      assert.equal(registeredCommands.length, 1)
      assert.equal(registeredCommands[0].name, 'workflow')

      // Render top-level Workflow main page
      const pageTree = pageHarness.render(mainEntry.component)
      const pageJson = JSON.stringify(pageTree)
      assert.ok(pageJson.includes('data-dsh-sora-workflow-page'))
      assert.ok(pageJson.includes('data-ai-author-bar'))
      assert.ok(pageJson.includes('标准功能交付流'))

      // Render TurnTail Suggestion Card + Inline Run Card using real SessionSnapshot (NO .cwd!)
      const sessionProps = {
        ...tailEntry.spec.inject('sess-ui-1'),
        turn: { isLast: true },
        useSession: (sel) => sel({ sessionId: 'sess-ui-1', blank: false }), // NO cwd!
        useSessions: (sel) => sel({ byId: { 'sess-ui-1': { id: 'sess-ui-1', cwd: '/repo/ui-ws' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      const tailTree = tailHarness.render(tailEntry.component, sessionProps)
      const tailJson = JSON.stringify(tailTree)
      assert.ok(tailJson.includes('data-workflow-suggestion-card'))
      assert.ok(tailJson.includes('data-workflow-run-card'))
      assert.ok(tailJson.includes('data-compact-workflow-svg'))

      // Click "在画布中微调" -> switches main panel to workflow canvas!
      const editBtn = findInTree(tailTree, (n) => n.props?.['data-action'] === 'edit-in-canvas')
      assert.ok(editBtn)
      editBtn.props.onClick()
      assert.deepEqual(selectedPanels, [WORKFLOW_PANEL_ID])

      // Render Bottom HITL Approval Overlay & click "批准继续"
      const overlayTree = overlayHarness.render(overlayEntry.component, {
        ...overlayEntry.spec.inject('sess-ui-1'),
        useSession: (sel) => sel({ sessionId: 'sess-ui-1', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-ui-1': { id: 'sess-ui-1', cwd: '/repo/ui-ws' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      })
      const approveBtn = findInTree(overlayTree, (n) => n.props?.['data-hitl-action'] === 'approve')
      assert.ok(approveBtn, 'HITL overlay must render Approve button')
      approveBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(postedCalls.some((c) => c.url.includes('/runs/approve') && c.body?.decision === 'approve'))

      // Render Settings › General auto-suggest switch & toggle it
      const settingTree = settingHarness.render(settingEntry.component)
      const switchBtn = findInTree(settingTree, (n) => n.props?.role === 'switch')
      assert.ok(switchBtn)
      switchBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(postedCalls.some((c) => c.url.includes('/settings') && c.body?.autoSuggestInChat === false))
    } finally {
      pageHarness.unmount()
      tailHarness.unmount()
      overlayHarness.unmount()
      settingHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

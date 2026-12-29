import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apply as applyClient,
  computeWorkflowPopoverBox,
  createWorkflowClientHub,
  resolveDraggedEdgeKind,
  resolveSessionWorkingContext,
  WORKFLOW_CHANGED_EVENT,
  WORKFLOW_COMPOSER_PILL_ID,
  WORKFLOW_CSS,
  WORKFLOW_DOCK_ID,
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
  it('enforces zero backdrop-filter, zero html[data-platform], opaque HITL dock CSS, and zero node:* imports', () => {
    assert.equal(WORKFLOW_CSS.includes('backdrop-filter'), false, 'VDI redline: zero backdrop-filter')
    assert.equal(WORKFLOW_CSS.includes('data-platform'), false, 'zero html[data-platform]')

    // Verify Bug #1 P0 CSS invariants: HITL card uses solid opaque background in light & dark themes,
    // normal flow in `.dsh-wf-dock-stack` (NOT position: absolute over Composer!)
    assert.ok(WORKFLOW_CSS.includes('.dsh-wf-dock-stack'), 'must define flow-layout .dsh-wf-dock-stack')
    assert.ok(
      WORKFLOW_CSS.includes('var(--dsh-raised, var(--dsw-alias-bg-overlay, #ffffff))'),
      'light HITL card must use opaque DSH raised/overlay token with solid #ffffff fallback',
    )
    assert.ok(
      WORKFLOW_CSS.includes('body[data-ds-dark-theme] .dsh-wf-hitl-card'),
      'dark HITL card must define explicit opaque dark surface rule',
    )
    const hitlRuleMatch = /\.dsh-wf-hitl-card\s*\{([^}]+)\}/.exec(WORKFLOW_CSS)
    assert.ok(hitlRuleMatch)
    assert.equal(hitlRuleMatch[1].includes('position: absolute'), false, 'HITL card must NOT use position: absolute')
    assert.equal(hitlRuleMatch[1].includes('transparent'), false, 'HITL card background must NOT be transparent')

    for (const file of readdirSync(CLIENT_DIR)) {
      if (!file.endsWith('.ts')) continue
      const content = readFileSync(join(CLIENT_DIR, file), 'utf8')
      assert.equal(/from\s+['"]node:/.test(content), false, `client file ${file} must not import node:*`)
      assert.equal(content.includes('backdrop-filter'), false, `client file ${file} must not use backdrop-filter`)
      assert.equal(content.includes('data-platform'), false, `client file ${file} must not touch data-platform`)
    }
  })

  it('invokes browser Window.fetch without Illegal invocation this-binding errors on GET, POST, and PATCH', async () => {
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
      if (init?.method === 'PATCH') {
        const parsedBody = JSON.parse(String(init.body))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              suggestion: {
                ...buildWorkflowSuggestionRecord({
                  sessionId: 'sess-1',
                  title: parsedBody.title ?? 'Updated',
                  rationale: 'Updated',
                  task: 'Updated',
                  definition: parsedBody.definition,
                }),
                id: 'wfsug_strict_1',
              },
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
      const patched = await defaultHub.updateSuggestion('wfsug_strict_1', {
        title: 'Strict PATCH Title',
        expectedUpdatedAt: '2026-12-29T00:00:00.000Z',
        definition: BUILTIN_WORKFLOW_TEMPLATES[0],
      })
      assert.equal(patched.title, 'Strict PATCH Title')

      const explicitHub = createWorkflowClientHub(strictWindowFetch)
      await explicitHub.refreshState()

      assert.ok(seen.some((s) => s.method === 'PATCH' && s.url.includes('/suggestions/wfsug_strict_1')))
      assert.equal(seen.filter((s) => s.url.includes('/settings')).length, 1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('computes viewport-clamped auto-flip geometry for the portaled Composer Workflow quick menu', () => {
    // Centered Hero welcome screen: ample room below -> flips below so it never blocks Hero composer
    const heroBox = computeWorkflowPopoverBox(
      { left: 320, top: 380, bottom: 408, width: 76, height: 28 },
      { width: 1280, height: 800 },
      { preferBelow: true },
    )
    assert.ok(heroBox)
    assert.equal(heroBox.placement, 'bottom')
    assert.equal(heroBox.top, 416)

    // Bottom chat composer: flips above trigger and clamps horizontally inside narrow VDI screen
    const bottomBox = computeWorkflowPopoverBox(
      { left: 900, top: 730, bottom: 758, width: 76, height: 28 },
      { width: 1024, height: 780 },
      { preferBelow: false },
    )
    assert.ok(bottomBox)
    assert.equal(bottomBox.placement, 'top')
    assert.ok(bottomBox.left + bottomBox.width <= 1024 - 12, 'must never clip off right edge')
  })

  it('mounts non-overlapping dock, proactive composer entry, multi-turn dedup, reactive sync, canvas PATCH round-trip, and template library launch', async () => {
    // 1. Direct contract test: SessionSnapshot has NO `.cwd`, fallback to useSessions & useWorkspaces
    const r1 = resolveSessionWorkingContext({
      injectedSessionId: 'sess-1',
      sessionSnap: { sessionId: 'sess-1', blank: false },
      sessionsSnap: { byId: { 'sess-1': { id: 'sess-1', cwd: '/repo/from-sessions' } } },
      workspacesSnap: { items: [] },
    })
    assert.equal(r1.sessionId, 'sess-1')
    assert.equal(r1.cwd, '/repo/from-sessions')

    const r2 = resolveSessionWorkingContext({
      injectedSessionId: 'sess-2',
      sessionSnap: { sessionId: 'sess-2', blank: false },
      sessionsSnap: { byId: { 'sess-2': { id: 'sess-2' } } },
      workspacesSnap: { items: [{ workspaceId: 'w1', path: '/repo/from-workspaces', sessionIds: ['sess-2'] }] },
    })
    assert.equal(r2.cwd, '/repo/from-workspaces')

    // 2. Dragged reverse edge auto-detection
    const featureDef = BUILTIN_WORKFLOW_TEMPLATES[0]
    assert.equal(resolveDraggedEdgeKind(featureDef, 'security_review', 'implement'), 'send-back')
    assert.equal(resolveDraggedEdgeKind(featureDef, 'research', 'final_gate'), 'forward')

    // 3. Full client plugin mount + React 18 end-to-end interactions across all 5 fixes
    const customTemplate = {
      ...BUILTIN_WORKFLOW_TEMPLATES[1],
      id: 'wf-my-saved-1',
      name: '我的自定义对账模板',
      builtin: false,
    }
    let currentSuggestion = buildWorkflowSuggestionRecord({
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

    const apiCalls = []
    let stateFetchCount = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null
      apiCalls.push({ method, url, body: parsedBody })

      if (url.includes('/state')) {
        stateFetchCount += 1
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              csrfToken: 'tok-ui',
              templates: [...BUILTIN_WORKFLOW_TEMPLATES, customTemplate],
              runs: [activeRun],
              suggestions: [currentSuggestion],
              settings: { autoSuggestInChat: true },
              trayMetrics: { activeWorkflows: 1, pendingApprovals: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      if (method === 'PATCH' && url.includes('/suggestions/')) {
        currentSuggestion = {
          ...currentSuggestion,
          title: parsedBody.title || currentSuggestion.title,
          definition: parsedBody.definition || currentSuggestion.definition,
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, csrfToken: 'tok-ui', suggestion: currentSuggestion }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }
      if (url.includes('/suggestions/create')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              csrfToken: 'tok-ui',
              suggestion: buildWorkflowSuggestionRecord({
                sessionId: parsedBody.sessionId,
                title: parsedBody.title,
                rationale: parsedBody.rationale ?? '',
                task: parsedBody.task ?? '',
                definition: parsedBody.workflow ?? customTemplate,
              }),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      if (url.includes('/templates/save')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              csrfToken: 'tok-ui',
              template: { ...parsedBody.workflow, builtin: false },
              yaml: 'format: 2\n',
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
    const openedSessions = []
    const remoteListeners = new Map()
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      layout: { selectPanel: (id) => selectedPanels.push(id) },
      uiWorkspace: { openSession: (sid) => openedSessions.push(sid) },
      workspaces: {
        list: {
          getSnapshot: () => ({
            items: [{ workspaceId: 'ws-1', title: 'ui-ws', path: '/repo/ui-ws', sessionIds: ['sess-ui-1'] }],
          }),
        },
      },
      remote: {
        $on(event, fn) {
          remoteListeners.set(event, fn)
          return () => remoteListeners.delete(event)
        },
      },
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
    const tail1Harness = createHookHarness()
    const tail2Harness = createHookHarness()
    const dockHarness = createHookHarness()
    const entryHarness = createHookHarness()
    const settingHarness = createHookHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      await new Promise((r) => setTimeout(r, 15))

      // Verify exact slot registrations:
      // - 1 sidebar.panellist entry
      // - HITL dock uses `conversation.input.dock` (NEVER overlapping `conversation.input.overlay`!)
      // - Proactive Composer entry mounted at `conversation.input.left`
      assert.equal(registeredSlots.filter((s) => s.spec.name === 'sidebar.panellist').length, 1)
      assert.equal(
        registeredSlots.filter((s) => s.spec.name === 'conversation.input.overlay').length,
        0,
        'HITL card MUST NOT mount in overlapping conversation.input.overlay',
      )

      const mainEntry = registeredSlots.find((s) => s.spec.name === 'main' && s.spec.key === WORKFLOW_PANEL_ID)
      const tailEntry = registeredSlots.find((s) => s.spec.name === 'conversation.chat.turnTail' && s.spec.id === WORKFLOW_TURN_TAIL_ID)
      const dockEntry = registeredSlots.find((s) => s.spec.name === 'conversation.input.dock' && s.spec.id === WORKFLOW_DOCK_ID)
      const pillEntry = registeredSlots.find((s) => s.spec.name === 'conversation.input.left' && s.spec.id === WORKFLOW_COMPOSER_PILL_ID)
      const settingEntry = registeredSlots.find((s) => s.spec.name === 'settings.general.item' && s.spec.id === WORKFLOW_SETTING_ID)

      assert.ok(mainEntry)
      assert.ok(tailEntry && typeof tailEntry.spec.inject === 'function')
      assert.ok(dockEntry && typeof dockEntry.spec.inject === 'function', 'dock slot must declare inject(sessionId)')
      assert.ok(pillEntry && typeof pillEntry.spec.inject === 'function', 'composer left workflow pill must declare inject(sessionId)')
      assert.ok(settingEntry)
      assert.equal(registeredCommands.length, 1)

      // ── Test Bug #4: Reactive refresh on remote `api-session/status` & `dsh-sora/workflow-changed` ──
      const beforeEvents = stateFetchCount
      remoteListeners.get(WORKFLOW_CHANGED_EVENT)?.({ at: Date.now() })
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(stateFetchCount > beforeEvents, 'workflow-changed remote event must trigger immediate refresh')

      const beforeStatus = stateFetchCount
      remoteListeners.get('api-session/status')?.('sess-ui-1', false)
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(stateFetchCount > beforeStatus, 'api-session/status turn finish must trigger immediate refresh')

      // ── Test Bug #1 & #4: Blank session (0 turnTails) shows BOTH HITL approval card AND fallback suggestion in `conversation.input.dock` ──
      const baseSessionProps = {
        ...dockEntry.spec.inject('sess-ui-1'),
        useSession: (sel) => sel({ sessionId: 'sess-ui-1', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-ui-1': { id: 'sess-ui-1', cwd: '/repo/ui-ws' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      const dockBlankTree = dockHarness.render(dockEntry.component, baseSessionProps)
      const dockBlankJson = JSON.stringify(dockBlankTree)
      assert.ok(dockBlankJson.includes('data-dsh-sora-workflow-dock'), 'dock container must render')
      assert.ok(dockBlankJson.includes('data-workflow-dock-layout'), 'HITL card must declare flow dock layout')
      assert.ok(dockBlankJson.includes('data-dsh-sora-workflow-dock-cards'), 'blank session with 0 turnTails must show fallback cards in dock')

      // ── Test Bug #4 (Real Upstream TurnLocation { turn: 0..3, start, end, status, steps }):
      // Render 4 turns -> ONLY latest turn (turn 3) renders 1 suggestion card + 1 run card;
      // unmounting turn 3 cleanly promotes turn 2; duplicate same-turn instances also dedup to 1!
      const tail0Harness = createHookHarness()
      const tail3Harness = createHookHarness()
      const tail3DupHarness = createHookHarness()
      const makeTurnLocation = (turnIdx) => ({
        turn: turnIdx,
        start: { seq: turnIdx * 4 + 1 },
        end: { seq: turnIdx * 4 + 4 },
        status: 'completed',
        steps: [],
        data: new Map(),
      })
      tail0Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(0) })
      tail1Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(1) })
      tail2Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(2) })
      tail3Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(3) })
      tail3DupHarness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(3) })

      const t0 = tail0Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(0) })
      const t1 = tail1Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(1) })
      const t2 = tail2Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(2) })
      const t3 = tail3Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(3) })
      const t3Dup = tail3DupHarness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(3) })

      const renderedTurns = [t0, t1, t2, t3, t3Dup].filter((x) => x !== null)
      assert.equal(renderedTurns.length, 1, '4-turn TurnLocation conversation (even with duplicate latest mount) MUST render exactly 1 card instance')
      assert.equal(t0, null)
      assert.equal(t1, null)
      assert.equal(t2, null)
      const activeTailTree = renderedTurns[0]
      const activeTailJson = JSON.stringify(activeTailTree)
      assert.ok(activeTailJson.includes('data-workflow-suggestion-card'), 'latest TurnLocation MUST render suggestion card')
      assert.ok(activeTailJson.includes('data-workflow-run-card'), 'latest TurnLocation MUST render run card')
      assert.ok(activeTailJson.includes('data-workflow-run-branch'), 'run card MUST show worktree branch badge')
      assert.ok(activeTailJson.includes('merge-run-worktree'), 'run card MUST offer Merge & Clean Worktree button')

      // Unmounting turn 3 instances promotes turn 2 cleanly without leaving stale max turn!
      tail3Harness.unmount()
      tail3DupHarness.unmount()
      const turn2ReRender = tail2Harness.render(tailEntry.component, { ...baseSessionProps, turn: makeTurnLocation(2) })
      assert.ok(turn2ReRender !== null && JSON.stringify(turn2ReRender).includes('data-workflow-suggestion-card'))
      tail0Harness.unmount()

      // Once turnTail is mounted, dock no longer duplicates suggestion cards while keeping HITL card!
      const dockWithTailTree = dockHarness.render(dockEntry.component, baseSessionProps)
      const dockWithTailJson = JSON.stringify(dockWithTailTree)
      assert.equal(dockWithTailJson.includes('data-dsh-sora-workflow-dock-cards'), false)
      assert.ok(dockWithTailJson.includes('data-workflow-hitl-card'))

      // Click "批准继续" in HITL dock card
      const approveBtn = findInTree(dockWithTailTree, (n) => n.props?.['data-hitl-action'] === 'approve')
      assert.ok(approveBtn)
      approveBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(apiCalls.some((c) => c.method === 'POST' && c.url.includes('/runs/approve') && c.body?.decision === 'approve'))

      // ── Test Bug #3: Proactive Composer "工作流" button + quick menu (My Templates + Built-in + Preview) ──
      const pillTree1 = entryHarness.render(pillEntry.component, baseSessionProps)
      const entryBtn = findInTree(pillTree1, (n) => n.props?.['data-workflow-entry-btn'] === '1')
      assert.ok(entryBtn, 'proactive Composer Workflow button must render')
      entryBtn.props.onClick()
      const pillTreeOpen = entryHarness.render(pillEntry.component, baseSessionProps)
      const pillOpenJson = JSON.stringify(pillTreeOpen)
      assert.ok(pillOpenJson.includes('data-workflow-quick-menu'))
      assert.ok(pillOpenJson.includes('我的自定义对账模板'), 'My Templates must appear in quick menu')
      assert.ok(pillOpenJson.includes('标准功能交付流'), 'Built-in Templates must appear in quick menu')

      const previewMyBtn = findInTree(
        findInTree(pillTreeOpen, (n) => n.props?.['data-workflow-menu-template'] === 'wf-my-saved-1'),
        (n) => n.props?.['data-menu-action'] === 'preview',
      )
      assert.ok(previewMyBtn)
      previewMyBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(
        apiCalls.some((c) => c.method === 'POST' && c.url.includes('/suggestions/create') && c.body?.workflowId === 'wf-my-saved-1'),
        'clicking Preview in quick menu must post /suggestions/create for current session',
      )

      // ── Test Bug #5A: Suggestion Card -> "在画布中微调" -> Banner -> "保存并应用到原卡片（返回会话）" -> PATCH + navigate back ──
      const editBtn = findInTree(turn2ReRender, (n) => n.props?.['data-action'] === 'edit-in-canvas')
      assert.ok(editBtn)
      editBtn.props.onClick()
      assert.deepEqual(selectedPanels, [WORKFLOW_PANEL_ID])

      const pageEditingTree = pageHarness.render(mainEntry.component)
      const pageEditingJson = JSON.stringify(pageEditingTree)
      assert.ok(pageEditingJson.includes('data-workflow-editing-suggestion'), 'Canvas must display editing-suggestion context banner')
      assert.ok(pageEditingJson.includes('data-workflow-template-library'), 'Canvas must render left Template Library sidebar')
      assert.ok(pageEditingJson.includes('data-template-group'), 'Template library must partition My Templates vs Built-in Templates')

      const applyBackBtn = findInTree(pageEditingTree, (n) => n.props?.['data-action'] === 'apply-to-suggestion')
      assert.ok(applyBackBtn)
      applyBackBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 20))
      const patchCall = apiCalls.find((c) => c.method === 'PATCH' && c.url.includes(`/suggestions/${currentSuggestion.id}`))
      assert.ok(patchCall, 'Apply to Original Card must call PATCH /suggestions/:id')
      assert.equal(
        patchCall.body?.expectedUpdatedAt,
        currentSuggestion.updatedAt,
        'Canvas PATCH must send optimistic concurrency expectedUpdatedAt',
      )
      assert.ok(openedSessions.includes('sess-ui-1'), 'must navigate back to original session via uiWorkspace.openSession')
      assert.equal(selectedPanels[selectedPanels.length - 1], null, 'must close top-level canvas panel to return to chat')

      // ── Test Bug #5B: Save template guidance toast + One-click "在会话中使用" Launch Modal ──
      const pageAfterTree = pageHarness.render(mainEntry.component)
      const saveBtn = findInTree(pageAfterTree, (n) => n.props?.['data-action'] === 'save-template')
      assert.ok(saveBtn)
      saveBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      const pageWithToast = pageHarness.render(mainEntry.component)
      assert.ok(JSON.stringify(pageWithToast).includes('已保存到左侧「我的模板」'), 'saving template must display clear placement & usage guidance')

      const launchOpenBtn = findInTree(pageWithToast, (n) => n.props?.['data-action'] === 'open-launch-modal')
      assert.ok(launchOpenBtn)
      launchOpenBtn.props.onClick()
      const pageWithModal = pageHarness.render(mainEntry.component)
      assert.ok(JSON.stringify(pageWithModal).includes('data-workflow-launch-modal'), 'Launch modal must open')
      const confirmLaunchBtn = findInTree(pageWithModal, (n) => n.props?.['data-launch-action'] === 'confirm')
      assert.ok(confirmLaunchBtn)
      confirmLaunchBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(apiCalls.filter((c) => c.url.includes('/suggestions/create')).length >= 2)

      // Settings toggle still works cleanly
      const settingTree = settingHarness.render(settingEntry.component)
      const switchBtn = findInTree(settingTree, (n) => n.props?.role === 'switch')
      assert.ok(switchBtn)
      switchBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(apiCalls.some((c) => c.url.includes('/settings') && c.body?.autoSuggestInChat === false))
    } finally {
      pageHarness.unmount()
      tail1Harness.unmount()
      tail2Harness.unmount()
      dockHarness.unmount()
      entryHarness.unmount()
      settingHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('clamps Hero 1280x800 workflow quick menu maxHeight inside viewport without bottom overflow', () => {
    const heroBox = computeWorkflowPopoverBox(
      { left: 320, top: 449, bottom: 477, width: 88, height: 28 },
      { width: 1280, height: 800 },
      { preferBelow: true },
    )
    assert.ok(heroBox)
    assert.equal(heroBox.placement, 'bottom')
    assert.equal(heroBox.top, 485)
    assert.equal(heroBox.maxHeight, 303)
    assert.ok(heroBox.top + heroBox.maxHeight <= 800 - 12, 'Hero bottom popover must stay strictly within 800px viewport')

    const chatBox = computeWorkflowPopoverBox(
      { left: 320, top: 730, bottom: 758, width: 88, height: 28 },
      { width: 1280, height: 800 },
      { preferBelow: false },
    )
    assert.ok(chatBox)
    assert.equal(chatBox.placement, 'top')
    assert.ok(chatBox.bottom + chatBox.maxHeight <= 800 - 12, 'Top popover must stay strictly within viewport')
  })

  it('409 SUGGESTION_VERSION_CONFLICT recovery forces a fresh /state fetch and discards stale in-flight responses', async () => {
    const baseDef = BUILTIN_WORKFLOW_TEMPLATES[0]
    const staleSug = {
      ...buildWorkflowSuggestionRecord({
        sessionId: 'sess-race-1',
        title: '并发冲突测试建议',
        rationale: '测试 409 刷新竞态',
        task: 'stale task',
        definition: baseDef,
      }),
      id: 'wfsug_race_409',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const freshSug = {
      ...staleSug,
      task: 'fresh updated task',
      updatedAt: '2026-01-01T00:05:00.000Z',
    }

    const stateDeferreds = []
    const patchExpected = []
    let patchCount = 0

    const hub = createWorkflowClientHub(async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/csrf')) {
        return new Response(JSON.stringify({ ok: true, csrfToken: 'wf-race-tok' }), { status: 200 })
      }
      if (url.includes('/state')) {
        return new Promise((resolve) => {
          stateDeferreds.push((sug) =>
            resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  templates: BUILTIN_WORKFLOW_TEMPLATES,
                  runs: [],
                  suggestions: [sug],
                  settings: { autoSuggestInChat: true },
                  trayMetrics: { activeWorkflows: 0, pendingApprovals: 0 },
                }),
                { status: 200 },
              ),
            ),
          )
        })
      }
      if (method === 'PATCH' && url.includes('/suggestions/wfsug_race_409')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        patchExpected.push(body.expectedUpdatedAt)
        patchCount += 1
        if (patchCount === 1) {
          return new Response(
            JSON.stringify({ ok: false, code: 'SUGGESTION_VERSION_CONFLICT', error: 'conflict' }),
            { status: 409 },
          )
        }
        return new Response(
          JSON.stringify({
            ok: true,
            suggestion: { ...freshSug, updatedAt: '2026-01-01T00:06:00.000Z' },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    // 1. Mount real WorkflowMainPage with queued suggestion & start a slow background GET /state (gen 1) BEFORE 409
    const { createWorkflowMainPage } = await import('../src/client/workflow-page.ts')
    hub.queueSuggestionForCanvas(staleSug)
    const Page = createWorkflowMainPage({
      getReact: () => globalThis.__DSH_TEST_REACT__,
      readLocale: () => 'zh',
      subscribeLocale: () => () => {},
      hub,
      onReturnToSession: () => {},
    })
    const harness = createHookHarness()
    try {
      const tree1 = harness.render(Page)
      assert.equal(stateDeferreds.length, 1, 'initial mount leaves a slow background /state request in flight')

      // 2. Click "保存并应用到原卡片" -> server returns 409 -> canvas MUST invoke refreshState(undefined, { forceFresh: true })!
      const applyBtn1 = findInTree(tree1, (n) => n.props?.['data-action'] === 'apply-to-suggestion')
      assert.ok(applyBtn1)
      applyBtn1.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(stateDeferreds.length, 2, '409 recovery MUST bypass stale in-flight /state and fire a fresh request')

      // 3. Resolve fresh gen 2 response FIRST, then resolve older gen 1 slow response AFTERWARDS!
      stateDeferreds[1](freshSug)
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(hub.getState().suggestions[0].updatedAt, freshSug.updatedAt)

      stateDeferreds[0](staleSug)
      await new Promise((r) => setTimeout(r, 15))

      // 4. Stale gen 1 response MUST have been discarded; hub & canvas retain freshSug.updatedAt!
      assert.equal(
        hub.getState().suggestions[0].updatedAt,
        freshSug.updatedAt,
        'stale in-flight /state response MUST NOT overwrite newer forceFresh state',
      )

      // 5. Re-render canvas and click Apply again -> sends fresh updatedAt and succeeds with 200!
      const tree2 = harness.render(Page)
      const applyBtn2 = findInTree(tree2, (n) => n.props?.['data-action'] === 'apply-to-suggestion')
      assert.ok(applyBtn2)
      applyBtn2.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      // Complete post-PATCH refreshState triggered inside updateSuggestion
      while (stateDeferreds.length > 2) {
        stateDeferreds.pop()({ ...freshSug, updatedAt: '2026-01-01T00:06:00.000Z' })
      }
      await new Promise((r) => setTimeout(r, 15))
      assert.deepEqual(patchExpected, [staleSug.updatedAt, freshSug.updatedAt])
    } finally {
      harness.unmount()
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('v0.3.3: renders neutral non-Git fallback pill in run card & SVG canvas while hiding inapplicable Merge/Diff worktree actions', async () => {
    const {
      createWorkflowTurnTailCards,
      renderInteractiveWorkflowCanvas,
      WorkflowClientHub,
    } = await import('../src/client/index.ts')

    const nonGitDef = {
      format: 2,
      id: 'wf-ui-nongit',
      name: '非 Git 展示测试',
      limits: { parallel: 2, sendBack: 2, maxRounds: 6 },
      nodes: [
        { id: 'code_a', label: '模块 A', kind: 'agent', mode: 'workspace-write', worktree: true },
        { id: 'summary', label: '汇总', kind: 'agent', mode: 'read-only' },
      ],
      edges: [{ from: 'code_a', to: 'summary', kind: 'forward' }],
    }
    const nonGitRun = {
      id: 'run-nongit-ui-1',
      workflowId: 'wf-ui-nongit',
      workflowName: '非 Git 展示测试',
      definition: nonGitDef,
      task: '执行非 Git 任务',
      cwd: '/tmp/plain-folder',
      sourceSessionId: 'sess-ng-1',
      status: 'completed',
      roundCount: 0,
      edgeUsage: {},
      steps: {
        code_a: {
          nodeId: 'code_a',
          status: 'completed',
          attempts: 1,
          worktreeFallbackReason: 'NOT_A_GIT_REPO',
        },
        summary: {
          nodeId: 'summary',
          status: 'completed',
          attempts: 1,
        },
      },
      approvals: [],
      events: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    }

    const hub = new WorkflowClientHub(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          templates: [nonGitDef],
          runs: [nonGitRun],
          suggestions: [],
          settings: { autoSuggestInChat: true },
          csrfToken: 'tok-ng',
        }),
        { status: 200 },
      ),
    )
    await hub.refreshState('sess-ng-1')

    const harness = createHookHarness()
    const svgHarness = createHookHarness()
    try {
      const TurnTailCard = createWorkflowTurnTailCards({
        getReact: () => globalThis.__DSH_TEST_REACT__,
        readLocale: () => 'zh',
        subscribeLocale: () => () => {},
        hub,
        onOpenWorkflowCanvas: () => {},
      })
      const cardTree = harness.render(TurnTailCard, {
        sessionId: 'sess-ng-1',
        turn: { turn: 0, start: { seq: 1 }, end: { seq: 2 }, status: 'completed', steps: [], data: new Map() },
        useSession: (sel) => sel({ sessionId: 'sess-ng-1', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-ng-1': { id: 'sess-ng-1', cwd: '/tmp/plain-folder' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      })
      const cardJson = JSON.stringify(cardTree)
      assert.ok(cardJson.includes('data-workflow-run-non-git-fallback'), 'run card MUST show non-Git fallback pill')
      assert.ok(cardJson.includes('非 Git 目录 · 已在原目录执行'), 'run card MUST render localized Chinese fallback copy')
      assert.equal(cardJson.includes('merge-run-worktree'), false, 'Merge & Clean Worktree button MUST be hidden when no worktree exists')
      assert.equal(cardJson.includes('inspect-run-diff'), false, 'Inspect Diff button MUST be hidden when no worktree exists')

      const svgTree = svgHarness.render(
        () =>
          renderInteractiveWorkflowCanvas({
            React: globalThis.__DSH_TEST_REACT__,
            locale: 'zh',
            definition: nonGitDef,
            mode: 'run',
            run: nonGitRun,
            selectedNodeId: null,
            selectedEdgeKey: null,
            coordOverrides: {},
            onSelectNode: () => {},
            onSelectEdge: () => {},
            onMoveNode: () => {},
            onCreateEdge: () => {},
          }),
        {},
      )
      const svgJson = JSON.stringify(svgTree)
      assert.ok(svgJson.includes('data-node-worktree-fallback'), 'SVG canvas node MUST show neutral fallback badge')
      assert.ok(svgJson.includes('原目录执行'), 'SVG canvas node MUST show 原目录执行 badge')
    } finally {
      harness.unmount()
      svgHarness.unmount()
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

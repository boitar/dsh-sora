import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  API_PREFIX_PATH,
  authorWorkflowWithLlm,
  BUILTIN_WORKFLOW_TEMPLATES,
  buildWorkflowSuggestionRecord,
  createWorkflowHttpHandler,
  createWorkflowToolDefinitions,
  extractAssistantTextFromSession,
  extractModelSelectionFromSession,
  registerWorkflowSystemPrompt,
  resolveLlmModelRoute,
  resolveStepModelSelection,
  resolveWorkflowStepPolicy,
  validateModelHintAgainstLlm,
  WORKFLOW_CSRF_HEADER,
  WORKFLOW_CUSTOM_HEADER,
  WorkflowCsrfStore,
  WorkflowEngine,
  WorkflowStore,
} from '../src/index.ts'
import { computeTrayActivityStatus } from '../../brand/src/client/tray-bridge.ts'

function createMockReqRes({ method = 'GET', url = `${API_PREFIX_PATH}/csrf`, headers = {}, body = undefined }) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {
    host: '127.0.0.1:3000',
    ...headers,
  }

  let statusCode = 200
  const respHeaders = {}
  let rawBody = ''
  const res = {
    writableEnded: false,
    writeHead(status, hdrs) {
      statusCode = status
      for (const [k, v] of Object.entries(hdrs ?? {})) {
        respHeaders[k.toLowerCase()] = v
      }
    },
    end(payload) {
      rawBody = payload ? String(payload) : ''
      res.writableEnded = true
    },
  }

  const pushBody = () => {
    if (body !== undefined) {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      req.emit('data', Buffer.from(text, 'utf8'))
    }
    req.emit('end')
  }

  return {
    req,
    res,
    pushBody,
    result: () => ({
      status: statusCode,
      headers: respHeaders,
      json: rawBody ? JSON.parse(rawBody) : null,
    }),
  }
}

describe('@dsh-sora/dsh-workflow — Engine, NL self-healing, Native Tools & Fail-Closed HTTP', () => {
  it('enforces Root Session (no origin:subagent), VDI parallel cap, immediate dispose(), and on-demand Worktree', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-engine-'))
    try {
      const store = new WorkflowStore({ storageDir: join(tmpDir, 'store') })
      const createdCalls = []
      const disposedSessions = []
      const worktreeCalls = []
      let currentRunning = 0
      let maxObservedParallel = 0

      const mockAgents = {
        async create(opts) {
          createdCalls.push(opts)
          // Verify Root Session invariant: NEVER `origin: 'subagent'`
          assert.equal(opts.meta?.origin, undefined, 'workflow steps MUST be Root Sessions without origin:subagent')
          currentRunning += 1
          maxObservedParallel = Math.max(maxObservedParallel, currentRunning)

          let idleResolve
          const idlePromise = new Promise((r) => {
            idleResolve = r
          })
          const log = []
          const listeners = new Set()
          const session = {
            id: opts.sessionId,
            get seq() {
              return log.length
            },
            append(type, data) {
              const ev = { seq: log.length, type, data }
              log.push(ev)
              for (const fn of listeners) fn(session, ev)
              return ev
            },
            ownEvents: () => [...log],
            snapshotEvents: () => [...log],
            eventAt: (i) => log[i],
          }
          const agentCtx = {
            on(event, fn) {
              if (event === 'session/event') listeners.add(fn)
              return () => listeners.delete(fn)
            },
          }
          const agent = {
            id: opts.sessionId,
            session,
            ctx: agentCtx,
            followup(msg) {
              setTimeout(() => {
                session.append('assistant/message', {
                  message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: `Completed ${opts.sessionId}: ${msg.content[0].text.slice(0, 24)}` }],
                  },
                })
                currentRunning -= 1
                idleResolve()
              }, 25)
            },
            whenIdle: () => idlePromise,
          }
          if (typeof opts.setup === 'function') {
            await opts.setup(agentCtx, agent)
          }
          return {
            agent,
            async dispose() {
              disposedSessions.push(opts.sessionId)
            },
          }
        },
      }

      const mockGitWorkbench = {
        async createWorktree(cwd, opts) {
          worktreeCalls.push({ cwd, ...opts })
          return { path: join(cwd, '.agents', 'worktrees', opts.branch.replace(/\//g, '-')), branch: opts.branch, baseBranch: 'main' }
        },
      }

      // Parallel review template has 3 parallel read-only branches; cap parallel to 2!
      const def = {
        ...BUILTIN_WORKFLOW_TEMPLATES[2],
        limits: { parallel: 2, sendBack: 1, maxRounds: 8 },
      }

      const engine = new WorkflowEngine({
        store,
        getAgents: () => mockAgents,
        getGitWorkbench: () => mockGitWorkbench,
        getAgentDefaultModel: () => ({
          currentSelection: () => ({ provider: 'local-gateway', model: 'qwen4-35b', reasoningEffort: 'high' }),
        }),
      })

      const run = await engine.startRun({
        definition: def,
        task: 'Audit module X',
        cwd: tmpDir,
      })
      const done = await engine.waitForIdle(run.id)

      assert.equal(done.status, 'completed')
      assert.equal(maxObservedParallel, 2, 'VDI parallel cap (limits.parallel = 2) must limit simultaneous handles to 2')
      assert.equal(worktreeCalls.length, 0, 'read-only workflow must create ZERO worktrees')
      assert.equal(disposedSessions.length, 5, 'every completed agent step must immediately call handle.dispose()')
      assert.equal(createdCalls.length, 5)
      for (const call of createdCalls) {
        assert.equal(call.agentOptions?.provider, 'local-gateway')
        assert.equal(call.agentOptions?.model, 'qwen4-35b')
        assert.equal(call.agentOptions?.reasoningEffort, 'high')
      }
      await engine.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('handles controlled send-back, trips circuit breaker to HITL approval, and supports restart checkpoint recovery', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-sendback-'))
    try {
      const storeDir = join(tmpDir, 'store')
      const store = new WorkflowStore({ storageDir: storeDir })
      const worktreeCalls = []
      const metricsHistory = []
      let reviewCallCount = 0

      const mockGitWorkbench = {
        async createWorktree(cwd, opts) {
          worktreeCalls.push(opts)
          return { path: join(cwd, '.agents', 'worktrees', 'wt-impl'), branch: opts.branch, baseBranch: 'main' }
        },
      }

      const engine = new WorkflowEngine({
        store,
        getGitWorkbench: () => mockGitWorkbench,
        onMetricsChange: (m) => metricsHistory.push(m),
        customStepExecutor: async ({ node }) => {
          if (node.id === 'security_review') {
            reviewCallCount += 1
            // Always request send-back so we trigger limit (2) and then circuit breaker on 3rd review!
            return `[SEND_BACK: implement] 发现第 ${reviewCallCount} 轮安全问题`
          }
          return `OK:${node.id}`
        },
      })

      const featureDef = BUILTIN_WORKFLOW_TEMPLATES[0]
      const run = await engine.startRun({ definition: featureDef, task: 'Deliver feature Y', cwd: tmpDir })
      let state = await engine.waitForIdle(run.id)

      // 1. Paused at plan_gate (HITL)
      assert.equal(state.status, 'waiting_approval')
      assert.equal(worktreeCalls.length, 0, 'worktree must not be created before plan_gate is approved')
      const gateApproval = state.approvals.find((a) => a.status === 'pending' && a.kind === 'gate')
      assert.ok(gateApproval, 'plan_gate should create pending gate approval')

      // Verify tray metrics aggregation includes active workflow + pending approval
      const trayMetrics = engine.getTrayMetrics()
      assert.equal(trayMetrics.activeWorkflows, 1)
      assert.equal(trayMetrics.pendingApprovals, 1)
      const combinedTray = computeTrayActivityStatus({ workflowSnapshot: trayMetrics })
      assert.equal(combinedTray.activeTasks, 1)
      assert.equal(combinedTray.pendingApprovals, 1)

      // 2. Approve plan_gate -> runs implement (creates worktree ONCE) -> security_review loops twice -> 3rd trips circuit breaker!
      await engine.resolveApproval(run.id, gateApproval.id, { decision: 'approve', feedback: 'LGTM' })
      state = await engine.waitForIdle(run.id)

      assert.equal(worktreeCalls.length, 1, 'implement step must reuse its existing isolated worktree across send-back rounds')
      assert.equal(reviewCallCount, 3, 'review runs 1st + 2 send-back retries = 3 times before tripping breaker')
      assert.equal(state.status, 'waiting_approval')
      assert.equal(state.edgeUsage['security_review->implement:send-back'], 2)
      const breakerApproval = state.approvals.find((a) => a.status === 'pending' && a.kind === 'circuit_breaker')
      assert.ok(breakerApproval, 'exceeding send-back limit must trip circuit_breaker HITL approval')
      assert.ok(breakerApproval.worktreePath, 'circuit breaker approval should carry worktreePath for diff inspection')

      // 3. Approve circuit breaker -> enters final_gate -> simulate server restart while running!
      await engine.resolveApproval(run.id, breakerApproval.id, { decision: 'approve', feedback: '风险可接受' })
      state = await engine.waitForIdle(run.id)
      const finalGate = state.approvals.find((a) => a.status === 'pending' && a.stepId === 'final_gate')
      assert.ok(finalGate)

      // Simulate an interrupted `running` step persisted before crash
      const crashedStore = new WorkflowStore({ storageDir: storeDir })
      const crashedRun = crashedStore.getRun(run.id)
      crashedStore.saveRun({
        ...crashedRun,
        status: 'running',
        approvals: crashedRun.approvals.map((a) => ({ ...a, status: 'approved' })),
        steps: {
          ...crashedRun.steps,
          final_gate: { ...crashedRun.steps.final_gate, status: 'completed' },
          implement: { ...crashedRun.steps.implement, status: 'running' },
        },
      })

      // Boot a fresh engine against the same disk store -> startup checkpoint recovery
      const store2 = new WorkflowStore({ storageDir: storeDir })
      const engine2 = new WorkflowEngine({
        store: store2,
        getGitWorkbench: () => mockGitWorkbench,
        customStepExecutor: async ({ node }) => `RECOVERED:${node.id}`,
      })
      const recoveredCount = engine2.recoverInterruptedRuns()
      assert.equal(recoveredCount, 1)
      const recovered = store2.getRun(run.id)
      assert.equal(recovered.status, 'paused_interrupted')
      assert.equal(recovered.steps.implement.status, 'paused_interrupted')
      assert.equal(recovered.steps.implement.worktreePath, state.steps.implement.worktreePath)
      assert.equal(recovered.edgeUsage['security_review->implement:send-back'], 2)

      // Resume from checkpoint!
      await engine2.resumeRun(run.id)
      const finished = await engine2.waitForIdle(run.id)
      assert.equal(finished.status, 'completed')
      assert.equal(worktreeCalls.length, 1, 'resume must reuse preserved worktree without recreating')
      assert.ok(metricsHistory.length > 0)

      await engine.dispose()
      await engine2.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-heals invalid LLM first draft (missing send-back limit) within 2 repair rounds and enforces suggestion revocation', async () => {
    const promptsSeen = []
    let callIdx = 0
    const mockLlm = {
      async generate(opts) {
        callIdx += 1
        promptsSeen.push(opts.messages)
        if (callIdx === 1) {
          // Intentionally omit `limit` on send-back edge to trigger Layer 4 MISSING_SEND_BACK_LIMIT
          return {
            text: JSON.stringify({
              summary: '初稿：编码加审查打回',
              workflow: {
                format: 2,
                id: 'wf-ai-healed',
                name: 'AI 生成安全流',
                limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
                nodes: [
                  { id: 'code', label: '编码', kind: 'agent', mode: 'workspace-write', worktree: true },
                  { id: 'review', label: '审查', kind: 'agent', mode: 'read-only' },
                ],
                edges: [
                  { from: 'code', to: 'review', kind: 'forward' },
                  { from: 'review', to: 'code', kind: 'send-back' },
                ],
              },
            }),
          }
        }
        // Attempt 2 fixes the missing limit after seeing exact error code in repair prompt
        return {
          text: JSON.stringify({
            summary: '已补齐受控打回上限（最多 2 次）',
            workflow: {
              format: 2,
              id: 'wf-ai-healed',
              name: 'AI 生成安全流',
              limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
              nodes: [
                { id: 'code', label: '编码', kind: 'agent', mode: 'workspace-write', worktree: true },
                { id: 'review', label: '审查', kind: 'agent', mode: 'read-only' },
              ],
              edges: [
                { from: 'code', to: 'review', kind: 'forward' },
                { from: 'review', to: 'code', kind: 'send-back', limit: 2 },
              ],
            },
          }),
        }
      },
    }

    const res = await authorWorkflowWithLlm(mockLlm, {
      mode: 'generate',
      instruction: '帮我建一个编码加审查打回的工作流',
    })
    assert.equal(res.ok, true)
    assert.equal(res.healed, true)
    assert.equal(res.attempts, 2)
    assert.equal(res.trace.length, 2)
    assert.equal(res.trace[0].ok, false)
    assert.ok(res.trace[0].issues.some((i) => i.code === 'MISSING_SEND_BACK_LIMIT'))
    assert.ok(JSON.stringify(promptsSeen[1]).includes('MISSING_SEND_BACK_LIMIT'))
    assert.ok(res.yaml.includes('format: 2'))

    // Native tools: list_workflows, create_workflow (validation feedback + keep), suggest_workflow auto-revocation
    const store = new WorkflowStore({ memoryOnly: true })
    const tools = createWorkflowToolDefinitions({ store })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    const listRes = await byName.list_workflows.execute({}, {})
    assert.equal(listRes.ok, true)
    assert.equal(listRes.count, 4)

    const badCreate = await byName.create_workflow.execute(
      {
        workflow: {
          format: 2,
          id: 'wf-bad',
          name: 'Bad',
          nodes: [{ id: 'a', label: 'A', kind: 'agent', mode: 'full-access' }],
          edges: [],
        },
      },
      {},
    )
    assert.equal(badCreate.ok, false)
    assert.ok(badCreate.issues.some((i) => i.code === 'PRIVILEGE_ESCALATION'))

    const goodCreate = await byName.create_workflow.execute({ workflow: res.definition, keep: true }, {})
    assert.equal(goodCreate.ok, true)
    assert.equal(goodCreate.saved, true)
    assert.ok(store.getTemplate('wf-ai-healed'))

    const sug1 = await byName.suggest_workflow.execute(
      { workflowId: 'wf-feature-delivery', task: 'Build login', rationale: 'Multi-stage' },
      { agent: { id: 'sess-chat-1' } },
    )
    assert.equal(sug1.ok, true)
    assert.equal(store.listRuns().length, 0, 'suggest_workflow MUST NEVER auto-start execution')

    const sug2 = await byName.suggest_workflow.execute(
      { workflowId: 'wf-bugfix', task: 'Fix bug', rationale: 'Updated plan' },
      { agent: { id: 'sess-chat-1' } },
    )
    assert.equal(sug2.ok, true)
    assert.equal(sug2.revokedPreviousCount, 1, 'new suggestion in same session must auto-revoke previous pending card')
    assert.equal(store.getSuggestion(sug1.suggestionId).status, 'revoked')
    assert.equal(store.getSuggestion(sug2.suggestionId).status, 'pending')

    // System prompt guidance honors autoSuggestInChat setting live
    let capturedPromptSpec
    registerWorkflowSystemPrompt({ section: (spec) => { capturedPromptSpec = spec; return () => {} } }, store)
    assert.ok(capturedPromptSpec.text().includes('suggest_workflow'))
    store.updateSettings({ autoSuggestInChat: false })
    assert.equal(capturedPromptSpec.text(), '')
  })

  it('enforces fail-closed Owner auth, peer-bound CSRF, Same-Origin, and 403 UNTRUSTED_CWD on HTTP routes', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-http-'))
    const trustedDir = join(tmpDir, 'trusted-ws')
    const outsideDir = join(tmpDir, 'outside-ws')
    mkdirSync(trustedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    try {
      const store = new WorkflowStore({ memoryOnly: true })
      const engine = new WorkflowEngine({
        store,
        customStepExecutor: async () => 'done',
      })
      const csrf = new WorkflowCsrfStore()
      const ownerPeer = { id: 'owner-1', principal: { kind: 'owner' } }
      let connMode = 'missing'

      const handler = createWorkflowHttpHandler({
        store,
        engine,
        csrf,
        getTrustedRoots: () => [trustedDir],
        getConnection: () => {
          if (connMode === 'missing') return undefined
          if (connMode === 'throws') return { admit() { throw new Error('boom') } }
          if (connMode === 'guest') return { admit: () => ({ peer: { id: 'g1', principal: { kind: 'guest' } } }) }
          if (connMode === 'reject401') return { admit: () => ({ rejection: 401 }) }
          return { admit: () => ({ peer: ownerPeer }) }
        },
      })

      // 1. Missing connection -> 503
      {
        const { req, res, result } = createMockReqRes({
          method: 'GET',
          url: `${API_PREFIX_PATH}/state`,
          headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
        })
        await handler(req, res)
        assert.equal(result().status, 503)
      }

      // 2. Throwing connection -> 503
      connMode = 'throws'
      {
        const { req, res, result } = createMockReqRes({
          method: 'GET',
          url: `${API_PREFIX_PATH}/state`,
          headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
        })
        await handler(req, res)
        assert.equal(result().status, 503)
      }

      // 3. Non-owner peer -> 403
      connMode = 'guest'
      {
        const { req, res, result } = createMockReqRes({
          method: 'GET',
          url: `${API_PREFIX_PATH}/state`,
          headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
        })
        await handler(req, res)
        assert.equal(result().status, 403)
      }

      // 4. Owner without custom header -> 403
      connMode = 'owner'
      {
        const { req, res, result } = createMockReqRes({ method: 'GET', url: `${API_PREFIX_PATH}/csrf` })
        await handler(req, res)
        assert.equal(result().status, 403)
      }

      // 5. Fetch valid peer-bound CSRF token
      let token = ''
      {
        const { req, res, result } = createMockReqRes({
          method: 'GET',
          url: `${API_PREFIX_PATH}/csrf`,
          headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
        })
        await handler(req, res)
        const r = result()
        assert.equal(r.status, 200)
        assert.equal(r.headers['cache-control'], 'no-store')
        assert.equal(r.headers['x-content-type-options'], 'nosniff')
        token = r.json.csrfToken
        assert.ok(token.length > 10)
      }

      // 6. POST without CSRF token -> 403
      {
        const { req, res, pushBody, result } = createMockReqRes({
          method: 'POST',
          url: `${API_PREFIX_PATH}/runs/start`,
          headers: {
            [WORKFLOW_CUSTOM_HEADER]: '1',
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/json',
          },
          body: { workflowId: 'wf-blank', task: 'Hi', cwd: trustedDir },
        })
        const p = handler(req, res)
        pushBody()
        await p
        assert.equal(result().status, 403)
      }

      // 7. POST with valid CSRF but UNTRUSTED external cwd -> 403 UNTRUSTED_CWD!
      {
        const { req, res, pushBody, result } = createMockReqRes({
          method: 'POST',
          url: `${API_PREFIX_PATH}/runs/start`,
          headers: {
            [WORKFLOW_CUSTOM_HEADER]: '1',
            [WORKFLOW_CSRF_HEADER]: token,
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/json',
          },
          body: { workflowId: 'wf-blank', task: 'Escape', cwd: outsideDir },
        })
        const p = handler(req, res)
        pushBody()
        await p
        const r = result()
        assert.equal(r.status, 403)
        assert.equal(r.json.code, 'UNTRUSTED_CWD')
      }

      // 8. POST with valid CSRF and trusted cwd -> 200 OK!
      {
        const { req, res, pushBody, result } = createMockReqRes({
          method: 'POST',
          url: `${API_PREFIX_PATH}/runs/start`,
          headers: {
            [WORKFLOW_CUSTOM_HEADER]: '1',
            [WORKFLOW_CSRF_HEADER]: token,
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/json',
          },
          body: { workflowId: 'wf-blank', task: 'Run clean', cwd: trustedDir },
        })
        const p = handler(req, res)
        pushBody()
        await p
        const r = result()
        assert.equal(r.status, 200)
        assert.equal(r.json.ok, true)
        await engine.waitForIdle(r.json.run.id)
      }

      await engine.dispose()
      csrf.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Blocking #1] maps node.mode onto real upstream sandbox/mode & approval/policy in setup() and blocks read-only writes at runtime', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-sandbox-'))
    try {
      const store = new WorkflowStore({ memoryOnly: true })
      const observedPolicies = []
      const observedToolRestrictions = []
      const writeAttemptResults = []

      // Simulate permissive Host default (`danger-full-access`) to prove workflow overrides it downward
      const hostDefaultSandboxMode = 'danger-full-access'
      const mockAgents = {
        async create(opts) {
          const log = []
          const listeners = new Set()
          let deniedTools = new Set()
          // Simulate upstream `session/created` seeding host default preset BEFORE `setup()` runs
          const session = {
            id: opts.sessionId,
            get seq() {
              return log.length
            },
            append(type, data) {
              const ev = { seq: log.length, type, data }
              log.push(ev)
              for (const fn of listeners) fn(session, ev)
              return ev
            },
            ownEvents: () => [...log],
            snapshotEvents: () => [...log],
            eventAt: (i) => log[i],
          }
          session.append('sandbox/mode', { mode: hostDefaultSandboxMode })
          session.append('approval/policy', { policy: 'ask' })

          const resolveEffectiveSandboxMode = () => {
            let cur = hostDefaultSandboxMode
            for (const ev of log) {
              if (ev.type === 'sandbox/mode') cur = ev.data.mode
            }
            return cur
          }
          const resolveEffectiveApprovalPolicy = () => {
            let cur = 'ask'
            for (const ev of log) {
              if (ev.type === 'approval/policy') cur = ev.data.policy
            }
            return cur
          }

          const agentCtx = {
            on(event, fn) {
              if (event === 'session/event') listeners.add(fn)
              return () => listeners.delete(fn)
            },
            tools: {
              definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' }],
              restrict(filter) {
                for (const name of filter.deny ?? []) deniedTools.add(name)
                observedToolRestrictions.push({ sessionId: opts.sessionId, deny: [...deniedTools] })
                return () => {}
              },
            },
          }

          let idleResolve
          const idlePromise = new Promise((r) => {
            idleResolve = r
          })
          const agent = {
            id: opts.sessionId,
            session,
            ctx: agentCtx,
            followup() {
              const effectiveMode = resolveEffectiveSandboxMode()
              const effectiveApproval = resolveEffectiveApprovalPolicy()
              observedPolicies.push({
                sessionId: opts.sessionId,
                sandboxMode: effectiveMode,
                approvalPolicy: effectiveApproval,
              })
              // Simulate runtime file-write attempt inside this step
              const writeBlocked = effectiveMode === 'read-only' || deniedTools.has('write')
              writeAttemptResults.push({
                sessionId: opts.sessionId,
                effectiveMode,
                writeBlocked,
              })
              session.append('assistant/message', {
                message: { role: 'assistant', content: [{ type: 'text', text: `mode=${effectiveMode}` }] },
              })
              idleResolve()
            },
            whenIdle: () => idlePromise,
          }

          assert.equal(typeof opts.setup, 'function', 'agents.create MUST supply setup(agentCtx, agent)')
          await opts.setup(agentCtx, agent)
          return { agent, dispose: async () => {} }
        },
      }

      const def = {
        format: 2,
        id: 'wf-policy-check',
        name: 'Sandbox Policy Test',
        limits: { parallel: 1, sendBack: 1, maxRounds: 4 },
        nodes: [
          { id: 'ro_step', label: 'ReadOnly', kind: 'agent', mode: 'read-only' },
          { id: 'ww_step', label: 'WorkspaceWrite', kind: 'agent', mode: 'workspace-write' },
          { id: 'ap_step', label: 'ApprovalStep', kind: 'agent', mode: 'approval' },
        ],
        edges: [
          { from: 'ro_step', to: 'ww_step', kind: 'forward' },
          { from: 'ww_step', to: 'ap_step', kind: 'forward' },
        ],
      }

      const engine = new WorkflowEngine({
        store,
        getAgents: () => mockAgents,
        getAgentDefaultModel: () => ({
          currentSelection: () => ({ provider: 'local-gateway', model: 'qwen4-35b' }),
        }),
      })
      const run = await engine.startRun({ definition: def, task: 'Verify sandbox policies', cwd: tmpDir })
      const done = await engine.waitForIdle(run.id)
      assert.equal(done.status, 'completed')

      // Verify exact upstream sandbox/mode & approval/policy mapping (never danger-full-access!)
      assert.equal(observedPolicies.length, 3)
      assert.deepEqual(
        observedPolicies.map(({ sandboxMode, approvalPolicy }) => ({ sandboxMode, approvalPolicy })),
        [
          { sandboxMode: 'read-only', approvalPolicy: 'never' },
          { sandboxMode: 'workspace-write', approvalPolicy: 'ask' },
          { sandboxMode: 'read-only', approvalPolicy: 'ask' },
        ],
      )
      assert.equal(
        observedPolicies.some((p) => p.sandboxMode === 'danger-full-access'),
        false,
        'workflow MUST NEVER pass danger-full-access',
      )

      // Runtime write denial on read-only step
      assert.equal(writeAttemptResults[0].writeBlocked, true, 'read-only step MUST block writes at runtime')
      assert.equal(writeAttemptResults[1].writeBlocked, false, 'workspace-write step may write inside confined workspace')
      assert.equal(writeAttemptResults[2].writeBlocked, true, 'approval step defaults to read-only confinement')
      assert.equal(observedToolRestrictions.length, 1)
      assert.deepEqual(observedToolRestrictions[0].deny.sort(), ['apply_patch', 'edit', 'write'])
      assert.deepEqual(resolveWorkflowStepPolicy('read-only'), {
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
        denyWriteTools: true,
      })

      await engine.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Blocking #2] extracts handoff summary and triggers [SEND_BACK] using real upstream Session API (NO .events / .getEvents)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-real-session-'))
    try {
      const store = new WorkflowStore({ memoryOnly: true })
      const seenReviewPrompts = []
      const seenCodePrompts = []
      let reviewRound = 0

      // Strictly real upstream Session shape: NO `.events` property and NO `.getEvents()` method!
      const mockAgents = {
        async create(opts) {
          const privateLog = []
          const listeners = new Set()
          const realSession = {
            id: opts.sessionId,
            get seq() {
              return privateLog.length
            },
            append(type, data) {
              const ev = Object.freeze({ seq: privateLog.length, type, data })
              privateLog.push(ev)
              for (const fn of listeners) fn(realSession, ev)
              return ev
            },
            ownEvents: () => Object.freeze([...privateLog]),
            snapshotEvents: (from = 0, to = privateLog.length) => Object.freeze(privateLog.slice(from, to)),
            eventAt: (i) => privateLog[i],
            deriveMessages: () =>
              privateLog
                .filter((e) => e.type === 'assistant/message')
                .map((e) => e.data.message),
          }
          assert.equal('events' in realSession, false, 'real upstream Session MUST NOT expose .events')
          assert.equal('getEvents' in realSession, false, 'real upstream Session MUST NOT expose .getEvents()')

          const agentCtx = {
            on(event, fn) {
              if (event === 'session/event') listeners.add(fn)
              return () => listeners.delete(fn)
            },
          }

          let idleResolve
          const idlePromise = new Promise((r) => {
            idleResolve = r
          })
          const agent = {
            id: opts.sessionId,
            session: realSession,
            ctx: agentCtx,
            followup(msg) {
              const promptText = msg.content[0].text
              if (opts.sessionId.includes('_code_')) {
                seenCodePrompts.push(promptText)
                realSession.append('assistant/message', {
                  message: { role: 'assistant', content: [{ type: 'text', text: `CODE_HANDOFF_${seenCodePrompts.length}` }] },
                })
              } else {
                seenReviewPrompts.push(promptText)
                reviewRound += 1
                const text =
                  reviewRound === 1
                    ? '[SEND_BACK: code] 缺少空指针校验，请补齐单测'
                    : '审查通过：边界校验与单测齐全'
                realSession.append('assistant/message', {
                  message: { role: 'assistant', content: [{ type: 'text', text }] },
                })
              }
              idleResolve()
            },
            whenIdle: () => idlePromise,
          }
          await opts.setup(agentCtx, agent)
          return { agent, dispose: async () => {} }
        },
      }

      const def = {
        format: 2,
        id: 'wf-handoff-check',
        name: 'Real Session Handoff',
        limits: { parallel: 2, sendBack: 2, maxRounds: 6 },
        nodes: [
          {
            id: 'code',
            label: '编码',
            kind: 'agent',
            mode: 'workspace-write',
            prompt: 'Task={{task}} Feedback={{feedback}}',
          },
          {
            id: 'review',
            label: '审查',
            kind: 'agent',
            mode: 'read-only',
            prompt: 'Inspect upstream: {{code.summary}}',
          },
        ],
        edges: [
          { from: 'code', to: 'review', kind: 'forward' },
          { from: 'review', to: 'code', kind: 'send-back', limit: 2 },
        ],
      }

      const engine = new WorkflowEngine({
        store,
        getAgents: () => mockAgents,
        getAgentDefaultModel: () => ({
          currentSelection: () => ({ provider: 'local-gateway', model: 'qwen4-35b' }),
        }),
      })
      const run = await engine.startRun({ definition: def, task: 'Implement parser', cwd: tmpDir })
      const done = await engine.waitForIdle(run.id)

      assert.equal(done.status, 'completed')
      assert.equal(reviewRound, 2, '[SEND_BACK: code] MUST trigger round 2 re-execution')
      assert.equal(done.edgeUsage['review->code:send-back'], 1)
      assert.ok(seenReviewPrompts[0].includes('CODE_HANDOFF_1'), 'downstream review MUST receive non-empty {{code.summary}}')
      assert.ok(seenCodePrompts[1].includes('缺少空指针校验'), 'round 2 code MUST receive send-back {{feedback}}')
      assert.ok(seenReviewPrompts[1].includes('CODE_HANDOFF_2'), 'round 2 review MUST receive updated {{code.summary}}')

      // Also verify fallback extraction via snapshotEvents() and deriveMessages() without live observer
      const snapshotOnlyAgent = {
        id: 'a-snap',
        session: {
          snapshotEvents: () => [
            { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'FROM_SNAPSHOT' }] } } },
          ],
        },
      }
      assert.equal(extractAssistantTextFromSession(snapshotOnlyAgent), 'FROM_SNAPSHOT')

      const deriveOnlyAgent = {
        id: 'a-derive',
        session: {
          deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'FROM_DERIVE' }] }],
        },
      }
      assert.equal(extractAssistantTextFromSession(deriveOnlyAgent), 'FROM_DERIVE')

      await engine.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Important #3] resolves valid (provider, model) when real llm.listProviders() omits .models', async () => {
    const streamCalls = []
    let attempt = 0
    // Real upstream LlmRuntime shape: listProviders() has NO `.models`, listModels(provider) is async,
    // and stream(opts) throws if provider or model is missing!
    const realShapeLlm = {
      listProviders: () => [{ id: 'local-openai', name: 'Local OpenAI' }],
      async listModels(providerId) {
        assert.equal(providerId, 'local-openai')
        return [{ id: 'qwen-35b-instruct', provider: 'local-openai', name: 'Qwen 35B' }]
      },
      async *stream(opts) {
        assert.ok(opts.provider && typeof opts.provider === 'string', 'llm.stream MUST receive non-empty provider')
        assert.ok(opts.model && typeof opts.model === 'string', 'llm.stream MUST receive non-empty model')
        streamCalls.push({ provider: opts.provider, model: opts.model })
        attempt += 1
        if (attempt === 1) {
          // Missing limit -> triggers self-heal
          yield {
            text: JSON.stringify({
              summary: '初稿',
              workflow: {
                format: 2,
                id: 'wf-stream-heal',
                name: 'Stream Self Heal',
                limits: { parallel: 2, sendBack: 2, maxRounds: 8 },
                nodes: [
                  { id: 'a', label: 'A', kind: 'agent', mode: 'read-only' },
                  { id: 'b', label: 'B', kind: 'agent', mode: 'read-only' },
                ],
                edges: [
                  { from: 'a', to: 'b', kind: 'forward' },
                  { from: 'b', to: 'a', kind: 'send-back' },
                ],
              },
            }),
          }
          return
        }
        yield {
          delta: JSON.stringify({
            summary: '修复后通过',
            workflow: {
              format: 2,
              id: 'wf-stream-heal',
              name: 'Stream Self Heal',
              limits: { parallel: 2, sendBack: 2, maxRounds: 8 },
              nodes: [
                { id: 'a', label: 'A', kind: 'agent', mode: 'read-only' },
                { id: 'b', label: 'B', kind: 'agent', mode: 'read-only' },
              ],
              edges: [
                { from: 'a', to: 'b', kind: 'forward' },
                { from: 'b', to: 'a', kind: 'send-back', limit: 2 },
              ],
            },
          }),
        }
      },
    }

    // Case 1: Catalog fallback via async llm.listModels(provider.id)
    const authored = await authorWorkflowWithLlm(realShapeLlm, {
      mode: 'generate',
      instruction: '生成双节点带打回工作流',
    })
    assert.equal(authored.ok, true)
    assert.equal(authored.healed, true)
    assert.equal(authored.attempts, 2)
    assert.deepEqual(streamCalls, [
      { provider: 'local-openai', model: 'qwen-35b-instruct' },
      { provider: 'local-openai', model: 'qwen-35b-instruct' },
    ])

    // Case 2: Priority order: active session model > agentDefaultModel > llm.listModels()
    const fromDefault = await resolveLlmModelRoute(realShapeLlm, {
      modelContext: {
        getAgentDefaultModel: () => ({ currentSelection: () => ({ provider: 'default-p', model: 'default-m' }) }),
      },
    })
    assert.deepEqual(fromDefault, { provider: 'default-p', model: 'default-m' })

    const fromSession = await resolveLlmModelRoute(realShapeLlm, {
      sessionId: 'sess-active',
      modelContext: {
        getSessionModel: () => ({ provider: 'sess-p', model: 'sess-m' }),
        getAgentDefaultModel: () => ({ currentSelection: () => ({ provider: 'default-p', model: 'default-m' }) }),
      },
    })
    assert.deepEqual(fromSession, { provider: 'sess-p', model: 'sess-m' })
  })

  it('[Important #4] enforces upstream topology, edge.limit, limits.maxRounds, and circuit-breaker block on approval send-back', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-ap-sendback-'))
    try {
      const store = new WorkflowStore({ memoryOnly: true })
      const engine = new WorkflowEngine({
        store,
        customStepExecutor: async ({ node }) => `DONE:${node.id}`,
      })

      // Graph: start -> gate1 (send-back -> start, limit: 1) -> after_gate, plus sibling branch start -> side_branch
      const def = {
        format: 2,
        id: 'wf-gate-bounds',
        name: 'Gate SendBack Bounds',
        limits: { parallel: 2, sendBack: 2, maxRounds: 2 },
        nodes: [
          { id: 'start', label: 'Start', kind: 'agent', mode: 'read-only' },
          { id: 'gate1', label: 'Gate 1', kind: 'gate', mode: 'gate' },
          { id: 'after_gate', label: 'After', kind: 'agent', mode: 'read-only' },
          { id: 'side_branch', label: 'Side', kind: 'agent', mode: 'read-only' },
        ],
        edges: [
          { from: 'start', to: 'gate1', kind: 'forward' },
          { from: 'gate1', to: 'after_gate', kind: 'forward' },
          { from: 'start', to: 'side_branch', kind: 'forward' },
          { from: 'gate1', to: 'start', kind: 'send-back', limit: 1 },
        ],
      }

      const run = await engine.startRun({ definition: def, task: 'Test gate bounds', cwd: tmpDir })
      let state = await engine.waitForIdle(run.id)
      let ap = state.approvals.find((a) => a.status === 'pending' && a.stepId === 'gate1')
      assert.ok(ap)

      // 1. Downstream target MUST be rejected
      await assert.rejects(
        () => engine.resolveApproval(run.id, ap.id, { decision: 'send_back', targetStepId: 'after_gate' }),
        (err) => err?.code === 'INVALID_SEND_BACK_TARGET',
      )

      // 2. Unrelated sibling branch MUST be rejected
      await assert.rejects(
        () => engine.resolveApproval(run.id, ap.id, { decision: 'send_back', targetStepId: 'side_branch' }),
        (err) => err?.code === 'INVALID_SEND_BACK_TARGET',
      )

      // 3. Self target MUST be rejected
      await assert.rejects(
        () => engine.resolveApproval(run.id, ap.id, { decision: 'send_back', targetStepId: 'gate1' }),
        (err) => err?.code === 'INVALID_SEND_BACK_TARGET',
      )

      // 4. First valid send-back to upstream `start` succeeds (1/1)
      await engine.resolveApproval(run.id, ap.id, { decision: 'send_back', targetStepId: 'start', feedback: '补充细节' })
      state = await engine.waitForIdle(run.id)
      assert.equal(state.edgeUsage['gate1->start:send-back'], 1)
      assert.equal(state.roundCount, 1)

      // 5. Second send-back at gate1 MUST be rejected because edge limit (1) is exhausted!
      ap = state.approvals.find((a) => a.status === 'pending' && a.stepId === 'gate1')
      assert.ok(ap)
      await assert.rejects(
        () => engine.resolveApproval(run.id, ap.id, { decision: 'send_back', targetStepId: 'start' }),
        (err) => err?.code === 'SEND_BACK_LIMIT_EXCEEDED' && err?.status === 409,
      )

      // 6. Global maxRounds limit check on a gate with higher edge limit (limit: 3, maxRounds: 1)
      const defMaxRounds = {
        format: 2,
        id: 'wf-max-rounds',
        name: 'Max Rounds Gate',
        limits: { parallel: 2, sendBack: 3, maxRounds: 1 },
        nodes: [
          { id: 'prep', label: 'Prep', kind: 'agent', mode: 'read-only' },
          { id: 'review_gate', label: 'Gate', kind: 'gate', mode: 'gate' },
        ],
        edges: [
          { from: 'prep', to: 'review_gate', kind: 'forward' },
          { from: 'review_gate', to: 'prep', kind: 'send-back', limit: 3 },
        ],
      }
      const run2 = await engine.startRun({ definition: defMaxRounds, task: 'Max rounds check', cwd: tmpDir })
      let state2 = await engine.waitForIdle(run2.id)
      const ap2a = state2.approvals.find((a) => a.status === 'pending')
      await engine.resolveApproval(run2.id, ap2a.id, { decision: 'send_back', targetStepId: 'prep' })
      state2 = await engine.waitForIdle(run2.id)
      const ap2b = state2.approvals.find((a) => a.status === 'pending')
      await assert.rejects(
        () => engine.resolveApproval(run2.id, ap2b.id, { decision: 'send_back', targetStepId: 'prep' }),
        (err) => err?.code === 'MAX_ROUNDS_EXCEEDED' && err?.status === 409,
      )

      await engine.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Important #5] prevents concurrent duplicate runs on POST /suggestions/start (1x 200 + 1x 409) and rolls back on failure', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-toctou-'))
    const trustedDir = join(tmpDir, 'trusted-ws')
    const outsideDir = join(tmpDir, 'outside-ws')
    mkdirSync(trustedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    try {
      const store = new WorkflowStore({ memoryOnly: true })
      const engine = new WorkflowEngine({
        store,
        customStepExecutor: async () => 'ok',
      })
      // Introduce an async yield before `startRun` finishes to widen the TOCTOU window
      const origStartRun = engine.startRun.bind(engine)
      let startRunInvocations = 0
      engine.startRun = async (input) => {
        startRunInvocations += 1
        await new Promise((r) => setTimeout(r, 30))
        return origStartRun(input)
      }

      const sug = buildWorkflowSuggestionRecord({
        sessionId: 'sess-race',
        title: 'Race Suggestion',
        rationale: 'Test atomic claim',
        task: 'Run once only',
        definition: BUILTIN_WORKFLOW_TEMPLATES[3],
      })
      store.saveSuggestion(sug)

      const csrf = new WorkflowCsrfStore()
      const ownerPeer = { id: 'owner-race', principal: { kind: 'owner' } }
      const handler = createWorkflowHttpHandler({
        store,
        engine,
        csrf,
        getTrustedRoots: () => [trustedDir],
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
      })

      // Fetch CSRF token
      const csrfPair = createMockReqRes({
        method: 'GET',
        url: `${API_PREFIX_PATH}/csrf`,
        headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
      })
      await handler(csrfPair.req, csrfPair.res)
      const token = csrfPair.result().json.csrfToken

      // 1. Failing start with untrusted cwd MUST roll suggestion back to 'pending'
      const badReq = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: outsideDir },
      })
      const badP = handler(badReq.req, badReq.res)
      badReq.pushBody()
      await badP
      assert.equal(badReq.result().status, 403)
      assert.equal(store.getSuggestion(sug.id).status, 'pending', 'failed start MUST roll back status to pending')

      // 2. Concurrent double POST /suggestions/start -> strictly 1x 200 + 1x 409, and strictly 1 run!
      const req1 = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: trustedDir },
      })
      const req2 = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: trustedDir },
      })

      const p1 = handler(req1.req, req1.res)
      const p2 = handler(req2.req, req2.res)
      req1.pushBody()
      req2.pushBody()
      await Promise.all([p1, p2])

      const statuses = [req1.result().status, req2.result().status].sort((a, b) => a - b)
      assert.deepEqual(statuses, [200, 409], 'concurrent double-start MUST return strictly one 200 and one 409')
      assert.equal(startRunInvocations, 1, 'engine.startRun MUST execute strictly once')
      assert.equal(store.listRuns().length, 1, 'strictly one WorkflowRun MUST be created')
      assert.equal(store.getSuggestion(sug.id).status, 'started')

      for (const r of store.listRuns()) await engine.waitForIdle(r.id)
      await engine.dispose()
      csrf.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Crash Recovery Idempotency] reconciles starting suggestion to started+runId on restart and rejects duplicate start with 409', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-crash-idem-'))
    const storeDir = join(tmpDir, 'store')
    const trustedDir = join(tmpDir, 'trusted-ws')
    mkdirSync(trustedDir, { recursive: true })

    try {
      // Simulate a crash right after `startRun()` persisted a run with `suggestionId`,
      // BEFORE the suggestion itself transitioned from `'starting'` to `'started'`.
      const preCrashStore = new WorkflowStore({ storageDir: storeDir })
      const sug = buildWorkflowSuggestionRecord({
        sessionId: 'sess-crash',
        title: 'Crash Idempotency Card',
        rationale: 'Verify no duplicate run after crash',
        task: 'Deliver safely',
        definition: BUILTIN_WORKFLOW_TEMPLATES[3],
      })
      preCrashStore.saveSuggestion({ ...sug, status: 'starting' })

      const existingRunId = 'wfrun_persisted_before_crash'
      const now = new Date().toISOString()
      preCrashStore.saveRun({
        id: existingRunId,
        workflowId: sug.definition.id,
        workflowName: sug.definition.name,
        definition: sug.definition,
        task: sug.task,
        cwd: trustedDir,
        sourceSessionId: sug.sessionId,
        suggestionId: sug.id,
        status: 'running',
        roundCount: 0,
        edgeUsage: {},
        steps: {
          analyze: { nodeId: 'analyze', status: 'running', attempts: 1, startedAt: now },
        },
        approvals: [],
        events: [{ at: now, type: 'run/started', message: 'started before crash' }],
        createdAt: now,
        updatedAt: now,
      })

      // Also persist a second 'starting' suggestion with NO associated run -> must reset to 'pending'
      const orphanSug = buildWorkflowSuggestionRecord({
        sessionId: 'sess-crash-2',
        title: 'Orphan Starting Card',
        rationale: 'No run was created before crash',
        task: 'Retry cleanly',
        definition: BUILTIN_WORKFLOW_TEMPLATES[3],
      })
      preCrashStore.saveSuggestion({ ...orphanSug, status: 'starting' })

      // Boot fresh store + engine after restart
      const recoveredStore = new WorkflowStore({ storageDir: storeDir })
      const recoveredEngine = new WorkflowEngine({
        store: recoveredStore,
        customStepExecutor: async () => 'done',
      })
      recoveredEngine.recoverInterruptedRuns()

      const repairedSug = recoveredStore.getSuggestion(sug.id)
      assert.equal(repairedSug.status, 'started', 'starting suggestion with persisted run MUST converge to started')
      assert.equal(repairedSug.runId, existingRunId, 'repaired suggestion MUST bind original runId')
      assert.equal(
        recoveredStore.getSuggestion(orphanSug.id).status,
        'pending',
        'starting suggestion with NO persisted run MUST reset to pending',
      )

      // Calling POST /suggestions/start again MUST return 409 and NOT create a second run
      const csrf = new WorkflowCsrfStore()
      const ownerPeer = { id: 'owner-crash', principal: { kind: 'owner' } }
      const handler = createWorkflowHttpHandler({
        store: recoveredStore,
        engine: recoveredEngine,
        csrf,
        getTrustedRoots: () => [trustedDir],
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
      })

      const csrfPair = createMockReqRes({
        method: 'GET',
        url: `${API_PREFIX_PATH}/csrf`,
        headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
      })
      await handler(csrfPair.req, csrfPair.res)
      const token = csrfPair.result().json.csrfToken

      const retryReq = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: trustedDir },
      })
      const retryP = handler(retryReq.req, retryReq.res)
      retryReq.pushBody()
      await retryP
      assert.equal(retryReq.result().status, 409)
      assert.equal(recoveredStore.listRuns().length, 1, 'retry after crash MUST NOT create a second run')

      // Even if a caller directly hits HTTP while suggestion is still 'pending' (e.g. without prior recoverInterruptedRuns),
      // the HTTP handler's own suggestionId dedup check MUST still converge to 'started' and return 409!
      recoveredStore.saveSuggestion({ ...sug, status: 'pending', runId: undefined })
      const directDedupReq = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: trustedDir },
      })
      const directP = handler(directDedupReq.req, directDedupReq.res)
      directDedupReq.pushBody()
      await directP
      assert.equal(directDedupReq.result().status, 409)
      assert.equal(recoveredStore.getSuggestion(sug.id).status, 'started')
      assert.equal(recoveredStore.getSuggestion(sug.id).runId, existingRunId)
      assert.equal(recoveredStore.listRuns().length, 1)

      // Terminal-state guard: revoking an already `started` suggestion MUST return 409 and preserve `started`
      const revokeStartedReq = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/revoke`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id },
      })
      const revokeStartedP = handler(revokeStartedReq.req, revokeStartedReq.res)
      revokeStartedReq.pushBody()
      await revokeStartedP
      assert.equal(revokeStartedReq.result().status, 409)
      assert.equal(recoveredStore.getSuggestion(sug.id).status, 'started')

      // Terminal-state preservation: starting a `revoked` suggestion (even if linked) MUST return 409 and keep `revoked`
      recoveredStore.saveSuggestion({ ...recoveredStore.getSuggestion(sug.id), status: 'revoked' })
      const afterRevokeStartReq = createMockReqRes({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sug.id, cwd: trustedDir },
      })
      const afterRevokeP = handler(afterRevokeStartReq.req, afterRevokeStartReq.res)
      afterRevokeStartReq.pushBody()
      await afterRevokeP
      assert.equal(afterRevokeStartReq.result().status, 409)
      assert.equal(
        recoveredStore.getSuggestion(sug.id).status,
        'revoked',
        'terminal revoked suggestion MUST NOT flip back to started on retry',
      )
      assert.equal(recoveredStore.listRuns().length, 1)

      await recoveredEngine.dispose()
      csrf.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Live dsh-llm-pi-ai toPiAssistant contract] succeeds 2-round self-healing without triggering missing-source error and ignores reasoning-delta', async () => {
    let attempt = 0
    const seenMessages = []
    const strictPiAiLlm = {
      listProviders: () => [{ id: 'pi-local', name: 'Local Pi AI' }],
      listModels: async () => [{ id: 'qwen-35b', provider: 'pi-local' }],
      async *stream(opts) {
        seenMessages.push(opts.messages)
        // Strictly emulate `@deepseek-ai/dsh-llm-pi-ai` `toPiAssistant`: any assistant message
        // lacking `source.provider` / `source.model` fails immediately with a stream error chunk!
        for (const msg of opts.messages ?? []) {
          if (msg.role === 'assistant' && (!msg.source || !msg.source.provider || !msg.source.model)) {
            yield { type: 'error', error: 'TypeError: missing source' }
            return
          }
        }
        attempt += 1
        // Reasoning tokens must NOT pollute JSON output
        yield { type: 'reasoning-delta', text: 'thinking: let me design the graph...' }
        if (attempt === 1) {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              summary: '初稿缺 limit',
              workflow: {
                format: 2,
                id: 'wf-pi-heal',
                name: 'PiAI 自愈流',
                limits: { parallel: 2, sendBack: 2, maxRounds: 8 },
                nodes: [
                  { id: 'code', label: '编码', kind: 'agent', mode: 'workspace-write', worktree: true },
                  { id: 'review', label: '审查', kind: 'agent', mode: 'read-only' },
                ],
                edges: [
                  { from: 'code', to: 'review', kind: 'forward' },
                  { from: 'review', to: 'code', kind: 'send-back' },
                ],
              },
            }),
          }
          return
        }
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            summary: '第 2 轮已补齐 limit=2',
            workflow: {
              format: 2,
              id: 'wf-pi-heal',
              name: 'PiAI 自愈流',
              limits: { parallel: 2, sendBack: 2, maxRounds: 8 },
              nodes: [
                { id: 'code', label: '编码', kind: 'agent', mode: 'workspace-write', worktree: true },
                { id: 'review', label: '审查', kind: 'agent', mode: 'read-only' },
              ],
              edges: [
                { from: 'code', to: 'review', kind: 'forward' },
                { from: 'review', to: 'code', kind: 'send-back', limit: 2 },
              ],
            },
          }),
        }
      },
    }

    const res = await authorWorkflowWithLlm(strictPiAiLlm, {
      mode: 'generate',
      instruction: '设计一个编码加审查打回工作流',
    })
    assert.equal(res.ok, true, `expected 2-round self-heal success, got error: ${res.error}`)
    assert.equal(res.healed, true)
    assert.equal(res.attempts, 2)
    assert.equal(seenMessages.length, 2)
    assert.ok(
      JSON.stringify(seenMessages[1]).includes('MISSING_SEND_BACK_LIMIT'),
      'repair prompt must include exact validation error code',
    )
    assert.ok(
      JSON.stringify(seenMessages[1]).includes('wf-pi-heal'),
      'repair prompt must include prior invalid draft context',
    )
  })

  it('[Live Stream Error] propagates chunk.type === error and finish(error) instead of misreporting invalid JSON', async () => {
    const errorChunkLlm = {
      listProviders: () => [{ id: 'pi-local', name: 'Local Pi AI' }],
      listModels: async () => [{ id: 'qwen-35b', provider: 'pi-local' }],
      async *stream() {
        yield { type: 'error', message: 'upstream rate limit' }
      },
    }
    const res1 = await authorWorkflowWithLlm(errorChunkLlm, {
      mode: 'generate',
      instruction: '生成工作流',
    })
    assert.equal(res1.ok, false)
    assert.equal(res1.attempts, 1, 'transport/stream error must fail immediately without bogus JSON retries')
    assert.ok(res1.error.includes('upstream rate limit'), `expected real error message, got: ${res1.error}`)
    assert.equal(res1.error.includes('模型输出不是合法 JSON'), false)

    // Also verify real upstream `dsh-llm` finish(reason.kind === 'error') terminal chunk
    const finishErrorLlm = {
      listProviders: () => [{ id: 'pi-local', name: 'Local Pi AI' }],
      listModels: async () => [{ id: 'qwen-35b', provider: 'pi-local' }],
      async *stream() {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'upstream quota exhausted' } },
        }
      },
    }
    const res2 = await authorWorkflowWithLlm(finishErrorLlm, {
      mode: 'generate',
      instruction: '生成工作流',
    })
    assert.equal(res2.ok, false)
    assert.equal(res2.attempts, 1)
    assert.ok(res2.error.includes('upstream quota exhausted'))
    assert.equal(res2.error.includes('模型输出不是合法 JSON'), false)
  })

  it('[Bug #2 P0] resolves 4-level provider/model chain (L1 node reverse-lookup, L2 sourceSessionId & validated hint, L3 default, L4 catalog) and fails fast when empty', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-model-chain-'))
    try {
      const catalogLlm = {
        listProviders: () => [
          { id: 'corp-gw', name: 'Corp Gateway' },
          { id: 'fast-gw', name: 'Fast Gateway' },
        ],
        listModels: async (providerId) => {
          if (providerId === 'corp-gw') {
            return [{ id: 'qwen4-35b', provider: 'corp-gw' }, { id: 'qwen-l', provider: 'corp-gw' }]
          }
          if (providerId === 'fast-gw') {
            return [{ id: 'qwen3.8-flash', provider: 'fast-gw' }]
          }
          return []
        },
      }

      // L1: node.model ONLY -> reverse-lookup owning provider via listProviders() + listModels(p.id)
      const l1Reverse = await resolveStepModelSelection({
        node: { model: 'qwen3.8-flash' },
        llm: catalogLlm,
      })
      assert.deepEqual(l1Reverse, { provider: 'fast-gw', model: 'qwen3.8-flash' })

      // L1: explicit provider + model wins
      const l1Explicit = await resolveStepModelSelection({
        node: { provider: 'corp-gw', model: 'qwen-l' },
        llm: catalogLlm,
      })
      assert.deepEqual(l1Explicit, { provider: 'corp-gw', model: 'qwen-l' })

      // L2: extractModelSelectionFromSession reads real upstream `model/selection` event (NO agentDefaultModel!)
      const sourceSession = {
        id: 'sess-main-1',
        snapshotEvents: () => [
          { type: 'session/created', data: {} },
          {
            type: 'model/selection',
            data: { provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'xhigh' },
          },
        ],
      }
      const extracted = extractModelSelectionFromSession(sourceSession)
      assert.deepEqual(extracted, { provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'xhigh' })

      const l2FromSource = await resolveStepModelSelection({
        node: {},
        sourceSessionId: 'sess-main-1',
        getSessionModel: (sid) => (sid === 'sess-main-1' ? extractModelSelectionFromSession(sourceSession) : undefined),
        agentDefaultModel: undefined,
        llm: catalogLlm,
      })
      assert.deepEqual(l2FromSource, { provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'xhigh' })

      // Validated modelHint check: real pair accepted, spoofed pair rejected!
      const validHint = await validateModelHintAgainstLlm(catalogLlm, {
        provider: 'corp-gw',
        model: 'qwen4-35b',
        reasoningEffort: 'xhigh',
      })
      assert.deepEqual(validHint, { provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'xhigh' })
      const spoofedHint = await validateModelHintAgainstLlm(catalogLlm, {
        provider: 'evil-gw',
        model: 'spoofed-model',
      })
      assert.equal(spoofedHint, null)

      // L3: global agentDefaultModel fallback when source session has no selection
      const l3Default = await resolveStepModelSelection({
        node: {},
        agentDefaultModel: {
          currentSelection: () => ({ provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'low' }),
        },
        llm: catalogLlm,
      })
      assert.deepEqual(l3Default, { provider: 'corp-gw', model: 'qwen4-35b', reasoningEffort: 'low' })

      // L4: catalog fallback when both source session & default are absent
      const l4Catalog = await resolveStepModelSelection({
        node: {},
        llm: catalogLlm,
      })
      assert.deepEqual(l4Catalog, { provider: 'corp-gw', model: 'qwen4-35b' })

      // Full engine integration: parallel branches (like `recon-queue`) inherit L2 source session
      // AND pass exact `provider/model/reasoningEffort` into `agents.create` + record `model/selection`
      const store = new WorkflowStore({ memoryOnly: true })
      const createdAgentCalls = []
      const recordedModelEvents = []

      const strictAgents = {
        async create(opts) {
          createdAgentCalls.push(opts)
          if (!opts.agentOptions?.provider || !opts.agentOptions?.model) {
            throw new Error(
              `agent "${opts.sessionId}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`,
            )
          }
          const log = []
          const session = {
            id: opts.sessionId,
            append(type, data) {
              log.push({ type, data })
              if (type === 'model/selection') {
                recordedModelEvents.push({ sessionId: opts.sessionId, data })
              }
            },
            ownEvents: () => [...log],
            snapshotEvents: () => [...log],
          }
          let doneResolve
          const idle = new Promise((r) => {
            doneResolve = r
          })
          const agent = {
            id: opts.sessionId,
            session,
            followup() {
              session.append('assistant/message', {
                message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
              })
              doneResolve()
            },
            whenIdle: () => idle,
          }
          await opts.setup({}, agent)
          return { agent, dispose: async () => {} }
        },
      }

      const parallelDef = {
        format: 2,
        id: 'wf-parallel-model-check',
        name: '并行模型继承校验',
        limits: { parallel: 2, sendBack: 1, maxRounds: 4 },
        nodes: [
          { id: 'recon-queue', label: '队列扫描', kind: 'agent', mode: 'read-only' },
          { id: 'recon-fast', label: '快速核查', kind: 'agent', mode: 'read-only', model: 'qwen3.8-flash' },
          { id: 'merge', label: '汇总', kind: 'agent', mode: 'read-only' },
        ],
        edges: [
          { from: 'recon-queue', to: 'merge', kind: 'forward' },
          { from: 'recon-fast', to: 'merge', kind: 'forward' },
        ],
      }

      const engine = new WorkflowEngine({
        store,
        getAgents: () => strictAgents,
        getLlm: () => catalogLlm,
        // Intentionally NO agentDefaultModel to prove L2 sourceSessionId inheritance works!
        getSessionModel: (sid) =>
          sid === 'sess-main-1' ? extractModelSelectionFromSession(sourceSession) : undefined,
      })

      const run = await engine.startRun({
        definition: parallelDef,
        task: '并行对账',
        cwd: tmpDir,
        sourceSessionId: 'sess-main-1',
      })
      const finished = await engine.waitForIdle(run.id)
      assert.equal(finished.status, 'completed')
      assert.equal(createdAgentCalls.length, 3)

      const queueCall = createdAgentCalls.find((c) => c.sessionId.includes('recon-queue'))
      const fastCall = createdAgentCalls.find((c) => c.sessionId.includes('recon-fast'))
      const mergeCall = createdAgentCalls.find((c) => c.sessionId.includes('merge'))
      assert.deepEqual(queueCall.agentOptions, {
        provider: 'corp-gw',
        model: 'qwen4-35b',
        reasoningEffort: 'xhigh',
      })
      assert.deepEqual(fastCall.agentOptions, {
        provider: 'fast-gw',
        model: 'qwen3.8-flash',
      })
      assert.deepEqual(mergeCall.agentOptions, {
        provider: 'corp-gw',
        model: 'qwen4-35b',
        reasoningEffort: 'xhigh',
      })
      assert.equal(recordedModelEvents.length, 3, 'every step session must durably record model/selection in setup()')

      // Fail-Fast when ZERO models exist anywhere -> NEVER calls agents.create!
      let zeroCreateCalls = 0
      const zeroEngine = new WorkflowEngine({
        store: new WorkflowStore({ memoryOnly: true }),
        getAgents: () => ({
          async create() {
            zeroCreateCalls += 1
            throw new Error('should not be reached')
          },
        }),
        getLlm: () => ({ listProviders: () => [], listModels: async () => [] }),
      })
      const failRun = await zeroEngine.startRun({
        definition: {
          format: 2,
          id: 'wf-empty-model',
          name: '无模型测试',
          limits: { parallel: 1, sendBack: 1, maxRounds: 2 },
          nodes: [{ id: 'step1', label: '步骤1', kind: 'agent', mode: 'read-only' }],
          edges: [],
        },
        task: '测试无模型提示',
        cwd: tmpDir,
      })
      const failedDone = await zeroEngine.waitForIdle(failRun.id)
      assert.equal(failedDone.status, 'failed')
      assert.equal(zeroCreateCalls, 0, 'Fail-Fast must reject BEFORE calling ctx.agents.create')
      assert.ok(failedDone.error.includes('未检测到可用模型配置'))

      await engine.dispose()
      await zeroEngine.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('[Bug #4 & #5 P1] binds suggest_workflow unconditionally to exec.agent.id and enforces PATCH /suggestions/:id write-back & guards', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-wf-patch-sug-'))
    try {
      const store = new WorkflowStore({ storageDir: join(tmpDir, 'store') })
      const engine = new WorkflowEngine({
        store,
        customStepExecutor: async () => 'DONE',
      })
      const csrf = new WorkflowCsrfStore()
      const ownerPeer = { id: 'owner-patch-1', principal: { kind: 'owner' } }
      const handler = createWorkflowHttpHandler({
        store,
        engine,
        csrf,
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
        getTrustedRoots: () => [tmpDir],
      })

      // 1a. Fail-closed: `suggest_workflow` WITHOUT real `exec.agent` MUST be rejected (NEVER fallback to args.sessionId!)
      const tools = createWorkflowToolDefinitions({ store })
      const suggestTool = tools.find((t) => t.name === 'suggest_workflow')
      const revokeTool = tools.find((t) => t.name === 'revoke_workflow_suggestion')
      const noAgentSuggest = await suggestTool.execute(
        {
          workflowId: 'wf-bugfix',
          task: '试图伪造 sessionId',
          rationale: '测试无 caller 拒绝',
          sessionId: 'sess-spoofed',
        },
        {},
      )
      assert.equal(noAgentSuggest.ok, false)
      assert.equal(noAgentSuggest.error, 'CALLER_SESSION_REQUIRED')

      // 1b. suggest_workflow with real `exec.agent.id`: ignores hallucinated `args.sessionId`
      const toolRes = await suggestTool.execute(
        {
          workflowId: 'wf-bugfix',
          task: '修复账务对账超时',
          rationale: '需多步定位与修复',
          sessionId: 'current', // LLM hallucination!
        },
        { agent: { id: 'sess-real-88' } },
      )
      assert.equal(toolRes.ok, true)
      assert.equal(toolRes.sessionId, 'sess-real-88', 'exec.agent.id MUST override hallucinated args.sessionId')
      const sugId = toolRes.suggestionId
      const initialUpdatedAt = store.getSuggestion(sugId).updatedAt

      // 1c. Fail-closed: `revoke_workflow_suggestion` rejects missing caller AND cross-session suggestionId!
      const noAgentRevoke = await revokeTool.execute({ suggestionId: sugId }, {})
      assert.equal(noAgentRevoke.ok, false)
      assert.equal(noAgentRevoke.error, 'CALLER_SESSION_REQUIRED')

      const crossSessionRevoke = await revokeTool.execute(
        { suggestionId: sugId },
        { agent: { id: 'sess-other-99' } },
      )
      assert.equal(crossSessionRevoke.ok, false)
      assert.equal(crossSessionRevoke.error, 'CROSS_SESSION_FORBIDDEN')
      assert.equal(store.getSuggestion(sugId).status, 'pending', 'cross-session revoke MUST NOT mutate target suggestion')

      const invoke = async (opts) => {
        const ctx = createMockReqRes(opts)
        const p = handler(ctx.req, ctx.res)
        if (opts.method && opts.method !== 'GET') ctx.pushBody()
        await p
        return ctx.result()
      }

      // Obtain CSRF token
      const csrfRes = await invoke({
        method: 'GET',
        url: `${API_PREFIX_PATH}/csrf`,
        headers: { [WORKFLOW_CUSTOM_HEADER]: '1' },
      })
      const token = csrfRes.json.csrfToken

      // 2. PATCH /suggestions/:id without CSRF -> 403
      const noCsrf = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { title: '未授权修改' },
      })
      assert.equal(noCsrf.status, 403)

      // 3a. PATCH /suggestions/:id missing expectedUpdatedAt -> 400 MISSING_EXPECTED_VERSION
      const missingVersionPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { title: '缺版本号修改' },
      })
      assert.equal(missingVersionPatch.status, 400)
      assert.equal(missingVersionPatch.json.code, 'MISSING_EXPECTED_VERSION')

      // 3b. PATCH /suggestions/:id stale expectedUpdatedAt -> 409 SUGGESTION_VERSION_CONFLICT
      const staleVersionPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: {
          title: '旧草稿覆盖',
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        },
      })
      assert.equal(staleVersionPatch.status, 409)
      assert.equal(staleVersionPatch.json.code, 'SUGGESTION_VERSION_CONFLICT')

      // 3c. PATCH /suggestions/:id with invalid workflow (privilege escalation) -> 400
      const invalidPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: {
          expectedUpdatedAt: initialUpdatedAt,
          definition: {
            format: 2,
            id: 'wf-bad-patch',
            name: '非法工作流',
            limits: { parallel: 2, sendBack: 1, maxRounds: 4 },
            nodes: [{ id: 'n1', label: '提权节点', kind: 'agent', mode: 'full-access' }],
            edges: [],
          },
        },
      })
      assert.equal(invalidPatch.status, 400)
      assert.equal(invalidPatch.json.code, 'INVALID_WORKFLOW')

      // 4. Valid PATCH /suggestions/:id on `pending` suggestion with matching expectedUpdatedAt -> 200 & persisted!
      const updatedDef = {
        format: 2,
        id: 'wf-bugfix-edited',
        name: '微调后的缺陷修复流',
        limits: { parallel: 3, sendBack: 2, maxRounds: 8 },
        nodes: [
          { id: 'repro', label: '复现定位', kind: 'agent', mode: 'read-only' },
          { id: 'approval_gate', label: '人工审批门禁', kind: 'gate', mode: 'gate' },
          { id: 'fix', label: '隔离分支修复', kind: 'agent', mode: 'workspace-write', worktree: true },
        ],
        edges: [
          { from: 'repro', to: 'approval_gate', kind: 'forward' },
          { from: 'approval_gate', to: 'fix', kind: 'forward' },
        ],
      }
      const okPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: {
          expectedUpdatedAt: initialUpdatedAt,
          title: '微调后的缺陷修复流',
          task: '修复账务对账超时（补充回归测试）',
          definition: updatedDef,
        },
      })
      assert.equal(okPatch.status, 200)
      const patchedSug = okPatch.json.suggestion
      assert.equal(patchedSug.title, '微调后的缺陷修复流')
      assert.equal(patchedSug.definition.nodes.length, 3)
      assert.deepEqual(patchedSug.guardrails.gateNodes, ['人工审批门禁'])
      assert.deepEqual(patchedSug.guardrails.worktreeNodes, ['隔离分支修复'])

      // Replaying same old `initialUpdatedAt` after update -> 409 conflict (never overwrites newer version!)
      if (patchedSug.updatedAt !== initialUpdatedAt) {
        const replayStale = await invoke({
          method: 'PATCH',
          url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
          headers: {
            [WORKFLOW_CUSTOM_HEADER]: '1',
            [WORKFLOW_CSRF_HEADER]: token,
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/json',
          },
          body: { expectedUpdatedAt: initialUpdatedAt, title: '旧版本重放', definition: updatedDef },
        })
        assert.equal(replayStale.status, 409)
      }

      // Start the edited suggestion -> executes the UPDATED definition!
      const startEdited = await invoke({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/start`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sugId, cwd: tmpDir },
      })
      assert.equal(startEdited.status, 200)
      assert.equal(startEdited.json.run.definition.nodes.length, 3)

      // 5a. POST /suggestions/revoke AND POST /suggestions/:id/revoke on `started` or `starting` -> 409 Conflict!
      const revokeStarted = await invoke({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/revoke`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { suggestionId: sugId },
      })
      assert.equal(revokeStarted.status, 409)
      assert.equal(store.getSuggestion(sugId).status, 'started', 'started suggestion MUST remain started')

      const startingSug = buildWorkflowSuggestionRecord({
        sessionId: 'sess-real-88',
        title: '正在并发启动中的卡片',
        rationale: '测试并发撤回',
        task: '测试',
        definition: BUILTIN_WORKFLOW_TEMPLATES[0],
      })
      store.saveSuggestion({ ...startingSug, status: 'starting' })
      const revokeStarting = await invoke({
        method: 'POST',
        url: `${API_PREFIX_PATH}/suggestions/${startingSug.id}/revoke`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: {},
      })
      assert.equal(revokeStarting.status, 409)
      assert.equal(store.getSuggestion(startingSug.id).status, 'starting', 'starting suggestion MUST NOT be revoked mid-start')

      // 5b. PATCH on terminal `started` suggestion -> 409 SUGGESTION_NOT_PENDING
      const terminalPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${sugId}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { expectedUpdatedAt: patchedSug.updatedAt, title: '试图篡改已启动卡片', definition: updatedDef },
      })
      assert.equal(terminalPatch.status, 409)
      assert.equal(terminalPatch.json.code, 'SUGGESTION_NOT_PENDING')

      // 6. PATCH on `revoked` suggestion -> 409 SUGGESTION_NOT_PENDING
      const revokedSug = buildWorkflowSuggestionRecord({
        sessionId: 'sess-real-88',
        title: '已作废卡片',
        rationale: '测试',
        task: '测试',
        definition: BUILTIN_WORKFLOW_TEMPLATES[0],
      })
      store.saveSuggestion({ ...revokedSug, status: 'revoked' })
      const revokedPatch = await invoke({
        method: 'PATCH',
        url: `${API_PREFIX_PATH}/suggestions/${revokedSug.id}`,
        headers: {
          [WORKFLOW_CUSTOM_HEADER]: '1',
          [WORKFLOW_CSRF_HEADER]: token,
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: { expectedUpdatedAt: revokedSug.updatedAt, title: '试图篡改已作废卡片', definition: updatedDef },
      })
      assert.equal(revokedPatch.status, 409)

      await engine.dispose()
      csrf.dispose()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('v0.3.3: gracefully falls back to original cwd in non-Git directory for parallel worktree:true steps + {{git.diff}} + gate, while still failing on real Git errors', async () => {
    const { execFileSync } = await import('node:child_process')
    const { realpathSync, writeFileSync } = await import('node:fs')
    const { createGitWorkbenchService } = await import('../../git-workbench/src/git-service.ts')

    const waitUntil = async (getter, pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const val = getter()
        if (pred(val)) return val
        await new Promise((r) => setTimeout(r, 15))
      }
      return getter()
    }

    const nonGitWorkspace = mkdtempSync(join(tmpdir(), 'dsh-wf-nongit-ws-'))
    const storeDir = mkdtempSync(join(tmpdir(), 'dsh-wf-nongit-store-'))
    const realGitRepo = mkdtempSync(join(tmpdir(), 'dsh-wf-realgit-err-'))
    try {
      const store = new WorkflowStore({ storageDir: storeDir })
      const realGitSvc = createGitWorkbenchService({ probeGh: async () => false })
      const executedSteps = []

      const nonGitDef = {
        format: 2,
        id: 'wf-nongit-parallel',
        name: '非 Git 并行降级流',
        limits: { parallel: 2, sendBack: 2, maxRounds: 6 },
        nodes: [
          {
            id: 'code_a',
            label: '并行模块 A',
            kind: 'agent',
            mode: 'workspace-write',
            worktree: true,
            branch: 'wf/{{run.shortId}}/a',
            prompt: '实现模块 A：{{task}}',
          },
          {
            id: 'code_b',
            label: '并行模块 B',
            kind: 'agent',
            mode: 'workspace-write',
            worktree: true,
            branch: 'wf/{{run.shortId}}/b',
            prompt: '实现模块 B：{{task}}',
          },
          {
            id: 'summary',
            label: '汇总与 Diff 检查',
            kind: 'agent',
            mode: 'read-only',
            prompt: '检查变更：\n{{git.diff}}\nA={{code_a.summary}}\nB={{code_b.summary}}',
          },
          {
            id: 'gate',
            label: '最终人工确认',
            kind: 'gate',
            mode: 'gate',
          },
        ],
        edges: [
          { from: 'code_a', to: 'summary', kind: 'forward' },
          { from: 'code_b', to: 'summary', kind: 'forward' },
          { from: 'summary', to: 'gate', kind: 'forward' },
        ],
      }

      const engine = new WorkflowEngine({
        store,
        getGitWorkbench: () => realGitSvc,
        customStepExecutor: async ({ node, prompt, cwd }) => {
          executedSteps.push({ nodeId: node.id, cwd, prompt })
          return `[SUMMARY]${node.id} done[/SUMMARY]`
        },
      })

      const run = await engine.startRun({
        definition: nonGitDef,
        task: '完成非 Git 目录下的双模块改造',
        cwd: nonGitWorkspace,
      })

      // Wait until the workflow pauses at the final approval gate
      const waiting = await waitUntil(
        () => store.getRun(run.id),
        (r) => r && r.status === 'waiting_approval' && r.approvals.some((a) => a.status === 'pending'),
      )
      assert.equal(waiting.status, 'waiting_approval')
      assert.equal(waiting.error, undefined)

      // Approve the gate and wait for completion
      const pendingApproval = waiting.approvals.find((a) => a.status === 'pending')
      assert.ok(pendingApproval)
      await engine.resolveApproval(run.id, pendingApproval.id, { decision: 'approve', feedback: 'LGTM' })

      const completed = await waitUntil(
        () => store.getRun(run.id),
        (r) => r && r.status === 'completed',
      )
      assert.equal(completed.status, 'completed')
      assert.equal(completed.error, undefined)

      // All 4 nodes MUST be completed with ZERO "当前目录不是 Git 仓库" errors!
      for (const nodeId of ['code_a', 'code_b', 'summary', 'gate']) {
        assert.equal(completed.steps[nodeId]?.status, 'completed', `step ${nodeId} must complete cleanly`)
        assert.equal(completed.steps[nodeId]?.error, undefined)
      }

      // Both parallel worktree:true steps fell back to original cwd with structured worktreeFallbackReason + prompt reminder
      for (const wtId of ['code_a', 'code_b']) {
        assert.equal(completed.steps[wtId]?.worktreePath, undefined)
        assert.equal(completed.steps[wtId]?.worktreeFallbackReason, 'NOT_A_GIT_REPO')
        const execRec = executedSteps.find((e) => e.nodeId === wtId)
        assert.ok(execRec)
        assert.equal(realpathSync(execRec.cwd), realpathSync(nonGitWorkspace))
        assert.match(execRec.prompt, /不是 Git 仓库/, 'child step prompt must include non-Git scope reminder')
        assert.match(execRec.prompt, /职责范围/, 'child step prompt must remind parallel steps to avoid editing same files')
      }

      // Summary step using {{git.diff}} received friendly non-Git notice instead of crashing
      const summaryRec = executedSteps.find((e) => e.nodeId === 'summary')
      assert.ok(summaryRec)
      assert.match(summaryRec.prompt, /暂无 Git Diff/, '{{git.diff}} in non-Git dir must degrade gracefully')
      assert.ok(summaryRec.prompt.includes('code_a done'))
      assert.ok(summaryRec.prompt.includes('code_b done'))
      assert.equal(JSON.stringify(completed).includes('当前目录不是 Git 仓库'), false)

      await engine.dispose()

      // ── Counterexample: in a REAL Git repo, non-NOT_A_GIT_REPO createWorktree failures (e.g. EACCES) MUST fail & surface error! ──
      execFileSync('git', ['init', '-b', 'main'], { cwd: realGitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realGitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: realGitRepo, stdio: 'ignore' })
      writeFileSync(join(realGitRepo, 'README.md'), '# real git repo\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: realGitRepo, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: realGitRepo, stdio: 'ignore' })

      const failingGitSvc = {
        inspectHeadFast: (cwd) => realGitSvc.inspectHeadFast(cwd),
        createWorktree: async () => {
          const err = new Error('EACCES: permission denied creating worktree directory')
          err.code = 'EACCES'
          throw err
        },
      }
      const errEngine = new WorkflowEngine({
        store,
        getGitWorkbench: () => failingGitSvc,
        customStepExecutor: async () => '[SUMMARY]should not run[/SUMMARY]',
      })
      const singleWtDef = {
        format: 2,
        id: 'wf-realgit-eacces',
        name: '真实 Git 异常透传测试',
        limits: { parallel: 1, sendBack: 1, maxRounds: 3 },
        nodes: [
          { id: 'code', label: '编码', kind: 'agent', mode: 'workspace-write', worktree: true, prompt: '{{task}}' },
        ],
        edges: [],
      }
      const errRun = await errEngine.startRun({
        definition: singleWtDef,
        task: '测试真实 Git 错误不得吞错',
        cwd: realGitRepo,
      })
      const failedRun = await waitUntil(
        () => store.getRun(errRun.id),
        (r) => r && r.status === 'failed',
      )
      assert.equal(failedRun.status, 'failed')
      assert.equal(failedRun.steps.code?.status, 'failed')
      assert.equal(failedRun.steps.code?.worktreeFallbackReason, undefined, 'real Git error MUST NOT set NOT_A_GIT_REPO fallback')
      assert.match(failedRun.steps.code?.error ?? '', /EACCES|permission denied/i, 'real Git error MUST surface to caller')

      await errEngine.dispose()

      // ── Counterexample 2 (Codex edge case): `.git` exists but HEAD is unreadable/corrupt -> MUST NOT fall back to non-Git, MUST fail loudly! ──
      const { chmodSync } = await import('node:fs')
      const headPath = join(realGitRepo, '.git', 'HEAD')
      chmodSync(headPath, 0o000)
      try {
        const fastBroken = realGitSvc.inspectHeadFast(realGitRepo)
        assert.equal(fastBroken.isGitRepo, false)
        assert.equal(fastBroken.confirmedNotGitRepo, false, 'unreadable .git/HEAD MUST NOT set confirmedNotGitRepo=true')
        assert.ok(typeof fastBroken.error === 'string' && fastBroken.error.length > 0, 'unreadable .git/HEAD must report error')

        const brokenEngine = new WorkflowEngine({
          store,
          getGitWorkbench: () => realGitSvc,
          customStepExecutor: async () => '[SUMMARY]should not execute on broken .git[/SUMMARY]',
        })

        // 2a. worktree:true step MUST fail loudly instead of silently falling back to non-Git cwd
        const brokenWtRun = await brokenEngine.startRun({
          definition: singleWtDef,
          task: 'HEAD 不可读时不得误降级',
          cwd: realGitRepo,
        })
        const brokenWtResult = await waitUntil(
          () => store.getRun(brokenWtRun.id),
          (r) => r && r.status === 'failed',
        )
        assert.equal(brokenWtResult.status, 'failed')
        assert.equal(brokenWtResult.steps.code?.status, 'failed')
        assert.equal(
          brokenWtResult.steps.code?.worktreeFallbackReason,
          undefined,
          'unreadable .git/HEAD MUST NOT trigger NOT_A_GIT_REPO fallback',
        )
        assert.ok(brokenWtResult.steps.code?.error && brokenWtResult.steps.code.error.length > 0)

        // 2b. {{git.diff}} step MUST also surface the unreadable .git/HEAD error instead of swallowing it as non-Git
        const brokenDiffDef = {
          format: 2,
          id: 'wf-broken-head-diff',
          name: '损坏 HEAD Diff 检查',
          limits: { parallel: 1, sendBack: 1, maxRounds: 3 },
          nodes: [
            { id: 'review', label: '审查', kind: 'agent', mode: 'read-only', prompt: 'Diff: {{git.diff}}' },
          ],
          edges: [],
        }
        const brokenDiffRun = await brokenEngine.startRun({
          definition: brokenDiffDef,
          task: '检查损坏 HEAD 的 diff 报错',
          cwd: realGitRepo,
        })
        const brokenDiffResult = await waitUntil(
          () => store.getRun(brokenDiffRun.id),
          (r) => r && r.status === 'failed',
        )
        assert.equal(brokenDiffResult.status, 'failed')
        assert.equal(brokenDiffResult.steps.review?.status, 'failed')
        assert.ok(brokenDiffResult.steps.review?.error && brokenDiffResult.steps.review.error.length > 0)

        await brokenEngine.dispose()
      } finally {
        chmodSync(headPath, 0o644)
      }

      // ── Counterexample 3 (Codex commondir detail): linked-worktree `commondir` unreadable (0o000) or empty -> error / GIT_METADATA_UNREADABLE! ──
      const { readFileSync } = await import('node:fs')
      const wtDir = join(realGitRepo, '.agents', 'worktrees', 'wt-commondir-check')
      execFileSync('git', ['worktree', 'add', '-b', 'feat/commondir-check', wtDir, 'main'], {
        cwd: realGitRepo,
        stdio: 'ignore',
      })
      const commonDirPath = join(realGitRepo, '.git', 'worktrees', 'wt-commondir-check', 'commondir')
      const origCommonDirContent = readFileSync(commonDirPath, 'utf8')
      const brokenCommonEngine = new WorkflowEngine({
        store,
        getGitWorkbench: () => realGitSvc,
        customStepExecutor: async () => '[SUMMARY]should not run on broken commondir[/SUMMARY]',
      })
      try {
        // 3a. Unreadable commondir (0o000)
        chmodSync(commonDirPath, 0o000)
        const fastUnreadableCommon = realGitSvc.inspectHeadFast(wtDir)
        assert.equal(fastUnreadableCommon.isGitRepo, false)
        assert.equal(fastUnreadableCommon.confirmedNotGitRepo, false)
        assert.ok(typeof fastUnreadableCommon.error === 'string' && fastUnreadableCommon.error.length > 0)
        await assert.rejects(
          () => realGitSvc.status(wtDir),
          (err) => err && err.code === 'GIT_METADATA_UNREADABLE',
        )
        const runUnreadableCommon = await brokenCommonEngine.startRun({
          definition: singleWtDef,
          task: '不可读 commondir 必须报错',
          cwd: wtDir,
        })
        const failedUnreadableCommon = await waitUntil(
          () => store.getRun(runUnreadableCommon.id),
          (r) => r && r.status === 'failed',
        )
        assert.equal(failedUnreadableCommon.status, 'failed')
        assert.equal(failedUnreadableCommon.steps.code?.worktreeFallbackReason, undefined)
        assert.ok(failedUnreadableCommon.steps.code?.error)

        // 3b. Empty commondir content
        chmodSync(commonDirPath, 0o644)
        writeFileSync(commonDirPath, '   \n', 'utf8')
        const fastEmptyCommon = realGitSvc.inspectHeadFast(wtDir)
        assert.equal(fastEmptyCommon.isGitRepo, false)
        assert.equal(fastEmptyCommon.confirmedNotGitRepo, false)
        assert.match(fastEmptyCommon.error ?? '', /empty commondir/i)
        await assert.rejects(
          () => realGitSvc.status(wtDir),
          (err) => err && err.code === 'GIT_METADATA_UNREADABLE',
        )
        const runEmptyCommon = await brokenCommonEngine.startRun({
          definition: singleWtDef,
          task: '空 commondir 必须报错',
          cwd: wtDir,
        })
        const failedEmptyCommon = await waitUntil(
          () => store.getRun(runEmptyCommon.id),
          (r) => r && r.status === 'failed',
        )
        assert.equal(failedEmptyCommon.status, 'failed')
        assert.equal(failedEmptyCommon.steps.code?.worktreeFallbackReason, undefined)
        assert.match(failedEmptyCommon.steps.code?.error ?? '', /empty commondir/i)
      } finally {
        try { chmodSync(commonDirPath, 0o644) } catch { /* ignore */ }
        try { writeFileSync(commonDirPath, origCommonDirContent, 'utf8') } catch { /* ignore */ }
        await brokenCommonEngine.dispose()
      }
    } finally {
      rmSync(nonGitWorkspace, { recursive: true, force: true })
      rmSync(storeDir, { recursive: true, force: true })
      rmSync(realGitRepo, { recursive: true, force: true })
    }
  })
})

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  BUILTIN_WORKFLOW_TEMPLATES,
  computeWorkflowLayout,
  GRID_SNAP_PX,
  isValidWorkflowBranchName,
  parseWorkflowFromYaml,
  renderBranchTemplate,
  renderPromptTemplate,
  serializeWorkflowToYaml,
  validateWorkflowDefinition,
  WORKFLOW_DSL_FORMAT,
} from '../src/index.ts'

describe('@dsh-sora/dsh-workflow — 5-layer validator, YAML format:2 & deterministic layout', () => {
  it('validates all 4 built-in templates and round-trips cleanly through coordinate-free YAML', () => {
    assert.equal(BUILTIN_WORKFLOW_TEMPLATES.length, 4)
    const ids = BUILTIN_WORKFLOW_TEMPLATES.map((t) => t.id)
    assert.deepEqual(ids, ['wf-feature-delivery', 'wf-bugfix', 'wf-parallel-review', 'wf-blank'])

    for (const tpl of BUILTIN_WORKFLOW_TEMPLATES) {
      const res = validateWorkflowDefinition(tpl)
      assert.equal(res.ok, true, `builtin ${tpl.id} failed validation: ${JSON.stringify(res.issues)}`)
      assert.equal(res.topoOrder.length, tpl.nodes.length)

      const yaml = serializeWorkflowToYaml(res.normalized)
      assert.ok(yaml.startsWith('format: 2\n'), `YAML for ${tpl.id} must declare format: 2`)
      assert.equal(/^\s+[xy]:\s/m.test(yaml), false, `YAML for ${tpl.id} must contain zero pixel coordinates`)

      const parsed = parseWorkflowFromYaml(yaml)
      assert.equal(parsed.validation.ok, true, `re-parsed YAML for ${tpl.id} failed: ${JSON.stringify(parsed.validation.issues)}`)
      assert.equal(parsed.validation.normalized.id, tpl.id)
      assert.equal(parsed.validation.normalized.nodes.length, tpl.nodes.length)
      assert.equal(parsed.validation.normalized.edges.length, tpl.edges.length)
    }
  })

  it('Layer 1: rejects invalid format, duplicate node IDs, out-of-range limits, and unsafe branch names', () => {
    const badFormat = validateWorkflowDefinition({ format: 1, id: 'wf-1', name: 'A', nodes: [], edges: [] })
    assert.equal(badFormat.ok, false)
    assert.ok(badFormat.issues.some((i) => i.layer === 1 && i.code === 'INVALID_FORMAT'))

    const badLimitsAndDup = validateWorkflowDefinition({
      format: WORKFLOW_DSL_FORMAT,
      id: 'wf-dup',
      name: 'Dup Test',
      limits: { parallel: 5, sendBack: 0, maxRounds: 99 },
      nodes: [
        { id: 'step1', label: 'A', kind: 'agent', mode: 'read-only' },
        { id: 'step1', label: 'B', kind: 'agent', mode: 'workspace-write', worktree: true, branch: '../escape' },
      ],
      edges: [],
    })
    assert.equal(badLimitsAndDup.ok, false)
    assert.ok(badLimitsAndDup.issues.some((i) => i.code === 'INVALID_LIMITS'))
    assert.ok(badLimitsAndDup.issues.some((i) => i.code === 'DUPLICATE_NODE_ID'))
    assert.ok(badLimitsAndDup.issues.some((i) => i.code === 'INVALID_BRANCH_NAME'))

    // Branch name validator positive & negative cases
    assert.equal(isValidWorkflowBranchName('wf/{{run.shortId}}/code'), true)
    assert.equal(isValidWorkflowBranchName('feat/phase-2_workflow'), true)
    assert.equal(isValidWorkflowBranchName('../evil'), false)
    assert.equal(isValidWorkflowBranchName('-leading-dash'), false)
    assert.equal(isValidWorkflowBranchName('a..b'), false)
    assert.equal(isValidWorkflowBranchName('branch.lock'), false)
    assert.equal(isValidWorkflowBranchName('a@{b}'), false)
    assert.equal(isValidWorkflowBranchName('bad;rm -rf /'), false)
  })

  it('Layer 2: rejects unknown edge nodes, self-loops, and duplicate edges', () => {
    const res = validateWorkflowDefinition({
      format: 2,
      id: 'wf-l2',
      name: 'Layer 2',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'a', label: 'A', kind: 'agent', mode: 'read-only' },
        { id: 'b', label: 'B', kind: 'agent', mode: 'read-only' },
      ],
      edges: [
        { from: 'a', to: 'a', kind: 'forward' },
        { from: 'a', to: 'ghost', kind: 'forward' },
        { from: 'a', to: 'b', kind: 'forward' },
        { from: 'a', to: 'b', kind: 'forward' },
      ],
    })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some((i) => i.layer === 2 && i.code === 'SELF_LOOP_EDGE'))
    assert.ok(res.issues.some((i) => i.layer === 2 && i.code === 'UNKNOWN_EDGE_NODE'))
    assert.ok(res.issues.some((i) => i.layer === 2 && i.code === 'DUPLICATE_EDGE'))
  })

  it('Layer 3: rejects forward-edge cycles via Kahn topological sort', () => {
    const res = validateWorkflowDefinition({
      format: 2,
      id: 'wf-cycle',
      name: 'Cycle Test',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'a', label: 'A', kind: 'agent', mode: 'read-only' },
        { id: 'b', label: 'B', kind: 'agent', mode: 'read-only' },
        { id: 'c', label: 'C', kind: 'agent', mode: 'read-only' },
      ],
      edges: [
        { from: 'a', to: 'b', kind: 'forward' },
        { from: 'b', to: 'c', kind: 'forward' },
        { from: 'c', to: 'a', kind: 'forward' },
      ],
    })
    assert.equal(res.ok, false)
    assert.ok(res.issues.some((i) => i.layer === 3 && i.code === 'FORWARD_CYCLE'))
  })

  it('Layer 4: enforces send-back limit (1..5) and strict forward topological upstream reachability', () => {
    const missingLimit = validateWorkflowDefinition({
      format: 2,
      id: 'wf-sb1',
      name: 'Missing Limit',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'code', label: 'Code', kind: 'agent', mode: 'workspace-write' },
        { id: 'review', label: 'Review', kind: 'agent', mode: 'read-only' },
      ],
      edges: [
        { from: 'code', to: 'review', kind: 'forward' },
        { from: 'review', to: 'code', kind: 'send-back' },
      ],
    })
    assert.equal(missingLimit.ok, false)
    assert.ok(missingLimit.issues.some((i) => i.layer === 4 && i.code === 'MISSING_SEND_BACK_LIMIT'))

    const lateralSendBack = validateWorkflowDefinition({
      format: 2,
      id: 'wf-sb2',
      name: 'Lateral SendBack',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'root', label: 'Root', kind: 'agent', mode: 'read-only' },
        { id: 'left', label: 'Left', kind: 'agent', mode: 'read-only' },
        { id: 'right', label: 'Right', kind: 'agent', mode: 'read-only' },
      ],
      edges: [
        { from: 'root', to: 'left', kind: 'forward' },
        { from: 'root', to: 'right', kind: 'forward' },
        { from: 'left', to: 'right', kind: 'send-back', limit: 2 },
      ],
    })
    assert.equal(lateralSendBack.ok, false)
    assert.ok(lateralSendBack.issues.some((i) => i.layer === 4 && i.code === 'SEND_BACK_NOT_UPSTREAM'))

    const tooHighLimit = validateWorkflowDefinition({
      format: 2,
      id: 'wf-sb3',
      name: 'Limit Too High',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'a', label: 'A', kind: 'agent', mode: 'read-only' },
        { id: 'b', label: 'B', kind: 'agent', mode: 'read-only' },
      ],
      edges: [
        { from: 'a', to: 'b', kind: 'forward' },
        { from: 'b', to: 'a', kind: 'send-back', limit: 6 },
      ],
    })
    assert.equal(tooHighLimit.ok, false)
    assert.ok(tooHighLimit.issues.some((i) => i.layer === 4 && i.code === 'INVALID_SEND_BACK_LIMIT'))
  })

  it('Layer 5: blocks privilege escalation and worktree:true on read-only or gate nodes', () => {
    const escalated = validateWorkflowDefinition({
      format: 2,
      id: 'wf-priv',
      name: 'Privilege Check',
      limits: { parallel: 2, sendBack: 2, maxRounds: 10 },
      nodes: [
        { id: 'a', label: 'Escalate', kind: 'agent', mode: 'full-access' },
        { id: 'b', label: 'ReadWithWt', kind: 'agent', mode: 'read-only', worktree: true },
        { id: 'g', label: 'GateWithWt', kind: 'gate', mode: 'gate', worktree: true },
      ],
      edges: [],
    })
    assert.equal(escalated.ok, false)
    assert.ok(escalated.issues.some((i) => i.layer === 5 && i.code === 'PRIVILEGE_ESCALATION'))
    assert.equal(
      escalated.issues.filter((i) => i.layer === 5 && i.code === 'FORBIDDEN_WORKTREE_ON_NON_WRITE').length,
      2,
    )
  })

  it('computes deterministic 6px-snapped topological layout and strips stray x/y in YAML import', () => {
    const feature = BUILTIN_WORKFLOW_TEMPLATES[0]
    const l1 = computeWorkflowLayout(feature)
    const l2 = computeWorkflowLayout(feature)
    assert.deepEqual(l1, l2, 'layout must be 100% deterministic')

    for (const pos of l1.nodes) {
      assert.equal(pos.x % GRID_SNAP_PX, 0, 'x must snap to 6px grid')
      assert.equal(pos.y % GRID_SNAP_PX, 0, 'y must snap to 6px grid')
    }
    assert.ok(l1.nodeMap.research.x < l1.nodeMap.plan_gate.x)
    assert.ok(l1.nodeMap.plan_gate.x < l1.nodeMap.implement.x)
    assert.ok(l1.nodeMap.implement.x < l1.nodeMap.security_review.x)
    assert.ok(l1.edges.some((e) => e.edge.kind === 'send-back' && e.path.startsWith('M ')))

    // YAML import ignores any stray x/y coordinates
    const yamlWithCoords = `${serializeWorkflowToYaml(BUILTIN_WORKFLOW_TEMPLATES[3]).replace('mode: read-only', 'mode: read-only\n    x: 999\n    y: 888')}`
    const parsed = parseWorkflowFromYaml(yamlWithCoords)
    assert.equal(parsed.validation.ok, true)
    assert.equal('x' in parsed.validation.normalized.nodes[0], false)

    // Template interpolation is single-pass (never re-evaluating substituted text)
    const rendered = renderPromptTemplate('Task: {{task}} | Prev: {{a.summary}}', {
      task: 'Keep {{a.summary}} literal',
      'a.summary': 'DONE',
    })
    assert.equal(rendered, 'Task: Keep {{a.summary}} literal | Prev: DONE')
    assert.equal(renderBranchTemplate('wf/{{run.shortId}}/{{step.id}}', { runId: 'wfrun_12345678', stepId: 'implement' }), 'wf/12345678/implement')
  })
})

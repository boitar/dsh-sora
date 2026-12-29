/**
 * 5-layer deterministic workflow DSL validator (`format: 2`, zero coordinates).
 *
 * Layer 1: Structural, field, length, unique ID, limits & branch name validation.
 * Layer 2: Edge endpoint existence, self-loop prohibition & duplicate edge check.
 * Layer 3: Forward-edge subgraph Kahn topological acyclicity check.
 * Layer 4: Send-back edge strict upstream reachability & `1 <= limit <= 5` bounds.
 * Layer 5: Privilege non-escalation guardrail (forbid `full-access` / elevated
 *          modes; forbid `worktree: true` on `gate` or `read-only` nodes).
 *
 * Strictly zero `node:*` imports (browser + Node 24 safe).
 *
 * @module @dsh-sora/dsh-workflow/validator
 */

import {
  DEFAULT_MAX_ROUNDS,
  DEFAULT_PARALLEL_LIMIT,
  DEFAULT_SEND_BACK_LIMIT,
  edgeStableKey,
  MAX_BRANCH_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_ID_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_MAX_ROUNDS,
  MAX_PARALLEL_LIMIT,
  MAX_PROMPT_LENGTH,
  MAX_SEND_BACK_LIMIT,
  MAX_WORKFLOW_EDGES,
  MAX_WORKFLOW_NODES,
  MIN_MAX_ROUNDS,
  MIN_PARALLEL_LIMIT,
  MIN_SEND_BACK_LIMIT,
  WORKFLOW_DSL_FORMAT,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowEdgeKind,
  type WorkflowLimits,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeMode,
  type WorkflowValidationIssue,
  type WorkflowValidationResult,
} from './schema.ts'

const SAFE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/
const ALLOWED_NODE_KINDS = new Set<WorkflowNodeKind>(['agent', 'gate'])
const ALLOWED_NODE_MODES = new Set<WorkflowNodeMode>(['read-only', 'workspace-write', 'approval', 'gate'])
const ALLOWED_EDGE_KINDS = new Set<WorkflowEdgeKind>(['forward', 'send-back'])

const FORBIDDEN_PRIVILEGE_MODES = new Set([
  'full-access',
  'full_access',
  'fullaccess',
  'bypass',
  'bypass-approvals',
  'danger-full-access',
  'unrestricted',
  'root',
  'admin',
  'yolo',
  'elevated',
])

const BRANCH_FORBIDDEN_CHARS_RE = /[\s~^:?*[\]\\'"`$|;&<>()!#{}]/

/**
 * Validate a git branch name or branch template (allowing safe `{{...}}` tokens
 * like `{{run.shortId}}` or `{{step.id}}` which are replaced with `x` before checking).
 */
export function isValidWorkflowBranchName(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_BRANCH_LENGTH) return false

  // Replace valid template placeholders with safe literal characters first
  const substituted = trimmed.replace(/\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g, 'tok')
  if (substituted.includes('{') || substituted.includes('}')) return false
  if (substituted.startsWith('-') || substituted.startsWith('/') || substituted.endsWith('/')) return false
  if (substituted.startsWith('.') || substituted.endsWith('.')) return false
  if (substituted.includes('..') || substituted.includes('@{') || substituted.includes('//')) return false
  if (substituted.endsWith('.lock') || substituted.includes('.lock/')) return false
  if (substituted === '@') return false
  if (BRANCH_FORBIDDEN_CHARS_RE.test(substituted)) return false

  for (let i = 0; i < substituted.length; i += 1) {
    const code = substituted.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }

  const segments = substituted.split('/')
  for (const seg of segments) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock')) {
      return false
    }
  }
  return true
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/**
 * Compute forward-edge ancestors for every node via reverse BFS on forward edges.
 * Returns a map `nodeId -> Set<ancestorNodeId>` (strict ancestors, excluding self).
 */
export function computeForwardAncestors(
  nodeIds: readonly string[],
  forwardEdges: readonly WorkflowEdge[],
): Map<string, Set<string>> {
  const parents = new Map<string, string[]>()
  for (const id of nodeIds) parents.set(id, [])
  for (const edge of forwardEdges) {
    const list = parents.get(edge.to)
    if (list) list.push(edge.from)
  }

  const ancestors = new Map<string, Set<string>>()
  for (const id of nodeIds) {
    const seen = new Set<string>()
    const queue = [...(parents.get(id) ?? [])]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (seen.has(cur)) continue
      seen.add(cur)
      for (const p of parents.get(cur) ?? []) {
        if (!seen.has(p)) queue.push(p)
      }
    }
    ancestors.set(id, seen)
  }
  return ancestors
}

/**
 * Compute forward-reachable downstream closure starting from `startNodeId`
 * (including `startNodeId` itself). Used when resetting nodes during send-back.
 */
export function computeForwardDownstreamClosure(
  def: Pick<WorkflowDefinition, 'nodes' | 'edges'>,
  startNodeId: string,
): Set<string> {
  const adj = new Map<string, string[]>()
  for (const n of def.nodes) adj.set(n.id, [])
  for (const e of def.edges) {
    if (e.kind !== 'forward') continue
    adj.get(e.from)?.push(e.to)
  }
  const visited = new Set<string>()
  if (!adj.has(startNodeId)) return visited
  const queue = [startNodeId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (visited.has(cur)) continue
    visited.add(cur)
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return visited
}

/**
 * Run all 5 deterministic validation layers on an untrusted workflow payload.
 * Returns `{ ok: true, topoOrder, normalized }` when clean, or `{ ok: false, issues }`
 * with machine-readable error codes for both UI diagnostics and LLM self-healing.
 */
export function validateWorkflowDefinition(raw: unknown): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = []

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push({
      layer: 1,
      code: 'INVALID_FORMAT',
      message: 'Workflow definition must be a JSON object with format: 2.',
    })
    return { ok: false, issues, topoOrder: [] }
  }

  const obj = raw as Record<string, unknown>

  // ── Layer 1: Structure, fields, lengths, ID uniqueness, limits & branch names ─
  if (obj.format !== WORKFLOW_DSL_FORMAT) {
    issues.push({
      layer: 1,
      code: 'INVALID_FORMAT',
      path: 'format',
      message: `Workflow format must be ${WORKFLOW_DSL_FORMAT}.`,
    })
  }

  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!id || id.length > MAX_ID_LENGTH || !SAFE_ID_RE.test(id)) {
    issues.push({
      layer: 1,
      code: 'INVALID_WORKFLOW_ID',
      path: 'id',
      message: `Workflow id must match ${SAFE_ID_RE.source} (1..${MAX_ID_LENGTH} chars).`,
    })
  }

  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name || name.length > MAX_LABEL_LENGTH) {
    issues.push({
      layer: 1,
      code: 'INVALID_WORKFLOW_NAME',
      path: 'name',
      message: `Workflow name must be a non-empty string (<= ${MAX_LABEL_LENGTH} chars).`,
    })
  }

  let description: string | undefined
  if (obj.description !== undefined) {
    if (typeof obj.description !== 'string' || obj.description.trim().length > MAX_DESCRIPTION_LENGTH) {
      issues.push({
        layer: 1,
        code: 'INVALID_DESCRIPTION',
        path: 'description',
        message: `Workflow description must be a string <= ${MAX_DESCRIPTION_LENGTH} chars.`,
      })
    } else if (obj.description.trim().length > 0) {
      description = obj.description.trim()
    }
  }

  const rawLimits = (obj.limits && typeof obj.limits === 'object' && !Array.isArray(obj.limits))
    ? (obj.limits as Record<string, unknown>)
    : undefined
  const parallel = rawLimits?.parallel === undefined ? DEFAULT_PARALLEL_LIMIT : rawLimits.parallel
  const sendBack = rawLimits?.sendBack === undefined ? DEFAULT_SEND_BACK_LIMIT : rawLimits.sendBack
  const maxRounds = rawLimits?.maxRounds === undefined ? DEFAULT_MAX_ROUNDS : rawLimits.maxRounds

  if (!isIntegerInRange(parallel, MIN_PARALLEL_LIMIT, MAX_PARALLEL_LIMIT)) {
    issues.push({
      layer: 1,
      code: 'INVALID_LIMITS',
      path: 'limits.parallel',
      message: `limits.parallel must be an integer between ${MIN_PARALLEL_LIMIT} and ${MAX_PARALLEL_LIMIT}.`,
    })
  }
  if (!isIntegerInRange(sendBack, MIN_SEND_BACK_LIMIT, MAX_SEND_BACK_LIMIT)) {
    issues.push({
      layer: 1,
      code: 'INVALID_LIMITS',
      path: 'limits.sendBack',
      message: `limits.sendBack must be an integer between ${MIN_SEND_BACK_LIMIT} and ${MAX_SEND_BACK_LIMIT}.`,
    })
  }
  if (!isIntegerInRange(maxRounds, MIN_MAX_ROUNDS, MAX_MAX_ROUNDS)) {
    issues.push({
      layer: 1,
      code: 'INVALID_LIMITS',
      path: 'limits.maxRounds',
      message: `limits.maxRounds must be an integer between ${MIN_MAX_ROUNDS} and ${MAX_MAX_ROUNDS}.`,
    })
  }

  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : null
  if (!rawNodes || rawNodes.length === 0) {
    issues.push({
      layer: 1,
      code: 'EMPTY_NODES',
      path: 'nodes',
      message: 'Workflow must declare at least 1 node.',
    })
  } else if (rawNodes.length > MAX_WORKFLOW_NODES) {
    issues.push({
      layer: 1,
      code: 'TOO_MANY_NODES',
      path: 'nodes',
      message: `Workflow supports at most ${MAX_WORKFLOW_NODES} nodes.`,
    })
  }

  const rawEdges = obj.edges === undefined ? [] : Array.isArray(obj.edges) ? obj.edges : null
  if (!rawEdges) {
    issues.push({
      layer: 1,
      code: 'INVALID_EDGE',
      path: 'edges',
      message: 'Workflow edges must be an array.',
    })
  } else if (rawEdges.length > MAX_WORKFLOW_EDGES) {
    issues.push({
      layer: 1,
      code: 'TOO_MANY_EDGES',
      path: 'edges',
      message: `Workflow supports at most ${MAX_WORKFLOW_EDGES} edges.`,
    })
  }

  const seenNodeIds = new Set<string>()
  const normalizedNodes: WorkflowNode[] = []

  if (rawNodes) {
    rawNodes.forEach((item, idx) => {
      const basePath = `nodes[${idx}]`
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE',
          path: basePath,
          message: `Node at index ${idx} must be an object.`,
        })
        return
      }
      const n = item as Record<string, unknown>
      const nodeId = typeof n.id === 'string' ? n.id.trim() : ''
      if (!nodeId || nodeId.length > MAX_ID_LENGTH || !SAFE_ID_RE.test(nodeId)) {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE_ID',
          path: `${basePath}.id`,
          message: `Node id '${String(n.id ?? '')}' must match ${SAFE_ID_RE.source}.`,
        })
      } else if (seenNodeIds.has(nodeId)) {
        issues.push({
          layer: 1,
          code: 'DUPLICATE_NODE_ID',
          path: `${basePath}.id`,
          nodeId,
          message: `Duplicate node id '${nodeId}'.`,
        })
      } else {
        seenNodeIds.add(nodeId)
      }

      const label = typeof n.label === 'string' ? n.label.trim() : ''
      if (!label || label.length > MAX_LABEL_LENGTH) {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE_LABEL',
          path: `${basePath}.label`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' label must be 1..${MAX_LABEL_LENGTH} chars.`,
        })
      }

      const rawKind = typeof n.kind === 'string' ? n.kind.trim() : ''
      const kindValid = ALLOWED_NODE_KINDS.has(rawKind as WorkflowNodeKind)
      if (!kindValid) {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE_KIND',
          path: `${basePath}.kind`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' kind must be 'agent' or 'gate'.`,
        })
      }

      const rawMode = typeof n.mode === 'string' ? n.mode.trim() : ''
      const loweredMode = rawMode.toLowerCase()
      // Layer 5 privilege non-escalation check (runs eagerly for precise error code)
      if (FORBIDDEN_PRIVILEGE_MODES.has(loweredMode)) {
        issues.push({
          layer: 5,
          code: 'PRIVILEGE_ESCALATION',
          path: `${basePath}.mode`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' mode '${rawMode}' is forbidden by privilege non-escalation guardrail.`,
        })
      } else if (!ALLOWED_NODE_MODES.has(rawMode as WorkflowNodeMode)) {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE_MODE',
          path: `${basePath}.mode`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' mode '${rawMode}' must be one of read-only, workspace-write, approval, gate.`,
        })
      } else if (kindValid) {
        if (rawKind === 'gate' && rawMode !== 'gate' && rawMode !== 'approval') {
          issues.push({
            layer: 5,
            code: 'INVALID_GATE_MODE',
            path: `${basePath}.mode`,
            nodeId: nodeId || undefined,
            message: `Gate node '${nodeId || idx}' must use mode 'gate' or 'approval', got '${rawMode}'.`,
          })
        }
        if (rawKind === 'agent' && rawMode === 'gate') {
          issues.push({
            layer: 5,
            code: 'INVALID_AGENT_MODE',
            path: `${basePath}.mode`,
            nodeId: nodeId || undefined,
            message: `Agent node '${nodeId || idx}' cannot use mode 'gate'.`,
          })
        }
      }

      const worktree = n.worktree === true
      if (n.worktree !== undefined && typeof n.worktree !== 'boolean') {
        issues.push({
          layer: 1,
          code: 'INVALID_NODE',
          path: `${basePath}.worktree`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' worktree must be boolean.`,
        })
      }

      // Layer 5: gate & read-only nodes MUST NEVER enable worktree: true
      if (worktree && (rawKind === 'gate' || rawMode === 'read-only' || rawMode === 'gate')) {
        issues.push({
          layer: 5,
          code: 'FORBIDDEN_WORKTREE_ON_NON_WRITE',
          path: `${basePath}.worktree`,
          nodeId: nodeId || undefined,
          message: `Node '${nodeId || idx}' (${rawKind}/${rawMode}) must not enable worktree: true.`,
        })
      }

      let branch: string | undefined
      if (n.branch !== undefined && n.branch !== '') {
        if (typeof n.branch !== 'string' || !isValidWorkflowBranchName(n.branch)) {
          issues.push({
            layer: 1,
            code: 'INVALID_BRANCH_NAME',
            path: `${basePath}.branch`,
            nodeId: nodeId || undefined,
            message: `Node '${nodeId || idx}' has invalid branch name '${String(n.branch)}'.`,
          })
        } else {
          branch = n.branch.trim()
        }
      }

      let prompt: string | undefined
      if (n.prompt !== undefined) {
        if (typeof n.prompt !== 'string' || n.prompt.length > MAX_PROMPT_LENGTH) {
          issues.push({
            layer: 1,
            code: 'INVALID_PROMPT',
            path: `${basePath}.prompt`,
            nodeId: nodeId || undefined,
            message: `Node '${nodeId || idx}' prompt must be a string <= ${MAX_PROMPT_LENGTH} chars.`,
          })
        } else if (n.prompt.trim().length > 0) {
          prompt = n.prompt
        }
      }

      const role = typeof n.role === 'string' && n.role.trim() ? n.role.trim().slice(0, 64) : undefined
      const provider =
        typeof n.provider === 'string' && n.provider.trim() ? n.provider.trim().slice(0, 128) : undefined
      const model = typeof n.model === 'string' && n.model.trim() ? n.model.trim().slice(0, 128) : undefined

      if (nodeId && label && kindValid && ALLOWED_NODE_MODES.has(rawMode as WorkflowNodeMode)) {
        normalizedNodes.push({
          id: nodeId,
          label,
          kind: rawKind as WorkflowNodeKind,
          ...(role ? { role } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          mode: rawMode as WorkflowNodeMode,
          ...(worktree ? { worktree: true } : {}),
          ...(branch ? { branch } : {}),
          ...(prompt ? { prompt } : {}),
        })
      }
    })
  }

  // ── Layer 2: Edge endpoint existence, no self-loops, no duplicates ──────────
  const normalizedEdges: WorkflowEdge[] = []
  const seenEdgeKeys = new Set<string>()
  const forwardEdges: WorkflowEdge[] = []
  const sendBackEdges: Array<{ readonly edge: WorkflowEdge; readonly idx: number }> = []

  if (rawEdges) {
    rawEdges.forEach((item, idx) => {
      const basePath = `edges[${idx}]`
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        issues.push({
          layer: 2,
          code: 'INVALID_EDGE',
          path: basePath,
          message: `Edge at index ${idx} must be an object.`,
        })
        return
      }
      const e = item as Record<string, unknown>
      const from = typeof e.from === 'string' ? e.from.trim() : ''
      const to = typeof e.to === 'string' ? e.to.trim() : ''
      const rawKind = typeof e.kind === 'string' ? e.kind.trim() : 'forward'
      const edgeKindValid = ALLOWED_EDGE_KINDS.has(rawKind as WorkflowEdgeKind)

      if (!edgeKindValid) {
        issues.push({
          layer: 2,
          code: 'INVALID_EDGE_KIND',
          path: `${basePath}.kind`,
          message: `Edge at index ${idx} kind must be 'forward' or 'send-back'.`,
        })
        return
      }

      const kind = rawKind as WorkflowEdgeKind
      if (!from || !seenNodeIds.has(from)) {
        issues.push({
          layer: 2,
          code: 'UNKNOWN_EDGE_NODE',
          path: `${basePath}.from`,
          message: `Edge at index ${idx} references unknown source node '${from}'.`,
        })
      }
      if (!to || !seenNodeIds.has(to)) {
        issues.push({
          layer: 2,
          code: 'UNKNOWN_EDGE_NODE',
          path: `${basePath}.to`,
          message: `Edge at index ${idx} references unknown target node '${to}'.`,
        })
      }
      if (from && to && from === to) {
        issues.push({
          layer: 2,
          code: 'SELF_LOOP_EDGE',
          path: basePath,
          nodeId: from,
          message: `Self-loop edge on node '${from}' is forbidden.`,
        })
        return
      }

      if (!from || !to || !seenNodeIds.has(from) || !seenNodeIds.has(to)) {
        return
      }

      const key = edgeStableKey({ from, to, kind })
      if (seenEdgeKeys.has(key)) {
        issues.push({
          layer: 2,
          code: 'DUPLICATE_EDGE',
          path: basePath,
          edgeKey: key,
          message: `Duplicate edge '${key}'.`,
        })
        return
      }
      seenEdgeKeys.add(key)

      let limit: number | undefined
      if (kind === 'send-back') {
        if (e.limit === undefined || e.limit === null) {
          issues.push({
            layer: 4,
            code: 'MISSING_SEND_BACK_LIMIT',
            path: `${basePath}.limit`,
            edgeKey: key,
            message: `Send-back edge '${from} -> ${to}' must specify integer limit (${MIN_SEND_BACK_LIMIT}..${MAX_SEND_BACK_LIMIT}).`,
          })
        } else if (!isIntegerInRange(e.limit, MIN_SEND_BACK_LIMIT, MAX_SEND_BACK_LIMIT)) {
          issues.push({
            layer: 4,
            code: 'INVALID_SEND_BACK_LIMIT',
            path: `${basePath}.limit`,
            edgeKey: key,
            message: `Send-back edge '${from} -> ${to}' limit must be an integer in ${MIN_SEND_BACK_LIMIT}..${MAX_SEND_BACK_LIMIT}.`,
          })
        } else {
          limit = e.limit
        }
      }

      const edgeLabel =
        typeof e.label === 'string' && e.label.trim()
          ? e.label.trim().slice(0, MAX_LABEL_LENGTH)
          : undefined
      const edgeId =
        typeof e.id === 'string' && e.id.trim() && SAFE_ID_RE.test(e.id.trim())
          ? e.id.trim()
          : undefined

      const normalizedEdge: WorkflowEdge = {
        ...(edgeId ? { id: edgeId } : {}),
        from,
        to,
        kind,
        ...(edgeLabel ? { label: edgeLabel } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }
      normalizedEdges.push(normalizedEdge)
      if (kind === 'forward') {
        forwardEdges.push(normalizedEdge)
      } else {
        sendBackEdges.push({ edge: normalizedEdge, idx })
      }
    })
  }

  // ── Layer 3: Forward-edge subgraph Kahn topological acyclicity check ────────
  const nodeIds = normalizedNodes.map((n) => n.id)
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const nid of nodeIds) {
    inDegree.set(nid, 0)
    adj.set(nid, [])
  }
  for (const edge of forwardEdges) {
    adj.get(edge.from)?.push(edge.to)
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
  }

  // Stable order: process nodes in declaration order when in-degree hits 0
  const queue: string[] = []
  for (const nid of nodeIds) {
    if ((inDegree.get(nid) ?? 0) === 0) queue.push(nid)
  }
  const topoOrder: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()!
    topoOrder.push(cur)
    for (const next of adj.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, deg)
      if (deg === 0) queue.push(next)
    }
  }

  const hasForwardCycle = nodeIds.length > 0 && topoOrder.length !== nodeIds.length
  if (hasForwardCycle) {
    const visitedSet = new Set(topoOrder)
    const cycleNodes = nodeIds.filter((nid) => !visitedSet.has(nid))
    issues.push({
      layer: 3,
      code: 'FORWARD_CYCLE',
      path: 'edges',
      message: `Forward edges contain a cycle involving node(s): ${cycleNodes.join(', ')}. Use kind: 'send-back' with a limit for controlled revision loops.`,
    })
  }

  // ── Layer 4: Send-back edges MUST target a strict forward-edge ancestor ─────
  if (!hasForwardCycle && sendBackEdges.length > 0) {
    const ancestors = computeForwardAncestors(nodeIds, forwardEdges)
    for (const { edge, idx } of sendBackEdges) {
      const fromAncestors = ancestors.get(edge.from)
      if (!fromAncestors || !fromAncestors.has(edge.to)) {
        issues.push({
          layer: 4,
          code: 'SEND_BACK_NOT_UPSTREAM',
          path: `edges[${idx}]`,
          edgeKey: edgeStableKey(edge),
          message: `Send-back edge '${edge.from} -> ${edge.to}' must target a forward topological upstream ancestor of '${edge.from}'.`,
        })
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      topoOrder: hasForwardCycle ? [] : topoOrder,
    }
  }

  const limits: WorkflowLimits = {
    parallel: parallel as number,
    sendBack: sendBack as number,
    maxRounds: maxRounds as number,
  }

  const normalized: WorkflowDefinition = {
    format: WORKFLOW_DSL_FORMAT,
    id,
    name,
    ...(description ? { description } : {}),
    ...(obj.builtin === true ? { builtin: true } : {}),
    ...(typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? { updatedAt: obj.updatedAt.trim() } : {}),
    limits,
    nodes: normalizedNodes,
    edges: normalizedEdges,
  }

  return {
    ok: true,
    issues: [],
    topoOrder,
    normalized,
  }
}

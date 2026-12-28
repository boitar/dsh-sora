/**
 * Pure deterministic topological auto-layout for `@dsh-sora/dsh-workflow`.
 *
 * Computes layer depths strictly from `kind: 'forward'` edges, assigns
 * 6px-grid-snapped `(x, y)` coordinates, and routes clean SVG cubic Bezier
 * paths for both `forward` edges and elevated amber dashed `send-back` edges.
 * Never depends on model-generated coordinates.
 *
 * Strictly zero `node:*` imports (browser + Node 24 safe).
 *
 * @module @dsh-sora/dsh-workflow/layout
 */

import { edgeStableKey, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from './schema.ts'

export const GRID_SNAP_PX = 6
export const DEFAULT_NODE_WIDTH = 204
export const DEFAULT_NODE_HEIGHT = 78
export const DEFAULT_COL_GAP = 72
export const DEFAULT_ROW_GAP = 36
export const DEFAULT_PADDING_X = 48
export const DEFAULT_PADDING_Y = 54

export interface LayoutNodePosition {
  readonly id: string
  readonly node: WorkflowNode
  readonly layer: number
  readonly rank: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface LayoutEdgeGeometry {
  readonly key: string
  readonly edge: WorkflowEdge
  readonly path: string
  readonly labelX: number
  readonly labelY: number
}

export interface WorkflowLayoutResult {
  readonly width: number
  readonly height: number
  readonly nodes: readonly LayoutNodePosition[]
  readonly nodeMap: Readonly<Record<string, LayoutNodePosition>>
  readonly edges: readonly LayoutEdgeGeometry[]
}

export interface WorkflowLayoutOptions {
  readonly nodeWidth?: number
  readonly nodeHeight?: number
  readonly colGap?: number
  readonly rowGap?: number
  readonly paddingX?: number
  readonly paddingY?: number
  readonly overrides?: Readonly<Record<string, { readonly x: number; readonly y: number }>>
}

export function snapToGrid(value: number, step: number = GRID_SNAP_PX): number {
  return Math.round(value / step) * step
}

/**
 * Compute deterministic left-to-right topological layout purely from forward edges.
 * Optional `overrides` let interactive canvas drag adjust individual node coordinates
 * while keeping edges dynamically routed.
 */
export function computeWorkflowLayout(
  def: Pick<WorkflowDefinition, 'nodes' | 'edges'>,
  options: WorkflowLayoutOptions = {},
): WorkflowLayoutResult {
  const nodeWidth = options.nodeWidth ?? DEFAULT_NODE_WIDTH
  const nodeHeight = options.nodeHeight ?? DEFAULT_NODE_HEIGHT
  const colGap = options.colGap ?? DEFAULT_COL_GAP
  const rowGap = options.rowGap ?? DEFAULT_ROW_GAP
  const paddingX = options.paddingX ?? DEFAULT_PADDING_X
  const paddingY = options.paddingY ?? DEFAULT_PADDING_Y

  const nodeIds = def.nodes.map((n) => n.id)
  const nodeById = new Map<string, WorkflowNode>()
  const indexById = new Map<string, number>()
  def.nodes.forEach((n, idx) => {
    nodeById.set(n.id, n)
    indexById.set(n.id, idx)
  })

  const forwardEdges = def.edges.filter(
    (e) => e.kind === 'forward' && nodeById.has(e.from) && nodeById.has(e.to) && e.from !== e.to,
  )

  const inDegree = new Map<string, number>()
  const outAdj = new Map<string, string[]>()
  for (const id of nodeIds) {
    inDegree.set(id, 0)
    outAdj.set(id, [])
  }
  for (const e of forwardEdges) {
    outAdj.get(e.from)!.push(e.to)
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1)
  }

  // Kahn topological pass + longest-path layering
  const layerOf = new Map<string, number>()
  const queue: string[] = []
  for (const id of nodeIds) {
    layerOf.set(id, 0)
    if ((inDegree.get(id) ?? 0) === 0) queue.push(id)
  }

  const visited = new Set<string>()
  while (queue.length > 0) {
    const cur = queue.shift()!
    visited.add(cur)
    const curLayer = layerOf.get(cur) ?? 0
    for (const next of outAdj.get(cur) ?? []) {
      const candidate = curLayer + 1
      if (candidate > (layerOf.get(next) ?? 0)) {
        layerOf.set(next, candidate)
      }
      const nextDeg = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, nextDeg)
      if (nextDeg === 0) queue.push(next)
    }
  }

  // Fallback for any disconnected/cyclic nodes during in-progress editing
  for (const id of nodeIds) {
    if (!visited.has(id)) {
      layerOf.set(id, layerOf.get(id) ?? 0)
    }
  }

  // Group nodes by layer preserving deterministic declaration order
  const layers = new Map<number, WorkflowNode[]>()
  let maxLayer = 0
  for (const node of def.nodes) {
    const l = layerOf.get(node.id) ?? 0
    if (l > maxLayer) maxLayer = l
    const bucket = layers.get(l) ?? []
    bucket.push(node)
    layers.set(l, bucket)
  }

  let maxStackCount = 1
  for (const bucket of layers.values()) {
    bucket.sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0))
    if (bucket.length > maxStackCount) maxStackCount = bucket.length
  }

  const sendBackCount = def.edges.filter((e) => e.kind === 'send-back').length
  const topArchMargin = sendBackCount > 0 ? Math.min(96, 42 + sendBackCount * 22) : 0
  const maxColHeight = maxStackCount * nodeHeight + Math.max(0, maxStackCount - 1) * rowGap

  const positioned: LayoutNodePosition[] = []
  const nodeMap: Record<string, LayoutNodePosition> = {}

  for (let l = 0; l <= maxLayer; l += 1) {
    const bucket = layers.get(l) ?? []
    const colHeight = bucket.length * nodeHeight + Math.max(0, bucket.length - 1) * rowGap
    const startY = paddingY + topArchMargin + Math.floor((maxColHeight - colHeight) / 2)
    bucket.forEach((node, rank) => {
      const autoX = snapToGrid(paddingX + l * (nodeWidth + colGap))
      const autoY = snapToGrid(startY + rank * (nodeHeight + rowGap))
      const override = options.overrides?.[node.id]
      const x = override ? snapToGrid(override.x) : autoX
      const y = override ? snapToGrid(override.y) : autoY
      const pos: LayoutNodePosition = {
        id: node.id,
        node,
        layer: l,
        rank,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
      }
      positioned.push(pos)
      nodeMap[node.id] = pos
    })
  }

  // Route edges cleanly: forward edges left->right cubic Bezier; send-back edges arched above
  let sendBackLane = 0
  const edgeGeometries: LayoutEdgeGeometry[] = []
  let maxX = paddingX * 2 + nodeWidth
  let maxY = paddingY * 2 + topArchMargin + maxColHeight

  for (const pos of positioned) {
    maxX = Math.max(maxX, pos.x + pos.width + paddingX)
    maxY = Math.max(maxY, pos.y + pos.height + paddingY)
  }

  for (const edge of def.edges) {
    const src = nodeMap[edge.from]
    const dst = nodeMap[edge.to]
    if (!src || !dst) continue
    const key = edgeStableKey(edge)

    if (edge.kind === 'forward') {
      const sx = src.x + src.width
      const sy = src.y + Math.round(src.height / 2)
      const tx = dst.x
      const ty = dst.y + Math.round(dst.height / 2)
      const dx = Math.max(42, Math.abs(tx - sx) * 0.45)
      const path = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`
      const labelX = Math.round((sx + tx) / 2)
      const labelY = Math.round((sy + ty) / 2) - 8
      edgeGeometries.push({ key, edge, path, labelX, labelY })
    } else {
      sendBackLane += 1
      const sx = src.x + Math.round(src.width * 0.5)
      const sy = src.y
      const tx = dst.x + Math.round(dst.width * 0.5)
      const ty = dst.y
      const minTop = Math.min(sy, ty)
      const archLift = 34 + sendBackLane * 24
      const cy = Math.max(16, minTop - archLift)
      const path = `M ${sx} ${sy} C ${sx} ${cy}, ${tx} ${cy}, ${tx} ${ty}`
      const labelX = Math.round((sx + tx) / 2)
      // Midpoint of cubic Bezier at t=0.5: 0.125*y0 + 0.375*cy + 0.375*cy + 0.125*y3
      const labelY = Math.round(0.125 * sy + 0.75 * cy + 0.125 * ty) - 4
      edgeGeometries.push({ key, edge, path, labelX, labelY })
    }
  }

  return {
    width: Math.max(360, snapToGrid(maxX)),
    height: Math.max(220, snapToGrid(maxY)),
    nodes: positioned,
    nodeMap,
    edges: edgeGeometries,
  }
}

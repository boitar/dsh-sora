/**
 * Pure interactive dot-grid SVG workflow canvas + compact inline SVG preview
 * for `@dsh-sora/dsh-workflow`.
 *
 * Zero ReactFlow / Mermaid / external graph libraries.
 * Supports:
 * - 6px grid-snapped node dragging.
 * - Port-to-port edge dragging: dragging to a forward-edge upstream ancestor
 *   automatically creates a dashed amber `send-back` edge (`limit: 2`, `≤2` pill).
 * - Clicking any edge to inspect/adjust `limit` (1..5) or delete.
 * - Runtime overlay showing live step statuses, `usedCount/limit` badges, and
 *   clickable Worktree tags that focus the right-side Git Workbench.
 *
 * Strictly zero `node:*` imports, zero bare text literals (all via `locales.ts`).
 *
 * @module @dsh-sora/dsh-workflow/client/svg-canvas
 */

import {
  computeWorkflowLayout,
  GRID_SNAP_PX,
  snapToGrid,
  type LayoutEdgeGeometry,
  type LayoutNodePosition,
} from '../layout.ts'
import {
  edgeStableKey,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowRun,
  type WorkflowStepStatus,
} from '../schema.ts'
import { computeForwardAncestors } from '../validator.ts'
import { t, type SupportedLocale, type WorkflowLocaleKey } from './locales.ts'

export interface ReactHooksLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
}

export interface NodeCoordOverride {
  readonly x: number
  readonly y: number
}

export interface InteractiveCanvasProps {
  readonly React: ReactHooksLike
  readonly locale: SupportedLocale
  readonly definition: WorkflowDefinition
  readonly mode: 'edit' | 'run'
  readonly run?: WorkflowRun | null
  readonly selectedNodeId: string | null
  readonly selectedEdgeKey: string | null
  readonly coordOverrides: Readonly<Record<string, NodeCoordOverride>>
  readonly onSelectNode: (nodeId: string | null) => void
  readonly onSelectEdge: (edgeKey: string | null) => void
  readonly onMoveNode: (nodeId: string, pos: NodeCoordOverride) => void
  readonly onCreateEdge: (edge: WorkflowEdge) => void
  readonly onFocusWorktree?: (cwd: string) => void
}

function statusStrokeColor(status: WorkflowStepStatus | undefined): string {
  switch (status) {
    case 'running':
      return '#2563eb'
    case 'waiting_approval':
      return '#d97706'
    case 'paused_interrupted':
      return '#b45309'
    case 'completed':
      return '#16a34a'
    case 'failed':
    case 'aborted':
      return '#dc2626'
    case 'queued':
      return '#64748b'
    default:
      return 'var(--border, rgba(24, 24, 27, 0.24))'
  }
}

function statusLabelKey(status: WorkflowStepStatus): WorkflowLocaleKey {
  switch (status) {
    case 'queued':
      return 'status.queued'
    case 'running':
      return 'status.running'
    case 'waiting_approval':
      return 'status.waiting_approval'
    case 'paused_interrupted':
      return 'status.paused_interrupted'
    case 'completed':
      return 'status.completed'
    case 'failed':
      return 'status.failed'
    case 'aborted':
      return 'status.aborted'
    default:
      return 'status.pending'
  }
}

function modeLabelKey(mode: string): WorkflowLocaleKey {
  if (mode === 'workspace-write') return 'node.mode.workspace-write'
  if (mode === 'approval') return 'node.mode.approval'
  if (mode === 'gate') return 'node.mode.gate'
  return 'node.mode.read-only'
}

/**
 * Determine whether connecting `fromId -> toId` should automatically become a
 * controlled `send-back` edge (`toId` is a forward topological ancestor of `fromId`).
 */
export function resolveDraggedEdgeKind(
  def: Pick<WorkflowDefinition, 'nodes' | 'edges'>,
  fromId: string,
  toId: string,
): 'forward' | 'send-back' {
  const forwardEdges = def.edges.filter((e) => e.kind === 'forward')
  const ancestors = computeForwardAncestors(
    def.nodes.map((n) => n.id),
    forwardEdges,
  )
  return ancestors.get(fromId)?.has(toId) ? 'send-back' : 'forward'
}

export function renderInteractiveWorkflowCanvas(props: InteractiveCanvasProps): unknown {
  const { React, locale, definition, mode, run } = props
  const h = React.createElement

  const [draggingNode, setDraggingNode] = React.useState<{
    readonly nodeId: string
    readonly startClientX: number
    readonly startClientY: number
    readonly originX: number
    readonly originY: number
  } | null>(null)

  const [connecting, setConnecting] = React.useState<{
    readonly fromId: string
    readonly fromX: number
    readonly fromY: number
    readonly curX: number
    readonly curY: number
  } | null>(null)

  const svgRef = React.useRef<SVGSVGElement | null>(null)

  const layout = React.useMemo(
    () =>
      computeWorkflowLayout(definition, {
        overrides: mode === 'edit' ? props.coordOverrides : undefined,
      }),
    [definition, mode, props.coordOverrides],
  )

  const toSvgCoords = (clientX: number, clientY: number): { readonly x: number; readonly y: number } => {
    const svg = svgRef.current
    if (!svg) return { x: clientX, y: clientY }
    const rect = svg.getBoundingClientRect()
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    }
  }

  const handleSvgPointerMove = (ev: { clientX: number; clientY: number }): void => {
    if (draggingNode && mode === 'edit') {
      const dx = ev.clientX - draggingNode.startClientX
      const dy = ev.clientY - draggingNode.startClientY
      const nx = Math.max(12, snapToGrid(draggingNode.originX + dx, GRID_SNAP_PX))
      const ny = Math.max(18, snapToGrid(draggingNode.originY + dy, GRID_SNAP_PX))
      props.onMoveNode(draggingNode.nodeId, { x: nx, y: ny })
      return
    }
    if (connecting && mode === 'edit') {
      const pt = toSvgCoords(ev.clientX, ev.clientY)
      setConnecting({ ...connecting, curX: pt.x, curY: pt.y })
    }
  }

  const handleSvgPointerUp = (): void => {
    if (draggingNode) setDraggingNode(null)
    if (connecting) setConnecting(null)
  }

  const completeConnection = (targetId: string): void => {
    if (!connecting || mode !== 'edit') return
    const fromId = connecting.fromId
    setConnecting(null)
    if (fromId === targetId) return
    const kind = resolveDraggedEdgeKind(definition, fromId, targetId)
    props.onCreateEdge(
      kind === 'send-back'
        ? { from: fromId, to: targetId, kind: 'send-back', limit: definition.limits.sendBack }
        : { from: fromId, to: targetId, kind: 'forward' },
    )
  }

  if (definition.nodes.length === 0) {
    return h('div', { className: 'dsh-wf-canvas-hint' }, t(locale, 'canvas.empty'))
  }

  const renderEdge = (eg: LayoutEdgeGeometry): unknown => {
    const isSendBack = eg.edge.kind === 'send-back'
    const selected = props.selectedEdgeKey === eg.key
    const usedCount = run?.edgeUsage?.[eg.key] ?? 0
    const limit = eg.edge.limit ?? definition.limits.sendBack
    const stroke = isSendBack
      ? '#d97706'
      : selected
        ? '#2563eb'
        : 'var(--fg, #52525b)'

    const pillText = isSendBack
      ? mode === 'run' && usedCount > 0
        ? t(locale, 'canvas.sendBackUsedBadge', { used: usedCount, limit })
        : t(locale, 'canvas.sendBackBadge', { limit })
      : eg.edge.label || ''

    return h(
      'g',
      {
        key: eg.key,
        className: 'dsh-wf-edge-hit',
        'data-edge-key': eg.key,
        'data-edge-kind': eg.edge.kind,
        onClick: (ev: { stopPropagation(): void }) => {
          ev.stopPropagation()
          props.onSelectNode(null)
          props.onSelectEdge(eg.key)
        },
      },
      // Wide invisible hit path for easy clicking
      h('path', {
        d: eg.path,
        fill: 'none',
        stroke: 'transparent',
        strokeWidth: 14,
      }),
      h('path', {
        d: eg.path,
        fill: 'none',
        stroke,
        strokeWidth: selected ? 2.5 : isSendBack ? 2 : 1.75,
        strokeDasharray: isSendBack ? '6 4' : undefined,
        markerEnd: isSendBack ? 'url(#dsh-wf-arrow-amber)' : 'url(#dsh-wf-arrow-ink)',
        opacity: isSendBack ? 0.95 : 0.72,
      }),
      pillText
        ? h(
            'g',
            { transform: `translate(${eg.labelX}, ${eg.labelY})` },
            h('rect', {
              x: -30,
              y: -10,
              width: 60,
              height: 18,
              rx: 9,
              fill: isSendBack ? '#fffbeb' : 'var(--bg, #ffffff)',
              stroke: isSendBack ? '#d97706' : 'var(--border, rgba(24,24,27,0.2))',
              strokeWidth: 1,
            }),
            h(
              'text',
              {
                x: 0,
                y: 3,
                textAnchor: 'middle',
                fontSize: 10,
                fontWeight: 600,
                fill: isSendBack ? '#b45309' : 'var(--fg, #18181b)',
              },
              pillText,
            ),
          )
        : null,
    )
  }

  const renderNode = (pos: LayoutNodePosition): unknown => {
    const node = pos.node
    const step = run?.steps?.[node.id]
    const selected = props.selectedNodeId === node.id
    const isGate = node.kind === 'gate'
    const borderColor = selected
      ? '#2563eb'
      : mode === 'run' && step
        ? statusStrokeColor(step.status)
        : isGate
          ? '#b45309'
          : 'var(--border, rgba(24, 24, 27, 0.22))'

    const badgeText =
      mode === 'run' && step
        ? t(locale, statusLabelKey(step.status))
        : t(locale, modeLabelKey(node.mode))

    const hasNonGitFallback =
      mode === 'run' && !step?.worktreePath && step?.worktreeFallbackReason === 'NOT_A_GIT_REPO'
    const hasWorktree = !hasNonGitFallback && Boolean(step?.worktreePath || node.worktree)

    return h(
      'g',
      {
        key: node.id,
        className: 'dsh-wf-node-card',
        'data-node-id': node.id,
        transform: `translate(${pos.x}, ${pos.y})`,
        onClick: (ev: { stopPropagation(): void }) => {
          ev.stopPropagation()
          props.onSelectEdge(null)
          props.onSelectNode(node.id)
        },
        onPointerDown: (ev: { clientX: number; clientY: number; stopPropagation(): void }) => {
          if (mode !== 'edit') return
          ev.stopPropagation()
          setDraggingNode({
            nodeId: node.id,
            startClientX: ev.clientX,
            startClientY: ev.clientY,
            originX: pos.x,
            originY: pos.y,
          })
        },
        onPointerUp: (ev: { stopPropagation(): void }) => {
          if (connecting && connecting.fromId !== node.id) {
            ev.stopPropagation()
            completeConnection(node.id)
          }
        },
      },
      // Card surface
      h('rect', {
        x: 0,
        y: 0,
        width: pos.width,
        height: pos.height,
        rx: isGate ? 14 : 9,
        fill: 'var(--surface, var(--bg, #ffffff))',
        stroke: borderColor,
        strokeWidth: selected ? 2.2 : isGate ? 1.8 : 1.3,
        strokeDasharray: isGate ? '4 2' : undefined,
      }),
      // Top kind/role row
      h(
        'text',
        {
          x: 12,
          y: 20,
          fontSize: 10,
          fontWeight: 600,
          fill: isGate ? '#b45309' : 'var(--fg, #52525b)',
          opacity: 0.78,
        },
        node.role ? `${t(locale, isGate ? 'node.kind.gate' : 'node.kind.agent')} · ${node.role}` : t(locale, isGate ? 'node.kind.gate' : 'node.kind.agent'),
      ),
      // Main title
      h(
        'text',
        {
          x: 12,
          y: 41,
          fontSize: 13,
          fontWeight: 600,
          fill: 'var(--fg, #18181b)',
        },
        node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label,
      ),
      // Bottom mode / runtime status badge
      h(
        'text',
        {
          x: 12,
          y: 63,
          fontSize: 10.5,
          fill: mode === 'run' && step ? statusStrokeColor(step.status) : 'var(--fg, #52525b)',
          opacity: 0.88,
        },
        badgeText,
      ),
      // Worktree badge (clickable in run mode to focus Git Workbench rightbar!)
      hasWorktree
        ? h(
            'g',
            {
              transform: `translate(${pos.width - 78}, 50)`,
              style: { cursor: step?.worktreePath && props.onFocusWorktree ? 'pointer' : 'default' },
              onClick: (ev: { stopPropagation(): void }) => {
                if (step?.worktreePath && props.onFocusWorktree) {
                  ev.stopPropagation()
                  props.onFocusWorktree(step.worktreePath)
                }
              },
            },
            h('title', null, t(locale, 'canvas.focusGitTitle')),
            h('rect', {
              x: 0,
              y: 0,
              width: 68,
              height: 18,
              rx: 9,
              fill: 'rgba(37, 99, 235, 0.1)',
              stroke: 'rgba(37, 99, 235, 0.4)',
              strokeWidth: 1,
            }),
            h(
              'text',
              {
                x: 34,
                y: 12,
                textAnchor: 'middle',
                fontSize: 9.5,
                fontWeight: 600,
                fill: '#1d4ed8',
              },
              t(locale, 'canvas.worktreeBadge'),
            ),
          )
        : hasNonGitFallback
          ? h(
              'g',
              {
                transform: `translate(${pos.width - 78}, 50)`,
                'data-node-worktree-fallback': node.id,
              },
              h('title', null, t(locale, 'canvas.worktreeFallbackTitle')),
              h('rect', {
                x: 0,
                y: 0,
                width: 68,
                height: 18,
                rx: 9,
                fill: 'rgba(113, 113, 122, 0.12)',
                stroke: 'rgba(113, 113, 122, 0.35)',
                strokeWidth: 1,
              }),
              h(
                'text',
                {
                  x: 34,
                  y: 12,
                  textAnchor: 'middle',
                  fontSize: 9,
                  fontWeight: 600,
                  fill: 'var(--fg, #52525b)',
                },
                t(locale, 'canvas.worktreeFallbackBadge'),
              ),
            )
          : null,
      // Input port (left)
      mode === 'edit'
        ? h(
            'circle',
            {
              cx: 0,
              cy: Math.round(pos.height / 2),
              r: 5,
              fill: 'var(--bg, #ffffff)',
              stroke: 'var(--fg, #52525b)',
              strokeWidth: 1.5,
              'data-port-in': node.id,
              onPointerUp: (ev: { stopPropagation(): void }) => {
                ev.stopPropagation()
                completeConnection(node.id)
              },
            },
            h('title', null, t(locale, 'canvas.portIn')),
          )
        : null,
      // Output port (right) — drag to connect!
      mode === 'edit'
        ? h(
            'circle',
            {
              cx: pos.width,
              cy: Math.round(pos.height / 2),
              r: 5.5,
              fill: '#2563eb',
              stroke: 'var(--bg, #ffffff)',
              strokeWidth: 1.5,
              style: { cursor: 'crosshair' },
              'data-port-out': node.id,
              onPointerDown: (ev: { clientX: number; clientY: number; stopPropagation(): void }) => {
                ev.stopPropagation()
                const sx = pos.x + pos.width
                const sy = pos.y + Math.round(pos.height / 2)
                setConnecting({ fromId: node.id, fromX: sx, fromY: sy, curX: sx, curY: sy })
              },
            },
            h('title', null, t(locale, 'canvas.portOut')),
          )
        : null,
    )
  }

  return h(
    'svg',
    {
      ref: svgRef,
      className: 'dsh-wf-svg',
      width: layout.width,
      height: layout.height,
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      onPointerMove: handleSvgPointerMove,
      onPointerUp: handleSvgPointerUp,
      onClick: () => {
        props.onSelectNode(null)
        props.onSelectEdge(null)
      },
    },
    h(
      'defs',
      null,
      h(
        'marker',
        {
          id: 'dsh-wf-arrow-ink',
          viewBox: '0 0 10 10',
          refX: 8,
          refY: 5,
          markerWidth: 6,
          markerHeight: 6,
          orient: 'auto-start-reverse',
        },
        h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--fg, #52525b)' }),
      ),
      h(
        'marker',
        {
          id: 'dsh-wf-arrow-amber',
          viewBox: '0 0 10 10',
          refX: 8,
          refY: 5,
          markerWidth: 6,
          markerHeight: 6,
          orient: 'auto-start-reverse',
        },
        h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#d97706' }),
      ),
    ),
    ...layout.edges.map(renderEdge),
    connecting
      ? h('path', {
          d: `M ${connecting.fromX} ${connecting.fromY} L ${connecting.curX} ${connecting.curY}`,
          fill: 'none',
          stroke: '#2563eb',
          strokeWidth: 2,
          strokeDasharray: '4 3',
        })
      : null,
    ...layout.nodes.map(renderNode),
  )
}

/**
 * Compact deterministic SVG diagram embedded inside Kettu-style chat suggestion
 * cards and inline session run progress cards. Supports clickable Worktree nodes.
 */
export function renderCompactWorkflowSvg(params: {
  readonly React: ReactHooksLike
  readonly locale: SupportedLocale
  readonly definition: WorkflowDefinition
  readonly run?: WorkflowRun | null
  readonly onFocusWorktree?: (cwd: string) => void
}): unknown {
  const { React, locale, definition, run, onFocusWorktree } = params
  const h = React.createElement
  const layout = computeWorkflowLayout(definition, {
    nodeWidth: 136,
    nodeHeight: 48,
    colGap: 40,
    rowGap: 20,
    paddingX: 18,
    paddingY: 22,
  })

  return h(
    'svg',
    {
      width: layout.width,
      height: layout.height,
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      style: { display: 'block', maxWidth: '100%', height: 'auto' },
      'data-compact-workflow-svg': definition.id,
    },
    h(
      'defs',
      null,
      h(
        'marker',
        { id: 'dsh-wf-c-ink', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto' },
        h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--fg, #52525b)' }),
      ),
      h(
        'marker',
        { id: 'dsh-wf-c-amber', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto' },
        h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: '#d97706' }),
      ),
    ),
    ...layout.edges.map((eg) => {
      const isBack = eg.edge.kind === 'send-back'
      const limit = eg.edge.limit ?? definition.limits.sendBack
      const used = run?.edgeUsage?.[eg.key] ?? 0
      return h(
        'g',
        { key: eg.key, 'data-edge-kind': eg.edge.kind },
        h('path', {
          d: eg.path,
          fill: 'none',
          stroke: isBack ? '#d97706' : 'var(--fg, #71717a)',
          strokeWidth: isBack ? 1.6 : 1.3,
          strokeDasharray: isBack ? '5 3' : undefined,
          markerEnd: isBack ? 'url(#dsh-wf-c-amber)' : 'url(#dsh-wf-c-ink)',
        }),
        isBack
          ? h(
              'text',
              {
                x: eg.labelX,
                y: eg.labelY,
                textAnchor: 'middle',
                fontSize: 9.5,
                fontWeight: 600,
                fill: '#b45309',
              },
              used > 0
                ? t(locale, 'canvas.sendBackUsedBadge', { used, limit })
                : t(locale, 'canvas.sendBackBadge', { limit }),
            )
          : null,
      )
    }),
    ...layout.nodes.map((pos) => {
      const step = run?.steps?.[pos.id]
      const isGate = pos.node.kind === 'gate'
      const clickableWt = Boolean(step?.worktreePath && onFocusWorktree)
      return h(
        'g',
        {
          key: pos.id,
          transform: `translate(${pos.x}, ${pos.y})`,
          style: { cursor: clickableWt ? 'pointer' : 'default' },
          onClick: () => {
            if (step?.worktreePath && onFocusWorktree) {
              onFocusWorktree(step.worktreePath)
            }
          },
        },
        h('rect', {
          x: 0,
          y: 0,
          width: pos.width,
          height: pos.height,
          rx: isGate ? 10 : 7,
          fill: 'var(--surface, var(--bg, #ffffff))',
          stroke: step ? statusStrokeColor(step.status) : isGate ? '#b45309' : 'var(--border, rgba(24,24,27,0.22))',
          strokeWidth: step?.status === 'running' || step?.status === 'waiting_approval' ? 2 : 1.2,
          strokeDasharray: isGate ? '3 2' : undefined,
        }),
        h(
          'text',
          { x: 9, y: 20, fontSize: 11, fontWeight: 600, fill: 'var(--fg, #18181b)' },
          pos.node.label.length > 12 ? `${pos.node.label.slice(0, 11)}…` : pos.node.label,
        ),
        h(
          'text',
          {
            x: 9,
            y: 37,
            fontSize: 9.5,
            fill: step ? statusStrokeColor(step.status) : 'var(--fg, #71717a)',
            opacity: 0.85,
          },
          step
            ? t(locale, statusLabelKey(step.status))
            : pos.node.worktree
              ? t(locale, 'canvas.worktreeBadge')
              : t(locale, modeLabelKey(pos.node.mode)),
        ),
      )
    }),
  )
}

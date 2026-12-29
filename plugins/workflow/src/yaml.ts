/**
 * Zero-dependency declarative YAML (`format: 2`, zero pixel coordinates)
 * serializer and parser for `@dsh-sora/dsh-workflow`.
 *
 * Strictly zero `node:*` imports (works identically in Node 24 & browser UI).
 *
 * @module @dsh-sora/dsh-workflow/yaml
 */

import {
  DEFAULT_MAX_ROUNDS,
  DEFAULT_PARALLEL_LIMIT,
  DEFAULT_SEND_BACK_LIMIT,
  WORKFLOW_DSL_FORMAT,
  WorkflowError,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowLimits,
  type WorkflowNode,
} from './schema.ts'
import { validateWorkflowDefinition } from './validator.ts'

function needsQuoting(val: string): boolean {
  if (val.length === 0) return true
  if (/^\s|\s$/.test(val)) return true
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(val)) return true
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return true
  if (/[:#[\]{}&*!|>'"%@`,?]/.test(val)) return true
  if (val.startsWith('-') || val.startsWith('?')) return true
  return false
}

function formatScalar(val: string): string {
  if (!needsQuoting(val)) return val
  return JSON.stringify(val)
}

function pushMultilineField(lines: string[], indent: string, key: string, value: string): void {
  const normalized = value.replace(/\r\n/g, '\n').trimEnd()
  if (!normalized.includes('\n') && normalized.length <= 88) {
    lines.push(`${indent}${key}: ${formatScalar(normalized)}`)
    return
  }
  lines.push(`${indent}${key}: |`)
  for (const line of normalized.split('\n')) {
    lines.push(line.length > 0 ? `${indent}  ${line}` : '')
  }
}

/**
 * Serialize a WorkflowDefinition into clean, coordinate-free declarative YAML (`format: 2`).
 */
export function serializeWorkflowToYaml(def: WorkflowDefinition): string {
  const lines: string[] = []
  lines.push(`format: ${WORKFLOW_DSL_FORMAT}`)
  lines.push(`id: ${formatScalar(def.id)}`)
  lines.push(`name: ${formatScalar(def.name)}`)
  if (def.description && def.description.trim().length > 0) {
    pushMultilineField(lines, '', 'description', def.description.trim())
  }
  lines.push('limits:')
  lines.push(`  parallel: ${def.limits.parallel}`)
  lines.push(`  sendBack: ${def.limits.sendBack}`)
  lines.push(`  maxRounds: ${def.limits.maxRounds}`)
  lines.push('nodes:')
  for (const node of def.nodes) {
    lines.push(`  - id: ${formatScalar(node.id)}`)
    lines.push(`    label: ${formatScalar(node.label)}`)
    lines.push(`    kind: ${node.kind}`)
    if (node.role) lines.push(`    role: ${formatScalar(node.role)}`)
    if (node.provider) lines.push(`    provider: ${formatScalar(node.provider)}`)
    if (node.model) lines.push(`    model: ${formatScalar(node.model)}`)
    lines.push(`    mode: ${node.mode}`)
    if (node.worktree) lines.push('    worktree: true')
    if (node.branch) lines.push(`    branch: ${formatScalar(node.branch)}`)
    if (node.prompt) pushMultilineField(lines, '    ', 'prompt', node.prompt)
  }
  if (def.edges.length === 0) {
    lines.push('edges: []')
  } else {
    lines.push('edges:')
    for (const edge of def.edges) {
      lines.push(`  - from: ${formatScalar(edge.from)}`)
      lines.push(`    to: ${formatScalar(edge.to)}`)
      lines.push(`    kind: ${edge.kind}`)
      if (edge.label) lines.push(`    label: ${formatScalar(edge.label)}`)
      if (edge.kind === 'send-back' && edge.limit !== undefined) {
        lines.push(`    limit: ${edge.limit}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}

function parseScalarValue(raw: string): string | number | boolean | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string
      } catch {
        return trimmed.slice(1, -1)
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  // Strip trailing inline comments outside quotes (` # ...`)
  const hashIdx = trimmed.indexOf(' #')
  return hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed
}

function splitKeyValue(text: string): { readonly key: string; readonly rest: string } | null {
  const idx = text.indexOf(':')
  if (idx <= 0) return null
  const key = text.slice(0, idx).trim()
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key)) return null
  const rest = text.slice(idx + 1).trim()
  return { key, rest }
}

/**
 * Parse declarative YAML (`format: 2`) into a raw object and validate it through
 * all 5 deterministic validation layers. Coordinate fields (`x`, `y`) are ignored.
 */
export function parseWorkflowFromYaml(yamlText: string): {
  readonly raw: Record<string, unknown>
  readonly validation: ReturnType<typeof validateWorkflowDefinition>
} {
  if (typeof yamlText !== 'string' || yamlText.trim().length === 0) {
    throw new WorkflowError('EMPTY_YAML', 'YAML content is empty.', 400)
  }
  if (yamlText.length > 256 * 1024) {
    throw new WorkflowError('YAML_TOO_LARGE', 'YAML content exceeds 256 KiB.', 413)
  }

  // Also accept valid JSON pasted into the YAML/JSON editor
  const trimmedAll = yamlText.trim()
  if (trimmedAll.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmedAll) as Record<string, unknown>
      return { raw: parsed, validation: validateWorkflowDefinition(parsed) }
    } catch {
      throw new WorkflowError('INVALID_JSON', 'Invalid JSON workflow payload.', 400)
    }
  }

  const lines = yamlText.replace(/\r\n/g, '\n').split('\n')
  const root: Record<string, unknown> = {
    limits: {
      parallel: DEFAULT_PARALLEL_LIMIT,
      sendBack: DEFAULT_SEND_BACK_LIMIT,
      maxRounds: DEFAULT_MAX_ROUNDS,
    } as Record<string, unknown>,
    nodes: [] as Record<string, unknown>[],
    edges: [] as Record<string, unknown>[],
  }

  let section: 'root' | 'limits' | 'nodes' | 'edges' = 'root'
  let currentItem: Record<string, unknown> | null = null

  let i = 0
  while (i < lines.length) {
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
      i += 1
      continue
    }

    const indent = rawLine.length - rawLine.trimStart().length

    const readBlockScalar = (parentIndent: number): string => {
      const blockLines: string[] = []
      let blockIndent: number | null = null
      let j = i + 1
      while (j < lines.length) {
        const nextLine = lines[j]!
        if (nextLine.trim() === '') {
          blockLines.push('')
          j += 1
          continue
        }
        const nextIndent = nextLine.length - nextLine.trimStart().length
        if (nextIndent <= parentIndent) break
        if (blockIndent === null) blockIndent = nextIndent
        blockLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)))
        j += 1
      }
      i = j - 1
      return blockLines.join('\n').trimEnd()
    }

    if (indent === 0) {
      currentItem = null
      const kv = splitKeyValue(trimmed)
      if (!kv) {
        throw new WorkflowError('INVALID_YAML', `Invalid YAML line ${i + 1}: ${trimmed}`, 400)
      }
      if (kv.key === 'limits') {
        section = 'limits'
      } else if (kv.key === 'nodes') {
        section = 'nodes'
        if (kv.rest === '[]') root.nodes = []
      } else if (kv.key === 'edges') {
        section = 'edges'
        if (kv.rest === '[]') root.edges = []
      } else {
        section = 'root'
        if (kv.rest === '|' || kv.rest === '|-' || kv.rest === '>' || kv.rest === '>-') {
          root[kv.key] = readBlockScalar(0)
        } else {
          root[kv.key] = parseScalarValue(kv.rest)
        }
      }
      i += 1
      continue
    }

    if (section === 'limits') {
      const kv = splitKeyValue(trimmed)
      if (!kv) {
        throw new WorkflowError('INVALID_YAML', `Invalid limits line ${i + 1}: ${trimmed}`, 400)
      }
      ;(root.limits as Record<string, unknown>)[kv.key] = parseScalarValue(kv.rest)
      i += 1
      continue
    }

    if (section === 'nodes' || section === 'edges') {
      const list = (section === 'nodes' ? root.nodes : root.edges) as Record<string, unknown>[]
      if (trimmed.startsWith('- ')) {
        currentItem = {}
        list.push(currentItem)
        const afterDash = trimmed.slice(2).trim()
        if (afterDash.length > 0) {
          const kv = splitKeyValue(afterDash)
          if (!kv) {
            throw new WorkflowError('INVALID_YAML', `Invalid list entry at line ${i + 1}: ${trimmed}`, 400)
          }
          if (kv.key !== 'x' && kv.key !== 'y') {
            if (kv.rest === '|' || kv.rest === '|-' || kv.rest === '>' || kv.rest === '>-') {
              currentItem[kv.key] = readBlockScalar(indent)
            } else {
              currentItem[kv.key] = parseScalarValue(kv.rest)
            }
          }
        }
        i += 1
        continue
      }

      if (!currentItem) {
        throw new WorkflowError('INVALID_YAML', `Unexpected indented line ${i + 1} outside list item.`, 400)
      }
      const kv = splitKeyValue(trimmed)
      if (!kv) {
        throw new WorkflowError('INVALID_YAML', `Invalid field at line ${i + 1}: ${trimmed}`, 400)
      }
      // Explicitly strip any pixel coordinates to keep format: 2 coordinate-free
      if (kv.key !== 'x' && kv.key !== 'y') {
        if (kv.rest === '|' || kv.rest === '|-' || kv.rest === '>' || kv.rest === '>-') {
          currentItem[kv.key] = readBlockScalar(indent)
        } else {
          currentItem[kv.key] = parseScalarValue(kv.rest)
        }
      }
      i += 1
      continue
    }

    i += 1
  }

  const validation = validateWorkflowDefinition(root)
  return { raw: root, validation }
}

/**
 * Strip any transient coordinate fields and produce a clean canonical definition.
 */
export function stripCoordinates(def: WorkflowDefinition): WorkflowDefinition {
  const cleanLimits: WorkflowLimits = {
    parallel: def.limits.parallel,
    sendBack: def.limits.sendBack,
    maxRounds: def.limits.maxRounds,
  }
  const cleanNodes: WorkflowNode[] = def.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    kind: n.kind,
    ...(n.role ? { role: n.role } : {}),
    ...(n.model ? { model: n.model } : {}),
    mode: n.mode,
    ...(n.worktree ? { worktree: true } : {}),
    ...(n.branch ? { branch: n.branch } : {}),
    ...(n.prompt ? { prompt: n.prompt } : {}),
  }))
  const cleanEdges: WorkflowEdge[] = def.edges.map((e) => ({
    ...(e.id ? { id: e.id } : {}),
    from: e.from,
    to: e.to,
    kind: e.kind,
    ...(e.label ? { label: e.label } : {}),
    ...(e.kind === 'send-back' && e.limit !== undefined ? { limit: e.limit } : {}),
  }))
  return {
    format: WORKFLOW_DSL_FORMAT,
    id: def.id,
    name: def.name,
    ...(def.description ? { description: def.description } : {}),
    ...(def.builtin ? { builtin: true } : {}),
    ...(def.updatedAt ? { updatedAt: def.updatedAt } : {}),
    limits: cleanLimits,
    nodes: cleanNodes,
    edges: cleanEdges,
  }
}

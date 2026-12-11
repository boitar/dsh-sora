/**
 * Shared parsing utilities for session import providers.
 * @module @dsh-sora/dsh-session-import/providers/helpers
 */

import { DEFAULT_MAX_JSONL_RECORDS, SecurityError } from '../core/security.ts'
import type { NormalizedMessage } from '../core/types.ts'

/** Normalize epoch seconds, epoch milliseconds, or ISO string into epoch ms. */
export function normalizeTimestamp(raw: unknown, fallback: number = Date.now()): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Values below 1e11 are treated as epoch seconds.
    return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw)
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? Math.trunc(asNum * 1000) : Math.trunc(asNum)
    }
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

/** Flatten string or structured content blocks into plain text + optional reasoning text. */
export function extractTextAndReasoning(content: unknown): {
  readonly text: string
  readonly reasoning?: string
} {
  if (typeof content === 'string') {
    return { text: content }
  }
  if (Array.isArray(content)) {
    const textParts: string[] = []
    const reasoningParts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        textParts.push(part)
        continue
      }
      if (!part || typeof part !== 'object') continue
      const rec = part as Record<string, unknown>
      const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : ''
      if (type === 'thinking' || type === 'reasoning') {
        const thought = rec.thinking ?? rec.reasoning ?? rec.text ?? rec.content
        if (typeof thought === 'string' && thought.length > 0) {
          reasoningParts.push(thought)
        }
        continue
      }
      if (type === 'text' || type === 'output_text' || type === 'input_text' || type === '') {
        const val = rec.text ?? rec.content ?? rec.value
        if (typeof val === 'string' && val.length > 0) {
          textParts.push(val)
        }
      }
    }
    return {
      text: textParts.join('\n').trim(),
      ...(reasoningParts.length > 0 ? { reasoning: reasoningParts.join('\n').trim() } : {}),
    }
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>
    if (typeof rec.text === 'string') return { text: rec.text }
    if (typeof rec.content === 'string') return { text: rec.content }
  }
  return { text: '' }
}

const SYSTEM_INJECTED_BLOCK_RE =
  /<(environment_context|permissions(?:\s+[^>]*)?|user_instructions|instructions|collaboration_mode|turn_aborted|system-reminder|local-command-[a-z-]+)\b[^>]*>[\s\S]*?<\/\1>/gi

const SYSTEM_INJECTED_LINE_PREFIXES = [
  '<environment_context',
  '</environment_context',
  '<permissions',
  '</permissions',
  '<user_instructions',
  '</user_instructions',
  '<instructions',
  '</instructions',
  '<collaboration_mode',
  '</collaboration_mode',
  '<turn_aborted',
  '<system-reminder',
  '# agents.md',
  'agents.md instructions for ',
]

/** Strip injected CLI harness context blocks from a user message to isolate the human prompt. */
export function stripSystemInjectedBlocks(raw: string): string {
  const withoutBlocks = raw.replace(SYSTEM_INJECTED_BLOCK_RE, ' ')
  const lines = withoutBlocks.split(/\r?\n/)
  const kept: string[] = []
  let skippingAgentsMd = false
  for (const line of lines) {
    const trimmed = line.trim()
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('# agents.md') || lower.startsWith('agents.md instructions for ')) {
      skippingAgentsMd = true
      continue
    }
    if (skippingAgentsMd) {
      if (trimmed.length === 0) continue
      // Stop skipping once an explicit closing instruction tag or non-indented non-heading prompt follows
      if (lower === '</instructions>' || lower === '</user_instructions>') {
        skippingAgentsMd = false
      }
      continue
    }
    if (SYSTEM_INJECTED_LINE_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      continue
    }
    if (trimmed.length > 0) {
      kept.push(trimmed)
    }
  }
  return kept.join('\n').trim()
}

/** Derive a concise human-readable title from explicit title or first non-system user message. */
export function deriveTitle(explicit: unknown, messages: readonly NormalizedMessage[], fallback: string): string {
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    const cleanedExplicit = stripSystemInjectedBlocks(explicit)
    if (cleanedExplicit.length > 0) {
      return cleanedExplicit.split(/\r?\n/)[0]!.slice(0, 120)
    }
  }
  for (const msg of messages) {
    if (msg.role !== 'user' || msg.content.trim().length === 0) continue
    const cleaned = stripSystemInjectedBlocks(msg.content)
    if (cleaned.length === 0) continue
    const firstLine = cleaned.split(/\r?\n/)[0]?.trim() ?? ''
    if (firstLine.length > 0) {
      return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine
    }
  }
  return fallback
}

/** Parse UTF-8 JSONL safely, skipping empty lines, capping total records, and recording malformed lines. */
export function parseJsonlRecords(
  text: string,
  maxRecords: number = DEFAULT_MAX_JSONL_RECORDS,
): {
  readonly records: Record<string, unknown>[]
  readonly badLines: number
} {
  const records: Record<string, unknown>[] = []
  let badLines = 0
  let totalNonEmpty = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    totalNonEmpty += 1
    if (totalNonEmpty > maxRecords) {
      throw new SecurityError(
        'TOO_MANY_RECORDS',
        `JSONL file exceeds record limit (${totalNonEmpty} > ${maxRecords})`,
      )
    }
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>)
      } else {
        badLines += 1
      }
    } catch {
      badLines += 1
    }
  }
  return { records, badLines }
}

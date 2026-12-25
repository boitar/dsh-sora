/**
 * Dual-track streaming placeholder restorer for `@dsh-sora/dsh-privacy-mask`.
 *
 * Restores `{{KIND_hmac8}}` placeholders emitted by the upstream LLM back to
 * original values in real time:
 * - Tracks an independent `pendingTail` state machine per `chunk.index` so
 *   interleaved reasoning / text / tool-call blocks never cross-contaminate.
 * - Buffers ONLY the minimal trailing prefix that could still complete a valid
 *   placeholder (`{` or `{{...`), giving zero extra latency for normal tokens.
 * - NEVER re-scans already-restored raw text (immune to raw values containing
 *   braces or placeholder-like substrings).
 * - `tool-call-delta` escapes restored raw values at JSON-string content level
 *   (`JSON.stringify(raw).slice(1, -1)`) so incremental JSON deltas stay valid.
 * - `block-end` performs authoritative full restoration:
 *     - `text` / `reasoning`: full text restoration for lossless persistence;
 *     - `tool-call`: `JSON.parse` -> recursive string-leaf restoration (never keys)
 *       -> `JSON.stringify`, falling back to JSON-escaped replacement if the
 *       model emitted malformed JSON.
 * - `finish`: restores `reason.failure.message` when present and reports
 *   authoritative `putBackCount` & `unresolvedCount` stats.
 *
 * @module @dsh-sora/dsh-privacy-mask/stream-restorer
 */

import type { SessionVault } from './vault.ts'

export const FULL_PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]{0,31}_[0-9a-f]{8}\}\}/g
const PARTIAL_PLACEHOLDER_TAIL_RE = /^\{\{[A-Z0-9_a-f]{0,41}\}?$/
const MAX_PLACEHOLDER_LEN = 46

export interface StreamChunkLike {
  readonly type: string
  readonly index?: number
  readonly blockType?: string
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly argumentsDelta?: string
  readonly block?: {
    readonly type: string
    readonly text?: string
    readonly id?: string
    readonly name?: string
    readonly arguments?: string
    readonly [key: string]: unknown
  }
  readonly reason?: {
    readonly kind: string
    readonly failure?: {
      readonly message: string
      readonly code: string
      readonly [key: string]: unknown
    }
    readonly [key: string]: unknown
  }
  readonly [key: string]: unknown
}

export interface StreamRestoreStats {
  readonly putBackCount: number
  readonly unresolvedCount: number
}

interface BlockStreamState {
  kind: 'text' | 'reasoning' | 'tool-call'
  pendingTail: string
  toolCallId?: string
  toolCallName?: string
  deltaPutBack: number
  deltaUnresolved: number
  blockEndPutBack: number
  blockEndUnresolved: number
}

export function escapeJsonStringContent(raw: string): string {
  return JSON.stringify(raw).slice(1, -1)
}

/**
 * Split raw model output into `(safePrefix, pendingTail)` where `pendingTail`
 * is strictly empty unless the end of `input` could still complete a valid
 * `{{KIND_xxxxxxxx}}` placeholder on subsequent chunks.
 */
export function splitSafeStreamingPrefix(input: string): {
  readonly safePrefix: string
  readonly pendingTail: string
} {
  if (!input) return { safePrefix: '', pendingTail: '' }

  const windowStart = Math.max(0, input.length - MAX_PLACEHOLDER_LEN)
  const lastDouble = input.lastIndexOf('{{')
  if (lastDouble >= windowStart) {
    const tail = input.slice(lastDouble)
    if (PARTIAL_PLACEHOLDER_TAIL_RE.test(tail)) {
      return {
        safePrefix: input.slice(0, lastDouble),
        pendingTail: tail,
      }
    }
  }

  // Single trailing `{` could be the first byte of `{{...}}`
  if (input.endsWith('{')) {
    return {
      safePrefix: input.slice(0, input.length - 1),
      pendingTail: '{',
    }
  }

  return { safePrefix: input, pendingTail: '' }
}

export function restorePlaceholdersInText(
  text: string,
  lookup: (placeholder: string) => string | undefined,
  options: { readonly jsonStringEscape?: boolean } = {},
): {
  readonly text: string
  readonly putBackCount: number
  readonly unresolvedCount: number
} {
  if (!text || !text.includes('{{')) {
    return { text, putBackCount: 0, unresolvedCount: 0 }
  }
  let putBackCount = 0
  let unresolvedCount = 0
  const jsonEscape = options.jsonStringEscape === true
  const restored = text.replace(FULL_PLACEHOLDER_RE, (placeholder) => {
    const raw = lookup(placeholder)
    if (raw === undefined) {
      unresolvedCount += 1
      return placeholder
    }
    putBackCount += 1
    return jsonEscape ? escapeJsonStringContent(raw) : raw
  })
  return { text: restored, putBackCount, unresolvedCount }
}

/**
 * Recursively restore placeholders inside every JSON string leaf node
 * (NEVER modifying object keys).
 */
function restoreJsonValueLeaves(
  value: unknown,
  lookup: (placeholder: string) => string | undefined,
  counters: { putBack: number; unresolved: number },
): unknown {
  if (typeof value === 'string') {
    const res = restorePlaceholdersInText(value, lookup)
    counters.putBack += res.putBackCount
    counters.unresolved += res.unresolvedCount
    return res.text
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = restoreJsonValueLeaves(item, lookup, counters)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      const next = restoreJsonValueLeaves(v, lookup, counters)
      if (next !== v) changed = true
      out[k] = next
    }
    return changed ? out : value
  }
  return value
}

export function restoreToolCallArgumentsJson(
  rawArguments: string,
  lookup: (placeholder: string) => string | undefined,
): {
  readonly arguments: string
  readonly putBackCount: number
  readonly unresolvedCount: number
} {
  if (!rawArguments || !rawArguments.includes('{{')) {
    return { arguments: rawArguments, putBackCount: 0, unresolvedCount: 0 }
  }
  try {
    const parsed = JSON.parse(rawArguments) as unknown
    const counters = { putBack: 0, unresolved: 0 }
    const restored = restoreJsonValueLeaves(parsed, lookup, counters)
    if (counters.putBack === 0) {
      return {
        arguments: rawArguments,
        putBackCount: 0,
        unresolvedCount: counters.unresolved,
      }
    }
    return {
      arguments: JSON.stringify(restored),
      putBackCount: counters.putBack,
      unresolvedCount: counters.unresolved,
    }
  } catch {
    // Fallback for malformed JSON produced by upstream model
    const fallback = restorePlaceholdersInText(rawArguments, lookup, { jsonStringEscape: true })
    return {
      arguments: fallback.text,
      putBackCount: fallback.putBackCount,
      unresolvedCount: fallback.unresolvedCount,
    }
  }
}

export async function* wrapRestoringStream<TChunk extends StreamChunkLike>(
  source: AsyncIterable<TChunk>,
  vault: SessionVault,
  sessionId: string | undefined,
  onComplete?: (stats: StreamRestoreStats) => void,
): AsyncGenerator<TChunk> {
  const lookup = (placeholder: string): string | undefined => vault.lookup(sessionId, placeholder)
  const blocks = new Map<number, BlockStreamState>()
  let finishPutBack = 0
  let finishUnresolved = 0

  const getOrCreateBlock = (index: number, kind: 'text' | 'reasoning' | 'tool-call'): BlockStreamState => {
    let st = blocks.get(index)
    if (!st) {
      st = {
        kind,
        pendingTail: '',
        deltaPutBack: 0,
        deltaUnresolved: 0,
        blockEndPutBack: 0,
        blockEndUnresolved: 0,
      }
      blocks.set(index, st)
    }
    return st
  }

  const buildFlushChunk = (index: number, st: BlockStreamState): TChunk | null => {
    if (!st.pendingTail) return null
    const tail = st.pendingTail
    st.pendingTail = ''
    const isTool = st.kind === 'tool-call'
    const res = restorePlaceholdersInText(tail, lookup, { jsonStringEscape: isTool })
    st.deltaPutBack += res.putBackCount
    st.deltaUnresolved += res.unresolvedCount
    if (!res.text) return null
    if (st.kind === 'text') {
      return { type: 'text-delta', index, text: res.text } as unknown as TChunk
    }
    if (st.kind === 'reasoning') {
      return { type: 'reasoning-delta', index, text: res.text } as unknown as TChunk
    }
    return {
      type: 'tool-call-delta',
      index,
      id: st.toolCallId ?? '',
      ...(st.toolCallName !== undefined ? { name: st.toolCallName } : {}),
      argumentsDelta: res.text,
    } as unknown as TChunk
  }

  const computeStats = (): StreamRestoreStats => {
    let putBackCount = finishPutBack
    let unresolvedCount = finishUnresolved
    for (const st of blocks.values()) {
      putBackCount += Math.max(st.deltaPutBack, st.blockEndPutBack)
      unresolvedCount += Math.max(st.deltaUnresolved, st.blockEndUnresolved)
    }
    return { putBackCount, unresolvedCount }
  }

  try {
    for await (const chunk of source) {
      if (!chunk || typeof chunk !== 'object') {
        yield chunk
        continue
      }

      const idx = typeof chunk.index === 'number' ? chunk.index : 0

      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        if (vault.sessionEntryCount(sessionId) === 0 && !blocks.has(idx)) {
          yield chunk
          continue
        }
        const st = getOrCreateBlock(idx, 'text')
        const combined = st.pendingTail + chunk.text
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup)
          st.deltaPutBack += res.putBackCount
          st.deltaUnresolved += res.unresolvedCount
          yield { ...chunk, text: res.text }
        }
        continue
      }

      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        if (vault.sessionEntryCount(sessionId) === 0 && !blocks.has(idx)) {
          yield chunk
          continue
        }
        const st = getOrCreateBlock(idx, 'reasoning')
        const combined = st.pendingTail + chunk.text
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup)
          st.deltaPutBack += res.putBackCount
          st.deltaUnresolved += res.unresolvedCount
          yield { ...chunk, text: res.text }
        }
        continue
      }

      if (chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string') {
        if (vault.sessionEntryCount(sessionId) === 0 && !blocks.has(idx)) {
          yield chunk
          continue
        }
        const st = getOrCreateBlock(idx, 'tool-call')
        if (typeof chunk.id === 'string' && chunk.id) st.toolCallId = chunk.id
        if (typeof chunk.name === 'string' && chunk.name) st.toolCallName = chunk.name
        const combined = st.pendingTail + chunk.argumentsDelta
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup, { jsonStringEscape: true })
          st.deltaPutBack += res.putBackCount
          st.deltaUnresolved += res.unresolvedCount
          yield { ...chunk, argumentsDelta: res.text }
        } else if (chunk.name !== undefined && chunk.argumentsDelta.length === 0) {
          // Preserve initial metadata-only tool-call-delta carrying tool name
          yield chunk
        }
        continue
      }

      if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
        const existingState = blocks.get(idx)
        if (existingState && existingState.pendingTail.length > 0) {
          const flushed = buildFlushChunk(idx, existingState)
          if (flushed) yield flushed
        }

        const block = chunk.block
        if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') {
          const st = getOrCreateBlock(idx, block.type)
          const res = restorePlaceholdersInText(block.text, lookup)
          st.blockEndPutBack = res.putBackCount
          st.blockEndUnresolved = res.unresolvedCount
          if (res.text !== block.text) {
            yield {
              ...chunk,
              block: { ...block, text: res.text },
            }
          } else {
            yield chunk
          }
          continue
        }

        if (block.type === 'tool-call' && typeof block.arguments === 'string') {
          const st = getOrCreateBlock(idx, 'tool-call')
          const res = restoreToolCallArgumentsJson(block.arguments, lookup)
          st.blockEndPutBack = res.putBackCount
          st.blockEndUnresolved = res.unresolvedCount
          if (res.arguments !== block.arguments) {
            yield {
              ...chunk,
              block: { ...block, arguments: res.arguments },
            }
          } else {
            yield chunk
          }
          continue
        }

        yield chunk
        continue
      }

      if (chunk.type === 'finish') {
        // Flush any unclosed block tails before terminal finish
        for (const [bIdx, st] of blocks.entries()) {
          if (st.pendingTail.length > 0) {
            const flushed = buildFlushChunk(bIdx, st)
            if (flushed) yield flushed
          }
        }
        const failure = chunk.reason?.failure
        if (failure && typeof failure.message === 'string' && failure.message.includes('{{')) {
          const res = restorePlaceholdersInText(failure.message, lookup)
          finishPutBack += res.putBackCount
          finishUnresolved += res.unresolvedCount
          yield {
            ...chunk,
            reason: {
              ...chunk.reason,
              failure: {
                ...failure,
                message: res.text,
              },
            },
          }
        } else {
          yield chunk
        }
        continue
      }

      yield chunk
    }
  } finally {
    if (onComplete) {
      try {
        onComplete(computeStats())
      } catch {
        // Never disrupt stream teardown on audit update errors
      }
    }
  }
}

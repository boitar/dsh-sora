/**
 * Dual-track streaming placeholder restorer for `@dsh-sora/dsh-privacy-mask`.
 *
 * Restores BOTH `{{KIND_xxxxxxxx}}` tags (Node hex8 & Go base32-8) AND
 * non-brace shaped placeholders (`keepKeyForm` keys like `sk-proj-xxxx...`
 * or IP/username stand-ins) emitted by the upstream LLM back to original
 * values in real time:
 * - Tracks an independent `pendingTail` state machine per `chunk.index` so
 *   interleaved reasoning / text / tool-call blocks never cross-contaminate.
 * - Buffers ONLY the minimal trailing prefix that could still complete a valid
 *   `{{...}}` tag OR an active shaped placeholder in this session's vault,
 *   giving zero extra latency for normal tokens.
 * - Longest-match-first single-pass scanning NEVER re-scans already-restored
 *   raw text (immune to raw values containing braces or placeholder substrings).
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

// Matches both Node hex8 (`[0-9a-f]{8}`) and Go Magpie base32-8 (`[a-z2-7]{8}`).
const FULL_PLACEHOLDER_SOURCE = '\\{\\{[A-Z][A-Z0-9_]{0,31}_[0-9a-z]{8}\\}\\}'
export const FULL_PLACEHOLDER_RE = new RegExp(FULL_PLACEHOLDER_SOURCE, 'g')
const PARTIAL_PLACEHOLDER_TAIL_RE = /^\{\{[A-Z0-9_a-z]{0,41}\}?$/
const MAX_BRACE_PLACEHOLDER_LEN = 46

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

export interface ShapedMatcher {
  readonly list: readonly string[]
  readonly firstChars: ReadonlySet<string>
  readonly maxLen: number
  readonly combinedRe: RegExp
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function buildShapedMatcher(shapedPlaceholders: readonly string[]): ShapedMatcher | null {
  if (!shapedPlaceholders || shapedPlaceholders.length === 0) return null
  const unique = [...new Set(shapedPlaceholders.filter((s) => s.length > 0))]
  if (unique.length === 0) return null
  unique.sort((a, b) => b.length - a.length)
  const firstChars = new Set<string>()
  let maxLen = 0
  for (const ph of unique) {
    firstChars.add(ph[0]!)
    if (ph.length > maxLen) maxLen = ph.length
  }
  const alts = [FULL_PLACEHOLDER_SOURCE, ...unique.map(escapeRegExpLiteral)]
  return {
    list: unique,
    firstChars,
    maxLen,
    combinedRe: new RegExp(alts.join('|'), 'g'),
  }
}

export function escapeJsonStringContent(raw: string): string {
  return JSON.stringify(raw).slice(1, -1)
}

/**
 * Split raw model output into `(safePrefix, pendingTail)` where `pendingTail`
 * is strictly empty unless the end of `input` could still complete a valid
 * `{{KIND_xxxxxxxx}}` placeholder OR any active shaped placeholder in `matcher`
 * on subsequent chunks.
 */
export function splitSafeStreamingPrefix(
  input: string,
  matcher: ShapedMatcher | readonly string[] | null = null,
): {
  readonly safePrefix: string
  readonly pendingTail: string
} {
  if (!input) return { safePrefix: '', pendingTail: '' }

  let cut = input.length

  // 1. Check trailing partial `{{...` or `{`
  const windowStart = Math.max(0, input.length - MAX_BRACE_PLACEHOLDER_LEN)
  const lastDouble = input.lastIndexOf('{{')
  if (lastDouble >= windowStart) {
    const tail = input.slice(lastDouble)
    if (PARTIAL_PLACEHOLDER_TAIL_RE.test(tail)) {
      cut = Math.min(cut, lastDouble)
    }
  } else if (input.endsWith('{')) {
    cut = Math.min(cut, input.length - 1)
  }

  // 2. Check trailing partial prefix of any active shaped placeholder (longest-first safe)
  const compiled = Array.isArray(matcher) ? buildShapedMatcher(matcher) : (matcher as ShapedMatcher | null)
  if (compiled && compiled.maxLen > 1) {
    const earliest = Math.max(0, input.length - (compiled.maxLen - 1))
    for (let pos = earliest; pos < cut; pos += 1) {
      if (!compiled.firstChars.has(input[pos]!)) continue
      const tail = input.slice(pos)
      let isPrefix = false
      for (const ph of compiled.list) {
        if (ph.length <= tail.length) break // sorted longest-first
        if (ph.startsWith(tail)) {
          isPrefix = true
          break
        }
      }
      if (isPrefix) {
        cut = pos
        break
      }
    }
  }

  if (cut >= input.length) {
    return { safePrefix: input, pendingTail: '' }
  }
  return {
    safePrefix: input.slice(0, cut),
    pendingTail: input.slice(cut),
  }
}

export interface RestoreTextOptions {
  readonly jsonStringEscape?: boolean
  readonly shapedPlaceholders?: readonly string[]
  readonly matcher?: ShapedMatcher | null
}

export function restorePlaceholdersInText(
  text: string,
  lookup: (placeholder: string) => string | undefined,
  options: RestoreTextOptions = {},
): {
  readonly text: string
  readonly putBackCount: number
  readonly unresolvedCount: number
} {
  if (!text) return { text, putBackCount: 0, unresolvedCount: 0 }

  const matcher =
    options.matcher !== undefined
      ? options.matcher
      : options.shapedPlaceholders && options.shapedPlaceholders.length > 0
        ? buildShapedMatcher(options.shapedPlaceholders)
        : null

  const hasBraces = text.includes('{{')
  if (!hasBraces && !matcher) {
    return { text, putBackCount: 0, unresolvedCount: 0 }
  }

  let putBackCount = 0
  let unresolvedCount = 0
  const jsonEscape = options.jsonStringEscape === true
  const re = matcher ? matcher.combinedRe : FULL_PLACEHOLDER_RE
  re.lastIndex = 0

  const restored = text.replace(re, (token) => {
    const raw = lookup(token)
    if (raw === undefined) {
      if (token.startsWith('{{') && token.endsWith('}}')) {
        unresolvedCount += 1
      }
      return token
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
  matcher: ShapedMatcher | null,
  counters: { putBack: number; unresolved: number },
): unknown {
  if (typeof value === 'string') {
    const res = restorePlaceholdersInText(value, lookup, { matcher })
    counters.putBack += res.putBackCount
    counters.unresolved += res.unresolvedCount
    return res.text
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = restoreJsonValueLeaves(item, lookup, matcher, counters)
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
      const next = restoreJsonValueLeaves(v, lookup, matcher, counters)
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
  options: { readonly shapedPlaceholders?: readonly string[]; readonly matcher?: ShapedMatcher | null } = {},
): {
  readonly arguments: string
  readonly putBackCount: number
  readonly unresolvedCount: number
} {
  if (!rawArguments) {
    return { arguments: rawArguments, putBackCount: 0, unresolvedCount: 0 }
  }
  const matcher =
    options.matcher !== undefined
      ? options.matcher
      : options.shapedPlaceholders && options.shapedPlaceholders.length > 0
        ? buildShapedMatcher(options.shapedPlaceholders)
        : null

  if (!rawArguments.includes('{{') && !matcher) {
    return { arguments: rawArguments, putBackCount: 0, unresolvedCount: 0 }
  }
  try {
    const parsed = JSON.parse(rawArguments) as unknown
    const counters = { putBack: 0, unresolved: 0 }
    const restored = restoreJsonValueLeaves(parsed, lookup, matcher, counters)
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
    const fallback = restorePlaceholdersInText(rawArguments, lookup, {
      jsonStringEscape: true,
      matcher,
    })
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

  // Cache compiled shaped matcher per vault bucket version
  let cachedVersion = -1
  let cachedMatcher: ShapedMatcher | null = null
  const getMatcher = (): ShapedMatcher | null => {
    const { list, version } = vault.getShapedPlaceholders(sessionId)
    if (version !== cachedVersion) {
      cachedVersion = version
      cachedMatcher = buildShapedMatcher(list)
    }
    return cachedMatcher
  }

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
    const res = restorePlaceholdersInText(tail, lookup, {
      jsonStringEscape: isTool,
      matcher: getMatcher(),
    })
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
        const matcher = getMatcher()
        const st = getOrCreateBlock(idx, 'text')
        const combined = st.pendingTail + chunk.text
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined, matcher)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup, { matcher })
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
        const matcher = getMatcher()
        const st = getOrCreateBlock(idx, 'reasoning')
        const combined = st.pendingTail + chunk.text
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined, matcher)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup, { matcher })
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
        const matcher = getMatcher()
        const st = getOrCreateBlock(idx, 'tool-call')
        if (typeof chunk.id === 'string' && chunk.id) st.toolCallId = chunk.id
        if (typeof chunk.name === 'string' && chunk.name) st.toolCallName = chunk.name
        const combined = st.pendingTail + chunk.argumentsDelta
        const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined, matcher)
        st.pendingTail = pendingTail
        if (safePrefix.length > 0) {
          const res = restorePlaceholdersInText(safePrefix, lookup, {
            jsonStringEscape: true,
            matcher,
          })
          st.deltaPutBack += res.putBackCount
          st.deltaUnresolved += res.unresolvedCount
          yield { ...chunk, argumentsDelta: res.text }
        } else if (chunk.name !== undefined && chunk.argumentsDelta.length === 0) {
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

        const matcher = getMatcher()
        const block = chunk.block
        if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') {
          const st = getOrCreateBlock(idx, block.type)
          const res = restorePlaceholdersInText(block.text, lookup, { matcher })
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
          const res = restoreToolCallArgumentsJson(block.arguments, lookup, { matcher })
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
        for (const [bIdx, st] of blocks.entries()) {
          if (st.pendingTail.length > 0) {
            const flushed = buildFlushChunk(bIdx, st)
            if (flushed) yield flushed
          }
        }
        const matcher = getMatcher()
        const failure = chunk.reason?.failure
        if (failure && typeof failure.message === 'string' && (failure.message.includes('{{') || matcher !== null)) {
          const res = restorePlaceholdersInText(failure.message, lookup, { matcher })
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

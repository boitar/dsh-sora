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
  jsonRestorer?: StreamingJsonToolCallRestorer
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
 * is strictly empty unless the unclosed trailing region after the last complete
 * placeholder match could still complete a valid `{{KIND_xxxxxxxx}}` tag OR any
 * active shaped placeholder in `matcher` on subsequent chunks.
 *
 * Key invariants:
 * - Complete matches (`{{...}}` or full shaped placeholders such as `abcdefga`)
 *   establish `safeFloor` so a self-overlapping trailing character (e.g. final
 *   `a` of `abcdefga`) NEVER slices through an already-complete placeholder.
 * - Trailing single `{` is checked independently of prior `{{` matches so
 *   `{{KIND_12345678}}{` always holds `{` in `pendingTail`.
 */
export function splitSafeStreamingPrefix(
  input: string,
  matcher: ShapedMatcher | readonly string[] | null = null,
): {
  readonly safePrefix: string
  readonly pendingTail: string
} {
  if (!input) return { safePrefix: '', pendingTail: '' }

  const compiled = Array.isArray(matcher) ? buildShapedMatcher(matcher) : (matcher as ShapedMatcher | null)

  // 1. Find the end offset of the last UNAMBIGUOUS complete placeholder match.
  //    Nothing before `safeFloor` may be deferred into `pendingTail`.
  //    Crucially, if a match at `m.index` still sits within `compiled.maxLen` of
  //    the buffer end AND `input.slice(m.index)` is a strict prefix of a longer
  //    active shaped placeholder (e.g. `abcdefga` when `abcdefgabc` is also
  //    active, or `ab` in `abc` when `abcd` is active), defer from `m.index`
  //    into `pendingTail` until subsequent characters disambiguate or flush!
  let safeFloor = 0
  let cut = input.length
  if (compiled || input.includes('{{')) {
    const scanRe = compiled ? compiled.combinedRe : FULL_PLACEHOLDER_RE
    scanRe.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = scanRe.exec(input)) !== null) {
      if (compiled && input.length - m.index < compiled.maxLen) {
        const tailFromMatch = input.slice(m.index)
        let isStrictPrefixOfLonger = false
        for (const ph of compiled.list) {
          if (ph.length <= tailFromMatch.length) break // sorted longest-first
          if (ph.startsWith(tailFromMatch)) {
            isStrictPrefixOfLonger = true
            break
          }
        }
        if (isStrictPrefixOfLonger) {
          cut = Math.min(cut, m.index)
          break
        }
      }
      safeFloor = m.index + m[0].length
      if (m[0].length === 0) scanRe.lastIndex += 1
    }
  }

  if (cut >= input.length && safeFloor >= input.length) {
    return { safePrefix: input, pendingTail: '' }
  }

  // 2. Check trailing partial `{{...` within [safeFloor, input.length)
  const braceWindowStart = Math.max(safeFloor, input.length - MAX_BRACE_PLACEHOLDER_LEN)
  const lastDouble = input.lastIndexOf('{{')
  if (lastDouble >= braceWindowStart) {
    const tail = input.slice(lastDouble)
    if (PARTIAL_PLACEHOLDER_TAIL_RE.test(tail)) {
      cut = Math.min(cut, lastDouble)
    }
  }
  // Independently preserve a single trailing `{` after safeFloor (even when an
  // earlier `{{...}}` appeared within MAX_BRACE_PLACEHOLDER_LEN).
  if (cut === input.length && input.length > safeFloor && input.endsWith('{')) {
    cut = input.length - 1
  }

  // 3. Check trailing partial prefix of any active shaped placeholder within [safeFloor, cut)
  if (compiled && compiled.maxLen > 1) {
    const earliest = Math.max(safeFloor, input.length - (compiled.maxLen - 1))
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

interface JsonContainerFrame {
  readonly kind: 'object' | 'array'
  // object states: 'key_or_end' -> 'colon' -> 'val' -> 'comma_or_end' -> 'key'
  // array  states: 'val_or_end' -> 'comma_or_end' -> 'val'
  state: 'key_or_end' | 'key' | 'colon' | 'val_or_end' | 'val' | 'comma_or_end'
}

/**
 * RFC 8259 lexical JSON string-value transformer:
 * - Visits ONLY JSON string tokens in value position (NEVER object keys).
 * - Decodes each string token via `JSON.parse(rawToken)` so Unicode escapes
 *   like `\u007b\u007bAPI_KEY_12345678\u007d\u007d` are decoded before transform.
 * - Replaces ONLY changed string token byte ranges in place, leaving all JSON
 *   numbers (including >53-bit integers like `9007199254740993`), keys,
 *   booleans, and whitespace 100% byte-for-byte untouched!
 */
export function transformJsonStringValueTokens(
  rawJson: string,
  transform: (decodedValue: string) => string,
): { readonly ok: true; readonly text: string; readonly changed: boolean } | { readonly ok: false } {
  const n = rawJson.length
  let i = 0

  const skipWs = (): void => {
    while (i < n) {
      const c = rawJson.charCodeAt(i)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1
      else break
    }
  }

  const scanStringEnd = (start: number): number => {
    let p = start + 1
    while (p < n) {
      const ch = rawJson.charCodeAt(p)
      if (ch === 0x22) return p + 1 // closing '"'
      if (ch === 0x5c) {
        // backslash escape
        p += 1
        if (p >= n) return -1
        const esc = rawJson[p]!
        if (esc === 'u') {
          if (p + 4 >= n || !/^[0-9a-fA-F]{4}$/.test(rawJson.slice(p + 1, p + 5))) return -1
          p += 5
        } else if ('"\\/bfnrt'.includes(esc)) {
          p += 1
        } else {
          return -1
        }
        continue
      }
      if (ch < 0x20) return -1 // unescaped control char forbidden by RFC 8259
      p += 1
    }
    return -1
  }

  const stack: JsonContainerFrame[] = []
  const edits: Array<{ readonly start: number; readonly end: number; readonly replacement: string }> = []
  let sawRootValue = false

  const advanceAfterValue = (): boolean => {
    const top = stack[stack.length - 1]
    if (!top) {
      if (sawRootValue) return false
      sawRootValue = true
      return true
    }
    if (top.kind === 'object') {
      if (top.state !== 'val') return false
      top.state = 'comma_or_end'
      return true
    }
    if (top.state !== 'val_or_end' && top.state !== 'val') return false
    top.state = 'comma_or_end'
    return true
  }

  const canStartValue = (): boolean => {
    const top = stack[stack.length - 1]
    if (!top) return !sawRootValue
    if (top.kind === 'object') return top.state === 'val'
    return top.state === 'val_or_end' || top.state === 'val'
  }

  while (true) {
    skipWs()
    if (i >= n) break
    const ch = rawJson[i]!

    if (ch === '{') {
      if (!canStartValue()) return { ok: false }
      stack.push({ kind: 'object', state: 'key_or_end' })
      i += 1
      continue
    }
    if (ch === '}') {
      const top = stack[stack.length - 1]
      if (!top || top.kind !== 'object' || (top.state !== 'key_or_end' && top.state !== 'comma_or_end')) {
        return { ok: false }
      }
      stack.pop()
      i += 1
      if (!advanceAfterValue()) return { ok: false }
      continue
    }
    if (ch === '[') {
      if (!canStartValue()) return { ok: false }
      stack.push({ kind: 'array', state: 'val_or_end' })
      i += 1
      continue
    }
    if (ch === ']') {
      const top = stack[stack.length - 1]
      if (!top || top.kind !== 'array' || (top.state !== 'val_or_end' && top.state !== 'comma_or_end')) {
        return { ok: false }
      }
      stack.pop()
      i += 1
      if (!advanceAfterValue()) return { ok: false }
      continue
    }
    if (ch === ':') {
      const top = stack[stack.length - 1]
      if (!top || top.kind !== 'object' || top.state !== 'colon') return { ok: false }
      top.state = 'val'
      i += 1
      continue
    }
    if (ch === ',') {
      const top = stack[stack.length - 1]
      if (!top || top.state !== 'comma_or_end') return { ok: false }
      top.state = top.kind === 'object' ? 'key' : 'val'
      i += 1
      continue
    }
    if (ch === '"') {
      const start = i
      const end = scanStringEnd(start)
      if (end < 0) return { ok: false }
      i = end

      const top = stack[stack.length - 1]
      if (top && top.kind === 'object' && (top.state === 'key_or_end' || top.state === 'key')) {
        top.state = 'colon'
        continue
      }
      if (!canStartValue()) return { ok: false }
      let decoded: string
      try {
        decoded = JSON.parse(rawJson.slice(start, end)) as string
      } catch {
        return { ok: false }
      }
      const nextVal = transform(decoded)
      if (nextVal !== decoded) {
        edits.push({ start, end, replacement: JSON.stringify(nextVal) })
      }
      if (!advanceAfterValue()) return { ok: false }
      continue
    }

    // Primitive literal (number / true / false / null) — preserve raw bytes verbatim!
    if (!canStartValue()) return { ok: false }
    if (rawJson.startsWith('true', i)) {
      i += 4
    } else if (rawJson.startsWith('false', i)) {
      i += 5
    } else if (rawJson.startsWith('null', i)) {
      i += 4
    } else {
      const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rawJson.slice(i))
      if (!numMatch) return { ok: false }
      i += numMatch[0].length
    }
    if (!advanceAfterValue()) return { ok: false }
  }

  if (stack.length !== 0 || !sawRootValue) {
    return { ok: false }
  }
  if (edits.length === 0) {
    return { ok: true, text: rawJson, changed: false }
  }
  let out = ''
  let cursor = 0
  for (const e of edits) {
    out += rawJson.slice(cursor, e.start)
    out += e.replacement
    cursor = e.end
  }
  out += rawJson.slice(cursor)
  return { ok: true, text: out, changed: true }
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

  // Note: do NOT skip when rawArguments contains `\u` escapes (could encode `{{...}}` or shaped chars).
  if (!rawArguments.includes('{{') && !rawArguments.includes('\\u') && !matcher) {
    return { arguments: rawArguments, putBackCount: 0, unresolvedCount: 0 }
  }

  // Delegate to the exact same stateful RFC 8259 string-value lexer used for
  // streaming `tool-call-delta` so incremental chunks and authoritative
  // `block-end` produce byte-for-byte identical JSON (preserving original escapes
  // like `\u0041` on untouched spans, preserving >53-bit integers, leaving object
  // keys untouched, and replacing only matched placeholder spans).
  const restorer = new StreamingJsonToolCallRestorer()
  const fed = restorer.feed(rawArguments, lookup, matcher)
  const flushed = restorer.flush(lookup, matcher)
  return {
    arguments: fed.text + flushed.text,
    putBackCount: fed.putBackCount + flushed.putBackCount,
    unresolvedCount: fed.unresolvedCount + flushed.unresolvedCount,
  }
}

const JSON_PRIMITIVE_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/

/**
 * Restore placeholders inside a decoded JSON string-value slice while preserving
 * the EXACT original JSON escape bytes (`rawUnits`, 1 entry per UTF-16 code unit
 * in `decoded`) for every non-replaced region (e.g. `"\u0041"` stays `"\u0041"`).
 * Only placeholder ranges that actually resolve in `lookup` are emitted via
 * `escapeJsonStringContent(raw)`.
 */
function restoreJsonValueSlicePreservingRawEscapes(
  decoded: string,
  rawUnits: readonly string[],
  lookup: (placeholder: string) => string | undefined,
  matcher: ShapedMatcher | null,
): { readonly text: string; readonly putBackCount: number; readonly unresolvedCount: number } {
  if (!decoded) return { text: '', putBackCount: 0, unresolvedCount: 0 }
  const hasBraces = decoded.includes('{{')
  if (!hasBraces && !matcher) {
    return { text: rawUnits.join(''), putBackCount: 0, unresolvedCount: 0 }
  }

  const scanRe = matcher ? matcher.combinedRe : FULL_PLACEHOLDER_RE
  scanRe.lastIndex = 0
  let out = ''
  let cursor = 0
  let putBackCount = 0
  let unresolvedCount = 0
  let m: RegExpExecArray | null

  while ((m = scanRe.exec(decoded)) !== null) {
    const start = m.index
    const matched = m[0]
    const end = start + matched.length
    if (start > cursor) {
      out += rawUnits.slice(cursor, start).join('')
    }
    const raw = lookup(matched)
    if (raw !== undefined) {
      putBackCount += 1
      out += escapeJsonStringContent(raw)
    } else {
      if (matched.startsWith('{{') && matched.endsWith('}}')) {
        unresolvedCount += 1
      }
      out += rawUnits.slice(start, end).join('')
    }
    cursor = end
    if (matched.length === 0) scanRe.lastIndex += 1
  }

  if (cursor === 0) {
    return { text: rawUnits.join(''), putBackCount, unresolvedCount }
  }
  if (cursor < rawUnits.length) {
    out += rawUnits.slice(cursor).join('')
  }
  return { text: out, putBackCount, unresolvedCount }
}

/**
 * Stateful incremental RFC 8259 JSON string-value lexer & placeholder restorer
 * for `tool-call-delta` streaming chunks and `block-end` restoration:
 * - Tracks object/array container frames so object property keys, numbers
 *   (including >53-bit integers), booleans, null, and JSON punctuation pass
 *   through verbatim without placeholder substitution.
 * - Inside string values ONLY, decodes JSON escapes (including `\uXXXX` split
 *   across arbitrary chunk boundaries) while keeping parallel raw JSON units
 *   (`valRawUnits`) so untouched regions emit exact original JSON escape bytes
 *   (e.g. `"\u0041"` stays `"\u0041"`), and only resolved placeholder spans are
 *   re-escaped via `escapeJsonStringContent`.
 * - Falls back gracefully to JSON-escaped text restoration if the upstream
 *   model emits malformed JSON.
 */
export class StreamingJsonToolCallRestorer {
  private readonly stack: JsonContainerFrame[] = []
  private sawRootValue = false
  private mode: 'struct' | 'key_str' | 'val_str' | 'primitive' | 'malformed' = 'struct'
  private strEscState: 'none' | 'slash' | 'u1' | 'u2' | 'u3' | 'u4' = 'none'
  private uHex = ''
  private valDecodedPending = ''
  private valRawUnits: string[] = []
  private primBuf = ''
  private malformedPending = ''

  private pushValUnit(decodedChar: string, rawJsonSlice: string): void {
    this.valDecodedPending += decodedChar
    this.valRawUnits.push(rawJsonSlice)
  }

  private canStartValue(): boolean {
    const top = this.stack[this.stack.length - 1]
    if (!top) return !this.sawRootValue
    if (top.kind === 'object') return top.state === 'val'
    return top.state === 'val_or_end' || top.state === 'val'
  }

  private advanceAfterValue(): boolean {
    const top = this.stack[this.stack.length - 1]
    if (!top) {
      if (this.sawRootValue) return false
      this.sawRootValue = true
      return true
    }
    if (top.kind === 'object') {
      if (top.state !== 'val') return false
      top.state = 'comma_or_end'
      return true
    }
    if (top.state !== 'val_or_end' && top.state !== 'val') return false
    top.state = 'comma_or_end'
    return true
  }

  private pendingIncompleteEscapeLiteral(): string {
    if (this.strEscState === 'slash') return '\\'
    if (this.strEscState === 'u1' || this.strEscState === 'u2' || this.strEscState === 'u3' || this.strEscState === 'u4') {
      return `\\u${this.uHex}`
    }
    return ''
  }

  hasPending(): boolean {
    if (this.mode === 'val_str') {
      return this.valDecodedPending.length > 0 || this.strEscState !== 'none'
    }
    if (this.mode === 'malformed') {
      return this.malformedPending.length > 0
    }
    return false
  }

  feed(
    chunk: string,
    lookup: (placeholder: string) => string | undefined,
    matcher: ShapedMatcher | null,
  ): { readonly text: string; readonly putBackCount: number; readonly unresolvedCount: number } {
    if (!chunk) return { text: '', putBackCount: 0, unresolvedCount: 0 }

    let out = ''
    let putBackCount = 0
    let unresolvedCount = 0

    const drainValDecoded = (forceAll: boolean): void => {
      if (!this.valDecodedPending) return
      if (forceAll) {
        const res = restoreJsonValueSlicePreservingRawEscapes(
          this.valDecodedPending,
          this.valRawUnits,
          lookup,
          matcher,
        )
        this.valDecodedPending = ''
        this.valRawUnits = []
        putBackCount += res.putBackCount
        unresolvedCount += res.unresolvedCount
        out += res.text
        return
      }
      let { safePrefix, pendingTail } = splitSafeStreamingPrefix(this.valDecodedPending, matcher)
      // Protect UTF-16 surrogate pairs from being split across chunk boundaries
      if (safePrefix.length > 0) {
        const lastCode = safePrefix.charCodeAt(safePrefix.length - 1)
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          pendingTail = safePrefix.slice(-1) + pendingTail
          safePrefix = safePrefix.slice(0, -1)
        }
      }
      this.valDecodedPending = pendingTail
      if (safePrefix.length > 0) {
        const safeRawUnits = this.valRawUnits.splice(0, safePrefix.length)
        const res = restoreJsonValueSlicePreservingRawEscapes(safePrefix, safeRawUnits, lookup, matcher)
        putBackCount += res.putBackCount
        unresolvedCount += res.unresolvedCount
        out += res.text
      }
    }

    const enterMalformed = (remaining: string): void => {
      if (this.mode === 'val_str') {
        drainValDecoded(true)
        const escLit = this.pendingIncompleteEscapeLiteral()
        if (escLit) out += escLit
        this.strEscState = 'none'
        this.uHex = ''
      }
      this.mode = 'malformed'
      const combined = this.malformedPending + remaining
      const { safePrefix, pendingTail } = splitSafeStreamingPrefix(combined, matcher)
      this.malformedPending = pendingTail
      if (safePrefix.length > 0) {
        const res = restorePlaceholdersInText(safePrefix, lookup, {
          jsonStringEscape: true,
          matcher,
        })
        putBackCount += res.putBackCount
        unresolvedCount += res.unresolvedCount
        out += res.text
      }
    }

    if (this.mode === 'malformed') {
      enterMalformed(chunk)
      return { text: out, putBackCount, unresolvedCount }
    }

    const isHex = (ch: string): boolean => {
      const c = ch.charCodeAt(0)
      return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)
    }

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!
      const code = ch.charCodeAt(0)

      if (this.mode === 'struct') {
        if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
          out += ch
          continue
        }
        if (ch === '{') {
          if (!this.canStartValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.stack.push({ kind: 'object', state: 'key_or_end' })
          out += ch
          continue
        }
        if (ch === '}') {
          const top = this.stack[this.stack.length - 1]
          if (!top || top.kind !== 'object' || (top.state !== 'key_or_end' && top.state !== 'comma_or_end')) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.stack.pop()
          if (!this.advanceAfterValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          out += ch
          continue
        }
        if (ch === '[') {
          if (!this.canStartValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.stack.push({ kind: 'array', state: 'val_or_end' })
          out += ch
          continue
        }
        if (ch === ']') {
          const top = this.stack[this.stack.length - 1]
          if (!top || top.kind !== 'array' || (top.state !== 'val_or_end' && top.state !== 'comma_or_end')) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.stack.pop()
          if (!this.advanceAfterValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          out += ch
          continue
        }
        if (ch === ':') {
          const top = this.stack[this.stack.length - 1]
          if (!top || top.kind !== 'object' || top.state !== 'colon') {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          top.state = 'val'
          out += ch
          continue
        }
        if (ch === ',') {
          const top = this.stack[this.stack.length - 1]
          if (!top || top.state !== 'comma_or_end') {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          top.state = top.kind === 'object' ? 'key' : 'val'
          out += ch
          continue
        }
        if (ch === '"') {
          const top = this.stack[this.stack.length - 1]
          if (top && top.kind === 'object' && (top.state === 'key_or_end' || top.state === 'key')) {
            this.mode = 'key_str'
            this.strEscState = 'none'
            this.uHex = ''
            out += ch
            continue
          }
          if (!this.canStartValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.mode = 'val_str'
          this.strEscState = 'none'
          this.uHex = ''
          this.valDecodedPending = ''
          this.valRawUnits = []
          out += ch
          continue
        }
        if (ch === 't' || ch === 'f' || ch === 'n' || ch === '-' || (code >= 0x30 && code <= 0x39)) {
          if (!this.canStartValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.mode = 'primitive'
          this.primBuf = ch
          out += ch
          continue
        }
        enterMalformed(chunk.slice(i))
        return { text: out, putBackCount, unresolvedCount }
      }

      if (this.mode === 'primitive') {
        if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || ch === ',' || ch === '}' || ch === ']') {
          if (!JSON_PRIMITIVE_RE.test(this.primBuf) || !this.advanceAfterValue()) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.primBuf = ''
          this.mode = 'struct'
          i -= 1 // re-process delimiter in struct mode
          continue
        }
        if ((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || ch === 'E' || ch === '+' || ch === '-' || ch === '.') {
          this.primBuf += ch
          out += ch
          continue
        }
        enterMalformed(chunk.slice(i))
        return { text: out, putBackCount, unresolvedCount }
      }

      if (this.mode === 'key_str') {
        // Object keys are NEVER placeholder-substituted; pass raw JSON bytes verbatim
        if (this.strEscState === 'none') {
          if (ch === '"') {
            const top = this.stack[this.stack.length - 1]
            if (!top || top.kind !== 'object') {
              enterMalformed(chunk.slice(i))
              return { text: out, putBackCount, unresolvedCount }
            }
            top.state = 'colon'
            this.mode = 'struct'
            out += ch
            continue
          }
          if (ch === '\\') {
            this.strEscState = 'slash'
            out += ch
            continue
          }
          if (code < 0x20) {
            enterMalformed(chunk.slice(i))
            return { text: out, putBackCount, unresolvedCount }
          }
          out += ch
          continue
        }
        if (this.strEscState === 'slash') {
          if (ch === 'u') {
            this.strEscState = 'u1'
            out += ch
            continue
          }
          if ('"\\/bfnrt'.includes(ch)) {
            this.strEscState = 'none'
            out += ch
            continue
          }
          enterMalformed(chunk.slice(i))
          return { text: out, putBackCount, unresolvedCount }
        }
        if (!isHex(ch)) {
          enterMalformed(chunk.slice(i))
          return { text: out, putBackCount, unresolvedCount }
        }
        out += ch
        if (this.strEscState === 'u1') this.strEscState = 'u2'
        else if (this.strEscState === 'u2') this.strEscState = 'u3'
        else if (this.strEscState === 'u3') this.strEscState = 'u4'
        else this.strEscState = 'none'
        continue
      }

      // this.mode === 'val_str'
      if (this.strEscState === 'none') {
        if (ch === '"') {
          drainValDecoded(true)
          out += '"'
          if (!this.advanceAfterValue()) {
            enterMalformed(chunk.slice(i + 1))
            return { text: out, putBackCount, unresolvedCount }
          }
          this.mode = 'struct'
          continue
        }
        if (ch === '\\') {
          this.strEscState = 'slash'
          continue
        }
        if (code < 0x20) {
          enterMalformed(chunk.slice(i))
          return { text: out, putBackCount, unresolvedCount }
        }
        this.pushValUnit(ch, ch)
        continue
      }

      if (this.strEscState === 'slash') {
        switch (ch) {
          case '"': this.pushValUnit('"', '\\"'); this.strEscState = 'none'; break
          case '\\': this.pushValUnit('\\', '\\\\'); this.strEscState = 'none'; break
          case '/': this.pushValUnit('/', '\\/'); this.strEscState = 'none'; break
          case 'b': this.pushValUnit('\b', '\\b'); this.strEscState = 'none'; break
          case 'f': this.pushValUnit('\f', '\\f'); this.strEscState = 'none'; break
          case 'n': this.pushValUnit('\n', '\\n'); this.strEscState = 'none'; break
          case 'r': this.pushValUnit('\r', '\\r'); this.strEscState = 'none'; break
          case 't': this.pushValUnit('\t', '\\t'); this.strEscState = 'none'; break
          case 'u': this.strEscState = 'u1'; this.uHex = ''; break
          default:
            enterMalformed(`\\${chunk.slice(i)}`)
            return { text: out, putBackCount, unresolvedCount }
        }
        continue
      }

      // u1..u4 inside val_str
      if (!isHex(ch)) {
        const partial = `\\u${this.uHex}`
        this.strEscState = 'none'
        this.uHex = ''
        enterMalformed(`${partial}${chunk.slice(i)}`)
        return { text: out, putBackCount, unresolvedCount }
      }
      this.uHex += ch
      if (this.strEscState === 'u1') this.strEscState = 'u2'
      else if (this.strEscState === 'u2') this.strEscState = 'u3'
      else if (this.strEscState === 'u3') this.strEscState = 'u4'
      else {
        this.pushValUnit(String.fromCharCode(Number.parseInt(this.uHex, 16)), `\\u${this.uHex}`)
        this.uHex = ''
        this.strEscState = 'none'
      }
    }

    if (this.mode === 'val_str') {
      drainValDecoded(false)
    }
    return { text: out, putBackCount, unresolvedCount }
  }

  flush(
    lookup: (placeholder: string) => string | undefined,
    matcher: ShapedMatcher | null,
  ): { readonly text: string; readonly putBackCount: number; readonly unresolvedCount: number } {
    let out = ''
    let putBackCount = 0
    let unresolvedCount = 0
    if (this.mode === 'val_str') {
      if (this.valDecodedPending.length > 0) {
        const res = restoreJsonValueSlicePreservingRawEscapes(
          this.valDecodedPending,
          this.valRawUnits,
          lookup,
          matcher,
        )
        this.valDecodedPending = ''
        this.valRawUnits = []
        putBackCount += res.putBackCount
        unresolvedCount += res.unresolvedCount
        out += res.text
      }
      const escLit = this.pendingIncompleteEscapeLiteral()
      if (escLit) {
        out += escLit
        this.strEscState = 'none'
        this.uHex = ''
      }
      return { text: out, putBackCount, unresolvedCount }
    }
    if (this.mode === 'malformed' && this.malformedPending.length > 0) {
      const tail = this.malformedPending
      this.malformedPending = ''
      const res = restorePlaceholdersInText(tail, lookup, {
        jsonStringEscape: true,
        matcher,
      })
      putBackCount += res.putBackCount
      unresolvedCount += res.unresolvedCount
      out += res.text
      return { text: out, putBackCount, unresolvedCount }
    }
    return { text: '', putBackCount: 0, unresolvedCount: 0 }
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
        ...(kind === 'tool-call' ? { jsonRestorer: new StreamingJsonToolCallRestorer() } : {}),
        deltaPutBack: 0,
        deltaUnresolved: 0,
        blockEndPutBack: 0,
        blockEndUnresolved: 0,
      }
      blocks.set(index, st)
    } else if (kind === 'tool-call' && !st.jsonRestorer) {
      st.jsonRestorer = new StreamingJsonToolCallRestorer()
    }
    return st
  }

  const buildFlushChunk = (index: number, st: BlockStreamState): TChunk | null => {
    if (st.kind === 'tool-call' && st.jsonRestorer) {
      if (!st.jsonRestorer.hasPending()) return null
      const res = st.jsonRestorer.flush(lookup, getMatcher())
      st.deltaPutBack += res.putBackCount
      st.deltaUnresolved += res.unresolvedCount
      if (!res.text) return null
      return {
        type: 'tool-call-delta',
        index,
        id: st.toolCallId ?? '',
        ...(st.toolCallName !== undefined ? { name: st.toolCallName } : {}),
        argumentsDelta: res.text,
      } as unknown as TChunk
    }
    if (!st.pendingTail) return null
    const tail = st.pendingTail
    st.pendingTail = ''
    const res = restorePlaceholdersInText(tail, lookup, {
      matcher: getMatcher(),
    })
    st.deltaPutBack += res.putBackCount
    st.deltaUnresolved += res.unresolvedCount
    if (!res.text) return null
    if (st.kind === 'text') {
      return { type: 'text-delta', index, text: res.text } as unknown as TChunk
    }
    return { type: 'reasoning-delta', index, text: res.text } as unknown as TChunk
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
        const res = st.jsonRestorer!.feed(chunk.argumentsDelta, lookup, matcher)
        st.deltaPutBack += res.putBackCount
        st.deltaUnresolved += res.unresolvedCount
        if (res.text.length > 0) {
          yield { ...chunk, argumentsDelta: res.text }
        } else if (chunk.name !== undefined && chunk.argumentsDelta.length === 0) {
          yield chunk
        }
        continue
      }

      if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
        const existingState = blocks.get(idx)
        if (
          existingState &&
          (existingState.pendingTail.length > 0 || existingState.jsonRestorer?.hasPending())
        ) {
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
          if (st.pendingTail.length > 0 || st.jsonRestorer?.hasPending()) {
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

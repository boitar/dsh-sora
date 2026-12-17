/**
 * Pure TypeScript linear-time Thompson NFA regular expression engine for
 * `@dsh-sora/dsh-turbo-mode` Node fallback search & outline filtering (R2-I06).
 *
 * Security & performance guarantees:
 * - Strict O(N * M) lockstep NFA simulation: completely immune to catastrophic
 *   backtracking (ReDoS) on adversarial inputs like `(a+)+$` or `([a-z]+)*b`.
 * - Bounded NFA state count (`MAX_NFA_STATES = 4096`) to prevent `{m,n}`
 *   expansion memory DoS.
 * - Explicitly rejects non-regular features (backreferences `\1`, lookarounds
 *   `(?=...)` / `(?!...)` / `(?<=...)` / `(?<!...)`) fail-closed with
 *   `REGEX_REQUIRES_TURBO_HELPER`.
 * - Zero external dependencies and strictly Node 24 `stripTypeScriptTypes` safe.
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/linear-regex
 */

export const MAX_LINEAR_REGEX_LENGTH = 512
export const MAX_NFA_STATES = 4096
const MAX_QUANTIFIER_BOUND = 256

export class LinearRegexError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'LinearRegexError'
    this.code = code
  }
}

type CharPredicate = (code: number) => boolean

type NfaState =
  | { readonly kind: 'match' }
  | { readonly kind: 'split'; out1: number; out2: number }
  | { readonly kind: 'anchor'; readonly anchor: '^' | '$' | 'b' | 'B'; out: number }
  | { readonly kind: 'char'; readonly pred: CharPredicate; out: number }

interface Fragment {
  readonly start: number
  readonly outs: number[] // indices of states whose unresolved out pointers should be patched
}

// Track which pointer slot to patch: encoded as (stateIdx * 2 + slot), slot 0 = out/out1, slot 1 = out2.
function encodePatch(stateIdx: number, slot: 0 | 1 = 0): number {
  return stateIdx * 2 + slot
}

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  )
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 0xa0
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57
}

function foldAsciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code
}

function foldCharCode(code: number, caseSensitive: boolean): number {
  if (caseSensitive) return code
  if (code < 128) return foldAsciiLower(code)
  const lower = String.fromCharCode(code).toLowerCase()
  return lower.length === 1 ? lower.charCodeAt(0) : code
}

class NfaBuilder {
  readonly states: NfaState[] = []
  readonly caseSensitive: boolean

  constructor(caseSensitive: boolean) {
    this.caseSensitive = caseSensitive
  }

  private alloc(state: NfaState): number {
    if (this.states.length >= MAX_NFA_STATES) {
      throw new LinearRegexError(
        'INVALID_REQUEST',
        `Regex exceeds maximum NFA complexity (${MAX_NFA_STATES} states)`,
      )
    }
    const idx = this.states.length
    this.states.push(state)
    return idx
  }

  addChar(pred: CharPredicate): Fragment {
    const id = this.alloc({ kind: 'char', pred, out: -1 })
    return { start: id, outs: [encodePatch(id, 0)] }
  }

  addAnchor(anchor: '^' | '$' | 'b' | 'B'): Fragment {
    const id = this.alloc({ kind: 'anchor', anchor, out: -1 })
    return { start: id, outs: [encodePatch(id, 0)] }
  }

  addSplit(out1: number, out2: number): number {
    return this.alloc({ kind: 'split', out1, out2 })
  }

  addMatch(): number {
    return this.alloc({ kind: 'match' })
  }

  patch(outs: readonly number[], target: number): void {
    for (const encoded of outs) {
      const idx = encoded >> 1
      const slot = encoded & 1
      const st = this.states[idx]!
      if (st.kind === 'split') {
        if (slot === 0) st.out1 = target
        else st.out2 = target
      } else if (st.kind === 'char' || st.kind === 'anchor') {
        st.out = target
      }
    }
  }

  concat(a: Fragment | null, b: Fragment | null): Fragment | null {
    if (!a) return b
    if (!b) return a
    this.patch(a.outs, b.start)
    return { start: a.start, outs: b.outs }
  }

  alternate(a: Fragment, b: Fragment): Fragment {
    const s = this.addSplit(a.start, b.start)
    return { start: s, outs: [...a.outs, ...b.outs] }
  }

  zeroOrOne(frag: Fragment, nonGreedy: boolean): Fragment {
    const s = nonGreedy ? this.addSplit(-1, frag.start) : this.addSplit(frag.start, -1)
    const freePatch = nonGreedy ? encodePatch(s, 0) : encodePatch(s, 1)
    return { start: s, outs: [...frag.outs, freePatch] }
  }

  zeroOrMore(frag: Fragment, nonGreedy: boolean): Fragment {
    const s = nonGreedy ? this.addSplit(-1, frag.start) : this.addSplit(frag.start, -1)
    const freePatch = nonGreedy ? encodePatch(s, 0) : encodePatch(s, 1)
    this.patch(frag.outs, s)
    return { start: s, outs: [freePatch] }
  }

  oneOrMore(frag: Fragment, nonGreedy: boolean): Fragment {
    const s = nonGreedy ? this.addSplit(-1, frag.start) : this.addSplit(frag.start, -1)
    const freePatch = nonGreedy ? encodePatch(s, 0) : encodePatch(s, 1)
    this.patch(frag.outs, s)
    return { start: frag.start, outs: [freePatch] }
  }

  empty(): Fragment {
    // Epsilon pass-through using split with single target
    const s = this.addSplit(-1, -1)
    return { start: s, outs: [encodePatch(s, 0), encodePatch(s, 1)] }
  }
}

// AST nodes allow bounded {m,n} cloning cleanly before NFA construction.
type AstNode =
  | { readonly kind: 'empty' }
  | { readonly kind: 'char'; readonly pred: CharPredicate }
  | { readonly kind: 'anchor'; readonly anchor: '^' | '$' | 'b' | 'B' }
  | { readonly kind: 'concat'; readonly items: readonly AstNode[] }
  | { readonly kind: 'alt'; readonly branches: readonly AstNode[] }
  | { readonly kind: 'repeat'; readonly body: AstNode; readonly min: number; readonly max: number | null; readonly nonGreedy: boolean }

class RegexParser {
  private pos = 0
  private readonly src: string
  private readonly caseSensitive: boolean

  constructor(src: string, caseSensitive: boolean) {
    this.src = src
    this.caseSensitive = caseSensitive
  }

  parse(): AstNode {
    const ast = this.parseAlt()
    if (this.pos < this.src.length) {
      throw new LinearRegexError('INVALID_REQUEST', `Unexpected token ${JSON.stringify(this.src[this.pos])} at offset ${this.pos}`)
    }
    return ast
  }

  private parseAlt(): AstNode {
    const branches: AstNode[] = [this.parseConcat()]
    while (this.pos < this.src.length && this.src[this.pos] === '|') {
      this.pos += 1
      branches.push(this.parseConcat())
    }
    return branches.length === 1 ? branches[0]! : { kind: 'alt', branches }
  }

  private parseConcat(): AstNode {
    const items: AstNode[] = []
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]
      if (ch === '|' || ch === ')') break
      items.push(this.parseQuantified())
    }
    if (items.length === 0) return { kind: 'empty' }
    if (items.length === 1) return items[0]!
    return { kind: 'concat', items }
  }

  private parseQuantified(): AstNode {
    const atom = this.parseAtom()
    if (this.pos >= this.src.length) return atom

    const ch = this.src[this.pos]
    let min = -1
    let max: number | null = null

    if (ch === '*') {
      this.pos += 1
      min = 0
      max = null
    } else if (ch === '+') {
      this.pos += 1
      min = 1
      max = null
    } else if (ch === '?') {
      this.pos += 1
      min = 0
      max = 1
    } else if (ch === '{') {
      const parsed = this.tryParseBraceQuantifier()
      if (parsed) {
        min = parsed.min
        max = parsed.max
      }
    }

    if (min < 0) return atom
    if (atom.kind === 'anchor') {
      throw new LinearRegexError('INVALID_REQUEST', 'Quantifier cannot apply to zero-width anchor')
    }

    let nonGreedy = false
    if (this.pos < this.src.length && this.src[this.pos] === '?') {
      this.pos += 1
      nonGreedy = true
    }
    // Reject nested stacked quantifiers like a++ or a**
    if (this.pos < this.src.length && (this.src[this.pos] === '*' || this.src[this.pos] === '+' || this.src[this.pos] === '?')) {
      throw new LinearRegexError('INVALID_REQUEST', `Invalid stacked quantifier at offset ${this.pos}`)
    }
    return { kind: 'repeat', body: atom, min, max, nonGreedy }
  }

  private tryParseBraceQuantifier(): { min: number; max: number | null } | null {
    const save = this.pos
    this.pos += 1 // skip '{'
    const minStart = this.pos
    while (this.pos < this.src.length && isDigitCode(this.src.charCodeAt(this.pos))) this.pos += 1
    if (this.pos === minStart) {
      this.pos = save
      return null
    }
    const min = Number(this.src.slice(minStart, this.pos))
    let max: number | null = min

    if (this.pos < this.src.length && this.src[this.pos] === ',') {
      this.pos += 1
      const maxStart = this.pos
      while (this.pos < this.src.length && isDigitCode(this.src.charCodeAt(this.pos))) this.pos += 1
      if (this.pos === maxStart) {
        max = null
      } else {
        max = Number(this.src.slice(maxStart, this.pos))
      }
    }

    if (this.pos >= this.src.length || this.src[this.pos] !== '}') {
      this.pos = save
      return null
    }
    this.pos += 1 // skip '}'

    if (max !== null && max < min) {
      throw new LinearRegexError('INVALID_REQUEST', `Invalid quantifier {${min},${max}}: max < min`)
    }
    if (min > MAX_QUANTIFIER_BOUND || (max !== null && max > MAX_QUANTIFIER_BOUND)) {
      throw new LinearRegexError('INVALID_REQUEST', `Quantifier bound exceeds ${MAX_QUANTIFIER_BOUND}`)
    }
    return { min, max }
  }

  private parseAtom(): AstNode {
    const ch = this.src[this.pos]!
    if (ch === '^') {
      this.pos += 1
      return { kind: 'anchor', anchor: '^' }
    }
    if (ch === '$') {
      this.pos += 1
      return { kind: 'anchor', anchor: '$' }
    }
    if (ch === '.') {
      this.pos += 1
      return { kind: 'char', pred: (c) => c !== 10 && c !== 13 }
    }
    if (ch === '(') {
      this.pos += 1
      if (this.pos < this.src.length && this.src[this.pos] === '?') {
        const next = this.src[this.pos + 1]
        if (next === ':') {
          this.pos += 2
        } else if (next === '=' || next === '!' || next === '<') {
          throw new LinearRegexError(
            'REGEX_REQUIRES_TURBO_HELPER',
            'Lookaround or named group regex features are disallowed in Node fallback; use Go turbo helper or standard regular expressions',
          )
        } else {
          throw new LinearRegexError(
            'REGEX_REQUIRES_TURBO_HELPER',
            `Unsupported regex group modifier "(?${next ?? ''}" in linear NFA engine`,
          )
        }
      }
      const inner = this.parseAlt()
      if (this.pos >= this.src.length || this.src[this.pos] !== ')') {
        throw new LinearRegexError('INVALID_REQUEST', 'Unclosed "(" group in regex')
      }
      this.pos += 1
      return inner
    }
    if (ch === '[') {
      return this.parseCharClass()
    }
    if (ch === '\\') {
      return this.parseEscapeAtom()
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new LinearRegexError('INVALID_REQUEST', `Nothing to repeat before ${JSON.stringify(ch)} at offset ${this.pos}`)
    }
    this.pos += 1
    const target = foldCharCode(ch.charCodeAt(0), this.caseSensitive)
    return { kind: 'char', pred: (c) => foldCharCode(c, this.caseSensitive) === target }
  }

  private parseEscapeAtom(): AstNode {
    this.pos += 1 // skip '\'
    if (this.pos >= this.src.length) {
      throw new LinearRegexError('INVALID_REQUEST', 'Trailing backslash in regex')
    }
    const ch = this.src[this.pos]!
    if (ch >= '1' && ch <= '9') {
      throw new LinearRegexError(
        'REGEX_REQUIRES_TURBO_HELPER',
        `Backreference \\${ch} is non-regular and disallowed in Node fallback`,
      )
    }
    if (ch === 'k') {
      throw new LinearRegexError(
        'REGEX_REQUIRES_TURBO_HELPER',
        'Named backreference \\k is non-regular and disallowed in Node fallback',
      )
    }
    if (ch === 'b') {
      this.pos += 1
      return { kind: 'anchor', anchor: 'b' }
    }
    if (ch === 'B') {
      this.pos += 1
      return { kind: 'anchor', anchor: 'B' }
    }
    const pred = this.parseEscapeCharOrClass(ch)
    return { kind: 'char', pred }
  }

  private parseEscapeCharOrClass(ch: string): CharPredicate {
    this.pos += 1
    switch (ch) {
      case 'd':
        return isDigitCode
      case 'D':
        return (c) => !isDigitCode(c)
      case 'w':
        return isWordCode
      case 'W':
        return (c) => !isWordCode(c)
      case 's':
        return isSpaceCode
      case 'S':
        return (c) => !isSpaceCode(c)
      case 'n':
        return (c) => c === 10
      case 'r':
        return (c) => c === 13
      case 't':
        return (c) => c === 9
      case 'f':
        return (c) => c === 12
      case 'v':
        return (c) => c === 11
      case '0':
        return (c) => c === 0
      case 'x': {
        const hex = this.src.slice(this.pos, this.pos + 2)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new LinearRegexError('INVALID_REQUEST', `Invalid \\x escape at offset ${this.pos}`)
        }
        this.pos += 2
        const code = foldCharCode(parseInt(hex, 16), this.caseSensitive)
        return (c) => foldCharCode(c, this.caseSensitive) === code
      }
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new LinearRegexError('INVALID_REQUEST', `Invalid \\u escape at offset ${this.pos}`)
        }
        this.pos += 4
        const code = foldCharCode(parseInt(hex, 16), this.caseSensitive)
        return (c) => foldCharCode(c, this.caseSensitive) === code
      }
      default: {
        const target = foldCharCode(ch.charCodeAt(0), this.caseSensitive)
        return (c) => foldCharCode(c, this.caseSensitive) === target
      }
    }
  }

  private readClassUnit(): { readonly singleCode?: number; readonly pred: CharPredicate } {
    const ch = this.src[this.pos]!
    if (ch === '\\') {
      this.pos += 1
      if (this.pos >= this.src.length) {
        throw new LinearRegexError('INVALID_REQUEST', 'Trailing backslash inside character class')
      }
      const esc = this.src[this.pos]!
      if (esc === 'd' || esc === 'D' || esc === 'w' || esc === 'W' || esc === 's' || esc === 'S') {
        return { pred: this.parseEscapeCharOrClass(esc) }
      }
      if (esc === 'n') { this.pos += 1; return { singleCode: 10, pred: (c) => c === 10 } }
      if (esc === 'r') { this.pos += 1; return { singleCode: 13, pred: (c) => c === 13 } }
      if (esc === 't') { this.pos += 1; return { singleCode: 9, pred: (c) => c === 9 } }
      if (esc === 'f') { this.pos += 1; return { singleCode: 12, pred: (c) => c === 12 } }
      if (esc === 'v') { this.pos += 1; return { singleCode: 11, pred: (c) => c === 11 } }
      if (esc === '0') { this.pos += 1; return { singleCode: 0, pred: (c) => c === 0 } }
      if (esc === 'x') {
        this.pos += 1
        const hex = this.src.slice(this.pos, this.pos + 2)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new LinearRegexError('INVALID_REQUEST', 'Invalid \\x in char class')
        this.pos += 2
        const raw = parseInt(hex, 16)
        const folded = foldCharCode(raw, this.caseSensitive)
        return { singleCode: raw, pred: (c) => foldCharCode(c, this.caseSensitive) === folded }
      }
      if (esc === 'u') {
        this.pos += 1
        const hex = this.src.slice(this.pos, this.pos + 4)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new LinearRegexError('INVALID_REQUEST', 'Invalid \\u in char class')
        this.pos += 4
        const raw = parseInt(hex, 16)
        const folded = foldCharCode(raw, this.caseSensitive)
        return { singleCode: raw, pred: (c) => foldCharCode(c, this.caseSensitive) === folded }
      }
      this.pos += 1
      const raw = esc.charCodeAt(0)
      const folded = foldCharCode(raw, this.caseSensitive)
      return { singleCode: raw, pred: (c) => foldCharCode(c, this.caseSensitive) === folded }
    }
    this.pos += 1
    const raw = ch.charCodeAt(0)
    const folded = foldCharCode(raw, this.caseSensitive)
    return { singleCode: raw, pred: (c) => foldCharCode(c, this.caseSensitive) === folded }
  }

  private parseCharClass(): AstNode {
    this.pos += 1 // skip '['
    let negated = false
    if (this.pos < this.src.length && this.src[this.pos] === '^') {
      negated = true
      this.pos += 1
    }
    const preds: CharPredicate[] = []
    let first = true
    while (this.pos < this.src.length) {
      if (!first && this.src[this.pos] === ']') {
        this.pos += 1
        const combined: CharPredicate = (code) => {
          let hit = false
          for (let i = 0; i < preds.length; i++) {
            if (preds[i]!(code)) {
              hit = true
              break
            }
          }
          return negated ? !hit : hit
        }
        return { kind: 'char', pred: combined }
      }
      first = false
      const left = this.readClassUnit()
      if (
        left.singleCode !== undefined &&
        this.pos + 1 < this.src.length &&
        this.src[this.pos] === '-' &&
        this.src[this.pos + 1] !== ']'
      ) {
        this.pos += 1 // skip '-'
        const right = this.readClassUnit()
        if (right.singleCode === undefined) {
          throw new LinearRegexError('INVALID_REQUEST', 'Invalid character class range')
        }
        const lo = left.singleCode
        const hi = right.singleCode
        if (hi < lo) {
          throw new LinearRegexError('INVALID_REQUEST', `Out-of-order character class range ${lo}-${hi}`)
        }
        const cs = this.caseSensitive
        preds.push((code) => {
          if (code >= lo && code <= hi) return true
          if (!cs) {
            const lc = foldCharCode(code, false)
            if (lc >= foldCharCode(lo, false) && lc <= foldCharCode(hi, false)) return true
            if (code >= 65 && code <= 90) {
              const lower = code + 32
              if (lower >= lo && lower <= hi) return true
            } else if (code >= 97 && code <= 122) {
              const upper = code - 32
              if (upper >= lo && upper <= hi) return true
            }
          }
          return false
        })
      } else {
        preds.push(left.pred)
      }
    }
    throw new LinearRegexError('INVALID_REQUEST', 'Unclosed "[" character class in regex')
  }
}

function buildAst(builder: NfaBuilder, node: AstNode): Fragment {
  switch (node.kind) {
    case 'empty':
      return builder.empty()
    case 'char':
      return builder.addChar(node.pred)
    case 'anchor':
      return builder.addAnchor(node.anchor)
    case 'concat': {
      let acc: Fragment | null = null
      for (const item of node.items) {
        acc = builder.concat(acc, buildAst(builder, item))
      }
      return acc ?? builder.empty()
    }
    case 'alt': {
      let acc = buildAst(builder, node.branches[0]!)
      for (let i = 1; i < node.branches.length; i++) {
        acc = builder.alternate(acc, buildAst(builder, node.branches[i]!))
      }
      return acc
    }
    case 'repeat': {
      if (node.min === 0 && node.max === null) {
        return builder.zeroOrMore(buildAst(builder, node.body), node.nonGreedy)
      }
      if (node.min === 1 && node.max === null) {
        return builder.oneOrMore(buildAst(builder, node.body), node.nonGreedy)
      }
      if (node.min === 0 && node.max === 1) {
        return builder.zeroOrOne(buildAst(builder, node.body), node.nonGreedy)
      }
      // Bounded {min, max}: expand required copies + optional/star tail within MAX_NFA_STATES.
      let acc: Fragment | null = null
      for (let i = 0; i < node.min; i++) {
        acc = builder.concat(acc, buildAst(builder, node.body))
      }
      if (node.max === null) {
        acc = builder.concat(acc, builder.zeroOrMore(buildAst(builder, node.body), node.nonGreedy))
      } else {
        for (let i = node.min; i < node.max; i++) {
          acc = builder.concat(acc, builder.zeroOrOne(buildAst(builder, node.body), node.nonGreedy))
        }
      }
      return acc ?? builder.empty()
    }
  }
}

export class CompiledLinearRegex {
  readonly pattern: string
  readonly caseSensitive: boolean
  private readonly states: readonly NfaState[]
  private readonly startState: number

  // Reusable simulation buffers (zero allocations per character in single-threaded JS)
  private readonly curStamp: Int32Array
  private readonly curStartIdx: Int32Array
  private readonly nextStamp: Int32Array
  private readonly nextStartIdx: Int32Array
  private curList: number[] = []
  private nextList: number[] = []
  private stamp = 1

  constructor(pattern: string, caseSensitive: boolean, states: readonly NfaState[], startState: number) {
    this.pattern = pattern
    this.caseSensitive = caseSensitive
    this.states = states
    this.startState = startState
    const n = states.length
    this.curStamp = new Int32Array(n)
    this.curStartIdx = new Int32Array(n)
    this.nextStamp = new Int32Array(n)
    this.nextStartIdx = new Int32Array(n)
  }

  private bumpStamp(): number {
    this.stamp += 1
    if (this.stamp >= 0x7ffffff0) {
      this.curStamp.fill(0)
      this.nextStamp.fill(0)
      this.stamp = 1
    }
    return this.stamp
  }

  private addState(
    list: number[],
    stamps: Int32Array,
    starts: Int32Array,
    gen: number,
    stateIdx: number,
    startIdx: number,
    text: string,
    pos: number,
  ): void {
    // Iterative explicit stack prevents JS call-stack overflow on deep epsilon graphs.
    const stack: number[] = [stateIdx]
    while (stack.length > 0) {
      const idx = stack.pop()!
      if (idx < 0 || idx >= this.states.length) continue
      if (stamps[idx] === gen) {
        if (startIdx < starts[idx]!) {
          starts[idx] = startIdx
        }
        continue
      }
      stamps[idx] = gen
      starts[idx] = startIdx

      const st = this.states[idx]!
      if (st.kind === 'split') {
        if (st.out2 >= 0) stack.push(st.out2)
        if (st.out1 >= 0) stack.push(st.out1)
        continue
      }
      if (st.kind === 'anchor') {
        let ok = false
        if (st.anchor === '^') {
          ok = pos === 0
        } else if (st.anchor === '$') {
          ok = pos === text.length
        } else {
          const prevW = pos > 0 && isWordCode(text.charCodeAt(pos - 1))
          const nextW = pos < text.length && isWordCode(text.charCodeAt(pos))
          ok = st.anchor === 'b' ? prevW !== nextW : prevW === nextW
        }
        if (ok && st.out >= 0) {
          stack.push(st.out)
        }
        continue
      }
      list.push(idx)
    }
  }

  /**
   * Return the 0-based start index of the leftmost match in `text`, or `-1`.
   * Guaranteed worst-case O(text.length * states.length) time (zero backtracking).
   */
  findIndex(text: string): number {
    const len = text.length
    let curList = this.curList
    let nextList = this.nextList
    let curStamp = this.curStamp
    let curStart = this.curStartIdx
    let nextStamp = this.nextStamp
    let nextStart = this.nextStartIdx

    curList.length = 0
    let gen = this.bumpStamp()
    let bestMatchStart = -1

    for (let pos = 0; pos <= len; pos++) {
      // Only spawn a new thread at `pos` if it could still beat an existing match start.
      if (bestMatchStart === -1 || pos < bestMatchStart) {
        this.addState(curList, curStamp, curStart, gen, this.startState, pos, text, pos)
      }

      // Check for matches & earliest surviving thread start
      let minActiveStart = len + 1
      for (let i = 0; i < curList.length; i++) {
        const idx = curList[i]!
        const sStart = curStart[idx]!
        const st = this.states[idx]!
        if (st.kind === 'match') {
          if (bestMatchStart === -1 || sStart < bestMatchStart) {
            bestMatchStart = sStart
          }
        } else if (sStart < minActiveStart) {
          minActiveStart = sStart
        }
      }

      // If we already found a match whose start <= every active thread, we are done!
      if (bestMatchStart !== -1 && bestMatchStart <= minActiveStart) {
        return bestMatchStart
      }
      if (pos === len) break

      // Advance all active character states on text[pos]
      const code = text.charCodeAt(pos)
      nextList.length = 0
      const nextGen = this.bumpStamp()
      for (let i = 0; i < curList.length; i++) {
        const idx = curList[i]!
        const sStart = curStart[idx]!
        if (bestMatchStart !== -1 && sStart >= bestMatchStart) continue
        const st = this.states[idx]!
        if (st.kind === 'char' && st.pred(code)) {
          this.addState(nextList, nextStamp, nextStart, nextGen, st.out, sStart, text, pos + 1)
        }
      }

      // Swap cur <-> next
      const tmpL = curList; curList = nextList; nextList = tmpL
      const tmpS = curStamp; curStamp = nextStamp; nextStamp = tmpS
      const tmpI = curStart; curStart = nextStart; nextStart = tmpI
      gen = nextGen
    }

    return bestMatchStart
  }

  test(text: string): boolean {
    return this.findIndex(text) >= 0
  }
}

/**
 * Compile a user-provided regular expression into a guaranteed linear-time
 * Thompson NFA matcher (R2-I06).
 */
export function compileLinearRegex(pattern: string, caseSensitive: boolean = true): CompiledLinearRegex {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new LinearRegexError('INVALID_REQUEST', 'Regex pattern must be a non-empty string')
  }
  if (pattern.length > MAX_LINEAR_REGEX_LENGTH) {
    throw new LinearRegexError('INVALID_REQUEST', `Regex pattern exceeds ${MAX_LINEAR_REGEX_LENGTH} character limit`)
  }
  const parser = new RegexParser(pattern, caseSensitive)
  const ast = parser.parse()
  const builder = new NfaBuilder(caseSensitive)
  const frag = buildAst(builder, ast)
  const matchState = builder.addMatch()
  builder.patch(frag.outs, matchState)
  return new CompiledLinearRegex(pattern, caseSensitive, builder.states, frag.start)
}

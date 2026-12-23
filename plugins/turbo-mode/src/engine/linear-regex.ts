/**
 * Pure TypeScript Unicode-code-point linear-time Thompson NFA regular expression
 * engine for `@dsh-sora/dsh-turbo-mode` Node fallback search & outline filtering
 * (R2-I06, Important-01).
 *
 * Security & correctness guarantees:
 * - Strict O(N * M) lockstep NFA simulation: completely immune to catastrophic
 *   backtracking (ReDoS) on adversarial inputs like `(a+)+$` or `([a-z]+)*b`.
 * - Operates natively on Unicode code points (supplementary planes such as `😀`
 *   are single code points, never split UTF-16 surrogates) and handles Unicode
 *   case folding including Greek `Σ`/`σ`/`ς`.
 * - Enforces UTF-8 byte pattern ceiling (`MAX_LINEAR_REGEX_BYTES = 512`),
 *   bounded NFA state count (`MAX_NFA_STATES = 4096`), sorted/merged character
 *   class intervals with O(log R) binary search, and a hard per-line simulation
 *   step cap (`MAX_NFA_STEPS_PER_LINE`).
 * - Strictly rejects unsupported/non-regular syntax (`\1..\9`, `\k<...>`,
 *   `(?=...)`/`(?!...)`/`(?<=...)`/`(?<!...)`, `\A`/`\z`/`\Z`/`\b`/`\B`,
 *   `\p{...}`/`\P{...}`, and ANY unknown ASCII letter escape like `\q`) fail-closed
 *   with `REGEX_REQUIRES_TURBO_HELPER` instead of silently matching literals.
 * - Zero external dependencies and strictly Node 24 `stripTypeScriptTypes` safe.
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/linear-regex
 */

export const MAX_LINEAR_REGEX_LENGTH = 512
export const MAX_NFA_STATES = 4096
export const MAX_NFA_STEPS_PER_LINE = 2_000_000
const MAX_QUANTIFIER_BOUND = 256
const MAX_UNICODE_CODEPOINT = 0x10ffff

export class LinearRegexError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'LinearRegexError'
    this.code = code
  }
}

interface StepBudget {
  steps: number
  readonly limit: number
}

type CharPredicate = (cp: number, budget: StepBudget) => boolean

type NfaState =
  | { readonly kind: 'match' }
  | { readonly kind: 'split'; out1: number; out2: number }
  | { readonly kind: 'anchor'; readonly anchor: '^' | '$'; out: number }
  | { readonly kind: 'char'; readonly pred: CharPredicate; out: number }

interface Fragment {
  readonly start: number
  readonly outs: number[]
}

function encodePatch(stateIdx: number, slot: 0 | 1 = 0): number {
  return stateIdx * 2 + slot
}

function isDigitCode(cp: number): boolean {
  return cp >= 48 && cp <= 57
}

function isAsciiLetter(cp: number): boolean {
  return (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)
}

function isWordCode(cp: number): boolean {
  return isDigitCode(cp) || isAsciiLetter(cp) || cp === 95
}

function isSpaceCode(cp: number): boolean {
  return cp === 32 || cp === 9 || cp === 10 || cp === 13 || cp === 12 || cp === 11 || cp === 0xa0
}

function isHexDigit(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 70) || (cp >= 97 && cp <= 102)
}

/**
 * Code points excluded from Unicode Simple Case Folding (`CaseFolding.txt` C+S):
 * Turkish `İ` (U+0130) and dotless `ı` (U+0131) do NOT fold to ASCII `I`/`i` (I04).
 */
const NON_SIMPLE_FOLD_CODEPOINTS = new Set<number>([0x0130, 0x0131])

/**
 * Canonical Unicode Simple Case Folding multi-way mapping (covers ASCII,
 * Greek `Σ`/`σ`/`ς`, Kelvin `K`/`k`, long s `ſ`/`s`, micro `µ`/`μ`, `ẛ`/`ṡ`, etc.).
 */
const SPECIAL_CASE_FOLD = new Map<number, number>([
  [0x03c2, 0x03c3], // Greek final sigma ς -> σ
  [0x03a3, 0x03c3], // Greek capital Σ -> σ
  [0x017f, 0x0073], // Latin small long s ſ -> s
  [0x212a, 0x006b], // Kelvin sign K -> k
  [0x00b5, 0x03bc], // Micro sign µ -> μ
  [0x03d0, 0x03b2], // Greek beta symbol ϐ -> β
  [0x03d1, 0x03b8], // Greek theta symbol ϑ -> θ
  [0x03d5, 0x03c6], // Greek phi symbol ϕ -> φ
  [0x03d6, 0x03c0], // Greek pi symbol ϖ -> π
  [0x03f0, 0x03ba], // Greek kappa symbol ϰ -> κ
  [0x03f1, 0x03c1], // Greek rho symbol ϱ -> ρ
  [0x03f5, 0x03b5], // Greek lunate epsilon ϵ -> ε
  [0x1e9b, 0x1e61], // Latin small long s with dot above ẛ -> ṡ
  [0x1e60, 0x1e61], // Latin capital S with dot above Ṡ -> ṡ
])

function foldCodePoint(cp: number, caseSensitive: boolean): number {
  if (caseSensitive) return cp
  if (cp >= 65 && cp <= 90) return cp + 32
  if (cp < 128 || NON_SIMPLE_FOLD_CODEPOINTS.has(cp)) return cp
  const special = SPECIAL_CASE_FOLD.get(cp)
  if (special !== undefined) return special
  const lower = String.fromCodePoint(cp).toLowerCase()
  const lowerCp = lower.codePointAt(0)
  if (lowerCp !== undefined && lower.length === (lowerCp > 0xffff ? 2 : 1) && !NON_SIMPLE_FOLD_CODEPOINTS.has(lowerCp)) {
    const folded = SPECIAL_CASE_FOLD.get(lowerCp)
    return folded !== undefined ? folded : lowerCp
  }
  return cp
}

/**
 * Return exact Unicode Simple Case Folding equivalence class for `cp` (I04).
 * Uses round-trip verification (`foldCodePoint(ucp, false) === base`) so
 * Turkish dotless `ı` (U+0131) NEVER falsely folds to `I` and `İ` NEVER folds to `i`.
 */
function simpleFoldEquivalents(cp: number): readonly number[] {
  if (NON_SIMPLE_FOLD_CODEPOINTS.has(cp)) {
    return [cp]
  }
  const base = foldCodePoint(cp, false)
  const eq = new Set<number>([cp, base])
  if (base >= 97 && base <= 122) {
    eq.add(base - 32)
  } else {
    const upper = String.fromCodePoint(base).toUpperCase()
    const ucp = upper.codePointAt(0)
    if (
      ucp !== undefined &&
      upper.length === (ucp > 0xffff ? 2 : 1) &&
      !NON_SIMPLE_FOLD_CODEPOINTS.has(ucp) &&
      foldCodePoint(ucp, false) === base
    ) {
      eq.add(ucp)
    }
  }
  for (const [alias, target] of SPECIAL_CASE_FOLD.entries()) {
    if (target === base) eq.add(alias)
  }
  return [...eq]
}

interface CodePointInterval {
  readonly lo: number
  readonly hi: number
}

function mergeIntervals(raw: readonly CodePointInterval[]): CodePointInterval[] {
  if (raw.length <= 1) return [...raw]
  const sorted = [...raw].sort((a, b) => (a.lo !== b.lo ? a.lo - b.lo : a.hi - b.hi))
  const merged: CodePointInterval[] = [sorted[0]!]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (cur.lo <= prev.hi + 1) {
      merged[merged.length - 1] = { lo: prev.lo, hi: Math.max(prev.hi, cur.hi) }
    } else {
      merged.push(cur)
    }
  }
  return merged
}

function inMergedIntervals(intervals: readonly CodePointInterval[], cp: number): boolean {
  let lo = 0
  let hi = intervals.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const iv = intervals[mid]!
    if (cp < iv.lo) {
      hi = mid - 1
    } else if (cp > iv.hi) {
      lo = mid + 1
    } else {
      return true
    }
  }
  return false
}

function toCodePoints(str: string): { readonly cps: number[]; readonly utf16Offsets: number[] } {
  const cps: number[] = []
  const utf16Offsets: number[] = []
  let i = 0
  while (i < str.length) {
    const cp = str.codePointAt(i)!
    cps.push(cp)
    utf16Offsets.push(i)
    i += cp > 0xffff ? 2 : 1
  }
  return { cps, utf16Offsets }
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

  addAnchor(anchor: '^' | '$'): Fragment {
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
    const s = this.addSplit(-1, -1)
    return { start: s, outs: [encodePatch(s, 0), encodePatch(s, 1)] }
  }
}

type AstNode =
  | { readonly kind: 'empty' }
  | { readonly kind: 'char'; readonly pred: CharPredicate }
  | { readonly kind: 'anchor'; readonly anchor: '^' | '$' }
  | { readonly kind: 'concat'; readonly items: readonly AstNode[] }
  | { readonly kind: 'alt'; readonly branches: readonly AstNode[] }
  | { readonly kind: 'repeat'; readonly body: AstNode; readonly min: number; readonly max: number | null; readonly nonGreedy: boolean }

// Explicitly unsupported escape letters (always rejected fail-closed with REGEX_REQUIRES_TURBO_HELPER).
const UNSUPPORTED_FEATURE_ESCAPES = new Set<string>([
  'A', 'z', 'Z', 'b', 'B', 'p', 'P', 'k', 'c', 'g', 'G', 'N', 'R', 'X',
])

class RegexParser {
  private pos = 0
  private readonly cps: readonly number[]
  private readonly caseSensitive: boolean

  constructor(src: string, caseSensitive: boolean) {
    this.cps = toCodePoints(src).cps
    this.caseSensitive = caseSensitive
  }

  parse(): AstNode {
    const ast = this.parseAlt()
    if (this.pos < this.cps.length) {
      throw new LinearRegexError(
        'INVALID_REQUEST',
        `Unexpected token ${JSON.stringify(String.fromCodePoint(this.cps[this.pos]!))} at code-point offset ${this.pos}`,
      )
    }
    return ast
  }

  private parseAlt(): AstNode {
    const branches: AstNode[] = [this.parseConcat()]
    while (this.pos < this.cps.length && this.cps[this.pos] === 124 /* '|' */) {
      this.pos += 1
      branches.push(this.parseConcat())
    }
    return branches.length === 1 ? branches[0]! : { kind: 'alt', branches }
  }

  private parseConcat(): AstNode {
    const items: AstNode[] = []
    while (this.pos < this.cps.length) {
      const cp = this.cps[this.pos]!
      if (cp === 124 /* '|' */ || cp === 41 /* ')' */) break
      items.push(this.parseQuantified())
    }
    if (items.length === 0) return { kind: 'empty' }
    if (items.length === 1) return items[0]!
    return { kind: 'concat', items }
  }

  private parseQuantified(): AstNode {
    const atom = this.parseAtom()
    if (this.pos >= this.cps.length) return atom

    const cp = this.cps[this.pos]!
    let min = -1
    let max: number | null = null

    if (cp === 42 /* '*' */) {
      this.pos += 1
      min = 0
      max = null
    } else if (cp === 43 /* '+' */) {
      this.pos += 1
      min = 1
      max = null
    } else if (cp === 63 /* '?' */) {
      this.pos += 1
      min = 0
      max = 1
    } else if (cp === 123 /* '{' */) {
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
    if (this.pos < this.cps.length && this.cps[this.pos] === 63 /* '?' */) {
      this.pos += 1
      nonGreedy = true
    }
    if (
      this.pos < this.cps.length &&
      (this.cps[this.pos] === 42 || this.cps[this.pos] === 43 || this.cps[this.pos] === 63)
    ) {
      throw new LinearRegexError('INVALID_REQUEST', `Invalid stacked quantifier at offset ${this.pos}`)
    }
    return { kind: 'repeat', body: atom, min, max, nonGreedy }
  }

  private readDigits(): string {
    let out = ''
    while (this.pos < this.cps.length && isDigitCode(this.cps[this.pos]!)) {
      out += String.fromCharCode(this.cps[this.pos]!)
      this.pos += 1
    }
    return out
  }

  private tryParseBraceQuantifier(): { min: number; max: number | null } | null {
    const save = this.pos
    this.pos += 1 // skip '{'
    const minStr = this.readDigits()
    if (minStr.length === 0) {
      this.pos = save
      return null
    }
    const min = Number(minStr)
    let max: number | null = min

    if (this.pos < this.cps.length && this.cps[this.pos] === 44 /* ',' */) {
      this.pos += 1
      const maxStr = this.readDigits()
      max = maxStr.length === 0 ? null : Number(maxStr)
    }

    if (this.pos >= this.cps.length || this.cps[this.pos] !== 125 /* '}' */) {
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
    const cp = this.cps[this.pos]!
    if (cp === 94 /* '^' */) {
      this.pos += 1
      return { kind: 'anchor', anchor: '^' }
    }
    if (cp === 36 /* '$' */) {
      this.pos += 1
      return { kind: 'anchor', anchor: '$' }
    }
    if (cp === 46 /* '.' */) {
      this.pos += 1
      return { kind: 'char', pred: (c) => c !== 10 && c !== 13 }
    }
    if (cp === 40 /* '(' */) {
      this.pos += 1
      if (this.pos < this.cps.length && this.cps[this.pos] === 63 /* '?' */) {
        const nextCp = this.cps[this.pos + 1]
        if (nextCp === 58 /* ':' */) {
          this.pos += 2
        } else {
          const nextCh = nextCp !== undefined ? String.fromCodePoint(nextCp) : ''
          throw new LinearRegexError(
            'REGEX_REQUIRES_TURBO_HELPER',
            `Unsupported regex group modifier "(?${nextCh}" in Node fallback; use Go turbo helper`,
          )
        }
      }
      const inner = this.parseAlt()
      if (this.pos >= this.cps.length || this.cps[this.pos] !== 41 /* ')' */) {
        throw new LinearRegexError('INVALID_REQUEST', 'Unclosed "(" group in regex')
      }
      this.pos += 1
      return inner
    }
    if (cp === 91 /* '[' */) {
      return this.parseCharClass()
    }
    if (cp === 92 /* '\\' */) {
      return this.parseEscapeAtom()
    }
    if (cp === 42 || cp === 43 || cp === 63) {
      throw new LinearRegexError(
        'INVALID_REQUEST',
        `Nothing to repeat before ${JSON.stringify(String.fromCodePoint(cp))} at offset ${this.pos}`,
      )
    }
    this.pos += 1
    const target = foldCodePoint(cp, this.caseSensitive)
    const cs = this.caseSensitive
    return { kind: 'char', pred: (c) => foldCodePoint(c, cs) === target }
  }

  private readHexDigits(count: number, label: string): number {
    if (this.pos + count > this.cps.length) {
      throw new LinearRegexError('INVALID_REQUEST', `Invalid ${label} escape at offset ${this.pos}`)
    }
    let hex = ''
    for (let i = 0; i < count; i++) {
      const c = this.cps[this.pos + i]!
      if (!isHexDigit(c)) {
        throw new LinearRegexError('INVALID_REQUEST', `Invalid ${label} escape at offset ${this.pos}`)
      }
      hex += String.fromCharCode(c)
    }
    this.pos += count
    return parseInt(hex, 16)
  }

  private readUnicodeEscape(): number {
    if (this.pos < this.cps.length && this.cps[this.pos] === 123 /* '{' */) {
      this.pos += 1
      let hex = ''
      while (this.pos < this.cps.length && this.cps[this.pos] !== 125 /* '}' */) {
        const c = this.cps[this.pos]!
        if (!isHexDigit(c) || hex.length >= 6) {
          throw new LinearRegexError('INVALID_REQUEST', `Invalid \\u{...} escape at offset ${this.pos}`)
        }
        hex += String.fromCharCode(c)
        this.pos += 1
      }
      if (hex.length === 0 || this.pos >= this.cps.length || this.cps[this.pos] !== 125) {
        throw new LinearRegexError('INVALID_REQUEST', 'Unclosed \\u{...} escape')
      }
      this.pos += 1 // skip '}'
      const val = parseInt(hex, 16)
      if (val > MAX_UNICODE_CODEPOINT) {
        throw new LinearRegexError('INVALID_REQUEST', `Unicode code point out of range: 0x${hex}`)
      }
      return val
    }
    return this.readHexDigits(4, '\\u')
  }

  private parseEscapeAtom(): AstNode {
    this.pos += 1 // skip '\'
    if (this.pos >= this.cps.length) {
      throw new LinearRegexError('INVALID_REQUEST', 'Trailing backslash in regex')
    }
    const escCp = this.cps[this.pos]!
    if (escCp >= 49 && escCp <= 57 /* '1'..'9' */) {
      throw new LinearRegexError(
        'REGEX_REQUIRES_TURBO_HELPER',
        `Backreference \\${String.fromCharCode(escCp)} is non-regular and disallowed in Node fallback`,
      )
    }
    const escCh = String.fromCodePoint(escCp)
    if (UNSUPPORTED_FEATURE_ESCAPES.has(escCh)) {
      throw new LinearRegexError(
        'REGEX_REQUIRES_TURBO_HELPER',
        `Unsupported regex escape \\${escCh} in Node fallback; use Go turbo helper`,
      )
    }
    const pred = this.parseSupportedEscape(escCp, escCh)
    return { kind: 'char', pred }
  }

  private parseSupportedEscape(escCp: number, escCh: string): CharPredicate {
    this.pos += 1
    switch (escCh) {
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
        const raw = this.readHexDigits(2, '\\x')
        const target = foldCodePoint(raw, this.caseSensitive)
        const cs = this.caseSensitive
        return (c) => foldCodePoint(c, cs) === target
      }
      case 'u': {
        const raw = this.readUnicodeEscape()
        const target = foldCodePoint(raw, this.caseSensitive)
        const cs = this.caseSensitive
        return (c) => foldCodePoint(c, cs) === target
      }
      default: {
        // Strictly reject ALL unknown ASCII letter escapes (e.g. `\q`) fail-closed (Important-01)!
        if (isAsciiLetter(escCp)) {
          throw new LinearRegexError(
            'REGEX_REQUIRES_TURBO_HELPER',
            `Unsupported or unknown escape \\${escCh} in Node fallback`,
          )
        }
        const target = foldCodePoint(escCp, this.caseSensitive)
        const cs = this.caseSensitive
        return (c) => foldCodePoint(c, cs) === target
      }
    }
  }

  private readClassUnit(): { readonly singleCode?: number; readonly pred?: CharPredicate } {
    const cp = this.cps[this.pos]!
    if (cp === 92 /* '\\' */) {
      this.pos += 1
      if (this.pos >= this.cps.length) {
        throw new LinearRegexError('INVALID_REQUEST', 'Trailing backslash inside character class')
      }
      const escCp = this.cps[this.pos]!
      const escCh = String.fromCodePoint(escCp)
      if (escCp >= 49 && escCp <= 57) {
        throw new LinearRegexError(
          'REGEX_REQUIRES_TURBO_HELPER',
          `Unsupported numeric escape \\${escCh} inside character class`,
        )
      }
      if (UNSUPPORTED_FEATURE_ESCAPES.has(escCh)) {
        throw new LinearRegexError(
          'REGEX_REQUIRES_TURBO_HELPER',
          `Unsupported escape \\${escCh} inside character class`,
        )
      }
      if (escCh === 'd' || escCh === 'D' || escCh === 'w' || escCh === 'W' || escCh === 's' || escCh === 'S') {
        return { pred: this.parseSupportedEscape(escCp, escCh) }
      }
      if (escCh === 'n') { this.pos += 1; return { singleCode: 10 } }
      if (escCh === 'r') { this.pos += 1; return { singleCode: 13 } }
      if (escCh === 't') { this.pos += 1; return { singleCode: 9 } }
      if (escCh === 'f') { this.pos += 1; return { singleCode: 12 } }
      if (escCh === 'v') { this.pos += 1; return { singleCode: 11 } }
      if (escCh === '0') { this.pos += 1; return { singleCode: 0 } }
      if (escCh === 'x') {
        this.pos += 1
        return { singleCode: this.readHexDigits(2, '\\x') }
      }
      if (escCh === 'u') {
        this.pos += 1
        return { singleCode: this.readUnicodeEscape() }
      }
      if (isAsciiLetter(escCp)) {
        throw new LinearRegexError(
          'REGEX_REQUIRES_TURBO_HELPER',
          `Unsupported or unknown escape \\${escCh} inside character class`,
        )
      }
      this.pos += 1
      return { singleCode: escCp }
    }
    this.pos += 1
    return { singleCode: cp }
  }

  private addSingleCodeIntervals(intervals: CodePointInterval[], cp: number): void {
    intervals.push({ lo: cp, hi: cp })
  }

  private addRangeIntervals(intervals: CodePointInterval[], lo: number, hi: number): void {
    // Store exact raw intervals (no >4096 approximation!). Case-insensitive matching
    // evaluates `simpleFoldEquivalents(cp)` against merged intervals in O(log R) at match time (I04).
    intervals.push({ lo, hi })
  }

  private parseCharClass(): AstNode {
    this.pos += 1 // skip '['
    let negated = false
    if (this.pos < this.cps.length && this.cps[this.pos] === 94 /* '^' */) {
      negated = true
      this.pos += 1
    }
    const rawIntervals: CodePointInterval[] = []
    const extraPreds: CharPredicate[] = []
    let first = true
    while (this.pos < this.cps.length) {
      if (!first && this.cps[this.pos] === 93 /* ']' */) {
        this.pos += 1
        const merged = mergeIntervals(rawIntervals)
        const cs = this.caseSensitive
        const hasExtra = extraPreds.length > 0
        const hasIntervals = merged.length > 0
        const combined: CharPredicate = (cp, budget) => {
          let hit = false
          if (hasIntervals) {
            hit = inMergedIntervals(merged, cp)
            if (!hit && !cs) {
              const eqs = simpleFoldEquivalents(cp)
              for (let i = 0; i < eqs.length; i++) {
                budget.steps += 1
                if (budget.steps > budget.limit) {
                  throw new LinearRegexError(
                    'REGEX_REQUIRES_TURBO_HELPER',
                    `Linear regex simulation exceeded ${budget.limit} step budget`,
                  )
                }
                const candidate = eqs[i]!
                if (candidate !== cp && inMergedIntervals(merged, candidate)) {
                  hit = true
                  break
                }
              }
            }
          }
          if (!hit && hasExtra) {
            for (let i = 0; i < extraPreds.length; i++) {
              // Charge every extra predicate evaluation against shared step budget (I04).
              budget.steps += 1
              if (budget.steps > budget.limit) {
                throw new LinearRegexError(
                  'REGEX_REQUIRES_TURBO_HELPER',
                  `Linear regex simulation exceeded ${budget.limit} step budget`,
                )
              }
              if (extraPreds[i]!(cp, budget)) {
                hit = true
                break
              }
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
        this.pos + 1 < this.cps.length &&
        this.cps[this.pos] === 45 /* '-' */ &&
        this.cps[this.pos + 1] !== 93 /* ']' */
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
        this.addRangeIntervals(rawIntervals, lo, hi)
      } else if (left.singleCode !== undefined) {
        this.addSingleCodeIntervals(rawIntervals, left.singleCode)
      } else if (left.pred) {
        extraPreds.push(left.pred)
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
    cpLen: number,
    pos: number,
    budget: StepBudget,
  ): void {
    const stack: number[] = [stateIdx]
    while (stack.length > 0) {
      budget.steps += 1
      if (budget.steps > budget.limit) {
        throw new LinearRegexError(
          'REGEX_REQUIRES_TURBO_HELPER',
          `Linear regex simulation exceeded ${budget.limit} step budget`,
        )
      }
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
        const ok = st.anchor === '^' ? pos === 0 : pos === cpLen
        if (ok && st.out >= 0) {
          stack.push(st.out)
        }
        continue
      }
      list.push(idx)
    }
  }

  /**
   * Return the 0-based UTF-16 start offset of the leftmost match in `text`, or `-1`.
   * Executes natively on Unicode code points with guaranteed linear worst-case time
   * and a hard per-line step budget (R2-I06, Important-01).
   */
  findIndex(text: string, maxSteps: number = MAX_NFA_STEPS_PER_LINE): number {
    const { cps, utf16Offsets } = toCodePoints(text)
    const cpLen = cps.length
    let curList = this.curList
    let nextList = this.nextList
    let curStamp = this.curStamp
    let curStart = this.curStartIdx
    let nextStamp = this.nextStamp
    let nextStart = this.nextStartIdx

    curList.length = 0
    let gen = this.bumpStamp()
    let bestMatchCpStart = -1
    const budget: StepBudget = { steps: 0, limit: Math.max(1, maxSteps) }

    for (let pos = 0; pos <= cpLen; pos++) {
      if (bestMatchCpStart === -1 || pos < bestMatchCpStart) {
        this.addState(curList, curStamp, curStart, gen, this.startState, pos, cpLen, pos, budget)
      }

      let minActiveStart = cpLen + 1
      for (let i = 0; i < curList.length; i++) {
        const idx = curList[i]!
        const sStart = curStart[idx]!
        const st = this.states[idx]!
        if (st.kind === 'match') {
          if (bestMatchCpStart === -1 || sStart < bestMatchCpStart) {
            bestMatchCpStart = sStart
          }
        } else if (sStart < minActiveStart) {
          minActiveStart = sStart
        }
      }

      if (bestMatchCpStart !== -1 && bestMatchCpStart <= minActiveStart) {
        return bestMatchCpStart < utf16Offsets.length ? utf16Offsets[bestMatchCpStart]! : text.length
      }
      if (pos === cpLen) break

      const cp = cps[pos]!
      nextList.length = 0
      const nextGen = this.bumpStamp()
      for (let i = 0; i < curList.length; i++) {
        budget.steps += 1
        if (budget.steps > budget.limit) {
          throw new LinearRegexError(
            'REGEX_REQUIRES_TURBO_HELPER',
            `Linear regex simulation exceeded ${budget.limit} step budget`,
          )
        }
        const idx = curList[i]!
        const sStart = curStart[idx]!
        if (bestMatchCpStart !== -1 && sStart >= bestMatchCpStart) continue
        const st = this.states[idx]!
        if (st.kind === 'char' && st.pred(cp, budget)) {
          this.addState(nextList, nextStamp, nextStart, nextGen, st.out, sStart, cpLen, pos + 1, budget)
        }
      }

      const tmpL = curList; curList = nextList; nextList = tmpL
      const tmpS = curStamp; curStamp = nextStamp; nextStamp = tmpS
      const tmpI = curStart; curStart = nextStart; nextStart = tmpI
      gen = nextGen
    }

    if (bestMatchCpStart === -1) return -1
    return bestMatchCpStart < utf16Offsets.length ? utf16Offsets[bestMatchCpStart]! : text.length
  }

  test(text: string, maxSteps: number = MAX_NFA_STEPS_PER_LINE): boolean {
    return this.findIndex(text, maxSteps) >= 0
  }
}

/**
 * Compile a user-provided regular expression into a guaranteed Unicode-safe,
 * linear-time Thompson NFA matcher (R2-I06, Important-01).
 */
export function compileLinearRegex(pattern: string, caseSensitive: boolean = true): CompiledLinearRegex {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new LinearRegexError('INVALID_REQUEST', 'Regex pattern must be a non-empty string')
  }
  // Enforce UTF-8 byte ceiling aligned with Go (rejects 171×'界' = 513 bytes, Important-01).
  if (Buffer.byteLength(pattern, 'utf8') > MAX_LINEAR_REGEX_LENGTH) {
    throw new LinearRegexError(
      'INVALID_REQUEST',
      `Regex pattern exceeds ${MAX_LINEAR_REGEX_LENGTH} UTF-8 byte limit`,
    )
  }
  const parser = new RegexParser(pattern, caseSensitive)
  const ast = parser.parse()
  const builder = new NfaBuilder(caseSensitive)
  const frag = buildAst(builder, ast)
  const matchState = builder.addMatch()
  builder.patch(frag.outs, matchState)
  return new CompiledLinearRegex(pattern, caseSensitive, builder.states, frag.start)
}

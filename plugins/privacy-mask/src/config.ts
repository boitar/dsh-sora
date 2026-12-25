/**
 * Policy configuration schema, hardened AST linear-time regex ReDoS safety
 * validator, 8-char policy fingerprint, JSON import/export, AES-256-GCM at-rest
 * encryption for `words`/`allowList`, one-way HMAC `allowHashes`, and atomic
 * 0600 disk I/O for `@dsh-sora/dsh-privacy-mask`.
 *
 * Security guarantees on `$DSH_HOME/privacy-mask-config.json`:
 * - Plaintext `words` and `allowList` are NEVER written to disk — encrypted at
 *   rest with AES-256-GCM via `LocalSecretKeyStore` (`sensitiveEncrypted`).
 * - Allow-listed sensitive values from `POST /allow` are stored ONLY as
 *   one-way irreversible HMAC-SHA256 digests (`allowHashes`) + safe truncated
 *   previews; raw values NEVER enter `allowList` or disk.
 *
 * @module @dsh-sora/dsh-privacy-mask/config
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  LocalSecretKeyStore,
  type EncryptedSensitiveBlob,
  type SecretKeyStoreOptions,
} from './secret-store.ts'

export const CONFIG_VERSION = 1 as const
export const CURRENT_ONBOARD_VERSION = 'v1'
export const CONFIG_FILENAME = 'privacy-mask-config.json'
export const AUDIT_FILENAME = 'privacy-mask-audit.jsonl'

export const MAX_CUSTOM_WORDS = 512
export const MAX_CUSTOM_WORD_LENGTH = 200
export const MAX_CUSTOM_RULES = 128
export const MAX_RULE_PATTERN_LENGTH = 256
export const MAX_ALLOW_LIST = 512
export const MAX_ALLOW_HASHES = 512
export const MAX_ALLOW_ITEM_LENGTH = 512
export const MAX_UNMASKED_PROVIDERS = 128
export const MAX_QUANTIFIER_BOUND = 128
export const MAX_UNBOUNDED_QUANTIFIERS = 3

export type MaskAction = 'mask' | 'warn' | 'block'
export type CustomRuleMode = 'prefix' | 'regex'
export type LocalModelSourceMode = 'huggingface' | 'custom_url'

export const MIN_LOCAL_MODEL_SCORE = 0.5
export const MAX_LOCAL_MODEL_SCORE = 0.95
export const DEFAULT_LOCAL_MODEL_SCORE = 0.8
export const MIN_LOCAL_MODEL_TIMEOUT_MS = 500
export const MAX_LOCAL_MODEL_TIMEOUT_MS = 15_000
export const DEFAULT_LOCAL_MODEL_TIMEOUT_MS = 2_500
export const MAX_MODEL_DIR_LENGTH = 512
export const MAX_MODEL_URL_LENGTH = 1024

export interface LocalModelConfig {
  readonly enabled: boolean
  readonly modelDir: string
  readonly sourceMode: LocalModelSourceMode
  readonly customBaseUrl: string
  readonly minScore: number
  readonly timeoutMs: number
}

export function createDefaultLocalModelConfig(): LocalModelConfig {
  return {
    enabled: false,
    modelDir: '',
    sourceMode: 'huggingface',
    customBaseUrl: '',
    minScore: DEFAULT_LOCAL_MODEL_SCORE,
    timeoutMs: DEFAULT_LOCAL_MODEL_TIMEOUT_MS,
  }
}

export function resolveDefaultModelDir(dshHome: string): string {
  return join(resolve(dshHome), 'models', 'astrlink-guard')
}

export function validateHttpUrlOrEmpty(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return true
  if (trimmed.length > MAX_MODEL_URL_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.length > 0
  } catch {
    return false
  }
}

export const SECRET_KINDS = [
  'PRIVATE_KEY',
  'API_KEY',
  'TOKEN',
  'PASSWORD',
  'SECRET',
] as const

export const CORE_PERSONAL_KINDS = [
  'EMAIL',
  'PHONE',
  'ID_CARD',
  'BANK_CARD',
  'PASSPORT',
  'SSN',
  'IBAN',
  'BIRTHDAY',
  'MAC',
  'SERIAL',
] as const

export const ENGINEERING_ENV_KINDS = [
  'PRIVATE_IP',
  'IP',
  'HOME',
  'USERHOST',
  'USCC',
  'BUCKET',
] as const

export const ALL_PERSONAL_AND_ENV_KINDS = [
  ...CORE_PERSONAL_KINDS,
  ...ENGINEERING_ENV_KINDS,
] as const

export const ALL_BUILTIN_KINDS = [
  ...SECRET_KINDS,
  ...ALL_PERSONAL_AND_ENV_KINDS,
  'CUSTOM_WORD',
] as const

export interface CustomMaskRule {
  readonly kind: string
  readonly mode: CustomRuleMode
  readonly pattern: string
}

export interface AllowHashEntry {
  readonly hash: string
  readonly preview: string
  readonly kind?: string
}

export interface PrivacyMaskConfig {
  readonly version: 1
  readonly revision: number
  readonly enabled: boolean
  readonly onboardDismissedVersion: string
  readonly maskSecrets: boolean
  readonly maskPersonal: boolean
  readonly keepKeyForm: boolean
  readonly localModel: LocalModelConfig
  readonly kinds: Readonly<Record<string, boolean>>
  readonly words: readonly string[]
  readonly wordsAnyCase: boolean
  readonly wordsWhole: boolean
  readonly rules: readonly CustomMaskRule[]
  readonly actions: Readonly<Record<string, MaskAction>>
  readonly allowList: readonly string[]
  readonly allowHashes: readonly AllowHashEntry[]
  readonly unmaskedProviders: readonly string[]
}

export interface RegexValidationResult {
  readonly ok: true
}

export interface RegexValidationFailure {
  readonly ok: false
  readonly code: string
  readonly error: string
}

export type RegexSafetyCheck = RegexValidationResult | RegexValidationFailure

/**
 * Default `kinds` map:
 * - Core personal 10 items: `true`
 * - Engineering environment 6 items (`PRIVATE_IP`, `IP`, `HOME`, `USERHOST`, `USCC`, `BUCKET`): `false`
 */
export function createDefaultKinds(): Record<string, boolean> {
  const kinds: Record<string, boolean> = {}
  for (const k of CORE_PERSONAL_KINDS) kinds[k] = true
  for (const k of ENGINEERING_ENV_KINDS) kinds[k] = false
  return kinds
}

export function createDefaultConfig(defaultEnabled: boolean = false): PrivacyMaskConfig {
  return {
    version: CONFIG_VERSION,
    revision: 0,
    enabled: Boolean(defaultEnabled),
    onboardDismissedVersion: '',
    maskSecrets: true,
    maskPersonal: false,
    keepKeyForm: false,
    localModel: createDefaultLocalModelConfig(),
    kinds: createDefaultKinds(),
    words: [],
    wordsAnyCase: true,
    wordsWhole: true,
    rules: [],
    actions: {},
    allowList: [],
    allowHashes: [],
    unmaskedProviders: [],
  }
}

export function normalizeKindName(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (!cleaned) return 'CUSTOM'
  const safe = /^[A-Z]/.test(cleaned) ? cleaned : `K_${cleaned}`
  return safe.slice(0, 32)
}

export function resolveKindAction(config: PrivacyMaskConfig, kind: string): MaskAction {
  const act = config.actions[kind]
  if (act === 'warn' || act === 'block' || act === 'mask') return act
  return 'mask'
}

// ── Exact 128-bit ASCII + Non-ASCII Character Set Model for ReDoS AST Check ─

interface CharSet {
  // 4 x 32-bit bitmask covering ASCII 0..127
  readonly w0: number
  readonly w1: number
  readonly w2: number
  readonly w3: number
  readonly nonAscii: boolean
}

function csEmpty(): CharSet {
  return { w0: 0, w1: 0, w2: 0, w3: 0, nonAscii: false }
}

function csAll(): CharSet {
  return { w0: 0xffffffff, w1: 0xffffffff, w2: 0xffffffff, w3: 0xffffffff, nonAscii: true }
}

function csDot(): CharSet {
  // Everything except \n (10) and \r (13)
  return {
    w0: (0xffffffff ^ (1 << 10) ^ (1 << 13)) >>> 0,
    w1: 0xffffffff,
    w2: 0xffffffff,
    w3: 0xffffffff,
    nonAscii: true,
  }
}

function csSingle(cp: number): CharSet {
  if (cp < 0 || cp > 127) {
    return { w0: 0, w1: 0, w2: 0, w3: 0, nonAscii: true }
  }
  const idx = cp >> 5
  const bit = (1 << (cp & 31)) >>> 0
  return {
    w0: idx === 0 ? bit : 0,
    w1: idx === 1 ? bit : 0,
    w2: idx === 2 ? bit : 0,
    w3: idx === 3 ? bit : 0,
    nonAscii: false,
  }
}

function csRange(lo: number, hi: number): CharSet {
  let w0 = 0
  let w1 = 0
  let w2 = 0
  let w3 = 0
  let nonAscii = false
  const asciiHi = Math.min(127, hi)
  for (let c = Math.max(0, lo); c <= asciiHi; c += 1) {
    const idx = c >> 5
    const bit = (1 << (c & 31)) >>> 0
    if (idx === 0) w0 = (w0 | bit) >>> 0
    else if (idx === 1) w1 = (w1 | bit) >>> 0
    else if (idx === 2) w2 = (w2 | bit) >>> 0
    else w3 = (w3 | bit) >>> 0
  }
  if (hi > 127) nonAscii = true
  return { w0, w1, w2, w3, nonAscii }
}

function csUnion(a: CharSet, b: CharSet): CharSet {
  return {
    w0: (a.w0 | b.w0) >>> 0,
    w1: (a.w1 | b.w1) >>> 0,
    w2: (a.w2 | b.w2) >>> 0,
    w3: (a.w3 | b.w3) >>> 0,
    nonAscii: a.nonAscii || b.nonAscii,
  }
}

function csNegate(a: CharSet): CharSet {
  return {
    w0: (~a.w0) >>> 0,
    w1: (~a.w1) >>> 0,
    w2: (~a.w2) >>> 0,
    w3: (~a.w3) >>> 0,
    nonAscii: !a.nonAscii,
  }
}

function csIntersects(a: CharSet, b: CharSet): boolean {
  return (
    ((a.w0 & b.w0) !== 0) ||
    ((a.w1 & b.w1) !== 0) ||
    ((a.w2 & b.w2) !== 0) ||
    ((a.w3 & b.w3) !== 0) ||
    (a.nonAscii && b.nonAscii)
  )
}

const CS_DIGIT = csRange(48, 57) // 0-9
const CS_WORD = csUnion(csUnion(CS_DIGIT, csRange(65, 90)), csUnion(csRange(97, 122), csSingle(95))) // [0-9A-Za-z_]
const CS_SPACE = csUnion(
  csUnion(csSingle(32), csSingle(9)),
  csUnion(csUnion(csSingle(10), csSingle(13)), csUnion(csSingle(11), csSingle(12))),
)

// ── Hardened Linear-time Regex ReDoS Safety Validator ───────────────────────

interface RegexAstAnalysis {
  readonly hasQuantifier: boolean
  readonly hasUnboundedQuantifier: boolean
  readonly unboundedCount: number
  readonly canMatchEmpty: boolean
  readonly hasAmbiguousBranch: boolean
  readonly charSet: CharSet
  readonly isMandatoryLiteralSep: boolean
  readonly firstCharSet: CharSet
}

const VALID_SIMPLE_ESCAPES = new Set<string>([
  'd', 'D', 'w', 'W', 's', 'S', 'n', 'r', 't', 'f', 'v', '0', 'b', 'B', 'x', 'u',
])

/**
 * Validate a custom regex pattern to strictly prevent catastrophic or
 * polynomial backtracking (ReDoS):
 * - Rejects empty patterns or patterns longer than `MAX_RULE_PATTERN_LENGTH` (256)
 * - Rejects backreferences (`\1..\9`, `\k<...>`)
 * - Rejects lookbehinds (`(?<=`, `(?<!`) and lookaheads (`(?=`, `(?!`)
 * - Rejects nested quantifiers (e.g. `(a+)+`, `(a*)*`, `([a-z]+){2,}`, `(\w+\s*)+$`)
 * - Rejects stacked quantifiers (`a++`, `a+*`) and overly large bounds (`> 128`)
 * - Rejects quantified alternations (e.g. `(a|a)+`, `(a|ab)+`, `(a?)+`)
 * - Rejects ANY adjacent unbounded quantifiers (e.g. `a*a*`, `\w+\w+`, `.*.*`, `[a-z]+[a-z0-9]+`)
 * - Rejects ANY two unbounded quantifiers in the same concatenation unless separated
 *   by at least one mandatory non-empty literal separator whose character set is strictly
 *   disjoint from BOTH adjacent unbounded quantifiers (blocks `a+b?a+`, `.*-.*`, `\w+_\w+`)
 * - Caps total unbounded quantifiers per rule to `MAX_UNBOUNDED_QUANTIFIERS` (3)
 * - Rejects patterns that match the empty string `""`
 * - Verifies JavaScript `RegExp` syntax compiles cleanly
 */
export function validateSafeLinearRegex(pattern: string): RegexSafetyCheck {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, code: 'EMPTY_PATTERN', error: '正则表达式不能为空 / Regex pattern must not be empty' }
  }
  if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
    return {
      ok: false,
      code: 'PATTERN_TOO_LONG',
      error: `正则表达式长度超过上限（${MAX_RULE_PATTERN_LENGTH} 字符）`,
    }
  }

  let pos = 0
  const n = pattern.length

  const fail = (code: string, error: string): never => {
    const err = new Error(error) as Error & { code: string }
    err.code = code
    throw err
  }

  const parseDigits = (): string => {
    let out = ''
    while (pos < n && pattern.charCodeAt(pos) >= 48 && pattern.charCodeAt(pos) <= 57) {
      out += pattern[pos]
      pos += 1
    }
    return out
  }

  const parseHex = (digits: number, label: string): number => {
    if (pos + digits > n || !/^[0-9a-fA-F]+$/.test(pattern.slice(pos, pos + digits))) {
      fail('SYNTAX_ERROR', `无效的 ${label} 转义序列`)
    }
    const val = parseInt(pattern.slice(pos, pos + digits), 16)
    pos += digits
    return val
  }

  const parseClassUnit = (): { readonly singleCp?: number; readonly set: CharSet } => {
    const ch = pattern[pos]!
    if (ch !== '\\') {
      pos += 1
      const cp = ch.charCodeAt(0)
      return { singleCp: cp, set: csSingle(cp) }
    }
    pos += 1 // skip '\'
    if (pos >= n) fail('SYNTAX_ERROR', '字符类内部存在未闭合的反斜杠')
    const esc = pattern[pos]!
    if (esc >= '1' && esc <= '9') {
      fail('BACKREFERENCE_FORBIDDEN', `禁止使用反向引用 \\${esc}`)
    }
    if (esc === 'k') {
      fail('BACKREFERENCE_FORBIDDEN', '禁止使用命名反向引用 \\k<...>')
    }
    pos += 1
    switch (esc) {
      case 'd': return { set: CS_DIGIT }
      case 'D': return { set: csNegate(CS_DIGIT) }
      case 'w': return { set: CS_WORD }
      case 'W': return { set: csNegate(CS_WORD) }
      case 's': return { set: CS_SPACE }
      case 'S': return { set: csNegate(CS_SPACE) }
      case 'n': return { singleCp: 10, set: csSingle(10) }
      case 'r': return { singleCp: 13, set: csSingle(13) }
      case 't': return { singleCp: 9, set: csSingle(9) }
      case 'f': return { singleCp: 12, set: csSingle(12) }
      case 'v': return { singleCp: 11, set: csSingle(11) }
      case '0': return { singleCp: 0, set: csSingle(0) }
      case 'x': {
        const cp = parseHex(2, '\\xHH')
        return { singleCp: cp, set: csSingle(cp) }
      }
      case 'u': {
        if (pos < n && pattern[pos] === '{') {
          const end = pattern.indexOf('}', pos + 1)
          if (end < 0 || !/^[0-9a-fA-F]{1,6}$/.test(pattern.slice(pos + 1, end))) {
            fail('SYNTAX_ERROR', '无效的 \\u{...} 转义序列')
          }
          const cp = parseInt(pattern.slice(pos + 1, end), 16)
          pos = end + 1
          return { singleCp: cp, set: csSingle(cp) }
        }
        const cp = parseHex(4, '\\uHHHH')
        return { singleCp: cp, set: csSingle(cp) }
      }
      default: {
        if ((esc >= 'A' && esc <= 'Z') || (esc >= 'a' && esc <= 'z')) {
          fail('UNSUPPORTED_ESCAPE', `字符类中不支持的转义 \\${esc}`)
        }
        const cp = esc.charCodeAt(0)
        return { singleCp: cp, set: csSingle(cp) }
      }
    }
  }

  const parseCharClass = (): CharSet => {
    pos += 1 // skip '['
    let negated = false
    if (pos < n && pattern[pos] === '^') {
      negated = true
      pos += 1
    }
    let set = csEmpty()
    let first = true
    while (pos < n) {
      if (!first && pattern[pos] === ']') {
        pos += 1
        return negated ? csNegate(set) : set
      }
      first = false
      const left = parseClassUnit()
      if (
        left.singleCp !== undefined &&
        pos + 1 < n &&
        pattern[pos] === '-' &&
        pattern[pos + 1] !== ']'
      ) {
        pos += 1 // skip '-'
        const right = parseClassUnit()
        if (right.singleCp === undefined || right.singleCp < left.singleCp) {
          throw Object.assign(new Error('无效的字符类范围'), { code: 'SYNTAX_ERROR' })
        }
        set = csUnion(set, csRange(left.singleCp, right.singleCp))
      } else {
        set = csUnion(set, left.set)
      }
    }
    fail('SYNTAX_ERROR', '存在未闭合的 "[" 字符类')
    return csAll()
  }

  const parseEscape = (): RegexAstAnalysis => {
    pos += 1 // skip '\'
    if (pos >= n) fail('SYNTAX_ERROR', '正则表达式末尾存在孤立的反斜杠')
    const ch = pattern[pos]!
    if (ch >= '1' && ch <= '9') {
      fail('BACKREFERENCE_FORBIDDEN', `禁止使用反向引用 \\${ch}`)
    }
    if (ch === 'k') {
      fail('BACKREFERENCE_FORBIDDEN', '禁止使用命名反向引用 \\k<...>')
    }
    if (ch === 'b' || ch === 'B') {
      pos += 1
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: true,
        hasAmbiguousBranch: false,
        charSet: csEmpty(),
        isMandatoryLiteralSep: false,
        firstCharSet: csEmpty(),
      }
    }
    if (ch === 'x') {
      pos += 1
      const cp = parseHex(2, '\\xHH')
      const cs = csSingle(cp)
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: false,
        hasAmbiguousBranch: false,
        charSet: cs,
        isMandatoryLiteralSep: true,
        firstCharSet: cs,
      }
    }
    if (ch === 'u') {
      pos += 1
      let cp: number
      if (pos < n && pattern[pos] === '{') {
        const end = pattern.indexOf('}', pos + 1)
        if (end < 0 || !/^[0-9a-fA-F]{1,6}$/.test(pattern.slice(pos + 1, end))) {
          fail('SYNTAX_ERROR', '无效的 \\u{...} 转义序列')
        }
        cp = parseInt(pattern.slice(pos + 1, end), 16)
        pos = end + 1
      } else {
        cp = parseHex(4, '\\uHHHH')
      }
      const cs = csSingle(cp)
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: false,
        hasAmbiguousBranch: false,
        charSet: cs,
        isMandatoryLiteralSep: true,
        firstCharSet: cs,
      }
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      if (!VALID_SIMPLE_ESCAPES.has(ch)) {
        fail('UNSUPPORTED_ESCAPE', `不支持的正则转义 \\${ch}`)
      }
    }
    pos += 1
    let cs: CharSet
    let isLiteral = true
    switch (ch) {
      case 'd': cs = CS_DIGIT; isLiteral = false; break
      case 'D': cs = csNegate(CS_DIGIT); isLiteral = false; break
      case 'w': cs = CS_WORD; isLiteral = false; break
      case 'W': cs = csNegate(CS_WORD); isLiteral = false; break
      case 's': cs = CS_SPACE; isLiteral = false; break
      case 'S': cs = csNegate(CS_SPACE); isLiteral = false; break
      case 'n': cs = csSingle(10); break
      case 'r': cs = csSingle(13); break
      case 't': cs = csSingle(9); break
      case 'f': cs = csSingle(12); break
      case 'v': cs = csSingle(11); break
      case '0': cs = csSingle(0); break
      default: cs = csSingle(ch.charCodeAt(0)); break
    }
    return {
      hasQuantifier: false,
      hasUnboundedQuantifier: false,
      unboundedCount: 0,
      canMatchEmpty: false,
      hasAmbiguousBranch: false,
      charSet: cs,
      isMandatoryLiteralSep: isLiteral,
      firstCharSet: cs,
    }
  }

  const parseAtom = (): RegexAstAnalysis => {
    const ch = pattern[pos]!
    if (ch === '^' || ch === '$') {
      pos += 1
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: true,
        hasAmbiguousBranch: false,
        charSet: csEmpty(),
        isMandatoryLiteralSep: false,
        firstCharSet: csEmpty(),
      }
    }
    if (ch === '.') {
      pos += 1
      const cs = csDot()
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: false,
        hasAmbiguousBranch: false,
        charSet: cs,
        isMandatoryLiteralSep: false,
        firstCharSet: cs,
      }
    }
    if (ch === '[') {
      const cs = parseCharClass()
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: false,
        hasAmbiguousBranch: false,
        charSet: cs,
        isMandatoryLiteralSep: false,
        firstCharSet: cs,
      }
    }
    if (ch === '\\') {
      return parseEscape()
    }
    if (ch === '(') {
      pos += 1
      if (pos < n && pattern[pos] === '?') {
        const next1 = pattern[pos + 1]
        const next2 = pattern[pos + 2]
        if (next1 === ':') {
          pos += 2
        } else if (next1 === '<' && (next2 === '=' || next2 === '!')) {
          fail('LOOKAROUND_FORBIDDEN', '禁止使用后行断言 (?<= / ?<!)')
        } else if (next1 === '=' || next1 === '!') {
          fail('LOOKAROUND_FORBIDDEN', '禁止使用先行断言 (?= / ?!)')
        } else if (next1 === '<') {
          const closeAngle = pattern.indexOf('>', pos + 2)
          if (closeAngle < 0) fail('SYNTAX_ERROR', '命名捕获组未闭合')
          pos = closeAngle + 1
        } else {
          fail('UNSUPPORTED_GROUP', `不支持的分组修饰符 (?${next1 ?? ''})`)
        }
      }
      const inner = parseAlt()
      if (pos >= n || pattern[pos] !== ')') {
        fail('SYNTAX_ERROR', '存在未闭合的 "(" 分组')
      }
      pos += 1
      return inner
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      fail('SYNTAX_ERROR', `量词 "${ch}" 前缺少可重复的目标`)
    }
    pos += 1
    const cs = csSingle(ch.charCodeAt(0))
    return {
      hasQuantifier: false,
      hasUnboundedQuantifier: false,
      unboundedCount: 0,
      canMatchEmpty: false,
      hasAmbiguousBranch: false,
      charSet: cs,
      isMandatoryLiteralSep: true,
      firstCharSet: cs,
    }
  }

  const tryParseBrace = (): { readonly min: number; readonly max: number | null } | null => {
    const save = pos
    pos += 1 // skip '{'
    const minStr = parseDigits()
    if (!minStr) {
      pos = save
      return null
    }
    const min = Number(minStr)
    let max: number | null = min
    if (pos < n && pattern[pos] === ',') {
      pos += 1
      const maxStr = parseDigits()
      max = maxStr ? Number(maxStr) : null
    }
    if (pos >= n || pattern[pos] !== '}') {
      pos = save
      return null
    }
    pos += 1
    if (max !== null && max < min) {
      fail('SYNTAX_ERROR', `无效的量词范围 {${min},${max}}`)
    }
    if (min > MAX_QUANTIFIER_BOUND || (max !== null && max > MAX_QUANTIFIER_BOUND)) {
      fail('QUANTIFIER_TOO_LARGE', `量词上界超过允许最大值 ${MAX_QUANTIFIER_BOUND}`)
    }
    return { min, max }
  }

  const parseQuantified = (): RegexAstAnalysis => {
    const atom = parseAtom()
    if (pos >= n) return atom
    const ch = pattern[pos]!
    let min = -1
    let max: number | null = null
    if (ch === '*') {
      pos += 1
      min = 0
      max = null
    } else if (ch === '+') {
      pos += 1
      min = 1
      max = null
    } else if (ch === '?') {
      pos += 1
      min = 0
      max = 1
    } else if (ch === '{') {
      const b = tryParseBrace()
      if (b) {
        min = b.min
        max = b.max
      }
    }
    if (min < 0) return atom

    // Optional lazy modifier '?'
    if (pos < n && pattern[pos] === '?') pos += 1
    // Stacked quantifiers like ++, *+, +*
    if (pos < n && (pattern[pos] === '*' || pattern[pos] === '+' || pattern[pos] === '?')) {
      fail('NESTED_QUANTIFIER', '禁止叠加量词（如 ++ / *+）以防止 ReDoS')
    }

    const repeatsMoreThanOnce = max === null || max > 1
    if (repeatsMoreThanOnce) {
      if (atom.hasQuantifier) {
        fail('NESTED_QUANTIFIER', '禁止嵌套量词（潜在 ReDoS 风险）')
      }
      if (atom.canMatchEmpty) {
        fail('EMPTY_REPEAT', '禁止对可匹配空串的子表达式使用重复量词')
      }
      if (atom.hasAmbiguousBranch) {
        fail('AMBIGUOUS_REPEAT', '禁止对包含分支选择（|）的分组使用重复量词以防止 ReDoS')
      }
    }
    const isUnbounded = max === null
    return {
      hasQuantifier: true,
      hasUnboundedQuantifier: isUnbounded || atom.hasUnboundedQuantifier,
      unboundedCount: atom.unboundedCount + (isUnbounded ? 1 : 0),
      canMatchEmpty: min === 0 || atom.canMatchEmpty,
      hasAmbiguousBranch: atom.hasAmbiguousBranch,
      charSet: atom.charSet,
      isMandatoryLiteralSep: false,
      firstCharSet: atom.firstCharSet,
    }
  }

  const parseConcat = (): RegexAstAnalysis => {
    const items: RegexAstAnalysis[] = []
    while (pos < n && pattern[pos] !== '|' && pattern[pos] !== ')') {
      items.push(parseQuantified())
    }
    if (items.length === 0) {
      return {
        hasQuantifier: false,
        hasUnboundedQuantifier: false,
        unboundedCount: 0,
        canMatchEmpty: true,
        hasAmbiguousBranch: false,
        charSet: csEmpty(),
        isMandatoryLiteralSep: false,
        firstCharSet: csEmpty(),
      }
    }

    // Detect adjacent or overlapping unbounded quantifiers within the same concatenation
    let prevUnbounded: RegexAstAnalysis | null = null
    let betweenItems: RegexAstAnalysis[] = []

    for (const item of items) {
      if (item.hasUnboundedQuantifier) {
        if (prevUnbounded !== null) {
          if (betweenItems.length === 0) {
            fail(
              'ADJACENT_UNBOUNDED_QUANTIFIER',
              '禁止相邻无界量词（如 a*a*、\\w+\\w+、.*.*，存在 ReDoS 回溯风险），请改用有界量词 {m,n} 或添加互斥分隔符',
            )
          }
          // Must have at least one mandatory non-empty literal separator strictly disjoint from BOTH unbounded sets
          const hasDisjointMandatorySep = betweenItems.some(
            (sep) =>
              !sep.canMatchEmpty &&
              sep.isMandatoryLiteralSep &&
              !csIntersects(sep.firstCharSet, prevUnbounded!.charSet) &&
              !csIntersects(sep.firstCharSet, item.charSet),
          )
          if (!hasDisjointMandatorySep) {
            fail(
              'OVERLAPPING_UNBOUNDED_QUANTIFIER',
              '连续无界量词之间缺少与前后字符集互斥的强制字面分隔符（存在 ReDoS 回溯风险），请改用有界量词 {m,n} 或明确分隔符',
            )
          }
        }
        prevUnbounded = item
        betweenItems = []
      } else if (prevUnbounded !== null) {
        betweenItems.push(item)
      }
    }

    let hasQuantifier = false
    let hasUnboundedQuantifier = false
    let unboundedCount = 0
    let allCanMatchEmpty = true
    let hasAmbiguousBranch = false
    let unionSet = csEmpty()
    let isMandatoryLiteralSep = true
    let firstCharSet = csEmpty()
    let foundFirstNonEmpty = false

    for (const item of items) {
      if (item.hasQuantifier) hasQuantifier = true
      if (item.hasUnboundedQuantifier) hasUnboundedQuantifier = true
      unboundedCount += item.unboundedCount
      if (!item.canMatchEmpty) allCanMatchEmpty = false
      if (item.hasAmbiguousBranch) hasAmbiguousBranch = true
      unionSet = csUnion(unionSet, item.charSet)
      if (!item.isMandatoryLiteralSep) isMandatoryLiteralSep = false
      if (!foundFirstNonEmpty) {
        firstCharSet = csUnion(firstCharSet, item.firstCharSet)
        if (!item.canMatchEmpty) foundFirstNonEmpty = true
      }
    }

    return {
      hasQuantifier,
      hasUnboundedQuantifier,
      unboundedCount,
      canMatchEmpty: allCanMatchEmpty,
      hasAmbiguousBranch,
      charSet: unionSet,
      isMandatoryLiteralSep: !allCanMatchEmpty && isMandatoryLiteralSep,
      firstCharSet,
    }
  }

  const parseAlt = (): RegexAstAnalysis => {
    const branches: RegexAstAnalysis[] = [parseConcat()]
    while (pos < n && pattern[pos] === '|') {
      pos += 1
      branches.push(parseConcat())
    }
    if (branches.length === 1) return branches[0]!
    let unionSet = csEmpty()
    let firstSet = csEmpty()
    let totalUnbounded = 0
    for (const b of branches) {
      unionSet = csUnion(unionSet, b.charSet)
      firstSet = csUnion(firstSet, b.firstCharSet)
      totalUnbounded += b.unboundedCount
    }
    return {
      hasQuantifier: branches.some((b) => b.hasQuantifier),
      hasUnboundedQuantifier: branches.some((b) => b.hasUnboundedQuantifier),
      unboundedCount: totalUnbounded,
      canMatchEmpty: branches.some((b) => b.canMatchEmpty),
      hasAmbiguousBranch: true,
      charSet: unionSet,
      isMandatoryLiteralSep: false,
      firstCharSet: firstSet,
    }
  }

  try {
    const root = parseAlt()
    if (pos < n) {
      return { ok: false, code: 'SYNTAX_ERROR', error: `偏移 ${pos} 处存在意外符号 "${pattern[pos]}"` }
    }
    if (root.unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
      return {
        ok: false,
        code: 'TOO_MANY_UNBOUNDED_QUANTIFIERS',
        error: `单条规则无界量词（* / + / {m,}）数量超过安全上限（最多 ${MAX_UNBOUNDED_QUANTIFIERS} 个）`,
      }
    }
    if (root.canMatchEmpty) {
      return { ok: false, code: 'EMPTY_MATCH', error: '正则表达式不能匹配空字符串' }
    }
  } catch (err) {
    const typed = err as Error & { code?: string }
    return {
      ok: false,
      code: typed.code ?? 'INVALID_REGEX',
      error: typed.message || '无效的正则表达式',
    }
  }

  try {
    const compiled = new RegExp(pattern, 'g')
    if (compiled.test('')) {
      return { ok: false, code: 'EMPTY_MATCH', error: '正则表达式不能匹配空字符串' }
    }
  } catch (err) {
    return {
      ok: false,
      code: 'SYNTAX_ERROR',
      error: err instanceof Error ? err.message : '正则表达式语法错误',
    }
  }

  return { ok: true }
}

/** Alias exported for clarity & caller ergonomics. */
export const validateLinearRegex = validateSafeLinearRegex

// ── Config Validation, Normalization & Fingerprinting ───────────────────────

function dedupeStrings(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > maxLen) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out
}

const VALID_HEX64_RE = /^[0-9a-f]{64}$/

function normalizeAllowHashes(raw: unknown, strict: boolean): { readonly ok: true; readonly items: AllowHashEntry[] } | { readonly ok: false; readonly code: string; readonly error: string } {
  if (raw === undefined) return { ok: true, items: [] }
  if (!Array.isArray(raw)) {
    if (strict) return { ok: false, code: 'INVALID_ALLOW_HASHES', error: '`allowHashes` must be an array' }
    return { ok: true, items: [] }
  }
  const seen = new Set<string>()
  const out: AllowHashEntry[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (strict) return { ok: false, code: 'INVALID_ALLOW_HASH', error: `allowHashes[${i}] must be an object` }
      continue
    }
    const rec = item as Record<string, unknown>
    const hash = typeof rec.hash === 'string' ? rec.hash.trim().toLowerCase() : ''
    const preview = typeof rec.preview === 'string' ? rec.preview.trim().slice(0, 64) : ''
    if (!VALID_HEX64_RE.test(hash) || !preview) {
      if (strict) return { ok: false, code: 'INVALID_ALLOW_HASH', error: `allowHashes[${i}] has invalid hash or preview` }
      continue
    }
    if (seen.has(hash)) continue
    seen.add(hash)
    const kind = typeof rec.kind === 'string' && rec.kind.trim() ? normalizeKindName(rec.kind) : undefined
    out.push(kind ? { hash, preview, kind } : { hash, preview })
    if (out.length >= MAX_ALLOW_HASHES) break
  }
  return { ok: true, items: out }
}

export interface ConfigValidationSuccess {
  readonly ok: true
  readonly config: PrivacyMaskConfig
}

export interface ConfigValidationFailure {
  readonly ok: false
  readonly error: string
  readonly code: string
}

export type ConfigValidationResult = ConfigValidationSuccess | ConfigValidationFailure

/**
 * Strictly validate and normalize an untrusted config payload (used by `PUT /config`,
 * `POST /config/import`, and disk load). Rejects unsafe regexes atomically.
 */
export function validateAndNormalizeConfig(
  raw: unknown,
  options: { readonly defaultEnabled?: boolean; readonly revision?: number; readonly strict?: boolean } = {},
): ConfigValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_CONFIG', error: 'Config payload must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  const defaults = createDefaultConfig(options.defaultEnabled ?? false)

  if (options.strict && obj.version !== undefined && obj.version !== CONFIG_VERSION) {
    return { ok: false, code: 'UNSUPPORTED_VERSION', error: `Unsupported config version: ${String(obj.version)}` }
  }

  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : defaults.enabled
  const onboardDismissedVersion =
    typeof obj.onboardDismissedVersion === 'string' && obj.onboardDismissedVersion.length <= 32
      ? obj.onboardDismissedVersion.trim()
      : ''
  const maskSecrets = typeof obj.maskSecrets === 'boolean' ? obj.maskSecrets : defaults.maskSecrets
  const maskPersonal = typeof obj.maskPersonal === 'boolean' ? obj.maskPersonal : defaults.maskPersonal
  const keepKeyForm = typeof obj.keepKeyForm === 'boolean' ? obj.keepKeyForm : defaults.keepKeyForm
  const wordsAnyCase = typeof obj.wordsAnyCase === 'boolean' ? obj.wordsAnyCase : defaults.wordsAnyCase
  const wordsWhole = typeof obj.wordsWhole === 'boolean' ? obj.wordsWhole : defaults.wordsWhole

  // Local model config (AstrLink Guard optional CPU INT8 ONNX model)
  let localModel: LocalModelConfig = createDefaultLocalModelConfig()
  if (obj.localModel !== undefined) {
    if (!obj.localModel || typeof obj.localModel !== 'object' || Array.isArray(obj.localModel)) {
      if (options.strict) {
        return { ok: false, code: 'INVALID_LOCAL_MODEL', error: '`localModel` must be an object' }
      }
    } else {
      const lm = obj.localModel as Record<string, unknown>
      const lmEnabled = typeof lm.enabled === 'boolean' ? lm.enabled : false
      let modelDir = ''
      if (lm.modelDir !== undefined) {
        if (typeof lm.modelDir !== 'string') {
          if (options.strict) {
            return { ok: false, code: 'INVALID_LOCAL_MODEL_DIR', error: '`localModel.modelDir` must be a string' }
          }
        } else {
          const trimmedDir = lm.modelDir.trim()
          if (trimmedDir.length > MAX_MODEL_DIR_LENGTH || /[\x00-\x1f\x7f]/.test(trimmedDir)) {
            if (options.strict) {
              return { ok: false, code: 'INVALID_LOCAL_MODEL_DIR', error: '`localModel.modelDir` contains invalid characters or exceeds limit' }
            }
          } else {
            modelDir = trimmedDir
          }
        }
      }

      let sourceMode: LocalModelSourceMode = 'huggingface'
      if (lm.sourceMode !== undefined) {
        if (lm.sourceMode === 'huggingface' || lm.sourceMode === 'custom_url') {
          sourceMode = lm.sourceMode
        } else if (options.strict) {
          return {
            ok: false,
            code: 'INVALID_LOCAL_MODEL_SOURCE',
            error: '`localModel.sourceMode` must be "huggingface" or "custom_url"',
          }
        }
      }

      let customBaseUrl = ''
      if (lm.customBaseUrl !== undefined) {
        if (typeof lm.customBaseUrl !== 'string') {
          if (options.strict) {
            return { ok: false, code: 'INVALID_LOCAL_MODEL_URL', error: '`localModel.customBaseUrl` must be a string' }
          }
        } else {
          const trimmedUrl = lm.customBaseUrl.trim()
          if (!validateHttpUrlOrEmpty(trimmedUrl)) {
            if (options.strict) {
              return {
                ok: false,
                code: 'INVALID_LOCAL_MODEL_URL',
                error: '`localModel.customBaseUrl` must be empty or a valid http:// / https:// URL',
              }
            }
          } else {
            customBaseUrl = trimmedUrl
          }
        }
      }

      let minScore = DEFAULT_LOCAL_MODEL_SCORE
      if (lm.minScore !== undefined) {
        if (typeof lm.minScore !== 'number' || !Number.isFinite(lm.minScore)) {
          if (options.strict) {
            return { ok: false, code: 'INVALID_LOCAL_MODEL_SCORE', error: '`localModel.minScore` must be a finite number' }
          }
        } else if (lm.minScore < MIN_LOCAL_MODEL_SCORE || lm.minScore > MAX_LOCAL_MODEL_SCORE) {
          if (options.strict) {
            return {
              ok: false,
              code: 'INVALID_LOCAL_MODEL_SCORE',
              error: `localModel.minScore must be within ${MIN_LOCAL_MODEL_SCORE}..${MAX_LOCAL_MODEL_SCORE}`,
            }
          }
          minScore = Math.max(MIN_LOCAL_MODEL_SCORE, Math.min(MAX_LOCAL_MODEL_SCORE, lm.minScore))
        } else {
          minScore = Math.round(lm.minScore * 100) / 100
        }
      }

      let timeoutMs = DEFAULT_LOCAL_MODEL_TIMEOUT_MS
      if (lm.timeoutMs !== undefined) {
        if (typeof lm.timeoutMs !== 'number' || !Number.isFinite(lm.timeoutMs)) {
          if (options.strict) {
            return { ok: false, code: 'INVALID_LOCAL_MODEL_TIMEOUT', error: '`localModel.timeoutMs` must be a finite number' }
          }
        } else if (lm.timeoutMs < MIN_LOCAL_MODEL_TIMEOUT_MS || lm.timeoutMs > MAX_LOCAL_MODEL_TIMEOUT_MS) {
          if (options.strict) {
            return {
              ok: false,
              code: 'INVALID_LOCAL_MODEL_TIMEOUT',
              error: `localModel.timeoutMs must be within ${MIN_LOCAL_MODEL_TIMEOUT_MS}..${MAX_LOCAL_MODEL_TIMEOUT_MS}`,
            }
          }
          timeoutMs = Math.max(MIN_LOCAL_MODEL_TIMEOUT_MS, Math.min(MAX_LOCAL_MODEL_TIMEOUT_MS, Math.round(lm.timeoutMs)))
        } else {
          timeoutMs = Math.round(lm.timeoutMs)
        }
      }

      localModel = {
        enabled: lmEnabled,
        modelDir,
        sourceMode,
        customBaseUrl,
        minScore,
        timeoutMs,
      }
    }
  }

  // Kinds
  const kinds = createDefaultKinds()
  if (obj.kinds !== undefined) {
    if (!obj.kinds || typeof obj.kinds !== 'object' || Array.isArray(obj.kinds)) {
      if (options.strict) {
        return { ok: false, code: 'INVALID_KINDS', error: '`kinds` must be an object of booleans' }
      }
    } else {
      for (const [k, v] of Object.entries(obj.kinds as Record<string, unknown>)) {
        if (Object.prototype.hasOwnProperty.call(kinds, k) && typeof v === 'boolean') {
          kinds[k] = v
        }
      }
    }
  }

  // Words
  if (options.strict && obj.words !== undefined && !Array.isArray(obj.words)) {
    return { ok: false, code: 'INVALID_WORDS', error: '`words` must be an array of strings' }
  }
  const words = dedupeStrings(obj.words, MAX_CUSTOM_WORDS, MAX_CUSTOM_WORD_LENGTH)

  // Allow list
  if (options.strict && obj.allowList !== undefined && !Array.isArray(obj.allowList)) {
    return { ok: false, code: 'INVALID_ALLOW_LIST', error: '`allowList` must be an array of strings' }
  }
  const allowList = dedupeStrings(obj.allowList, MAX_ALLOW_LIST, MAX_ALLOW_ITEM_LENGTH)

  // Allow hashes
  const hashesChecked = normalizeAllowHashes(obj.allowHashes, Boolean(options.strict))
  if (!hashesChecked.ok) return hashesChecked
  const allowHashes = hashesChecked.items

  // Unmasked providers
  if (options.strict && obj.unmaskedProviders !== undefined && !Array.isArray(obj.unmaskedProviders)) {
    return { ok: false, code: 'INVALID_PROVIDERS', error: '`unmaskedProviders` must be an array of strings' }
  }
  const unmaskedProviders = dedupeStrings(obj.unmaskedProviders, MAX_UNMASKED_PROVIDERS, 128)

  // Custom rules with strict ReDoS validation
  const rules: CustomMaskRule[] = []
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules)) {
      return { ok: false, code: 'INVALID_RULES', error: '`rules` must be an array' }
    }
    if (obj.rules.length > MAX_CUSTOM_RULES) {
      return { ok: false, code: 'TOO_MANY_RULES', error: `At most ${MAX_CUSTOM_RULES} custom rules are allowed` }
    }
    for (let i = 0; i < obj.rules.length; i += 1) {
      const item = obj.rules[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, code: 'INVALID_RULE', error: `Rule #${i + 1} must be an object` }
      }
      const r = item as Record<string, unknown>
      const rawKind = typeof r.kind === 'string' ? r.kind : ''
      const kind = normalizeKindName(rawKind)
      const mode = r.mode === 'prefix' || r.mode === 'regex' ? r.mode : null
      if (!mode) {
        return { ok: false, code: 'INVALID_RULE_MODE', error: `Rule #${i + 1} mode must be "prefix" or "regex"` }
      }
      const pattern = typeof r.pattern === 'string' ? r.pattern.trim() : ''
      if (!pattern || pattern.length > MAX_RULE_PATTERN_LENGTH) {
        return {
          ok: false,
          code: 'INVALID_RULE_PATTERN',
          error: `Rule #${i + 1} pattern must be 1..${MAX_RULE_PATTERN_LENGTH} characters`,
        }
      }
      if (mode === 'regex') {
        const check = validateSafeLinearRegex(pattern)
        if (!check.ok) {
          return {
            ok: false,
            code: `UNSAFE_REGEX:${check.code}`,
            error: `Rule #${i + 1} (${kind}): ${check.error}`,
          }
        }
      }
      rules.push({ kind, mode, pattern })
    }
  }

  // Per-kind actions
  const actions: Record<string, MaskAction> = {}
  if (obj.actions !== undefined) {
    if (!obj.actions || typeof obj.actions !== 'object' || Array.isArray(obj.actions)) {
      if (options.strict) {
        return { ok: false, code: 'INVALID_ACTIONS', error: '`actions` must be an object' }
      }
    } else {
      for (const [k, v] of Object.entries(obj.actions as Record<string, unknown>)) {
        if (v === 'mask' || v === 'warn' || v === 'block') {
          const norm = normalizeKindName(k)
          actions[norm] = v
        } else if (options.strict) {
          return { ok: false, code: 'INVALID_ACTION_VALUE', error: `Invalid action for ${k}: ${String(v)}` }
        }
      }
    }
  }

  const revision =
    typeof options.revision === 'number' && Number.isSafeInteger(options.revision) && options.revision >= 0
      ? options.revision
      : (typeof obj.revision === 'number' && Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 0)

  return {
    ok: true,
    config: {
      version: CONFIG_VERSION,
      revision,
      enabled,
      onboardDismissedVersion,
      maskSecrets,
      maskPersonal,
      keepKeyForm,
      localModel,
      kinds,
      words,
      wordsAnyCase,
      wordsWhole,
      rules,
      actions,
      allowList,
      allowHashes,
      unmaskedProviders,
    },
  }
}

/**
 * Deterministic 8-char hex SHA-256 fingerprint over policy-relevant fields.
 */
export function computeConfigFingerprint(config: PrivacyMaskConfig): string {
  const sortedKinds = Object.keys(config.kinds)
    .sort()
    .map((k) => [k, Boolean(config.kinds[k])])
  const sortedActions = Object.keys(config.actions)
    .sort()
    .filter((k) => config.actions[k] && config.actions[k] !== 'mask')
    .map((k) => [k, config.actions[k]])
  const canonical = JSON.stringify({
    version: config.version,
    enabled: config.enabled,
    maskSecrets: config.maskSecrets,
    maskPersonal: config.maskPersonal,
    keepKeyForm: config.keepKeyForm,
    localModel: {
      enabled: config.localModel.enabled,
      sourceMode: config.localModel.sourceMode,
      minScore: config.localModel.minScore,
      timeoutMs: config.localModel.timeoutMs,
    },
    kinds: sortedKinds,
    words: config.words,
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules.map((r) => [r.kind, r.mode, r.pattern]),
    actions: sortedActions,
    allowList: config.allowList,
    allowHashes: config.allowHashes.map((h) => h.hash).sort(),
    unmaskedProviders: [...config.unmaskedProviders].sort(),
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 8)
}

/** Export portable policy JSON object (omits local revision & onboarding UI state). */
export function exportPortableConfig(config: PrivacyMaskConfig): Record<string, unknown> {
  return {
    version: config.version,
    enabled: config.enabled,
    maskSecrets: config.maskSecrets,
    maskPersonal: config.maskPersonal,
    keepKeyForm: config.keepKeyForm,
    localModel: {
      enabled: config.localModel.enabled,
      modelDir: config.localModel.modelDir,
      sourceMode: config.localModel.sourceMode,
      customBaseUrl: config.localModel.customBaseUrl,
      minScore: config.localModel.minScore,
      timeoutMs: config.localModel.timeoutMs,
    },
    kinds: { ...config.kinds },
    words: [...config.words],
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules.map((r) => ({ kind: r.kind, mode: r.mode, pattern: r.pattern })),
    actions: { ...config.actions },
    allowList: [...config.allowList],
    allowHashes: config.allowHashes.map((h) => (h.kind ? { hash: h.hash, preview: h.preview, kind: h.kind } : { hash: h.hash, preview: h.preview })),
    unmaskedProviders: [...config.unmaskedProviders],
  }
}

// ── Atomic 0600 Encrypted Disk Persistence ──────────────────────────────────

export function resolveDshHome(configuredDshHome?: string): string {
  if (typeof configuredDshHome === 'string' && configuredDshHome.trim().length > 0) {
    return resolve(configuredDshHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

export function atomicWriteFile0600(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmpPath, 0o600) } catch { /* ignore on non-POSIX */ }
    renameSync(tmpPath, filePath)
    try { chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

interface DiskAllowHashEntry {
  readonly hash: string
  readonly kind?: string
}

interface DiskConfigEnvelope {
  readonly version: 1
  readonly revision: number
  readonly enabled: boolean
  readonly onboardDismissedVersion: string
  readonly maskSecrets: boolean
  readonly maskPersonal: boolean
  readonly keepKeyForm: boolean
  readonly localModel: LocalModelConfig
  readonly kinds: Readonly<Record<string, boolean>>
  readonly wordsAnyCase: boolean
  readonly wordsWhole: boolean
  readonly rules: readonly CustomMaskRule[]
  readonly actions: Readonly<Record<string, MaskAction>>
  readonly allowHashes: readonly DiskAllowHashEntry[]
  readonly unmaskedProviders: readonly string[]
  readonly sensitiveEncrypted?: EncryptedSensitiveBlob
}

export interface PrivacyMaskConfigStoreOptions {
  readonly dshHome: string
  readonly defaultEnabled?: boolean
  readonly secretStore?: LocalSecretKeyStore
  readonly secretStoreOptions?: Omit<SecretKeyStoreOptions, 'dshHome'>
}

export class PrivacyMaskConfigStore {
  private readonly dshHome: string
  private readonly configPath: string
  private readonly defaultEnabled: boolean
  private readonly secretStore: LocalSecretKeyStore
  private current: PrivacyMaskConfig
  private persisted: boolean
  private sensitiveDecryptionFailed: boolean

  constructor(options: PrivacyMaskConfigStoreOptions) {
    this.dshHome = resolve(options.dshHome)
    this.configPath = join(this.dshHome, CONFIG_FILENAME)
    this.defaultEnabled = Boolean(options.defaultEnabled)
    this.secretStore =
      options.secretStore ??
      new LocalSecretKeyStore({
        dshHome: this.dshHome,
        ...(options.secretStoreOptions ?? {}),
      })
    this.persisted = false
    this.sensitiveDecryptionFailed = false
    this.current = createDefaultConfig(this.defaultEnabled)
    this.loadFromDisk()
  }

  isSensitiveDecryptionFailed(): boolean {
    return this.sensitiveDecryptionFailed
  }

  getDshHome(): string {
    return this.dshHome
  }

  getResolvedModelDir(overrideDir?: string): string {
    const candidate =
      typeof overrideDir === 'string' && overrideDir.trim().length > 0
        ? overrideDir.trim()
        : this.current.localModel.modelDir.trim()
    return candidate.length > 0 ? resolve(candidate) : resolveDefaultModelDir(this.dshHome)
  }

  getPath(): string {
    return this.configPath
  }

  getSecretStore(): LocalSecretKeyStore {
    return this.secretStore
  }

  getAllowHmacKeyHex(): string {
    return this.secretStore.getAllowHmacKeyHex()
  }

  computeAllowHash(rawValue: string): string {
    return this.secretStore.computeAllowHash(rawValue)
  }

  getDefaultEnabled(): boolean {
    return this.defaultEnabled
  }

  isPersisted(): boolean {
    return this.persisted
  }

  getConfig(): PrivacyMaskConfig {
    return this.current
  }

  getFingerprint(): string {
    return computeConfigFingerprint(this.current)
  }

  private serializeForDisk(cfg: PrivacyMaskConfig): string {
    const allowHashPreviews: Record<string, string> = {}
    for (const h of cfg.allowHashes) {
      if (h.preview && h.preview.trim().length > 0) {
        allowHashPreviews[h.hash.toLowerCase()] = h.preview.trim().slice(0, 64)
      }
    }
    const hasSensitive =
      cfg.words.length > 0 ||
      cfg.allowList.length > 0 ||
      Object.keys(allowHashPreviews).length > 0
    const envelope: DiskConfigEnvelope = {
      version: cfg.version,
      revision: cfg.revision,
      enabled: cfg.enabled,
      onboardDismissedVersion: cfg.onboardDismissedVersion,
      maskSecrets: cfg.maskSecrets,
      maskPersonal: cfg.maskPersonal,
      keepKeyForm: cfg.keepKeyForm,
      localModel: {
        enabled: cfg.localModel.enabled,
        modelDir: cfg.localModel.modelDir,
        sourceMode: cfg.localModel.sourceMode,
        customBaseUrl: cfg.localModel.customBaseUrl,
        minScore: cfg.localModel.minScore,
        timeoutMs: cfg.localModel.timeoutMs,
      },
      kinds: { ...cfg.kinds },
      wordsAnyCase: cfg.wordsAnyCase,
      wordsWhole: cfg.wordsWhole,
      rules: cfg.rules.map((r) => ({ kind: r.kind, mode: r.mode, pattern: r.pattern })),
      actions: { ...cfg.actions },
      // Never write plaintext allowHashes[].preview to disk — stored encrypted in sensitiveEncrypted.
      allowHashes: cfg.allowHashes.map((h) => (h.kind ? { hash: h.hash, kind: h.kind } : { hash: h.hash })),
      unmaskedProviders: [...cfg.unmaskedProviders],
      ...(hasSensitive
        ? {
            sensitiveEncrypted: this.secretStore.encryptSensitive({
              words: cfg.words,
              allowList: cfg.allowList,
              ...(Object.keys(allowHashPreviews).length > 0 ? { allowHashPreviews } : {}),
            }),
          }
        : {}),
    }
    return `${JSON.stringify(envelope, null, 2)}\n`
  }

  private persistCurrent(): void {
    if (this.sensitiveDecryptionFailed) {
      throw new Error('SENSITIVE_DECRYPTION_FAILED: refusing to overwrite config file with unreadable sensitiveEncrypted blob')
    }
    atomicWriteFile0600(this.configPath, this.serializeForDisk(this.current))
    this.persisted = true
  }

  private loadFromDisk(): void {
    this.sensitiveDecryptionFailed = false
    if (!existsSync(this.configPath)) {
      this.persisted = false
      this.current = createDefaultConfig(this.defaultEnabled)
      return
    }
    try {
      const raw = readFileSync(this.configPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.current = createDefaultConfig(this.defaultEnabled)
        this.persisted = false
        return
      }
      const obj = parsed as Record<string, unknown>
      const rawAllowHashes = Array.isArray(obj.allowHashes) ? obj.allowHashes : []
      const hadLegacyPlaintextPreview = rawAllowHashes.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>).preview === 'string' &&
          ((item as Record<string, unknown>).preview as string).trim().length > 0,
      )
      const hadLegacyPlaintext =
        Object.prototype.hasOwnProperty.call(obj, 'words') ||
        Object.prototype.hasOwnProperty.call(obj, 'allowList') ||
        hadLegacyPlaintextPreview

      let words: readonly string[] | unknown = obj.words
      let allowList: readonly string[] | unknown = obj.allowList
      let encryptedPreviews: Readonly<Record<string, string>> = {}
      if (obj.sensitiveEncrypted !== undefined) {
        const decrypted = this.secretStore.decryptSensitive(obj.sensitiveEncrypted)
        if (decrypted) {
          words = decrypted.words
          allowList = decrypted.allowList
          encryptedPreviews = decrypted.allowHashPreviews ?? {}
          this.sensitiveDecryptionFailed = false
        } else {
          this.sensitiveDecryptionFailed = true
        }
      }

      const rehydratedAllowHashes = rawAllowHashes.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item
        const rec = item as Record<string, unknown>
        const hash = typeof rec.hash === 'string' ? rec.hash.trim().toLowerCase() : ''
        const decryptedPreview = hash ? encryptedPreviews[hash] : undefined
        const fallbackPreview =
          typeof rec.preview === 'string' && rec.preview.trim().length > 0
            ? rec.preview.trim().slice(0, 64)
            : (hash ? `*** (${hash.slice(0, 6)})` : '***')
        return {
          ...rec,
          preview: decryptedPreview || fallbackPreview,
        }
      })

      const checked = validateAndNormalizeConfig(
        {
          ...obj,
          words: words ?? [],
          allowList: allowList ?? [],
          allowHashes: rehydratedAllowHashes,
        },
        {
          defaultEnabled: this.defaultEnabled,
          strict: false,
        },
      )
      if (checked.ok) {
        this.current = checked.config
        this.persisted = true
        // Auto-migrate legacy plaintext config files to encrypted at rest immediately.
        // NEVER overwrite the on-disk file if decrypting existing `sensitiveEncrypted`
        // failed — otherwise empty words/allowList would clobber the original ciphertext.
        if (hadLegacyPlaintext && !this.sensitiveDecryptionFailed) {
          try {
            this.persistCurrent()
          } catch { /* ignore migration write error on read-only FS */ }
        }
      } else {
        this.current = createDefaultConfig(this.defaultEnabled)
        this.persisted = false
      }
    } catch {
      this.current = createDefaultConfig(this.defaultEnabled)
      this.persisted = false
    }
  }

  /**
   * Optimistic-lock (CAS) config update.
   */
  updateCas(
    candidate: unknown,
    expectedRevision?: number,
  ):
    | { readonly ok: true; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly status: 400 | 409; readonly code: string; readonly error: string; readonly current?: PrivacyMaskConfig } {
    if (this.sensitiveDecryptionFailed) {
      return {
        ok: false,
        status: 409,
        code: 'SENSITIVE_DECRYPTION_FAILED',
        error: 'Encrypted sensitive rules on disk could not be decrypted; refusing to overwrite config file',
        current: this.current,
      }
    }
    if (expectedRevision !== undefined && expectedRevision !== this.current.revision) {
      return {
        ok: false,
        status: 409,
        code: 'REVISION_CONFLICT',
        error: `Config revision conflict: expected ${expectedRevision}, current is ${this.current.revision}`,
        current: this.current,
      }
    }

    const nextRevision = this.current.revision + 1
    let mergedCandidate: unknown = candidate
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const candObj = candidate as Record<string, unknown>
      const mergedLocalModel =
        candObj.localModel !== undefined &&
        candObj.localModel !== null &&
        typeof candObj.localModel === 'object' &&
        !Array.isArray(candObj.localModel)
          ? {
              ...this.current.localModel,
              ...(candObj.localModel as Record<string, unknown>),
            }
          : candObj.localModel !== undefined
            ? candObj.localModel
            : this.current.localModel
      mergedCandidate = {
        ...this.current,
        ...candObj,
        localModel: mergedLocalModel,
        version: CONFIG_VERSION,
      }
    }

    const checked = validateAndNormalizeConfig(mergedCandidate, {
      defaultEnabled: this.defaultEnabled,
      revision: nextRevision,
      strict: true,
    })
    if (!checked.ok) {
      return {
        ok: false,
        status: 400,
        code: checked.code,
        error: checked.error,
      }
    }

    this.current = checked.config
    this.persistCurrent()
    return {
      ok: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }

  /**
   * Import a full portable config JSON (atomic validation + regex safety check).
   * Encrypted on disk immediately (zero plaintext `words`/`allowList`).
   */
  importConfig(
    raw: unknown,
    expectedRevision?: number,
  ):
    | { readonly ok: true; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly status: 400 | 409; readonly code: string; readonly error: string; readonly current?: PrivacyMaskConfig } {
    if (this.sensitiveDecryptionFailed) {
      return {
        ok: false,
        status: 409,
        code: 'SENSITIVE_DECRYPTION_FAILED',
        error: 'Encrypted sensitive rules on disk could not be decrypted; refusing to overwrite config file',
        current: this.current,
      }
    }
    if (expectedRevision !== undefined && expectedRevision !== this.current.revision) {
      return {
        ok: false,
        status: 409,
        code: 'REVISION_CONFLICT',
        error: `Config revision conflict: expected ${expectedRevision}, current is ${this.current.revision}`,
        current: this.current,
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, status: 400, code: 'INVALID_IMPORT', error: 'Imported config must be a JSON object' }
    }
    const obj = raw as Record<string, unknown>
    const nextRevision = this.current.revision + 1
    const checked = validateAndNormalizeConfig(
      {
        ...obj,
        onboardDismissedVersion:
          typeof obj.onboardDismissedVersion === 'string' && obj.onboardDismissedVersion.trim()
            ? obj.onboardDismissedVersion
            : this.current.onboardDismissedVersion,
      },
      {
        defaultEnabled: this.defaultEnabled,
        revision: nextRevision,
        strict: true,
      },
    )
    if (!checked.ok) {
      return { ok: false, status: 400, code: checked.code, error: checked.error }
    }
    this.current = checked.config
    this.persistCurrent()
    return {
      ok: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }

  dismissOnboard(version: string = CURRENT_ONBOARD_VERSION): PrivacyMaskConfig {
    if (this.sensitiveDecryptionFailed) {
      return this.current
    }
    if (this.current.onboardDismissedVersion === version && this.persisted) {
      return this.current
    }
    this.current = {
      ...this.current,
      revision: this.current.revision + 1,
      onboardDismissedVersion: version,
    }
    this.persistCurrent()
    return this.current
  }

  /**
   * Add a one-way irreversible HMAC hash entry for an allow-listed sensitive value.
   * Raw value NEVER enters `allowList` and NEVER touches disk.
   */
  addAllowHash(
    rawValue: string,
    preview: string,
    kind?: string,
  ):
    | { readonly ok: true; readonly added: boolean; readonly entry: AllowHashEntry; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly code: string; readonly error: string } {
    if (this.sensitiveDecryptionFailed) {
      return {
        ok: false,
        code: 'SENSITIVE_DECRYPTION_FAILED',
        error: 'Encrypted sensitive rules on disk could not be decrypted; refusing to overwrite config file',
      }
    }
    const trimmed = rawValue.trim()
    if (!trimmed || trimmed.length > MAX_ALLOW_ITEM_LENGTH) {
      return { ok: false, code: 'INVALID_ALLOW_VALUE', error: 'Allowlist value must be 1..512 characters' }
    }
    const hash = this.secretStore.computeAllowHash(trimmed)
    const existing = this.current.allowHashes.find((item) => item.hash === hash)
    if (existing) {
      return {
        ok: true,
        added: false,
        entry: existing,
        config: this.current,
        fingerprint: computeConfigFingerprint(this.current),
      }
    }
    if (this.current.allowHashes.length >= MAX_ALLOW_HASHES) {
      return { ok: false, code: 'ALLOW_HASHES_FULL', error: `Hashed allowlist limit (${MAX_ALLOW_HASHES}) reached` }
    }
    const safePreview = preview.trim().slice(0, 64) || `*** (${trimmed.length})`
    const normKind = typeof kind === 'string' && kind.trim() ? normalizeKindName(kind) : undefined
    const entry: AllowHashEntry = normKind ? { hash, preview: safePreview, kind: normKind } : { hash, preview: safePreview }
    this.current = {
      ...this.current,
      revision: this.current.revision + 1,
      allowHashes: [...this.current.allowHashes, entry],
    }
    this.persistCurrent()
    return {
      ok: true,
      added: true,
      entry,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }

  addAllowListValue(
    rawValue: string,
  ):
    | { readonly ok: true; readonly added: boolean; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly code: string; readonly error: string } {
    if (this.sensitiveDecryptionFailed) {
      return {
        ok: false,
        code: 'SENSITIVE_DECRYPTION_FAILED',
        error: 'Encrypted sensitive rules on disk could not be decrypted; refusing to overwrite config file',
      }
    }
    const trimmed = rawValue.trim()
    if (!trimmed || trimmed.length > MAX_ALLOW_ITEM_LENGTH) {
      return { ok: false, code: 'INVALID_ALLOW_VALUE', error: 'Allowlist value must be 1..512 characters' }
    }
    const lower = trimmed.toLowerCase()
    if (this.current.allowList.some((item) => item.toLowerCase() === lower)) {
      return {
        ok: true,
        added: false,
        config: this.current,
        fingerprint: computeConfigFingerprint(this.current),
      }
    }
    if (this.current.allowList.length >= MAX_ALLOW_LIST) {
      return { ok: false, code: 'ALLOW_LIST_FULL', error: `Allowlist limit (${MAX_ALLOW_LIST}) reached` }
    }
    this.current = {
      ...this.current,
      revision: this.current.revision + 1,
      allowList: [...this.current.allowList, trimmed],
    }
    this.persistCurrent()
    return {
      ok: true,
      added: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }
}

/**
 * Policy configuration schema, linear-time regex ReDoS safety validator,
 * 8-char policy fingerprint, JSON import/export, and atomic 0600 disk I/O
 * for `@dsh-sora/dsh-privacy-mask`.
 *
 * Strictly stores ONLY policy/rules on disk (`$DSH_HOME/privacy-mask-config.json`).
 * Raw sensitive values and request bodies are NEVER persisted.
 *
 * @module @dsh-sora/dsh-privacy-mask/config
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const CONFIG_VERSION = 1 as const
export const CURRENT_ONBOARD_VERSION = 'v1'
export const CONFIG_FILENAME = 'privacy-mask-config.json'
export const AUDIT_FILENAME = 'privacy-mask-audit.jsonl'

export const MAX_CUSTOM_WORDS = 512
export const MAX_CUSTOM_WORD_LENGTH = 200
export const MAX_CUSTOM_RULES = 128
export const MAX_RULE_PATTERN_LENGTH = 256
export const MAX_ALLOW_LIST = 512
export const MAX_ALLOW_ITEM_LENGTH = 512
export const MAX_UNMASKED_PROVIDERS = 128
export const MAX_QUANTIFIER_BOUND = 128

export type MaskAction = 'mask' | 'warn' | 'block'
export type CustomRuleMode = 'prefix' | 'regex'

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

export interface PrivacyMaskConfig {
  readonly version: 1
  readonly revision: number
  readonly enabled: boolean
  readonly onboardDismissedVersion: string
  readonly maskSecrets: boolean
  readonly maskPersonal: boolean
  readonly kinds: Readonly<Record<string, boolean>>
  readonly words: readonly string[]
  readonly wordsAnyCase: boolean
  readonly wordsWhole: boolean
  readonly rules: readonly CustomMaskRule[]
  readonly actions: Readonly<Record<string, MaskAction>>
  readonly allowList: readonly string[]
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
    kinds: createDefaultKinds(),
    words: [],
    wordsAnyCase: true,
    wordsWhole: true,
    rules: [],
    actions: {},
    allowList: [],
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

// ── Linear-time Regex ReDoS Safety Validator ────────────────────────────────

interface RegexAstAnalysis {
  readonly hasQuantifier: boolean
  readonly canMatchEmpty: boolean
  readonly hasAmbiguousBranch: boolean
}

const VALID_SIMPLE_ESCAPES = new Set<string>([
  'd', 'D', 'w', 'W', 's', 'S', 'n', 'r', 't', 'f', 'v', '0', 'b', 'B', 'x', 'u',
])

/**
 * Validate a custom regex pattern to strictly prevent catastrophic backtracking (ReDoS):
 * - Rejects empty patterns or patterns longer than `MAX_RULE_PATTERN_LENGTH` (256)
 * - Rejects backreferences (`\1..\9`, `\k<...>`)
 * - Rejects lookbehinds (`(?<=`, `(?<!`) and lookaheads (`(?=`, `(?!`)
 * - Rejects nested quantifiers (e.g. `(a+)+`, `(a*)*`, `([a-z]+){2,}`, `(\w+\s*)+$`)
 * - Rejects stacked quantifiers (`a++`, `a+*`) and overly large bounds (`> 128`)
 * - Rejects quantified alternations with overlapping/empty branches (e.g. `(a|a)+`, `(a|ab)+`, `(a?)+`)
 * - Rejects patterns that match the empty string `""` (prevents zero-width infinite matches)
 * - Verifies JavaScript `RegExp` syntax compiles cleanly
 */
export function validateSafeLinearRegex(pattern: string): RegexSafetyCheck {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, code: 'EMPTY_PATTERN', error: 'Regex pattern must not be empty' }
  }
  if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
    return {
      ok: false,
      code: 'PATTERN_TOO_LONG',
      error: `Regex pattern exceeds maximum length of ${MAX_RULE_PATTERN_LENGTH} characters`,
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

  const skipCharClass = (): void => {
    pos += 1 // skip '['
    if (pos < n && pattern[pos] === '^') pos += 1
    let first = true
    while (pos < n) {
      const ch = pattern[pos]!
      if (!first && ch === ']') {
        pos += 1
        return
      }
      first = false
      if (ch === '\\') {
        pos += 1
        if (pos >= n) fail('SYNTAX_ERROR', 'Trailing backslash inside character class')
        const esc = pattern[pos]!
        if (esc >= '1' && esc <= '9') {
          fail('BACKREFERENCE_FORBIDDEN', `Backreference \\${esc} is forbidden`)
        }
        pos += 1
        continue
      }
      pos += 1
    }
    fail('SYNTAX_ERROR', 'Unclosed "[" character class')
  }

  const parseEscape = (): RegexAstAnalysis => {
    pos += 1 // skip '\'
    if (pos >= n) fail('SYNTAX_ERROR', 'Trailing backslash in regex')
    const ch = pattern[pos]!
    if (ch >= '1' && ch <= '9') {
      fail('BACKREFERENCE_FORBIDDEN', `Backreference \\${ch} is forbidden`)
    }
    if (ch === 'k') {
      fail('BACKREFERENCE_FORBIDDEN', 'Named backreference \\k<...> is forbidden')
    }
    if (ch === 'x') {
      pos += 1
      if (pos + 2 > n || !/^[0-9a-fA-F]{2}$/.test(pattern.slice(pos, pos + 2))) {
        fail('SYNTAX_ERROR', 'Invalid \\xHH escape')
      }
      pos += 2
      return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
    }
    if (ch === 'u') {
      pos += 1
      if (pos < n && pattern[pos] === '{') {
        const end = pattern.indexOf('}', pos + 1)
        if (end < 0 || !/^[0-9a-fA-F]{1,6}$/.test(pattern.slice(pos + 1, end))) {
          fail('SYNTAX_ERROR', 'Invalid \\u{...} escape')
        }
        pos = end + 1
      } else {
        if (pos + 4 > n || !/^[0-9a-fA-F]{4}$/.test(pattern.slice(pos, pos + 4))) {
          fail('SYNTAX_ERROR', 'Invalid \\uHHHH escape')
        }
        pos += 4
      }
      return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
    }
    if (ch === 'b' || ch === 'B') {
      pos += 1
      return { hasQuantifier: false, canMatchEmpty: true, hasAmbiguousBranch: false }
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      if (!VALID_SIMPLE_ESCAPES.has(ch)) {
        fail('UNSUPPORTED_ESCAPE', `Unsupported escape \\${ch} in regex`)
      }
    }
    pos += 1
    return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
  }

  const parseAtom = (): RegexAstAnalysis => {
    const ch = pattern[pos]!
    if (ch === '^' || ch === '$') {
      pos += 1
      return { hasQuantifier: false, canMatchEmpty: true, hasAmbiguousBranch: false }
    }
    if (ch === '.') {
      pos += 1
      return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
    }
    if (ch === '[') {
      skipCharClass()
      return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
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
          fail('LOOKAROUND_FORBIDDEN', 'Lookbehind assertions (?<= / ?<!) are forbidden')
        } else if (next1 === '=' || next1 === '!') {
          fail('LOOKAROUND_FORBIDDEN', 'Lookahead assertions (?= / ?!) are forbidden')
        } else if (next1 === '<') {
          // Named capture group (?<name>...)
          const closeAngle = pattern.indexOf('>', pos + 2)
          if (closeAngle < 0) fail('SYNTAX_ERROR', 'Unclosed named capture group')
          pos = closeAngle + 1
        } else {
          fail('UNSUPPORTED_GROUP', `Unsupported group modifier (?${next1 ?? ''})`)
        }
      }
      const inner = parseAlt()
      if (pos >= n || pattern[pos] !== ')') {
        fail('SYNTAX_ERROR', 'Unclosed "(" group in regex')
      }
      pos += 1
      return inner
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      fail('SYNTAX_ERROR', `Nothing to repeat before "${ch}"`)
    }
    pos += 1
    return { hasQuantifier: false, canMatchEmpty: false, hasAmbiguousBranch: false }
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
      fail('SYNTAX_ERROR', `Invalid quantifier {${min},${max}}`)
    }
    if (min > MAX_QUANTIFIER_BOUND || (max !== null && max > MAX_QUANTIFIER_BOUND)) {
      fail('QUANTIFIER_TOO_LARGE', `Quantifier bound exceeds ${MAX_QUANTIFIER_BOUND}`)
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
      fail('NESTED_QUANTIFIER', 'Stacked quantifiers are forbidden')
    }

    const repeatsMoreThanOnce = max === null || max > 1
    if (repeatsMoreThanOnce) {
      if (atom.hasQuantifier) {
        fail('NESTED_QUANTIFIER', 'Nested quantifiers (potential ReDoS) are forbidden')
      }
      if (atom.canMatchEmpty) {
        fail('EMPTY_REPEAT', 'Quantifying a subexpression that can match empty string is forbidden')
      }
      if (atom.hasAmbiguousBranch) {
        fail('AMBIGUOUS_REPEAT', 'Quantifying an alternation group is forbidden to prevent ReDoS')
      }
    }
    return {
      hasQuantifier: true,
      canMatchEmpty: min === 0 || atom.canMatchEmpty,
      hasAmbiguousBranch: atom.hasAmbiguousBranch,
    }
  }

  const parseConcat = (): RegexAstAnalysis => {
    let count = 0
    let hasQuantifier = false
    let allCanMatchEmpty = true
    let hasAmbiguousBranch = false
    while (pos < n && pattern[pos] !== '|' && pattern[pos] !== ')') {
      const item = parseQuantified()
      count += 1
      if (item.hasQuantifier) hasQuantifier = true
      if (!item.canMatchEmpty) allCanMatchEmpty = false
      if (item.hasAmbiguousBranch) hasAmbiguousBranch = true
    }
    if (count === 0) {
      return { hasQuantifier: false, canMatchEmpty: true, hasAmbiguousBranch: false }
    }
    return { hasQuantifier, canMatchEmpty: allCanMatchEmpty, hasAmbiguousBranch }
  }

  const parseAlt = (): RegexAstAnalysis => {
    const branches: RegexAstAnalysis[] = [parseConcat()]
    while (pos < n && pattern[pos] === '|') {
      pos += 1
      branches.push(parseConcat())
    }
    if (branches.length === 1) return branches[0]!
    return {
      hasQuantifier: branches.some((b) => b.hasQuantifier),
      canMatchEmpty: branches.some((b) => b.canMatchEmpty),
      hasAmbiguousBranch: true,
    }
  }

  try {
    const root = parseAlt()
    if (pos < n) {
      return { ok: false, code: 'SYNTAX_ERROR', error: `Unexpected token "${pattern[pos]}" at offset ${pos}` }
    }
    if (root.canMatchEmpty) {
      return { ok: false, code: 'EMPTY_MATCH', error: 'Regex pattern must not match an empty string' }
    }
  } catch (err) {
    const typed = err as Error & { code?: string }
    return {
      ok: false,
      code: typed.code ?? 'INVALID_REGEX',
      error: typed.message || 'Invalid regex pattern',
    }
  }

  try {
    const compiled = new RegExp(pattern, 'g')
    if (compiled.test('')) {
      return { ok: false, code: 'EMPTY_MATCH', error: 'Regex pattern must not match an empty string' }
    }
  } catch (err) {
    return {
      ok: false,
      code: 'SYNTAX_ERROR',
      error: err instanceof Error ? err.message : 'Invalid regex syntax',
    }
  }

  return { ok: true }
}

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
  const wordsAnyCase = typeof obj.wordsAnyCase === 'boolean' ? obj.wordsAnyCase : defaults.wordsAnyCase
  const wordsWhole = typeof obj.wordsWhole === 'boolean' ? obj.wordsWhole : defaults.wordsWhole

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
      kinds,
      words,
      wordsAnyCase,
      wordsWhole,
      rules,
      actions,
      allowList,
      unmaskedProviders,
    },
  }
}

/**
 * Deterministic 8-char hex SHA-256 fingerprint over policy-relevant fields
 * (excludes `revision` and `onboardDismissedVersion` so identical policies share
 * the exact same fingerprint across machines during import/export verification).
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
    kinds: sortedKinds,
    words: config.words,
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules.map((r) => [r.kind, r.mode, r.pattern]),
    actions: sortedActions,
    allowList: config.allowList,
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
    kinds: { ...config.kinds },
    words: [...config.words],
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules.map((r) => ({ kind: r.kind, mode: r.mode, pattern: r.pattern })),
    actions: { ...config.actions },
    allowList: [...config.allowList],
    unmaskedProviders: [...config.unmaskedProviders],
  }
}

// ── Atomic 0600 Disk Persistence ────────────────────────────────────────────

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

export class PrivacyMaskConfigStore {
  private readonly configPath: string
  private readonly defaultEnabled: boolean
  private current: PrivacyMaskConfig
  private persisted: boolean

  constructor(options: { readonly dshHome: string; readonly defaultEnabled?: boolean }) {
    this.configPath = join(options.dshHome, CONFIG_FILENAME)
    this.defaultEnabled = Boolean(options.defaultEnabled)
    this.persisted = false
    this.current = createDefaultConfig(this.defaultEnabled)
    this.loadFromDisk()
  }

  getPath(): string {
    return this.configPath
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

  private loadFromDisk(): void {
    if (!existsSync(this.configPath)) {
      this.persisted = false
      this.current = createDefaultConfig(this.defaultEnabled)
      return
    }
    try {
      const raw = readFileSync(this.configPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const checked = validateAndNormalizeConfig(parsed, {
        defaultEnabled: this.defaultEnabled,
        strict: false,
      })
      if (checked.ok) {
        this.current = checked.config
        this.persisted = true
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
   * When `expectedRevision` is provided and mismatches `current.revision`, returns `{ ok: false, status: 409, current }`.
   */
  updateCas(
    candidate: unknown,
    expectedRevision?: number,
  ):
    | { readonly ok: true; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly status: 400 | 409; readonly code: string; readonly error: string; readonly current?: PrivacyMaskConfig } {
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
    const mergedCandidate =
      candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        ? {
            ...this.current,
            ...(candidate as Record<string, unknown>),
            version: CONFIG_VERSION,
          }
        : candidate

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

    atomicWriteFile0600(this.configPath, `${JSON.stringify(checked.config, null, 2)}\n`)
    this.current = checked.config
    this.persisted = true
    return {
      ok: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }

  /**
   * Import a full portable config JSON (atomic validation + regex safety check).
   * Preserves local `onboardDismissedVersion` unless explicitly set in import payload.
   */
  importConfig(
    raw: unknown,
    expectedRevision?: number,
  ):
    | { readonly ok: true; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly status: 400 | 409; readonly code: string; readonly error: string; readonly current?: PrivacyMaskConfig } {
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
    atomicWriteFile0600(this.configPath, `${JSON.stringify(checked.config, null, 2)}\n`)
    this.current = checked.config
    this.persisted = true
    return {
      ok: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }

  dismissOnboard(version: string = CURRENT_ONBOARD_VERSION): PrivacyMaskConfig {
    if (this.current.onboardDismissedVersion === version && this.persisted) {
      return this.current
    }
    const next: PrivacyMaskConfig = {
      ...this.current,
      revision: this.current.revision + 1,
      onboardDismissedVersion: version,
    }
    atomicWriteFile0600(this.configPath, `${JSON.stringify(next, null, 2)}\n`)
    this.current = next
    this.persisted = true
    return this.current
  }

  addAllowListValue(
    rawValue: string,
  ):
    | { readonly ok: true; readonly added: boolean; readonly config: PrivacyMaskConfig; readonly fingerprint: string }
    | { readonly ok: false; readonly code: string; readonly error: string } {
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
    const next: PrivacyMaskConfig = {
      ...this.current,
      revision: this.current.revision + 1,
      allowList: [...this.current.allowList, trimmed],
    }
    atomicWriteFile0600(this.configPath, `${JSON.stringify(next, null, 2)}\n`)
    this.current = next
    this.persisted = true
    return {
      ok: true,
      added: true,
      config: this.current,
      fingerprint: computeConfigFingerprint(this.current),
    }
  }
}

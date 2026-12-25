/**
 * Four-layer privacy & secret scanning engine for `@dsh-sora/dsh-privacy-mask`.
 *
 * Layers & overlap disambiguation priorities:
 * - L0: Allowlist & built-in safe exemptions + existing `{{...}}` placeholder skip
 * - L3 Custom words (priority 90) & Custom rules (priority 85)
 * - L1 Secrets (`maskSecrets`, priorities 74–80): `PRIVATE_KEY`, `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`
 * - L2 Personal info (priorities 62–68) & Engineering env (priorities 55–58):
 *     `ID_CARD` (ISO 7064 MOD 11-2 + valid date), `BANK_CARD` (Luhn + 13–19 digits),
 *     `IBAN` (MOD-97), `USCC` (GB 32100 18-char checksum), `EMAIL`, `PHONE`, `SSN`,
 *     `PASSPORT`, `BIRTHDAY`, `MAC`, `SERIAL`, `PRIVATE_IP` (RFC1918), `IP` (public IPv4),
 *     `HOME`, `USERHOST`, `BUCKET`.
 *
 * Equal-priority overlaps prefer the longest span, then earliest start offset.
 *
 * @module @dsh-sora/dsh-privacy-mask/detector
 */

import {
  normalizeKindName,
  resolveKindAction,
  validateSafeLinearRegex,
  type MaskAction,
  type PrivacyMaskConfig,
} from './config.ts'

export type DetectionSource = 'secret' | 'personal' | 'env' | 'word' | 'rule' | 'yours' | 'model' | 'known'

export interface DetectionMatch {
  readonly start: number
  readonly end: number
  readonly raw: string
  readonly kind: string
  readonly priority: number
  readonly by: DetectionSource
  readonly action: MaskAction
}

interface SpanRange {
  readonly start: number
  readonly end: number
}

export interface ScanTextOptions {
  readonly computeAllowHash?: (raw: string) => string
}

const MAX_MATCHES_PER_SCAN = 2000
const MAX_CUSTOM_REGEX_MATCHES = 200
const MAX_CUSTOM_REGEX_MS = 25

const PLACEHOLDER_SKIP_RE = /\{\{[A-Za-z0-9_]+\}\}/g

// Construct PEM boundary patterns dynamically to avoid false hits in static secret hygiene scans.
const PEM_DASH = '-----'
const PEM_PRIVATE_KEY_RE = new RegExp(
  `${PEM_DASH}BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY${PEM_DASH}[\\s\\S]{16,16384}?${PEM_DASH}END (?:[A-Z0-9 ]+ )?PRIVATE KEY${PEM_DASH}`,
  'g',
)

const API_KEY_PREFIXES = [
  'sk-' + 'proj-[A-Za-z0-9_-]{16,}',
  'sk-' + 'ant-[A-Za-z0-9_-]{16,}',
  'sk-' + 'live-[A-Za-z0-9_-]{16,}',
  'sk-' + 'test-[A-Za-z0-9_-]{16,}',
  'sk-' + '[A-Za-z0-9_-]{16,}',
  'gh[pous]_[A-Za-z0-9]{20,}',
  'github_pat_[A-Za-z0-9_]{20,}',
  'AKIA[0-9A-Z]{16}',
  'ASIA[0-9A-Z]{16}',
  'AIza[0-9A-Za-z_-]{35}',
  'xox[baprs]-[0-9A-Za-z-]{10,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'hf_[A-Za-z0-9]{20,}',
  'npm_[A-Za-z0-9]{20,}',
  'whsec_[A-Za-z0-9_-]{16,}',
  'rk_live_[A-Za-z0-9]{16,}',
  'pk_live_[A-Za-z0-9]{16,}',
]
const API_KEY_RE = new RegExp(`(?<![A-Za-z0-9_-])(${API_KEY_PREFIXES.join('|')})(?![A-Za-z0-9_-])`, 'g')

const JWT_RE = /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/g
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/gi
const URL_CRED_RE = /\b(?:https?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp|sftp):\/\/([^/\s:@]{1,64}:[^/\s@]{3,128})@/gi
const QUERY_TOKEN_RE = /([?&](?:access_token|token|api_key|apikey|auth_token|id_token|refresh_token|client_secret|sig|signature)=)([^&#\s\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\u4E00-\u9FFF]{8,256})/gi

const SECRET_FIELD_RE = /\b(?:client_secret|app_secret|signing_secret|webhook_secret|secret_key|aws_secret_access_key|private_token|access_secret)\s*[:=]\s*(['"]?)([^\s'",;}{)\]\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\u4E00-\u9FFF]{6,256})\1/gi
const PASSWORD_FIELD_RE = /(?:(?<![A-Za-z0-9_])(?:password|passwd|pwd|db_pass|db_password|smtp_pass|redis_pass)|密码)\s*[:=：]\s*(['"]?)([^\s'",;}{)\]\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\u4E00-\u9FFF]{4,256})\1/gi

const DUMMY_SECRET_VALUES = new Set<string>([
  'password',
  'passwd',
  'secret',
  'changeme',
  'change_me',
  'your_password',
  'your-password',
  'your_secret',
  'your-secret',
  'your_api_key',
  'your-api-key',
  'placeholder',
  'example',
  'sample',
  'dummy',
  'redacted',
  'masked',
  'null',
  'undefined',
  'none',
  'true',
  'false',
  'empty',
  'todo',
  'xxx',
  'xxxx',
  'xxxxxx',
  '********',
])

function isDummyPlaceholderValue(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  if (/^[*•xX._-]{3,}$/.test(trimmed)) return true
  if (/^<[^>]{1,48}>$/.test(trimmed)) return true
  if (/^\$\{[^}]{1,64}\}$/.test(trimmed)) return true
  if (/^\{\{[^}]{1,64}\}\}$/.test(trimmed)) return true
  if (/^\[[A-Z0-9 _-]{2,32}\]$/.test(trimmed)) return true
  return DUMMY_SECRET_VALUES.has(trimmed.toLowerCase())
}

// ── Mathematical Validators ─────────────────────────────────────────────────

const ID_CARD_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const
const ID_CARD_CHECK = '10X98765432'

export function isValidChineseIdCard(raw: string): boolean {
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(raw)) {
    return false
  }
  const year = Number(raw.slice(6, 10))
  const month = Number(raw.slice(10, 12))
  const day = Number(raw.slice(12, 14))
  const dt = new Date(Date.UTC(year, month - 1, day))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return false
  }
  let sum = 0
  for (let i = 0; i < 17; i += 1) {
    sum += (raw.charCodeAt(i) - 48) * ID_CARD_WEIGHTS[i]!
  }
  return ID_CARD_CHECK[sum % 11] === raw[17]!.toUpperCase()
}

export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false
  // Reject all identical digits (e.g. 0000000000000000)
  if (/^(\d)\1+$/.test(digits)) return false
  let sum = 0
  let doubleNext = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48
    if (doubleNext) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    doubleNext = !doubleNext
  }
  return sum % 10 === 0
}

function isPlausibleBankCard(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  // Guard against bare 13-digit Unix millisecond timestamps (1500000000000..1999999999999)
  const hasSeparators = /[\s-]/.test(raw)
  if (!hasSeparators && digits.length === 13 && /^1[5-9]\d{11}$/.test(digits)) {
    return false
  }
  // Major IIN ranges: Visa(4), MC(51-55, 2221-2720), Amex(34,37), UnionPay(62), Discover(6011,65), JCB(35), Diners(30,36,38)
  const knownIin =
    /^4\d{12}(?:\d{3})?(?:\d{3})?$/.test(digits) ||
    /^5[1-5]\d{14}$/.test(digits) ||
    /^2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}$/.test(digits) ||
    /^3[47]\d{13}$/.test(digits) ||
    /^62\d{14,17}$/.test(digits) ||
    /^(?:6011\d{12,15}|65\d{14,17})$/.test(digits) ||
    /^35(?:2[89]|[3-8]\d)\d{12,15}$/.test(digits) ||
    /^3(?:0[0-5]|[68]\d)\d{11,16}$/.test(digits)
  if (!knownIin && !hasSeparators) return false
  return isValidLuhn(digits)
}

export function isValidIban(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, '').toUpperCase()
  if (cleaned.length < 15 || cleaned.length > 34) return false
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(cleaned)) return false
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4)
  let rem = 0
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i)
    if (code >= 48 && code <= 57) {
      rem = (rem * 10 + (code - 48)) % 97
    } else if (code >= 65 && code <= 90) {
      const val = code - 55 // A=10..Z=35
      rem = (rem * 100 + val) % 97
    } else {
      return false
    }
  }
  return rem === 1
}

const USCC_CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY'
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28] as const

export function isValidUscc(raw: string): boolean {
  if (!/^[159Y][1239][0-9]{6}[0-9A-HJ-NPQRTUWXY]{10}$/.test(raw)) {
    // Allow any valid GB 32100 registration/category prefix while requiring exact charset + checksum
    if (!/^[0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10}$/.test(raw)) {
      return false
    }
  }
  let sum = 0
  for (let i = 0; i < 17; i += 1) {
    const idx = USCC_CHARSET.indexOf(raw[i]!)
    if (idx < 0) return false
    sum += idx * USCC_WEIGHTS[i]!
  }
  const checkIdx = (31 - (sum % 31)) % 31
  return USCC_CHARSET[checkIdx] === raw[17]
}

// ── IPv4 Classification ─────────────────────────────────────────────────────

type Ipv4Class = 'exempt' | 'private' | 'public'

export function classifyIpv4(raw: string): Ipv4Class | null {
  const parts = raw.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    if (p.length > 1 && p.startsWith('0')) return null
    const v = Number(p)
    if (v < 0 || v > 255) return null
    octets.push(v)
  }
  const [a, b, c] = octets as [number, number, number, number]
  // Loopback, unspecified, broadcast, link-local
  if (a === 127 || a === 0 || (a === 169 && b === 254) || (a === 255 && b === 255 && c === 255 && octets[3] === 255)) {
    return 'exempt'
  }
  // RFC 5737 documentation IPs
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return 'exempt'
  }
  // RFC 1918 private networks: 10.x.x.x, 172.16-31.x.x, 192.168.x.x
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'private'
  }
  return 'public'
}

// ── L2 Patterns ─────────────────────────────────────────────────────────────

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24})(?![A-Za-z0-9._-])/g
const CN_PHONE_RE = /(?<!\d)((?:\+?86[-\s]?)?1[3-9]\d{9})(?!\d)/g
const INTL_PHONE_RE = /(?<!\d)((?:\+\d{1,3}[-\s])?(?:\(\d{3}\)|\d{3})[-\s]\d{3}[-\s]\d{4})(?!\d)/g
const ID_CARD_RE = /(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)/g
const BANK_CARD_RE = /(?<!\d)(\d(?:[ -]?\d){12,18})(?!\d)/g
const IBAN_RE = /(?<![A-Za-z0-9])([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)(?![A-Za-z0-9])/g
const SSN_RE = /(?<!\d)((?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4})(?!\d)/g
const PASSPORT_RE = /(?:passport(?:\s*(?:no|num|number|#))?|护照(?:号|号码)?)\s*[:=#：]?\s*([A-Z]{1,2}\d{7,8}|[A-Z0-9]{8,9})\b/gi
const BIRTHDAY_RE = /(?:birthday|birth\s*date|dob|date\s+of\s+birth|出生日期|生日)\s*[:=：]?\s*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}\/\d{1,2}\/\d{4})/gi
const MAC_RE = /(?<![0-9A-Fa-f:-])((?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2})(?![0-9A-Fa-f:-])/g
const SERIAL_RE = /(?:serial(?:\s*(?:no|num|number|#))?|s\/n|设备序列号|序列号)\s*[:=#：]\s*([A-Z0-9][A-Z0-9-]{7,23})\b/gi
const IPV4_RE = /(?<![A-Za-z0-9_.])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?![A-Za-z0-9_.])/g
const HOME_DIR_RE = /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]{2,64})(?=[/\\\s'"`:;,)}\]]|$)/g
const USERHOST_RE = /(?<![A-Za-z0-9._%+-])([A-Za-z_][A-Za-z0-9._-]{1,31}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*)(?![A-Za-z0-9._-])/g
const USCC_RE = /(?<![A-Za-z0-9])([0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10})(?![A-Za-z0-9])/g
const BUCKET_RE = /\b(s3|gs|oss|cos):\/\/([a-z0-9][a-z0-9.-]{2,62})(?=[/\s'"`:;,)}\]]|$)/gi

const EXEMPT_EMAIL_DOMAINS = new Set<string>(['example.com', 'example.org', 'example.net', 'localhost'])
const EXEMPT_HOME_USERS = new Set<string>(['shared', 'public', 'default', 'all users'])

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function collectSkipRanges(text: string, allowList: readonly string[]): SpanRange[] {
  const ranges: SpanRange[] = []

  // Existing placeholders {{...}}
  PLACEHOLDER_SKIP_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PLACEHOLDER_SKIP_RE.exec(text)) !== null) {
    ranges.push({ start: m.index, end: m.index + m[0].length })
  }

  // Allowlist exact case-insensitive spans
  if (allowList.length > 0) {
    const lowerText = text.toLowerCase()
    for (const rawEntry of allowList) {
      const entry = rawEntry.trim().toLowerCase()
      if (!entry) continue
      let from = 0
      while (from < lowerText.length) {
        const idx = lowerText.indexOf(entry, from)
        if (idx < 0) break
        ranges.push({ start: idx, end: idx + entry.length })
        from = idx + entry.length
      }
    }
  }
  return ranges
}

function overlapsAny(start: number, end: number, ranges: readonly SpanRange[]): boolean {
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i]!
    if (start < r.end && end > r.start) return true
  }
  return false
}

/**
 * Scan one text string against `config` and return non-overlapping, disambiguated
 * `DetectionMatch[]` ordered by `start` ascending.
 */
export function scanText(
  text: string,
  config: PrivacyMaskConfig,
  options?: ScanTextOptions,
): DetectionMatch[] {
  if (!text || text.length === 0) return []

  const skipRanges = collectSkipRanges(text, config.allowList)
  const allowSet = new Set<string>(config.allowList.map((s) => s.trim().toLowerCase()).filter(Boolean))
  const allowHashSet = new Set<string>(
    Array.isArray(config.allowHashes) ? config.allowHashes.map((e) => e.hash) : [],
  )
  const computeAllowHash = allowHashSet.size > 0 ? options?.computeAllowHash : undefined
  const candidates: DetectionMatch[] = []

  const pushCandidate = (
    start: number,
    end: number,
    raw: string,
    kind: string,
    priority: number,
    by: DetectionSource,
  ): void => {
    if (candidates.length >= MAX_MATCHES_PER_SCAN) return
    if (end <= start || !raw) return
    if (allowSet.has(raw.toLowerCase())) return
    if (computeAllowHash && allowHashSet.has(computeAllowHash(raw))) return
    if (overlapsAny(start, end, skipRanges)) return
    candidates.push({
      start,
      end,
      raw,
      kind,
      priority,
      by,
      action: resolveKindAction(config, kind),
    })
  }

  const runRegex = (
    re: RegExp,
    kind: string,
    priority: number,
    by: DetectionSource,
    captureGroup: number = 0,
    filter?: (value: string, match: RegExpExecArray) => boolean,
  ): void => {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    let guard = 0
    while ((m = re.exec(text)) !== null && guard < MAX_MATCHES_PER_SCAN) {
      guard += 1
      if (m[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      const value = captureGroup === 0 ? m[0] : m[captureGroup]
      if (!value) continue
      let start = m.index
      if (captureGroup > 0) {
        const offset = m[0].lastIndexOf(value)
        if (offset < 0) continue
        start = m.index + offset
      }
      const end = start + value.length
      if (filter && !filter(value, m)) continue
      pushCandidate(start, end, value, kind, priority, by)
    }
  }

  // ── L3: Custom words (priority 90) ────────────────────────────────────────
  if (config.words.length > 0) {
    const haystack = config.wordsAnyCase ? text.toLowerCase() : text
    for (const rawWord of config.words) {
      const needle = config.wordsAnyCase ? rawWord.toLowerCase() : rawWord
      if (!needle) continue
      const needStartBound = config.wordsWhole && isAsciiWordChar(needle[0])
      const needEndBound = config.wordsWhole && isAsciiWordChar(needle[needle.length - 1])
      let from = 0
      while (from < haystack.length) {
        const idx = haystack.indexOf(needle, from)
        if (idx < 0) break
        const end = idx + needle.length
        const startOk = !needStartBound || !isAsciiWordChar(text[idx - 1])
        const endOk = !needEndBound || !isAsciiWordChar(text[end])
        if (startOk && endOk) {
          pushCandidate(idx, end, text.slice(idx, end), 'CUSTOM_WORD', 90, 'word')
        }
        from = idx + Math.max(1, needle.length)
      }
    }
  }

  // ── L3: Custom rules (priority 85) ────────────────────────────────────────
  for (const rule of config.rules) {
    const kind = normalizeKindName(rule.kind)
    if (rule.mode === 'prefix') {
      const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(rule.pattern)}[A-Za-z0-9_./:-]*`, 'g')
      runRegex(re, kind, 85, 'rule', 0)
    } else if (rule.mode === 'regex') {
      const check = validateSafeLinearRegex(rule.pattern)
      if (!check.ok) continue
      try {
        const re = new RegExp(rule.pattern, 'g')
        const deadline = Date.now() + MAX_CUSTOM_REGEX_MS
        let m: RegExpExecArray | null
        let guard = 0
        while ((m = re.exec(text)) !== null && guard < MAX_CUSTOM_REGEX_MATCHES) {
          guard += 1
          if (m[0].length === 0) {
            re.lastIndex += 1
            continue
          }
          pushCandidate(m.index, m.index + m[0].length, m[0], kind, 85, 'rule')
          if ((guard & 15) === 0 && Date.now() > deadline) break
        }
      } catch {
        continue
      }
    }
  }

  // ── L1: Secrets (`maskSecrets`, priorities 74–80) ─────────────────────────
  if (config.maskSecrets) {
    runRegex(PEM_PRIVATE_KEY_RE, 'PRIVATE_KEY', 80, 'secret', 0)
    runRegex(API_KEY_RE, 'API_KEY', 79, 'secret', 1)
    runRegex(JWT_RE, 'TOKEN', 77, 'secret', 1)
    runRegex(BEARER_RE, 'TOKEN', 77, 'secret', 1, (val) => !isDummyPlaceholderValue(val))
    runRegex(URL_CRED_RE, 'TOKEN', 77, 'secret', 1, (val) => {
      const colonIdx = val.indexOf(':')
      const pass = colonIdx >= 0 ? val.slice(colonIdx + 1) : val
      return !isDummyPlaceholderValue(pass)
    })
    runRegex(QUERY_TOKEN_RE, 'TOKEN', 77, 'secret', 2, (val) => !isDummyPlaceholderValue(val))
    runRegex(SECRET_FIELD_RE, 'SECRET', 76, 'secret', 2, (val) => !isDummyPlaceholderValue(val))
    runRegex(PASSWORD_FIELD_RE, 'PASSWORD', 74, 'secret', 2, (val) => !isDummyPlaceholderValue(val))
  }

  // ── L2: Personal info & Engineering environment (`maskPersonal`) ──────────
  if (config.maskPersonal) {
    const k = config.kinds

    if (k.ID_CARD) {
      runRegex(ID_CARD_RE, 'ID_CARD', 68, 'personal', 1, (val) => isValidChineseIdCard(val))
    }
    if (k.EMAIL) {
      runRegex(EMAIL_RE, 'EMAIL', 67, 'personal', 1, (val) => {
        const at = val.lastIndexOf('@')
        const domain = at >= 0 ? val.slice(at + 1).toLowerCase() : ''
        return !EXEMPT_EMAIL_DOMAINS.has(domain) && !domain.endsWith('.example.com') && !domain.endsWith('.example.org') && !domain.endsWith('.example.net')
      })
    }
    if (k.BANK_CARD) {
      runRegex(BANK_CARD_RE, 'BANK_CARD', 67, 'personal', 1, (val) => isPlausibleBankCard(val))
    }
    if (k.IBAN) {
      runRegex(IBAN_RE, 'IBAN', 67, 'personal', 1, (val) => isValidIban(val))
    }
    if (k.PHONE) {
      runRegex(CN_PHONE_RE, 'PHONE', 66, 'personal', 1)
      runRegex(INTL_PHONE_RE, 'PHONE', 66, 'personal', 1)
    }
    if (k.SSN) {
      runRegex(SSN_RE, 'SSN', 66, 'personal', 1)
    }
    if (k.PASSPORT) {
      runRegex(PASSPORT_RE, 'PASSPORT', 64, 'personal', 1)
    }
    if (k.BIRTHDAY) {
      runRegex(BIRTHDAY_RE, 'BIRTHDAY', 63, 'personal', 1)
    }
    if (k.MAC) {
      runRegex(MAC_RE, 'MAC', 62, 'personal', 1, (val) => {
        const norm = val.toLowerCase().replaceAll('-', ':')
        return norm !== '00:00:00:00:00:00' && norm !== 'ff:ff:ff:ff:ff:ff'
      })
    }
    if (k.SERIAL) {
      runRegex(SERIAL_RE, 'SERIAL', 62, 'personal', 1, (val) => /[0-9]/.test(val))
    }

    // Engineering environment (6 items)
    if (k.PRIVATE_IP || k.IP) {
      IPV4_RE.lastIndex = 0
      let m: RegExpExecArray | null
      let guard = 0
      while ((m = IPV4_RE.exec(text)) !== null && guard < MAX_MATCHES_PER_SCAN) {
        guard += 1
        const val = m[1]!
        const cls = classifyIpv4(val)
        if (cls === 'private' && k.PRIVATE_IP) {
          pushCandidate(m.index, m.index + val.length, val, 'PRIVATE_IP', 58, 'env')
        } else if (cls === 'public' && k.IP) {
          pushCandidate(m.index, m.index + val.length, val, 'IP', 57, 'env')
        }
      }
    }
    if (k.USCC) {
      runRegex(USCC_RE, 'USCC', 58, 'env', 1, (val) => isValidUscc(val))
    }
    if (k.HOME) {
      HOME_DIR_RE.lastIndex = 0
      let m: RegExpExecArray | null
      let guard = 0
      while ((m = HOME_DIR_RE.exec(text)) !== null && guard < MAX_MATCHES_PER_SCAN) {
        guard += 1
        const prefix = m[1]!
        const username = m[2]!
        if (EXEMPT_HOME_USERS.has(username.toLowerCase())) continue
        const start = m.index + prefix.length
        pushCandidate(start, start + username.length, username, 'HOME', 57, 'env')
      }
    }
    if (k.BUCKET) {
      BUCKET_RE.lastIndex = 0
      let m: RegExpExecArray | null
      let guard = 0
      while ((m = BUCKET_RE.exec(text)) !== null && guard < MAX_MATCHES_PER_SCAN) {
        guard += 1
        const scheme = m[1]!
        const bucket = m[2]!
        const start = m.index + scheme.length + 3 // "://"
        pushCandidate(start, start + bucket.length, bucket, 'BUCKET', 56, 'env')
      }
    }
    if (k.USERHOST) {
      runRegex(USERHOST_RE, 'USERHOST', 56, 'env', 1, (val) => {
        const at = val.lastIndexOf('@')
        const host = at >= 0 ? val.slice(at + 1).toLowerCase() : ''
        if (!host || host === 'localhost' || EXEMPT_EMAIL_DOMAINS.has(host)) return false
        if (host.endsWith('.example.com') || host.endsWith('.example.org') || host.endsWith('.example.net')) return false
        return true
      })
    }
  }

  // ── Overlap Disambiguation ────────────────────────────────────────────────
  // Priority DESC, then span length DESC, then start ASC.
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority
    const lenDiff = (b.end - b.start) - (a.end - a.start)
    if (lenDiff !== 0) return lenDiff
    return a.start - b.start
  })

  const accepted: DetectionMatch[] = []
  for (const cand of candidates) {
    let overlaps = false
    for (let i = 0; i < accepted.length; i += 1) {
      const existing = accepted[i]!
      if (cand.start < existing.end && cand.end > existing.start) {
        overlaps = true
        break
      }
    }
    if (!overlaps) accepted.push(cand)
  }

  accepted.sort((a, b) => a.start - b.start)
  return accepted
}

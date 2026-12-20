/**
 * Safe one-click MCP server scanner, secret redactor, transactional importer,
 * and connectivity prober targeting DSH `mcp-manager` + `ctx.credentials`.
 *
 * Security & DSH v0.2.2-rc.5 guarantees:
 * - Zero plaintext secrets in scan responses: redacts `env`, `headers`, URL
 *   userinfo & sensitive query params, and `args` secret flags / token prefixes /
 *   high-entropy tokens into `${credential:MCP_<SAN>_<HASH4>_<KEY>}` references.
 * - Server-side `scanId` cache: `importMcpServers` accepts ONLY `{ scanId, selections }`
 *   and NEVER accepts arbitrary `command`, `url`, `srcPath`, or plaintext secrets
 *   from the frontend.
 * - Collision-resistant credential refs (`MCP_<SAN>_<HASH4>_<KEY>`) that never
 *   overwrite unrelated existing credentials.
 * - Local pre-validation matching `@deepseek-ai/dsh-mcp-manager` (`SERVER_NAME_PATTERN`,
 *   transport mutual exclusion, `http:`/`https:` URL check, `assertTemplateSyntax`).
 * - Policy:
 *   - External `stdio` MCP imports with `enabled: false` by default (can probe & enable after).
 *   - Legacy `sse` MCP is listed unchecked with `legacySse: true`, optionally importable
 *     as `streamable-http` (`enabled: false`) when user explicitly opts in (`allowLegacySseAsHttp: true`).
 *   - Plugin-registered server names forbid `overwrite` (only `rename` or `skip`).
 * - Transactional dual-store write: pre-validate -> write credentials -> `settings.update`
 *   with up to 2 conflict retries (409 / `SETTINGS_CONFLICT`) -> automatic credential
 *   rollback (`credentials.unset`) on final failure.
 *
 * @module @dsh-sora/dsh-session-import/core/mcp-import
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { dedupExistingRealDirs, listOmpProfileDirs } from './discovery.ts'
import { formatSafeJsonParseError, parseJsonc, parseTomlMcp } from './parsers.ts'
import { loadImportConfig } from './saved-dirs.ts'
import {
  DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
  DEFAULT_WALK_DEADLINE_MS,
  SecurityError,
  assertNoSymlinkComponents,
  assertSafeMcpConfigFile,
  assertSafeScanRoot,
  getEnvCaseInsensitive,
  getSafeAutoEnvPath,
  isUncPath,
  raceWithAbortAndDeadline,
  readFileBounded,
  resolveEffectiveDshHome,
  sanitizeAutoBaseDir,
  withPathLock,
  type ExpectedFileIdentity,
  type ReadFileBoundedOptions,
} from './security.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
export const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const TEMPLATE_TOKEN_EXACT_RE = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/
const TEMPLATE_PLACEHOLDER_GLOBAL_RE = /\$\{(?:credential|env):[A-Za-z_][A-Za-z0-9_]*\}/g
const SAFE_AUTH_SCHEME_PREFIX_RE = /^(?:Bearer|Basic|Token|ApiKey)\s*$/i
const TEMPLATE_SUSPECT_RE = /\$\{[^}]*\}/g
const ENV_TEMPLATE_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g
const BARE_ENV_VAR_RE = /^\$([A-Z_][A-Z0-9_]{1,})$/
const MAX_MCP_CONFIG_BYTES = 2 * 1024 * 1024 // 2 MiB
const SCAN_CACHE_TTL_MS = 15 * 60 * 1000
const MAX_CACHED_SCANS = 16
const MAX_CONFLICT_RETRIES = 2

const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|pass(?:word)?|pwd|auth(?:orization)?|credential|cookie|private[_-]?key|bearer|pat|access[_-]?key|client[_-]?secret|session[_-]?id|signing)/i

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:api[_-]?key|apikey|key|token|access[_-]?token|auth|secret|password|pwd|sig|signature|bearer|client[_-]?secret|pat)$/i

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[_-]?key|apikey|token|access[_-]?token|secret|password|pass|pwd|auth|bearer|key|k|pat|client[_-]?secret)$/i

const HEADER_ARG_FLAG_RE = /^(?:--?headers?|-H)$/

const SENSITIVE_PATH_SEGMENT_NAME_RE =
  /^(?:api[_-]?key|apikey|token|access[_-]?token|secret|password|pwd|auth[_-]?token|bearer|pat|credential)$/i

const SAFE_NON_SECRET_PATH_VERB_RE =
  /^(?:refresh|revoke|verify|validate|exchange|introspect|create|delete|list|status|info|health|login|logout|callback|oauth|mcp|sse|rpc|v\d+)$/i

const INLINE_SECRET_TOKEN_RE =
  /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9._-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|glpat-[A-Za-z0-9._-]{6,}|xox[bpar]-[A-Za-z0-9-]{6,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?)/g

const INLINE_AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+([^\s&;#,/?]+)/gi

const UNSAFE_URL_SECRET_CHARS_RE = /[\s\x00-\x1f\x7f"'<>\\#?]/

const KNOWN_SECRET_VALUE_PREFIXES = [
  'sk-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'glpat-',
  'xoxb-',
  'xoxp-',
  'xoxa-',
  'xoxr-',
  'akia',
  'asia',
  'bearer ',
  'basic ',
]

export type McpSourceId =
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'opencode'
  | 'pi'
  | 'pi-desktop'
  | 'omp'
  | 'antigravity'
  | 'custom'

export type McpTransportKind = 'stdio' | 'streamable-http' | 'sse'
export type McpConflictAction = 'skip' | 'overwrite' | 'rename'

export interface DshSettingsDescriptorLike {
  readonly ns: string
  readonly value?: unknown
  readonly revision: number
}

export interface DshSettingsServiceLike {
  describe(options?: { readonly redactSecrets?: boolean }): readonly DshSettingsDescriptorLike[]
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}

export interface DshCredentialsServiceLike {
  describe?(ref: string): Promise<{ readonly configured?: boolean; readonly writable?: boolean }>
  setIfAbsent?(ref: string, value: string): Promise<boolean>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

export interface DshMcpManagerLike {
  list?(): readonly { readonly name: string; readonly configured?: boolean; readonly status?: unknown }[]
  probe?(name: string, options?: Record<string, unknown>): Promise<unknown>
}

export interface McpHostServices {
  readonly settings?: DshSettingsServiceLike
  readonly credentials?: DshCredentialsServiceLike
  readonly mcpManager?: DshMcpManagerLike
}

export interface McpSourceOccurrence {
  readonly itemId: string
  readonly source: McpSourceId
  readonly sourceFile: string
  readonly rawName: string
  readonly transport: McpTransportKind
  readonly status: 'new' | 'conflict' | 'reserved' | 'blocked'
  readonly sourceDisabled: boolean
}

export interface ScannedMcpItem {
  readonly itemId: string
  readonly source: McpSourceId
  readonly sourceFile: string
  readonly rawName: string
  readonly targetName: string
  readonly transport: McpTransportKind
  readonly legacySse: boolean
  readonly defaultSelected: boolean
  readonly defaultEnabled: boolean
  readonly sourceDisabled: boolean
  readonly status: 'new' | 'conflict' | 'reserved' | 'blocked'
  readonly blockedReason?: 'missing_env_var' | 'unsupported_template' | 'invalid_config'
  readonly missingEnvVars: readonly string[]
  readonly unsupportedTemplates: readonly string[]
  readonly credentialRefs: readonly string[]
  /** Number of scanned sources sharing this normalized `targetName` (`>= 1`). */
  readonly duplicateCount: number
  /** All occurrences sharing this `targetName` (contains zero plaintext secrets). */
  readonly mergedSources: readonly McpSourceOccurrence[]
  readonly preview: {
    readonly command?: string
    readonly args?: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly cwd?: string
    readonly url?: string
    readonly headers?: Readonly<Record<string, string>>
  }
}

export interface McpScanWarning {
  readonly source: McpSourceId
  readonly path?: string
  readonly message: string
}

export interface McpScanResult {
  readonly scanId: string
  readonly items: readonly ScannedMcpItem[]
  readonly warnings: readonly McpScanWarning[]
}

export interface McpImportSelection {
  readonly itemId: string
  readonly conflictAction?: McpConflictAction
  readonly targetName?: string
  readonly enabled?: boolean
  readonly allowLegacySseAsHttp?: boolean
}

export interface McpImportItemResult {
  readonly itemId: string
  readonly source: McpSourceId
  readonly targetName: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly enabled: boolean
  readonly action: 'imported' | 'overwritten' | 'renamed' | 'skipped' | 'failed'
  readonly createdCredentials: readonly string[]
  readonly error?: string
}

export interface McpImportBatchResult {
  readonly results: readonly McpImportItemResult[]
  readonly summary: {
    readonly imported: number
    readonly overwritten: number
    readonly renamed: number
    readonly skipped: number
    readonly failed: number
  }
}

interface InternalMcpCandidate extends ScannedMcpItem {
  /** Server-side-only secret values keyed by proposed credential ref name (NEVER sent to client). */
  readonly secretsByRef: Readonly<Record<string, string>>
}

interface CachedMcpScan {
  readonly createdAt: number
  readonly dshHome: string
  readonly items: Map<string, InternalMcpCandidate>
}

interface RawExternalMcpEntry {
  readonly source: McpSourceId
  readonly sourceFile: string
  readonly rawName: string
  readonly transport: McpTransportKind
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly envHttpHeaders?: Readonly<Record<string, string>>
  readonly bearerTokenEnvVar?: string
  readonly sourceDisabled: boolean
}

/** Normalize an external server name into DSH's strict `/^[A-Za-z0-9_-]{1,32}$/`. */
export function normalizeMcpServerName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return cleaned || 'mcp-server'
}

/**
 * Build a collision-resistant DSH `CredentialRef` (`MCP_<SAN>_<HASH4>_<KEY>`).
 * Always starts with a letter and strictly matches `/^[A-Za-z_][A-Za-z0-9_]*$/`.
 */
export function buildMcpCredentialRef(
  source: McpSourceId,
  rawServerName: string,
  fieldKey: string,
): string {
  const san = rawServerName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 16) || 'SRV'
  const hash4 = createHash('sha256')
    .update(`${source}:${rawServerName}`)
    .digest('hex')
    .slice(0, 4)
    .toUpperCase()
  const keyPart = fieldKey
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24) || 'SECRET'
  return `MCP_${san}_${hash4}_${keyPart}`
}

/** Strict local replica of `@deepseek-ai/dsh-mcp-client#assertTemplateSyntax`. */
export function assertMcpTemplateSyntax(value: string, where: string): void {
  for (const match of value.matchAll(TEMPLATE_SUSPECT_RE)) {
    if (!TEMPLATE_TOKEN_EXACT_RE.test(match[0])) {
      throw new Error(`${where}: "${match[0]}" is not a valid template token — use \${credential:REF}`)
    }
  }
}

function isLikelySecretValue(raw: string): boolean {
  const val = raw.trim()
  if (val.length < 6) return false
  if (TEMPLATE_TOKEN_EXACT_RE.test(val)) return false
  const lower = val.toLowerCase()
  if (KNOWN_SECRET_VALUE_PREFIXES.some((p) => lower.startsWith(p))) return true
  if (/^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(val)) return true
  if (val.length >= 32 && /^[0-9a-f]+$/i.test(val) && /[a-f]/i.test(val) && /[0-9]/.test(val)) {
    return true
  }

  // High-entropy token heuristic (e.g. 24+ chars without spaces/slashes, mixed char classes)
  if (
    val.length >= 24
    && !/\s/.test(val)
    && !val.includes('/')
    && !val.includes('\\')
    && !val.startsWith('http:')
    && !val.startsWith('https:')
    && !val.startsWith('${')
  ) {
    let classes = 0
    if (/[a-z]/.test(val)) classes += 1
    if (/[A-Z]/.test(val)) classes += 1
    if (/[0-9]/.test(val)) classes += 1
    if (/[_-]/.test(val)) classes += 1
    if (classes >= 3) return true
  }
  return false
}

function hasInlineSecret(text: string): boolean {
  INLINE_SECRET_TOKEN_RE.lastIndex = 0
  if (INLINE_SECRET_TOKEN_RE.test(text)) return true
  INLINE_AUTH_SCHEME_RE.lastIndex = 0
  let authMatch: RegExpExecArray | null
  while ((authMatch = INLINE_AUTH_SCHEME_RE.exec(text)) !== null) {
    const tok = authMatch[2] ?? ''
    if (!TEMPLATE_TOKEN_EXACT_RE.test(tok) && !tok.includes('${credential:') && !tok.includes('${env:')) {
      return true
    }
  }
  return false
}

function safeDecodeUriComponent(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  try {
    return { ok: true, value: decodeURIComponent(raw) }
  } catch {
    return { ok: false }
  }
}

function extractBearerPrefix(val: string): { readonly prefix: string; readonly secret: string } {
  const m = /^(Bearer\s+|Basic\s+)(.+)$/i.exec(val)
  if (m) return { prefix: m[1]!, secret: m[2]!.trim() }
  return { prefix: '', secret: val.trim() }
}

function validateHttpUrlWithTemplates(urlTemplate: string): boolean {
  // Replace valid `${credential:...}` tokens with URL-safe placeholders for structural URL validation.
  const substituted = urlTemplate.replace(/\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}/g, 'placeholder')
  try {
    const parsed = new URL(substituted)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

interface SanitizeTracker {
  readonly source: McpSourceId
  readonly rawName: string
  readonly hostEnv: Readonly<Record<string, string | undefined>>
  readonly secretsByRef: Record<string, string>
  readonly missingEnvVars: Set<string>
  readonly unsupportedTemplates: Set<string>
  readonly unsafeSecretWarnings: string[]
}

function allocateLocalRef(tracker: SanitizeTracker, fieldKey: string, secretValue: string): string {
  const base = buildMcpCredentialRef(tracker.source, tracker.rawName, fieldKey)
  if (!(base in tracker.secretsByRef) || tracker.secretsByRef[base] === secretValue) {
    tracker.secretsByRef[base] = secretValue
    return base
  }
  for (let i = 2; i <= 99; i += 1) {
    const cand = `${base}_${i}`
    if (!(cand in tracker.secretsByRef) || tracker.secretsByRef[cand] === secretValue) {
      tracker.secretsByRef[cand] = secretValue
      return cand
    }
  }
  throw new Error(`Exceeded credential ref allocations for ${base}`)
}

function redactUnsupportedTemplateDiagnostic(rawToken: string): string {
  // Never echo raw default values, command substitutions, or arbitrary template payloads (B3).
  const envDefaultMatch = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::[-+?=?]|[-+?=?]).*\}$/.exec(rawToken)
  if (envDefaultMatch) {
    return `\${env:${envDefaultMatch[1]!}:-<redacted>}`
  }
  const bareDefaultMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[-+?=?]|[-+?=?]).*\}$/.exec(rawToken)
  if (bareDefaultMatch) {
    return `\${${bareDefaultMatch[1]!}:-<redacted>}`
  }
  const simpleVarMatch = /^\$\{([A-Za-z_][A-Za-z0-9_.-]{1,40})\}$/.exec(rawToken)
  if (simpleVarMatch) {
    return `\${${simpleVarMatch[1]!}}`
  }
  const prefixMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,24}):/.exec(rawToken)
  if (prefixMatch) {
    return `\${${prefixMatch[1]!}:<redacted>}`
  }
  return '${<unsupported>}'
}

const MAX_SUBST_NEST_DEPTH = 32

function scanBacktickEnd(str: string, startIdx: number): number {
  const n = str.length
  let idx = startIdx
  while (idx < n) {
    const ch = str[idx]
    if (ch === '\\' && idx + 1 < n) {
      idx += 2
      continue
    }
    if (ch === '`') {
      return idx + 1
    }
    idx += 1
  }
  // Unclosed backtick: fail-closed and redact to end of string.
  return n
}

function scanArithSubstEnd(str: string, startIdx: number, depth: number): number {
  const n = str.length
  if (depth > MAX_SUBST_NEST_DEPTH) return n
  let idx = startIdx
  let parenDepth = 2
  let quote: "'" | '"' | null = null
  while (idx < n && parenDepth > 0) {
    const ch = str[idx]
    if (quote === "'") {
      if (ch === "'") quote = null
      idx += 1
      continue
    }
    if (ch === '\\' && idx + 1 < n) {
      idx += 2
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        idx += 1
      } else if (ch === '$' && str[idx + 1] === '(' && str[idx + 2] === '(') {
        idx = scanArithSubstEnd(str, idx + 3, depth + 1)
      } else if (ch === '$' && str[idx + 1] === '(') {
        idx = scanCommandSubstEnd(str, idx + 2, depth + 1)
      } else if (ch === '`') {
        idx = scanBacktickEnd(str, idx + 1)
      } else {
        idx += 1
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      idx += 1
    } else if (ch === '$' && str[idx + 1] === '(' && str[idx + 2] === '(') {
      idx = scanArithSubstEnd(str, idx + 3, depth + 1)
    } else if (ch === '$' && str[idx + 1] === '(') {
      idx = scanCommandSubstEnd(str, idx + 2, depth + 1)
    } else if (ch === '`') {
      idx = scanBacktickEnd(str, idx + 1)
    } else if (ch === '(') {
      parenDepth += 1
      idx += 1
    } else if (ch === ')') {
      parenDepth -= 1
      idx += 1
    } else {
      idx += 1
    }
  }
  return parenDepth === 0 && quote === null ? idx : n
}

function scanCommandSubstEnd(str: string, startIdx: number, depth: number): number {
  const n = str.length
  if (depth > MAX_SUBST_NEST_DEPTH) return n
  let idx = startIdx
  let parenDepth = 1
  let quote: "'" | '"' | null = null
  while (idx < n && parenDepth > 0) {
    const ch = str[idx]
    if (quote === "'") {
      // Single-quoted literal: no escape, no expansion, ends at next `'`
      if (ch === "'") quote = null
      idx += 1
      continue
    }
    if (ch === '\\' && idx + 1 < n) {
      idx += 2
      continue
    }
    if (quote === '"') {
      // Double-quoted POSIX shell context: nested `$(...)`, `$((...))`, and backticks
      // each open a fresh nested lexical scope so inner quotes never close outer `"`.
      if (ch === '"') {
        quote = null
        idx += 1
      } else if (ch === '$' && str[idx + 1] === '(' && str[idx + 2] === '(') {
        idx = scanArithSubstEnd(str, idx + 3, depth + 1)
      } else if (ch === '$' && str[idx + 1] === '(') {
        idx = scanCommandSubstEnd(str, idx + 2, depth + 1)
      } else if (ch === '`') {
        idx = scanBacktickEnd(str, idx + 1)
      } else {
        idx += 1
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      idx += 1
    } else if (ch === '$' && str[idx + 1] === '(' && str[idx + 2] === '(') {
      idx = scanArithSubstEnd(str, idx + 3, depth + 1)
    } else if (ch === '$' && str[idx + 1] === '(') {
      idx = scanCommandSubstEnd(str, idx + 2, depth + 1)
    } else if (ch === '`') {
      idx = scanBacktickEnd(str, idx + 1)
    } else if (ch === '(') {
      parenDepth += 1
      idx += 1
    } else if (ch === ')') {
      parenDepth -= 1
      idx += 1
    } else {
      idx += 1
    }
  }
  // Fail-closed: any unclosed quote or parenthesis redacts through the end of string.
  return parenDepth === 0 && quote === null ? idx : n
}

/**
 * Scan and redact shell command/arithmetic substitutions (`$((...))`, `$(...)`, and
 * backticks `` `...` ``) using a recursive POSIX quote-aware scanner with fail-closed
 * unclosed/over-nested handling so nested quotes like `$(echo "$(echo fixtureText)")`
 * NEVER leak plaintext into `unsupportedTemplates` or `preview` fields (B3).
 */
function redactCommandSubstitutions(value: string, tracker: SanitizeTracker): string {
  if (!value.includes('$(') && !value.includes('`')) {
    return value
  }
  let out = ''
  let i = 0
  const n = value.length
  while (i < n) {
    if (value[i] === '$' && value[i + 1] === '(' && value[i + 2] === '(') {
      const end = scanArithSubstEnd(value, i + 3, 1)
      tracker.unsupportedTemplates.add('$((<redacted>))')
      out += '$((<redacted>))'
      i = end
      continue
    }
    if (value[i] === '$' && value[i + 1] === '(') {
      const end = scanCommandSubstEnd(value, i + 2, 1)
      tracker.unsupportedTemplates.add('$(<redacted>)')
      out += '$(<redacted>)'
      i = end
      continue
    }
    if (value[i] === '`') {
      const end = scanBacktickEnd(value, i + 1)
      tracker.unsupportedTemplates.add('`<redacted>`')
      out += '`<redacted>`'
      i = end
      continue
    }
    out += value[i]
    i += 1
  }
  return out
}

/**
 * Validate and redact map keys (`env`, `headers`, `env_http_headers`, or server names):
 * any command substitution, arithmetic expansion, backtick, or `${...}` template syntax
 * inside a key marks the item blocked (`unsupported_template`) and replaces the key with
 * a safe redacted form so plaintext never leaks in responses or Chromium UI (B3).
 */
function sanitizeMcpMapKey(
  rawKey: string,
  tracker: SanitizeTracker,
): { readonly key: string; readonly tainted: boolean } {
  let out = redactCommandSubstitutions(rawKey, tracker)
  let tainted = out !== rawKey

  // In key position, ANY `${...}` (even `${env:FOO}` or `${credential:BAR}`) is unsupported.
  out = out.replace(TEMPLATE_SUSPECT_RE, (token) => {
    tainted = true
    const safeDiag = redactUnsupportedTemplateDiagnostic(token)
    tracker.unsupportedTemplates.add(safeDiag)
    return safeDiag
  })
  // Fail-closed on unclosed `${...` after the last closed `}` in key position.
  const tailStart = out.lastIndexOf('}') + 1
  const relUnclosed = out.slice(tailStart).indexOf('${')
  if (relUnclosed >= 0) {
    tainted = true
    tracker.unsupportedTemplates.add('${<unsupported>}')
    out = `${out.slice(0, tailStart + relUnclosed)}\${<unsupported>}`
  }
  return { key: out, tainted }
}

/**
 * Validate an env-var reference field (`env_http_headers` values or `bearer_token_env_var`):
 * must strictly match `CREDENTIAL_REF_RE` (`^[A-Za-z_][A-Za-z0-9_]*$`). Any command
 * substitution, template syntax, or non-identifier literal is blocked and redacted without
 * EVER echoing raw input into `missingEnvVars` or `preview.headers` (B3).
 */
function sanitizeEnvVarReference(
  rawVarName: string,
  tracker: SanitizeTracker,
): { readonly valid: true; readonly varName: string } | { readonly valid: false; readonly redacted: string } {
  const trimmed = rawVarName.trim()
  if (CREDENTIAL_REF_RE.test(trimmed)) {
    return { valid: true, varName: trimmed }
  }
  let out = redactCommandSubstitutions(trimmed, tracker)
  let matchedTemplate = out !== trimmed
  out = out.replace(TEMPLATE_SUSPECT_RE, (token) => {
    matchedTemplate = true
    const safeDiag = redactUnsupportedTemplateDiagnostic(token)
    tracker.unsupportedTemplates.add(safeDiag)
    return safeDiag
  })
  const tailStart = out.lastIndexOf('}') + 1
  const relUnclosed = out.slice(tailStart).indexOf('${')
  if (relUnclosed >= 0) {
    matchedTemplate = true
    tracker.unsupportedTemplates.add('${<unsupported>}')
    out = `${out.slice(0, tailStart + relUnclosed)}\${<unsupported>}`
  }
  if (!matchedTemplate) {
    tracker.unsupportedTemplates.add('<redacted>')
    return { valid: false, redacted: '<redacted>' }
  }
  // If any non-placeholder literal text remains around a redacted substitution, collapse to `<redacted>`.
  const stripped = out
    .replace(/\$\(\(<redacted>\)\)|\$\(<redacted>\)|`<redacted>`|\$\{[^}]*<redacted>[^}]*\}|\$\{<unsupported>\}/g, '')
    .trim()
  return { valid: false, redacted: stripped.length > 0 ? '<redacted>' : out }
}

function resolveEnvTemplatesInString(
  value: string,
  fieldHint: string,
  tracker: SanitizeTracker,
): string {
  // Handle standalone `$VAR_NAME`
  const bareMatch = BARE_ENV_VAR_RE.exec(value.trim())
  if (bareMatch) {
    const varName = bareMatch[1]!
    const envVal = getEnvCaseInsensitive(tracker.hostEnv, varName)
    if (envVal) {
      const ref = allocateLocalRef(tracker, varName, envVal)
      return `\${credential:${ref}}`
    }
    tracker.missingEnvVars.add(varName)
    return value
  }

  // First strip & block any shell command/arithmetic substitutions (`$((...))`, `$(...)`, `` `...` ``)
  // before `${...}` scanning so inner braces or payloads can never escape redaction (B3).
  let out = redactCommandSubstitutions(value, tracker)

  // Handle `${env:VAR}` anywhere in string
  out = out.replace(ENV_TEMPLATE_RE, (_m, varName: string) => {
    const envVal = getEnvCaseInsensitive(tracker.hostEnv, varName)
    if (envVal) {
      const ref = allocateLocalRef(tracker, varName, envVal)
      return `\${credential:${ref}}`
    }
    tracker.missingEnvVars.add(varName)
    return `\${env:${varName}}`
  })

  // Detect and redact any remaining non-credential `${...}` placeholder (e.g. `${env:TOKEN:-secret}`, `${workspaceFolder}`)
  // so neither `unsupportedTemplates` nor preview strings can ever echo default values or raw payloads (B3).
  out = out.replace(TEMPLATE_SUSPECT_RE, (token) => {
    if (TEMPLATE_TOKEN_EXACT_RE.test(token) || /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(token)) {
      return token
    }
    const safeDiag = redactUnsupportedTemplateDiagnostic(token)
    tracker.unsupportedTemplates.add(safeDiag)
    return safeDiag
  })
  // Fail-closed on unclosed `${...` so malformed template syntax cannot bypass redaction.
  const unclosedBraceIdx = out.indexOf('${')
  if (unclosedBraceIdx >= 0) {
    // Only flag if there is an unclosed `${` after the last valid closed `${...}` token.
    const restAfterLastClosed = out.slice(out.lastIndexOf('}') + 1)
    const relUnclosed = restAfterLastClosed.indexOf('${')
    if (relUnclosed >= 0) {
      const cutAt = (out.lastIndexOf('}') + 1) + relUnclosed
      tracker.unsupportedTemplates.add('${<unsupported>}')
      out = `${out.slice(0, cutAt)}\${<unsupported>}`
    }
  }
  void fieldHint
  return out
}

function redactUnsafeUrlSecret(where: string, tracker: SanitizeTracker): string {
  tracker.unsafeSecretWarnings.push(
    `Server "${tracker.rawName}": URL ${where} contains credential-like content that cannot be safely parameterized; redacted and blocked from import`,
  )
  return '[REDACTED]'
}

function parameterizeUrlSecretValue(
  rawVal: string,
  fieldKey: string,
  where: string,
  tracker: SanitizeTracker,
): string {
  const trimmed = rawVal.trim()
  if (trimmed.length === 0) return rawVal
  if (TEMPLATE_TOKEN_EXACT_RE.test(trimmed)) return trimmed
  if (trimmed.includes('${')) {
    return redactUnsafeUrlSecret(where, tracker)
  }
  const authMatch = /^(Bearer|Basic)\s+([^\s]+)$/i.exec(trimmed)
  if (authMatch) {
    const scheme = authMatch[1]!
    const tok = authMatch[2]!
    if (UNSAFE_URL_SECRET_CHARS_RE.test(tok)) {
      return redactUnsafeUrlSecret(where, tracker)
    }
    const ref = allocateLocalRef(tracker, fieldKey, tok)
    return `${scheme}%20\${credential:${ref}}`
  }
  if (UNSAFE_URL_SECRET_CHARS_RE.test(trimmed)) {
    return redactUnsafeUrlSecret(where, tracker)
  }
  const ref = allocateLocalRef(tracker, fieldKey, trimmed)
  return `\${credential:${ref}}`
}

function sanitizeInlineSecretsInUrlToken(
  decoded: string,
  fieldKey: string,
  where: string,
  tracker: SanitizeTracker,
): string {
  if (decoded.includes('${') && hasInlineSecret(decoded)) {
    return redactUnsafeUrlSecret(where, tracker)
  }
  let unsafeDetected = false
  let out = decoded.replace(INLINE_AUTH_SCHEME_RE, (full, scheme: string, tok: string) => {
    if (TEMPLATE_TOKEN_EXACT_RE.test(tok) || tok.includes('${credential:') || tok.includes('${env:')) {
      return full
    }
    if (UNSAFE_URL_SECRET_CHARS_RE.test(tok)) {
      unsafeDetected = true
      return '[REDACTED]'
    }
    const ref = allocateLocalRef(tracker, fieldKey, tok)
    return `${scheme}%20\${credential:${ref}}`
  })
  out = out.replace(INLINE_SECRET_TOKEN_RE, (tok) => {
    if (UNSAFE_URL_SECRET_CHARS_RE.test(tok)) {
      unsafeDetected = true
      return '[REDACTED]'
    }
    const ref = allocateLocalRef(tracker, fieldKey, tok)
    return `\${credential:${ref}}`
  })
  if (unsafeDetected || UNSAFE_URL_SECRET_CHARS_RE.test(out)) {
    return redactUnsafeUrlSecret(where, tracker)
  }
  return out
}

function sanitizeUrlKeyValuePair(
  pairRaw: string,
  refPrefix: string,
  where: string,
  tracker: SanitizeTracker,
  encodeKeyAndSafeVal: boolean,
): string {
  const eqIdx = pairRaw.indexOf('=')
  if (eqIdx < 0) {
    return sanitizeSingleUrlSegment(pairRaw, refPrefix, where, undefined, tracker, encodeKeyAndSafeVal)
  }
  const rawKey = pairRaw.slice(0, eqIdx)
  const rawVal = pairRaw.slice(eqIdx + 1)
  const decKey = safeDecodeUriComponent(rawKey)
  const decVal = safeDecodeUriComponent(rawVal)
  if (!decKey.ok || !decVal.ok) {
    const keyLooksSensitive = SENSITIVE_QUERY_PARAM_RE.test(rawKey) || SENSITIVE_KEY_RE.test(rawKey)
    if (keyLooksSensitive || isLikelySecretValue(rawVal) || hasInlineSecret(rawVal)) {
      const safeKeyOut = decKey.ok ? (encodeKeyAndSafeVal ? encodeURIComponent(decKey.value) : decKey.value) : '[REDACTED]'
      return `${safeKeyOut}=${redactUnsafeUrlSecret(where, tracker)}`
    }
    return pairRaw
  }
  const k = decKey.value
  const v = decVal.value
  const keyOut = encodeKeyAndSafeVal ? encodeURIComponent(k) : rawKey

  if (v.length === 0) {
    return `${keyOut}=`
  }
  if (TEMPLATE_TOKEN_EXACT_RE.test(v)) {
    return `${keyOut}=${v}`
  }

  const keySensitive = SENSITIVE_QUERY_PARAM_RE.test(k.trim()) || SENSITIVE_KEY_RE.test(k.trim())
  if (keySensitive || isLikelySecretValue(v)) {
    const paramVal = parameterizeUrlSecretValue(v, `${refPrefix}_${k.trim() || 'SECRET'}`, where, tracker)
    return `${keyOut}=${paramVal}`
  }
  if (hasInlineSecret(v)) {
    const subVal = sanitizeInlineSecretsInUrlToken(v, `${refPrefix}_${k.trim() || 'SECRET'}`, where, tracker)
    return `${keyOut}=${subVal}`
  }
  if (v.includes('${credential:')) {
    return `${keyOut}=${v}`
  }
  return `${keyOut}=${encodeKeyAndSafeVal ? encodeURIComponent(v) : rawVal}`
}

function sanitizeSingleUrlSegment(
  restoredSeg: string,
  refHint: string,
  where: string,
  prevSegmentName: string | undefined,
  tracker: SanitizeTracker,
  preserveEncoding: boolean,
): string {
  if (restoredSeg.length === 0) return ''
  if (TEMPLATE_TOKEN_EXACT_RE.test(restoredSeg)) return restoredSeg

  const dec = safeDecodeUriComponent(restoredSeg)
  if (!dec.ok) {
    if (
      SENSITIVE_KEY_RE.test(restoredSeg)
      || isLikelySecretValue(restoredSeg)
      || hasInlineSecret(restoredSeg)
      || (prevSegmentName !== undefined && SENSITIVE_PATH_SEGMENT_NAME_RE.test(prevSegmentName))
    ) {
      return redactUnsafeUrlSecret(where, tracker)
    }
    return restoredSeg
  }

  const segText = dec.value

  // Matrix params (`seg;k=v;...`) or query-like k=v inside a segment
  if (segText.includes(';') || segText.includes('&') || segText.includes('=')) {
    const tokens = restoredSeg.split(/([;&])/)
    const rebuilt: string[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (tok === ';' || tok === '&') {
        rebuilt.push(tok)
      } else if (tok.includes('=')) {
        rebuilt.push(sanitizeUrlKeyValuePair(tok, refHint, where, tracker, false))
      } else {
        rebuilt.push(sanitizeSingleUrlSegment(tok, refHint, where, undefined, tracker, preserveEncoding))
      }
    }
    return rebuilt.join('')
  }

  // Colon-delimited `key:value` (e.g. `token:sk-...` or `auth:secret123`)
  const colonMatch = /^([A-Za-z0-9._-]+):(.+)$/.exec(segText)
  if (colonMatch) {
    const k = colonMatch[1]!
    const v = colonMatch[2]!
    if (
      !TEMPLATE_TOKEN_EXACT_RE.test(v)
      && (SENSITIVE_QUERY_PARAM_RE.test(k) || SENSITIVE_KEY_RE.test(k) || isLikelySecretValue(v) || hasInlineSecret(v))
    ) {
      const paramVal = parameterizeUrlSecretValue(v, `${refHint}_${k}`, where, tracker)
      return `${k}:${paramVal}`
    }
  }

  // Whole segment is a likely secret (e.g. `sk-<token>`, `ghp_<token>`, JWT, high-entropy)
  if (isLikelySecretValue(segText)) {
    return parameterizeUrlSecretValue(segText, refHint, where, tracker)
  }

  // Embedded secret token inside a larger segment (e.g. `prefix-sk-<token>`)
  if (hasInlineSecret(segText)) {
    return sanitizeInlineSecretsInUrlToken(segText, refHint, where, tracker)
  }

  // Segment immediately following a sensitive path label (e.g. `/api-key/<secret>`)
  if (
    prevSegmentName
    && SENSITIVE_PATH_SEGMENT_NAME_RE.test(prevSegmentName)
    && !SAFE_NON_SECRET_PATH_VERB_RE.test(segText)
  ) {
    return parameterizeUrlSecretValue(segText, `${refHint}_${prevSegmentName}`, where, tracker)
  }

  // Suspicious non-standard punctuation around a sensitive keyword (ambiguous/unparameterizable)
  if (SENSITIVE_KEY_RE.test(segText) && /[^A-Za-z0-9._-]/.test(segText)) {
    return redactUnsafeUrlSecret(where, tracker)
  }

  return preserveEncoding ? restoredSeg : segText
}

function sanitizeUrlPathname(
  rawPathname: string,
  restoreTokens: (s: string) => string,
  refPrefix: string,
  where: string,
  tracker: SanitizeTracker,
): string {
  const segments = rawPathname.split('/')
  const out: string[] = []
  let prevDecodedName: string | undefined
  for (let i = 0; i < segments.length; i += 1) {
    const rawSeg = segments[i]!
    if (rawSeg === '') {
      out.push('')
      prevDecodedName = undefined
      continue
    }
    const restored = restoreTokens(rawSeg)
    const sanitized = sanitizeSingleUrlSegment(
      restored,
      `${refPrefix}_${i}`,
      where,
      prevDecodedName,
      tracker,
      true,
    )
    out.push(sanitized)
    const dec = safeDecodeUriComponent(restored)
    prevDecodedName = dec.ok ? dec.value : undefined
  }
  return out.join('/')
}

function sanitizeUrlHash(
  rawHash: string,
  restoreTokens: (s: string) => string,
  tracker: SanitizeTracker,
): string {
  if (!rawHash) return ''
  const rawBody = restoreTokens(rawHash.slice(1))
  if (rawBody.length === 0) return '#'
  if (TEMPLATE_TOKEN_EXACT_RE.test(rawBody)) return `#${rawBody}`

  const dec = safeDecodeUriComponent(rawBody)
  if (!dec.ok) {
    return `#${redactUnsafeUrlSecret('fragment', tracker)}`
  }
  const decoded = dec.value

  // Nested `#` or ASCII control chars in fragment are unsafe to parameterize if secret-like
  if (decoded.includes('#') || /[\x00-\x1f\x7f]/.test(decoded)) {
    if (
      SENSITIVE_KEY_RE.test(decoded)
      || isLikelySecretValue(decoded)
      || hasInlineSecret(decoded)
      || decoded.includes('=')
      || decoded.includes(':')
    ) {
      return `#${redactUnsafeUrlSecret('fragment', tracker)}`
    }
  }

  // Query-like fragment with `?` (e.g. `#?token=abc` or `#/cb?access_token=xyz&state=1`)
  const qIdx = rawBody.indexOf('?')
  if (qIdx >= 0) {
    const prefixRaw = rawBody.slice(0, qIdx)
    const queryRaw = rawBody.slice(qIdx + 1)
    const cleanPrefix = prefixRaw.length > 0
      ? (prefixRaw.includes('/')
          ? sanitizeUrlPathname(prefixRaw, (s) => s, 'HASH_PATH', 'fragment', tracker)
          : sanitizeSingleUrlSegment(prefixRaw, 'HASH', 'fragment', undefined, tracker, true))
      : ''
    const cleanQuery = queryRaw.length > 0
      ? queryRaw
          .split(/([&;])/)
          .map((part) => (part === '&' || part === ';' ? part : sanitizeUrlKeyValuePair(part, 'HASH', 'fragment', tracker, false)))
          .join('')
      : ''
    return `#${cleanPrefix}?${cleanQuery}`
  }

  // Key=value fragment without `?` (e.g. `#access_token=abc&token_type=bearer`)
  if (decoded.includes('=') || decoded.includes('&') || decoded.includes(';')) {
    const rebuilt = rawBody
      .split(/([&;])/)
      .map((part) => (part === '&' || part === ';' ? part : sanitizeUrlKeyValuePair(part, 'HASH', 'fragment', tracker, false)))
      .join('')
    return `#${rebuilt}`
  }

  // Path-like fragment (e.g. `#/mcp/sk-<token>`)
  if (decoded.includes('/')) {
    return `#${sanitizeUrlPathname(rawBody, (s) => s, 'HASH_PATH', 'fragment', tracker)}`
  }

  // Single fragment token (e.g. `#ghp_secret_token`, `#token:abc`, `#Bearer%20sk-...`)
  return `#${sanitizeSingleUrlSegment(rawBody, 'HASH', 'fragment', undefined, tracker, true)}`
}

function redactUnparseableUrlFallback(raw: string, tracker: SanitizeTracker): string {
  let out = raw
  // Strip userinfo `://user:pass@`
  out = out.replace(/:\/\/([^/@\s]+)@/g, '://[REDACTED]@')
  // Strip sensitive `k=v` pairs
  out = out.replace(
    /([A-Za-z0-9._-]+)=([^&#;\s/]+)/g,
    (full, k: string, v: string) => {
      if (TEMPLATE_TOKEN_EXACT_RE.test(v)) return full
      if (SENSITIVE_QUERY_PARAM_RE.test(k) || SENSITIVE_KEY_RE.test(k) || isLikelySecretValue(v) || hasInlineSecret(v)) {
        return `${k}=[REDACTED]`
      }
      return full
    },
  )
  // Strip inline Bearer/Basic tokens and known secret prefixes
  out = out.replace(INLINE_AUTH_SCHEME_RE, '$1 [REDACTED]')
  out = out.replace(INLINE_SECRET_TOKEN_RE, '[REDACTED]')
  // Strip any high-entropy token segments separated by `/` or `#`
  out = out.replace(/[^/?#&\s]+/g, (seg) => (isLikelySecretValue(seg) ? '[REDACTED]' : seg))
  if (out !== raw) {
    tracker.unsafeSecretWarnings.push(
      `Server "${tracker.rawName}": invalid URL contained credential-like content; redacted and blocked from import`,
    )
  }
  return out
}

function sanitizeUrlForMcp(rawUrl: string, tracker: SanitizeTracker): string {
  let work = resolveEnvTemplatesInString(rawUrl.trim(), 'URL', tracker)
  // Extract URL userinfo, pathname secrets, sensitive query params, and fragment secrets without leaking plaintext.
  // Temporarily mask existing `${credential:...}` tokens so `new URL(...)` can parse cleanly.
  const tokenMap: string[] = []
  const masked = work.replace(/\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}/g, (tok) => {
    const idx = tokenMap.push(tok) - 1
    return `__DSH_TOK_${idx}__`
  })

  let parsed: URL
  try {
    parsed = new URL(masked)
  } catch {
    return redactUnparseableUrlFallback(work, tracker)
  }

  const restoreTokens = (s: string): string =>
    s.replace(/__DSH_TOK_(\d+)__/g, (_m, idxStr: string) => tokenMap[Number(idxStr)] ?? '')

  // Rebuild URL cleanly preserving template syntax unencoded.
  let userinfoPart = ''
  if (parsed.username || parsed.password) {
    const decUser = safeDecodeUriComponent(restoreTokens(parsed.username))
    const decPass = safeDecodeUriComponent(restoreTokens(parsed.password))
    const rawUser = decUser.ok ? decUser.value : ''
    const rawPass = decPass.ok ? decPass.value : ''
    if (!decUser.ok || !decPass.ok) {
      userinfoPart = `${redactUnsafeUrlSecret('userinfo', tracker)}@`
    } else if (rawPass && !TEMPLATE_TOKEN_EXACT_RE.test(rawPass)) {
      const passRef = allocateLocalRef(tracker, 'URL_PASS', rawPass)
      if (rawUser && isLikelySecretValue(rawUser)) {
        const userRef = allocateLocalRef(tracker, 'URL_USER', rawUser)
        userinfoPart = `\${credential:${userRef}}:\${credential:${passRef}}@`
      } else {
        userinfoPart = `${rawUser}:\${credential:${passRef}}@`
      }
    } else if (rawUser && !TEMPLATE_TOKEN_EXACT_RE.test(rawUser)) {
      const userRef = allocateLocalRef(tracker, 'URL_USER', rawUser)
      userinfoPart = rawPass ? `\${credential:${userRef}}:${rawPass}@` : `\${credential:${userRef}}@`
    } else {
      userinfoPart = rawPass ? `${rawUser}:${rawPass}@` : `${rawUser}@`
    }
  }

  const queryParts: string[] = []
  for (const [k, rawV] of parsed.searchParams.entries()) {
    const restoredVal = restoreTokens(rawV)
    const keyIsSensitive = SENSITIVE_QUERY_PARAM_RE.test(k) || SENSITIVE_KEY_RE.test(k)
    if (
      restoredVal.length > 0
      && !TEMPLATE_TOKEN_EXACT_RE.test(restoredVal)
      && (restoredVal.includes('${credential:') || restoredVal.includes('${env:'))
    ) {
      const cleaned = sanitizeMixedTemplateValue(restoredVal, `Q_${k}`, keyIsSensitive, tracker)
      queryParts.push(`${encodeURIComponent(k)}=${cleaned}`)
    } else if (
      restoredVal.length > 0
      && !TEMPLATE_TOKEN_EXACT_RE.test(restoredVal)
      && (keyIsSensitive || isLikelySecretValue(restoredVal))
    ) {
      const ref = allocateLocalRef(tracker, `Q_${k}`, restoredVal)
      queryParts.push(`${encodeURIComponent(k)}=\${credential:${ref}}`)
    } else if (restoredVal.length > 0 && !TEMPLATE_TOKEN_EXACT_RE.test(restoredVal) && hasInlineSecret(restoredVal)) {
      const cleaned = sanitizeInlineSecretsInUrlToken(restoredVal, `Q_${k}`, 'query', tracker)
      queryParts.push(`${encodeURIComponent(k)}=${cleaned}`)
    } else {
      queryParts.push(`${encodeURIComponent(k)}=${restoredVal.includes('${credential:') ? restoredVal : encodeURIComponent(restoredVal)}`)
    }
  }

  const pathname = sanitizeUrlPathname(parsed.pathname, restoreTokens, 'PATH', 'pathname', tracker)
  const queryStr = queryParts.length > 0 ? `?${queryParts.join('&')}` : ''
  const hashStr = sanitizeUrlHash(parsed.hash, restoreTokens, tracker)
  work = `${parsed.protocol}//${userinfoPart}${parsed.host}${pathname}${queryStr}${hashStr}`
  return work
}

function sanitizeInlineSecretsInArgText(text: string, fieldHint: string, tracker: SanitizeTracker): string {
  let out = text.replace(INLINE_AUTH_SCHEME_RE, (full, scheme: string, tok: string) => {
    if (TEMPLATE_TOKEN_EXACT_RE.test(tok) || tok.includes('${credential:') || tok.includes('${env:')) {
      return full
    }
    const ref = allocateLocalRef(tracker, fieldHint, tok)
    return `${scheme} \${credential:${ref}}`
  })
  out = out.replace(INLINE_SECRET_TOKEN_RE, (tok) => {
    const ref = allocateLocalRef(tracker, fieldHint, tok)
    return `\${credential:${ref}}`
  })
  return out
}

function sanitizeMixedLiteralSegment(
  segment: string,
  isLeadingPrefix: boolean,
  fieldHint: string,
  keyIsSensitive: boolean,
  partIdx: number,
  tracker: SanitizeTracker,
): string {
  if (!segment) return ''
  // Pure whitespace or benign delimiter punctuation between placeholders carries no secret.
  if (/^[\s:;.,=/-]*$/.test(segment)) return segment
  // Preserve safe auth scheme prefixes immediately preceding the first placeholder (e.g. `Bearer ${credential:...}`).
  if (isLeadingPrefix && SAFE_AUTH_SCHEME_PREFIX_RE.test(segment)) return segment

  if (keyIsSensitive) {
    const leadWs = /^(\s*)/.exec(segment)?.[1] ?? ''
    const trailWs = /(\s*)$/.exec(segment)?.[1] ?? ''
    const core = segment.slice(leadWs.length, segment.length - trailWs.length)
    if (!core) return segment
    if (isLeadingPrefix) {
      const { prefix, secret } = extractBearerPrefix(core)
      if (!secret) return segment
      const ref = allocateLocalRef(tracker, `${fieldHint}_PART${partIdx}`, secret)
      return `${leadWs}${prefix}\${credential:${ref}}${trailWs}`
    }
    const ref = allocateLocalRef(tracker, `${fieldHint}_PART${partIdx}`, core)
    return `${leadWs}\${credential:${ref}}${trailWs}`
  }

  if (isLikelySecretValue(segment.trim())) {
    const leadWs = /^(\s*)/.exec(segment)?.[1] ?? ''
    const trailWs = /(\s*)$/.exec(segment)?.[1] ?? ''
    const core = segment.slice(leadWs.length, segment.length - trailWs.length)
    const { prefix, secret } = extractBearerPrefix(core)
    const ref = allocateLocalRef(tracker, `${fieldHint}_PART${partIdx}`, secret || core)
    return `${leadWs}${prefix}\${credential:${ref}}${trailWs}`
  }
  if (hasInlineSecret(segment)) {
    return sanitizeInlineSecretsInArgText(segment, `${fieldHint}_PART${partIdx}`, tracker)
  }
  return segment
}

/**
 * Redact plaintext secrets even when mixed alongside `${credential:...}` or `${env:...}`
 * template placeholders (e.g. `Authorization: Bearer ${env:TOKEN} raw-secret`, B3).
 */
function sanitizeMixedTemplateValue(
  resolved: string,
  fieldHint: string,
  keyIsSensitive: boolean,
  tracker: SanitizeTracker,
): string {
  if (!resolved) return resolved
  const hasTemplate = resolved.includes('${credential:') || resolved.includes('${env:')
  if (!hasTemplate) {
    if (keyIsSensitive || isLikelySecretValue(resolved)) {
      const { prefix, secret } = extractBearerPrefix(resolved)
      if (secret.length > 0) {
        const ref = allocateLocalRef(tracker, fieldHint, secret)
        return `${prefix}\${credential:${ref}}`
      }
      return resolved
    }
    if (hasInlineSecret(resolved)) {
      return sanitizeInlineSecretsInArgText(resolved, fieldHint, tracker)
    }
    return resolved
  }

  let out = ''
  let lastIndex = 0
  let partIdx = 0
  TEMPLATE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TEMPLATE_PLACEHOLDER_GLOBAL_RE.exec(resolved)) !== null) {
    const literal = resolved.slice(lastIndex, match.index)
    out += sanitizeMixedLiteralSegment(literal, lastIndex === 0, fieldHint, keyIsSensitive, partIdx, tracker)
    out += match[0]
    lastIndex = match.index + match[0].length
    partIdx += 1
  }
  const tail = resolved.slice(lastIndex)
  out += sanitizeMixedLiteralSegment(tail, lastIndex === 0, fieldHint, keyIsSensitive, partIdx, tracker)
  return out
}

function trySanitizeHeaderArg(
  expr: string,
  tracker: SanitizeTracker,
): { readonly matched: true; readonly sanitized: string } | { readonly matched: false } {
  const hdrMatch = /^([A-Za-z0-9-]+)\s*:\s*(.+)$/.exec(expr)
  if (!hdrMatch) return { matched: false }
  const hdrName = hdrMatch[1]!
  const hdrVal = hdrMatch[2]!.trim()
  const sensitiveName = SENSITIVE_KEY_RE.test(hdrName)
  const sensitiveVal = isLikelySecretValue(hdrVal) || hasInlineSecret(hdrVal)
  if (!sensitiveName && !sensitiveVal) {
    return { matched: false }
  }
  if (TEMPLATE_TOKEN_EXACT_RE.test(hdrVal)) {
    return { matched: true, sanitized: `${hdrName}: ${hdrVal}` }
  }
  const cleaned = sanitizeMixedTemplateValue(hdrVal, `ARG_${hdrName}`, sensitiveName, tracker)
  return { matched: true, sanitized: `${hdrName}: ${cleaned}` }
}

function sanitizeArgsForMcp(rawArgs: readonly string[], tracker: SanitizeTracker): string[] {
  const out: string[] = []
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = resolveEnvTemplatesInString(rawArgs[i]!, `ARG_${i}`, tracker)

    // Case 1: `--flag=value` / `-H=value`
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0 && arg.startsWith('-')) {
      const flag = arg.slice(0, eqIdx)
      const val = arg.slice(eqIdx + 1)
      const flagKey = flag.replace(/^-+/, '') || `ARG_${i}`

      // 1a. Header expression inside flag value (e.g. `--header=Authorization: Bearer sk-...`, `-H=X-API-Key: ...`)
      const hdrRes = trySanitizeHeaderArg(val, tracker)
      if (hdrRes.matched) {
        out.push(`${flag}=${hdrRes.sanitized}`)
        continue
      }

      // 1b. Sensitive flag name or secret-like value (including mixed-template values, B3)
      if (
        val.length > 0
        && !TEMPLATE_TOKEN_EXACT_RE.test(val)
        && (SENSITIVE_ARG_FLAG_RE.test(flag) || isLikelySecretValue(val))
      ) {
        const cleaned = sanitizeMixedTemplateValue(val, `ARG_${flagKey}`, SENSITIVE_ARG_FLAG_RE.test(flag), tracker)
        out.push(`${flag}=${cleaned}`)
        continue
      }

      // 1c. URL inside flag value (e.g. `--url=https://mcp.example/mcp/sk-...`)
      if (/^https?:\/\//i.test(val)) {
        out.push(`${flag}=${sanitizeUrlForMcp(val, tracker)}`)
        continue
      }

      // 1d. Generic inline secret token scan inside flag value (e.g. `Bearer ...`, `sk-...`, `ghp_...`)
      if (val.length > 0 && hasInlineSecret(val)) {
        out.push(`${flag}=${sanitizeInlineSecretsInArgText(val, `ARG_${flagKey}`, tracker)}`)
        continue
      }

      out.push(arg)
      continue
    }

    // Case 2: Previous arg was a header flag (`--header`, `--headers`, `-H`)
    if (i > 0 && HEADER_ARG_FLAG_RE.test(rawArgs[i - 1]!) && !arg.startsWith('-')) {
      const hdrRes = trySanitizeHeaderArg(arg, tracker)
      if (hdrRes.matched) {
        out.push(hdrRes.sanitized)
        continue
      }
      if (!TEMPLATE_TOKEN_EXACT_RE.test(arg) && isLikelySecretValue(arg)) {
        const { prefix, secret } = extractBearerPrefix(arg)
        const ref = allocateLocalRef(tracker, `ARG_HEADER_${i}`, secret)
        out.push(`${prefix}\${credential:${ref}}`)
        continue
      }
      if (hasInlineSecret(arg)) {
        out.push(sanitizeInlineSecretsInArgText(arg, `ARG_HEADER_${i}`, tracker))
        continue
      }
      out.push(arg)
      continue
    }

    // Case 3: Standalone header arg like `Authorization: Bearer ...` or `X-API-Key: ...`
    const standaloneHdr = trySanitizeHeaderArg(arg, tracker)
    if (standaloneHdr.matched) {
      out.push(standaloneHdr.sanitized)
      continue
    }

    // Case 4: Previous arg was a sensitive flag (`--token`, `--api-key`, `-k`)
    if (
      i > 0
      && SENSITIVE_ARG_FLAG_RE.test(rawArgs[i - 1]!)
      && !arg.startsWith('-')
      && !TEMPLATE_TOKEN_EXACT_RE.test(arg)
    ) {
      const prevFlag = rawArgs[i - 1]!.replace(/^-+/, '')
      out.push(sanitizeMixedTemplateValue(arg, `ARG_${prevFlag}`, true, tracker))
      continue
    }

    // Case 5: Standalone HTTP(S) URL arg
    if (/^https?:\/\//i.test(arg)) {
      out.push(sanitizeUrlForMcp(arg, tracker))
      continue
    }

    // Case 6: Standalone secret-like token prefix or high-entropy value
    if (!arg.startsWith('-') && isLikelySecretValue(arg)) {
      const { prefix, secret } = extractBearerPrefix(arg)
      const ref = allocateLocalRef(tracker, `ARG_${i}`, secret)
      out.push(`${prefix}\${credential:${ref}}`)
      continue
    }

    // Case 7: Generic inline secret scan inside arbitrary non-flag arg
    if (hasInlineSecret(arg)) {
      out.push(sanitizeInlineSecretsInArgText(arg, `ARG_${i}`, tracker))
      continue
    }

    out.push(arg)
  }
  return out
}

function sanitizeEnvForMcp(
  rawEnv: Readonly<Record<string, string>> | undefined,
  tracker: SanitizeTracker,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!rawEnv) return out
  for (const [rawK, rawV] of Object.entries(rawEnv)) {
    const safeKeyRes = sanitizeMcpMapKey(rawK, tracker)
    const keyHint = safeKeyRes.tainted ? 'ENV_REDACTED' : safeKeyRes.key
    const resolved = resolveEnvTemplatesInString(rawV, keyHint, tracker)
    const sensitive = safeKeyRes.tainted || SENSITIVE_KEY_RE.test(rawK)
    out[safeKeyRes.key] = sanitizeMixedTemplateValue(resolved, keyHint, sensitive, tracker)
  }
  return out
}

function sanitizeHeadersForMcp(
  rawHeaders: Readonly<Record<string, string>> | undefined,
  envHttpHeaders: Readonly<Record<string, string>> | undefined,
  bearerTokenEnvVar: string | undefined,
  tracker: SanitizeTracker,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (rawHeaders) {
    for (const [rawK, rawV] of Object.entries(rawHeaders)) {
      const safeKeyRes = sanitizeMcpMapKey(rawK, tracker)
      const keyHint = safeKeyRes.tainted ? 'HDR_REDACTED' : `HDR_${safeKeyRes.key}`
      const resolved = resolveEnvTemplatesInString(rawV, keyHint, tracker)
      const sensitive = safeKeyRes.tainted || SENSITIVE_KEY_RE.test(rawK)
      out[safeKeyRes.key] = sanitizeMixedTemplateValue(resolved, keyHint, sensitive, tracker)
    }
  }

  if (envHttpHeaders) {
    for (const [rawHdrName, rawEnvVarName] of Object.entries(envHttpHeaders)) {
      const safeKeyRes = sanitizeMcpMapKey(rawHdrName, tracker)
      const varCheck = sanitizeEnvVarReference(rawEnvVarName, tracker)
      if (!varCheck.valid) {
        out[safeKeyRes.key] = varCheck.redacted
        continue
      }
      const envVal = getEnvCaseInsensitive(tracker.hostEnv, varCheck.varName)
      if (envVal) {
        const ref = allocateLocalRef(tracker, varCheck.varName, envVal)
        out[safeKeyRes.key] = `\${credential:${ref}}`
      } else {
        tracker.missingEnvVars.add(varCheck.varName)
        out[safeKeyRes.key] = `\${env:${varCheck.varName}}`
      }
    }
  }

  if (bearerTokenEnvVar && bearerTokenEnvVar.trim().length > 0) {
    const varCheck = sanitizeEnvVarReference(bearerTokenEnvVar, tracker)
    if (!varCheck.valid) {
      out['Authorization'] = `Bearer ${varCheck.redacted}`
    } else {
      const envVal = getEnvCaseInsensitive(tracker.hostEnv, varCheck.varName)
      if (envVal) {
        const ref = allocateLocalRef(tracker, varCheck.varName, envVal)
        out['Authorization'] = `Bearer \${credential:${ref}}`
      } else {
        tracker.missingEnvVars.add(varCheck.varName)
        out['Authorization'] = `Bearer \${env:${varCheck.varName}}`
      }
    }
  }

  return out
}

function toStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
  }
  return out
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((x): x is string => typeof x === 'string')
}

function parseGenericMcpServerMap(
  source: McpSourceId,
  sourceFile: string,
  serversMap: unknown,
  disabledNames: ReadonlySet<string> = new Set(),
): RawExternalMcpEntry[] {
  if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return []
  const entries: RawExternalMcpEntry[] = []

  for (const [rawName, val] of Object.entries(serversMap as Record<string, unknown>)) {
    if (rawName === '__proto__' || rawName === 'constructor' || rawName === 'prototype') continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>

    const typeRaw = typeof rec.type === 'string'
      ? rec.type.trim().toLowerCase()
      : (typeof rec.transport === 'string' ? rec.transport.trim().toLowerCase() : '')

    // OpenCode format: `type: 'local' | 'remote'`, `command: string[]`, `environment`
    const isArrayCommand = Array.isArray(rec.command)
    const command = isArrayCommand
      ? (typeof (rec.command as unknown[])[0] === 'string' ? String((rec.command as unknown[])[0]) : '')
      : (typeof rec.command === 'string' ? rec.command.trim() : '')
    const args = isArrayCommand
      ? toStringArray((rec.command as unknown[]).slice(1))
      : toStringArray(rec.args)
    const env = {
      ...toStringRecord(rec.environment),
      ...toStringRecord(rec.env),
    }
    const cwd = typeof rec.cwd === 'string' ? rec.cwd.trim() : ''
    const url = typeof rec.url === 'string'
      ? rec.url.trim()
      : (typeof rec.serverUrl === 'string' ? rec.serverUrl.trim() : '')
    const headers = {
      ...toStringRecord(rec.headers),
      ...toStringRecord(rec.http_headers),
    }
    const envHttpHeaders = toStringRecord(rec.env_http_headers)
    const bearerTokenEnvVar = typeof rec.bearer_token_env_var === 'string' ? rec.bearer_token_env_var.trim() : undefined

    let transport: McpTransportKind
    if (typeRaw === 'sse') {
      transport = 'sse'
    } else if (typeRaw === 'http' || typeRaw === 'streamable-http' || typeRaw === 'streamable_http' || typeRaw === 'remote') {
      transport = 'streamable-http'
    } else if (typeRaw === 'stdio' || typeRaw === 'local') {
      transport = 'stdio'
    } else if (url && !command) {
      transport = 'streamable-http'
    } else {
      transport = 'stdio'
    }

    const sourceDisabled = rec.enabled === false || rec.disabled === true || disabledNames.has(rawName)
    entries.push({
      source,
      sourceFile,
      rawName,
      transport,
      ...(command ? { command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(url ? { url } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(Object.keys(envHttpHeaders).length > 0 ? { envHttpHeaders } : {}),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      sourceDisabled,
    })
  }
  return entries
}

async function readExistingConfigFile(
  filePath: string,
  expectedIdentity?: ExpectedFileIdentity,
  readOptions?: ReadFileBoundedOptions,
): Promise<string | undefined> {
  try {
    if (readOptions?.signal?.aborted) {
      throw new SecurityError('SCAN_ABORTED', `Read cancelled: ${filePath}`)
    }
    if (readOptions?.deadlineAtMs !== undefined && Date.now() >= readOptions.deadlineAtMs) {
      throw new SecurityError('NETWORK_TIMEOUT', `Read timed out: ${filePath}`)
    }
    const abs = isUncPath(filePath) ? filePath : resolve(filePath)
    const lst = await raceWithAbortAndDeadline(lstat(abs), {
      ...(readOptions?.signal ? { signal: readOptions.signal } : {}),
      ...(readOptions?.deadlineAtMs !== undefined ? { deadlineAtMs: readOptions.deadlineAtMs } : {}),
      label: `Inspect MCP config (${abs})`,
    })
    if (readOptions?.signal?.aborted) {
      throw new SecurityError('SCAN_ABORTED', `Read cancelled: ${filePath}`)
    }
    if (readOptions?.deadlineAtMs !== undefined && Date.now() >= readOptions.deadlineAtMs) {
      throw new SecurityError('NETWORK_TIMEOUT', `Read timed out: ${filePath}`)
    }
    if (lst.isSymbolicLink() || !lst.isFile()) return undefined
    const buf = await readFileBounded(abs, MAX_MCP_CONFIG_BYTES, undefined, expectedIdentity, readOptions)
    return buf.toString('utf8')
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      throw err
    }
    return undefined
  }
}

function buildDshServerEntry(
  candidate: InternalMcpCandidate,
  effectiveTransport: 'stdio' | 'streamable-http',
  enabled: boolean,
): Record<string, unknown> {
  if (effectiveTransport === 'stdio') {
    return {
      transport: 'stdio',
      command: candidate.preview.command ?? '',
      args: [...(candidate.preview.args ?? [])],
      env: { ...(candidate.preview.env ?? {}) },
      cwd: candidate.preview.cwd ?? '',
      enabled,
    }
  }
  return {
    transport: 'streamable-http',
    url: candidate.preview.url ?? '',
    headers: { ...(candidate.preview.headers ?? {}) },
    enabled,
  }
}

function validateDshServerEntry(serverName: string, entry: Record<string, unknown>): void {
  const path = `servers.${serverName}`
  if (!MCP_SERVER_NAME_RE.test(serverName)) {
    throw new Error(`${path}: invalid MCP server name`)
  }
  const transport = entry.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new Error(`${path}: unsupported transport ${String(transport)}`)
  }
  if (transport === 'stdio') {
    const command = typeof entry.command === 'string' ? entry.command : ''
    if (!command) throw new Error(`${path}: stdio server requires non-empty "command"`)
    if (typeof entry.url === 'string' && entry.url.length > 0) {
      throw new Error(`${path}: stdio server must not define "url"`)
    }
    if (entry.headers && typeof entry.headers === 'object' && Object.keys(entry.headers as object).length > 0) {
      throw new Error(`${path}: stdio server must not define "headers"`)
    }
    assertMcpTemplateSyntax(command, `${path}.command`)
    if (Array.isArray(entry.args)) {
      entry.args.forEach((a, idx) => {
        if (typeof a === 'string') assertMcpTemplateSyntax(a, `${path}.args[${idx}]`)
      })
    }
    if (entry.env && typeof entry.env === 'object') {
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof v === 'string') assertMcpTemplateSyntax(v, `${path}.env.${k}`)
      }
    }
    if (typeof entry.cwd === 'string') {
      assertMcpTemplateSyntax(entry.cwd, `${path}.cwd`)
    }
  } else {
    const url = typeof entry.url === 'string' ? entry.url : ''
    if (!url) throw new Error(`${path}: streamable-http server requires non-empty "url"`)
    if (!validateHttpUrlWithTemplates(url)) {
      throw new Error(`${path}: streamable-http "url" must use http:// or https://`)
    }
    if (typeof entry.command === 'string' && entry.command.length > 0) {
      throw new Error(`${path}: streamable-http server must not define "command"`)
    }
    if (Array.isArray(entry.args) && entry.args.length > 0) {
      throw new Error(`${path}: streamable-http server must not define "args"`)
    }
    if (entry.env && typeof entry.env === 'object' && Object.keys(entry.env as object).length > 0) {
      throw new Error(`${path}: streamable-http server must not define "env"`)
    }
    if (typeof entry.cwd === 'string' && entry.cwd.length > 0) {
      throw new Error(`${path}: streamable-http server must not define "cwd"`)
    }
    assertMcpTemplateSyntax(url, `${path}.url`)
    if (entry.headers && typeof entry.headers === 'object') {
      for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) {
        if (typeof v === 'string') assertMcpTemplateSyntax(v, `${path}.headers.${k}`)
      }
    }
  }
}

function replaceCredentialRefsInEntry(
  entry: Record<string, unknown>,
  refRemap: ReadonlyMap<string, string>,
): Record<string, unknown> {
  if (refRemap.size === 0) return entry
  const rewriteStr = (s: string): string =>
    s.replace(/\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, ref: string) => {
      const next = refRemap.get(ref)
      return next ? `\${credential:${next}}` : m
    })
  const clone: Record<string, unknown> = { ...entry }
  if (typeof clone.command === 'string') clone.command = rewriteStr(clone.command)
  if (typeof clone.cwd === 'string') clone.cwd = rewriteStr(clone.cwd)
  if (typeof clone.url === 'string') clone.url = rewriteStr(clone.url)
  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((a) => (typeof a === 'string' ? rewriteStr(a) : a))
  }
  if (clone.env && typeof clone.env === 'object') {
    const nextEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(clone.env as Record<string, unknown>)) {
      if (typeof v === 'string') nextEnv[k] = rewriteStr(v)
    }
    clone.env = nextEnv
  }
  if (clone.headers && typeof clone.headers === 'object') {
    const nextHdrs: Record<string, string> = {}
    for (const [k, v] of Object.entries(clone.headers as Record<string, unknown>)) {
      if (typeof v === 'string') nextHdrs[k] = rewriteStr(v)
    }
    clone.headers = nextHdrs
  }
  return clone
}

function isSettingsConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; name?: unknown }
  return rec.code === 'SETTINGS_CONFLICT' || rec.status === 409 || rec.name === 'SettingsConflictError'
}

function readMcpSettingsSnapshot(settings: DshSettingsServiceLike): {
  readonly servers: Record<string, Record<string, unknown>>
  readonly revision: number | undefined
} {
  const list = settings.describe({ redactSecrets: false })
  const desc = list.find((d) => d.ns === 'mcp-manager')
  if (!desc) {
    throw new Error('DSH settings namespace "mcp-manager" is unavailable')
  }
  const val = desc.value && typeof desc.value === 'object' ? (desc.value as Record<string, unknown>) : {}
  const rawServers = val.servers && typeof val.servers === 'object' && !Array.isArray(val.servers)
    ? (val.servers as Record<string, Record<string, unknown>>)
    : {}
  return {
    servers: { ...rawServers },
    revision: typeof desc.revision === 'number' ? desc.revision : undefined,
  }
}

function getPluginReservedNames(mcpManager: DshMcpManagerLike | undefined, configuredServers: Readonly<Record<string, unknown>>): Set<string> {
  const reserved = new Set<string>()
  if (!mcpManager || typeof mcpManager.list !== 'function') return reserved
  try {
    for (const view of mcpManager.list()) {
      if (view && typeof view.name === 'string' && !Object.hasOwn(configuredServers, view.name) && view.configured === false) {
        reserved.add(view.name)
      }
    }
  } catch {
    // Non-fatal
  }
  return reserved
}

export interface ScanMcpOptions {
  readonly dshHome?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly customDir?: string
  /** Explicit user-selected or user-entered single MCP `.json` file path. */
  readonly customFile?: string
  readonly signal?: AbortSignal
  readonly networkProbeTimeoutMs?: number
  readonly hostServices?: McpHostServices
}

export interface ImportMcpOptions {
  readonly dshHome: string
  readonly scanId: string
  readonly selections: readonly McpImportSelection[]
  readonly hostServices: McpHostServices
}

export interface ProbeMcpResult {
  readonly ok: boolean
  readonly serverName: string
  readonly probe: unknown
  readonly enabled?: boolean
  readonly error?: string
}

export class McpImportManager {
  private readonly scans = new Map<string, CachedMcpScan>()

  private pruneExpiredScans(): void {
    const now = Date.now()
    for (const [id, entry] of this.scans.entries()) {
      if (now - entry.createdAt > SCAN_CACHE_TTL_MS) {
        this.scans.delete(id)
      }
    }
    while (this.scans.size > MAX_CACHED_SCANS) {
      const oldest = this.scans.keys().next().value
      if (!oldest) break
      this.scans.delete(oldest)
    }
  }

  async scan(options: ScanMcpOptions = {}): Promise<McpScanResult> {
    this.pruneExpiredScans()
    const checkAborted = (): void => {
      if (options.signal?.aborted) {
        throw new SecurityError('SCAN_ABORTED', 'MCP scan cancelled')
      }
    }
    checkAborted()

    const homeDir = options.homeDir ?? homedir()
    const safeHomeDir = sanitizeAutoBaseDir(homeDir)
    const env = options.env ?? process.env
    const dshHome = resolveEffectiveDshHome({ dshHome: options.dshHome, homeDir, env })
    const warnings: McpScanWarning[] = []

    const configuredNames = new Set<string>()
    const reservedNames = new Set<string>()
    if (options.hostServices?.settings) {
      try {
        const snap = readMcpSettingsSnapshot(options.hostServices.settings)
        for (const k of Object.keys(snap.servers)) configuredNames.add(k)
        for (const r of getPluginReservedNames(options.hostServices.mcpManager, snap.servers)) {
          reservedNames.add(r)
        }
      } catch {
        // Host settings optional during pure offline unit scans
      }
    } else if (options.hostServices?.mcpManager) {
      for (const r of getPluginReservedNames(options.hostServices.mcpManager, {})) {
        reservedNames.add(r)
      }
    }

    const rawEntries: RawExternalMcpEntry[] = []
    const seenConfigFiles = new Set<string>()
    const probeTimeoutMs = options.networkProbeTimeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS
    const scanDeadlineAt = Date.now() + (
      options.networkProbeTimeoutMs !== undefined
        ? Math.max(options.networkProbeTimeoutMs, 1)
        : DEFAULT_WALK_DEADLINE_MS
    )

    const inspectNonSymlinkConfigFile = async (
      source: McpSourceId,
      filePath: string,
      isExplicit: boolean,
    ): Promise<{ readonly canonicalPath: string; readonly identity?: ExpectedFileIdentity } | undefined> => {
      checkAborted()
      try {
        // Enforces trust boundary (`allowUnc: isExplicit`, no `..`) BEFORE ANY filesystem
        // syscall (B2), walks EVERY ancestor & leaf component via `lstat()` rejecting symlinks
        // BEFORE `realpath()` (B1), and bounds all probes by shared deadline + AbortSignal (I2).
        const verified = await assertNoSymlinkComponents(filePath, {
          allowUnc: isExplicit,
          rejectTraversal: true,
          expect: 'file',
          timeoutMs: probeTimeoutMs,
          deadlineAtMs: scanDeadlineAt,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        return {
          canonicalPath: verified.canonicalPath,
          ...(verified.dev !== undefined && verified.ino !== undefined
            ? { identity: { dev: verified.dev, ino: verified.ino } }
            : {}),
        }
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') {
          throw err
        }
        if (err instanceof SecurityError && (err.code === 'SYMLINK_ESCAPE' || err.code === 'NETWORK_TIMEOUT')) {
          warnings.push({
            source,
            path: filePath,
            message: err.code === 'SYMLINK_ESCAPE'
              ? `Refused symlink MCP config file: ${filePath}`
              : err.message,
          })
        } else if (err instanceof SecurityError && isExplicit) {
          warnings.push({ source, path: filePath, message: err.message })
        }
        return undefined
      }
    }

    const loadJsonConfig = async (
      source: McpSourceId,
      filePath: string,
      extractor: (parsed: Record<string, unknown>, realFile: string) => RawExternalMcpEntry[],
      isExplicit = false,
    ): Promise<void> => {
      const inspected = await inspectNonSymlinkConfigFile(source, filePath, isExplicit)
      if (!inspected) return
      const realFile = inspected.canonicalPath
      const key = `${source}:${normalizePathForCompare(realFile)}`
      if (seenConfigFiles.has(key)) return
      seenConfigFiles.add(key)

      checkAborted()
      const readOpts: ReadFileBoundedOptions = {
        ...(options.signal ? { signal: options.signal } : {}),
        deadlineAtMs: scanDeadlineAt,
      }
      let text: string | undefined
      try {
        text = await readExistingConfigFile(realFile, inspected.identity, readOpts)
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
        if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
          warnings.push({ source, path: realFile, message: err.message })
          return
        }
        return
      }
      checkAborted()
      if (!text) return
      try {
        const parsed = parseJsonc<Record<string, unknown>>(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rawEntries.push(...extractor(parsed, realFile))
        }
      } catch (err) {
        warnings.push({
          source,
          path: realFile,
          message: `Failed to parse JSON/JSONC: ${formatSafeJsonParseError(err)}`,
        })
      }
    }

    const loadTomlConfig = async (
      source: McpSourceId,
      filePath: string,
      extractor: (parsed: Record<string, unknown>, realFile: string) => RawExternalMcpEntry[],
      isExplicit = false,
    ): Promise<void> => {
      const inspected = await inspectNonSymlinkConfigFile(source, filePath, isExplicit)
      if (!inspected) return
      const realFile = inspected.canonicalPath
      const key = `${source}:${normalizePathForCompare(realFile)}`
      if (seenConfigFiles.has(key)) return
      seenConfigFiles.add(key)

      checkAborted()
      const readOpts: ReadFileBoundedOptions = {
        ...(options.signal ? { signal: options.signal } : {}),
        deadlineAtMs: scanDeadlineAt,
      }
      let text: string | undefined
      try {
        text = await readExistingConfigFile(realFile, inspected.identity, readOpts)
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
        if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
          warnings.push({ source, path: realFile, message: err.message })
          return
        }
        return
      }
      checkAborted()
      if (!text) return
      try {
        const parsed = parseTomlMcp(text)
        rawEntries.push(...extractor(parsed, realFile))
      } catch {
        warnings.push({
          source,
          path: realFile,
          message: 'Failed to parse TOML configuration',
        })
      }
    }

    const extractClaudeJson = (parsed: Record<string, unknown>, realFile: string): RawExternalMcpEntry[] => {
      const out: RawExternalMcpEntry[] = []
      out.push(...parseGenericMcpServerMap('claude-code', realFile, parsed.mcpServers))
      if (parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)) {
        for (const projVal of Object.values(parsed.projects as Record<string, unknown>)) {
          if (projVal && typeof projVal === 'object' && !Array.isArray(projVal)) {
            out.push(...parseGenericMcpServerMap('claude-code', realFile, (projVal as Record<string, unknown>).mcpServers))
          }
        }
      }
      return out
    }

    const extractPiStyleMcpJson = (source: McpSourceId) => (parsed: Record<string, unknown>, realFile: string) => {
      const disabled = new Set(toStringArray(parsed.disabledServers))
      return parseGenericMcpServerMap(source, realFile, parsed.mcpServers ?? parsed.servers, disabled)
    }

    const extractOpenCodeMcp = (parsed: Record<string, unknown>, realFile: string) =>
      parseGenericMcpServerMap('opencode', realFile, parsed.mcp ?? parsed.mcpServers)

    const stableSortedRecord = (rec: Readonly<Record<string, string>> | undefined): Array<[string, string]> =>
      rec ? Object.entries(rec).sort(([a], [b]) => a.localeCompare(b)) : []

    const extractCustomMcpJson = (parsed: Record<string, unknown>, realFile: string): RawExternalMcpEntry[] => {
      const disabled = new Set(toStringArray(parsed.disabledServers))
      const out: RawExternalMcpEntry[] = []
      const seenRaw = new Set<string>()
      const pushUnique = (scopeKey: string, entries: RawExternalMcpEntry[]) => {
        for (const entry of entries) {
          // Full semantic deduplication key including scope/project, args, env, headers, cwd (I9)
          const semanticKey = createHash('sha256')
            .update(JSON.stringify([
              scopeKey,
              entry.rawName,
              entry.transport,
              entry.command ?? '',
              entry.args ?? [],
              stableSortedRecord(entry.env),
              entry.cwd ?? '',
              entry.url ?? '',
              stableSortedRecord(entry.headers),
              stableSortedRecord(entry.envHttpHeaders),
              entry.bearerTokenEnvVar ?? '',
              entry.sourceDisabled,
            ]))
            .digest('hex')
          if (seenRaw.has(semanticKey)) continue
          seenRaw.add(semanticKey)
          out.push({ ...entry, source: 'custom' })
        }
      }
      if (parsed.mcpServers) pushUnique('root', parseGenericMcpServerMap('custom', realFile, parsed.mcpServers, disabled))
      if (parsed.servers) pushUnique('root', parseGenericMcpServerMap('custom', realFile, parsed.servers, disabled))
      if (parsed.mcp) pushUnique('root', parseGenericMcpServerMap('custom', realFile, parsed.mcp, disabled))
      if (parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)) {
        for (const [projKey, projVal] of Object.entries(parsed.projects as Record<string, unknown>)) {
          if (projVal && typeof projVal === 'object' && !Array.isArray(projVal)) {
            pushUnique(
              `project:${projKey}`,
              parseGenericMcpServerMap('custom', realFile, (projVal as Record<string, unknown>).mcpServers, disabled),
            )
          }
        }
      }
      return out
    }

    const extractCodexToml = (parsed: Record<string, unknown>, realFile: string) =>
      parseGenericMcpServerMap('codex', realFile, parsed.mcp_servers)

    if (options.customFile) {
      const safeFile = await assertSafeMcpConfigFile(options.customFile, {
        allowUnc: true,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: probeTimeoutMs,
        deadlineAtMs: scanDeadlineAt,
        maxBytes: MAX_MCP_CONFIG_BYTES,
      })
      checkAborted()
      const expectedIdentity: ExpectedFileIdentity | undefined =
        safeFile.dev !== undefined && safeFile.ino !== undefined
          ? { dev: safeFile.dev, ino: safeFile.ino }
          : undefined
      const buf = await readFileBounded(safeFile.canonicalPath, MAX_MCP_CONFIG_BYTES, undefined, expectedIdentity, {
        ...(options.signal ? { signal: options.signal } : {}),
        deadlineAtMs: scanDeadlineAt,
      })
      checkAborted()
      let parsed: unknown
      try {
        parsed = parseJsonc<Record<string, unknown>>(buf.toString('utf8'))
      } catch (err) {
        throw new SecurityError('INVALID_MCP_JSON', formatSafeJsonParseError(err))
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SecurityError('INVALID_MCP_JSON', 'MCP config JSON root must be an object')
      }
      rawEntries.push(...extractCustomMcpJson(parsed as Record<string, unknown>, safeFile.canonicalPath))
    } else if (options.customDir) {
      const safeCustom = await assertSafeScanRoot(options.customDir, {
        allowUnc: true,
        rejectTraversal: true,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: probeTimeoutMs,
        deadlineAtMs: scanDeadlineAt,
      })
      await loadJsonConfig('custom', join(safeCustom, '.claude.json'), (p, f) =>
        extractClaudeJson(p, f).map((e) => ({ ...e, source: 'custom' })),
        true,
      )
      await loadJsonConfig('custom', join(safeCustom, 'mcp.json'), extractPiStyleMcpJson('custom'), true)
      await loadJsonConfig('custom', join(safeCustom, 'mcp_config.json'), extractPiStyleMcpJson('custom'), true)
      await loadJsonConfig('custom', join(safeCustom, 'opencode.json'), (p, f) =>
        extractOpenCodeMcp(p, f).map((e) => ({ ...e, source: 'custom' })),
        true,
      )
      await loadJsonConfig('custom', join(safeCustom, 'opencode.jsonc'), (p, f) =>
        extractOpenCodeMcp(p, f).map((e) => ({ ...e, source: 'custom' })),
        true,
      )
      await loadTomlConfig('custom', join(safeCustom, 'config.toml'), (p, f) => [
        ...parseGenericMcpServerMap('custom', f, p.mcp_servers),
        ...parseGenericMcpServerMap('custom', f, p.mcp),
      ], true)
    } else {
      // 1. Claude Code
      if (safeHomeDir) {
        await loadJsonConfig('claude-code', join(safeHomeDir, '.claude.json'), extractClaudeJson)
      }
      const claudeCfgDir = getSafeAutoEnvPath(env, 'CLAUDE_CONFIG_DIR')
      if (claudeCfgDir) {
        await loadJsonConfig('claude-code', join(claudeCfgDir, '.claude.json'), extractClaudeJson)
      }

      // 2. Codex
      const codexHome = getSafeAutoEnvPath(env, 'CODEX_HOME')
      if (codexHome) await loadTomlConfig('codex', join(codexHome, 'config.toml'), extractCodexToml)
      if (safeHomeDir) {
        await loadTomlConfig('codex', join(safeHomeDir, '.codex', 'config.toml'), extractCodexToml)
      }

      // 3. Cursor
      if (safeHomeDir) {
        await loadJsonConfig('cursor', join(safeHomeDir, '.cursor', 'mcp.json'), extractPiStyleMcpJson('cursor'))
      }

      // 4. OpenCode
      const ocCfgDir = getSafeAutoEnvPath(env, 'OPENCODE_CONFIG_DIR')
      const xdgCfgHome = getSafeAutoEnvPath(env, 'XDG_CONFIG_HOME')
      const ocDirs = [
        ...(ocCfgDir ? [ocCfgDir] : []),
        ...(xdgCfgHome ? [join(xdgCfgHome, 'opencode')] : []),
        ...(safeHomeDir ? [join(safeHomeDir, '.config', 'opencode')] : []),
      ]
      for (const dir of ocDirs) {
        await loadJsonConfig('opencode', join(dir, 'opencode.json'), extractOpenCodeMcp)
        await loadJsonConfig('opencode', join(dir, 'opencode.jsonc'), extractOpenCodeMcp)
        await loadTomlConfig('opencode', join(dir, 'config.toml'), extractOpenCodeMcp)
      }

      // 5. Pi
      const piAgentDir = getSafeAutoEnvPath(env, 'PI_CODING_AGENT_DIR')
      if (piAgentDir) await loadJsonConfig('pi', join(piAgentDir, 'mcp.json'), extractPiStyleMcpJson('pi'))
      if (safeHomeDir) {
        await loadJsonConfig('pi', join(safeHomeDir, '.pi', 'agent', 'mcp.json'), extractPiStyleMcpJson('pi'))
      }

      // 6. Pi Desktop
      const appDataDir = getSafeAutoEnvPath(env, 'APPDATA')
      const localAppDataDir = getSafeAutoEnvPath(env, 'LOCALAPPDATA')
      const piDesktopDirs = [
        ...(safeHomeDir
          ? [
              join(safeHomeDir, '.pi', 'desktop'),
              join(safeHomeDir, 'Library', 'Application Support', 'pi-desktop'),
              join(safeHomeDir, 'Library', 'Application Support', 'PI-Desktop'),
            ]
          : []),
        ...(appDataDir ? [join(appDataDir, 'pi-desktop')] : []),
        ...(localAppDataDir ? [join(localAppDataDir, 'pi-desktop')] : []),
      ]
      for (const d of piDesktopDirs) {
        await loadJsonConfig('pi-desktop', join(d, 'mcp.json'), extractPiStyleMcpJson('pi-desktop'))
      }

      // 7. OMP
      const ompAgentDir = getSafeAutoEnvPath(env, 'OMP_AGENT_DIR')
      if (ompAgentDir) await loadJsonConfig('omp', join(ompAgentDir, 'mcp.json'), extractPiStyleMcpJson('omp'))
      const ompCfgDir = getSafeAutoEnvPath(env, 'OMP_CONFIG_DIR')
      if (ompCfgDir) await loadJsonConfig('omp', join(ompCfgDir, 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
      if (safeHomeDir) {
        await loadJsonConfig('omp', join(safeHomeDir, '.omp', 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
        for (const profDir of await listOmpProfileDirs(join(safeHomeDir, '.omp'))) {
          await loadJsonConfig('omp', join(profDir, 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
        }
      }

      // 8. Antigravity
      if (safeHomeDir) {
        await loadJsonConfig('antigravity', join(safeHomeDir, '.gemini', 'config', 'mcp_config.json'), extractPiStyleMcpJson('antigravity'))
        await loadJsonConfig('antigravity', join(safeHomeDir, '.gemini', 'antigravity', 'mcp_config.json'), extractPiStyleMcpJson('antigravity'))
      }

      // 9. Persisted L3 custom sources from `$DSH_HOME/import.json` (both directories and single MCP `.json` files)
      let importCfg: Awaited<ReturnType<typeof loadImportConfig>> | undefined
      if (dshHome) {
        try {
          importCfg = await loadImportConfig(dshHome, { ...(options.signal ? { signal: options.signal } : {}) })
        } catch (err) {
          if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
          warnings.push({
            source: 'custom',
            path: join(dshHome, 'import.json'),
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
      if (importCfg) {
        // Re-verify persisted `displayPath` so post-save symlink replacement on directories is always caught (B1).
        const enabledCustomDirs = await dedupExistingRealDirs(
          importCfg.sources.filter((s) => s.enabled && s.kind === 'directory').map((s) => s.displayPath),
          {
            allowUnc: true,
            throwOnAbort: true,
            ...(options.signal ? { signal: options.signal } : {}),
            timeoutMs: probeTimeoutMs,
            deadlineAtMs: scanDeadlineAt,
            onError: (rawPath, err) => {
              warnings.push({
                source: 'custom',
                path: rawPath,
                message: err instanceof Error ? err.message : String(err),
              })
            },
          },
        )
        for (const sd of enabledCustomDirs) {
          await loadJsonConfig('custom', join(sd, 'mcp.json'), extractPiStyleMcpJson('custom'), true)
          await loadJsonConfig('custom', join(sd, 'mcp_config.json'), extractPiStyleMcpJson('custom'), true)
          await loadJsonConfig('custom', join(sd, '.claude.json'), (p, f) =>
            extractClaudeJson(p, f).map((e) => ({ ...e, source: 'custom' })),
            true,
          )
        }
        for (const customFileSource of importCfg.sources.filter((s) => s.enabled && s.kind === 'mcp-file')) {
          checkAborted()
          try {
            // Re-verify BOTH original `displayPath` AND stored `canonicalPath` before reading (B1).
            const safeFile = await assertSafeMcpConfigFile(customFileSource.displayPath, {
              allowUnc: true,
              ...(options.signal ? { signal: options.signal } : {}),
              timeoutMs: probeTimeoutMs,
              deadlineAtMs: scanDeadlineAt,
              maxBytes: MAX_MCP_CONFIG_BYTES,
            })
            if (normalizePathForCompare(safeFile.canonicalPath) !== normalizePathForCompare(customFileSource.canonicalPath)) {
              await assertSafeMcpConfigFile(customFileSource.canonicalPath, {
                allowUnc: true,
                ...(options.signal ? { signal: options.signal } : {}),
                timeoutMs: probeTimeoutMs,
                deadlineAtMs: scanDeadlineAt,
                maxBytes: MAX_MCP_CONFIG_BYTES,
              })
            }
            const key = `custom:${normalizePathForCompare(safeFile.canonicalPath)}`
            if (seenConfigFiles.has(key)) continue
            seenConfigFiles.add(key)
            checkAborted()
            const expectedIdentity: ExpectedFileIdentity | undefined =
              safeFile.dev !== undefined && safeFile.ino !== undefined
                ? { dev: safeFile.dev, ino: safeFile.ino }
                : undefined
            const buf = await readFileBounded(safeFile.canonicalPath, MAX_MCP_CONFIG_BYTES, undefined, expectedIdentity, {
              ...(options.signal ? { signal: options.signal } : {}),
              deadlineAtMs: scanDeadlineAt,
            })
            checkAborted()
            let parsed: unknown
            try {
              parsed = parseJsonc<Record<string, unknown>>(buf.toString('utf8'))
            } catch (parseErr) {
              throw new SecurityError('INVALID_MCP_JSON', formatSafeJsonParseError(parseErr))
            }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              rawEntries.push(...extractCustomMcpJson(parsed as Record<string, unknown>, safeFile.canonicalPath))
            }
          } catch (err) {
            if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
            warnings.push({
              source: 'custom',
              path: customFileSource.displayPath,
              message: err instanceof Error ? err.message : String(err),
            })
          }
        }
      }
    }

    // Transform & redact every raw entry
    const itemsMap = new Map<string, InternalMcpCandidate>()
    for (let idx = 0; idx < rawEntries.length; idx += 1) {
      const raw = rawEntries[idx]!
      const targetName = normalizeMcpServerName(raw.rawName)
      const itemId = `mcp-${createHash('sha256').update(`${raw.source}:${raw.sourceFile}:${raw.rawName}:${idx}`).digest('hex').slice(0, 14)}`

      const tracker: SanitizeTracker = {
        source: raw.source,
        rawName: raw.rawName,
        hostEnv: env,
        secretsByRef: {},
        missingEnvVars: new Set<string>(),
        unsupportedTemplates: new Set<string>(),
        unsafeSecretWarnings: [],
      }

      const safeRawNameRes = sanitizeMcpMapKey(raw.rawName, tracker)
      const safeRawName = safeRawNameRes.key
      const safeTargetName = safeRawNameRes.tainted ? 'redacted-server' : targetName
      const effectiveTracker: SanitizeTracker = safeRawNameRes.tainted
        ? { ...tracker, rawName: safeRawName }
        : tracker

      let preview: ScannedMcpItem['preview']
      let configInvalid = false

      if (raw.transport === 'stdio') {
        const command = raw.command ? resolveEnvTemplatesInString(raw.command, 'CMD', effectiveTracker) : ''
        const args = raw.args ? sanitizeArgsForMcp(raw.args, effectiveTracker) : []
        const sanitizedEnv = sanitizeEnvForMcp(raw.env, effectiveTracker)
        const cwd = raw.cwd ? resolveEnvTemplatesInString(raw.cwd, 'CWD', effectiveTracker) : ''
        if (!command) configInvalid = true
        preview = {
          command,
          args,
          env: sanitizedEnv,
          ...(cwd ? { cwd } : {}),
        }
      } else {
        const url = raw.url ? sanitizeUrlForMcp(raw.url, effectiveTracker) : ''
        const headers = sanitizeHeadersForMcp(raw.headers, raw.envHttpHeaders, raw.bearerTokenEnvVar, effectiveTracker)
        if (!url || !validateHttpUrlWithTemplates(url)) configInvalid = true
        preview = {
          url,
          headers,
        }
      }

      if (effectiveTracker.unsafeSecretWarnings.length > 0) {
        configInvalid = true
        for (const msg of effectiveTracker.unsafeSecretWarnings) {
          warnings.push({
            source: raw.source,
            path: raw.sourceFile,
            message: msg,
          })
        }
      }

      const missingEnvVars = [...effectiveTracker.missingEnvVars].sort()
      const unsupportedTemplates = [...effectiveTracker.unsupportedTemplates].sort()
      const legacySse = raw.transport === 'sse'

      let status: ScannedMcpItem['status'] = 'new'
      let blockedReason: ScannedMcpItem['blockedReason']
      if (unsupportedTemplates.length > 0) {
        status = 'blocked'
        blockedReason = 'unsupported_template'
      } else if (missingEnvVars.length > 0) {
        status = 'blocked'
        blockedReason = 'missing_env_var'
      } else if (configInvalid) {
        status = 'blocked'
        blockedReason = 'invalid_config'
      } else if (reservedNames.has(safeTargetName)) {
        status = 'reserved'
      } else if (configuredNames.has(safeTargetName)) {
        status = 'conflict'
      }

      // User-approved policy:
      // - stdio MCP defaults to `enabled: false`
      // - legacy SSE defaults to UNCHECKED (`defaultSelected: false`) and `enabled: false`
      // - streamable-http defaults to `!sourceDisabled`
      const defaultEnabled = raw.transport === 'stdio' || legacySse ? false : !raw.sourceDisabled
      const defaultSelected = !legacySse && status === 'new' && !raw.sourceDisabled

      const selfOccurrence: McpSourceOccurrence = {
        itemId,
        source: raw.source,
        sourceFile: raw.sourceFile,
        rawName: safeRawName,
        transport: raw.transport,
        status,
        sourceDisabled: raw.sourceDisabled,
      }

      itemsMap.set(itemId, {
        itemId,
        source: raw.source,
        sourceFile: raw.sourceFile,
        rawName: safeRawName,
        targetName: safeTargetName,
        transport: raw.transport,
        legacySse,
        defaultSelected,
        defaultEnabled,
        sourceDisabled: raw.sourceDisabled,
        status,
        ...(blockedReason ? { blockedReason } : {}),
        missingEnvVars,
        unsupportedTemplates,
        credentialRefs: Object.keys(tracker.secretsByRef).sort(),
        duplicateCount: 1,
        mergedSources: [selfOccurrence],
        preview,
        secretsByRef: tracker.secretsByRef,
      })
    }

    // Merge duplicate MCP entries sharing the same normalized `targetName` across sources (`×n`),
    // while keeping every occurrence's `itemId` addressable in the server-side scan cache.
    const sourceRank: Readonly<Record<McpSourceId, number>> = {
      'custom': 0,
      'claude-code': 1,
      'codex': 2,
      'cursor': 3,
      'opencode': 4,
      'pi': 5,
      'pi-desktop': 6,
      'omp': 7,
      'antigravity': 8,
    }
    const groupedByName = new Map<string, InternalMcpCandidate[]>()
    for (const candidate of itemsMap.values()) {
      const list = groupedByName.get(candidate.targetName) ?? []
      list.push(candidate)
      groupedByName.set(candidate.targetName, list)
    }

    const mergedPublicItems: ScannedMcpItem[] = []
    for (const group of groupedByName.values()) {
      group.sort((a, b) => {
        const aBlocked = a.status === 'blocked' ? 1 : 0
        const bBlocked = b.status === 'blocked' ? 1 : 0
        if (aBlocked !== bBlocked) return aBlocked - bBlocked
        const aSse = a.legacySse ? 1 : 0
        const bSse = b.legacySse ? 1 : 0
        if (aSse !== bSse) return aSse - bSse
        const aDis = a.sourceDisabled ? 1 : 0
        const bDis = b.sourceDisabled ? 1 : 0
        if (aDis !== bDis) return aDis - bDis
        return (sourceRank[a.source] ?? 99) - (sourceRank[b.source] ?? 99)
          || a.sourceFile.localeCompare(b.sourceFile)
      })
      const primary = group[0]!
      const occurrences: McpSourceOccurrence[] = group.map((g) => ({
        itemId: g.itemId,
        source: g.source,
        sourceFile: g.sourceFile,
        rawName: g.rawName,
        transport: g.transport,
        status: g.status,
        sourceDisabled: g.sourceDisabled,
      }))
      const updatedPrimary: InternalMcpCandidate = {
        ...primary,
        duplicateCount: occurrences.length,
        mergedSources: occurrences,
      }
      itemsMap.set(primary.itemId, updatedPrimary)
      const { secretsByRef: _secrets, ...pub } = updatedPrimary
      mergedPublicItems.push(pub)
    }

    const scanId = randomUUID()
    this.scans.set(scanId, {
      createdAt: Date.now(),
      dshHome: dshHome ? resolve(dshHome) : '',
      items: itemsMap,
    })

    // Strictly strip `secretsByRef` from public scan response (ZERO plaintext secrets to frontend!).
    mergedPublicItems.sort((a, b) => a.targetName.localeCompare(b.targetName) || a.source.localeCompare(b.source))

    return { scanId, items: mergedPublicItems, warnings }
  }

  async importServers(options: ImportMcpOptions): Promise<McpImportBatchResult> {
    this.pruneExpiredScans()
    const cached = this.scans.get(options.scanId)
    if (!cached) {
      throw new SecurityError('INVALID_SCAN_ID', 'MCP scan session expired or invalid; please scan again')
    }
    if (normalizePathForCompare(cached.dshHome) !== normalizePathForCompare(resolve(options.dshHome))) {
      throw new SecurityError('SCAN_SCOPE_MISMATCH', 'MCP scan session does not match current DSH home')
    }

    const { settings, credentials, mcpManager } = options.hostServices
    if (!settings) {
      throw new Error('DSH settings service unavailable; cannot persist MCP servers')
    }

    const dshHome = resolve(options.dshHome)
    return await withPathLock(`mcp-import:${dshHome}`, async () => {
      interface EligibleSelection {
        readonly index: number
        readonly sel: McpImportSelection
        readonly candidate: InternalMcpCandidate
        readonly effectiveTransport: 'stdio' | 'streamable-http'
        readonly enabled: boolean
        readonly conflictAction: McpConflictAction
        readonly requestedName: string
      }

      interface PlannedServerWrite {
        readonly index: number
        readonly sel: McpImportSelection
        readonly candidate: InternalMcpCandidate
        readonly finalName: string
        readonly effectiveTransport: 'stdio' | 'streamable-http'
        readonly enabled: boolean
        readonly action: 'imported' | 'overwritten' | 'renamed'
        readonly baseEntry: Record<string, unknown>
      }

      interface PersistedItemCredentials {
        readonly refRemap: Map<string, string>
        readonly createdRefs: string[]
      }

      const staticResults = new Map<number, McpImportItemResult>()
      const eligibleSelections: EligibleSelection[] = []

      for (let index = 0; index < options.selections.length; index += 1) {
        const sel = options.selections[index]!
        const candidate = cached.items.get(sel.itemId)
        if (!candidate) {
          staticResults.set(index, {
            itemId: sel.itemId,
            source: 'custom',
            targetName: '',
            transport: 'stdio',
            enabled: false,
            action: 'failed',
            createdCredentials: [],
            error: 'Unknown MCP itemId in scan session',
          })
          continue
        }

        if (candidate.status === 'blocked') {
          staticResults.set(index, {
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: candidate.targetName,
            transport: candidate.transport === 'stdio' ? 'stdio' : 'streamable-http',
            enabled: false,
            action: 'failed',
            createdCredentials: [],
            error: `Blocked: ${candidate.blockedReason ?? 'invalid'}`,
          })
          continue
        }

        // Legacy SSE policy: must be explicitly opted in as Streamable HTTP
        if (candidate.legacySse && sel.allowLegacySseAsHttp !== true) {
          staticResults.set(index, {
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: candidate.targetName,
            transport: 'streamable-http',
            enabled: false,
            action: 'skipped',
            createdCredentials: [],
            error: 'Legacy SSE is not natively supported by DSH; opt in to try Streamable HTTP',
          })
          continue
        }

        const effectiveTransport: 'stdio' | 'streamable-http' =
          candidate.transport === 'stdio' ? 'stdio' : 'streamable-http'

        // Default enabled policy:
        // - stdio defaults to false unless user explicitly passes `enabled: true`
        // - legacy SSE converted to HTTP always defaults to false
        const enabled = candidate.legacySse
          ? (sel.enabled === true)
          : (effectiveTransport === 'stdio'
              ? (sel.enabled === true)
              : (sel.enabled ?? candidate.defaultEnabled))

        const conflictAction: McpConflictAction = sel.conflictAction ?? 'skip'
        const requestedName = sel.targetName ? normalizeMcpServerName(sel.targetName) : candidate.targetName

        eligibleSelections.push({
          index,
          sel,
          candidate,
          effectiveTransport,
          enabled,
          conflictAction,
          requestedName,
        })
      }

      const buildBatchResult = (resultByIndex: ReadonlyMap<number, McpImportItemResult>): McpImportBatchResult => {
        const ordered: McpImportItemResult[] = []
        let imported = 0
        let overwritten = 0
        let renamed = 0
        let skipped = 0
        let failed = 0
        for (let i = 0; i < options.selections.length; i += 1) {
          const r = resultByIndex.get(i)
          if (!r) continue
          ordered.push(r)
          if (r.action === 'imported') imported += 1
          else if (r.action === 'overwritten') overwritten += 1
          else if (r.action === 'renamed') renamed += 1
          else if (r.action === 'skipped') skipped += 1
          else failed += 1
        }
        return {
          results: ordered,
          summary: { imported, overwritten, renamed, skipped, failed },
        }
      }

      if (eligibleSelections.length === 0) {
        return buildBatchResult(staticResults)
      }

      const allocatedInBatch = new Set<string>()
      const activeCredsByIndex = new Map<number, PersistedItemCredentials>()

      const unsetRefsBestEffort = async (refs: readonly string[]): Promise<void> => {
        if (!credentials) return
        for (const ref of refs) {
          allocatedInBatch.delete(ref)
          try {
            await credentials.unset(ref)
          } catch {
            // Best-effort rollback for remaining refs
          }
        }
      }

      const rollbackAllCreatedCredentials = async (): Promise<void> => {
        const allRefs: string[] = []
        for (const entry of activeCredsByIndex.values()) {
          allRefs.push(...entry.createdRefs)
        }
        activeCredsByIndex.clear()
        await unsetRefsBestEffort(allRefs)
      }

      const allocateAndPersistSecret = async (
        proposedRef: string,
        secretValue: string,
        itemState: PersistedItemCredentials,
      ): Promise<string> => {
        if (!credentials) {
          throw new Error('DSH credentials service unavailable; cannot store MCP secrets safely')
        }

        // Prefer atomic `setIfAbsent` when provided by host credentials service.
        if (typeof credentials.setIfAbsent === 'function') {
          for (let suffix = 1; suffix <= 99; suffix += 1) {
            const candidateRef = suffix === 1 ? proposedRef : `${proposedRef}_${suffix}`
            if (allocatedInBatch.has(candidateRef)) continue
            if (!CREDENTIAL_REF_RE.test(candidateRef)) {
              throw new Error(`Invalid credential reference name: ${candidateRef}`)
            }
            const created = await credentials.setIfAbsent(candidateRef, secretValue)
            if (typeof created !== 'boolean') {
              throw new Error(`Indeterminate credentials.setIfAbsent result for ${candidateRef}; refusing to overwrite`)
            }
            if (created) {
              allocatedInBatch.add(candidateRef)
              itemState.createdRefs.push(candidateRef)
              if (candidateRef !== proposedRef) {
                itemState.refRemap.set(proposedRef, candidateRef)
              }
              return candidateRef
            }
          }
          throw new Error(`Could not allocate non-colliding credential reference for ${proposedRef}`)
        }

        // Fail-closed: strictly require `describe` returning a boolean `configured` flag.
        if (typeof credentials.describe !== 'function') {
          throw new Error('DSH credentials.describe is unavailable; refusing to risk overwriting existing credentials')
        }

        for (let suffix = 1; suffix <= 99; suffix += 1) {
          const candidateRef = suffix === 1 ? proposedRef : `${proposedRef}_${suffix}`
          if (allocatedInBatch.has(candidateRef)) continue
          if (!CREDENTIAL_REF_RE.test(candidateRef)) {
            throw new Error(`Invalid credential reference name: ${candidateRef}`)
          }
          const desc = await credentials.describe(candidateRef)
          if (!desc || typeof desc !== 'object' || typeof desc.configured !== 'boolean') {
            throw new Error(`Indeterminate credentials.describe result for ${candidateRef}; refusing to overwrite`)
          }
          if (desc.configured === false) {
            allocatedInBatch.add(candidateRef)
            await credentials.set(candidateRef, secretValue)
            itemState.createdRefs.push(candidateRef)
            if (candidateRef !== proposedRef) {
              itemState.refRemap.set(proposedRef, candidateRef)
            }
            return candidateRef
          }
        }
        throw new Error(`Could not allocate non-colliding credential reference for ${proposedRef}`)
      }

      const planAgainstSnapshot = (
        snapServers: Readonly<Record<string, Record<string, unknown>>>,
        reservedNames: ReadonlySet<string>,
      ): {
        readonly plannedWrites: PlannedServerWrite[]
        readonly nonWriteResults: Map<number, McpImportItemResult>
      } => {
        const plannedWrites: PlannedServerWrite[] = []
        const nonWriteResults = new Map<number, McpImportItemResult>()
        const takenNames = new Set<string>([...Object.keys(snapServers), ...reservedNames])

        for (const item of eligibleSelections) {
          const { index, sel, candidate, effectiveTransport, enabled, conflictAction, requestedName } = item
          let finalName = requestedName
          let action: 'imported' | 'overwritten' | 'renamed' = 'imported'

          const isReserved = reservedNames.has(finalName)
          const isExisting = Object.hasOwn(snapServers, finalName) || takenNames.has(finalName)

          if (isReserved) {
            // Plugin-registered names FORBID overwrite; only rename or skip allowed!
            if (conflictAction === 'rename') {
              let altFound: string | undefined
              for (let n = 1; n <= 99; n += 1) {
                const suffix = n === 1 ? '-imp' : `-imp-${n}`
                const alt = `${requestedName.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`
                if (!takenNames.has(alt)) {
                  altFound = alt
                  break
                }
              }
              if (!altFound) {
                nonWriteResults.set(index, {
                  itemId: candidate.itemId,
                  source: candidate.source,
                  targetName: requestedName,
                  transport: effectiveTransport,
                  enabled,
                  action: 'failed',
                  createdCredentials: [],
                  error: `Unable to allocate unique name for reserved server ${requestedName}`,
                })
                continue
              }
              finalName = altFound
              action = 'renamed'
            } else if (conflictAction === 'overwrite') {
              nonWriteResults.set(index, {
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: requestedName,
                transport: effectiveTransport,
                enabled,
                action: 'failed',
                createdCredentials: [],
                error: `Server "${requestedName}" is reserved by a plugin and cannot be overwritten; use rename instead`,
              })
              continue
            } else {
              nonWriteResults.set(index, {
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: requestedName,
                transport: effectiveTransport,
                enabled,
                action: 'skipped',
                createdCredentials: [],
              })
              continue
            }
          } else if (isExisting) {
            if (conflictAction === 'skip') {
              nonWriteResults.set(index, {
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: requestedName,
                transport: effectiveTransport,
                enabled,
                action: 'skipped',
                createdCredentials: [],
              })
              continue
            }
            if (conflictAction === 'rename') {
              let altFound: string | undefined
              for (let n = 1; n <= 99; n += 1) {
                const suffix = n === 1 ? '-imp' : `-imp-${n}`
                const alt = `${requestedName.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`
                if (!takenNames.has(alt)) {
                  altFound = alt
                  break
                }
              }
              if (!altFound) {
                nonWriteResults.set(index, {
                  itemId: candidate.itemId,
                  source: candidate.source,
                  targetName: requestedName,
                  transport: effectiveTransport,
                  enabled,
                  action: 'failed',
                  createdCredentials: [],
                  error: `Unable to allocate unique name for ${requestedName}`,
                })
                continue
              }
              finalName = altFound
              action = 'renamed'
            } else {
              action = 'overwritten'
            }
          }

          const baseEntry = buildDshServerEntry(candidate, effectiveTransport, enabled)
          try {
            validateDshServerEntry(finalName, baseEntry)
          } catch (err) {
            nonWriteResults.set(index, {
              itemId: candidate.itemId,
              source: candidate.source,
              targetName: finalName,
              transport: effectiveTransport,
              enabled,
              action: 'failed',
              createdCredentials: [],
              error: err instanceof Error ? err.message : String(err),
            })
            continue
          }

          takenNames.add(finalName)
          plannedWrites.push({
            index,
            sel,
            candidate,
            finalName,
            effectiveTransport,
            enabled,
            action,
            baseEntry,
          })
        }

        return { plannedWrites, nonWriteResults }
      }

      let lastPlannedWrites: PlannedServerWrite[] = []
      let lastNonWriteResults = new Map<number, McpImportItemResult>()

      try {
        let lastErr: unknown
        let committed = false

        // Plan + persist inside retry loop so every 409 retry re-applies skip/rename/overwrite
        // against the freshest mcp-manager snapshot and plugin-reserved names without clobbering
        // concurrently added servers.
        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const snap = readMcpSettingsSnapshot(settings)
          const liveReserved = getPluginReservedNames(mcpManager, snap.servers)
          const plan = planAgainstSnapshot(snap.servers, liveReserved)
          lastPlannedWrites = plan.plannedWrites
          lastNonWriteResults = plan.nonWriteResults

          // Clean up credentials previously created for any item dropped by re-planning on retry.
          const plannedIndexSet = new Set(plan.plannedWrites.map((w) => w.index))
          for (const [prevIdx, prevState] of [...activeCredsByIndex.entries()]) {
            if (!plannedIndexSet.has(prevIdx)) {
              activeCredsByIndex.delete(prevIdx)
              await unsetRefsBestEffort(prevState.createdRefs)
            }
          }

          if (plan.plannedWrites.length === 0) {
            committed = true
            break
          }

          const needsCredentials = plan.plannedWrites.some(
            (w) => Object.keys(w.candidate.secretsByRef).length > 0,
          )
          if (needsCredentials && !credentials) {
            await rollbackAllCreatedCredentials()
            const mergedResults = new Map<number, McpImportItemResult>([
              ...staticResults,
              ...plan.nonWriteResults,
            ])
            for (const w of plan.plannedWrites) {
              mergedResults.set(w.index, {
                itemId: w.candidate.itemId,
                source: w.candidate.source,
                targetName: w.finalName,
                transport: w.effectiveTransport,
                enabled: w.enabled,
                action: 'failed',
                createdCredentials: [],
                error: 'DSH credentials service unavailable; cannot store MCP secrets safely',
              })
            }
            return buildBatchResult(mergedResults)
          }

          const finalEntriesByName = new Map<string, Record<string, unknown>>()
          for (const w of plan.plannedWrites) {
            let itemCreds = activeCredsByIndex.get(w.index)
            if (!itemCreds) {
              itemCreds = { refRemap: new Map<string, string>(), createdRefs: [] }
              activeCredsByIndex.set(w.index, itemCreds)
              for (const [proposedRef, secretValue] of Object.entries(w.candidate.secretsByRef)) {
                await allocateAndPersistSecret(proposedRef, secretValue, itemCreds)
              }
            }
            const finalEntry = replaceCredentialRefsInEntry(w.baseEntry, itemCreds.refRemap)
            validateDshServerEntry(w.finalName, finalEntry)
            finalEntriesByName.set(w.finalName, finalEntry)
          }

          const mergedServers: Record<string, Record<string, unknown>> = { ...snap.servers }
          for (const [name, entry] of finalEntriesByName.entries()) {
            mergedServers[name] = entry
          }

          try {
            await settings.update('mcp-manager', { servers: mergedServers }, snap.revision)
            committed = true
            break
          } catch (err) {
            lastErr = err
            if (isSettingsConflictError(err) && attempt < MAX_CONFLICT_RETRIES) {
              continue
            }
            throw err
          }
        }

        if (!committed) {
          throw lastErr ?? new Error('Failed to commit mcp-manager settings')
        }
      } catch (err) {
        // Automatic transactional rollback: delete every credential created in this batch!
        await rollbackAllCreatedCredentials()
        const msg = err instanceof Error ? err.message : String(err)
        const mergedResults = new Map<number, McpImportItemResult>([
          ...staticResults,
          ...lastNonWriteResults,
        ])
        for (const w of lastPlannedWrites) {
          mergedResults.set(w.index, {
            itemId: w.candidate.itemId,
            source: w.candidate.source,
            targetName: w.finalName,
            transport: w.effectiveTransport,
            enabled: w.enabled,
            action: 'failed',
            createdCredentials: [],
            error: msg,
          })
        }
        // If failure happened before planning completed (e.g., settings.describe threw), fail all eligible items.
        if (lastPlannedWrites.length === 0 && lastNonWriteResults.size === 0) {
          for (const item of eligibleSelections) {
            mergedResults.set(item.index, {
              itemId: item.candidate.itemId,
              source: item.candidate.source,
              targetName: item.requestedName,
              transport: item.effectiveTransport,
              enabled: item.enabled,
              action: 'failed',
              createdCredentials: [],
              error: msg,
            })
          }
        }
        return buildBatchResult(mergedResults)
      }

      const finalResults = new Map<number, McpImportItemResult>([
        ...staticResults,
        ...lastNonWriteResults,
      ])
      for (const w of lastPlannedWrites) {
        finalResults.set(w.index, {
          itemId: w.candidate.itemId,
          source: w.candidate.source,
          targetName: w.finalName,
          transport: w.effectiveTransport,
          enabled: w.enabled,
          action: w.action,
          createdCredentials: [...(activeCredsByIndex.get(w.index)?.createdRefs ?? [])],
        })
      }

      return buildBatchResult(finalResults)
    })
  }

  /** Probe a configured MCP server via `ctx.mcpManager.probe` and optionally enable it on success. */
  async probeServer(options: {
    readonly dshHome: string
    readonly serverName: string
    readonly enableOnSuccess?: boolean
    readonly hostServices: McpHostServices
  }): Promise<ProbeMcpResult> {
    const serverName = options.serverName.trim()
    if (!MCP_SERVER_NAME_RE.test(serverName)) {
      throw new SecurityError('INVALID_SERVER_NAME', `Invalid MCP server name: ${serverName}`)
    }
    const { mcpManager, settings } = options.hostServices
    if (!mcpManager || typeof mcpManager.probe !== 'function') {
      return {
        ok: false,
        serverName,
        probe: null,
        error: 'DSH mcpManager.probe service unavailable',
      }
    }

    let probeResult: unknown
    try {
      probeResult = await mcpManager.probe(serverName)
    } catch (err) {
      return {
        ok: false,
        serverName,
        probe: null,
        error: err instanceof Error ? err.message : String(err),
      }
    }

    const probeObj = probeResult && typeof probeResult === 'object' ? (probeResult as Record<string, unknown>) : {}
    const probeOk = probeObj.ok === true || (probeObj.ok !== false && !probeObj.error && probeObj.stage !== 'failed')

    let enabledNow: boolean | undefined
    if (probeOk && options.enableOnSuccess && settings) {
      await withPathLock(`mcp-import:${resolve(options.dshHome)}`, async () => {
        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const snap = readMcpSettingsSnapshot(settings)
          const existing = snap.servers[serverName]
          if (!existing) {
            throw new Error(`MCP server "${serverName}" not found in settings`)
          }
          const updated = {
            ...snap.servers,
            [serverName]: { ...existing, enabled: true },
          }
          try {
            await settings.update('mcp-manager', { servers: updated }, snap.revision)
            enabledNow = true
            return
          } catch (err) {
            if (isSettingsConflictError(err) && attempt < MAX_CONFLICT_RETRIES) continue
            throw err
          }
        }
      })
    }

    return {
      ok: probeOk,
      serverName,
      probe: probeResult,
      ...(enabledNow !== undefined ? { enabled: enabledNow } : {}),
    }
  }
}

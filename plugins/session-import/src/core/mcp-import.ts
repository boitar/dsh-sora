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
 * @module @dsh-mygo/dsh-session-import/core/mcp-import
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { dedupExistingRealDirs, listOmpProfileDirs } from './discovery.ts'
import { parseJsonc, parseTomlMcp } from './parsers.ts'
import { loadSavedDirs } from './saved-dirs.ts'
import {
  SecurityError,
  assertSafeScanRoot,
  getEnvCaseInsensitive,
  readFileBounded,
  withPathLock,
} from './security.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
export const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const TEMPLATE_TOKEN_EXACT_RE = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/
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

  // Handle `${env:VAR}` anywhere in string
  let out = value.replace(ENV_TEMPLATE_RE, (_m, varName: string) => {
    const envVal = getEnvCaseInsensitive(tracker.hostEnv, varName)
    if (envVal) {
      const ref = allocateLocalRef(tracker, varName, envVal)
      return `\${credential:${ref}}`
    }
    tracker.missingEnvVars.add(varName)
    return `\${env:${varName}}`
  })

  // Detect any remaining non-credential `${...}` placeholder (e.g. `${workspaceFolder}`)
  for (const m of out.matchAll(TEMPLATE_SUSPECT_RE)) {
    const token = m[0]
    if (!TEMPLATE_TOKEN_EXACT_RE.test(token) && !/^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(token)) {
      tracker.unsupportedTemplates.add(token)
    }
  }
  void fieldHint
  return out
}

function sanitizeUrlForMcp(rawUrl: string, tracker: SanitizeTracker): string {
  let work = resolveEnvTemplatesInString(rawUrl.trim(), 'URL', tracker)
  // Extract URL userinfo and sensitive query params without leaking plaintext secrets.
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
    return work
  }

  const restoreTokens = (s: string): string =>
    s.replace(/__DSH_TOK_(\d+)__/g, (_m, idxStr: string) => tokenMap[Number(idxStr)] ?? '')

  // Rebuild URL cleanly preserving template syntax unencoded.
  let userinfoPart = ''
  if (parsed.username || parsed.password) {
    const rawUser = decodeURIComponent(restoreTokens(parsed.username))
    const rawPass = decodeURIComponent(restoreTokens(parsed.password))
    if (rawPass && !TEMPLATE_TOKEN_EXACT_RE.test(rawPass)) {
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
    if (
      restoredVal.length > 0
      && !TEMPLATE_TOKEN_EXACT_RE.test(restoredVal)
      && (SENSITIVE_QUERY_PARAM_RE.test(k) || isLikelySecretValue(restoredVal))
    ) {
      const ref = allocateLocalRef(tracker, `Q_${k}`, restoredVal)
      queryParts.push(`${encodeURIComponent(k)}=\${credential:${ref}}`)
    } else {
      queryParts.push(`${encodeURIComponent(k)}=${restoredVal.includes('${credential:') ? restoredVal : encodeURIComponent(restoredVal)}`)
    }
  }

  const queryStr = queryParts.length > 0 ? `?${queryParts.join('&')}` : ''
  const hashStr = parsed.hash ? restoreTokens(parsed.hash) : ''
  const pathname = restoreTokens(parsed.pathname)
  work = `${parsed.protocol}//${userinfoPart}${parsed.host}${pathname}${queryStr}${hashStr}`
  return work
}

function sanitizeArgsForMcp(rawArgs: readonly string[], tracker: SanitizeTracker): string[] {
  const out: string[] = []
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = resolveEnvTemplatesInString(rawArgs[i]!, `ARG_${i}`, tracker)

    // Case 1: `--flag=value`
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0 && arg.startsWith('-')) {
      const flag = arg.slice(0, eqIdx)
      const val = arg.slice(eqIdx + 1)
      if (val.length > 0 && !TEMPLATE_TOKEN_EXACT_RE.test(val) && (SENSITIVE_ARG_FLAG_RE.test(flag) || isLikelySecretValue(val))) {
        const { prefix, secret } = extractBearerPrefix(val)
        const ref = allocateLocalRef(tracker, `ARG_${flag.replace(/^-+/, '')}`, secret)
        out.push(`${flag}=${prefix}\${credential:${ref}}`)
        continue
      }
    }

    // Case 2: Header arg like `Authorization: Bearer ...` or `X-API-Key: ...`
    const hdrMatch = /^([A-Za-z0-9-]+)\s*:\s*(.+)$/.exec(arg)
    if (hdrMatch && (SENSITIVE_KEY_RE.test(hdrMatch[1]!) || isLikelySecretValue(hdrMatch[2]!))) {
      const hdrName = hdrMatch[1]!
      const hdrVal = hdrMatch[2]!.trim()
      if (!TEMPLATE_TOKEN_EXACT_RE.test(hdrVal)) {
        const { prefix, secret } = extractBearerPrefix(hdrVal)
        const ref = allocateLocalRef(tracker, `ARG_${hdrName}`, secret)
        out.push(`${hdrName}: ${prefix}\${credential:${ref}}`)
        continue
      }
    }

    // Case 3: Previous arg was a sensitive flag (`--token`, `--api-key`, `-k`)
    if (i > 0 && SENSITIVE_ARG_FLAG_RE.test(rawArgs[i - 1]!) && !arg.startsWith('-') && !TEMPLATE_TOKEN_EXACT_RE.test(arg)) {
      const prevFlag = rawArgs[i - 1]!.replace(/^-+/, '')
      const { prefix, secret } = extractBearerPrefix(arg)
      const ref = allocateLocalRef(tracker, `ARG_${prevFlag}`, secret)
      out.push(`${prefix}\${credential:${ref}}`)
      continue
    }

    // Case 4: Standalone secret-like token prefix or high-entropy value
    if (!arg.startsWith('-') && isLikelySecretValue(arg)) {
      const { prefix, secret } = extractBearerPrefix(arg)
      const ref = allocateLocalRef(tracker, `ARG_${i}`, secret)
      out.push(`${prefix}\${credential:${ref}}`)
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
  for (const [k, rawV] of Object.entries(rawEnv)) {
    const resolved = resolveEnvTemplatesInString(rawV, k, tracker)
    if (
      resolved.length > 0
      && !resolved.includes('${credential:')
      && !resolved.includes('${env:')
      && (SENSITIVE_KEY_RE.test(k) || isLikelySecretValue(resolved))
    ) {
      const { prefix, secret } = extractBearerPrefix(resolved)
      const ref = allocateLocalRef(tracker, k, secret)
      out[k] = `${prefix}\${credential:${ref}}`
    } else {
      out[k] = resolved
    }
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
    for (const [k, rawV] of Object.entries(rawHeaders)) {
      const resolved = resolveEnvTemplatesInString(rawV, `HDR_${k}`, tracker)
      if (
        resolved.length > 0
        && !resolved.includes('${credential:')
        && !resolved.includes('${env:')
        && (SENSITIVE_KEY_RE.test(k) || isLikelySecretValue(resolved))
      ) {
        const { prefix, secret } = extractBearerPrefix(resolved)
        const ref = allocateLocalRef(tracker, `HDR_${k}`, secret)
        out[k] = `${prefix}\${credential:${ref}}`
      } else {
        out[k] = resolved
      }
    }
  }

  if (envHttpHeaders) {
    for (const [hdrName, envVarName] of Object.entries(envHttpHeaders)) {
      const envVal = getEnvCaseInsensitive(tracker.hostEnv, envVarName)
      if (envVal) {
        const ref = allocateLocalRef(tracker, envVarName, envVal)
        out[hdrName] = `\${credential:${ref}}`
      } else {
        tracker.missingEnvVars.add(envVarName)
        out[hdrName] = `\${env:${envVarName}}`
      }
    }
  }

  if (bearerTokenEnvVar && bearerTokenEnvVar.trim().length > 0) {
    const varName = bearerTokenEnvVar.trim()
    const envVal = getEnvCaseInsensitive(tracker.hostEnv, varName)
    if (envVal) {
      const ref = allocateLocalRef(tracker, varName, envVal)
      out['Authorization'] = `Bearer \${credential:${ref}}`
    } else {
      tracker.missingEnvVars.add(varName)
      out['Authorization'] = `Bearer \${env:${varName}}`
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

async function readExistingConfigFile(filePath: string): Promise<string | undefined> {
  try {
    const abs = resolve(filePath)
    const lst = await lstat(abs)
    if (lst.isSymbolicLink() || !lst.isFile()) return undefined
    const buf = await readFileBounded(abs, MAX_MCP_CONFIG_BYTES)
    return buf.toString('utf8')
  } catch {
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
    const homeDir = options.homeDir ?? homedir()
    const env = options.env ?? process.env
    const dshHome = options.dshHome ?? getEnvCaseInsensitive(env, 'DSH_HOME') ?? join(homeDir, '.dsh')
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

    const loadJsonConfig = async (
      source: McpSourceId,
      filePath: string,
      extractor: (parsed: Record<string, unknown>, realFile: string) => RawExternalMcpEntry[],
    ): Promise<void> => {
      let realFile: string
      try {
        realFile = await realpath(resolve(filePath))
      } catch {
        return
      }
      const key = `${source}:${normalizePathForCompare(realFile)}`
      if (seenConfigFiles.has(key)) return
      seenConfigFiles.add(key)

      const text = await readExistingConfigFile(realFile)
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
          message: `Failed to parse JSON/JSONC: ${err instanceof Error ? err.message : String(err)}`,
        })
      }
    }

    const loadTomlConfig = async (
      source: McpSourceId,
      filePath: string,
      extractor: (parsed: Record<string, unknown>, realFile: string) => RawExternalMcpEntry[],
    ): Promise<void> => {
      let realFile: string
      try {
        realFile = await realpath(resolve(filePath))
      } catch {
        return
      }
      const key = `${source}:${normalizePathForCompare(realFile)}`
      if (seenConfigFiles.has(key)) return
      seenConfigFiles.add(key)

      const text = await readExistingConfigFile(realFile)
      if (!text) return
      try {
        const parsed = parseTomlMcp(text)
        rawEntries.push(...extractor(parsed, realFile))
      } catch (err) {
        warnings.push({
          source,
          path: realFile,
          message: `Failed to parse TOML: ${err instanceof Error ? err.message : String(err)}`,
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

    const extractCodexToml = (parsed: Record<string, unknown>, realFile: string) =>
      parseGenericMcpServerMap('codex', realFile, parsed.mcp_servers)

    if (options.customDir) {
      const safeCustom = await assertSafeScanRoot(options.customDir)
      await loadJsonConfig('custom', join(safeCustom, '.claude.json'), (p, f) =>
        extractClaudeJson(p, f).map((e) => ({ ...e, source: 'custom' })),
      )
      await loadJsonConfig('custom', join(safeCustom, 'mcp.json'), extractPiStyleMcpJson('custom'))
      await loadJsonConfig('custom', join(safeCustom, 'mcp_config.json'), extractPiStyleMcpJson('custom'))
      await loadJsonConfig('custom', join(safeCustom, 'opencode.json'), (p, f) =>
        extractOpenCodeMcp(p, f).map((e) => ({ ...e, source: 'custom' })),
      )
      await loadJsonConfig('custom', join(safeCustom, 'opencode.jsonc'), (p, f) =>
        extractOpenCodeMcp(p, f).map((e) => ({ ...e, source: 'custom' })),
      )
      await loadTomlConfig('custom', join(safeCustom, 'config.toml'), (p, f) => [
        ...parseGenericMcpServerMap('custom', f, p.mcp_servers),
        ...parseGenericMcpServerMap('custom', f, p.mcp),
      ])
    } else {
      // 1. Claude Code
      await loadJsonConfig('claude-code', join(homeDir, '.claude.json'), extractClaudeJson)
      const claudeCfgDir = getEnvCaseInsensitive(env, 'CLAUDE_CONFIG_DIR')
      if (claudeCfgDir) {
        await loadJsonConfig('claude-code', join(claudeCfgDir, '.claude.json'), extractClaudeJson)
      }

      // 2. Codex
      const codexHome = getEnvCaseInsensitive(env, 'CODEX_HOME')
      if (codexHome) await loadTomlConfig('codex', join(codexHome, 'config.toml'), extractCodexToml)
      await loadTomlConfig('codex', join(homeDir, '.codex', 'config.toml'), extractCodexToml)

      // 3. Cursor
      await loadJsonConfig('cursor', join(homeDir, '.cursor', 'mcp.json'), extractPiStyleMcpJson('cursor'))

      // 4. OpenCode
      const ocDirs = [
        ...(getEnvCaseInsensitive(env, 'OPENCODE_CONFIG_DIR') ? [getEnvCaseInsensitive(env, 'OPENCODE_CONFIG_DIR')!] : []),
        ...(getEnvCaseInsensitive(env, 'XDG_CONFIG_HOME') ? [join(getEnvCaseInsensitive(env, 'XDG_CONFIG_HOME')!, 'opencode')] : []),
        join(homeDir, '.config', 'opencode'),
      ]
      for (const dir of ocDirs) {
        await loadJsonConfig('opencode', join(dir, 'opencode.json'), extractOpenCodeMcp)
        await loadJsonConfig('opencode', join(dir, 'opencode.jsonc'), extractOpenCodeMcp)
        await loadTomlConfig('opencode', join(dir, 'config.toml'), extractOpenCodeMcp)
      }

      // 5. Pi
      const piAgentDir = getEnvCaseInsensitive(env, 'PI_CODING_AGENT_DIR')
      if (piAgentDir) await loadJsonConfig('pi', join(piAgentDir, 'mcp.json'), extractPiStyleMcpJson('pi'))
      await loadJsonConfig('pi', join(homeDir, '.pi', 'agent', 'mcp.json'), extractPiStyleMcpJson('pi'))

      // 6. Pi Desktop
      const piDesktopDirs = [
        join(homeDir, '.pi', 'desktop'),
        join(homeDir, 'Library', 'Application Support', 'pi-desktop'),
        join(homeDir, 'Library', 'Application Support', 'PI-Desktop'),
        ...(getEnvCaseInsensitive(env, 'APPDATA') ? [join(getEnvCaseInsensitive(env, 'APPDATA')!, 'pi-desktop')] : []),
        ...(getEnvCaseInsensitive(env, 'LOCALAPPDATA') ? [join(getEnvCaseInsensitive(env, 'LOCALAPPDATA')!, 'pi-desktop')] : []),
      ]
      for (const d of piDesktopDirs) {
        await loadJsonConfig('pi-desktop', join(d, 'mcp.json'), extractPiStyleMcpJson('pi-desktop'))
      }

      // 7. OMP
      const ompAgentDir = getEnvCaseInsensitive(env, 'OMP_AGENT_DIR')
      if (ompAgentDir) await loadJsonConfig('omp', join(ompAgentDir, 'mcp.json'), extractPiStyleMcpJson('omp'))
      const ompCfgDir = getEnvCaseInsensitive(env, 'OMP_CONFIG_DIR')
      if (ompCfgDir) await loadJsonConfig('omp', join(ompCfgDir, 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
      await loadJsonConfig('omp', join(homeDir, '.omp', 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
      for (const profDir of await listOmpProfileDirs(join(homeDir, '.omp'))) {
        await loadJsonConfig('omp', join(profDir, 'agent', 'mcp.json'), extractPiStyleMcpJson('omp'))
      }

      // 8. Antigravity
      await loadJsonConfig('antigravity', join(homeDir, '.gemini', 'config', 'mcp_config.json'), extractPiStyleMcpJson('antigravity'))
      await loadJsonConfig('antigravity', join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), extractPiStyleMcpJson('antigravity'))

      // Also check enabled L3 saved directories for MCP config files
      const saved = await loadSavedDirs(dshHome)
      const enabledSaved = await dedupExistingRealDirs(saved.dirs.filter((d) => d.enabled).map((d) => d.path))
      for (const sd of enabledSaved) {
        await loadJsonConfig('custom', join(sd, 'mcp.json'), extractPiStyleMcpJson('custom'))
        await loadJsonConfig('custom', join(sd, 'mcp_config.json'), extractPiStyleMcpJson('custom'))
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
      }

      let preview: ScannedMcpItem['preview']
      let configInvalid = false

      if (raw.transport === 'stdio') {
        const command = raw.command ? resolveEnvTemplatesInString(raw.command, 'CMD', tracker) : ''
        const args = raw.args ? sanitizeArgsForMcp(raw.args, tracker) : []
        const sanitizedEnv = sanitizeEnvForMcp(raw.env, tracker)
        const cwd = raw.cwd ? resolveEnvTemplatesInString(raw.cwd, 'CWD', tracker) : ''
        if (!command) configInvalid = true
        preview = {
          command,
          args,
          env: sanitizedEnv,
          ...(cwd ? { cwd } : {}),
        }
      } else {
        const url = raw.url ? sanitizeUrlForMcp(raw.url, tracker) : ''
        const headers = sanitizeHeadersForMcp(raw.headers, raw.envHttpHeaders, raw.bearerTokenEnvVar, tracker)
        if (!url || !validateHttpUrlWithTemplates(url)) configInvalid = true
        preview = {
          url,
          headers,
        }
      }

      const missingEnvVars = [...tracker.missingEnvVars].sort()
      const unsupportedTemplates = [...tracker.unsupportedTemplates].sort()
      const legacySse = raw.transport === 'sse'

      let status: ScannedMcpItem['status'] = 'new'
      let blockedReason: ScannedMcpItem['blockedReason']
      if (missingEnvVars.length > 0) {
        status = 'blocked'
        blockedReason = 'missing_env_var'
      } else if (unsupportedTemplates.length > 0) {
        status = 'blocked'
        blockedReason = 'unsupported_template'
      } else if (configInvalid) {
        status = 'blocked'
        blockedReason = 'invalid_config'
      } else if (reservedNames.has(targetName)) {
        status = 'reserved'
      } else if (configuredNames.has(targetName)) {
        status = 'conflict'
      }

      // User-approved policy:
      // - stdio MCP defaults to `enabled: false`
      // - legacy SSE defaults to UNCHECKED (`defaultSelected: false`) and `enabled: false`
      // - streamable-http defaults to `!sourceDisabled`
      const defaultEnabled = raw.transport === 'stdio' || legacySse ? false : !raw.sourceDisabled
      const defaultSelected = !legacySse && status === 'new' && !raw.sourceDisabled

      itemsMap.set(itemId, {
        itemId,
        source: raw.source,
        sourceFile: raw.sourceFile,
        rawName: raw.rawName,
        targetName,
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
        preview,
        secretsByRef: tracker.secretsByRef,
      })
    }

    const scanId = randomUUID()
    this.scans.set(scanId, {
      createdAt: Date.now(),
      dshHome: resolve(dshHome),
      items: itemsMap,
    })

    // Strictly strip `secretsByRef` from public scan response (ZERO plaintext secrets to frontend!).
    const publicItems: ScannedMcpItem[] = [...itemsMap.values()]
      .map(({ secretsByRef: _secrets, ...pub }) => pub)
      .sort((a, b) => a.targetName.localeCompare(b.targetName) || a.source.localeCompare(b.source))

    return { scanId, items: publicItems, warnings }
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
      const results: McpImportItemResult[] = []
      let imported = 0
      let overwritten = 0
      let renamed = 0
      let skipped = 0
      let failed = 0

      // Plan every selected item against current settings + reserved plugin names.
      const initialSnap = readMcpSettingsSnapshot(settings)
      const reservedNames = getPluginReservedNames(mcpManager, initialSnap.servers)

      interface PlannedServerWrite {
        readonly sel: McpImportSelection
        readonly candidate: InternalMcpCandidate
        readonly finalName: string
        readonly effectiveTransport: 'stdio' | 'streamable-http'
        readonly enabled: boolean
        readonly action: 'imported' | 'overwritten' | 'renamed'
        readonly baseEntry: Record<string, unknown>
      }

      const plannedWrites: PlannedServerWrite[] = []
      const takenNames = new Set<string>([...Object.keys(initialSnap.servers), ...reservedNames])

      for (const sel of options.selections) {
        const candidate = cached.items.get(sel.itemId)
        if (!candidate) {
          results.push({
            itemId: sel.itemId,
            source: 'custom',
            targetName: '',
            transport: 'stdio',
            enabled: false,
            action: 'failed',
            createdCredentials: [],
            error: 'Unknown MCP itemId in scan session',
          })
          failed += 1
          continue
        }

        if (candidate.status === 'blocked') {
          results.push({
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: candidate.targetName,
            transport: candidate.transport === 'stdio' ? 'stdio' : 'streamable-http',
            enabled: false,
            action: 'failed',
            createdCredentials: [],
            error: `Blocked: ${candidate.blockedReason ?? 'invalid'}`,
          })
          failed += 1
          continue
        }

        // Legacy SSE policy: must be explicitly opted in as Streamable HTTP
        if (candidate.legacySse && sel.allowLegacySseAsHttp !== true) {
          results.push({
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: candidate.targetName,
            transport: 'streamable-http',
            enabled: false,
            action: 'skipped',
            createdCredentials: [],
            error: 'Legacy SSE is not natively supported by DSH; opt in to try Streamable HTTP',
          })
          skipped += 1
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

        let finalName = requestedName
        let action: 'imported' | 'overwritten' | 'renamed' = 'imported'

        const isReserved = reservedNames.has(finalName)
        const isExisting = Object.hasOwn(initialSnap.servers, finalName) || takenNames.has(finalName)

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
              results.push({
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: requestedName,
                transport: effectiveTransport,
                enabled,
                action: 'failed',
                createdCredentials: [],
                error: `Unable to allocate unique name for reserved server ${requestedName}`,
              })
              failed += 1
              continue
            }
            finalName = altFound
            action = 'renamed'
          } else if (conflictAction === 'overwrite') {
            results.push({
              itemId: candidate.itemId,
              source: candidate.source,
              targetName: requestedName,
              transport: effectiveTransport,
              enabled,
              action: 'failed',
              createdCredentials: [],
              error: `Server "${requestedName}" is reserved by a plugin and cannot be overwritten; use rename instead`,
            })
            failed += 1
            continue
          } else {
            results.push({
              itemId: candidate.itemId,
              source: candidate.source,
              targetName: requestedName,
              transport: effectiveTransport,
              enabled,
              action: 'skipped',
              createdCredentials: [],
            })
            skipped += 1
            continue
          }
        } else if (isExisting) {
          if (conflictAction === 'skip') {
            results.push({
              itemId: candidate.itemId,
              source: candidate.source,
              targetName: requestedName,
              transport: effectiveTransport,
              enabled,
              action: 'skipped',
              createdCredentials: [],
            })
            skipped += 1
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
              results.push({
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: requestedName,
                transport: effectiveTransport,
                enabled,
                action: 'failed',
                createdCredentials: [],
                error: `Unable to allocate unique name for ${requestedName}`,
              })
              failed += 1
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
          results.push({
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: finalName,
            transport: effectiveTransport,
            enabled,
            action: 'failed',
            createdCredentials: [],
            error: err instanceof Error ? err.message : String(err),
          })
          failed += 1
          continue
        }

        takenNames.add(finalName)
        plannedWrites.push({
          sel,
          candidate,
          finalName,
          effectiveTransport,
          enabled,
          action,
          baseEntry,
        })
      }

      if (plannedWrites.length === 0) {
        return {
          results,
          summary: { imported, overwritten, renamed, skipped, failed },
        }
      }

      // Check credential service availability if any planned item needs secrets stored.
      const needsCredentials = plannedWrites.some((w) => Object.keys(w.candidate.secretsByRef).length > 0)
      if (needsCredentials && !credentials) {
        for (const w of plannedWrites) {
          results.push({
            itemId: w.candidate.itemId,
            source: w.candidate.source,
            targetName: w.finalName,
            transport: w.effectiveTransport,
            enabled: w.enabled,
            action: 'failed',
            createdCredentials: [],
            error: 'DSH credentials service unavailable; cannot store MCP secrets safely',
          })
          failed += 1
        }
        return {
          results,
          summary: { imported, overwritten, renamed, skipped, failed },
        }
      }

      // Step 1: Allocate non-colliding credential refs & persist credentials, recording `createdRefs` for rollback.
      const createdRefs: string[] = []
      const createdByItem = new Map<string, string[]>()
      const finalEntriesByName = new Map<string, Record<string, unknown>>()

      try {
        const allocatedInBatch = new Set<string>()
        for (const w of plannedWrites) {
          const refRemap = new Map<string, string>()
          const itemCreated: string[] = []

          for (const [proposedRef, secretValue] of Object.entries(w.candidate.secretsByRef)) {
            let chosenRef = proposedRef
            if (credentials && typeof credentials.describe === 'function') {
              let suffix = 1
              while (true) {
                const candidateRef = suffix === 1 ? proposedRef : `${proposedRef}_${suffix}`
                if (!allocatedInBatch.has(candidateRef)) {
                  const desc = await credentials.describe(candidateRef).catch(() => ({ configured: false }))
                  if (!desc?.configured) {
                    chosenRef = candidateRef
                    break
                  }
                }
                suffix += 1
                if (suffix > 99) {
                  throw new Error(`Could not allocate non-colliding credential reference for ${proposedRef}`)
                }
              }
            }
            if (!CREDENTIAL_REF_RE.test(chosenRef)) {
              throw new Error(`Invalid credential reference name: ${chosenRef}`)
            }
            if (chosenRef !== proposedRef) {
              refRemap.set(proposedRef, chosenRef)
            }
            allocatedInBatch.add(chosenRef)
            await credentials!.set(chosenRef, secretValue)
            createdRefs.push(chosenRef)
            itemCreated.push(chosenRef)
          }

          const finalEntry = replaceCredentialRefsInEntry(w.baseEntry, refRemap)
          validateDshServerEntry(w.finalName, finalEntry)
          finalEntriesByName.set(w.finalName, finalEntry)
          createdByItem.set(w.candidate.itemId, itemCreated)
        }

        // Step 2: Persist merged servers into `mcp-manager` settings with up to 2 conflict retries.
        let lastErr: unknown
        let committed = false
        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const snap = readMcpSettingsSnapshot(settings)
          const liveReserved = getPluginReservedNames(mcpManager, snap.servers)
          for (const name of finalEntriesByName.keys()) {
            if (liveReserved.has(name)) {
              throw new Error(`Server "${name}" became reserved by a plugin during import`)
            }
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
        if (credentials) {
          for (const ref of createdRefs) {
            try {
              await credentials.unset(ref)
            } catch {
              // Best-effort rollback for remaining refs
            }
          }
        }
        const msg = err instanceof Error ? err.message : String(err)
        for (const w of plannedWrites) {
          results.push({
            itemId: w.candidate.itemId,
            source: w.candidate.source,
            targetName: w.finalName,
            transport: w.effectiveTransport,
            enabled: w.enabled,
            action: 'failed',
            createdCredentials: [],
            error: msg,
          })
          failed += 1
        }
        return {
          results,
          summary: { imported, overwritten, renamed, skipped, failed },
        }
      }

      for (const w of plannedWrites) {
        results.push({
          itemId: w.candidate.itemId,
          source: w.candidate.source,
          targetName: w.finalName,
          transport: w.effectiveTransport,
          enabled: w.enabled,
          action: w.action,
          createdCredentials: createdByItem.get(w.candidate.itemId) ?? [],
        })
        if (w.action === 'imported') imported += 1
        else if (w.action === 'overwritten') overwritten += 1
        else renamed += 1
      }

      return {
        results,
        summary: { imported, overwritten, renamed, skipped, failed },
      }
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

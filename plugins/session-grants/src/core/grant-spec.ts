/**
 * Structured Grant Key specification, provider identity registry, and safe
 * public DTO projections for `@dsh-sora/dsh-session-grants`.
 *
 * Strictly host-only:
 * - Provider identities (`ctx.fs`, `ctx.shell`) are mapped by object reference
 *   in a private `WeakMap<object, string>` so swapping providers never collides.
 * - Grant keys use injective JSON tuple encoding (zero delimiter collisions).
 * - Public previews and HTTP DTOs NEVER include raw command arguments, file
 *   contents, credentials, or internal grant keys.
 *
 * @module @dsh-sora/dsh-session-grants/grant-spec
 */

import { randomUUID } from 'node:crypto'

export type GrantKind = 'edit' | 'exec'
export type GrantSource = 'pre-execute' | 'sandbox-escalation'
export type SupportedGrantToolName = 'write' | 'edit' | 'bash' | 'pwsh'
export type SandboxModeName = 'read-only' | 'workspace-write' | 'danger-full-access'

export const SUPPORTED_GRANT_TOOLS: ReadonlySet<string> = new Set<SupportedGrantToolName>([
  'write',
  'edit',
  'bash',
  'pwsh',
])

export const SESSION_GRANTS_CHANGED_EVENT = 'dsh-sora/session-grants-changed'

export interface GrantPreviewDto {
  readonly kind: GrantKind
  readonly source: GrantSource
  readonly toolName: SupportedGrantToolName
  readonly scopeLabel: string
  readonly effectiveMode: string
  readonly requestedMode: string
}

export interface PinnedDirIdentity {
  readonly parentDir: string
  readonly leafName: string
  readonly targetKey: string
  readonly displayPath: string
  readonly dirDev: bigint
  readonly dirIno: bigint
  readonly platform: NodeJS.Platform
}

export interface GrantKeySpec {
  readonly kind: GrantKind
  readonly source: GrantSource
  readonly toolName: SupportedGrantToolName
  readonly providerIdentity: object
  readonly agentIdentity?: object
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly workspaceKey: string
  readonly cwdKey: string
  readonly network: false
  readonly scopeKey: string
  readonly programKey?: string
}

export interface GrantCandidate {
  readonly keySpec: GrantKeySpec
  readonly grantKey: string
  readonly scopeLabel: string
  readonly preview: GrantPreviewDto
  readonly pinnedDir?: PinnedDirIdentity
  readonly commandFamily?: string
  readonly dshEnvFingerprint?: string
}

export interface PublicGrantRecordDto {
  readonly grantId: string
  readonly kind: GrantKind
  readonly source: GrantSource
  readonly toolName: SupportedGrantToolName
  readonly scopeLabel: string
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly createdAt: number
}

export interface GrantRecord {
  readonly grantId: string
  readonly grantKey: string
  readonly kind: GrantKind
  readonly source: GrantSource
  readonly toolName: SupportedGrantToolName
  readonly providerIdentityId: string
  readonly agentIdentityId: string
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly workspaceKey: string
  readonly cwdKey: string
  readonly network: false
  readonly scopeKey: string
  readonly programKey: string
  readonly scopeLabel: string
  readonly createdAt: number
  readonly pinnedDirDev?: bigint
  readonly pinnedDirIno?: bigint
}

export interface SessionGrantsChangedPayload {
  readonly sessionId: string
  readonly instanceId: string
  readonly epoch: number
  readonly revision: number
}

const providerIds = new WeakMap<object, string>()
let providerCounter = 0

const agentIds = new WeakMap<object, string>()
let agentCounter = 0

/**
 * Resolve a process-private opaque identity token for a live provider object
 * (`ctx.fs` or `ctx.shell`). Distinct instances never share an identity token.
 */
export function getProviderIdentityId(provider: object): string {
  if ((typeof provider !== 'object' && typeof provider !== 'function') || provider === null) {
    throw new TypeError('session-grants: providerIdentity must be a non-null object')
  }
  let id = providerIds.get(provider)
  if (id === undefined) {
    providerCounter += 1
    id = `prov:${providerCounter}:${randomUUID()}`
    providerIds.set(provider, id)
  }
  return id
}

/**
 * Resolve a process-private opaque identity token for a live Agent instance.
 * Ensures a main Agent and a subagent sharing the same Session object NEVER
 * cross-reuse each other's session grants (B3).
 */
export function getAgentIdentityId(agent: object): string {
  if ((typeof agent !== 'object' && typeof agent !== 'function') || agent === null) {
    throw new TypeError('session-grants: agentIdentity must be a non-null object')
  }
  let id = agentIds.get(agent)
  if (id === undefined) {
    agentCounter += 1
    id = `agent:${agentCounter}:${randomUUID()}`
    agentIds.set(agent, id)
  }
  return id
}

function assertNonEmptyField(label: string, value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new TypeError(`session-grants: invalid grant key field "${label}"`)
  }
  return value
}

/**
 * Injective structured key encoding preventing delimiter/concatenation collisions.
 */
export function encodeGrantKey(spec: GrantKeySpec): {
  readonly grantKey: string
  readonly providerIdentityId: string
  readonly agentIdentityId: string
} {
  if (spec.kind !== 'edit' && spec.kind !== 'exec') {
    throw new TypeError(`session-grants: unsupported grant kind ${String(spec.kind)}`)
  }
  if (spec.source !== 'pre-execute' && spec.source !== 'sandbox-escalation') {
    throw new TypeError(`session-grants: unsupported grant source ${String(spec.source)}`)
  }
  if (!SUPPORTED_GRANT_TOOLS.has(spec.toolName)) {
    throw new TypeError(`session-grants: unsupported grant tool ${String(spec.toolName)}`)
  }
  if (spec.network !== false) {
    throw new TypeError('session-grants: v1 grants strictly forbid network-scoped reuse')
  }
  const providerIdentityId = getProviderIdentityId(spec.providerIdentity)
  const agentIdentityId = spec.agentIdentity !== undefined
    ? getAgentIdentityId(spec.agentIdentity)
    : 'agent:unbound'
  const tuple = [
    'dsh-sora:grant:v1',
    spec.kind,
    spec.source,
    spec.toolName,
    providerIdentityId,
    agentIdentityId,
    assertNonEmptyField('effectiveMode', spec.effectiveMode),
    assertNonEmptyField('requestedMode', spec.requestedMode),
    typeof spec.workspaceKey === 'string' && !spec.workspaceKey.includes('\0') ? spec.workspaceKey : '',
    assertNonEmptyField('cwdKey', spec.cwdKey),
    false,
    assertNonEmptyField('scopeKey', spec.scopeKey),
    typeof spec.programKey === 'string' && !spec.programKey.includes('\0') ? spec.programKey : '',
  ]
  return {
    grantKey: JSON.stringify(tuple),
    providerIdentityId,
    agentIdentityId,
  }
}

export function buildGrantCandidate(params: {
  readonly keySpec: GrantKeySpec
  readonly scopeLabel: string
  readonly pinnedDir?: PinnedDirIdentity
  readonly commandFamily?: string
  readonly dshEnvFingerprint?: string
}): GrantCandidate {
  const { grantKey } = encodeGrantKey(params.keySpec)
  const preview: GrantPreviewDto = {
    kind: params.keySpec.kind,
    source: params.keySpec.source,
    toolName: params.keySpec.toolName,
    scopeLabel: params.scopeLabel,
    effectiveMode: params.keySpec.effectiveMode,
    requestedMode: params.keySpec.requestedMode,
  }
  return {
    keySpec: params.keySpec,
    grantKey,
    scopeLabel: params.scopeLabel,
    preview,
    ...(params.pinnedDir !== undefined ? { pinnedDir: params.pinnedDir } : {}),
    ...(params.commandFamily !== undefined ? { commandFamily: params.commandFamily } : {}),
    ...(params.dshEnvFingerprint !== undefined ? { dshEnvFingerprint: params.dshEnvFingerprint } : {}),
  }
}

export function toPublicGrantDto(record: GrantRecord): PublicGrantRecordDto {
  return {
    grantId: record.grantId,
    kind: record.kind,
    source: record.source,
    toolName: record.toolName,
    scopeLabel: record.scopeLabel,
    effectiveMode: record.effectiveMode,
    requestedMode: record.requestedMode,
    createdAt: record.createdAt,
  }
}

/**
 * Validate strictly that an incoming untrusted Web approval result is the
 * exact extended payload `{ decision: "allow_session" }` with zero extra keys
 * and a plain object prototype.
 */
export function isAllowSessionWirePayload(value: unknown): value is { readonly decision: 'allow_session' } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== 1 || keys[0] !== 'decision') return false
  const desc = Object.getOwnPropertyDescriptor(value, 'decision')
  if (!desc || desc.enumerable !== true || 'get' in desc || 'set' in desc) return false
  return desc.value === 'allow_session'
}

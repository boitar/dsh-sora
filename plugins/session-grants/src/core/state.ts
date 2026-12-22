/**
 * Pure in-memory session-grants state machine, lifecycle invalidation,
 * synchronous 10-point commit verification, and execution-time re-check engine.
 *
 * Security invariants (RFC §1, §2, §3, §5):
 * - Primary store is `WeakMap<Session, SessionGrantState>` — ZERO disk files,
 *   ZERO V4 session log recovery, ZERO TTL timer resurrection.
 * - Approval context is stored ONLY in `WeakMap<ApprovalRequest, TrustedApprovalContext>` —
 *   NEVER attaches Symbols, non-enumerable properties, Session, Agent, or functions
 *   onto request objects (respecting `dsh-api-gateway` `projectRemoteEventRequest`).
 * - Archive race safety: synchronously checks `ctx.workspaceRegistry.archivedSessionIds`
 *   at every hit, commit, execution recheck, and HTTP call (fail-closed when missing/throwing).
 * - All 10 late-approval commit conditions execute synchronously with ZERO `await`
 *   between final check and `state.grants.set(...)`.
 *
 * @module @dsh-sora/dsh-session-grants/state
 */

import { randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { isAbsolute, posix, win32 } from 'node:path'
import { promisify } from 'node:util'

const realpathNative = promisify(fsRealpath.native)
import {
  buildGrantCandidate,
  encodeGrantKey,
  getAgentIdentityId,
  isAllowSessionWirePayload,
  SESSION_GRANTS_CHANGED_EVENT,
  toPublicGrantDto,
  type GrantCandidate,
  type GrantPreviewDto,
  type GrantRecord,
  type GrantSource,
  type PinnedDirIdentity,
  type PublicGrantRecordDto,
  type SessionGrantsChangedPayload,
  type SupportedGrantToolName,
} from './grant-spec.ts'
import {
  normalizeCanonicalDirKey,
  resolveDirectParentScope,
  verifyPinnedDirTarget,
  type FsContainmentProviderLike,
  type ResolvedFsTargetLike,
} from './fs-scope.ts'
import {
  fingerprintShellEnv,
  isSafeShellEnvForGrant,
  parseSafeShellCommand,
  type ShellDialect,
} from './shell-scope.ts'

export interface SessionLike {
  readonly id: string
  readonly header?: {
    readonly cwd?: string
  }
}

export interface AgentLike {
  readonly id: string
  readonly session: SessionLike
}

export interface ToolExecutionLike {
  readonly callId: string
  readonly rootCallId?: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: AgentLike
  readonly parent?: unknown
  readonly signal?: AbortSignal
}

export interface ApprovalRequestLike {
  readonly agent: AgentLike
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: unknown
  readonly signal?: AbortSignal
  canAllowSession?: boolean
  grantPreview?: GrantPreviewDto
}

export interface SessionGrantState {
  readonly instanceId: string
  epoch: number
  revision: number
  disposed: boolean
  readonly grants: Map<string, GrantRecord>
  readonly byGrantId: Map<string, string>
}

export interface PreResolveFsResult {
  readonly kind: 'edit'
  readonly toolName: 'write' | 'edit'
  readonly providerIdentity: object
  readonly fsProvider?: FsContainmentProviderLike
  readonly target: ResolvedFsTargetLike
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly workspaceKey: string
  readonly cwdKey: string
  readonly platform?: NodeJS.Platform
  readonly rootfsHelperBin?: string
}

export interface PreResolveShellResult {
  readonly kind: 'exec'
  readonly toolName: 'bash' | 'pwsh'
  readonly providerIdentity: object
  readonly command: string
  readonly cwd: string
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly workspaceKey: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly dshEnv?: Readonly<Record<string, string | undefined>>
  readonly runInBackground?: boolean
  readonly networkAllowed?: boolean
  readonly programHint?: string
  readonly platform?: NodeJS.Platform
}

export type TrustedToolPreResolveResult = PreResolveFsResult | PreResolveShellResult | null

export interface TrustedToolMeta {
  readonly kind: 'edit' | 'exec'
  readonly toolName: SupportedGrantToolName
  readonly preResolve: (
    exec: ToolExecutionLike,
    options: {
      readonly source: GrantSource
      readonly effectiveMode?: string
      readonly requestedMode?: string
      readonly preResolvedTarget?: ResolvedFsTargetLike
      readonly preResolvedCwd?: string
    },
  ) => Promise<TrustedToolPreResolveResult> | TrustedToolPreResolveResult
}

interface PendingApprovalState {
  readonly requestId: string
  readonly session: SessionLike
  commitSessionGrantIntent: boolean
  consumed: boolean
  aborted: boolean
  abortCleanup?: () => void
}

interface TrustedApprovalContext {
  readonly source: GrantSource
  readonly session: SessionLike
  readonly agent: AgentLike
  readonly state: SessionGrantState
  readonly instanceId: string
  readonly epoch: number
  readonly effectivePreset: string
  readonly effectiveSandboxMode: string
  readonly effectiveApprovalPolicy: string
  readonly exec: ToolExecutionLike
  readonly tool: object
  readonly toolMeta: TrustedToolMeta
  readonly argumentsRef: unknown
  readonly candidate: GrantCandidate | null
  readonly fsProvider?: FsContainmentProviderLike
  autoPrecheckPassed: boolean
  matchedGrant: GrantRecord | null
  pending: PendingApprovalState | null
}

export interface ExecutionGrantBinding {
  readonly source: GrantSource
  readonly usedGrant: boolean
  readonly grantId: string
  readonly grantKey: string
  readonly session: SessionLike
  readonly agent: AgentLike
  readonly state: SessionGrantState
  readonly instanceId: string
  readonly epoch: number
  readonly effectivePreset: string
  readonly effectiveSandboxMode: string
  readonly effectiveApprovalPolicy: string
  readonly tool: object
  readonly toolMeta: TrustedToolMeta
  readonly argumentsRef: unknown
  readonly candidate: GrantCandidate
  readonly fsProvider?: FsContainmentProviderLike
}

export interface SessionGrantsHostEnv {
  readonly getService: (name: string) => unknown
  readonly emitChanged?: (payload: SessionGrantsChangedPayload) => void
  readonly autoPresetName?: string
  readonly rootfsHelperBin?: string
}

interface PermissionPresetsServiceLike {
  current?(session: SessionLike): string
}

interface SandboxPolicyServiceLike {
  readonly defaultMode?: string
  resolve?(opts?: { readonly session?: SessionLike }): {
    readonly mode: string
    readonly workspaceRoot?: string
  }
}

interface ApprovalServiceLike {
  effectivePolicy?(session: SessionLike): string
}

interface SessionsServiceLike {
  get?(id: string): SessionLike | undefined
}

interface AgentsServiceLike {
  get?(id: string): AgentLike | undefined
}

interface WorkspaceRegistryServiceLike {
  readonly archivedSessionIds?: readonly string[]
}

export interface SessionGrantsSnapshot {
  readonly sessionId: string
  readonly instanceId: string
  readonly epoch: number
  readonly revision: number
  readonly preset: string
  readonly sandboxMode: string
  readonly grants: readonly PublicGrantRecordDto[]
}

export type CasMutationOutcome =
  | { readonly ok: true; readonly snapshot: SessionGrantsSnapshot; readonly clearedCount?: number }
  | { readonly ok: false; readonly status: 404 | 409 | 503; readonly error: string; readonly instanceId?: string; readonly epoch?: number; readonly revision?: number }

export const DEFAULT_AUTO_PRESET_NAME = 'sandboxed-auto'

export class SessionGrantEngine {
  private readonly env: SessionGrantsHostEnv
  private readonly sessionStates = new WeakMap<object, SessionGrantState>()
  private readonly trustedTools = new WeakMap<object, TrustedToolMeta>()
  private readonly approvalContexts = new WeakMap<object, TrustedApprovalContext>()
  private readonly executionBindings = new WeakMap<object, ExecutionGrantBinding>()
  private readonly requestBindings = new WeakMap<object, ExecutionGrantBinding>()
  private disposed = false

  constructor(env: SessionGrantsHostEnv) {
    this.env = env
  }

  /**
   * Register a native `defineTool()` return object as eligible for session grants.
   * Rejects non-objects or unsupported tool names. Returns an unregister disposer.
   */
  registerTrustedTool(toolDef: object, meta: TrustedToolMeta): () => void {
    if (typeof toolDef !== 'object' || toolDef === null) {
      throw new TypeError('session-grants: trusted tool definition must be an object')
    }
    this.trustedTools.set(toolDef, meta)
    return () => {
      if (this.trustedTools.get(toolDef) === meta) {
        this.trustedTools.delete(toolDef)
      }
    }
  }

  isTrustedTool(toolDef: unknown): boolean {
    return typeof toolDef === 'object' && toolDef !== null && this.trustedTools.has(toolDef)
  }

  dispose(): void {
    this.disposed = true
  }

  getOrCreateState(session: SessionLike): SessionGrantState {
    let state = this.sessionStates.get(session)
    if (state === undefined) {
      state = {
        instanceId: randomUUID(),
        epoch: 1,
        revision: 0,
        disposed: false,
        grants: new Map(),
        byGrantId: new Map(),
      }
      this.sessionStates.set(session, state)
    }
    return state
  }

  getExistingState(session: SessionLike): SessionGrantState | undefined {
    return this.sessionStates.get(session)
  }

  /**
   * Synchronously check `ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)`.
   * Fail-closed: if `workspaceRegistry` is missing, not ready, throws, or returns a
   * non-array `archivedSessionIds`, returns `{ ready: false, archived: true }`.
   */
  checkArchiveStatusSync(sessionId: string): { readonly ready: boolean; readonly archived: boolean } {
    if (this.disposed) return { ready: false, archived: true }
    let registry: WorkspaceRegistryServiceLike | undefined
    try {
      registry = this.env.getService('workspaceRegistry') as WorkspaceRegistryServiceLike | undefined
    } catch {
      return { ready: false, archived: true }
    }
    if (!registry || typeof registry !== 'object') {
      return { ready: false, archived: true }
    }
    try {
      const archivedIds = registry.archivedSessionIds
      if (!Array.isArray(archivedIds)) {
        return { ready: false, archived: true }
      }
      return { ready: true, archived: archivedIds.includes(sessionId) }
    } catch {
      return { ready: false, archived: true }
    }
  }

  private resolveLiveSession(sessionId: string): {
    readonly ready: boolean
    readonly session: SessionLike | undefined
  } {
    if (this.disposed) return { ready: false, session: undefined }
    let sessions: SessionsServiceLike | undefined
    try {
      sessions = this.env.getService('sessions') as SessionsServiceLike | undefined
    } catch {
      return { ready: false, session: undefined }
    }
    if (!sessions || typeof sessions.get !== 'function') {
      return { ready: false, session: undefined }
    }
    try {
      return { ready: true, session: sessions.get(sessionId) }
    } catch {
      return { ready: false, session: undefined }
    }
  }

  private verifyLiveAgent(agent: AgentLike, session: SessionLike): boolean {
    if (!agent || agent.session !== session) return false
    let agents: AgentsServiceLike | undefined
    try {
      agents = this.env.getService('agents') as AgentsServiceLike | undefined
    } catch {
      return false
    }
    if (agents !== undefined && typeof agents.get === 'function') {
      try {
        if (agents.get(agent.id) !== agent) return false
      } catch {
        return false
      }
    }
    return true
  }

  readEffectivePermissionSnapshot(session: SessionLike): {
    readonly preset: string
    readonly sandboxMode: string
    readonly approvalPolicy: string
  } {
    let preset = 'custom'
    let sandboxMode = 'unknown'
    let approvalPolicy = 'ask'

    try {
      const presetsSvc = this.env.getService('permissionPresets') as PermissionPresetsServiceLike | undefined
      if (presetsSvc && typeof presetsSvc.current === 'function') {
        const current = presetsSvc.current(session)
        if (typeof current === 'string' && current.length > 0) preset = current
      }
    } catch {
      preset = 'unknown'
    }

    try {
      const sandboxSvc = this.env.getService('sandboxPolicy') as SandboxPolicyServiceLike | undefined
      if (sandboxSvc && typeof sandboxSvc.resolve === 'function') {
        const resolved = sandboxSvc.resolve({ session })
        if (resolved && typeof resolved.mode === 'string' && resolved.mode.length > 0) {
          sandboxMode = resolved.mode
        }
      } else if (sandboxSvc && typeof sandboxSvc.defaultMode === 'string') {
        sandboxMode = sandboxSvc.defaultMode
      }
    } catch {
      sandboxMode = 'unknown'
    }

    try {
      const approvalSvc = this.env.getService('approval') as ApprovalServiceLike | undefined
      if (approvalSvc && typeof approvalSvc.effectivePolicy === 'function') {
        const policy = approvalSvc.effectivePolicy(session)
        if (typeof policy === 'string' && policy.length > 0) approvalPolicy = policy
      }
    } catch {
      approvalPolicy = 'unknown'
    }

    return { preset, sandboxMode, approvalPolicy }
  }

  /**
   * R1 Fast-Path: returns true if the session is currently running in full-access
   * (`danger-full-access`) or non-interactive `never` approval policy.
   */
  isFullAccessOrNever(session: SessionLike): boolean {
    const snap = this.readEffectivePermissionSnapshot(session)
    return snap.sandboxMode === 'danger-full-access'
      || snap.preset === 'danger-full-access'
      || snap.approvalPolicy === 'never'
  }

  private emitChanged(sessionId: string, state: SessionGrantState): void {
    try {
      this.env.emitChanged?.({
        sessionId,
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
      })
    } catch {
      // Notification failure never corrupts in-memory grant state
    }
  }

  /**
   * Clear all grants for `session` and bump both `epoch` and `revision`.
   * Used on session/agent disposal, archive, unarchive, preset/mode/policy/cwd switch,
   * and workspace additional-directory mutations.
   */
  invalidate(session: SessionLike | undefined, options: { readonly dispose?: boolean } = {}): void {
    this.invalidateSession(session, options)
  }

  invalidateSession(session: SessionLike | undefined, options: { readonly dispose?: boolean } = {}): void {
    if (!session || typeof session !== 'object') return
    const state = this.sessionStates.get(session)
    if (state === undefined) {
      if (options.dispose) {
        const created = this.getOrCreateState(session)
        created.disposed = true
        created.epoch += 1
        created.revision += 1
      }
      return
    }
    state.grants.clear()
    state.byGrantId.clear()
    state.epoch += 1
    state.revision += 1
    if (options.dispose) {
      state.disposed = true
    }
    this.emitChanged(session.id, state)
  }

  invalidateSessionById(sessionId: string, options: { readonly dispose?: boolean } = {}): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const { session } = this.resolveLiveSession(sessionId)
    if (session !== undefined) {
      this.invalidateSession(session, options)
    }
  }

  /**
   * Precisely remove ONLY grants created by the disposed `agent` instance inside its
   * Session (preventing cross-agent side-effects while still bumping `epoch` & `revision`
   * so any late approval for the disposed agent cannot commit).
   */
  invalidateAgent(agent: AgentLike | undefined): void {
    if (!agent || typeof agent !== 'object') return
    const session = agent.session
    if (!session || typeof session !== 'object') return
    const state = this.sessionStates.get(session)
    if (state === undefined) return
    const targetAgentId = getAgentIdentityId(agent)
    for (const [grantKey, rec] of Array.from(state.grants.entries())) {
      if (rec.agentIdentityId === targetAgentId) {
        state.grants.delete(grantKey)
        state.byGrantId.delete(rec.grantId)
      }
    }
    state.epoch += 1
    state.revision += 1
    this.emitChanged(session.id, state)
  }

  private async deriveCandidate(
    source: GrantSource,
    resolved: TrustedToolPreResolveResult,
    agentIdentity: AgentLike,
  ): Promise<{ readonly candidate: GrantCandidate | null; readonly fsProvider?: FsContainmentProviderLike }> {
    if (!resolved) return { candidate: null }

    if (resolved.kind === 'edit') {
      const parentScope = await resolveDirectParentScope(resolved.target, {
        platform: resolved.platform,
        rootfsHelperBin: resolved.rootfsHelperBin ?? this.env.rootfsHelperBin,
      })
      if (!parentScope) return { candidate: null }
      const candidate = buildGrantCandidate({
        keySpec: {
          kind: 'edit',
          source,
          toolName: resolved.toolName,
          providerIdentity: resolved.providerIdentity,
          agentIdentity,
          effectiveMode: resolved.effectiveMode,
          requestedMode: resolved.requestedMode,
          workspaceKey: resolved.workspaceKey,
          cwdKey: resolved.cwdKey,
          network: false,
          scopeKey: parentScope.scopeKey,
        },
        scopeLabel: parentScope.scopeLabel,
        pinnedDir: parentScope.pinnedDir,
      })
      return { candidate, fsProvider: resolved.fsProvider }
    }

    const parsed = await parseSafeShellCommand(resolved.toolName as ShellDialect, resolved.command, {
      cwd: resolved.cwd,
      env: resolved.env,
      dshEnv: resolved.dshEnv,
      runInBackground: resolved.runInBackground,
      networkAllowed: resolved.networkAllowed,
      programHint: resolved.programHint,
      platform: resolved.platform,
    })
    if (!parsed) return { candidate: null }

    const candidate = buildGrantCandidate({
      keySpec: {
        kind: 'exec',
        source,
        toolName: resolved.toolName,
        providerIdentity: resolved.providerIdentity,
        agentIdentity,
        effectiveMode: resolved.effectiveMode,
        requestedMode: resolved.requestedMode,
        workspaceKey: resolved.workspaceKey,
        cwdKey: parsed.cwdKey,
        network: false,
        scopeKey: parsed.scopeKey,
        programKey: parsed.programKey,
      },
      scopeLabel: parsed.scopeLabel,
      commandFamily: parsed.commandFamily,
      dshEnvFingerprint: parsed.dshEnvFingerprint,
    })
    return { candidate }
  }

  /**
   * Prepare trusted host-side approval context for an upcoming `approval.request(req)`
   * call on Path A (`pre-execute`) or Path B (`sandbox-escalation`).
   *
   * - Enforces R1: zero parsing/lookup/mutation under `danger-full-access` or `never`.
   * - Excludes PTC nested calls (`exec.parent !== undefined || exec.rootCallId !== exec.callId`).
   * - Excludes any tool not registered in `trustedTools` WeakMap (e.g. persistent shells,
   *   `terminal_send`, `apply_patch`, or arbitrary third-party tools).
   * - Attaches ONLY plain enumerable JSON `canAllowSession` & `grantPreview` onto `req`
   *   when eligible; keeps all host references strictly inside `approvalContexts` WeakMap.
   */
  async prepareApprovalContext(
    req: ApprovalRequestLike,
    input: {
      readonly source: GrantSource
      readonly exec: ToolExecutionLike
      readonly tool: unknown
      readonly effectiveMode?: string
      readonly requestedMode?: string
      readonly preResolvedTarget?: ResolvedFsTargetLike
      readonly preResolvedCwd?: string
    },
  ): Promise<void> {
    if (this.disposed) return
    if (!req || typeof req !== 'object') return
    const agent = req.agent
    const session = agent?.session
    if (!agent || !session) return

    // R1: Full-access or non-interactive 'never' policy -> ZERO intervention!
    const perm = this.readEffectivePermissionSnapshot(session)
    const effectiveMode = input.effectiveMode ?? perm.sandboxMode
    if (
      effectiveMode === 'danger-full-access'
      || perm.sandboxMode === 'danger-full-access'
      || perm.preset === 'danger-full-access'
      || perm.approvalPolicy === 'never'
    ) {
      return
    }

    // Abort / live / archive / agent-session integrity checks
    if (req.signal?.aborted || input.exec.signal?.aborted) return
    const live = this.resolveLiveSession(session.id)
    if (!live.ready || live.session !== session) return
    if (!this.verifyLiveAgent(agent, session)) return
    const arch = this.checkArchiveStatusSync(session.id)
    if (!arch.ready || arch.archived) return

    // Exclude PTC nested calls / sub-calls (`run_code`)
    if (input.exec.parent !== undefined) return
    if (input.exec.rootCallId !== undefined && input.exec.rootCallId !== input.exec.callId) return

    // Verify exact trusted native tool definition identity (WeakMap lookup, NEVER by name!)
    if (typeof input.tool !== 'object' || input.tool === null) return
    const toolMeta = this.trustedTools.get(input.tool)
    if (toolMeta === undefined) return
    if (toolMeta.toolName !== req.toolName) return

    const state = this.getOrCreateState(session)
    if (state.disposed) return

    let resolved: TrustedToolPreResolveResult = null
    try {
      resolved = await toolMeta.preResolve(input.exec, {
        source: input.source,
        effectiveMode,
        requestedMode: input.requestedMode ?? effectiveMode,
        preResolvedTarget: input.preResolvedTarget,
        preResolvedCwd: input.preResolvedCwd,
      })
    } catch {
      resolved = null
    }

    // Re-check liveness/epoch after async preResolve
    if (this.disposed || state.disposed || req.signal?.aborted || input.exec.signal?.aborted) return
    const liveAfter = this.resolveLiveSession(session.id)
    if (!liveAfter.ready || liveAfter.session !== session) return
    const archAfter = this.checkArchiveStatusSync(session.id)
    if (!archAfter.ready || archAfter.archived) return

    const { candidate, fsProvider } = await this.deriveCandidate(input.source, resolved, agent)

    const permAfter = this.readEffectivePermissionSnapshot(session)
    if (
      permAfter.preset !== perm.preset
      || permAfter.sandboxMode !== perm.sandboxMode
      || permAfter.approvalPolicy !== perm.approvalPolicy
      || permAfter.sandboxMode === 'danger-full-access'
      || permAfter.approvalPolicy === 'never'
    ) {
      return
    }

    const tctx: TrustedApprovalContext = {
      source: input.source,
      session,
      agent,
      state,
      instanceId: state.instanceId,
      epoch: state.epoch,
      effectivePreset: permAfter.preset,
      effectiveSandboxMode: permAfter.sandboxMode,
      effectiveApprovalPolicy: permAfter.approvalPolicy,
      exec: input.exec,
      tool: input.tool,
      toolMeta,
      argumentsRef: input.exec.arguments,
      candidate,
      fsProvider,
      autoPrecheckPassed: false,
      matchedGrant: null,
      pending: null,
    }
    this.approvalContexts.set(req, tctx)

    // Expose ONLY lossless plain JSON metadata to the wire projection when eligible.
    if (candidate !== null) {
      req.canAllowSession = true
      req.grantPreview = { ...candidate.preview }
    } else {
      delete req.canAllowSession
      delete req.grantPreview
    }
  }

  /**
   * Called by `ApprovalService.request()` immediately before appending `approval/asked`.
   */
  beginPendingApproval(
    req: ApprovalRequestLike,
    meta: { readonly requestId: string; readonly session: SessionLike },
  ): void {
    const tctx = this.approvalContexts.get(req)
    if (!tctx) return
    if (tctx.session !== meta.session) return
    const pending: PendingApprovalState = {
      requestId: meta.requestId,
      session: meta.session,
      commitSessionGrantIntent: false,
      consumed: false,
      aborted: Boolean(req.signal?.aborted),
    }
    if (req.signal !== undefined) {
      const onAbort = (): void => {
        pending.aborted = true
      }
      req.signal.addEventListener('abort', onAbort, { once: true })
      pending.abortCleanup = () => {
        req.signal?.removeEventListener('abort', onAbort)
      }
    }
    tctx.pending = pending
  }

  /**
   * Called by patched `dsh-auto-approve` right at the original `memory.lookup()` site,
   * strictly AFTER danger pattern checks and write-scope checks have BOTH passed.
   */
  markAutoPrecheckPassed(req: ApprovalRequestLike, session: SessionLike): void {
    const tctx = this.approvalContexts.get(req)
    if (!tctx) return
    if (tctx.session !== session) return
    if (tctx.state.disposed) return
    tctx.autoPrecheckPassed = true
  }

  private isAutoPreset(preset: string): boolean {
    const target = this.env.autoPresetName ?? DEFAULT_AUTO_PRESET_NAME
    return preset === target
  }

  private checkSynchronousInvariants(tctx: TrustedApprovalContext, req: ApprovalRequestLike): boolean {
    if (this.disposed) return false
    if (tctx.state.disposed) return false
    if (req.signal?.aborted || tctx.exec.signal?.aborted) return false
    if (tctx.pending?.aborted) return false

    // 1. Live session instance identical
    const live = this.resolveLiveSession(tctx.session.id)
    if (!live.ready || live.session !== tctx.session) return false
    // 2 & 3. Agent instance identical & agent.session === session
    if (!this.verifyLiveAgent(tctx.agent, tctx.session)) return false
    // 4. State object identical
    if (this.sessionStates.get(tctx.session) !== tctx.state) return false
    // 5. Epoch identical
    if (tctx.state.epoch !== tctx.epoch) return false
    // 6. Effective preset / sandbox / approval policy unchanged & not full-access / never
    const perm = this.readEffectivePermissionSnapshot(tctx.session)
    if (
      perm.preset !== tctx.effectivePreset
      || perm.sandboxMode !== tctx.effectiveSandboxMode
      || perm.approvalPolicy !== tctx.effectiveApprovalPolicy
      || perm.sandboxMode === 'danger-full-access'
      || perm.preset === 'danger-full-access'
      || perm.approvalPolicy === 'never'
    ) {
      return false
    }
    // 7. Synchronously verify not archived (fail-closed if workspaceRegistry missing/throws)
    const arch = this.checkArchiveStatusSync(tctx.session.id)
    if (!arch.ready || arch.archived) return false

    // 8. Trusted tool still registered
    if (this.trustedTools.get(tctx.tool) !== tctx.toolMeta) return false

    return true
  }

  /**
   * Called in `dsh-api-remotes` immediately BEFORE `forwardWaterfall()` on `approval/request`.
   *
   * - Runs AFTER `dsh-auto-approve` (prepend listener) so Auto classifier runs first.
   * - If `sandboxed-auto` and Auto precheck proof is missing, strips `canAllowSession`
   *   & `grantPreview` so the browser offers single-shot approval only, and skips grant lookup.
   * - If an existing matching in-memory grant is valid, marks `matchedGrant` and returns
   *   `'allowed-once'` so the browser is never prompted.
   */
  tryResolveBeforeRemote(req: ApprovalRequestLike, agent: AgentLike): 'allowed-once' | undefined {
    const tctx = this.approvalContexts.get(req)
    if (!tctx || tctx.agent !== agent) {
      delete req.canAllowSession
      delete req.grantPreview
      return undefined
    }

    // Fail-closed: if invariants no longer hold or no eligible candidate, strip UI hints
    if (!tctx.candidate || !this.checkSynchronousInvariants(tctx, req)) {
      delete req.canAllowSession
      delete req.grantPreview
      return undefined
    }

    // RFC §3: Under Sandboxed Auto, missing Auto-precheck proof (e.g. danger-list or
    // outside-workspace-write forced human handoff) MUST degrade to single-shot only.
    if (this.isAutoPreset(tctx.effectivePreset) && !tctx.autoPrecheckPassed) {
      delete req.canAllowSession
      delete req.grantPreview
      return undefined
    }

    // Lookup existing explicit grant for this exact canonical key + exact Agent instance (B3)
    const existing = tctx.state.grants.get(tctx.candidate.grantKey)
    if (existing !== undefined) {
      if (existing.agentIdentityId !== getAgentIdentityId(agent)) {
        // Cross-agent reuse within the same Session is strictly forbidden!
        req.canAllowSession = true
        req.grantPreview = { ...tctx.candidate.preview }
        return undefined
      }
      // Extra directory identity check for edit grants
      if (tctx.candidate.pinnedDir !== undefined) {
        if (
          existing.pinnedDirDev === undefined
          || existing.pinnedDirIno === undefined
          || existing.pinnedDirDev !== tctx.candidate.pinnedDir.dirDev
          || existing.pinnedDirIno !== tctx.candidate.pinnedDir.dirIno
        ) {
          // Directory identity changed -> do not match!
          return undefined
        }
      }
      tctx.matchedGrant = existing
      return 'allowed-once'
    }

    // Miss: ensure public preview stays attached for eligible requests
    req.canAllowSession = true
    req.grantPreview = { ...tctx.candidate.preview }
    return undefined
  }

  /**
   * Called in `dsh-api-gateway` `receiveRemoteEventResult()` ONLY after Owner, Peer,
   * clientId, and delivery membership checks have already succeeded, and ONLY when
   * `pending.source.event === "approval/request"` and `result.outcome.value` is an object.
   *
   * NEVER writes to `state.grants` here — only validates and records pending intent,
   * returning a strict 4-value `ApprovalOutcome` (`'allowed-once' | 'cancelled' | 'unavailable'`).
   */
  recordWebAllowSessionIntent(
    req: ApprovalRequestLike,
    wireValue: unknown,
    meta: { readonly event: string; readonly peerKind?: string },
  ): 'allowed-once' | 'cancelled' | 'unavailable' {
    if (this.disposed) return 'unavailable'
    if (meta.event !== 'approval/request') return 'unavailable'
    if (meta.peerKind !== undefined && meta.peerKind !== 'owner') return 'unavailable'
    if (!isAllowSessionWirePayload(wireValue)) return 'unavailable'

    const tctx = this.approvalContexts.get(req)
    if (!tctx || !tctx.candidate) {
      // Forged allow_session for an ineligible or unknown request -> fail-closed unavailable
      return 'unavailable'
    }
    if (this.isAutoPreset(tctx.effectivePreset) && !tctx.autoPrecheckPassed) {
      // Forged allow_session on an Auto danger/forced-manual request -> fail-closed unavailable
      return 'unavailable'
    }

    const pending = tctx.pending
    if (!pending || pending.consumed) {
      return 'cancelled'
    }
    if (!this.checkSynchronousInvariants(tctx, req)) {
      return 'cancelled'
    }

    pending.commitSessionGrantIntent = true
    return 'allowed-once'
  }

  /**
   * Called in `ApprovalService.request()` synchronously AFTER
   * `session.append("approval/decided", { id, outcome })` commits without throwing.
   *
   * ZERO `await`s: performs all 10 synchronous checks immediately before `state.grants.set`.
   */
  commitPendingApproval(req: ApprovalRequestLike, outcome: string): void {
    const tctx = this.approvalContexts.get(req)
    if (!tctx) return

    // Non-grant outcomes NEVER write grants or execution bindings
    if (outcome !== 'allowed-once') return

    // Case 1: Reused an existing session grant -> bind for pre-execution verification
    if (tctx.matchedGrant !== null && tctx.candidate !== null) {
      if (!this.checkSynchronousInvariants(tctx, req)) return
      const binding: ExecutionGrantBinding = {
        source: tctx.source,
        usedGrant: true,
        grantId: tctx.matchedGrant.grantId,
        grantKey: tctx.matchedGrant.grantKey,
        session: tctx.session,
        agent: tctx.agent,
        state: tctx.state,
        instanceId: tctx.instanceId,
        epoch: tctx.epoch,
        effectivePreset: tctx.effectivePreset,
        effectiveSandboxMode: tctx.effectiveSandboxMode,
        effectiveApprovalPolicy: tctx.effectiveApprovalPolicy,
        tool: tctx.tool,
        toolMeta: tctx.toolMeta,
        argumentsRef: tctx.argumentsRef,
        candidate: tctx.candidate,
        fsProvider: tctx.fsProvider,
      }
      this.executionBindings.set(tctx.exec, binding)
      this.requestBindings.set(req, binding)
      return
    }

    // Case 2: Explicit Web `allow_session` intent -> verify ALL 10 conditions synchronously
    const pending = tctx.pending
    if (!pending || !pending.commitSessionGrantIntent || pending.consumed) return
    if (!tctx.candidate) return
    if (this.isAutoPreset(tctx.effectivePreset) && !tctx.autoPrecheckPassed) return
    if (!this.checkSynchronousInvariants(tctx, req)) return

    // All 10 synchronous conditions verified -> commit immediately (0 awaits!)
    pending.consumed = true
    const { grantKey, providerIdentityId, agentIdentityId } = encodeGrantKey(tctx.candidate.keySpec)
    if (grantKey !== tctx.candidate.grantKey) return
    if (agentIdentityId !== getAgentIdentityId(tctx.agent)) return

    const existing = tctx.state.grants.get(grantKey)
    const grantId = existing?.grantId ?? randomUUID()
    const record: GrantRecord = {
      grantId,
      grantKey,
      kind: tctx.candidate.keySpec.kind,
      source: tctx.candidate.keySpec.source,
      toolName: tctx.candidate.keySpec.toolName,
      providerIdentityId,
      agentIdentityId,
      effectiveMode: tctx.candidate.keySpec.effectiveMode,
      requestedMode: tctx.candidate.keySpec.requestedMode,
      workspaceKey: tctx.candidate.keySpec.workspaceKey,
      cwdKey: tctx.candidate.keySpec.cwdKey,
      network: false,
      scopeKey: tctx.candidate.keySpec.scopeKey,
      programKey: tctx.candidate.keySpec.programKey ?? '',
      scopeLabel: tctx.candidate.scopeLabel,
      createdAt: Date.now(),
      ...(tctx.candidate.pinnedDir !== undefined
        ? {
            pinnedDirDev: tctx.candidate.pinnedDir.dirDev,
            pinnedDirIno: tctx.candidate.pinnedDir.dirIno,
          }
        : {}),
    }

    tctx.state.grants.set(grantKey, record)
    tctx.state.byGrantId.set(grantId, grantKey)
    tctx.state.revision += 1

    const binding: ExecutionGrantBinding = {
      source: tctx.source,
      usedGrant: false,
      grantId,
      grantKey,
      session: tctx.session,
      agent: tctx.agent,
      state: tctx.state,
      instanceId: tctx.instanceId,
      epoch: tctx.epoch,
      effectivePreset: tctx.effectivePreset,
      effectiveSandboxMode: tctx.effectiveSandboxMode,
      effectiveApprovalPolicy: tctx.effectiveApprovalPolicy,
      tool: tctx.tool,
      toolMeta: tctx.toolMeta,
      argumentsRef: tctx.argumentsRef,
      candidate: tctx.candidate,
      fsProvider: tctx.fsProvider,
    }
    this.executionBindings.set(tctx.exec, binding)
    this.requestBindings.set(req, binding)

    this.emitChanged(tctx.session.id, tctx.state)
  }

  /**
   * Called in `ApprovalService.request()` `finally` block to release pending state & abort listeners.
   */
  finishPendingApproval(req: ApprovalRequestLike): void {
    const tctx = this.approvalContexts.get(req)
    if (!tctx) return
    if (tctx.pending) {
      tctx.pending.abortCleanup?.()
      tctx.pending.consumed = true
      tctx.pending = null
    }
  }

  getExecutionBinding(exec: ToolExecutionLike): ExecutionGrantBinding | undefined {
    return this.executionBindings.get(exec)
  }

  getRequestBinding(req: ApprovalRequestLike): ExecutionGrantBinding | undefined {
    return this.requestBindings.get(req)
  }

  /**
   * Re-verify an execution authorized via a reused session grant right before
   * `tool.execute(...)` in `ToolExecutionPipeline.dispatchToolBody()`.
   * Throws an Error if the tool swapped, arguments drifted, grant was revoked/cleared,
   * session archived/disposed, or target directory/command drifted.
   */
  async verifyBeforeExecute(exec: ToolExecutionLike, tool: unknown): Promise<void> {
    const binding = this.executionBindings.get(exec)
    if (!binding || !binding.usedGrant) return

    if (tool !== binding.tool || this.trustedTools.get(binding.tool) !== binding.toolMeta) {
      throw new Error('session-grants: tool definition changed before execution')
    }
    if (exec.arguments !== binding.argumentsRef) {
      throw new Error('session-grants: tool arguments changed before execution')
    }
    if (exec.signal?.aborted) {
      throw new Error('session-grants: execution aborted')
    }
    if (this.disposed || binding.state.disposed) {
      throw new Error('session-grants: session grant state is no longer active')
    }
    const live = this.resolveLiveSession(binding.session.id)
    if (!live.ready || live.session !== binding.session) {
      throw new Error('session-grants: session instance is no longer live')
    }
    if (!this.verifyLiveAgent(binding.agent, binding.session)) {
      throw new Error('session-grants: agent instance is no longer live')
    }
    if (this.sessionStates.get(binding.session) !== binding.state) {
      throw new Error('session-grants: session grant state mismatch')
    }
    if (binding.state.epoch !== binding.epoch) {
      throw new Error('session-grants: session grant was revoked or invalidated before execution')
    }
    const activeRec = binding.state.grants.get(binding.grantKey)
    if (!activeRec || activeRec.agentIdentityId !== getAgentIdentityId(binding.agent)) {
      throw new Error('session-grants: session grant is no longer present for this agent')
    }
    const arch = this.checkArchiveStatusSync(binding.session.id)
    if (!arch.ready || arch.archived) {
      throw new Error('session-grants: session is archived or workspace registry unavailable')
    }
    const perm = this.readEffectivePermissionSnapshot(binding.session)
    if (
      perm.preset !== binding.effectivePreset
      || perm.sandboxMode !== binding.effectiveSandboxMode
      || perm.approvalPolicy !== binding.effectiveApprovalPolicy
    ) {
      throw new Error('session-grants: permission mode changed before execution')
    }

    // Re-resolve tool target/command to verify zero drift before body runs
    const reResolved = await binding.toolMeta.preResolve(exec, {
      source: binding.source,
      effectiveMode: binding.effectiveSandboxMode,
      requestedMode: binding.candidate.keySpec.requestedMode,
    })
    const { candidate: freshCandidate } = await this.deriveCandidate(binding.source, reResolved, binding.agent)
    if (!freshCandidate || freshCandidate.grantKey !== binding.grantKey) {
      throw new Error('session-grants: canonical target scope drifted before execution')
    }
    if (binding.candidate.pinnedDir !== undefined) {
      if (
        !freshCandidate.pinnedDir
        || freshCandidate.pinnedDir.dirDev !== binding.candidate.pinnedDir.dirDev
        || freshCandidate.pinnedDir.dirIno !== binding.candidate.pinnedDir.dirIno
      ) {
        throw new Error('session-grants: parent directory physical identity drifted before execution')
      }
    }
  }

  /**
   * Re-verify a filesystem write/edit authorized via a session grant immediately before
   * calling `ctx.fs.writeTextPinned` / `ctx.fs.editTextPinned`. Returns the verified
   * `PinnedDirIdentity` if this call must use pinned-directory publication, or `undefined`
   * for normal native execution (full access or single-shot approval).
   */
  async verifyFsExecutionPinnedDir(
    exec: ToolExecutionLike,
    freshTarget: ResolvedFsTargetLike,
    fsProvider?: FsContainmentProviderLike,
  ): Promise<PinnedDirIdentity | undefined> {
    const binding = this.executionBindings.get(exec)
    if (!binding || !binding.usedGrant) return undefined
    if (binding.candidate.keySpec.kind !== 'edit' || !binding.candidate.pinnedDir) {
      throw new Error('session-grants: missing pinned directory scope for grant-authorized fs write')
    }
    if (this.disposed || binding.state.disposed || binding.state.epoch !== binding.epoch) {
      throw new Error('session-grants: session grant invalidated before fs mutation')
    }
    const arch = this.checkArchiveStatusSync(binding.session.id)
    if (!arch.ready || arch.archived) {
      throw new Error('session-grants: session archived before fs mutation')
    }
    const ok = await verifyPinnedDirTarget(freshTarget, binding.candidate.pinnedDir, fsProvider ?? binding.fsProvider)
    if (!ok) {
      throw new Error('session-grants: target path or parent directory identity changed before fs mutation')
    }
    return binding.candidate.pinnedDir
  }

  /**
   * Re-verify a shell command authorized via a session grant immediately before
   * `ctx.shell.resolve` / `ctx.shell.execute`.
   */
  async verifyShellExecutionBeforeSpawn(
    exec: ToolExecutionLike,
    params: {
      readonly cwd: string
      readonly command: string
      readonly dialect: ShellDialect
      readonly dshEnv?: Readonly<Record<string, string | undefined>>
      readonly env?: Readonly<Record<string, string | undefined>>
      readonly platform?: NodeJS.Platform
    },
  ): Promise<void> {
    const binding = this.executionBindings.get(exec)
    if (!binding || !binding.usedGrant) return
    if (this.disposed || binding.state.disposed || binding.state.epoch !== binding.epoch) {
      throw new Error('session-grants: session grant invalidated before shell spawn')
    }
    const activeRec = binding.state.grants.get(binding.grantKey)
    if (!activeRec || activeRec.agentIdentityId !== getAgentIdentityId(binding.agent)) {
      throw new Error('session-grants: session grant revoked before shell spawn')
    }
    const arch = this.checkArchiveStatusSync(binding.session.id)
    if (!arch.ready || arch.archived) {
      throw new Error('session-grants: session archived before shell spawn')
    }
    // B2: Re-verify strict environment allowlist & exact dshEnv binding right before spawn
    if (!isSafeShellEnvForGrant(params.env, params.dshEnv)) {
      throw new Error('session-grants: shell environment failed allowlist check before spawn')
    }
    if (
      binding.candidate.dshEnvFingerprint !== undefined
      && params.dshEnv !== undefined
      && fingerprintShellEnv(params.dshEnv) !== binding.candidate.dshEnvFingerprint
    ) {
      throw new Error('session-grants: shell dshEnv drifted before spawn')
    }
    const platform = params.platform ?? process.platform
    const cwdReal = await realpathNative(params.cwd)
    const cwdKey = normalizeCanonicalDirKey(cwdReal, platform)
    if (cwdKey !== binding.candidate.keySpec.cwdKey) {
      throw new Error('session-grants: shell cwd drifted before spawn')
    }
    // Verify cwd directory wasn't replaced with a non-directory
    const st = await lstat(cwdReal)
    if (!st.isDirectory()) {
      throw new Error('session-grants: shell cwd is not a directory')
    }
  }

  // ── HTTP API Snapshot & CAS Mutations (Read / Revoke / Clear ONLY) ────────

  getSessionSnapshot(sessionId: string):
    | { readonly ok: true; readonly snapshot: SessionGrantsSnapshot }
    | { readonly ok: false; readonly status: 404 | 503; readonly error: string } {
    const live = this.resolveLiveSession(sessionId)
    if (!live.ready) {
      return { ok: false, status: 503, error: 'session_service_unavailable' }
    }
    const arch = this.checkArchiveStatusSync(sessionId)
    if (!arch.ready) {
      return { ok: false, status: 503, error: 'workspace_registry_unavailable' }
    }
    if (!live.session || arch.archived) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    const state = this.getOrCreateState(live.session)
    if (state.disposed) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    const perm = this.readEffectivePermissionSnapshot(live.session)
    const grants: PublicGrantRecordDto[] = Array.from(state.grants.values(), toPublicGrantDto)
    return {
      ok: true,
      snapshot: {
        sessionId: live.session.id,
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
        preset: perm.preset,
        sandboxMode: perm.sandboxMode,
        grants,
      },
    }
  }

  revokeGrantCas(params: {
    readonly sessionId: string
    readonly instanceId: string
    readonly epoch: number
    readonly revision: number
    readonly grantId: string
  }): CasMutationOutcome {
    const live = this.resolveLiveSession(params.sessionId)
    if (!live.ready) {
      return { ok: false, status: 503, error: 'session_service_unavailable' }
    }
    const arch = this.checkArchiveStatusSync(params.sessionId)
    if (!arch.ready) {
      return { ok: false, status: 503, error: 'workspace_registry_unavailable' }
    }
    if (!live.session || arch.archived) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    const state = this.getOrCreateState(live.session)
    if (state.disposed) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    if (
      state.instanceId !== params.instanceId
      || state.epoch !== params.epoch
      || state.revision !== params.revision
    ) {
      return {
        ok: false,
        status: 409,
        error: 'conflict',
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
      }
    }
    const grantKey = state.byGrantId.get(params.grantId)
    if (grantKey === undefined) {
      return { ok: false, status: 404, error: 'grant_not_found' }
    }
    state.byGrantId.delete(params.grantId)
    state.grants.delete(grantKey)
    state.epoch += 1
    state.revision += 1
    this.emitChanged(live.session.id, state)

    const perm = this.readEffectivePermissionSnapshot(live.session)
    return {
      ok: true,
      snapshot: {
        sessionId: live.session.id,
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
        preset: perm.preset,
        sandboxMode: perm.sandboxMode,
        grants: Array.from(state.grants.values(), toPublicGrantDto),
      },
    }
  }

  /**
   * Clear ALL grants for a live session via CAS.
   * IMPORTANT (RFC §5): Even when `grants.size === 0`, clear ALWAYS bumps
   * `epoch += 1` and `revision += 1` so any in-flight late approval from before
   * the clear is permanently invalidated!
   */
  clearGrantsCas(params: {
    readonly sessionId: string
    readonly instanceId: string
    readonly epoch: number
    readonly revision: number
  }): CasMutationOutcome {
    const live = this.resolveLiveSession(params.sessionId)
    if (!live.ready) {
      return { ok: false, status: 503, error: 'session_service_unavailable' }
    }
    const arch = this.checkArchiveStatusSync(params.sessionId)
    if (!arch.ready) {
      return { ok: false, status: 503, error: 'workspace_registry_unavailable' }
    }
    if (!live.session || arch.archived) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    const state = this.getOrCreateState(live.session)
    if (state.disposed) {
      return { ok: false, status: 404, error: 'session_not_found' }
    }
    if (
      state.instanceId !== params.instanceId
      || state.epoch !== params.epoch
      || state.revision !== params.revision
    ) {
      return {
        ok: false,
        status: 409,
        error: 'conflict',
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
      }
    }
    const clearedCount = state.grants.size
    state.grants.clear()
    state.byGrantId.clear()
    state.epoch += 1
    state.revision += 1
    this.emitChanged(live.session.id, state)

    const perm = this.readEffectivePermissionSnapshot(live.session)
    return {
      ok: true,
      clearedCount,
      snapshot: {
        sessionId: live.session.id,
        instanceId: state.instanceId,
        epoch: state.epoch,
        revision: state.revision,
        preset: perm.preset,
        sandboxMode: perm.sandboxMode,
        grants: [],
      },
    }
  }
}

export function normalizeWorkspacePathKey(rawPath: string | undefined, platform: NodeJS.Platform = process.platform): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) return ''
  const api = platform === 'win32' ? win32 : posix
  if (!isAbsolute(rawPath) && !api.isAbsolute(rawPath)) return ''
  return normalizeCanonicalDirKey(rawPath, platform)
}

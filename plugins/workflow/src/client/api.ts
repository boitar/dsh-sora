/**
 * Browser-safe HTTP API client, session context resolver, and reactive state
 * hub for `@dsh-sora/dsh-workflow`.
 *
 * CRITICAL REAL-DEVICE RULES:
 * 1. NEVER store `globalThis.fetch` directly on `this` and call `this.fetchImpl(...)`
 *    (which throws `TypeError: Illegal invocation` in real Chromium/WebKit browsers!).
 *    Always wrap via a free arrow function `(input, init) => globalThis.fetch(input, init)`.
 * 2. Real DSH v0.2.2-rc.5 `SessionSnapshot` (`useSession`) has NO `.cwd` field.
 *    Always resolve `cwd` via `useSessions` (`byId[sessionId]?.cwd` / `items`)
 *    and fallback to `useWorkspaces` (`items[].path` matching `sessionIds`).
 * 3. Strictly zero `node:*` imports.
 *
 * @module @dsh-sora/dsh-workflow/client/api
 */

import type {
  WorkflowDefinition,
  WorkflowRun,
  WorkflowSettings,
  WorkflowSuggestion,
  WorkflowTrayMetrics,
  WorkflowValidationIssue,
} from '../schema.ts'

export const API_BASE = './api/dsh-sora/workflow'
export const CUSTOM_HEADER = 'X-DSH-Sora-Workflow'
export const CSRF_HEADER = 'X-DSH-Sora-Workflow-CSRF'
export const WORKFLOW_TRAY_EVENT = 'dsh-sora:workflow-tray-status'
export const GIT_FOCUS_WORKTREE_EVENT = 'dsh-sora:git-focus-worktree'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface SessionSummaryLike {
  readonly id?: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly worktreePath?: string
  readonly blank?: boolean
  readonly retainedBy?: { readonly mainView?: number }
}

export interface SessionListSnapshotLike {
  readonly ids?: readonly string[]
  readonly byId?: Readonly<Record<string, SessionSummaryLike | undefined>>
  readonly items?: readonly SessionSummaryLike[]
}

export interface WorkspaceViewLike {
  readonly workspaceId?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

export interface WorkspaceSnapshotLike {
  readonly items?: readonly WorkspaceViewLike[]
  readonly byId?: Readonly<Record<string, WorkspaceViewLike | undefined>>
}

export interface SessionSnapshotLike {
  readonly sessionId?: string
  readonly blank?: boolean
  readonly cwd?: string
  readonly worktreePath?: string
}

export interface SessionScopedSlotProps {
  readonly sessionId?: string
  readonly injectedSessionId?: string
  readonly useSession?: <T>(selector: (s: SessionSnapshotLike | undefined) => T) => T
  readonly useSessions?: <T>(selector: (s: SessionListSnapshotLike | undefined) => T) => T
  readonly useWorkspaces?: <T>(selector: (w: WorkspaceSnapshotLike | undefined) => T) => T
}

export interface ResolvedSessionContext {
  readonly sessionId: string | undefined
  readonly cwd: string
  readonly blank: boolean
}

function nonEmptyTrimmed(val: unknown): string {
  return typeof val === 'string' ? val.trim() : ''
}

function findSessionEntry(
  sessionsSnap: SessionListSnapshotLike | undefined,
  sessionId: string | undefined,
): SessionSummaryLike | undefined {
  if (!sessionsSnap) return undefined
  if (sessionId) {
    const direct = sessionsSnap.byId?.[sessionId]
    if (direct) return direct
    if (Array.isArray(sessionsSnap.items)) {
      const matched = sessionsSnap.items.find(
        (item) => item && (item.id === sessionId || item.sessionId === sessionId),
      )
      if (matched) return matched
    }
    return undefined
  }
  if (sessionsSnap.byId) {
    const mainRow = Object.values(sessionsSnap.byId).find(
      (row) => row && (row.retainedBy?.mainView ?? 0) > 0,
    )
    if (mainRow) return mainRow
  }
  if (Array.isArray(sessionsSnap.items)) {
    const mainRow = sessionsSnap.items.find((row) => row && (row.retainedBy?.mainView ?? 0) > 0)
    if (mainRow) return mainRow
  }
  return undefined
}

function findWorkspacePathForSession(
  workspacesSnap: WorkspaceSnapshotLike | undefined,
  sessionId: string | undefined,
): string {
  if (!workspacesSnap || !sessionId) return ''
  if (Array.isArray(workspacesSnap.items)) {
    for (const ws of workspacesSnap.items) {
      if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
        const p = nonEmptyTrimmed(ws.path)
        if (p) return p
      }
    }
  }
  if (workspacesSnap.byId) {
    for (const ws of Object.values(workspacesSnap.byId)) {
      if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
        const p = nonEmptyTrimmed(ws.path)
        if (p) return p
      }
    }
  }
  return ''
}

/**
 * Resolve active `sessionId` and `cwd` strictly matching verified DSH v0.2.2-rc.5
 * client contracts (`SessionSnapshot` carries NO `.cwd`).
 */
export function resolveSessionWorkingContext(input: {
  readonly propSessionId?: string
  readonly injectedSessionId?: string
  readonly sessionSnap?: SessionSnapshotLike
  readonly sessionsSnap?: SessionListSnapshotLike
  readonly workspacesSnap?: WorkspaceSnapshotLike
  readonly readFallbackCwd?: (sessionId?: string) => string
}): ResolvedSessionContext {
  const mainEntryFallback =
    !input.injectedSessionId && !input.propSessionId && !input.sessionSnap?.sessionId
      ? findSessionEntry(input.sessionsSnap, undefined)
      : undefined
  const sessionId =
    nonEmptyTrimmed(input.injectedSessionId) ||
    nonEmptyTrimmed(input.propSessionId) ||
    nonEmptyTrimmed(input.sessionSnap?.sessionId) ||
    nonEmptyTrimmed(mainEntryFallback?.id ?? mainEntryFallback?.sessionId) ||
    undefined

  const listEntry = findSessionEntry(input.sessionsSnap, sessionId)
  const cwd =
    nonEmptyTrimmed(input.sessionSnap?.worktreePath) ||
    nonEmptyTrimmed(input.sessionSnap?.cwd) ||
    nonEmptyTrimmed(listEntry?.worktreePath) ||
    nonEmptyTrimmed(listEntry?.cwd) ||
    findWorkspacePathForSession(input.workspacesSnap, sessionId) ||
    nonEmptyTrimmed(input.readFallbackCwd?.(sessionId))

  const blank =
    typeof input.sessionSnap?.blank === 'boolean'
      ? input.sessionSnap.blank
      : listEntry?.blank === true

  return { sessionId, cwd, blank }
}

export interface ClientWorkflowStatePayload {
  readonly templates: readonly WorkflowDefinition[]
  readonly runs: readonly WorkflowRun[]
  readonly suggestions: readonly WorkflowSuggestion[]
  readonly settings: WorkflowSettings
  readonly trayMetrics: WorkflowTrayMetrics
}

export interface ClientAiAuthorResponse {
  readonly ok: boolean
  readonly mode: 'generate' | 'patch'
  readonly definition?: WorkflowDefinition
  readonly yaml?: string
  readonly summary: string
  readonly healed: boolean
  readonly attempts: number
  readonly issues?: readonly WorkflowValidationIssue[]
  readonly error?: string
}

/**
 * Notify desktop Go tray reporter (`@dsh-sora/dsh-brand`) of live workflow activity
 * so `auto` close policy protects active workflows and pending HITL approvals.
 */
export function emitWorkflowTrayMetrics(metrics: WorkflowTrayMetrics): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new CustomEvent(WORKFLOW_TRAY_EVENT, { detail: metrics }))
  } catch { /* ignore */ }
}

/**
 * Focus the Phase 1 Git Workbench right sidebar on a specific isolated worktree path.
 */
export function focusGitWorkbenchWorktree(cwd: string, subTab: 'changes' | 'merge' | 'worktrees' = 'changes'): void {
  if (!cwd || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(
      new CustomEvent(GIT_FOCUS_WORKTREE_EVENT, {
        detail: { cwd, subTab },
      }),
    )
  } catch { /* ignore */ }
}

export class WorkflowClientHub {
  private csrfToken: string = ''
  private readonly invokeFetch: FetchLike
  private readonly listeners = new Set<() => void>()
  private activeSessionId: string | undefined
  private activeCwd: string = ''
  private draftToOpen: WorkflowDefinition | null = null
  private state: ClientWorkflowStatePayload = {
    templates: [],
    runs: [],
    suggestions: [],
    settings: { autoSuggestInChat: true },
    trayMetrics: { activeWorkflows: 0, pendingApprovals: 0 },
  }

  constructor(fetchImpl?: FetchLike) {
    // CRITICAL: Wrap as a free function so `globalThis.fetch` is NEVER invoked with `this === hub`
    this.invokeFetch = fetchImpl
      ? (input, init) => fetchImpl(input, init)
      : (input, init) => globalThis.fetch(input, init)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try { fn() } catch { /* ignore */ }
    }
  }

  getState(): ClientWorkflowStatePayload {
    return this.state
  }

  setActiveSessionContext(sessionId: string | undefined, cwd: string | undefined): void {
    const nextCwd = typeof cwd === 'string' ? cwd.trim() : ''
    if (this.activeSessionId === sessionId && this.activeCwd === nextCwd) return
    this.activeSessionId = sessionId
    this.activeCwd = nextCwd
    this.notify()
  }

  getActiveSessionId(): string | undefined {
    return this.activeSessionId
  }

  getActiveCwd(): string {
    return this.activeCwd
  }

  queueDraftForCanvas(def: WorkflowDefinition): void {
    this.draftToOpen = def
    this.notify()
  }

  consumeDraftForCanvas(): WorkflowDefinition | null {
    const d = this.draftToOpen
    this.draftToOpen = null
    return d
  }

  private captureCsrf(resp: Response, data: Record<string, unknown> | null): void {
    const hdr = resp.headers?.get?.(CSRF_HEADER) ?? resp.headers?.get?.(CSRF_HEADER.toLowerCase())
    if (typeof hdr === 'string' && hdr.length > 0) {
      this.csrfToken = hdr
    } else if (data && typeof data.csrfToken === 'string' && data.csrfToken.length > 0) {
      this.csrfToken = data.csrfToken
    }
  }

  private async ensureCsrf(): Promise<string> {
    if (this.csrfToken) return this.csrfToken
    const resp = await this.invokeFetch(`${API_BASE}/csrf`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { [CUSTOM_HEADER]: '1' },
      cache: 'no-store',
    })
    const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    this.captureCsrf(resp, data)
    return this.csrfToken
  }

  private async getJson<T>(path: string): Promise<T> {
    const resp = await this.invokeFetch(`${API_BASE}${path}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { [CUSTOM_HEADER]: '1' },
      cache: 'no-store',
    })
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>
    this.captureCsrf(resp, data)
    if (!resp.ok || data.ok === false) {
      throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${resp.status}`)
    }
    return data as unknown as T
  }

  private async postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const token = await this.ensureCsrf()
    const resp = await this.invokeFetch(`${API_BASE}${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        [CUSTOM_HEADER]: '1',
        ...(token ? { [CSRF_HEADER]: token } : {}),
      },
      body: JSON.stringify(body),
    })
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>
    this.captureCsrf(resp, data)
    if (!resp.ok && path !== '/ai-author') {
      throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${resp.status}`)
    }
    return data as unknown as T
  }

  async refreshState(sessionId?: string): Promise<ClientWorkflowStatePayload> {
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
    const data = await this.getJson<ClientWorkflowStatePayload & { readonly ok: boolean }>(`/state${query}`)
    this.state = {
      templates: Array.isArray(data.templates) ? data.templates : [],
      runs: Array.isArray(data.runs) ? data.runs : [],
      suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
      settings: data.settings ?? { autoSuggestInChat: true },
      trayMetrics: data.trayMetrics ?? { activeWorkflows: 0, pendingApprovals: 0 },
    }
    emitWorkflowTrayMetrics(this.state.trayMetrics)
    this.notify()
    return this.state
  }

  async saveTemplate(workflow: WorkflowDefinition): Promise<{ readonly template: WorkflowDefinition; readonly yaml: string }> {
    const res = await this.postJson<{ readonly template: WorkflowDefinition; readonly yaml: string }>('/templates/save', { workflow })
    await this.refreshState()
    return res
  }

  async deleteTemplate(id: string): Promise<void> {
    await this.postJson('/templates/delete', { id })
    await this.refreshState()
  }

  async importYaml(yaml: string): Promise<{ readonly workflow: WorkflowDefinition; readonly yaml: string }> {
    return this.postJson('/templates/yaml-import', { yaml })
  }

  async aiAuthor(params: {
    readonly mode: 'generate' | 'patch'
    readonly instruction: string
    readonly currentDefinition?: WorkflowDefinition
    readonly sessionId?: string
  }): Promise<ClientAiAuthorResponse> {
    return this.postJson<ClientAiAuthorResponse>('/ai-author', params)
  }

  async startRun(params: {
    readonly workflowId?: string
    readonly definition?: WorkflowDefinition
    readonly task: string
    readonly cwd: string
    readonly sessionId?: string
  }): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun; readonly trayMetrics?: WorkflowTrayMetrics }>('/runs/start', params)
    if (res.trayMetrics) emitWorkflowTrayMetrics(res.trayMetrics)
    await this.refreshState()
    return res.run
  }

  async resumeRun(runId: string): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun; readonly trayMetrics?: WorkflowTrayMetrics }>('/runs/resume', { runId })
    if (res.trayMetrics) emitWorkflowTrayMetrics(res.trayMetrics)
    await this.refreshState()
    return res.run
  }

  async abortRun(runId: string, reason?: string): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun; readonly trayMetrics?: WorkflowTrayMetrics }>('/runs/abort', {
      runId,
      ...(reason ? { reason } : {}),
    })
    if (res.trayMetrics) emitWorkflowTrayMetrics(res.trayMetrics)
    await this.refreshState()
    return res.run
  }

  async resolveApproval(
    runId: string,
    approvalId: string,
    params: { readonly decision: 'approve' | 'send_back' | 'abort'; readonly feedback?: string; readonly targetStepId?: string },
  ): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun; readonly trayMetrics?: WorkflowTrayMetrics }>('/runs/approve', {
      runId,
      approvalId,
      ...params,
    })
    if (res.trayMetrics) emitWorkflowTrayMetrics(res.trayMetrics)
    await this.refreshState()
    return res.run
  }

  async triggerSendBack(runId: string, fromStepId: string, toStepId: string, feedback: string): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun }>('/runs/send-back', {
      runId,
      fromStepId,
      toStepId,
      feedback,
    })
    await this.refreshState()
    return res.run
  }

  async startSuggestion(suggestionId: string, cwd: string): Promise<WorkflowRun> {
    const res = await this.postJson<{ readonly run: WorkflowRun; readonly trayMetrics?: WorkflowTrayMetrics }>('/suggestions/start', {
      suggestionId,
      cwd,
    })
    if (res.trayMetrics) emitWorkflowTrayMetrics(res.trayMetrics)
    await this.refreshState()
    return res.run
  }

  async saveSuggestionTemplate(suggestionId: string): Promise<WorkflowDefinition> {
    const res = await this.postJson<{ readonly template: WorkflowDefinition }>('/suggestions/save', { suggestionId })
    await this.refreshState()
    return res.template
  }

  async revokeSuggestion(suggestionId: string): Promise<void> {
    await this.postJson('/suggestions/revoke', { suggestionId })
    await this.refreshState()
  }

  async updateSettings(patch: Partial<WorkflowSettings>): Promise<WorkflowSettings> {
    const res = await this.postJson<{ readonly settings: WorkflowSettings }>('/settings', patch)
    this.state = { ...this.state, settings: res.settings }
    this.notify()
    return res.settings
  }
}

export function createWorkflowClientHub(fetchImpl?: FetchLike): WorkflowClientHub {
  return new WorkflowClientHub(fetchImpl)
}

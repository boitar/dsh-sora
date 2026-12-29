/**
 * Browser-safe HTTP API client & shared state hub for `@dsh-sora/dsh-git-workbench`.
 *
 * Strictly zero `node:*` imports (safe for `NODE_CLIENT_BUNDLE_SCRIPT`).
 *
 * @module @dsh-sora/dsh-git-workbench/client/api
 */

export const API_BASE = './api/dsh-sora/git-workbench'
export const CUSTOM_HEADER = 'X-DSH-Sora-Git-Workbench'
export const CSRF_HEADER = 'X-DSH-Sora-Git-Workbench-CSRF'

export type ConflictKind = 'none' | 'merging' | 'rebasing' | 'cherry-picking'
export type RemoteType = 'github' | 'gitlab' | 'other' | 'local'
export type MergeStrategy = 'squash' | 'ff-only' | 'rebase-ff'
export type WorktreeState = 'main' | 'active' | 'merged' | 'orphan' | 'dirty' | 'detached_unmerged'

export interface ClientGitInspect {
  readonly isGitRepo: boolean
  readonly cwd: string
  readonly repoRoot?: string
  readonly mainRepoRoot?: string
  readonly currentBranch?: string
  readonly detached?: boolean
  readonly baseBranch?: string
  readonly ahead?: number
  readonly behind?: number
  readonly isWorktree?: boolean
  readonly conflictKind: ConflictKind
  readonly conflictFiles: readonly string[]
  readonly remoteType: RemoteType
  readonly remoteUrl?: string
  readonly ghAvailable: boolean
  readonly totalChanged: number
  readonly isClean: boolean
}

export interface ClientGitFileEntry {
  readonly path: string
  readonly origPath?: string
  readonly indexStatus: string
  readonly workTreeStatus: string
  readonly code: string
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflicted: boolean
}

export interface ClientGitStatus {
  readonly repoRoot: string
  readonly staged: readonly ClientGitFileEntry[]
  readonly unstaged: readonly ClientGitFileEntry[]
  readonly untracked: readonly ClientGitFileEntry[]
  readonly conflicts: readonly ClientGitFileEntry[]
  readonly totalChanged: number
  readonly isClean: boolean
}

export interface ClientGitDiff {
  readonly filePath: string
  readonly staged: boolean
  readonly diff: string
  readonly truncated: boolean
  readonly binary: boolean
  readonly lineCount: number
}

export interface ClientGitBranch {
  readonly name: string
  readonly current: boolean
  readonly headSha: string
  readonly subject: string
  readonly upstream?: string
}

export interface ClientGitCommit {
  readonly sha: string
  readonly shortSha: string
  readonly subject: string
  readonly author: string
  readonly relativeTime: string
}

export interface ClientWorktreeEntry {
  readonly path: string
  readonly head: string
  readonly branch: string | null
  readonly detached: boolean
  readonly isMain: boolean
  readonly isCurrent: boolean
  readonly state: WorktreeState
  readonly dirtyCount: number
  readonly estimatedBytes: number
  readonly prunable: boolean
  readonly locked: boolean
}

export interface ClientWorktreeList {
  readonly mainRepoRoot: string
  readonly baseBranch: string
  readonly items: readonly ClientWorktreeEntry[]
  readonly totalCount: number
  readonly totalEstimatedBytes: number
  readonly safeReclaimableCount: number
}

export interface ClientConflictState {
  readonly kind: ConflictKind
  readonly files: readonly string[]
  readonly cwd: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly aiPrompt: string
}

export interface ClientMergeResult {
  readonly ok: boolean
  readonly strategy: MergeStrategy
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly stage?: string
  readonly code?: string
  readonly error?: string
  readonly exitCode?: number
  readonly outputTail?: string
  readonly conflict?: ClientConflictState
  readonly commitSha?: string
  readonly worktreeRemoved?: boolean
  readonly branchDeleted?: boolean
  readonly branchDeleteSkippedReason?: string
}

export interface ClientPrStatus {
  readonly available: boolean
  readonly remoteType: RemoteType
  readonly pr: {
    readonly number: number
    readonly title: string
    readonly url: string
    readonly state: string
    readonly isDraft: boolean
    readonly headRefName?: string
    readonly baseRefName?: string
  } | null
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return idx === 0 ? `${Math.round(val)} ${units[idx]}` : `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`
}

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
 * Resolve active sessionId and working directory strictly compatible with
 * real DSH v0.2.2-rc.5 runtime contracts:
 * - `SessionSnapshot` (`useSession`) carries `sessionId` & `blank` without `.cwd`.
 * - `cwd` lives on `SessionListState` (`useSessions`: `byId[sessionId].cwd` / `items`)
 *   and falls back to `WorkspaceSnapshot` (`useWorkspaces`: `items[].path` matching `sessionIds`).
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

export class GitWorkbenchClientHub {
  private csrfToken: string = ''
  private readonly fetchImpl: FetchLike
  private readonly listeners = new Set<() => void>()
  private readonly composerInjectors = new Map<string, (text: string) => boolean>()
  private readonly inspectCache = new Map<string, { readonly data: ClientGitInspect; readonly at: number }>()
  private readonly inspectInFlight = new Map<string, Promise<ClientGitInspect>>()
  private activeSessionId: string | undefined
  private activeCwd: string = ''
  private cwdOverride: string = ''
  private requestedSubTab: 'changes' | 'merge' | 'worktrees' | null = null

  constructor(fetchImpl?: FetchLike) {
    this.fetchImpl = fetchImpl
      ? (input, init) => fetchImpl(input, init)
      : (input, init) => globalThis.fetch(input, init)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  invalidateInspectCache(cwd?: string): void {
    if (cwd) {
      this.inspectCache.delete(cwd)
    } else {
      this.inspectCache.clear()
    }
  }

  notify(): void {
    this.inspectCache.clear()
    for (const fn of this.listeners) {
      try { fn() } catch { /* ignore */ }
    }
  }

  requestSubTab(tab: 'changes' | 'merge' | 'worktrees'): void {
    this.requestedSubTab = tab
    this.notify()
  }

  consumeRequestedSubTab(): 'changes' | 'merge' | 'worktrees' | null {
    const next = this.requestedSubTab
    this.requestedSubTab = null
    return next
  }

  setActiveSessionContext(sessionId: string | undefined, cwd: string | undefined): boolean {
    const nextCwd = typeof cwd === 'string' ? cwd.trim() : ''
    if (this.activeSessionId === sessionId && this.activeCwd === nextCwd) {
      return false
    }
    this.activeSessionId = sessionId
    this.activeCwd = nextCwd
    // Reset manual worktree view override only when the session or its backing cwd changed
    this.cwdOverride = ''
    this.notify()
    return true
  }

  setCwdOverride(nextCwd: string): void {
    this.cwdOverride = nextCwd.trim()
    this.notify()
  }

  getEffectiveCwd(): string {
    return this.cwdOverride || this.activeCwd
  }

  getActiveSessionId(): string | undefined {
    return this.activeSessionId
  }

  registerComposerInjector(sessionId: string, injector: (text: string) => boolean): () => void {
    this.composerInjectors.set(sessionId, injector)
    return () => {
      if (this.composerInjectors.get(sessionId) === injector) {
        this.composerInjectors.delete(sessionId)
      }
    }
  }

  injectPromptToComposer(text: string): boolean {
    if (this.activeSessionId) {
      const fn = this.composerInjectors.get(this.activeSessionId)
      if (fn && fn(text)) return true
    }
    for (const fn of this.composerInjectors.values()) {
      if (fn(text)) return true
    }
    // DOM fallback: populate active contenteditable composer if mounted
    if (typeof document !== 'undefined') {
      const editor = document.querySelector<HTMLElement>(
        '[data-composer-card] [contenteditable="true"], [data-composer-seat] [contenteditable="true"]',
      )
      if (editor) {
        editor.focus()
        editor.textContent = text
        editor.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
    }
    return false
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
    const resp = await this.fetchImpl(`${API_BASE}/csrf`, {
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
    const resp = await this.fetchImpl(`${API_BASE}${path}`, {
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
    const resp = await this.fetchImpl(`${API_BASE}${path}`, {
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
    if (!resp.ok) {
      throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${resp.status}`)
    }
    return data as unknown as T
  }

  inspect(cwd: string): Promise<ClientGitInspect> {
    return this.getJson<ClientGitInspect>(`/inspect?cwd=${encodeURIComponent(cwd)}`).then((res) => {
      this.inspectCache.set(cwd, { data: res, at: Date.now() })
      return res
    })
  }

  /**
   * Shared short-TTL + in-flight coalesced inspect so Header Pill & Composer
   * Branch/Worktree Pill never trigger duplicate HTTP calls for the same `cwd`.
   */
  inspectCached(cwd: string, ttlMs: number = 2500): Promise<ClientGitInspect> {
    const cached = this.inspectCache.get(cwd)
    if (cached && Date.now() - cached.at < ttlMs) {
      return Promise.resolve(cached.data)
    }
    const existing = this.inspectInFlight.get(cwd)
    if (existing) return existing
    const req = this.inspect(cwd).finally(() => {
      if (this.inspectInFlight.get(cwd) === req) {
        this.inspectInFlight.delete(cwd)
      }
    })
    this.inspectInFlight.set(cwd, req)
    return req
  }

  status(cwd: string): Promise<ClientGitStatus> {
    return this.getJson<ClientGitStatus>(`/status?cwd=${encodeURIComponent(cwd)}`)
  }

  diff(cwd: string, file: string, staged: boolean): Promise<ClientGitDiff> {
    return this.getJson<ClientGitDiff>(
      `/diff?cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(file)}&staged=${staged ? '1' : '0'}`,
    )
  }

  branches(cwd: string): Promise<{ readonly currentBranch: string; readonly branches: readonly ClientGitBranch[] }> {
    return this.getJson(`/branches?cwd=${encodeURIComponent(cwd)}`)
  }

  commits(cwd: string, base?: string): Promise<{ readonly baseBranch: string; readonly commits: readonly ClientGitCommit[] }> {
    const basePart = base ? `&base=${encodeURIComponent(base)}` : ''
    return this.getJson(`/commits?cwd=${encodeURIComponent(cwd)}${basePart}`)
  }

  worktrees(cwd: string): Promise<ClientWorktreeList> {
    return this.getJson<ClientWorktreeList>(`/worktrees?cwd=${encodeURIComponent(cwd)}`)
  }

  prStatus(cwd: string): Promise<ClientPrStatus> {
    return this.getJson<ClientPrStatus>(`/pr?cwd=${encodeURIComponent(cwd)}`)
  }

  stage(cwd: string, files: readonly string[] | 'all'): Promise<ClientGitStatus> {
    return this.postJson<ClientGitStatus>('/stage', { cwd, files })
  }

  unstage(cwd: string, files: readonly string[] | 'all'): Promise<ClientGitStatus> {
    return this.postJson<ClientGitStatus>('/unstage', { cwd, files })
  }

  discard(cwd: string, files: readonly string[]): Promise<ClientGitStatus> {
    return this.postJson<ClientGitStatus>('/discard', { cwd, files })
  }

  commit(cwd: string, message: string, amend: boolean): Promise<{ readonly ok: boolean; readonly sha: string }> {
    return this.postJson('/commit', { cwd, message, amend })
  }

  generateCommitMessage(cwd: string, sessionId?: string): Promise<{ readonly ok: boolean; readonly message?: string; readonly error?: string }> {
    return this.postJson('/generate-commit-message', { cwd, ...(sessionId ? { sessionId } : {}) })
  }

  switchBranch(cwd: string, branch: string): Promise<{ readonly ok: boolean; readonly branch: string }> {
    return this.postJson('/switch-branch', { cwd, branch })
  }

  createWorktree(cwd: string, branch: string, baseBranch?: string): Promise<{ readonly ok: boolean; readonly path: string; readonly branch: string }> {
    return this.postJson('/create-worktree', { cwd, branch, ...(baseBranch ? { baseBranch } : {}) })
  }

  mergeLocal(
    cwd: string,
    params: {
      readonly sourceBranch: string
      readonly targetBranch: string
      readonly strategy: MergeStrategy
      readonly gateCmd?: string
      readonly cleanupAfterMerge?: boolean
    },
  ): Promise<ClientMergeResult> {
    return this.postJson<ClientMergeResult>('/merge-local', { cwd, ...params })
  }

  abortOperation(cwd: string): Promise<{ readonly ok: boolean; readonly aborted: boolean }> {
    return this.postJson('/abort', { cwd })
  }

  pruneSafeWorktrees(cwd: string): Promise<{ readonly ok: boolean; readonly removed: readonly string[] }> {
    return this.postJson('/worktrees/prune', { cwd })
  }

  removeWorktree(
    cwd: string,
    worktreePath: string,
    options?: { readonly force?: boolean; readonly deleteBranch?: boolean },
  ): Promise<{ readonly ok: boolean; readonly removed: boolean }> {
    return this.postJson('/worktrees/remove', {
      cwd,
      worktreePath,
      force: Boolean(options?.force),
      deleteBranch: Boolean(options?.deleteBranch),
    })
  }

  createPr(
    cwd: string,
    params: { readonly title: string; readonly body?: string; readonly baseBranch?: string; readonly draft?: boolean },
  ): Promise<{ readonly ok: boolean; readonly url: string }> {
    return this.postJson('/pr/create', { cwd, ...params })
  }
}

export function createGitWorkbenchClientHub(fetchImpl?: FetchLike): GitWorkbenchClientHub {
  return new GitWorkbenchClientHub(fetchImpl)
}

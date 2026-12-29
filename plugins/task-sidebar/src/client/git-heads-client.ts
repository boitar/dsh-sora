/**
 * Lightweight browser-safe batch Git branch/worktree resolver for
 * `@dsh-sora/dsh-task-sidebar`.
 *
 * Calls `GET ./api/dsh-sora/git-workbench/csrf` and
 * `POST ./api/dsh-sora/git-workbench/resolve-heads` using a free-function
 * `globalThis.fetch` wrapper (never binding `this` to the client instance).
 * Degrades silently without errors when the Git Workbench endpoint is absent.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/git-heads-client
 */

export const GIT_WORKBENCH_API_BASE = './api/dsh-sora/git-workbench'
export const GIT_WORKBENCH_CUSTOM_HEADER = 'X-DSH-Sora-Git-Workbench'
export const GIT_WORKBENCH_CSRF_HEADER = 'X-DSH-Sora-Git-Workbench-CSRF'
export const GIT_WORKBENCH_CHANGED_EVENT = 'dsh-sora/git-workbench-changed'

export const DEFAULT_GIT_HEADS_TTL_MS = 15_000
export const MAX_RESOLVE_HEADS_BATCH = 100
export const UNAVAILABLE_BACKOFF_MS = 60_000

export type SidebarGitConflictKind = 'none' | 'merging' | 'rebasing' | 'cherry-picking'

export interface SidebarGitHeadInfo {
  readonly isGitRepo: boolean
  readonly cwd: string
  readonly repoRoot?: string
  readonly mainRepoRoot?: string
  readonly currentBranch?: string
  readonly detached?: boolean
  readonly isWorktree?: boolean
  readonly worktreeName?: string
  readonly conflictKind: SidebarGitConflictKind
  readonly partial?: boolean
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

interface CacheEntry {
  readonly info: SidebarGitHeadInfo | null
  readonly at: number
}

export interface SidebarGitHeadsClientOptions {
  readonly fetchImpl?: FetchLike
  readonly ttlMs?: number
  readonly unavailableBackoffMs?: number
}

export function collectVisibleSessionCwds(
  sessions: ReadonlyArray<{
    readonly cwd?: string | null
    readonly workspacePath?: string | null
    readonly blank?: boolean
    readonly selected?: boolean
  }>,
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const s of sessions) {
    if (!s || (s.blank && !s.selected)) continue
    const effective = (typeof s.cwd === 'string' && s.cwd.trim())
      || (typeof s.workspacePath === 'string' && s.workspacePath.trim())
      || ''
    if (!effective || seen.has(effective)) continue
    seen.add(effective)
    result.push(effective)
  }
  return result
}

function normalizeHeadInfo(raw: unknown, fallbackCwd: string): SidebarGitHeadInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.isGitRepo !== true) return null
  const conflictKind: SidebarGitConflictKind =
    obj.conflictKind === 'merging' ||
    obj.conflictKind === 'rebasing' ||
    obj.conflictKind === 'cherry-picking'
      ? obj.conflictKind
      : 'none'
  return {
    isGitRepo: true,
    cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : fallbackCwd,
    ...(typeof obj.repoRoot === 'string' ? { repoRoot: obj.repoRoot } : {}),
    ...(typeof obj.mainRepoRoot === 'string' ? { mainRepoRoot: obj.mainRepoRoot } : {}),
    ...(typeof obj.currentBranch === 'string' ? { currentBranch: obj.currentBranch } : {}),
    ...(typeof obj.detached === 'boolean' ? { detached: obj.detached } : {}),
    ...(typeof obj.isWorktree === 'boolean' ? { isWorktree: obj.isWorktree } : {}),
    ...(typeof obj.worktreeName === 'string' ? { worktreeName: obj.worktreeName } : {}),
    conflictKind,
    ...(typeof obj.partial === 'boolean' ? { partial: obj.partial } : {}),
  }
}

export class SidebarGitHeadsClient {
  private readonly fetchImpl: FetchLike | null
  private readonly ttlMs: number
  private readonly unavailableBackoffMs: number
  private readonly cache = new Map<string, CacheEntry>()
  private readonly listeners = new Set<() => void>()
  private snapshot: Readonly<Record<string, SidebarGitHeadInfo>> = {}
  private csrfToken: string = ''
  private unavailableUntil: number = 0
  private requestGen: number = 0

  constructor(options: SidebarGitHeadsClientOptions = {}) {
    if (typeof options.fetchImpl === 'function') {
      const customFetch = options.fetchImpl
      this.fetchImpl = (input, init) => customFetch(input, init)
    } else if (typeof globalThis.fetch === 'function') {
      this.fetchImpl = (input, init) => globalThis.fetch(input, init)
    } else {
      this.fetchImpl = null
    }
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_GIT_HEADS_TTL_MS
    this.unavailableBackoffMs =
      typeof options.unavailableBackoffMs === 'number' && options.unavailableBackoffMs >= 0
        ? options.unavailableBackoffMs
        : UNAVAILABLE_BACKOFF_MS
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot(): Readonly<Record<string, SidebarGitHeadInfo>> {
    return this.snapshot
  }

  invalidate(cwd?: string): void {
    const key = typeof cwd === 'string' ? cwd.trim() : ''
    if (key) {
      this.cache.delete(key)
    } else {
      this.cache.clear()
    }
    // Allow immediate recovery after explicit invalidation
    this.unavailableUntil = 0
  }

  private emitSnapshot(): void {
    const next: Record<string, SidebarGitHeadInfo> = {}
    for (const [cwd, entry] of this.cache.entries()) {
      if (entry.info && entry.info.isGitRepo) {
        next[cwd] = entry.info
      }
    }
    this.snapshot = next
    for (const fn of this.listeners) {
      try { fn() } catch { /* ignore */ }
    }
  }

  private captureCsrf(resp: Response, data: Record<string, unknown> | null): void {
    const hdr =
      resp.headers?.get?.(GIT_WORKBENCH_CSRF_HEADER) ??
      resp.headers?.get?.(GIT_WORKBENCH_CSRF_HEADER.toLowerCase())
    if (typeof hdr === 'string' && hdr.length > 0) {
      this.csrfToken = hdr
    } else if (data && typeof data.csrfToken === 'string' && data.csrfToken.length > 0) {
      this.csrfToken = data.csrfToken
    }
  }

  private async ensureCsrf(fetchFn: FetchLike): Promise<string | null> {
    if (this.csrfToken) return this.csrfToken
    try {
      const resp = await fetchFn(`${GIT_WORKBENCH_API_BASE}/csrf`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { [GIT_WORKBENCH_CUSTOM_HEADER]: '1' },
        cache: 'no-store',
      })
      if (resp.status === 404 || resp.status === 405 || resp.status === 501 || resp.status === 503) {
        this.unavailableUntil = Date.now() + this.unavailableBackoffMs
        return null
      }
      const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      this.captureCsrf(resp, data)
      if (!resp.ok || !this.csrfToken) {
        return null
      }
      return this.csrfToken
    } catch {
      this.unavailableUntil = Date.now() + this.unavailableBackoffMs
      return null
    }
  }

  private async fetchBatch(
    fetchFn: FetchLike,
    chunk: readonly string[],
    allowCsrfRetry: boolean = true,
  ): Promise<Record<string, unknown> | null> {
    const token = await this.ensureCsrf(fetchFn)
    if (!token) return null
    try {
      const resp = await fetchFn(`${GIT_WORKBENCH_API_BASE}/resolve-heads`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          [GIT_WORKBENCH_CUSTOM_HEADER]: '1',
          [GIT_WORKBENCH_CSRF_HEADER]: token,
        },
        body: JSON.stringify({ cwds: chunk }),
      })
      if (resp.status === 403 && allowCsrfRetry) {
        this.csrfToken = ''
        return this.fetchBatch(fetchFn, chunk, false)
      }
      if (resp.status === 404 || resp.status === 405 || resp.status === 501 || resp.status === 503) {
        this.unavailableUntil = Date.now() + this.unavailableBackoffMs
        return null
      }
      const data = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      this.captureCsrf(resp, data)
      if (!resp.ok || !data || data.ok === false || !data.heads || typeof data.heads !== 'object') {
        return null
      }
      return data.heads as Record<string, unknown>
    } catch {
      this.unavailableUntil = Date.now() + this.unavailableBackoffMs
      return null
    }
  }

  async resolveCwds(
    rawCwds: readonly string[],
    options?: { readonly force?: boolean },
  ): Promise<Readonly<Record<string, SidebarGitHeadInfo>>> {
    const fetchFn = this.fetchImpl ?? (typeof globalThis.fetch === 'function'
      ? (input: string, init?: RequestInit) => globalThis.fetch(input, init)
      : null)
    if (!fetchFn) return this.snapshot

    const now = Date.now()
    if (!options?.force && now < this.unavailableUntil) {
      return this.snapshot
    }

    const force = Boolean(options?.force)
    const toFetch: string[] = []
    const seen = new Set<string>()
    for (const raw of rawCwds) {
      if (typeof raw !== 'string') continue
      const key = raw.trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      const cached = this.cache.get(key)
      if (force || !cached || now - cached.at >= this.ttlMs) {
        toFetch.push(key)
      }
    }

    if (toFetch.length === 0) {
      return this.snapshot
    }

    const gen = ++this.requestGen
    let updated = false

    for (let i = 0; i < toFetch.length; i += MAX_RESOLVE_HEADS_BATCH) {
      const chunk = toFetch.slice(i, i + MAX_RESOLVE_HEADS_BATCH)
      const heads = await this.fetchBatch(fetchFn, chunk)
      // Drop stale out-of-order responses
      if (gen !== this.requestGen) {
        return this.snapshot
      }
      if (!heads) {
        break
      }
      const ts = Date.now()
      for (const cwd of chunk) {
        const parsed = normalizeHeadInfo(heads[cwd], cwd)
        const prev = this.cache.get(cwd)?.info ?? null
        this.cache.set(cwd, { info: parsed, at: ts })
        if (
          prev?.currentBranch !== parsed?.currentBranch ||
          prev?.isWorktree !== parsed?.isWorktree ||
          prev?.detached !== parsed?.detached ||
          prev?.conflictKind !== parsed?.conflictKind ||
          prev?.isGitRepo !== parsed?.isGitRepo
        ) {
          updated = true
        }
      }
    }

    if (updated && gen === this.requestGen) {
      this.emitSnapshot()
    }
    return this.snapshot
  }
}

export function createSidebarGitHeadsClient(
  options: SidebarGitHeadsClientOptions = {},
): SidebarGitHeadsClient {
  return new SidebarGitHeadsClient(options)
}

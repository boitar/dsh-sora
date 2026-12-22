/**
 * Atomic, serialized, owner-scoped JSON state store for `@dsh-sora/dsh-task-sidebar`.
 * Persists to `$DSH_HOME/task-sidebar-state.json` with mode `0600` (POSIX),
 * same-directory temp file + `fsync` + `rename`, and optimistic locking (`revision`).
 *
 * @module @dsh-sora/dsh-task-sidebar/state-store
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  MAX_PINNED_WORKSPACES,
  TASK_SIDEBAR_STATE_VERSION,
  applyStatePatch,
  createDefaultPrefs,
  createDefaultState,
  isValidIsoUtc,
  isWorkspaceSortBy,
  type SortDirection,
  type TaskSessionMeta,
  type TaskSidebarPatchPayload,
  type TaskSidebarState,
  type ViewMode,
  type WorkspaceSortBy,
} from './core/rules.ts'

export const STATE_FILENAME = 'task-sidebar-state.json'

const SHARED_TASK_SIDEBAR_LOCK_SYMBOL = Symbol.for('dsh-sora.task-sidebar-state-lock.v1')

function getSharedTaskSidebarStateLocks(): Map<string, Promise<void>> {
  const g = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
  let map = g[SHARED_TASK_SIDEBAR_LOCK_SYMBOL]
  if (!(map instanceof Map)) {
    map = new Map<string, Promise<void>>()
    g[SHARED_TASK_SIDEBAR_LOCK_SYMBOL] = map
  }
  return map
}

export function normalizeTaskSidebarLockKey(statePath: string): string {
  const resolved = resolve(statePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function withSharedStateLock<T>(statePath: string, fn: () => Promise<T>): Promise<T> {
  const pathLocks = getSharedTaskSidebarStateLocks()
  const key = normalizeTaskSidebarLockKey(statePath)
  const prev = pathLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const tail = prev.then(() => next, () => next)
  pathLocks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (pathLocks.get(key) === tail) {
      pathLocks.delete(key)
    }
  }
}

function sanitizeLoadedState(
  raw: unknown,
  defaultViewMode: ViewMode,
): TaskSidebarState {
  const fallback = createDefaultState(defaultViewMode)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback
  const obj = raw as Record<string, unknown>

  const revision =
    typeof obj.revision === 'number' && Number.isInteger(obj.revision) && obj.revision >= 0
      ? obj.revision
      : 0

  const defaults = createDefaultPrefs(defaultViewMode)
  const rawPrefs =
    obj.prefs && typeof obj.prefs === 'object' && !Array.isArray(obj.prefs)
      ? (obj.prefs as Record<string, unknown>)
      : {}

  const viewMode: ViewMode =
    rawPrefs.viewMode === 'workspace' || rawPrefs.viewMode === 'status'
      ? rawPrefs.viewMode
      : defaults.viewMode

  const sortDirection: SortDirection =
    rawPrefs.sortDirection === 'asc' || rawPrefs.sortDirection === 'desc'
      ? rawPrefs.sortDirection
      : defaults.sortDirection

  const projectFilter: string[] = []
  if (Array.isArray(rawPrefs.projectFilter)) {
    const seen = new Set<string>()
    for (const item of rawPrefs.projectFilter) {
      if (typeof item === 'string' && item.length > 0 && item.length <= 512 && !seen.has(item)) {
        seen.add(item)
        projectFilter.push(item)
        if (projectFilter.length >= 200) break
      }
    }
  }

  const pinnedWorkspaceIds: string[] = []
  if (Array.isArray(rawPrefs.pinnedWorkspaceIds)) {
    const seen = new Set<string>()
    for (const item of rawPrefs.pinnedWorkspaceIds) {
      if (typeof item === 'string' && item.trim().length > 0 && item.length <= 512 && !seen.has(item)) {
        seen.add(item)
        pinnedWorkspaceIds.push(item)
        if (pinnedWorkspaceIds.length >= MAX_PINNED_WORKSPACES) break
      }
    }
  }

  const pinDefaultWorkspaceTop: boolean =
    typeof rawPrefs.pinDefaultWorkspaceTop === 'boolean'
      ? rawPrefs.pinDefaultWorkspaceTop
      : defaults.pinDefaultWorkspaceTop

  const workspaceSortBy: WorkspaceSortBy = isWorkspaceSortBy(rawPrefs.workspaceSortBy)
    ? rawPrefs.workspaceSortBy
    : defaults.workspaceSortBy

  const workspaceSortDirection: SortDirection =
    rawPrefs.workspaceSortDirection === 'asc' || rawPrefs.workspaceSortDirection === 'desc'
      ? rawPrefs.workspaceSortDirection
      : defaults.workspaceSortDirection

  const sessions: Record<string, TaskSessionMeta> = {}
  if (obj.sessions && typeof obj.sessions === 'object' && !Array.isArray(obj.sessions)) {
    let count = 0
    for (const [sid, val] of Object.entries(obj.sessions as Record<string, unknown>)) {
      if (count >= 50_000) break
      if (!sid || sid === '__proto__' || sid === 'constructor' || sid === 'prototype') continue
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue
      const m = val as Record<string, unknown>
      const snoozedUntil =
        m.snoozedUntil === 'inf' || isValidIsoUtc(m.snoozedUntil) ? m.snoozedUntil : null
      const settledAt = isValidIsoUtc(m.settledAt) ? m.settledAt : null
      if (snoozedUntil !== null || settledAt !== null) {
        sessions[sid] = { snoozedUntil, settledAt }
        count += 1
      }
    }
  }

  return {
    version: TASK_SIDEBAR_STATE_VERSION,
    revision,
    prefs: {
      viewMode,
      showWorking:
        typeof rawPrefs.showWorking === 'boolean' ? rawPrefs.showWorking : defaults.showWorking,
      showArchivedInWorkspace:
        typeof rawPrefs.showArchivedInWorkspace === 'boolean'
          ? rawPrefs.showArchivedInWorkspace
          : defaults.showArchivedInWorkspace,
      autoNext: typeof rawPrefs.autoNext === 'boolean' ? rawPrefs.autoNext : defaults.autoNext,
      sortDirection,
      projectFilter,
      pinnedWorkspaceIds,
      pinDefaultWorkspaceTop,
      workspaceSortBy,
      workspaceSortDirection,
    },
    sessions,
  }
}

async function atomicWriteJsonFile(targetPath: string, payload: unknown): Promise<void> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tmpName = `.${STATE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const tmpPath = join(dir, tmpName)
  const content = `${JSON.stringify(payload, null, 2)}\n`

  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tmpPath, 'wx', 0o600)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, targetPath)
  } catch (err) {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // ignore close error
      }
    }
    try {
      await unlink(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export type ApplyPatchOutcome =
  | { readonly status: 'ok'; readonly state: TaskSidebarState }
  | { readonly status: 'conflict'; readonly current: TaskSidebarState }
  | { readonly status: 'invalid'; readonly error: string }

export class TaskSidebarStateStore {
  readonly filePath: string
  readonly defaultViewMode: ViewMode
  private cached: TaskSidebarState | null = null
  private cachedSig: string | null = null

  constructor(dshHome: string, defaultViewMode: ViewMode = 'status') {
    this.filePath = resolve(dshHome, STATE_FILENAME)
    this.defaultViewMode = defaultViewMode === 'workspace' ? 'workspace' : 'status'
  }

  private async readFileSig(): Promise<string | null> {
    try {
      const st = await stat(this.filePath)
      return `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch {
      return null
    }
  }

  private async readFromDiskUnlocked(forceFresh: boolean = false): Promise<TaskSidebarState> {
    const sig = await this.readFileSig()
    if (!forceFresh && this.cached && sig !== null && sig === this.cachedSig) return this.cached
    if (!forceFresh && this.cached && sig === null && this.cachedSig === null) return this.cached
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      this.cached = sanitizeLoadedState(parsed, this.defaultViewMode)
      this.cachedSig = sig
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        // Corrupted or unreadable file falls back safely to defaults
      }
      this.cached = createDefaultState(this.defaultViewMode)
      this.cachedSig = null
    }
    return this.cached
  }

  async getState(): Promise<TaskSidebarState> {
    return withSharedStateLock(this.filePath, () => this.readFromDiskUnlocked())
  }

  async applyPatch(patch: TaskSidebarPatchPayload): Promise<ApplyPatchOutcome> {
    return withSharedStateLock(this.filePath, async () => {
      const current = await this.readFromDiskUnlocked(true)
      if (patch.baseRevision !== current.revision) {
        return { status: 'conflict', current }
      }
      const applied = applyStatePatch(current, patch, true)
      if (!applied.ok) {
        return { status: 'invalid', error: applied.error }
      }
      await atomicWriteJsonFile(this.filePath, applied.state)
      this.cached = applied.state
      this.cachedSig = await this.readFileSig()
      return { status: 'ok', state: applied.state }
    })
  }
}

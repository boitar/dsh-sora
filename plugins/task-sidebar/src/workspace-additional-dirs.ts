/**
 * Secure per-workspace additional directories persistence, Host HTTP API,
 * live `sandboxPolicy.registerWritableRoot` lifecycle management, M4
 * `sessionGrants` invalidation linkage, and full-mode `systemPrompt.context`
 * injection for `@dsh-sora/dsh-task-sidebar`.
 *
 * Persists independently to `$DSH_HOME/workspace-additional-dirs.json` (mode `0600`
 * on POSIX, same-directory temp file + `fsync` + `rename`) without modifying
 * upstream `workspaces.json`.
 *
 * @module @dsh-sora/dsh-task-sidebar/workspace-additional-dirs
 */

import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const API_WORKSPACE_ADDITIONAL_DIRS_PATH = '/api/dsh-sora/workspace-additional-dirs'
export const ADDITIONAL_DIRS_FILENAME = 'workspace-additional-dirs.json'
export const ADDITIONAL_DIRS_VERSION = 1 as const
export const MAX_ADDITIONAL_DIRS_BODY_BYTES = 4 * 1024 // 4 KiB hard cap
export const MAX_ADDITIONAL_DIRS_PER_WORKSPACE = 20
export const MAX_ADDITIONAL_DIR_WORKSPACES = 500
export const MAX_ADDITIONAL_DIR_PATH_LENGTH = 1024
export const ADDITIONAL_DIRS_PROMPT_CONTEXT_NAME = 'dsh-sora:workspace-additional-dirs'
export const ADDITIONAL_DIRS_PROMPT_CONTEXT_ORDER = 112

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WIN_DEVICE_NAMESPACE_RE = /^(?:\\\\|\/\/)[?.](?:\\|\/|$)/
const POSIX_ROOT_RE = /^\/+$/
const WIN_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]*$/
const WIN_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)/
const UNC_ROOT_ONLY_RE = /^(?:\\\\|\/\/)[^\\/]+(?:[\\/]+[^\\/]+)?[\\/]*$/

const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const SHARED_ADDITIONAL_DIRS_LOCK_SYMBOL = Symbol.for(
  'dsh-sora.workspace-additional-dirs-lock.v1',
)

function getSharedLocks(): Map<string, Promise<void>> {
  const g = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
  let map = g[SHARED_ADDITIONAL_DIRS_LOCK_SYMBOL]
  if (!(map instanceof Map)) {
    map = new Map<string, Promise<void>>()
    g[SHARED_ADDITIONAL_DIRS_LOCK_SYMBOL] = map
  }
  return map
}

function normalizeLockKey(filePath: string): string {
  const abs = resolve(filePath)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

async function withSharedFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const locks = getSharedLocks()
  const key = normalizeLockKey(filePath)
  const prev = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const tail = prev.then(() => next, () => next)
  locks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === tail) {
      locks.delete(key)
    }
  }
}

export function isValidWorkspaceId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 256) return false
  if (trimmed !== value) return false
  if (CONTROL_CHARS_RE.test(trimmed)) return false
  if (FORBIDDEN_RECORD_KEYS.has(trimmed)) return false
  return true
}

export function isWindowsDeviceNamespace(raw: string): boolean {
  return WIN_DEVICE_NAMESPACE_RE.test(raw)
}

export function isFilesystemRootPath(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (POSIX_ROOT_RE.test(trimmed)) return true
  if (WIN_DRIVE_ROOT_RE.test(trimmed)) return true
  if (UNC_ROOT_ONLY_RE.test(trimmed)) return true
  return false
}

export function normalizeDirComparisonKey(rawPath: string): string {
  let normalized = resolve(rawPath).replace(/[\\/]+$/, '')
  if (!normalized) normalized = rawPath
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Pure syntactic validation for a workspace additional directory path.
 * Rejects empty strings, control characters / NUL bytes, Windows device
 * namespaces (`\\?\`, `\\.\`), relative paths, drive-relative paths, and
 * filesystem roots (`/`, `C:\`, `\\server\share`).
 */
export function validateRawAdditionalDirPath(
  raw: unknown,
  options: { readonly requireHostAbsolute?: boolean } = {},
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Directory path must be a string' }
  }
  if (raw.length === 0 || raw.length > MAX_ADDITIONAL_DIR_PATH_LENGTH) {
    return {
      ok: false,
      error: `Directory path must be between 1 and ${MAX_ADDITIONAL_DIR_PATH_LENGTH} characters`,
    }
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: 'Directory path must not contain NUL or control characters' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: 'Directory path must not be empty' }
  }
  if (isWindowsDeviceNamespace(trimmed)) {
    return { ok: false, error: 'Windows device namespace paths are not allowed' }
  }
  if (WIN_DRIVE_RELATIVE_RE.test(trimmed)) {
    return { ok: false, error: 'Drive-relative paths are not allowed' }
  }
  if (isFilesystemRootPath(trimmed)) {
    return { ok: false, error: 'Filesystem root directories cannot be added as additional folders' }
  }
  const looksAbsolute =
    trimmed.startsWith('/')
    || WIN_DRIVE_ABS_RE.test(trimmed)
    || UNC_PREFIX_RE.test(trimmed)
  if (!looksAbsolute) {
    return { ok: false, error: 'Directory path must be absolute' }
  }
  if (options.requireHostAbsolute !== false && !isAbsolute(trimmed)) {
    return { ok: false, error: 'Directory path must be an absolute path on this host' }
  }
  return { ok: true, path: trimmed }
}

/**
 * Validate on-disk existence and directory type via `lstat` + `realpath`,
 * rejecting symlinks, non-directories, filesystem roots, and duplicates of the
 * workspace primary root.
 */
export async function validateAndCanonicalizeAdditionalDir(
  raw: unknown,
  primaryWorkspaceRoot?: string | null,
): Promise<{ readonly ok: true; readonly canonicalPath: string } | { readonly ok: false; readonly error: string }> {
  const syntax = validateRawAdditionalDirPath(raw, { requireHostAbsolute: true })
  if (!syntax.ok) return syntax

  // Strip trailing separators before lstat so POSIX never dereferences a symlink leaf
  const statTarget = syntax.path.replace(/[\\/]+$/, '')
  if (!statTarget || isFilesystemRootPath(statTarget)) {
    return { ok: false, error: 'Filesystem root directories cannot be added as additional folders' }
  }

  let targetStat
  try {
    targetStat = await lstat(statTarget)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, error: 'Directory does not exist' }
    }
    return { ok: false, error: 'Failed to inspect directory path' }
  }

  if (targetStat.isSymbolicLink()) {
    return { ok: false, error: 'Symlink directories are not allowed; use the canonical directory path' }
  }
  if (!targetStat.isDirectory()) {
    return { ok: false, error: 'Path must point to an existing directory' }
  }

  let canonical: string
  try {
    canonical = await realpath(statTarget)
  } catch {
    return { ok: false, error: 'Failed to resolve canonical directory path' }
  }

  const canonicalSyntax = validateRawAdditionalDirPath(canonical, { requireHostAbsolute: true })
  if (!canonicalSyntax.ok) {
    return { ok: false, error: canonicalSyntax.error }
  }

  try {
    const canonicalStat = await lstat(canonical)
    if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory()) {
      return { ok: false, error: 'Canonical path must be a real directory' }
    }
  } catch {
    return { ok: false, error: 'Failed to verify canonical directory' }
  }

  if (typeof primaryWorkspaceRoot === 'string' && primaryWorkspaceRoot.trim().length > 0) {
    let primaryCanonical = primaryWorkspaceRoot.trim()
    try {
      primaryCanonical = await realpath(primaryCanonical)
    } catch {
      primaryCanonical = resolve(primaryCanonical)
    }
    if (normalizeDirComparisonKey(canonical) === normalizeDirComparisonKey(primaryCanonical)) {
      return {
        ok: false,
        error: 'Additional folder cannot be identical to the project primary directory',
      }
    }
  }

  return { ok: true, canonicalPath: canonical }
}

export interface WorkspaceAdditionalDirsData {
  readonly version: typeof ADDITIONAL_DIRS_VERSION
  readonly workspaces: Readonly<Record<string, readonly string[]>>
}

function createEmptyData(): WorkspaceAdditionalDirsData {
  return { version: ADDITIONAL_DIRS_VERSION, workspaces: {} }
}

function sanitizeLoadedData(raw: unknown): WorkspaceAdditionalDirsData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createEmptyData()
  const obj = raw as Record<string, unknown>
  const rawMap = obj.workspaces
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return createEmptyData()

  const workspaces: Record<string, string[]> = {}
  let wsCount = 0
  for (const [wsId, rawList] of Object.entries(rawMap as Record<string, unknown>)) {
    if (wsCount >= MAX_ADDITIONAL_DIR_WORKSPACES) break
    if (!isValidWorkspaceId(wsId) || !Array.isArray(rawList)) continue
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const entry of rawList) {
      const checked = validateRawAdditionalDirPath(entry, { requireHostAbsolute: false })
      if (!checked.ok) continue
      const key = normalizeDirComparisonKey(checked.path)
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(checked.path)
      if (deduped.length >= MAX_ADDITIONAL_DIRS_PER_WORKSPACE) break
    }
    if (deduped.length > 0) {
      workspaces[wsId] = deduped
      wsCount += 1
    }
  }
  return { version: ADDITIONAL_DIRS_VERSION, workspaces }
}

function cloneData(data: WorkspaceAdditionalDirsData): WorkspaceAdditionalDirsData {
  const copy: Record<string, string[]> = {}
  for (const [wsId, list] of Object.entries(data.workspaces)) {
    copy[wsId] = [...list]
  }
  return { version: ADDITIONAL_DIRS_VERSION, workspaces: copy }
}

async function atomicWriteJsonFile(targetPath: string, payload: unknown): Promise<void> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tmpName = `.${ADDITIONAL_DIRS_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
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

export type AddAdditionalDirOutcome =
  | {
      readonly ok: true
      readonly workspaceId: string
      readonly dirs: readonly string[]
      readonly added: string
      readonly changed: boolean
      readonly workspaces: Readonly<Record<string, readonly string[]>>
    }
  | { readonly ok: false; readonly status: 400; readonly error: string }

export type RemoveAdditionalDirOutcome = {
  readonly ok: true
  readonly workspaceId: string
  readonly dirs: readonly string[]
  readonly removed: boolean
  readonly workspaces: Readonly<Record<string, readonly string[]>>
}

export class WorkspaceAdditionalDirsStore {
  readonly filePath: string
  private cached: WorkspaceAdditionalDirsData
  private cachedSig: string | null = null

  constructor(dshHome: string) {
    this.filePath = resolve(dshHome, ADDITIONAL_DIRS_FILENAME)
    this.cached = this.loadInitialSync()
  }

  private loadInitialSync(): WorkspaceAdditionalDirsData {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      return sanitizeLoadedData(JSON.parse(raw) as unknown)
    } catch {
      return createEmptyData()
    }
  }

  private async readFileSig(): Promise<string | null> {
    try {
      const st = await stat(this.filePath)
      return `${st.ino}:${st.size}:${st.mtimeMs}`
    } catch {
      return null
    }
  }

  private async readFromDiskUnlocked(forceFresh: boolean = false): Promise<WorkspaceAdditionalDirsData> {
    const sig = await this.readFileSig()
    if (!forceFresh && sig !== null && sig === this.cachedSig) return this.cached
    if (!forceFresh && sig === null && this.cachedSig === null) return this.cached
    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.cached = sanitizeLoadedData(JSON.parse(raw) as unknown)
      this.cachedSig = sig
    } catch {
      this.cached = createEmptyData()
      this.cachedSig = null
    }
    return this.cached
  }

  /** Synchronous read from the in-memory authoritative cache (for `session/created` and `systemPrompt.context`). */
  getAllSync(): Readonly<Record<string, readonly string[]>> {
    return cloneData(this.cached).workspaces
  }

  getForWorkspaceSync(workspaceId: string): readonly string[] {
    if (!isValidWorkspaceId(workspaceId)) return []
    const list = this.cached.workspaces[workspaceId]
    return list ? [...list] : []
  }

  async getAll(): Promise<WorkspaceAdditionalDirsData> {
    return withSharedFileLock(this.filePath, async () => cloneData(await this.readFromDiskUnlocked()))
  }

  async getForWorkspace(workspaceId: string): Promise<readonly string[]> {
    const all = await this.getAll()
    const list = all.workspaces[workspaceId]
    return list ? [...list] : []
  }

  async addDir(
    workspaceId: string,
    rawDirPath: unknown,
    primaryWorkspaceRoot?: string | null,
  ): Promise<AddAdditionalDirOutcome> {
    if (!isValidWorkspaceId(workspaceId)) {
      return { ok: false, status: 400, error: 'Invalid workspaceId' }
    }
    const validated = await validateAndCanonicalizeAdditionalDir(rawDirPath, primaryWorkspaceRoot)
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.error }
    }
    const canonical = validated.canonicalPath
    const targetKey = normalizeDirComparisonKey(canonical)

    return withSharedFileLock(this.filePath, async () => {
      const current = await this.readFromDiskUnlocked(true)
      const nextWorkspaces: Record<string, string[]> = {}
      for (const [k, v] of Object.entries(current.workspaces)) {
        nextWorkspaces[k] = [...v]
      }
      const existing = nextWorkspaces[workspaceId] ?? []
      const alreadyPresent = existing.some((d) => normalizeDirComparisonKey(d) === targetKey)
      if (alreadyPresent) {
        return {
          ok: true,
          workspaceId,
          dirs: [...existing],
          added: canonical,
          changed: false,
          workspaces: cloneData(current).workspaces,
        }
      }
      if (
        !(workspaceId in nextWorkspaces)
        && Object.keys(nextWorkspaces).length >= MAX_ADDITIONAL_DIR_WORKSPACES
      ) {
        return {
          ok: false,
          status: 400,
          error: `Maximum of ${MAX_ADDITIONAL_DIR_WORKSPACES} workspaces with additional folders reached`,
        }
      }
      if (existing.length >= MAX_ADDITIONAL_DIRS_PER_WORKSPACE) {
        return {
          ok: false,
          status: 400,
          error: `At most ${MAX_ADDITIONAL_DIRS_PER_WORKSPACE} additional folders per workspace are allowed`,
        }
      }

      const nextList = [...existing, canonical]
      nextWorkspaces[workspaceId] = nextList
      const nextData: WorkspaceAdditionalDirsData = {
        version: ADDITIONAL_DIRS_VERSION,
        workspaces: nextWorkspaces,
      }
      await atomicWriteJsonFile(this.filePath, nextData)
      this.cached = nextData
      this.cachedSig = await this.readFileSig()
      return {
        ok: true,
        workspaceId,
        dirs: [...nextList],
        added: canonical,
        changed: true,
        workspaces: cloneData(nextData).workspaces,
      }
    })
  }

  async removeDir(workspaceId: string, rawDirPath: string): Promise<RemoveAdditionalDirOutcome> {
    const trimmed = rawDirPath.trim()
    const matchKeys = new Set<string>([trimmed, normalizeDirComparisonKey(trimmed)])
    try {
      const resolvedReal = await realpath(trimmed)
      matchKeys.add(resolvedReal)
      matchKeys.add(normalizeDirComparisonKey(resolvedReal))
    } catch {
      // Allow removing stale/already-deleted directories without failing on ENOENT
    }

    return withSharedFileLock(this.filePath, async () => {
      const current = await this.readFromDiskUnlocked(true)
      const nextWorkspaces: Record<string, string[]> = {}
      for (const [k, v] of Object.entries(current.workspaces)) {
        nextWorkspaces[k] = [...v]
      }
      const existing = nextWorkspaces[workspaceId] ?? []
      const filtered = existing.filter(
        (d) => !matchKeys.has(d) && !matchKeys.has(normalizeDirComparisonKey(d)),
      )
      const removed = filtered.length !== existing.length
      if (!removed) {
        return {
          ok: true,
          workspaceId,
          dirs: [...existing],
          removed: false,
          workspaces: cloneData(current).workspaces,
        }
      }
      if (filtered.length === 0) {
        delete nextWorkspaces[workspaceId]
      } else {
        nextWorkspaces[workspaceId] = filtered
      }
      const nextData: WorkspaceAdditionalDirsData = {
        version: ADDITIONAL_DIRS_VERSION,
        workspaces: nextWorkspaces,
      }
      await atomicWriteJsonFile(this.filePath, nextData)
      this.cached = nextData
      this.cachedSig = await this.readFileSig()
      return {
        ok: true,
        workspaceId,
        dirs: [...filtered],
        removed: true,
        workspaces: cloneData(nextData).workspaces,
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Live Host Runtime Integration (sandboxPolicy + sessions + sessionGrants + systemPrompt)
// ---------------------------------------------------------------------------

export interface HostSessionLike {
  readonly id: string
  readonly workspaceId?: string
  readonly header?: {
    readonly cwd?: string
  }
}

export interface HostSessionsServiceLike {
  list?(): readonly HostSessionLike[]
  values?(): Iterable<HostSessionLike>
  get?(id: string): HostSessionLike | undefined
}

export interface HostWorkspaceRecordLike {
  readonly id: string
  readonly path: string
  readonly title?: string
  readonly isDefault?: boolean
  readonly sessionIds?: readonly string[]
}

export interface HostWorkspaceRegistryLike {
  readonly defaultWorkspaceId?: string
  readonly state?: { readonly defaultWorkspaceId?: string }
  get?(id: string): HostWorkspaceRecordLike | undefined
  list?(): readonly HostWorkspaceRecordLike[]
}

export interface HostSandboxPolicyServiceLike {
  registerWritableRoot?(session: HostSessionLike, directory: string): () => void
  resolve?(request?: { readonly session?: HostSessionLike }): {
    readonly mode?: string
    readonly workspaceRoot?: string
    readonly additionalWritableRoots?: readonly string[]
  }
}

export interface HostSessionGrantsServiceLike {
  invalidate?(session: HostSessionLike | undefined): void
  invalidateSession?(session: HostSessionLike | undefined): void
}

export interface HostSystemPromptAssembleContextLike {
  readonly agent?: {
    readonly session?: HostSessionLike
  }
}

export interface HostSystemPromptServiceLike {
  context?(spec: {
    readonly name: string
    readonly order: number
    readonly interpolate?: boolean
    readonly required?: boolean
    readonly text: string | ((context: HostSystemPromptAssembleContextLike) => string)
  }): () => void
}

export interface AdditionalDirsRuntimeEnv {
  readonly getSessions: () => HostSessionsServiceLike | undefined
  readonly getWorkspaceRegistry: () => HostWorkspaceRegistryLike | undefined
  readonly getSandboxPolicy: () => HostSandboxPolicyServiceLike | undefined
  readonly getSessionGrants: () => HostSessionGrantsServiceLike | undefined
}

function safeRealpathKeySync(dirPath: string): string {
  try {
    return normalizeDirComparisonKey(realpathSync(dirPath))
  } catch {
    return normalizeDirComparisonKey(dirPath)
  }
}

/**
 * Format model-visible runtime context describing mounted additional folders
 * across ALL sandbox modes (`read-only`, `workspace-write`, `danger-full-access`).
 */
export function formatAdditionalDirsPromptContext(
  dirs: readonly string[],
  sandboxMode?: string | null,
): string {
  if (!Array.isArray(dirs) || dirs.length === 0) return ''
  const serialized = JSON.stringify(dirs)
  if (sandboxMode === 'read-only') {
    return `Additional project folders attached to this workspace (read-only standing mode; inspect freely, modifications require approval/escalation): ${serialized}.`
  }
  if (sandboxMode === 'workspace-write') {
    return `Additional project folders attached to this workspace (writable by file tools; on Windows, terminal writes outside the primary workspace still require approval as needed): ${serialized}.`
  }
  if (sandboxMode === 'danger-full-access') {
    return `Additional project folders attached to this workspace (in project scope): ${serialized}.`
  }
  return `Additional project folders attached to this workspace: ${serialized}.`
}

interface TrackedSessionRoots {
  readonly session: HostSessionLike
  workspaceId: string | null
  readonly roots: Map<string, () => void>
}

export class WorkspaceAdditionalDirsRuntime {
  private readonly store: WorkspaceAdditionalDirsStore
  private readonly env: AdditionalDirsRuntimeEnv
  private readonly tracked = new Map<string, TrackedSessionRoots>()
  private disposed = false

  constructor(store: WorkspaceAdditionalDirsStore, env: AdditionalDirsRuntimeEnv) {
    this.store = store
    this.env = env
  }

  resolveWorkspaceIdForSession(session: HostSessionLike | undefined): string | null {
    if (!session || typeof session !== 'object') return null
    if (typeof session.workspaceId === 'string' && session.workspaceId.trim().length > 0) {
      return session.workspaceId.trim()
    }
    const registry = this.env.getWorkspaceRegistry()
    if (!registry || typeof registry.list !== 'function') return null

    let workspaces: readonly HostWorkspaceRecordLike[]
    try {
      workspaces = registry.list()
    } catch {
      return null
    }
    if (!Array.isArray(workspaces) || workspaces.length === 0) return null

    // 1. Direct membership match via sessionIds (must resolve uniquely; fail-closed on ambiguity)
    if (typeof session.id === 'string' && session.id.length > 0) {
      const sessionMatches: HostWorkspaceRecordLike[] = []
      for (const ws of workspaces) {
        if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(session.id)) {
          sessionMatches.push(ws)
        }
      }
      if (sessionMatches.length === 1) {
        return sessionMatches[0]!.id
      }
      if (sessionMatches.length > 1) {
        return null
      }
    }

    // 2. Canonical / normalized cwd match against workspace primary root (must match exactly 1 workspace; fail-closed otherwise)
    const cwd = session.header?.cwd
    if (typeof cwd === 'string' && cwd.trim().length > 0) {
      const cwdKey = safeRealpathKeySync(cwd.trim())
      const cwdRawKey = normalizeDirComparisonKey(cwd.trim())
      const cwdMatches: HostWorkspaceRecordLike[] = []
      for (const ws of workspaces) {
        if (typeof ws.path !== 'string' || !ws.path.trim()) continue
        const wsKey = safeRealpathKeySync(ws.path.trim())
        const wsRawKey = normalizeDirComparisonKey(ws.path.trim())
        if (cwdKey === wsKey || cwdRawKey === wsRawKey || cwdKey === wsRawKey || cwdRawKey === wsKey) {
          cwdMatches.push(ws)
        }
      }
      if (cwdMatches.length === 1) {
        return cwdMatches[0]!.id
      }
    }

    return null
  }

  getAdditionalDirsForSession(session: HostSessionLike | undefined): readonly string[] {
    if (this.disposed || !session) return []
    const wsId = this.resolveWorkspaceIdForSession(session)
    if (!wsId) return []
    return this.store.getForWorkspaceSync(wsId)
  }

  getPromptContextText(assembleCtx?: HostSystemPromptAssembleContextLike): string {
    if (this.disposed) return ''
    const session = assembleCtx?.agent?.session
    if (!session) return ''
    const dirs = this.getAdditionalDirsForSession(session)
    if (dirs.length === 0) return ''
    let mode: string | undefined
    try {
      mode = this.env.getSandboxPolicy()?.resolve?.({ session })?.mode
    } catch {
      mode = undefined
    }
    return formatAdditionalDirsPromptContext(dirs, mode)
  }

  private disposeTrackedEntry(sessionId: string): void {
    const entry = this.tracked.get(sessionId)
    if (!entry) return
    this.tracked.delete(sessionId)
    for (const disposer of entry.roots.values()) {
      try {
        disposer()
      } catch {
        // Never allow disposer failure to leak remaining cleanups
      }
    }
    entry.roots.clear()
  }

  syncSession(session: HostSessionLike | undefined): void {
    if (this.disposed || !session || typeof session.id !== 'string' || !session.id) return
    const sandboxPolicy = this.env.getSandboxPolicy()
    if (!sandboxPolicy || typeof sandboxPolicy.registerWritableRoot !== 'function') return

    const existing = this.tracked.get(session.id)
    if (existing && existing.session !== session) {
      this.disposeTrackedEntry(session.id)
    }

    const wsId = this.resolveWorkspaceIdForSession(session)
    const desiredDirs = wsId ? this.store.getForWorkspaceSync(wsId) : []
    const desiredSet = new Set(desiredDirs)

    let entry = this.tracked.get(session.id)
    if (!entry) {
      if (desiredSet.size === 0) return
      entry = { session, workspaceId: wsId, roots: new Map() }
      this.tracked.set(session.id, entry)
    } else {
      entry.workspaceId = wsId
    }

    // Dispose roots no longer attached to this workspace
    for (const [dir, disposer] of Array.from(entry.roots.entries())) {
      if (!desiredSet.has(dir)) {
        entry.roots.delete(dir)
        try {
          disposer()
        } catch {
          // ignore
        }
      }
    }

    // Register newly attached roots
    for (const dir of desiredSet) {
      if (entry.roots.has(dir)) continue
      try {
        const disposer = sandboxPolicy.registerWritableRoot(session, dir)
        if (typeof disposer === 'function') {
          entry.roots.set(dir, disposer)
        }
      } catch {
        // Ignore single invalid/stale directory registration so session stays healthy
      }
    }

    if (entry.roots.size === 0) {
      this.tracked.delete(session.id)
    }
  }

  disposeSession(session: HostSessionLike | undefined): void {
    if (!session || typeof session.id !== 'string' || !session.id) return
    this.disposeTrackedEntry(session.id)
  }

  private listLiveSessions(): HostSessionLike[] {
    const byId = new Map<string, HostSessionLike>()
    const sessionsSvc = this.env.getSessions()
    if (sessionsSvc) {
      try {
        if (typeof sessionsSvc.list === 'function') {
          for (const s of sessionsSvc.list()) {
            if (s && typeof s.id === 'string') byId.set(s.id, s)
          }
        } else if (typeof sessionsSvc.values === 'function') {
          for (const s of sessionsSvc.values()) {
            if (s && typeof s.id === 'string') byId.set(s.id, s)
          }
        }
      } catch {
        // ignore sessions listing error
      }
    }
    for (const [sid, entry] of this.tracked.entries()) {
      if (!byId.has(sid)) byId.set(sid, entry.session)
    }
    return [...byId.values()]
  }

  syncAllLiveSessions(): void {
    if (this.disposed) return
    for (const session of this.listLiveSessions()) {
      this.syncSession(session)
    }
  }

  /**
   * Immediately apply additional-folder additions/removals to all live sessions
   * belonging to `workspaceId` and invalidate their M4 `sessionGrants` so removed
   * folders cannot retain stale in-memory permissions.
   */
  onWorkspaceDirsChanged(workspaceId: string): void {
    if (this.disposed || !isValidWorkspaceId(workspaceId)) return
    const sg = this.env.getSessionGrants()
    for (const session of this.listLiveSessions()) {
      const trackedWs = this.tracked.get(session.id)?.workspaceId ?? null
      const resolvedWs = this.resolveWorkspaceIdForSession(session)
      if (resolvedWs !== workspaceId && trackedWs !== workspaceId) continue
      this.syncSession(session)
      if (sg) {
        try {
          if (typeof sg.invalidate === 'function') {
            sg.invalidate(session)
          } else if (typeof sg.invalidateSession === 'function') {
            sg.invalidateSession(session)
          }
        } catch {
          // Never allow grant invalidation failure to abort remaining sessions
        }
      }
    }
  }

  getTrackedRootCount(sessionId: string): number {
    return this.tracked.get(sessionId)?.roots.size ?? 0
  }

  dispose(): void {
    this.disposed = true
    for (const sid of Array.from(this.tracked.keys())) {
      this.disposeTrackedEntry(sid)
    }
  }
}

// ---------------------------------------------------------------------------
// Exact Host HTTP Route Handler (`/api/dsh-sora/workspace-additional-dirs`)
// ---------------------------------------------------------------------------

export type OwnerAdmissionChecker = (
  req: IncomingMessage,
) => { readonly status: number; readonly error: string } | null

export type ReadBoundedJsonBodyFn = (
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs?: number,
) => Promise<
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false
      readonly status: 400 | 408 | 413
      readonly error: string
      readonly closeConnection?: boolean
    }
>

export interface AdditionalDirsHandlerDeps {
  readonly store: WorkspaceAdditionalDirsStore
  readonly runtime: WorkspaceAdditionalDirsRuntime
  readonly checkOwnerAdmission: OwnerAdmissionChecker
  readonly readBoundedJsonBody: ReadBoundedJsonBodyFn
  readonly getWorkspaceRegistry: () => HostWorkspaceRegistryLike | undefined
  readonly bodyReadTimeoutMs?: number
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function sendJsonAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const terminate = (): void => {
    try {
      req.destroy()
    } catch {
      // ignore
    }
    try {
      req.socket?.destroy()
    } catch {
      // ignore
    }
  }
  if (res.writableEnded) {
    terminate()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  res.end(JSON.stringify(body), () => {
    terminate()
  })
}

function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type']
  const header = Array.isArray(raw) ? raw[0] : raw
  if (typeof header !== 'string') return false
  const mediaType = header.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/json'
}

function parseMutationPayload(
  raw: unknown,
): { readonly ok: true; readonly workspaceId: string; readonly path: string } | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== 'workspaceId' && key !== 'path') {
      return { ok: false, error: `Unknown field: ${key}` }
    }
  }
  if (!isValidWorkspaceId(obj.workspaceId)) {
    return { ok: false, error: 'Invalid workspaceId' }
  }
  if (typeof obj.path !== 'string' || obj.path.trim().length === 0) {
    return { ok: false, error: 'path must be a non-empty string' }
  }
  return { ok: true, workspaceId: obj.workspaceId, path: obj.path }
}

function lookupWorkspaceRecord(
  registry: HostWorkspaceRegistryLike | undefined,
  workspaceId: string,
): { readonly registryAvailable: boolean; readonly workspace: HostWorkspaceRecordLike | undefined } {
  if (!registry) return { registryAvailable: false, workspace: undefined }
  try {
    if (typeof registry.get === 'function') {
      return { registryAvailable: true, workspace: registry.get(workspaceId) }
    }
    if (typeof registry.list === 'function') {
      const list = registry.list()
      return {
        registryAvailable: true,
        workspace: list.find((w) => w.id === workspaceId),
      }
    }
  } catch {
    return { registryAvailable: false, workspace: undefined }
  }
  return { registryAvailable: false, workspace: undefined }
}

export function createWorkspaceAdditionalDirsHandler(deps: AdditionalDirsHandlerDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denied = deps.checkOwnerAdmission(req)
      if (denied) {
        sendJson(res, denied.status, { error: denied.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'GET') {
        const parsedUrl = new URL(req.url ?? API_WORKSPACE_ADDITIONAL_DIRS_PATH, 'http://127.0.0.1')
        const wsIdParam = parsedUrl.searchParams.get('workspaceId')
        if (wsIdParam !== null) {
          if (!isValidWorkspaceId(wsIdParam)) {
            sendJson(res, 400, { error: 'Invalid workspaceId query parameter' })
            return
          }
          const dirs = await deps.store.getForWorkspace(wsIdParam)
          sendJson(res, 200, {
            version: ADDITIONAL_DIRS_VERSION,
            workspaceId: wsIdParam,
            dirs,
          })
          return
        }
        const all = await deps.store.getAll()
        sendJson(res, 200, all)
        return
      }

      if (method === 'POST' || method === 'DELETE') {
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { error: 'Content-Type must be application/json' })
          return
        }

        const bodyRes = await deps.readBoundedJsonBody(
          req,
          MAX_ADDITIONAL_DIRS_BODY_BYTES,
          deps.bodyReadTimeoutMs,
        )
        if (!bodyRes.ok) {
          if (bodyRes.closeConnection) {
            sendJsonAndClose(req, res, bodyRes.status, { error: bodyRes.error })
          } else {
            sendJson(res, bodyRes.status, { error: bodyRes.error })
          }
          return
        }

        const parsed = parseMutationPayload(bodyRes.value)
        if (!parsed.ok) {
          sendJson(res, 400, { error: parsed.error })
          return
        }

        if (method === 'POST') {
          const lookup = lookupWorkspaceRecord(deps.getWorkspaceRegistry(), parsed.workspaceId)
          if (lookup.registryAvailable && !lookup.workspace) {
            sendJson(res, 404, { error: 'Workspace not found' })
            return
          }
          const outcome = await deps.store.addDir(
            parsed.workspaceId,
            parsed.path,
            lookup.workspace?.path ?? null,
          )
          if (!outcome.ok) {
            sendJson(res, outcome.status, { error: outcome.error })
            return
          }
          if (outcome.changed) {
            deps.runtime.onWorkspaceDirsChanged(parsed.workspaceId)
          }
          sendJson(res, 200, {
            version: ADDITIONAL_DIRS_VERSION,
            workspaceId: outcome.workspaceId,
            dirs: outcome.dirs,
            added: outcome.added,
            workspaces: outcome.workspaces,
          })
          return
        }

        // DELETE
        if (CONTROL_CHARS_RE.test(parsed.path) || parsed.path.length > MAX_ADDITIONAL_DIR_PATH_LENGTH) {
          sendJson(res, 400, { error: 'Invalid directory path' })
          return
        }
        const outcome = await deps.store.removeDir(parsed.workspaceId, parsed.path)
        if (outcome.removed) {
          deps.runtime.onWorkspaceDirsChanged(parsed.workspaceId)
        }
        sendJson(res, 200, {
          version: ADDITIONAL_DIRS_VERSION,
          workspaceId: outcome.workspaceId,
          dirs: outcome.dirs,
          removed: outcome.removed,
          workspaces: outcome.workspaces,
        })
        return
      }

      sendJson(
        res,
        405,
        { error: `Method ${method} not allowed` },
        { allow: 'GET, POST, DELETE' },
      )
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

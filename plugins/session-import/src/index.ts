/**
 * Cordis host plugin entrypoint for `@dsh-sora/dsh-session-import`.
 *
 * Exposes strictly fail-closed, owner-authenticated loopback HTTP endpoints on
 * DSH's `webServer` (`/api/dsh-sora/session-import/scan` and `/import`) and
 * integrates directly with DSH v0.2.2-rc.5 `sessionPersistence` (`create`/`open`),
 * `workspaceRegistry` (`resolveByPath`/`create`/`attachSession`), and optional
 * `projectionCache` (`coldSnapshot`) so imported sessions appear immediately in
 * the sidebar and survive restarts cleanly.
 * @module @dsh-sora/dsh-session-import
 */

import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { DuplicateScanIdError, ScanAbortedError, ScanSnapshotError, SessionImportEngine } from './core/engine.ts'
import { sanitizeNonSystemFixedDrives } from './core/discovery.ts'
import {
  McpImportManager,
  type DshCredentialsServiceLike,
  type DshMcpManagerLike,
  type DshSettingsServiceLike,
  type McpConflictAction,
  type McpHostServices,
  type McpImportSelection,
} from './core/mcp-import.ts'
import {
  loadImportConfig,
  loadSavedDirs,
  removeCustomSource,
  removeSavedDir,
  setCustomSourceEnabled,
  setSavedDirEnabled,
  updateImportPreferences,
  upsertCustomSource,
  upsertSavedDir,
  type CustomSourceKind,
  type ImportUserPreferences,
} from './core/saved-dirs.ts'
import {
  assertSafeMcpConfigFile,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_MCP_CONFIG_BYTES,
  readFileBounded,
  resolveEffectiveDshHome,
  resolveExplicitScanRoot,
  SecurityError,
  type ExpectedFileIdentity,
} from './core/security.ts'
import { formatSafeJsonParseError, parseJsonc } from './core/parsers.ts'
import {
  isValidIsoUtcString,
  resolveSettledAtIso,
  type SettleTarget,
} from './core/settle-policy.ts'
import {
  SkillImportManager,
  type SkillConflictAction,
  type SkillImportSelection,
} from './core/skills-import.ts'
import {
  createWorkspaceMatcher,
  type ExistingWorkspaceInfo,
} from './core/workspace-match.ts'
import type {
  HostSessionPersistence,
  ImportSourceId,
  ScanProgress,
  SessionFormatEventV4,
  SessionFormatHeaderV4,
} from './core/types.ts'

/** Rebase only event metadata. Never rewrite user messages or tool arguments. */
export function rebaseAppendEvents(
  existing: readonly SessionFormatEventV4[],
  events: readonly SessionFormatEventV4[],
): SessionFormatEventV4[] {
  let maxTurn = 0
  for (const ev of existing) {
    const turn = (ev.data as { turn?: number } | undefined)?.turn
    if (typeof turn === 'number' && Number.isSafeInteger(turn)) maxTurn = Math.max(maxTurn, turn)
  }
  const start = (existing.at(-1)?.seq ?? -1) + 1
  const seqs = new Map(events.map((ev, i) => [ev.seq, start + i]))
  const remap = (seq: number) => seqs.get(seq) ?? seq
  return events.map((ev, i) => {
    const data = { ...ev.data as Record<string, unknown> }
    if (typeof data.turn === 'number') data.turn += maxTurn
    for (const field of ['messageSeqs', 'sourceEventSeqs']) {
      if (Array.isArray(data[field])) data[field] = data[field].map(remap)
    }
    return {
      ...ev, seq: start + i, data,
      ...(ev.sourceEventSeqs ? { sourceEventSeqs: ev.sourceEventSeqs.map(remap) } : {}),
    }
  })
}

export * from './core/types.ts'
export * from './core/security.ts'
export * from './core/settle-policy.ts'
export * from './core/parsers.ts'
export * from './core/saved-dirs.ts'
export * from './core/discovery.ts'
export * from './core/skills-import.ts'
export * from './core/mcp-import.ts'
export * from './core/dedup.ts'
export {
  classifyWorkspaceAssignment,
  extractProjectBasename,
  isCrossPlatformAbsolutePath,
  isWindowsAbsolutePath,
  normalizePathForCompare,
  reconstructHyphenEncodedPath,
  resolveGitWorktreeMainRepo,
  type ExistingWorkspaceInfo,
  type WorkspaceAssignment,
} from './core/workspace-match.ts'
export * from './core/v4-writer.ts'
export * from './core/summary-cache.ts'
export * from './core/scan-coordinator.ts'
export * from './core/scan-worker-host.ts'
export * from './core/engine.ts'
export * from './providers/index.ts'

export const name = 'dsh-sora-session-import'

export interface SessionImportPluginConfig {
  readonly compression?: 'zstd' | 'none'
  readonly maxFileBytes?: number
  readonly dshHome?: string
  readonly bodyReadTimeoutMs?: number
}

interface HostWebServer {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface HostConnection {
  admit?(req: IncomingMessage):
    | { readonly rejection: number }
    | { readonly peer?: { readonly principal?: { readonly kind?: string } } }
}

interface DshSessionHandleLike {
  append(events: readonly SessionFormatEventV4[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
  read?(offset?: number, length?: number): Promise<{ readonly events: readonly SessionFormatEventV4[] }>
}

interface DshSessionPersistenceLike {
  create?(header: Record<string, unknown>): Promise<DshSessionHandleLike>
  open?(id: string, access: 'read' | 'write'): Promise<DshSessionHandleLike>
  stat?(id: string): Promise<unknown>
  // Legacy / mock compatibility methods
  createSession?(header: SessionFormatHeaderV4, events: readonly SessionFormatEventV4[]): Promise<void>
  appendEvents?(sessionId: string, events: readonly SessionFormatEventV4[]): Promise<void>
  attachSession?(sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void>
  hasSession?(sessionId: string): Promise<boolean>
}

interface DshWorkspaceEntityLike {
  readonly id: string
  readonly path: string
  readonly title?: string
  attachSession(sessionId: string): Promise<void>
}

interface DshWorkspaceRegistryLike {
  list(): readonly DshWorkspaceEntityLike[]
  resolveByPath(path: string): Promise<DshWorkspaceEntityLike | undefined>
  create(path: string, title?: string): Promise<DshWorkspaceEntityLike>
}

interface DshProjectionCacheLike {
  coldSnapshot?(
    header: Record<string, unknown>,
    inheritedEventCount: number,
    events: readonly SessionFormatEventV4[],
  ): unknown
}

export interface LegacyWebRequest {
  readonly body?: unknown
  readonly query?: Record<string, string>
  readonly headers?: IncomingMessage['headers']
  readonly raw?: IncomingMessage
  readonly req?: IncomingMessage
  readonly method?: string
  readonly url?: string
  readonly socket?: IncomingMessage['socket']
}

export interface CordisHostContext {
  readonly sessionPersistence?: DshSessionPersistenceLike
  readonly workspaceRegistry?: DshWorkspaceRegistryLike
  readonly projectionCache?: DshProjectionCacheLike
  readonly settings?: DshSettingsServiceLike
  readonly credentials?: DshCredentialsServiceLike
  readonly mcpManager?: DshMcpManagerLike
  readonly sessions?: {
    attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void>
  }
  readonly webServer?: HostWebServer
  readonly connection?: HostConnection
  readonly reflect?: { get?(key: string): unknown }
  readonly web?: {
    registerRoute?: (
      method: string,
      path: string,
      handler: (req: LegacyWebRequest) => Promise<{ status?: number; body: unknown }>,
    ) => (() => void) | void
  }
  readonly inject?: (deps: readonly string[], callback: (child: CordisHostContext) => void) => unknown
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: () => void) => void
}

export const API_PREFIX_PATH = '/api/dsh-sora/session-import'
export const API_SCAN_PATH = `${API_PREFIX_PATH}/scan`
export const API_SCAN_PROGRESS_PATH = `${API_PREFIX_PATH}/scan/progress`
export const API_SCAN_CANCEL_PATH = `${API_PREFIX_PATH}/scan/cancel`
export const API_IMPORT_PATH = `${API_PREFIX_PATH}/import`
export const API_SAVED_DIRS_PATH = `${API_PREFIX_PATH}/saved-dirs`
export const API_CONFIG_PATH = `${API_PREFIX_PATH}/config`
export const API_SKILLS_SCAN_PATH = `${API_PREFIX_PATH}/skills/scan`
export const API_SKILLS_IMPORT_PATH = `${API_PREFIX_PATH}/skills/import`
export const API_MCP_SCAN_PATH = `${API_PREFIX_PATH}/mcp/scan`
export const API_MCP_IMPORT_PATH = `${API_PREFIX_PATH}/mcp/import`
export const API_MCP_PROBE_PATH = `${API_PREFIX_PATH}/mcp/probe`

const MAX_API_BODY_BYTES = 1024 * 1024 // 1 MiB for key lists / scan requests
const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

class HttpBodyError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpBodyError'
    this.status = status
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rejectPromise(new HttpBodyError(408, 'Request body read timed out'))
      try {
        req.destroy()
      } catch {
        // ignore
      }
    }, Math.max(1, timeoutMs))

    const cleanup = (): void => {
      clearTimeout(timer)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        settled = true
        cleanup()
        rejectPromise(new HttpBodyError(413, 'Request body exceeds maximum allowed size'))
        try {
          req.destroy()
        } catch {
          // ignore
        }
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      cleanup()
      if (chunks.length === 0) {
        resolvePromise({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolvePromise(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {})
      } catch (err) {
        rejectPromise(new HttpBodyError(400, `Invalid JSON body: ${formatSafeJsonParseError(err)}`))
      }
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    })
  })
}

/**
 * Strictly fail-closed owner authentication guard.
 * Returns `null` when authorized as `'owner'`, or `{ status, error }` otherwise.
 */
export function enforceOwnerAdmission(
  conn: HostConnection | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  let admission: ReturnType<NonNullable<HostConnection['admit']>>
  try {
    admission = conn.admit(req)
  } catch {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  if (!admission || typeof admission !== 'object') {
    return { status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  const kind = 'peer' in admission ? admission.peer?.principal?.kind : undefined
  if (kind !== 'owner') {
    return { status: 403, error: 'Owner privilege required for session import' }
  }
  return null
}

const TASK_SIDEBAR_STATE_FILENAME = 'task-sidebar-state.json'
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

async function withSharedTaskSidebarStateLock<T>(statePath: string, fn: () => Promise<T>): Promise<T> {
  const locks = getSharedTaskSidebarStateLocks()
  const key = normalizeTaskSidebarLockKey(statePath)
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

async function assertNoSymlinkStatePath(targetFile: string): Promise<void> {
  const dir = dirname(targetFile)
  await mkdir(dir, { recursive: true })
  const dirStat = await lstat(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new HttpBodyError(400, 'Refusing symlinked DSH state directory')
  }
  try {
    const fileStat = await lstat(targetFile)
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new HttpBodyError(400, 'Refusing symlinked task-sidebar state file')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err
  }
}

/**
 * Atomically apply settled targets (with D2 historical `settledAt`) into
 * `$DSH_HOME/task-sidebar-state.json`, preserving all existing prefs/sessions
 * and incrementing `revision` under the process-wide shared state lock so
 * concurrent `@dsh-sora/dsh-task-sidebar` updates never lose writes.
 */
export async function persistSettleTargetsToTaskSidebarState(
  dshHome: string,
  targets: readonly SettleTarget[],
  activeIds: readonly string[] = [],
): Promise<number> {
  if (targets.length === 0 && !activeIds.length) return 0
  const statePath = resolve(dshHome, TASK_SIDEBAR_STATE_FILENAME)
  return withSharedTaskSidebarStateLock(statePath, async () => {
    await assertNoSymlinkStatePath(statePath)

    let current: Record<string, unknown> = {
      version: 1,
      revision: 0,
      prefs: {
        viewMode: 'status',
        showWorking: true,
        showArchivedInWorkspace: false,
        autoNext: false,
        sortDirection: 'desc',
        projectFilter: [],
      },
      sessions: {},
    }

    try {
      const raw = await readFile(statePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        const rev = typeof obj.revision === 'number' && Number.isInteger(obj.revision) && obj.revision >= 0
          ? obj.revision
          : 0
        const sessions = obj.sessions && typeof obj.sessions === 'object' && !Array.isArray(obj.sessions)
          ? { ...(obj.sessions as Record<string, unknown>) }
          : {}
        current = {
          ...current,
          ...obj,
          version: 1,
          revision: rev,
          sessions,
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        // Corrupted file falls back to defaults
      }
    }

    const sessions = { ...(current.sessions as Record<string, unknown>) }
    let applied = 0
    for (const target of targets) {
      if (!target.sessionId || target.sessionId === '__proto__' || target.sessionId === 'constructor' || target.sessionId === 'prototype') {
        continue
      }
      const settledAt = isValidIsoUtcString(target.settledAt)
        ? target.settledAt
        : new Date().toISOString()
      sessions[target.sessionId] = { snoozedUntil: null, settledAt }
      applied += 1
    }
    let cleared = false
    for (const id of activeIds) {
      if (!Object.hasOwn(sessions, id)) continue
      delete sessions[id]
      cleared = true
    }
    if (applied === 0 && !cleared) return 0

    const nextState = {
      ...current,
      version: 1,
      revision: Number(current.revision ?? 0) + 1,
      sessions,
    }

    const tmpPath = join(
      dirname(statePath),
      `.${TASK_SIDEBAR_STATE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
    )
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(tmpPath, flags, 0o600)
      await handle.writeFile(`${JSON.stringify(nextState, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o600)
      }
      await rename(tmpPath, statePath)
    } catch (err) {
      if (handle) {
        try { await handle.close() } catch { /* ignore */ }
      }
      try { await unlink(tmpPath) } catch { /* ignore */ }
      throw err
    }
    return applied
  })
}

export function apply(ctx: CordisHostContext, config: SessionImportPluginConfig = {}): () => void {
  const engine = new SessionImportEngine()
  const skillManager = new SkillImportManager()
  const mcpImportManager = new McpImportManager()
  const dshHome = resolveEffectiveDshHome({ dshHome: config.dshHome, env: process.env })
  const requireDshHome = (): string => {
    if (!dshHome) {
      throw new SecurityError('INVALID_ROOT', 'Refusing invalid or unsafe DSH_HOME directory')
    }
    return dshHome
  }
  const compression = config.compression ?? 'zstd'
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const bodyReadTimeoutMs = config.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS

  const isCordisContext = typeof ctx.inject === 'function'

  const safeGetService = <T>(sourceCtx: CordisHostContext, serviceName: string): T | undefined => {
    try {
      if (typeof sourceCtx.reflect?.get === 'function') {
        const val = sourceCtx.reflect.get(serviceName)
        if (val !== undefined) return val as T
      }
      if (typeof ctx.reflect?.get === 'function') {
        const val = ctx.reflect.get(serviceName)
        if (val !== undefined) return val as T
      }
      if (!isCordisContext) {
        return (sourceCtx as Record<string, unknown>)[serviceName] as T | undefined
      }
    } catch {
      return undefined
    }
    return undefined
  }

  const buildHostPersistence = (sourceCtx: CordisHostContext): HostSessionPersistence | undefined => {
    const sp = safeGetService<DshSessionPersistenceLike>(sourceCtx, 'sessionPersistence')
    const wsReg = safeGetService<DshWorkspaceRegistryLike>(sourceCtx, 'workspaceRegistry')
    const projCache = safeGetService<DshProjectionCacheLike>(sourceCtx, 'sessionProjectionCache')
      ?? safeGetService<DshProjectionCacheLike>(sourceCtx, 'projectionCache')
    const sessionsSvc = safeGetService<{ attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void> }>(sourceCtx, 'sessions')

    if (!sp && !wsReg && !sessionsSvc?.attachSession) return undefined

    const listExistingWorkspaces = (): ExistingWorkspaceInfo[] => {
      if (!wsReg || typeof wsReg.list !== 'function') return []
      return wsReg.list().map((ws) => ({
        id: ws.id,
        path: ws.path,
        ...(ws.title ? { title: ws.title } : {}),
      }))
    }

    /**
     * Strictly match/fold a session's `cwd` to a real local workspace directory:
     * - Existing local worktree -> folded to main repo root
     * - Longest-prefix match against existing workspaces -> matched workspace path
     * - Existing local directory without workspace -> returns local realpath for dedicated creation
     * - Missing local directory or missing cwd -> returns `undefined` (NEVER attaches to `wsReg.list()[0]`)
     */
    const batchWorkspaces = new Map<string, DshWorkspaceEntityLike>()
    let matcher: ReturnType<typeof createWorkspaceMatcher> | undefined
    const getMatcher = () => matcher ??= createWorkspaceMatcher(listExistingWorkspaces())
    const resolveWorkspaceCwd = async (preferredCwd?: string): Promise<string | undefined> => {
      const assignment = getMatcher()(preferredCwd)
      if (assignment.status === 'matched' || assignment.status === 'create') {
        return assignment.resolvedCwd
      }
      return undefined
    }

    // Native DSH v0.2.2-rc.5 `SessionPersistence` (handle-based `create`/`open`/`stat`)
    const hasNativePersistence = typeof sp?.create === 'function'

    const createSession = hasNativePersistence
      ? async (header: SessionFormatHeaderV4, events: readonly SessionFormatEventV4[]): Promise<void> => {
          const dshHeader: Record<string, unknown> = {
            version: header.version,
            id: header.id,
            createdAt: header.createdAt,
            ...(header.cwd ? { cwd: header.cwd } : {}),
            isSeeded: false,
            delegationDepth: 0,
          }
          const handle = await sp!.create!(dshHeader)
          try {
            if (events.length > 0) {
              await handle.append(events)
            }
            await handle.flush()
          } finally {
            await handle.close()
          }
          if (typeof projCache?.coldSnapshot === 'function') {
            try {
              projCache.coldSnapshot(dshHeader, 0, events)
            } catch {
              // Non-fatal projection cache warm failure
            }
          }
        }
      : sp?.createSession?.bind(sp)

    const appendEvents = (hasNativePersistence && typeof sp?.open === 'function')
      ? async (sessionId: string, events: readonly SessionFormatEventV4[]): Promise<number> => {
          const handle = await sp!.open!(sessionId, 'write')
          try {
            if (!handle.read) throw new Error('Cannot read session tail from write handle')
            const existing = await handle.read()
            const appended = rebaseAppendEvents(existing.events, events)
            if (appended.length) await handle.append(appended)
            await handle.flush()
            return appended.at(-1)?.seq ?? existing.events.at(-1)?.seq ?? -1
          } finally {
            await handle.close()
          }
        }
      : sp?.appendEvents?.bind(sp)

    const hasSession = (hasNativePersistence && typeof sp?.stat === 'function')
      ? async (sessionId: string): Promise<boolean> => {
          try {
            const st = await sp!.stat!(sessionId)
            return st !== undefined && st !== null
          } catch {
            return false
          }
        }
      : sp?.hasSession?.bind(sp)

    const attachSession = async (sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void> => {
      if (wsReg && typeof wsReg.create === 'function') {
        const cwdRaw = typeof metadata?.cwd === 'string' ? metadata.cwd : undefined
        const matchWorkspace = getMatcher()
        const assignment = matchWorkspace(cwdRaw)
        if (assignment.status === 'matched' && assignment.resolvedCwd && assignment.workspaceId) {
          const existingEntity = batchWorkspaces.get(assignment.workspaceId)
            ?? wsReg.list().find((w) => w.id === assignment.workspaceId)
            ?? (await wsReg.resolveByPath(assignment.resolvedCwd))
          if (existingEntity) {
            await existingEntity.attachSession(sessionId)
            return
          }
        }
        if (assignment.status === 'create' && assignment.resolvedCwd) {
          const workspace = (await wsReg.resolveByPath(assignment.resolvedCwd))
            ?? (await wsReg.create(assignment.resolvedCwd))
          batchWorkspaces.set(workspace.id, workspace)
          matchWorkspace.addWorkspace(workspace)
          await workspace.attachSession(sessionId)
          return
        }
        // `missing` or `nocwd`: leave intentionally ungrouped (never mis-assign to an unrelated workspace).
        return
      }
      if (sp?.attachSession) {
        await sp.attachSession(sessionId, metadata)
        return
      }
      if (sessionsSvc?.attachSession) {
        await sessionsSvc.attachSession(sessionId, metadata)
      }
    }

    return {
      resolveWorkspaceCwd,
      ...(createSession ? { createSession } : {}),
      ...(appendEvents ? { appendEvents } : {}),
      ...(hasSession ? { hasSession } : {}),
      attachSession,
    }
  }

  const MAX_PROGRESS_HISTORY = 32
  const scanProgressMap = new Map<string, ScanProgress>()
  let activeScan: {
    readonly clientScanId?: string
    snapshotId?: string
    readonly controller: AbortController
  } | null = null

  const recordProgress = (progress: ScanProgress, aliasKey?: string): void => {
    const store = (key: string, entry: ScanProgress): void => {
      if (scanProgressMap.has(key)) {
        scanProgressMap.delete(key)
      } else if (scanProgressMap.size >= MAX_PROGRESS_HISTORY) {
        const oldest = scanProgressMap.keys().next().value
        if (oldest !== undefined) scanProgressMap.delete(oldest)
      }
      scanProgressMap.set(key, entry)
    }
    store(progress.scanId, progress)
    if (aliasKey && aliasKey !== progress.scanId) {
      store(aliasKey, { ...progress, scanId: aliasKey })
    }
  }

  const cancelActiveScan = (targetScanId?: string): boolean => {
    if (!activeScan) return false
    if (
      targetScanId
      && activeScan.clientScanId !== targetScanId
      && activeScan.snapshotId !== targetScanId
    ) {
      return false
    }
    const current = activeScan
    activeScan = null
    current.controller.abort()
    const primaryId = current.snapshotId ?? current.clientScanId
    if (primaryId) {
      const prev = scanProgressMap.get(primaryId)
        ?? (current.clientScanId ? scanProgressMap.get(current.clientScanId) : undefined)
      recordProgress(
        {
          scanId: primaryId,
          phase: 'cancelled',
          scannedFiles: prev?.scannedFiles ?? 0,
          ...(prev?.totalFiles !== undefined ? { totalFiles: prev.totalFiles } : {}),
          discoveredSessions: prev?.discoveredSessions ?? 0,
          ...(prev?.cachedHits !== undefined ? { cachedHits: prev.cachedHits } : {}),
          startedAt: prev?.startedAt ?? Date.now(),
          updatedAt: Date.now(),
        },
        current.clientScanId,
      )
    }
    return true
  }

  /**
   * Extract an optional user-supplied path while validating for NUL / ASCII control
   * characters STRICTLY BEFORE trimming so trailing `\n`/`\r`/`\t` return 400 uniformly
   * across every scan and configuration endpoint (I10).
   */
  const extractOptionalRawPath = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    if (raw.includes('\0') || /[\x00-\x1f\x7f]/.test(raw)) {
      throw new SecurityError('UNSAFE_PATH', 'Path must not contain control characters')
    }
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }

  const handleScan = async (
    body: Record<string, unknown>,
    sourceCtx?: CordisHostContext,
    externalSignal?: AbortSignal,
  ) => {
    const sources = Array.isArray(body.sources)
      ? body.sources.filter((s): s is ImportSourceId => typeof s === 'string')
      : undefined
    const customDir = extractOptionalRawPath(body.customDir)
    const rawClientScanId = typeof body.clientScanId === 'string' && body.clientScanId.trim().length > 0
      ? body.clientScanId
      : body.scanId
    const clientScanId = typeof rawClientScanId === 'string' && rawClientScanId.trim().length > 0
      ? rawClientScanId.trim().slice(0, 128)
      : undefined
    if (
      clientScanId !== undefined
      && (
        activeScan?.clientScanId === clientScanId
        || activeScan?.snapshotId === clientScanId
        || engine.hasScanId(clientScanId)
      )
    ) {
      throw new DuplicateScanIdError(clientScanId)
    }
    const fixedDrives = sanitizeNonSystemFixedDrives(body.fixedDrives, process.env)
    const wsReg = sourceCtx ? safeGetService<DshWorkspaceRegistryLike>(sourceCtx, 'workspaceRegistry') : undefined
    const existingWorkspaces: ExistingWorkspaceInfo[] =
      wsReg && typeof wsReg.list === 'function'
        ? wsReg.list().map((w) => ({
            id: w.id,
            path: w.path,
            ...(w.title ? { title: w.title } : {}),
          }))
        : []

    // Supersede any prior in-flight scan so stale requests never contend on disk or overwrite state.
    cancelActiveScan()
    const controller = new AbortController()
    const myScan: {
      readonly clientScanId?: string
      snapshotId?: string
      readonly controller: AbortController
    } = {
      ...(clientScanId !== undefined ? { clientScanId } : {}),
      controller,
    }
    activeScan = myScan
    const onExternalAbort = (): void => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const startedAt = Date.now()
    if (clientScanId !== undefined) {
      recordProgress({
        scanId: clientScanId,
        phase: 'preparing',
        scannedFiles: 0,
        discoveredSessions: 0,
        startedAt,
        updatedAt: startedAt,
      })
    }

    try {
      const result = await engine.scan({
        dshHome: dshHome ?? '',
        hasSession: sourceCtx ? buildHostPersistence(sourceCtx)?.hasSession : undefined,
        maxFileBytes,
        existingWorkspaces,
        ...(clientScanId !== undefined ? { clientScanId } : {}),
        signal: controller.signal,
        onSnapshotId: (snapshotId) => {
          myScan.snapshotId = snapshotId
          recordProgress(
            {
              scanId: snapshotId,
              phase: 'preparing',
              scannedFiles: 0,
              discoveredSessions: 0,
              startedAt,
              updatedAt: Date.now(),
            },
            clientScanId,
          )
        },
        onProgress: (p) => recordProgress(p, clientScanId),
        ...(sources ? { sources } : {}),
        ...(customDir ? { customDir } : {}),
        ...(fixedDrives.length > 0 ? { fixedDrives } : {}),
      })
      const snapshotId = result.scanId!
      const prev = scanProgressMap.get(snapshotId)
        ?? (clientScanId ? scanProgressMap.get(clientScanId) : undefined)
      recordProgress(
        {
          scanId: snapshotId,
          phase: 'done',
          scannedFiles: prev?.scannedFiles ?? result.items.length,
          discoveredSessions: result.items.length,
          cachedHits: result.cacheHits ?? 0,
          startedAt,
          updatedAt: Date.now(),
        },
        clientScanId,
      )
      return { ok: true, ...result }
    } catch (err) {
      const primaryId = myScan.snapshotId ?? clientScanId
      if (err instanceof ScanAbortedError || controller.signal.aborted) {
        if (primaryId) {
          const prev = scanProgressMap.get(primaryId)
            ?? (clientScanId ? scanProgressMap.get(clientScanId) : undefined)
          recordProgress(
            {
              scanId: primaryId,
              phase: 'cancelled',
              scannedFiles: prev?.scannedFiles ?? 0,
              discoveredSessions: prev?.discoveredSessions ?? 0,
              startedAt,
              updatedAt: Date.now(),
            },
            clientScanId,
          )
        }
        throw new ScanAbortedError()
      }
      if (primaryId) {
        const prev = scanProgressMap.get(primaryId)
          ?? (clientScanId ? scanProgressMap.get(clientScanId) : undefined)
        recordProgress(
          {
            scanId: primaryId,
            phase: 'error',
            scannedFiles: prev?.scannedFiles ?? 0,
            discoveredSessions: prev?.discoveredSessions ?? 0,
            startedAt,
            updatedAt: Date.now(),
            error: err instanceof Error ? err.message : String(err),
          },
          clientScanId,
        )
      }
      throw err
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      if (activeScan === myScan) activeScan = null
    }
  }

  const handleGetScanProgress = (scanId?: string) => {
    const id = scanId && scanId.trim().length > 0
      ? scanId.trim()
      : (activeScan?.snapshotId ?? activeScan?.clientScanId)
    const progress = id ? (scanProgressMap.get(id) ?? null) : null
    return { ok: true, progress }
  }

  const handleCancelScan = (body: Record<string, unknown>) => {
    const scanId = typeof body.scanId === 'string' && body.scanId.trim().length > 0
      ? body.scanId.trim()
      : undefined
    return { ok: true, cancelled: cancelActiveScan(scanId) }
  }

  const handleGetSavedDirs = async () => {
    if (!dshHome) {
      return {
        ok: true,
        schemaVersion: 1 as const,
        revision: 0,
        dirs: [],
        sources: [],
        preferences: {},
      }
    }
    const cfg = await loadImportConfig(dshHome)
    const dirs = cfg.sources
      .filter((s) => s.kind === 'directory')
      .map((s) => ({
        path: s.canonicalPath,
        displayPath: s.displayPath,
        canonicalPath: s.canonicalPath,
        kind: s.kind,
        addedAt: s.addedAt,
        ...(s.label ? { label: s.label } : {}),
        enabled: s.enabled,
        ...(s.isNetworkPath ? { isNetworkPath: true } : {}),
      }))
    return {
      ok: true,
      schemaVersion: cfg.schemaVersion,
      revision: cfg.revision,
      dirs,
      sources: cfg.sources,
      preferences: cfg.preferences,
    }
  }

  const validateCustomSourcePath = async (
    rawPath: string,
    kind: CustomSourceKind,
    signal?: AbortSignal,
  ): Promise<{ readonly displayPath: string; readonly canonicalPath: string; readonly isNetworkPath: boolean }> => {
    if (kind === 'mcp-file') {
      const checked = await assertSafeMcpConfigFile(rawPath, {
        allowUnc: true,
        ...(signal ? { signal } : {}),
        maxBytes: DEFAULT_MAX_MCP_CONFIG_BYTES,
      })
      const expectedIdentity: ExpectedFileIdentity | undefined =
        checked.dev !== undefined && checked.ino !== undefined
          ? { dev: checked.dev, ino: checked.ino }
          : undefined
      const buf = await readFileBounded(checked.canonicalPath, DEFAULT_MAX_MCP_CONFIG_BYTES, undefined, expectedIdentity, {
        ...(signal ? { signal } : {}),
      })
      let parsed: unknown
      try {
        parsed = parseJsonc<Record<string, unknown>>(buf.toString('utf8'))
      } catch (err) {
        throw new SecurityError('INVALID_MCP_JSON', formatSafeJsonParseError(err))
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SecurityError('INVALID_MCP_JSON', 'MCP config JSON root must be an object')
      }
      return {
        displayPath: checked.displayPath,
        canonicalPath: checked.canonicalPath,
        isNetworkPath: checked.isNetworkPath,
      }
    }
    return await resolveExplicitScanRoot(rawPath, {
      ...(signal ? { signal } : {}),
    })
  }

  const handleGetConfig = async () => handleGetSavedDirs()

  const handleMutateConfig = async (body: Record<string, unknown>, signal?: AbortSignal) => {
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
    const kind: CustomSourceKind = body.kind === 'mcp-file' ? 'mcp-file' : 'directory'
    const rawPath = typeof body.path === 'string' ? body.path : ''
    const label = typeof body.label === 'string' ? body.label : undefined

    if (action === 'validate-path') {
      const validated = await validateCustomSourcePath(rawPath, kind, signal)
      return { ok: true, valid: true, ...validated }
    }
    if (action === 'add-source' || action === 'upsert-source') {
      if (body.validate === true) {
        await validateCustomSourcePath(rawPath, kind, signal)
      }
      const enabled = body.enabled !== false
      const { config: updated, entry } = await upsertCustomSource(requireDshHome(), {
        path: rawPath,
        kind,
        enabled,
        ...(label ? { label } : {}),
        ...(signal ? { signal } : {}),
      })
      return {
        ok: true,
        entry,
        schemaVersion: updated.schemaVersion,
        revision: updated.revision,
        sources: updated.sources,
        dirs: updated.sources.filter((s) => s.kind === 'directory'),
        preferences: updated.preferences,
      }
    }
    if (action === 'remove-source') {
      const explicitKind = body.kind === 'mcp-file' || body.kind === 'directory' ? kind : undefined
      const { config: updated, removed } = await removeCustomSource(requireDshHome(), rawPath, explicitKind, {
        ...(signal ? { signal } : {}),
      })
      return {
        ok: true,
        ...(removed ? { removed } : {}),
        schemaVersion: updated.schemaVersion,
        revision: updated.revision,
        sources: updated.sources,
        dirs: updated.sources.filter((s) => s.kind === 'directory'),
        preferences: updated.preferences,
      }
    }
    if (action === 'toggle-source') {
      const enabled = body.enabled !== false
      const updated = await setCustomSourceEnabled(requireDshHome(), rawPath, enabled, {
        kind,
        ...(label ? { label } : {}),
        ...(signal ? { signal } : {}),
      })
      return {
        ok: true,
        schemaVersion: updated.schemaVersion,
        revision: updated.revision,
        sources: updated.sources,
        dirs: updated.sources.filter((s) => s.kind === 'directory'),
        preferences: updated.preferences,
      }
    }
    if (action === 'update-preferences') {
      const rawPrefs = body.preferences && typeof body.preferences === 'object' && !Array.isArray(body.preferences)
        ? (body.preferences as Partial<ImportUserPreferences>)
        : {}
      const updated = await updateImportPreferences(requireDshHome(), rawPrefs, {
        ...(signal ? { signal } : {}),
      })
      return {
        ok: true,
        schemaVersion: updated.schemaVersion,
        revision: updated.revision,
        sources: updated.sources,
        dirs: updated.sources.filter((s) => s.kind === 'directory'),
        preferences: updated.preferences,
      }
    }
    throw new HttpBodyError(400, `Unsupported import config action: ${action}`)
  }

  const resolveMcpHostServices = (sourceCtx?: CordisHostContext): McpHostServices => {
    const target = sourceCtx ?? ctx
    return {
      settings: safeGetService<DshSettingsServiceLike>(target, 'settings'),
      credentials: safeGetService<DshCredentialsServiceLike>(target, 'credentials'),
      mcpManager: safeGetService<DshMcpManagerLike>(target, 'mcpManager'),
    }
  }

  const handleSkillsScan = async (body: Record<string, unknown>, signal?: AbortSignal) => {
    const customDir = extractOptionalRawPath(body.customDir)
    const res = await skillManager.scan({
      dshHome: dshHome ?? '',
      ...(customDir ? { customDir } : {}),
      ...(signal ? { signal } : {}),
    })
    return { ok: true, ...res }
  }

  const handleSkillsImport = async (body: Record<string, unknown>) => {
    const scanId = typeof body.scanId === 'string' ? body.scanId.trim() : ''
    if (!scanId) throw new HttpBodyError(400, 'Missing scanId')
    const rawSelections = Array.isArray(body.selections) ? body.selections : []
    const selections: SkillImportSelection[] = []
    for (const raw of rawSelections) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      if (typeof rec.itemId !== 'string' || !rec.itemId.trim()) continue
      const conflictAction = (rec.conflictAction === 'skip' || rec.conflictAction === 'overwrite' || rec.conflictAction === 'rename')
        ? (rec.conflictAction as SkillConflictAction)
        : undefined
      const targetName = typeof rec.targetName === 'string' && rec.targetName.trim().length > 0
        ? rec.targetName.trim()
        : undefined
      selections.push({
        itemId: rec.itemId.trim(),
        ...(conflictAction ? { conflictAction } : {}),
        ...(targetName ? { targetName } : {}),
      })
    }
    const res = await skillManager.importSkills({ dshHome: requireDshHome(), scanId, selections })
    return { ok: true, ...res }
  }

  const handleMcpScan = async (body: Record<string, unknown>, sourceCtx?: CordisHostContext, signal?: AbortSignal) => {
    const customDir = extractOptionalRawPath(body.customDir)
    const customFile = extractOptionalRawPath(body.customFile)
    const res = await mcpImportManager.scan({
      dshHome: dshHome ?? '',
      hostServices: resolveMcpHostServices(sourceCtx),
      ...(customDir ? { customDir } : {}),
      ...(customFile ? { customFile } : {}),
      ...(signal ? { signal } : {}),
    })
    return { ok: true, ...res }
  }

  const handleMcpImport = async (body: Record<string, unknown>, sourceCtx?: CordisHostContext) => {
    const scanId = typeof body.scanId === 'string' ? body.scanId.trim() : ''
    if (!scanId) throw new HttpBodyError(400, 'Missing scanId')
    const rawSelections = Array.isArray(body.selections) ? body.selections : []
    const selections: McpImportSelection[] = []
    for (const raw of rawSelections) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      if (typeof rec.itemId !== 'string' || !rec.itemId.trim()) continue
      const conflictAction = (rec.conflictAction === 'skip' || rec.conflictAction === 'overwrite' || rec.conflictAction === 'rename')
        ? (rec.conflictAction as McpConflictAction)
        : undefined
      const targetName = typeof rec.targetName === 'string' && rec.targetName.trim().length > 0
        ? rec.targetName.trim()
        : undefined
      const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : undefined
      const allowLegacySseAsHttp = rec.allowLegacySseAsHttp === true
      selections.push({
        itemId: rec.itemId.trim(),
        ...(conflictAction ? { conflictAction } : {}),
        ...(targetName ? { targetName } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(allowLegacySseAsHttp ? { allowLegacySseAsHttp: true } : {}),
      })
    }
    const res = await mcpImportManager.importServers({
      dshHome: requireDshHome(),
      scanId,
      selections,
      hostServices: resolveMcpHostServices(sourceCtx),
    })
    return { ok: true, ...res }
  }

  const handleMcpProbe = async (body: Record<string, unknown>, sourceCtx?: CordisHostContext) => {
    const serverName = typeof body.serverName === 'string' ? body.serverName.trim() : ''
    if (!serverName) throw new HttpBodyError(400, 'Missing serverName')
    const enableOnSuccess = body.enableOnSuccess === true
    return await mcpImportManager.probeServer({
      dshHome: requireDshHome(),
      serverName,
      enableOnSuccess,
      hostServices: resolveMcpHostServices(sourceCtx),
    })
  }

  const handleMutateSavedDirs = async (body: Record<string, unknown>, signal?: AbortSignal) => {
    const targetDshHome = requireDshHome()
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'add'
    const rawPath = typeof body.path === 'string' ? body.path : ''
    const label = typeof body.label === 'string' ? body.label : undefined
    const kind: CustomSourceKind = body.kind === 'mcp-file' ? 'mcp-file' : 'directory'
    if (kind === 'mcp-file') {
      if (action === 'remove' || action === 'delete') {
        const { config: updated, removed } = await removeCustomSource(targetDshHome, rawPath, 'mcp-file', {
          ...(signal ? { signal } : {}),
        })
        return {
          ok: true,
          ...(removed ? { removed } : {}),
          revision: updated.revision,
          dirs: updated.sources.filter((s) => s.kind === 'directory'),
          sources: updated.sources,
        }
      }
      if (action === 'toggle' || action === 'set-enabled') {
        const enabled = body.enabled !== false
        const updated = await setCustomSourceEnabled(targetDshHome, rawPath, enabled, {
          kind: 'mcp-file',
          ...(label ? { label } : {}),
          ...(signal ? { signal } : {}),
        })
        return {
          ok: true,
          revision: updated.revision,
          dirs: updated.sources.filter((s) => s.kind === 'directory'),
          sources: updated.sources,
        }
      }
      if (action === 'add' || action === 'upsert') {
        const enabled = body.enabled !== false
        const { config: updated, entry } = await upsertCustomSource(targetDshHome, {
          path: rawPath,
          kind: 'mcp-file',
          enabled,
          ...(label ? { label } : {}),
          ...(signal ? { signal } : {}),
        })
        return {
          ok: true,
          entry,
          revision: updated.revision,
          dirs: updated.sources.filter((s) => s.kind === 'directory'),
          sources: updated.sources,
        }
      }
      throw new HttpBodyError(400, `Unsupported saved-dirs action: ${action}`)
    }
    if (action === 'remove' || action === 'delete') {
      const updated = await removeSavedDir(targetDshHome, rawPath, signal)
      const cfg = await loadImportConfig(targetDshHome)
      return { ok: true, revision: cfg.revision, dirs: updated.dirs, sources: cfg.sources }
    }
    if (action === 'toggle' || action === 'set-enabled') {
      const enabled = body.enabled !== false
      const updated = await setSavedDirEnabled(targetDshHome, rawPath, enabled, label, signal)
      const cfg = await loadImportConfig(targetDshHome)
      return { ok: true, revision: cfg.revision, dirs: updated.dirs, sources: cfg.sources }
    }
    if (action === 'add' || action === 'upsert') {
      const enabled = body.enabled !== false
      const updated = await upsertSavedDir(targetDshHome, {
        path: rawPath,
        enabled,
        ...(label ? { label } : {}),
        ...(signal ? { signal } : {}),
      })
      const cfg = await loadImportConfig(targetDshHome)
      return { ok: true, revision: cfg.revision, dirs: updated.dirs, sources: cfg.sources }
    }
    throw new HttpBodyError(400, `Unsupported saved-dirs action: ${action}`)
  }

  const handleImport = async (body: Record<string, unknown>, sourceCtx: CordisHostContext) => {
    const targetDshHome = requireDshHome()
    const keys = Array.isArray(body.keys)
      ? body.keys.filter((k): k is string => typeof k === 'string')
      : undefined
    const scanId = typeof body.scanId === 'string' && body.scanId.trim().length > 0
      ? body.scanId.trim()
      : undefined
    const hostPersistence = buildHostPersistence(sourceCtx)
    const result = await engine.importSessions({
      dshHome: targetDshHome,
      compression,
      ...(scanId ? { scanId } : {}),
      ...(keys ? { keys } : {}),
      ...(hostPersistence ? { hostPersistence } : {}),
    })

    // Resolve optional D2 settle targets passed by caller (either `settleTargets`
    // array or `settleDecisions` map keyed by dedup key). Backward-compatible:
    // omitted parameters perform zero server-side settlement writes.
    const nowMs = Date.now()
    const importedByKey = new Map(
      result.results
        .filter((r) => (r.action === 'imported' || r.action === 'appended') && r.targetSessionId)
        .map((r) => [r.key, r]),
    )
    const importedById = new Map(
      result.results
        .filter((r) => (r.action === 'imported' || r.action === 'appended') && r.targetSessionId)
        .map((r) => [r.targetSessionId, r]),
    )

    const activeIds: string[] = []
    const resolvedTargets = new Map<string, SettleTarget>()
    if (Array.isArray(body.settleTargets)) {
      for (const raw of body.settleTargets) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw as Record<string, unknown>
        const keyStr = typeof rec.key === 'string' ? rec.key.trim() : ''
        const sidStr = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : ''
        const matched = (sidStr ? importedById.get(sidStr) : undefined)
          ?? (keyStr ? importedByKey.get(keyStr) : undefined)
        if (rec.active === true) {
          if (matched?.action === 'appended') activeIds.push(matched.targetSessionId)
          continue
        }
        const sessionId = sidStr || matched?.targetSessionId || ''
        if (!sessionId) continue
        const settledAt = isValidIsoUtcString(rec.settledAt)
          ? rec.settledAt
          : (isValidIsoUtcString(matched?.lastActivityAt)
              ? matched!.lastActivityAt!
              : resolveSettledAtIso(null, nowMs))
        resolvedTargets.set(sessionId, { sessionId, settledAt })
      }
    } else if (body.settleDecisions && typeof body.settleDecisions === 'object' && !Array.isArray(body.settleDecisions)) {
      for (const [key, rawDecision] of Object.entries(body.settleDecisions as Record<string, unknown>)) {
        const matched = importedByKey.get(key)
        if (!matched || !matched.targetSessionId) continue
        const shouldSettle =
          rawDecision === 'settled'
          || rawDecision === true
          || (typeof rawDecision === 'object' && rawDecision !== null && (rawDecision as Record<string, unknown>).settle === true)
        if (!shouldSettle) continue
        const explicitIso =
          typeof rawDecision === 'object' && rawDecision !== null
            ? (rawDecision as Record<string, unknown>).settledAt
            : undefined
        const settledAt = isValidIsoUtcString(explicitIso)
          ? explicitIso
          : (isValidIsoUtcString(matched.lastActivityAt)
              ? matched.lastActivityAt!
              : resolveSettledAtIso(null, nowMs))
        resolvedTargets.set(matched.targetSessionId, { sessionId: matched.targetSessionId, settledAt })
      }
    }

    const settleTargets = [...resolvedTargets.values()]
    let settledCount = 0
    if (settleTargets.length > 0 || activeIds.length > 0) {
      settledCount = await persistSettleTargetsToTaskSidebarState(targetDshHome, settleTargets, activeIds)
    }

    return {
      ok: true,
      ...result,
      ...(settleTargets.length > 0 ? { settleTargets, settledCount } : {}),
    }
  }

  const disposers: Array<() => void> = []

  const resolveConnection = (wsCtx: CordisHostContext): HostConnection | undefined =>
    safeGetService<HostConnection>(wsCtx, 'connection')

  const mountWebServer = (wsCtx: CordisHostContext): void => {
    if (!wsCtx.webServer || typeof wsCtx.webServer.register !== 'function') return
    const registerRoutes = () => wsCtx.webServer!.register({
      kind: 'prefix',
      path: API_PREFIX_PATH,
      handler: async (req, res) => {
        try {
          const authError = enforceOwnerAdmission(resolveConnection(wsCtx), req)
          if (authError) {
            sendJson(res, authError.status, { ok: false, error: authError.error })
            return
          }

          const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
          const pathname = parsedUrl.pathname
          if (req.method === 'GET' && pathname === `${API_PREFIX_PATH}/health`) {
            sendJson(res, 200, { ok: true, plugin: name })
            return
          }
          if (req.method === 'GET' && pathname === API_SAVED_DIRS_PATH) {
            sendJson(res, 200, await handleGetSavedDirs())
            return
          }
          if (req.method === 'GET' && pathname === API_CONFIG_PATH) {
            sendJson(res, 200, await handleGetConfig())
            return
          }
          if (req.method === 'GET' && pathname === API_SCAN_PROGRESS_PATH) {
            const scanId = parsedUrl.searchParams.get('scanId') ?? undefined
            sendJson(res, 200, handleGetScanProgress(scanId))
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            return
          }
          const body = await readJsonBody(req, MAX_API_BODY_BYTES, bodyReadTimeoutMs)
          const runWithClientAbort = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
            const reqAbort = new AbortController()
            const onDisconnect = (): void => {
              if (!res.writableEnded) reqAbort.abort()
            }
            const onReqAborted = (): void => {
              reqAbort.abort()
            }
            if (typeof res.on === 'function') res.on('close', onDisconnect)
            if (typeof req.on === 'function') req.on('aborted', onReqAborted)
            const sock = req.socket
            if (sock && typeof sock.on === 'function') sock.on('close', onDisconnect)
            try {
              return await fn(reqAbort.signal)
            } finally {
              if (typeof res.off === 'function') res.off('close', onDisconnect)
              else if (typeof res.removeListener === 'function') res.removeListener('close', onDisconnect)
              if (typeof req.off === 'function') req.off('aborted', onReqAborted)
              else if (typeof req.removeListener === 'function') req.removeListener('aborted', onReqAborted)
              if (sock) {
                if (typeof sock.off === 'function') sock.off('close', onDisconnect)
                else if (typeof sock.removeListener === 'function') sock.removeListener('close', onDisconnect)
              }
            }
          }
          if (pathname === API_SCAN_PATH) {
            sendJson(res, 200, await runWithClientAbort((sig) => handleScan(body, wsCtx, sig)))
            return
          }
          if (pathname === API_SCAN_CANCEL_PATH) {
            sendJson(res, 200, handleCancelScan(body))
            return
          }
          if (pathname === API_IMPORT_PATH) {
            sendJson(res, 200, await handleImport(body, wsCtx))
            return
          }
          if (pathname === API_SAVED_DIRS_PATH) {
            sendJson(res, 200, await runWithClientAbort((sig) => handleMutateSavedDirs(body, sig)))
            return
          }
          if (pathname === API_CONFIG_PATH) {
            sendJson(res, 200, await runWithClientAbort((sig) => handleMutateConfig(body, sig)))
            return
          }
          if (pathname === API_SKILLS_SCAN_PATH) {
            sendJson(res, 200, await runWithClientAbort((sig) => handleSkillsScan(body, sig)))
            return
          }
          if (pathname === API_SKILLS_IMPORT_PATH) {
            sendJson(res, 200, await handleSkillsImport(body))
            return
          }
          if (pathname === API_MCP_SCAN_PATH) {
            sendJson(res, 200, await runWithClientAbort((sig) => handleMcpScan(body, wsCtx, sig)))
            return
          }
          if (pathname === API_MCP_IMPORT_PATH) {
            sendJson(res, 200, await handleMcpImport(body, wsCtx))
            return
          }
          if (pathname === API_MCP_PROBE_PATH) {
            sendJson(res, 200, await handleMcpProbe(body, wsCtx))
            return
          }
          sendJson(res, 404, { ok: false, error: `Unknown session-import endpoint: ${pathname}` })
        } catch (err) {
          if (err instanceof ScanAbortedError || (err instanceof SecurityError && err.code === 'SCAN_ABORTED')) {
            sendJson(res, 499, { ok: false, aborted: true, error: err.message })
            return
          }
          if (err instanceof ScanSnapshotError || err instanceof DuplicateScanIdError) {
            sendJson(res, err.status, { ok: false, code: err.code, error: err.message })
            return
          }
          if (err instanceof SecurityError) {
            const secStatus = err.code === 'IMPORT_CONFIG_TOO_LARGE'
              ? 413
              : err.code === 'IMPORT_CONFIG_CONFLICT'
                ? 409
                : err.code === 'IMPORT_CONFIG_LOCK_TIMEOUT'
                  ? 503
                  : (
                      err.code === 'IMPORT_CONFIG_UNREADABLE'
                      || err.code === 'IMPORT_CONFIG_CORRUPT'
                      || err.code === 'CONFIG_INTEGRITY_VIOLATION'
                    )
                    ? 500
                    : 400
            sendJson(res, secStatus, { ok: false, code: err.code, error: err.message })
            return
          }
          const status = err instanceof HttpBodyError ? err.status : 400
          sendJson(res, status, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
    })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoutes, 'dsh-sora-session-import: http routes')
    } else {
      const off = registerRoutes()
      if (typeof off === 'function') disposers.push(off)
    }
  }

  if (isCordisContext) {
    ctx.inject!(['webServer', 'connection'], (child) => {
      mountWebServer(child)
    })
  } else {
    if (ctx.webServer) {
      mountWebServer(ctx)
    }
    // Legacy test-harness route hook compatibility (non-Cordis unit tests only;
    // never touch `ctx.web` on a real Cordis context where `web` is an uninjected service).
    // Strictly reuses the same fail-closed `enforceOwnerAdmission` and bounded body limits.
    if (ctx.web?.registerRoute) {
      const parseBoundedLegacyBody = (rawBody: unknown): Record<string, unknown> => {
        if (rawBody === undefined || rawBody === null) return {}
        if (typeof rawBody === 'string') {
          if (Buffer.byteLength(rawBody, 'utf8') > MAX_API_BODY_BYTES) {
            throw new HttpBodyError(413, 'Request body exceeds maximum allowed size')
          }
          if (!rawBody.trim()) return {}
          try {
            const parsed = JSON.parse(rawBody)
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {}
          } catch (err) {
            throw new HttpBodyError(400, `Invalid JSON body: ${formatSafeJsonParseError(err)}`)
          }
        }
        if (Buffer.isBuffer(rawBody) || rawBody instanceof Uint8Array) {
          if (rawBody.byteLength > MAX_API_BODY_BYTES) {
            throw new HttpBodyError(413, 'Request body exceeds maximum allowed size')
          }
          const text = Buffer.from(rawBody).toString('utf8')
          if (!text.trim()) return {}
          try {
            const parsed = JSON.parse(text)
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {}
          } catch (err) {
            throw new HttpBodyError(400, `Invalid JSON body: ${formatSafeJsonParseError(err)}`)
          }
        }
        if (typeof rawBody === 'object') {
          let serialized: string
          try {
            serialized = JSON.stringify(rawBody)
          } catch {
            throw new HttpBodyError(400, 'Invalid JSON body')
          }
          if (Buffer.byteLength(serialized, 'utf8') > MAX_API_BODY_BYTES) {
            throw new HttpBodyError(413, 'Request body exceeds maximum allowed size')
          }
          return !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : {}
        }
        return {}
      }

      const wrapLegacyRoute = (
        handler: (body: Record<string, unknown>) => Promise<unknown>,
        options: { readonly allowBody?: boolean } = { allowBody: true },
      ) => async (req: LegacyWebRequest): Promise<{ status: number; body: unknown }> => {
        try {
          const admissionReq = (req?.raw ?? req?.req ?? req) as unknown as IncomingMessage
          const authError = enforceOwnerAdmission(resolveConnection(ctx), admissionReq)
          if (authError) {
            return { status: authError.status, body: { ok: false, error: authError.error } }
          }
          const contentLenHeader = admissionReq?.headers?.['content-length']
          if (contentLenHeader !== undefined) {
            const rawLen = Array.isArray(contentLenHeader) ? contentLenHeader[0] : contentLenHeader
            const parsedLen = Number(rawLen)
            if (Number.isFinite(parsedLen) && parsedLen > MAX_API_BODY_BYTES) {
              return {
                status: 413,
                body: { ok: false, error: 'Request body exceeds maximum allowed size' },
              }
            }
          }
          const body = options.allowBody === false ? {} : parseBoundedLegacyBody(req?.body)
          return { status: 200, body: await handler(body) }
        } catch (err) {
          if (err instanceof ScanAbortedError || (err instanceof SecurityError && err.code === 'SCAN_ABORTED')) {
            return {
              status: 499,
              body: {
                ok: false,
                aborted: true,
                error: err.message,
              },
            }
          }
          if (err instanceof ScanSnapshotError || err instanceof DuplicateScanIdError) {
            return {
              status: err.status,
              body: {
                ok: false,
                code: err.code,
                error: err.message,
              },
            }
          }
          if (err instanceof SecurityError) {
            const secStatus = err.code === 'IMPORT_CONFIG_TOO_LARGE'
              ? 413
              : err.code === 'IMPORT_CONFIG_CONFLICT'
                ? 409
                : err.code === 'IMPORT_CONFIG_LOCK_TIMEOUT'
                  ? 503
                  : (
                      err.code === 'IMPORT_CONFIG_UNREADABLE'
                      || err.code === 'IMPORT_CONFIG_CORRUPT'
                      || err.code === 'CONFIG_INTEGRITY_VIOLATION'
                    )
                    ? 500
                    : 400
            return {
              status: secStatus,
              body: {
                ok: false,
                code: err.code,
                error: err.message,
              },
            }
          }
          const status = err instanceof HttpBodyError ? err.status : 400
          return {
            status,
            body: {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
          }
        }
      }

      const registerLegacy = (
        method: string,
        path: string,
        handler: (body: Record<string, unknown>) => Promise<unknown>,
        allowBody = true,
      ): void => {
        const off = ctx.web!.registerRoute!(method, path, wrapLegacyRoute(handler, { allowBody }))
        if (typeof off === 'function') disposers.push(off)
      }

      registerLegacy('GET', `${API_PREFIX_PATH}/health`, async () => ({ ok: true, plugin: name }), false)
      registerLegacy('GET', API_SAVED_DIRS_PATH, async () => await handleGetSavedDirs(), false)
      registerLegacy('GET', API_CONFIG_PATH, async () => await handleGetConfig(), false)
      registerLegacy('GET', API_SCAN_PROGRESS_PATH, async () => handleGetScanProgress(), false)
      registerLegacy('POST', API_SAVED_DIRS_PATH, (body) => handleMutateSavedDirs(body))
      registerLegacy('POST', API_CONFIG_PATH, (body) => handleMutateConfig(body))
      registerLegacy('POST', API_SCAN_PATH, (body) => handleScan(body, ctx))
      registerLegacy('POST', API_SCAN_CANCEL_PATH, async (body) => handleCancelScan(body))
      registerLegacy('POST', API_IMPORT_PATH, (body) => handleImport(body, ctx))
      registerLegacy('POST', API_SKILLS_SCAN_PATH, (body) => handleSkillsScan(body))
      registerLegacy('POST', API_SKILLS_IMPORT_PATH, (body) => handleSkillsImport(body))
      registerLegacy('POST', API_MCP_SCAN_PATH, (body) => handleMcpScan(body, ctx))
      registerLegacy('POST', API_MCP_IMPORT_PATH, (body) => handleMcpImport(body, ctx))
      registerLegacy('POST', API_MCP_PROBE_PATH, (body) => handleMcpProbe(body, ctx))
    }
  }

  const disposeEngine = (): void => {
    cancelActiveScan()
    void engine.dispose().catch(() => {})
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeEngine, 'dsh-sora-session-import: scan worker')
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', disposeEngine)
  }

  return () => {
    disposeEngine()
    for (const dispose of disposers) {
      dispose()
    }
  }
}

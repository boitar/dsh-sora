/**
 * Pi Desktop provider backed by Node 24 native `node:sqlite` (`DatabaseSync` read-only).
 *
 * Zero external native dependencies. Filters `task_type != 'subagent_child'` to import
 * only top-level main sessions, degrades gracefully on missing tables, empty DBs, or
 * read-only lock errors, and uses O(S + M) single-pass / batched SQL queries to avoid N+1 scans.
 * @module @dsh-sora/dsh-session-import/providers/pi-desktop
 */

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  dedupExistingRealDirs,
  dedupExistingRealFiles,
  mergeAutoAndExplicitDirs,
  type ResolvedProviderRootEntry,
} from '../core/discovery.ts'
import {
  getSafeAutoEnvPath,
  isValidSqliteFile,
  sanitizeAutoBaseDir,
  SecurityError,
  verifySqliteFileForRead,
  walkFilesSafelyWithMeta,
  type ExpectedFileIdentity,
  type VerifiedSqliteFile,
} from '../core/security.ts'
import { normalizePathForCompare } from '../core/workspace-match.ts'
import type {
  DiscoveredSession,
  NormalizedMessage,
  NormalizedToolCall,
  ProviderScanContext,
  ScannedSessionDescriptor,
  ScanWarning,
  SessionProvider,
  SourceFileMeta,
} from '../core/types.ts'
import { deriveTitle, extractTextAndReasoning, normalizeTimestamp } from './helpers.ts'

const SQLITE_IN_CHUNK_SIZE = 200

function getTableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => String(r.name ?? '')))
}

function getColumnNames(db: DatabaseSync, table: string): Set<string> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return new Set()
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => String(r.name ?? '')))
}

async function resolvePiDesktopRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
  const probeOpts = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
  }
  if (ctx.resolvedRoots) {
    if (ctx.customDir) {
      return ctx.resolvedRoots.map((p) => ({ path: p, allowUnc: true }))
    }
    const explicitDirs = ctx.sharedExtraRoots && ctx.sharedExtraRoots.length > 0
      ? await dedupExistingRealDirs(ctx.sharedExtraRoots, { ...probeOpts, allowUnc: true })
      : []
    const explicitKeys = new Set(explicitDirs.map(normalizePathForCompare))
    return ctx.resolvedRoots.map((p) => ({ path: p, allowUnc: explicitKeys.has(normalizePathForCompare(p)) }))
  }
  if (ctx.customDir) {
    const dirs = await dedupExistingRealDirs([ctx.customDir], { ...probeOpts, allowUnc: true })
    return dirs.map((p) => ({ path: p, allowUnc: true }))
  }
  const directFiles: string[] = []
  const explicit = getSafeAutoEnvPath(ctx.env, 'PI_DESKTOP_DB')
  if (explicit) directFiles.push(explicit)

  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  const dirCandidates: string[] = safeHomeDir
    ? [
        join(safeHomeDir, '.pi', 'desktop'),
        join(safeHomeDir, 'Library', 'Application Support', 'pi-desktop'),
        join(safeHomeDir, 'Library', 'Application Support', 'PI-Desktop'),
        join(safeHomeDir, '.local', 'share', 'pi-desktop'),
      ]
    : []
  const piDesktopDir = getSafeAutoEnvPath(ctx.env, 'PI_DESKTOP_DIR')
  if (piDesktopDir) dirCandidates.push(piDesktopDir)
  const piDesktopDataDir = getSafeAutoEnvPath(ctx.env, 'PI_DESKTOP_DATA_DIR')
  if (piDesktopDataDir) dirCandidates.push(piDesktopDataDir)
  const xdgData = getSafeAutoEnvPath(ctx.env, 'XDG_DATA_HOME')
  if (xdgData) dirCandidates.push(join(xdgData, 'pi-desktop'))
  const appData = getSafeAutoEnvPath(ctx.env, 'APPDATA')
  if (appData) dirCandidates.push(join(appData, 'pi-desktop'))
  const localAppData = getSafeAutoEnvPath(ctx.env, 'LOCALAPPDATA')
  if (localAppData) dirCandidates.push(join(localAppData, 'pi-desktop'))

  if (ctx.extraRootsBySource?.['pi-desktop']) dirCandidates.push(...ctx.extraRootsBySource['pi-desktop'])

  const existingFiles = await dedupExistingRealFiles(directFiles, { ...probeOpts, allowUnc: false })
  const existingDirs = await mergeAutoAndExplicitDirs(dirCandidates, ctx.sharedExtraRoots ?? [], probeOpts)
  return [
    ...existingFiles.map((p) => ({ path: p, allowUnc: false })),
    ...existingDirs,
  ]
}

export async function resolvePiDesktopRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolvePiDesktopRootEntries(ctx)).map((r) => r.path)
}

async function resolveCandidateDbPaths(ctx: ProviderScanContext): Promise<string[]> {
  const probeOpts = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
  }
  const roots = await resolvePiDesktopRootEntries(ctx)
  const autoFiles: string[] = []
  const explicitFiles: string[] = []
  for (const { path: r, allowUnc } of roots) {
    if (ctx.signal?.aborted) break
    const lower = r.toLowerCase()
    if (lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.sqlite3')) {
      if (allowUnc) explicitFiles.push(r)
      else autoFiles.push(r)
      continue
    }
    const walked = await walkFilesSafelyWithMeta(
      r,
      (_full, name) => name.endsWith('.db') || name.endsWith('.sqlite') || name.endsWith('.sqlite3'),
      {
        ...(allowUnc ? { allowUnc: true } : {}),
        ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
        ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
        ...probeOpts,
      },
    )
    if (walked.truncated) ctx.onTruncated?.()
    if (allowUnc) explicitFiles.push(...walked.files)
    else autoFiles.push(...walked.files)
  }

  const verifiedAuto = await dedupExistingRealFiles(autoFiles, { ...probeOpts, allowUnc: false })
  const verifiedExplicit = explicitFiles.length > 0
    ? await dedupExistingRealFiles(explicitFiles, { ...probeOpts, allowUnc: true })
    : []
  const seen = new Set<string>()
  const merged: string[] = []
  for (const f of [...verifiedAuto, ...verifiedExplicit]) {
    const k = normalizePathForCompare(f)
    if (seen.has(k)) continue
    seen.add(k)
    merged.push(f)
  }
  return merged
}

function parseDesktopMessageRow(row: Record<string, unknown>): NormalizedMessage | undefined {
  const roleRaw = String(row.role ?? '').toLowerCase()
  const ts = normalizeTimestamp(row.created_at ?? row.timestamp ?? row.time_created, Date.now())

  let contentVal: unknown = row.content ?? row.text ?? ''
  if (typeof contentVal === 'string' && (contentVal.startsWith('[') || contentVal.startsWith('{'))) {
    try {
      contentVal = JSON.parse(contentVal)
    } catch {
      // Plain text starting with '[' or '{'.
    }
  }
  const { text, reasoning: extractedReasoning } = extractTextAndReasoning(contentVal)
  const reasoning = typeof row.reasoning === 'string' && row.reasoning.length > 0
    ? row.reasoning
    : extractedReasoning

  if (roleRaw === 'user' || roleRaw === 'system') {
    if (!text) return undefined
    return { role: roleRaw, content: text, timestamp: ts }
  }

  if (roleRaw === 'assistant') {
    const toolCalls: NormalizedToolCall[] = []
    if (typeof row.tool_calls === 'string' && row.tool_calls.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(row.tool_calls) as Iterable<Record<string, unknown>>
        for (const tc of parsed) {
          const callId = String(tc.id ?? tc.callId ?? '')
          const name = String(tc.name ?? 'tool')
          const args = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {})
          if (callId) toolCalls.push({ callId, name, arguments: args })
        }
      } catch {
        // Ignore malformed tool_calls JSON.
      }
    }
    if (!text && !reasoning && toolCalls.length === 0) return undefined
    return {
      role: 'assistant',
      content: text,
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      timestamp: ts,
    }
  }

  if (roleRaw === 'tool' || roleRaw === 'toolresult' || roleRaw === 'tool_result') {
    const callId = String(row.tool_call_id ?? row.toolCallId ?? '')
    if (!callId) return undefined
    return {
      role: 'tool',
      content: text,
      timestamp: ts,
      toolResult: {
        callId,
        name: String(row.tool_name ?? row.name ?? 'tool'),
        content: text,
        isError: Boolean(row.is_error),
      },
    }
  }

  return undefined
}

interface PiDesktopSchema {
  readonly tables: Set<string>
  readonly sessionTable: string
  readonly whereClause: string
  readonly orderSession: string
  readonly messageTable: string
  readonly fkCol: string
  readonly msgOrder: string
}

function inspectPiDesktopSchema(db: DatabaseSync): PiDesktopSchema | undefined {
  const tables = getTableNames(db)
  const sessionTable = tables.has('sessions') ? 'sessions' : (tables.has('tasks') ? 'tasks' : undefined)
  if (!sessionTable) return undefined

  const sessionCols = getColumnNames(db, sessionTable)
  if (!sessionCols.has('id')) return undefined

  const hasTaskType = sessionCols.has('task_type')
  const messageTable = tables.has('messages')
    ? 'messages'
    : (tables.has('session_messages') ? 'session_messages' : undefined)
  if (!messageTable) return undefined

  const msgCols = getColumnNames(db, messageTable)
  const fkCol = msgCols.has('session_id') ? 'session_id' : (msgCols.has('task_id') ? 'task_id' : undefined)
  if (!fkCol) return undefined

  const whereClause = hasTaskType
    ? `WHERE COALESCE(task_type, '') != 'subagent_child'`
    : ''
  const orderSession = sessionCols.has('updated_at')
    ? 'ORDER BY updated_at DESC'
    : (sessionCols.has('created_at') ? 'ORDER BY created_at DESC' : '')
  const msgOrder = msgCols.has('seq')
    ? 'ORDER BY seq ASC, rowid ASC'
    : (msgCols.has('created_at') ? 'ORDER BY created_at ASC, rowid ASC' : 'ORDER BY rowid ASC')

  return { tables, sessionTable, whereClause, orderSession, messageTable, fkCol, msgOrder }
}

function loadRelatedPaths(db: DatabaseSync, tables: ReadonlySet<string>): Map<string, string> {
  const relatedPathById = new Map<string, string>()
  for (const relTable of ['workspaces', 'workspace', 'projects', 'project']) {
    if (!tables.has(relTable)) continue
    const cols = getColumnNames(db, relTable)
    if (!cols.has('id')) continue
    const pathCol = ['path', 'cwd', 'directory', 'worktree', 'root_path'].find((c) => cols.has(c))
    if (!pathCol) continue
    try {
      const rows = db.prepare(`SELECT id, ${pathCol} AS rel_path FROM ${relTable}`).iterate() as Iterable<{
        id?: unknown
        rel_path?: unknown
      }>
      for (const r of rows) {
        if (r.id != null && typeof r.rel_path === 'string' && r.rel_path.trim().length > 0) {
          relatedPathById.set(`${relTable}:${String(r.id)}`, r.rel_path.trim())
          relatedPathById.set(String(r.id), r.rel_path.trim())
        }
      }
    } catch {
      // Non-fatal fallback lookup
    }
  }
  return relatedPathById
}

function resolveSessionCwd(sRow: Record<string, unknown>, relatedPathById: ReadonlyMap<string, string>): string | undefined {
  const directCwd = [sRow.cwd, sRow.workspace_path, sRow.directory, sRow.project_path].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  )
  const fkWorkspace = sRow.workspace_id != null
    ? (relatedPathById.get(`workspaces:${String(sRow.workspace_id)}`)
      ?? relatedPathById.get(`workspace:${String(sRow.workspace_id)}`)
      ?? relatedPathById.get(String(sRow.workspace_id)))
    : undefined
  const fkProject = sRow.project_id != null
    ? (relatedPathById.get(`projects:${String(sRow.project_id)}`)
      ?? relatedPathById.get(`project:${String(sRow.project_id)}`)
      ?? relatedPathById.get(String(sRow.project_id)))
    : undefined
  return (directCwd ?? fkWorkspace ?? fkProject)?.trim() || undefined
}

async function openVerifiedPiDesktopSqliteReadOnly(
  dbPath: string,
  options: {
    readonly allowedRoot?: string
    readonly expectedIdentity?: ExpectedFileIdentity
    readonly maxBytes?: number
    readonly verifiedSqlite?: VerifiedSqliteFile
  },
): Promise<{ readonly db: DatabaseSync; readonly safePath: string }> {
  const verified = options.verifiedSqlite ?? await verifySqliteFileForRead(dbPath, options)
  const db = new DatabaseSync(verified.safePath, { readOnly: true })
  try {
    const postLst = await lstat(verified.safePath, { bigint: true })
    if (postLst.isSymbolicLink() || postLst.dev !== verified.dev || postLst.ino !== verified.ino) {
      throw new SecurityError('SYMLINK_ESCAPE', `SQLite database identity changed during open: ${verified.safePath}`)
    }
  } catch (err) {
    try { db.close() } catch { /* ignore */ }
    throw err
  }
  return { db, safePath: verified.safePath }
}

/**
 * Scan-phase O(S + M) single-pass summary reader for Pi Desktop SQLite DBs.
 * Executes a single sequential scan over the message table instead of N per-session queries.
 */
export async function scanPiDesktopDbSummaries(
  dbPath: string,
  options: {
    readonly warnings: ScanWarning[]
    readonly signal?: AbortSignal
    readonly sourceFileMeta?: SourceFileMeta
    readonly allowedRoot?: string
    readonly expectedIdentity?: ExpectedFileIdentity
    readonly maxBytes?: number
    readonly verifiedSqlite?: VerifiedSqliteFile
  },
): Promise<ScannedSessionDescriptor[]> {
  let db: DatabaseSync | undefined
  try {
    const opened = await openVerifiedPiDesktopSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.verifiedSqlite ? { verifiedSqlite: options.verifiedSqlite } : {}),
    })
    db = opened.db
    const schema = inspectPiDesktopSchema(db)
    if (!schema) return []

    interface SessionAccum {
      readonly row: Record<string, unknown>
      readonly contentHash: ReturnType<typeof createHash>
      messageCount: number
      firstMsgTs?: number
      lastMsgTs?: number
      firstUserText?: string
      firstUserTimestamp?: number
    }

    const sessionMap = new Map<string, SessionAccum>()
    const sessionOrder: string[] = []
    const sessionIter = db
      .prepare(`SELECT * FROM ${schema.sessionTable} ${schema.whereClause} ${schema.orderSession}`)
      .iterate() as Iterable<Record<string, unknown>>

    for (const sRow of sessionIter) {
      if (options.signal?.aborted) return []
      const id = String(sRow.id ?? '')
      if (!id) continue
      const contentHash = createHash('sha256')
      contentHash.update(`pi-desktop:${id}\n`)
      sessionMap.set(id, { row: sRow, contentHash, messageCount: 0 })
      sessionOrder.push(id)
    }
    if (sessionMap.size === 0) return []

    const relatedPathById = loadRelatedPaths(db, schema.tables)

    const msgIter = db
      .prepare(`SELECT * FROM ${schema.messageTable} ${schema.msgOrder}`)
      .iterate() as Iterable<Record<string, unknown>>

    for (const mRow of msgIter) {
      if (options.signal?.aborted) return []
      const sid = String(mRow[schema.fkCol] ?? '')
      const acc = sessionMap.get(sid)
      if (!acc) continue
      const parsed = parseDesktopMessageRow(mRow)
      if (!parsed) continue

      acc.messageCount += 1
      if (acc.firstMsgTs === undefined) acc.firstMsgTs = parsed.timestamp
      acc.lastMsgTs = parsed.timestamp
      if (parsed.role === 'user' && acc.firstUserText === undefined && parsed.content.trim().length > 0) {
        acc.firstUserText = parsed.content.trim().slice(0, 256)
        acc.firstUserTimestamp = parsed.timestamp
      }
      acc.contentHash.update(
        JSON.stringify({
          role: parsed.role,
          content: parsed.content,
          reasoning: parsed.reasoning ?? '',
          toolCalls: parsed.toolCalls ?? null,
          toolResult: parsed.toolResult ?? null,
        }),
      )
      acc.contentHash.update('\n')
    }

    const descriptors: ScannedSessionDescriptor[] = []
    const rootDir = options.allowedRoot ?? options.sourceFileMeta?.authorizedRoot
    for (const id of sessionOrder) {
      const acc = sessionMap.get(id)!
      if (acc.messageCount === 0) continue
      const sRow = acc.row
      const cwd = resolveSessionCwd(sRow, relatedPathById)
      const createdAt = normalizeTimestamp(sRow.created_at, acc.firstMsgTs ?? Date.now())
      const updatedAt = normalizeTimestamp(sRow.updated_at, acc.lastMsgTs ?? createdAt)
      const firstUserMessages: NormalizedMessage[] = acc.firstUserText
        ? [{ role: 'user', content: acc.firstUserText, timestamp: acc.firstUserTimestamp ?? createdAt }]
        : []
      const title = deriveTitle(sRow.title ?? sRow.name, firstUserMessages, id)
      acc.contentHash.update(`meta:${acc.messageCount}:${updatedAt}`)
      const headSignature = `full:${acc.contentHash.digest('hex')}`

      descriptors.push({
        source: 'pi-desktop',
        sourceSessionId: id,
        title,
        ...(cwd ? { cwd } : {}),
        createdAt,
        updatedAt,
        messageCount: acc.messageCount,
        ...(acc.firstUserText ? { firstUserText: acc.firstUserText, firstUserTimestamp: acc.firstUserTimestamp } : {}),
        sourcePaths: [dbPath],
        headSignature,
        ...(options.sourceFileMeta ? { sourceFiles: [options.sourceFileMeta] } : {}),
        ...(rootDir ? { rootDir } : {}),
        metadata: { taskType: sRow.task_type ?? 'main' },
      })
    }

    return descriptors
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings.push({
      source: 'pi-desktop',
      path: dbPath,
      message: err instanceof Error ? err.message : String(err),
    })
    return []
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors.
    }
  }
}

function loadPiDesktopSessionsChunkFromDb(
  db: DatabaseSync,
  schema: PiDesktopSchema,
  dbPath: string,
  relatedPathById: ReadonlyMap<string, string>,
  sessionIds?: readonly string[],
): DiscoveredSession[] {
  const sessionRows: Record<string, unknown>[] = []
  if (sessionIds && sessionIds.length > 0) {
    const uniqueIds = [...new Set(sessionIds)]
    for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const extraWhere = schema.whereClause
        ? `${schema.whereClause} AND id IN (${placeholders})`
        : `WHERE id IN (${placeholders})`
      const rows = db
        .prepare(`SELECT * FROM ${schema.sessionTable} ${extraWhere} ${schema.orderSession}`)
        .all(...chunk) as Record<string, unknown>[]
      sessionRows.push(...rows)
    }
  } else {
    const rows = db
      .prepare(`SELECT * FROM ${schema.sessionTable} ${schema.whereClause} ${schema.orderSession}`)
      .all() as Record<string, unknown>[]
    sessionRows.push(...rows)
  }

  if (sessionRows.length === 0) return []

  const validIds = new Set(sessionRows.map((r) => String(r.id ?? '')).filter(Boolean))
  const messagesBySession = new Map<string, NormalizedMessage[]>()

  if (sessionIds && sessionIds.length > 0) {
    const idList = [...validIds]
    for (let i = 0; i < idList.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = idList.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT * FROM ${schema.messageTable} WHERE ${schema.fkCol} IN (${placeholders}) ${schema.msgOrder}`)
        .all(...chunk) as Record<string, unknown>[]
      for (const mRow of rows) {
        const sid = String(mRow[schema.fkCol] ?? '')
        const parsed = parseDesktopMessageRow(mRow)
        if (!parsed) continue
        const list = messagesBySession.get(sid) ?? []
        list.push(parsed)
        messagesBySession.set(sid, list)
      }
    }
  } else {
    const msgIter = db
      .prepare(`SELECT * FROM ${schema.messageTable} ${schema.msgOrder}`)
      .iterate() as Iterable<Record<string, unknown>>
    for (const mRow of msgIter) {
      const sid = String(mRow[schema.fkCol] ?? '')
      if (!validIds.has(sid)) continue
      const parsed = parseDesktopMessageRow(mRow)
      if (!parsed) continue
      const list = messagesBySession.get(sid) ?? []
      list.push(parsed)
      messagesBySession.set(sid, list)
    }
  }

  const sessions: DiscoveredSession[] = []
  for (const sRow of sessionRows) {
    const id = String(sRow.id ?? '')
    if (!id) continue
    const messages = messagesBySession.get(id) ?? []
    if (messages.length === 0) continue

    const cwd = resolveSessionCwd(sRow, relatedPathById)
    const createdAt = normalizeTimestamp(sRow.created_at, messages[0]!.timestamp)
    const updatedAt = normalizeTimestamp(sRow.updated_at, messages[messages.length - 1]!.timestamp)
    const title = deriveTitle(sRow.title ?? sRow.name, messages, id)

    sessions.push({
      source: 'pi-desktop',
      sourceSessionId: id,
      title,
      ...(cwd ? { cwd } : {}),
      createdAt,
      updatedAt,
      sourcePaths: [dbPath],
      messages,
      metadata: { taskType: sRow.task_type ?? 'main' },
    })
  }
  return sessions
}

/**
 * Bounded-memory batched loader for Pi Desktop SQLite DBs: opens the verified DB
 * once, processes `sessionIds` in slices of `batchSize` (default 50), and passes
 * each slice to `onBatch` so memory is released between batches.
 */
export async function forEachPiDesktopSessionBatch(
  dbPath: string,
  sessionIds: readonly string[],
  onBatch: (sessions: readonly DiscoveredSession[]) => void | Promise<void>,
  options: {
    readonly batchSize?: number
    readonly allowedRoot?: string
    readonly expectedIdentity?: ExpectedFileIdentity
    readonly maxBytes?: number
    readonly warnings?: ScanWarning[]
    readonly signal?: AbortSignal
  } = {},
): Promise<void> {
  if (sessionIds.length === 0) return
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 50, SQLITE_IN_CHUNK_SIZE))
  let db: DatabaseSync | undefined
  try {
    const opened = await openVerifiedPiDesktopSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
    db = opened.db
    const schema = inspectPiDesktopSchema(db)
    if (!schema) return
    const relatedPathById = loadRelatedPaths(db, schema.tables)

    const uniqueIds = [...new Set(sessionIds)]
    for (let i = 0; i < uniqueIds.length; i += batchSize) {
      if (options.signal?.aborted) return
      const slice = uniqueIds.slice(i, i + batchSize)
      const batch = loadPiDesktopSessionsChunkFromDb(db, schema, dbPath, relatedPathById, slice)
      if (batch.length > 0) {
        await onBatch(batch)
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings?.push({
      source: 'pi-desktop',
      path: dbPath,
      message: err instanceof Error ? err.message : String(err),
    })
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Import-phase batched loader for Pi Desktop SQLite DBs: loads full normalized messages
 * ONLY for the requested `sessionIds` (or all top-level sessions when omitted) via O(S + M) queries.
 */
export async function loadPiDesktopSessions(
  dbPath: string,
  options: {
    readonly sessionIds?: readonly string[]
    readonly warnings?: ScanWarning[]
    readonly allowedRoot?: string
    readonly expectedIdentity?: ExpectedFileIdentity
    readonly maxBytes?: number
  } = {},
): Promise<DiscoveredSession[]> {
  let db: DatabaseSync | undefined
  try {
    const opened = await openVerifiedPiDesktopSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
    db = opened.db
    const schema = inspectPiDesktopSchema(db)
    if (!schema) return []
    const relatedPathById = loadRelatedPaths(db, schema.tables)
    return loadPiDesktopSessionsChunkFromDb(db, schema, dbPath, relatedPathById, options.sessionIds)
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings?.push({
      source: 'pi-desktop',
      path: dbPath,
      message: err instanceof Error ? err.message : String(err),
    })
    return []
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors.
    }
  }
}

export const piDesktopProvider: SessionProvider = {
  id: 'pi-desktop',

  resolveRoots: resolvePiDesktopRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const candidates = await resolveCandidateDbPaths(ctx)
    const sessions: DiscoveredSession[] = []

    for (const dbPath of candidates) {
      if (ctx.signal?.aborted) break
      const valid = await isValidSqliteFile(dbPath, ctx.maxFileBytes * 8, ctx.customDir)
      if (!valid) continue
      sessions.push(...await loadPiDesktopSessions(dbPath, { warnings: ctx.warnings }))
    }

    return sessions
  },
}

/**
 * Pi Desktop provider backed by Node 24 native `node:sqlite` (`DatabaseSync` read-only).
 *
 * Zero external native dependencies. Filters `task_type != 'subagent_child'` to import
 * only top-level main sessions and degrades gracefully on missing tables, empty DBs,
 * or read-only lock errors.
 * @module @dsh-sora/dsh-session-import/providers/pi-desktop
 */

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  dedupExistingRealDirs,
  dedupExistingRealFiles,
} from '../core/discovery.ts'
import {
  getEnvCaseInsensitive,
  isValidSqliteFile,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import type {
  DiscoveredSession,
  NormalizedMessage,
  NormalizedToolCall,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, extractTextAndReasoning, normalizeTimestamp } from './helpers.ts'

function getTableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => String(r.name ?? '')))
}

function getColumnNames(db: DatabaseSync, table: string): Set<string> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return new Set()
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => String(r.name ?? '')))
}

async function resolvePiDesktopRoots(ctx: ProviderScanContext): Promise<string[]> {
  if (ctx.customDir) {
    return await dedupExistingRealDirs([ctx.customDir])
  }
  const dirCandidates: string[] = [
    join(ctx.homeDir, '.pi', 'desktop'),
    join(ctx.homeDir, 'Library', 'Application Support', 'pi-desktop'),
    join(ctx.homeDir, 'Library', 'Application Support', 'PI-Desktop'),
    join(ctx.homeDir, '.local', 'share', 'pi-desktop'),
  ]
  const piDesktopDir = getEnvCaseInsensitive(ctx.env, 'PI_DESKTOP_DIR')
  if (piDesktopDir) dirCandidates.push(piDesktopDir)
  const piDesktopDataDir = getEnvCaseInsensitive(ctx.env, 'PI_DESKTOP_DATA_DIR')
  if (piDesktopDataDir) dirCandidates.push(piDesktopDataDir)
  const xdgData = getEnvCaseInsensitive(ctx.env, 'XDG_DATA_HOME')
  if (xdgData) dirCandidates.push(join(xdgData, 'pi-desktop'))
  const appData = getEnvCaseInsensitive(ctx.env, 'APPDATA')
  if (appData) dirCandidates.push(join(appData, 'pi-desktop'))
  const localAppData = getEnvCaseInsensitive(ctx.env, 'LOCALAPPDATA')
  if (localAppData) dirCandidates.push(join(localAppData, 'pi-desktop'))

  if (ctx.extraRootsBySource?.['pi-desktop']) dirCandidates.push(...ctx.extraRootsBySource['pi-desktop'])
  if (ctx.sharedExtraRoots) dirCandidates.push(...ctx.sharedExtraRoots)

  return await dedupExistingRealDirs(dirCandidates)
}

async function resolveCandidateDbPaths(ctx: ProviderScanContext): Promise<string[]> {
  const directFiles: string[] = []
  if (!ctx.customDir) {
    const explicit = getEnvCaseInsensitive(ctx.env, 'PI_DESKTOP_DB')
    if (explicit) directFiles.push(explicit)
  }

  const dirs = await resolvePiDesktopRoots(ctx)
  const walkedFiles: string[] = []
  for (const d of dirs) {
    const walked = await walkFilesSafelyWithMeta(
      d,
      (_full, name) => name.endsWith('.db') || name.endsWith('.sqlite') || name.endsWith('.sqlite3'),
      {
        ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
        ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
      },
    )
    if (walked.truncated) ctx.onTruncated?.()
    walkedFiles.push(...walked.files)
  }

  return await dedupExistingRealFiles([...directFiles, ...walkedFiles])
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

async function readPiDesktopDb(dbPath: string, ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tables = getTableNames(db)
    const sessionTable = tables.has('sessions') ? 'sessions' : (tables.has('tasks') ? 'tasks' : undefined)
    if (!sessionTable) return []

    const sessionCols = getColumnNames(db, sessionTable)
    if (!sessionCols.has('id')) return []

    // Distinguish Pi Desktop schema from OpenCode (`session` singular table without `task_type`).
    const hasTaskType = sessionCols.has('task_type')
    const messageTable = tables.has('messages')
      ? 'messages'
      : (tables.has('session_messages') ? 'session_messages' : undefined)
    if (!messageTable) return []

    const msgCols = getColumnNames(db, messageTable)
    const fkCol = msgCols.has('session_id') ? 'session_id' : (msgCols.has('task_id') ? 'task_id' : undefined)
    if (!fkCol) return []

    const whereClause = hasTaskType
      ? `WHERE COALESCE(task_type, '') != 'subagent_child'`
      : ''
    const orderSession = sessionCols.has('updated_at')
      ? 'ORDER BY updated_at DESC'
      : (sessionCols.has('created_at') ? 'ORDER BY created_at DESC' : '')

    const sessionRows = db
      .prepare(`SELECT * FROM ${sessionTable} ${whereClause} ${orderSession}`)
      .iterate() as Iterable<Record<string, unknown>>


    const msgOrder = msgCols.has('seq')
      ? 'ORDER BY seq ASC, rowid ASC'
      : (msgCols.has('created_at') ? 'ORDER BY created_at ASC, rowid ASC' : 'ORDER BY rowid ASC')
    const msgStmt = db.prepare(`SELECT * FROM ${messageTable} WHERE ${fkCol} = ? ${msgOrder}`)

    // Build optional lookup maps from related `workspaces` / `projects` tables for cwd fallback.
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
        let related = 0
        for (const r of rows) {
          if (++related % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve))
          if (r.id != null && typeof r.rel_path === 'string' && r.rel_path.trim().length > 0) {
            relatedPathById.set(`${relTable}:${String(r.id)}`, r.rel_path.trim())
            relatedPathById.set(String(r.id), r.rel_path.trim())
          }
        }
      } catch {
        // Non-fatal fallback lookup
      }
    }

    const sessions: DiscoveredSession[] = []
    let rowsRead = 0
    for (const sRow of sessionRows) {
      if (++rowsRead % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      const id = String(sRow.id ?? '')
      if (!id) continue
      const msgRows = msgStmt.iterate(id) as Iterable<Record<string, unknown>>
      const messages: NormalizedMessage[] = []
      for (const mRow of msgRows) {
        if (++rowsRead % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve))
        const parsed = parseDesktopMessageRow(mRow)
        if (parsed) messages.push(parsed)
      }
      if (messages.length === 0) continue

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
      const cwd = (directCwd ?? fkWorkspace ?? fkProject)?.trim() || undefined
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
  } catch (err) {
    ctx.warnings.push({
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
      const valid = await isValidSqliteFile(dbPath, ctx.maxFileBytes * 8, ctx.customDir)
      if (!valid) continue
      sessions.push(...await readPiDesktopDb(dbPath, ctx))
    }

    return sessions
  },
}

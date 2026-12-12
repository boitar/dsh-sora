/**
 * OpenCode SQLite provider backed by Node 24 native `node:sqlite` (read-only).
 *
 * Scans `OPENCODE_DATA/opencode.db`, `~/.local/share/opencode/opencode.db`, or
 * `%LOCALAPPDATA%\opencode\opencode.db`. Inspects `PRAGMA table_info(session)`
 * to tolerate schema evolution, imports only top-level sessions (`WHERE parent_id IS NULL`),
 * and skips synthetic `compaction` prompts as well as `step-start` / `step-finish` parts.
 * @module @dsh-sora/dsh-session-import/providers/opencode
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
import { deriveTitle, normalizeTimestamp } from './helpers.ts'

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name?: string } | undefined
  return row?.name === table
}

function getColumns(db: DatabaseSync, table: string): Set<string> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) return new Set()
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
  return new Set(rows.map((r) => String(r.name ?? '')))
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}

async function resolveOpenCodeRoots(ctx: ProviderScanContext): Promise<string[]> {
  if (ctx.customDir) {
    return await dedupExistingRealDirs([ctx.customDir])
  }
  const directFiles: string[] = []
  const dirCandidates: string[] = []

  const envDb = getEnvCaseInsensitive(ctx.env, 'OPENCODE_DB')
  if (envDb) directFiles.push(envDb)

  const envData = getEnvCaseInsensitive(ctx.env, 'OPENCODE_DATA')
  if (envData) directFiles.push(join(envData, 'opencode.db'))
  const envDataDir = getEnvCaseInsensitive(ctx.env, 'OPENCODE_DATA_DIR')
  if (envDataDir) directFiles.push(join(envDataDir, 'opencode.db'))

  const xdgData = getEnvCaseInsensitive(ctx.env, 'XDG_DATA_HOME')
  if (xdgData) directFiles.push(join(xdgData, 'opencode', 'opencode.db'))

  directFiles.push(join(ctx.homeDir, '.local', 'share', 'opencode', 'opencode.db'))

  const localAppData = getEnvCaseInsensitive(ctx.env, 'LOCALAPPDATA')
  if (localAppData) directFiles.push(join(localAppData, 'opencode', 'opencode.db'))
  const appData = getEnvCaseInsensitive(ctx.env, 'APPDATA')
  if (appData) directFiles.push(join(appData, 'opencode', 'opencode.db'))

  for (const extra of ctx.extraRootsBySource?.opencode ?? []) {
    if (extra.toLowerCase().endsWith('.db')) directFiles.push(extra)
    else dirCandidates.push(extra)
  }
  if (ctx.sharedExtraRoots) dirCandidates.push(...ctx.sharedExtraRoots)

  const existingFiles = await dedupExistingRealFiles(directFiles)
  const existingDirs = await dedupExistingRealDirs(dirCandidates)
  return [...existingFiles, ...existingDirs]
}

async function resolveOpenCodeDbs(ctx: ProviderScanContext): Promise<string[]> {
  if (ctx.customDir) {
    const walked = await walkFilesSafelyWithMeta(
      ctx.customDir,
      (_full, name) => name === 'opencode.db' || name.endsWith('.db'),
      {
        ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
        ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
      },
    )
    if (walked.truncated) ctx.onTruncated?.()
    return await dedupExistingRealFiles(walked.files)
  }
  const roots = await resolveOpenCodeRoots(ctx)
  const files: string[] = []
  for (const r of roots) {
    if (r.toLowerCase().endsWith('.db')) {
      files.push(r)
    } else {
      const walked = await walkFilesSafelyWithMeta(
        r,
        (_full, name) => name === 'opencode.db' || name.endsWith('.db'),
        {
          ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
          ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
        },
      )
      if (walked.truncated) ctx.onTruncated?.()
      files.push(...walked.files)
    }
  }
  return await dedupExistingRealFiles(files)
}

async function readOpenCodeDb(dbPath: string, ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    if (!tableExists(db, 'session')) return []

    const sessionCols = getColumns(db, 'session')
    if (!sessionCols.has('id')) return []

    // Dynamic column selection via PRAGMA table_info(session) + optional LEFT JOIN project(worktree) fallback.
    const hasProjectJoin = tableExists(db, 'project') && sessionCols.has('project_id')
    const projectCols = hasProjectJoin ? getColumns(db, 'project') : new Set<string>()
    const projectWorktreeCol = projectCols.has('worktree')
      ? 'worktree'
      : (projectCols.has('directory') ? 'directory' : (projectCols.has('path') ? 'path' : undefined))
    const canJoinProject = hasProjectJoin && projectCols.has('id') && projectWorktreeCol !== undefined

    const selectCols = ['s.id AS id']
    for (const col of ['title', 'directory', 'cwd', 'parent_id', 'time_created', 'time_updated', 'created_at', 'updated_at']) {
      if (sessionCols.has(col)) selectCols.push(`s.${col} AS ${col}`)
    }
    if (canJoinProject) {
      selectCols.push(`p.${projectWorktreeCol} AS project_worktree`)
    }

    const fromClause = canJoinProject
      ? 'FROM session s LEFT JOIN project p ON s.project_id = p.id'
      : 'FROM session s'
    const whereClause = sessionCols.has('parent_id') ? 'WHERE s.parent_id IS NULL' : ''
    const orderCol = sessionCols.has('time_updated')
      ? 's.time_updated'
      : (sessionCols.has('time_created') ? 's.time_created' : (sessionCols.has('created_at') ? 's.created_at' : 's.rowid'))

    const sessionRows = db
      .prepare(`SELECT ${selectCols.join(', ')} ${fromClause} ${whereClause} ORDER BY ${orderCol} DESC`)
      .iterate() as Iterable<Record<string, unknown>>

    if (!tableExists(db, 'message')) return []

    const msgCols = getColumns(db, 'message')
    if (!msgCols.has('id') || !msgCols.has('session_id')) return []

    const msgOrderCol = msgCols.has('time_created')
      ? 'time_created'
      : (msgCols.has('created_at') ? 'created_at' : 'rowid')
    const msgStmt = db.prepare(`SELECT * FROM message WHERE session_id = ? ORDER BY ${msgOrderCol} ASC, rowid ASC`)

    const hasPartTable = tableExists(db, 'part')
    const partCols = hasPartTable ? getColumns(db, 'part') : new Set<string>()
    const partOrderCol = partCols.has('time_created')
      ? 'time_created'
      : (partCols.has('created_at') ? 'created_at' : 'rowid')
    const partStmt = hasPartTable && partCols.has('message_id')
      ? db.prepare(`SELECT * FROM part WHERE message_id = ? ORDER BY ${partOrderCol} ASC, rowid ASC`)
      : undefined

    const sessions: DiscoveredSession[] = []

    let rowsRead = 0
    for (const sRow of sessionRows) {
      if (++rowsRead % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      const sessionId = String(sRow.id ?? '')
      if (!sessionId) continue

      const msgRows = msgStmt.iterate(sessionId) as Iterable<Record<string, unknown>>
      const messages: NormalizedMessage[] = []

      for (const mRow of msgRows) {
        if (++rowsRead % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve))
        const msgData = safeJsonParse(mRow.data)
        const role = String(mRow.role ?? msgData.role ?? '').toLowerCase()
        const msgType = String(mRow.type ?? msgData.type ?? '').toLowerCase()
        const isCompactionMsg = msgType === 'compaction'
          || Boolean(msgData.summary)
          || Boolean(mRow.summary)
          || Boolean(msgData.compaction)
        if (isCompactionMsg) continue

        const ts = normalizeTimestamp(
          mRow.time_created ?? mRow.created_at ?? (msgData.time as { created?: unknown } | undefined)?.created,
          Date.now(),
        )

        const textParts: string[] = []
        const reasoningParts: string[] = []
        const toolCalls: NormalizedToolCall[] = []
        const toolResults: NormalizedMessage[] = []

        if (partStmt) {
          const parts = partStmt.iterate(String(mRow.id)) as Iterable<Record<string, unknown>>
          let sawCompactionPart = false
          for (const pRow of parts) {
            if (++rowsRead % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve))
            const pData = safeJsonParse(pRow.data)
            const pType = String(pRow.type ?? pData.type ?? '').toLowerCase()

            // Skip step lifecycle markers and synthetic compaction prompts.
            if (pType === 'step-start' || pType === 'step-finish') continue
            if (pType === 'compaction') {
              sawCompactionPart = true
              continue
            }
            if (Boolean(pData.synthetic) && String(pData.text ?? '').toLowerCase().includes('compaction')) {
              sawCompactionPart = true
              continue
            }

            if (pType === 'text') {
              const text = String(pData.text ?? pRow.text ?? '')
              if (text.trim().length > 0) textParts.push(text)
              continue
            }

            if (pType === 'reasoning' || pType === 'thinking') {
              const thought = String(pData.text ?? pData.reasoning ?? pData.thinking ?? '')
              if (thought.trim().length > 0) reasoningParts.push(thought)
              continue
            }

            if (pType === 'tool' || pType === 'tool-invocation' || pType === 'tool_call') {
              const callId = String(pData.callID ?? pData.callId ?? pData.id ?? pRow.id ?? '')
              const name = String(pData.tool ?? pData.name ?? 'tool')
              const stateObj = (pData.state && typeof pData.state === 'object')
                ? (pData.state as Record<string, unknown>)
                : pData
              const inputRaw = stateObj.input ?? pData.args ?? pData.arguments ?? {}
              const args = typeof inputRaw === 'string' ? inputRaw : JSON.stringify(inputRaw)
              if (callId) {
                toolCalls.push({ callId, name, arguments: args })
                const outputRaw = stateObj.output ?? stateObj.error ?? pData.output
                if (outputRaw !== undefined && outputRaw !== null) {
                  const outputStr = typeof outputRaw === 'string' ? outputRaw : JSON.stringify(outputRaw)
                  toolResults.push({
                    role: 'tool',
                    content: outputStr,
                    timestamp: ts,
                    toolResult: {
                      callId,
                      name,
                      content: outputStr,
                      isError: stateObj.status === 'error' || Boolean(stateObj.error),
                    },
                  })
                }
              }
            }
          }
          if (sawCompactionPart && textParts.length === 0 && toolCalls.length === 0) {
            continue
          }
        } else {
          const directText = String(msgData.text ?? msgData.content ?? mRow.content ?? '')
          if (directText.trim().length > 0) textParts.push(directText)
        }

        const joinedText = textParts.join('\n').trim()
        const joinedReasoning = reasoningParts.join('\n').trim()

        if (role === 'user') {
          if (joinedText.length > 0) {
            messages.push({ role: 'user', content: joinedText, timestamp: ts })
          }
        } else if (role === 'assistant') {
          if (joinedText.length > 0 || joinedReasoning.length > 0 || toolCalls.length > 0) {
            messages.push({
              role: 'assistant',
              content: joinedText,
              ...(joinedReasoning.length > 0 ? { reasoning: joinedReasoning } : {}),
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
              timestamp: ts,
            })
          }
          messages.push(...toolResults)
        } else if (role === 'system' && joinedText.length > 0) {
          messages.push({ role: 'system', content: joinedText, timestamp: ts })
        }
      }

      if (messages.length === 0) continue

      const cwdRaw =
        (typeof sRow.directory === 'string' && sRow.directory.trim().length > 0 ? sRow.directory : undefined)
        ?? (typeof sRow.cwd === 'string' && sRow.cwd.trim().length > 0 ? sRow.cwd : undefined)
        ?? (typeof sRow.project_worktree === 'string' && sRow.project_worktree.trim().length > 0 ? sRow.project_worktree : undefined)
      const cwd = typeof cwdRaw === 'string' && cwdRaw.trim().length > 0 ? cwdRaw.trim() : undefined
      const createdAt = normalizeTimestamp(sRow.time_created ?? sRow.created_at, messages[0]!.timestamp)
      const updatedAt = normalizeTimestamp(sRow.time_updated ?? sRow.updated_at, messages[messages.length - 1]!.timestamp)
      const title = deriveTitle(sRow.title, messages, sessionId)

      sessions.push({
        source: 'opencode',
        sourceSessionId: sessionId,
        title,
        ...(cwd ? { cwd } : {}),
        createdAt,
        updatedAt,
        sourcePaths: [dbPath],
        messages,
      })
    }

    return sessions
  } catch (err) {
    ctx.warnings.push({
      source: 'opencode',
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

export const opencodeProvider: SessionProvider = {
  id: 'opencode',

  resolveRoots: resolveOpenCodeRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const candidates = await resolveOpenCodeDbs(ctx)
    const sessions: DiscoveredSession[] = []

    for (const dbPath of candidates) {
      const valid = await isValidSqliteFile(dbPath, ctx.maxFileBytes * 8, ctx.customDir)
      if (!valid) continue
      sessions.push(...await readOpenCodeDb(dbPath, ctx))
    }

    return sessions
  },
}

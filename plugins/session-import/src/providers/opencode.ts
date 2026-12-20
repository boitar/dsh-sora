/**
 * OpenCode SQLite provider backed by Node 24 native `node:sqlite` (read-only).
 *
 * Scans `OPENCODE_DATA/opencode.db`, `~/.local/share/opencode/opencode.db`, or
 * `%LOCALAPPDATA%\opencode\opencode.db`. Inspects `PRAGMA table_info(session)`
 * to tolerate schema evolution, imports only top-level sessions (`WHERE parent_id IS NULL`),
 * skips synthetic `compaction` prompts as well as `step-start` / `step-finish` parts,
 * and executes O(S + M + P) single-pass / batched SQL queries to eliminate 3-level N+1 scans.
 * @module @dsh-sora/dsh-session-import/providers/opencode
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
import { deriveTitle, normalizeTimestamp } from './helpers.ts'

const SQLITE_IN_CHUNK_SIZE = 200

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
  if (typeof raw === 'string') {
    if (raw.length === 0) return {}
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
    return {}
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  return {}
}

function buildColumnSelect(cols: ReadonlySet<string>, wanted: readonly string[], alias?: string): string {
  const prefix = alias ? `${alias}.` : ''
  const selected: string[] = []
  for (const col of wanted) {
    if (cols.has(col)) {
      selected.push(alias ? `${prefix}${col} AS ${col}` : col)
    }
  }
  return selected.join(', ')
}

async function resolveOpenCodeRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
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
  const dirCandidates: string[] = []

  const envDb = getSafeAutoEnvPath(ctx.env, 'OPENCODE_DB')
  if (envDb) directFiles.push(envDb)

  const envData = getSafeAutoEnvPath(ctx.env, 'OPENCODE_DATA')
  if (envData) directFiles.push(join(envData, 'opencode.db'))
  const envDataDir = getSafeAutoEnvPath(ctx.env, 'OPENCODE_DATA_DIR')
  if (envDataDir) directFiles.push(join(envDataDir, 'opencode.db'))

  const xdgData = getSafeAutoEnvPath(ctx.env, 'XDG_DATA_HOME')
  if (xdgData) directFiles.push(join(xdgData, 'opencode', 'opencode.db'))

  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  if (safeHomeDir) {
    directFiles.push(join(safeHomeDir, '.local', 'share', 'opencode', 'opencode.db'))
  }

  const localAppData = getSafeAutoEnvPath(ctx.env, 'LOCALAPPDATA')
  if (localAppData) directFiles.push(join(localAppData, 'opencode', 'opencode.db'))
  const appData = getSafeAutoEnvPath(ctx.env, 'APPDATA')
  if (appData) directFiles.push(join(appData, 'opencode', 'opencode.db'))

  for (const extra of ctx.extraRootsBySource?.opencode ?? []) {
    if (extra.toLowerCase().endsWith('.db')) directFiles.push(extra)
    else dirCandidates.push(extra)
  }

  const existingFiles = await dedupExistingRealFiles(directFiles, { ...probeOpts, allowUnc: false })
  const existingDirs = await mergeAutoAndExplicitDirs(dirCandidates, ctx.sharedExtraRoots ?? [], probeOpts)
  return [
    ...existingFiles.map((p) => ({ path: p, allowUnc: false })),
    ...existingDirs,
  ]
}

export async function resolveOpenCodeRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolveOpenCodeRootEntries(ctx)).map((r) => r.path)
}

async function resolveOpenCodeDbs(ctx: ProviderScanContext): Promise<string[]> {
  const probeOpts = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
  }
  if (ctx.customDir) {
    const walked = await walkFilesSafelyWithMeta(
      ctx.customDir,
      (_full, name) => name === 'opencode.db' || name.endsWith('.db'),
      {
        allowUnc: true,
        ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
        ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
        ...probeOpts,
      },
    )
    if (walked.truncated) ctx.onTruncated?.()
    return await dedupExistingRealFiles(walked.files, { ...probeOpts, allowUnc: true })
  }
  const roots = await resolveOpenCodeRootEntries(ctx)
  const autoFiles: string[] = []
  const explicitFiles: string[] = []
  for (const { path: r, allowUnc } of roots) {
    if (ctx.signal?.aborted) break
    if (r.toLowerCase().endsWith('.db')) {
      if (allowUnc) explicitFiles.push(r)
      else autoFiles.push(r)
    } else {
      const walked = await walkFilesSafelyWithMeta(
        r,
        (_full, name) => name === 'opencode.db' || name.endsWith('.db'),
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

interface OpenCodeSchema {
  readonly sessionSelect: string
  readonly fromClause: string
  readonly whereClause: string
  readonly orderCol: string
  readonly msgCols: Set<string>
  readonly msgOrderCol: string
  readonly hasPartTable: boolean
  readonly partCols: Set<string>
  readonly partOrderCol: string
}

function inspectOpenCodeSchema(db: DatabaseSync): OpenCodeSchema | undefined {
  if (!tableExists(db, 'session') || !tableExists(db, 'message')) return undefined
  const sessionCols = getColumns(db, 'session')
  if (!sessionCols.has('id')) return undefined

  const msgCols = getColumns(db, 'message')
  if (!msgCols.has('id') || !msgCols.has('session_id')) return undefined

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

  const msgOrderCol = msgCols.has('time_created')
    ? 'time_created'
    : (msgCols.has('created_at') ? 'created_at' : 'rowid')

  const hasPartTable = tableExists(db, 'part')
  const partCols = hasPartTable ? getColumns(db, 'part') : new Set<string>()
  const partOrderCol = partCols.has('time_created')
    ? 'time_created'
    : (partCols.has('created_at') ? 'created_at' : 'rowid')

  return {
    sessionSelect: selectCols.join(', '),
    fromClause,
    whereClause,
    orderCol,
    msgCols,
    msgOrderCol,
    hasPartTable: hasPartTable && partCols.has('message_id'),
    partCols,
    partOrderCol,
  }
}

function extractSessionCwd(sRow: Record<string, unknown>): string | undefined {
  const cwdRaw =
    (typeof sRow.directory === 'string' && sRow.directory.trim().length > 0 ? sRow.directory : undefined)
    ?? (typeof sRow.cwd === 'string' && sRow.cwd.trim().length > 0 ? sRow.cwd : undefined)
    ?? (typeof sRow.project_worktree === 'string' && sRow.project_worktree.trim().length > 0 ? sRow.project_worktree : undefined)
  return typeof cwdRaw === 'string' && cwdRaw.trim().length > 0 ? cwdRaw.trim() : undefined
}

function buildMessagesFromGroupedRows(
  msgRows: readonly Record<string, unknown>[],
  partsByMsgId: ReadonlyMap<string, readonly Record<string, unknown>[]> | undefined,
): NormalizedMessage[] {
  const messages: NormalizedMessage[] = []

  for (const mRow of msgRows) {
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

    if (partsByMsgId !== undefined) {
      const parts = partsByMsgId.get(String(mRow.id)) ?? []
      let sawCompactionPart = false
      for (const pRow of parts) {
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

  return messages
}

async function openVerifiedSqliteReadOnly(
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
 * Scan-phase O(S + M + P) single-pass lightweight summary reader for OpenCode SQLite DBs.
 * Never retains full message bodies in memory and executes at most 3 sequential queries
 * regardless of session count or missing SQLite indexes.
 */
export async function scanOpenCodeDbSummaries(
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
    const opened = await openVerifiedSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.verifiedSqlite ? { verifiedSqlite: options.verifiedSqlite } : {}),
    })
    db = opened.db
    const schema = inspectOpenCodeSchema(db)
    if (!schema) return []

    interface SessionAccum {
      readonly row: Record<string, unknown>
      contentHash?: ReturnType<typeof createHash>
      readonly hashParts: string[]
      hashBufLen: number
      messageCount: number
      firstMsgTs?: number
      lastMsgTs?: number
      firstUserText?: string
      firstUserTimestamp?: number
    }

    const appendSessionHash = (acc: SessionAccum, chunk: string): void => {
      acc.hashParts.push(chunk)
      acc.hashBufLen += chunk.length
      if (acc.hashBufLen >= 8192) {
        acc.contentHash ??= createHash('sha256')
        acc.contentHash.update(acc.hashParts.join(''))
        acc.hashParts.length = 0
        acc.hashBufLen = 0
      }
    }

    const sessionMap = new Map<string, SessionAccum>()
    const sessionOrder: string[] = []
    const sessionIter = db
      .prepare(`SELECT ${schema.sessionSelect} ${schema.fromClause} ${schema.whereClause} ORDER BY ${schema.orderCol} DESC`)
      .iterate() as Iterable<Record<string, unknown>>

    for (const sRow of sessionIter) {
      if (options.signal?.aborted) return []
      const id = String(sRow.id ?? '')
      if (!id) continue
      const headerChunk = `opencode:${id}\n`
      sessionMap.set(id, {
        row: sRow,
        hashParts: [headerChunk],
        hashBufLen: headerChunk.length,
        messageCount: 0,
      })
      sessionOrder.push(id)
    }
    if (sessionMap.size === 0) return []

    const msgSelect = buildColumnSelect(schema.msgCols, [
      'id', 'session_id', 'role', 'type', 'data', 'summary', 'content', 'time_created', 'created_at',
    ])

    interface MsgSummaryState {
      readonly id: string
      readonly sessionAcc: SessionAccum
      readonly role: string
      readonly ts: number
      readonly directText: string
      hasText: boolean
      hasReasoning: boolean
      hasToolCall: boolean
      toolResultCount: number
      sawCompactionPart: boolean
      firstTextSnippet?: string
    }

    const msgById = new Map<string, MsgSummaryState>()
    const msgOrderList: MsgSummaryState[] = []
    const msgIter = db
      .prepare(`SELECT ${msgSelect} FROM message ORDER BY ${schema.msgOrderCol} ASC, rowid ASC`)
      .iterate() as Iterable<Record<string, unknown>>

    for (const mRow of msgIter) {
      if (options.signal?.aborted) return []
      const sid = String(mRow.session_id ?? '')
      const sessionAcc = sessionMap.get(sid)
      if (!sessionAcc) continue

      const msgData = safeJsonParse(mRow.data)
      const role = String(mRow.role ?? msgData.role ?? '').toLowerCase()
      if (role !== 'user' && role !== 'assistant' && role !== 'system') continue

      const msgType = String(mRow.type ?? msgData.type ?? '').toLowerCase()
      const isCompactionMsg = msgType === 'compaction'
        || Boolean(msgData.summary)
        || Boolean(mRow.summary)
        || Boolean(msgData.compaction)
      if (isCompactionMsg) continue

      appendSessionHash(
        sessionAcc,
        `m:${String(mRow.id ?? '')}:${role}:${msgType}:${String(mRow.data ?? '')}:${String(mRow.content ?? '')}\n`,
      )

      const ts = normalizeTimestamp(
        mRow.time_created ?? mRow.created_at ?? (msgData.time as { created?: unknown } | undefined)?.created,
        Date.now(),
      )
      const directText = !schema.hasPartTable
        ? String(msgData.text ?? msgData.content ?? mRow.content ?? '').trim()
        : ''

      const state: MsgSummaryState = {
        id: String(mRow.id),
        sessionAcc,
        role,
        ts,
        directText,
        hasText: !schema.hasPartTable && directText.length > 0,
        hasReasoning: false,
        hasToolCall: false,
        toolResultCount: 0,
        sawCompactionPart: false,
        ...(directText.length > 0 ? { firstTextSnippet: directText.slice(0, 256) } : {}),
      }
      msgById.set(state.id, state)
      msgOrderList.push(state)
    }

    if (schema.hasPartTable && msgById.size > 0) {
      const partSelect = buildColumnSelect(schema.partCols, ['id', 'message_id', 'type', 'text', 'data'])
      const partIter = db
        .prepare(`SELECT ${partSelect} FROM part ORDER BY ${schema.partOrderCol} ASC, rowid ASC`)
        .iterate() as Iterable<Record<string, unknown>>

      for (const pRow of partIter) {
        if (options.signal?.aborted) return []
        const mState = msgById.get(String(pRow.message_id ?? ''))
        if (!mState) continue

        const pData = safeJsonParse(pRow.data)
        const pType = String(pRow.type ?? pData.type ?? '').toLowerCase()

        if (pType === 'step-start' || pType === 'step-finish') continue
        if (pType === 'compaction') {
          mState.sawCompactionPart = true
          continue
        }
        if (Boolean(pData.synthetic) && String(pData.text ?? '').toLowerCase().includes('compaction')) {
          mState.sawCompactionPart = true
          continue
        }

        appendSessionHash(
          mState.sessionAcc,
          `p:${mState.id}:${String(pRow.id ?? '')}:${pType}:${String(pRow.text ?? '')}:${String(pRow.data ?? '')}\n`,
        )

        if (pType === 'text') {
          const text = String(pData.text ?? pRow.text ?? '')
          if (text.trim().length > 0) {
            mState.hasText = true
            if (mState.role === 'user' && mState.firstTextSnippet === undefined) {
              mState.firstTextSnippet = text.trim().slice(0, 256)
            }
          }
          continue
        }

        if (pType === 'reasoning' || pType === 'thinking') {
          const thought = String(pData.text ?? pData.reasoning ?? pData.thinking ?? '')
          if (thought.trim().length > 0) mState.hasReasoning = true
          continue
        }

        if (pType === 'tool' || pType === 'tool-invocation' || pType === 'tool_call') {
          const callId = String(pData.callID ?? pData.callId ?? pData.id ?? pRow.id ?? '')
          if (callId) {
            mState.hasToolCall = true
            const stateObj = (pData.state && typeof pData.state === 'object')
              ? (pData.state as Record<string, unknown>)
              : pData
            const outputRaw = stateObj.output ?? stateObj.error ?? pData.output
            if (outputRaw !== undefined && outputRaw !== null) {
              mState.toolResultCount += 1
            }
          }
        }
      }
    }

    for (const mState of msgOrderList) {
      if (mState.sawCompactionPart && !mState.hasText && !mState.hasToolCall) continue
      let added = 0
      if (mState.role === 'user') {
        if (mState.hasText) added = 1
      } else if (mState.role === 'assistant') {
        if (mState.hasText || mState.hasReasoning || mState.hasToolCall) added += 1
        added += mState.toolResultCount
      } else if (mState.role === 'system') {
        if (mState.hasText) added = 1
      }
      if (added === 0) continue

      const acc = mState.sessionAcc
      acc.messageCount += added
      if (acc.firstMsgTs === undefined) acc.firstMsgTs = mState.ts
      acc.lastMsgTs = mState.ts
      if (mState.role === 'user' && acc.firstUserText === undefined && mState.firstTextSnippet) {
        acc.firstUserText = mState.firstTextSnippet
        acc.firstUserTimestamp = mState.ts
      }
    }

    const descriptors: ScannedSessionDescriptor[] = []
    const rootDir = options.allowedRoot ?? options.sourceFileMeta?.authorizedRoot
    for (const sid of sessionOrder) {
      const acc = sessionMap.get(sid)!
      if (acc.messageCount === 0) continue
      const sRow = acc.row
      const cwd = extractSessionCwd(sRow)
      const createdAt = normalizeTimestamp(sRow.time_created ?? sRow.created_at, acc.firstMsgTs ?? Date.now())
      const updatedAt = normalizeTimestamp(sRow.time_updated ?? sRow.updated_at, acc.lastMsgTs ?? createdAt)
      const firstUserMessages: NormalizedMessage[] = acc.firstUserText
        ? [{ role: 'user', content: acc.firstUserText, timestamp: acc.firstUserTimestamp ?? createdAt }]
        : []
      const title = deriveTitle(sRow.title, firstUserMessages, sid)
      acc.hashParts.push(`meta:${acc.messageCount}:${updatedAt}`)
      const finalHash = acc.contentHash ?? createHash('sha256')
      finalHash.update(acc.hashParts.join(''))
      acc.hashParts.length = 0
      acc.hashBufLen = 0
      const headSignature = `full:${finalHash.digest('hex')}`

      descriptors.push({
        source: 'opencode',
        sourceSessionId: sid,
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
      })
    }

    return descriptors
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings.push({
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

function loadOpenCodeSessionsChunkFromDb(
  db: DatabaseSync,
  schema: OpenCodeSchema,
  dbPath: string,
  sessionIds?: readonly string[],
): DiscoveredSession[] {
  const sessionRows: Record<string, unknown>[] = []
  if (sessionIds && sessionIds.length > 0) {
    const uniqueIds = [...new Set(sessionIds)]
    for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const extraWhere = schema.whereClause
        ? `${schema.whereClause} AND s.id IN (${placeholders})`
        : `WHERE s.id IN (${placeholders})`
      const rows = db
        .prepare(`SELECT ${schema.sessionSelect} ${schema.fromClause} ${extraWhere} ORDER BY ${schema.orderCol} DESC`)
        .all(...chunk) as Record<string, unknown>[]
      sessionRows.push(...rows)
    }
  } else {
    const rows = db
      .prepare(`SELECT ${schema.sessionSelect} ${schema.fromClause} ${schema.whereClause} ORDER BY ${schema.orderCol} DESC`)
      .all() as Record<string, unknown>[]
    sessionRows.push(...rows)
  }

  if (sessionRows.length === 0) return []

  const validSessionIds = new Set<string>(sessionRows.map((r) => String(r.id ?? '')).filter(Boolean))
  const msgsBySession = new Map<string, Record<string, unknown>[]>()
  const loadedMsgIds: string[] = []

  if (sessionIds && sessionIds.length > 0) {
    const idList = [...validSessionIds]
    for (let i = 0; i < idList.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = idList.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT * FROM message WHERE session_id IN (${placeholders}) ORDER BY ${schema.msgOrderCol} ASC, rowid ASC`)
        .all(...chunk) as Record<string, unknown>[]
      for (const mRow of rows) {
        const sid = String(mRow.session_id ?? '')
        const list = msgsBySession.get(sid) ?? []
        list.push(mRow)
        msgsBySession.set(sid, list)
        loadedMsgIds.push(String(mRow.id))
      }
    }
  } else {
    const msgIter = db
      .prepare(`SELECT * FROM message ORDER BY ${schema.msgOrderCol} ASC, rowid ASC`)
      .iterate() as Iterable<Record<string, unknown>>
    for (const mRow of msgIter) {
      const sid = String(mRow.session_id ?? '')
      if (!validSessionIds.has(sid)) continue
      const list = msgsBySession.get(sid) ?? []
      list.push(mRow)
      msgsBySession.set(sid, list)
      loadedMsgIds.push(String(mRow.id))
    }
  }

  let partsByMsgId: Map<string, Record<string, unknown>[]> | undefined
  if (schema.hasPartTable) {
    partsByMsgId = new Map<string, Record<string, unknown>[]>()
    if (sessionIds && sessionIds.length > 0) {
      for (let i = 0; i < loadedMsgIds.length; i += SQLITE_IN_CHUNK_SIZE) {
        const chunk = loadedMsgIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        const pRows = db
          .prepare(`SELECT * FROM part WHERE message_id IN (${placeholders}) ORDER BY ${schema.partOrderCol} ASC, rowid ASC`)
          .all(...chunk) as Record<string, unknown>[]
        for (const pRow of pRows) {
          const mid = String(pRow.message_id ?? '')
          const list = partsByMsgId.get(mid) ?? []
          list.push(pRow)
          partsByMsgId.set(mid, list)
        }
      }
    } else {
      const validMsgSet = new Set(loadedMsgIds)
      const partIter = db
        .prepare(`SELECT * FROM part ORDER BY ${schema.partOrderCol} ASC, rowid ASC`)
        .iterate() as Iterable<Record<string, unknown>>
      for (const pRow of partIter) {
        const mid = String(pRow.message_id ?? '')
        if (!validMsgSet.has(mid)) continue
        const list = partsByMsgId.get(mid) ?? []
        list.push(pRow)
        partsByMsgId.set(mid, list)
      }
    }
  }

  const sessions: DiscoveredSession[] = []
  for (const sRow of sessionRows) {
    const sessionId = String(sRow.id ?? '')
    if (!sessionId) continue
    const msgRows = msgsBySession.get(sessionId) ?? []
    if (msgRows.length === 0) continue

    const messages = buildMessagesFromGroupedRows(msgRows, partsByMsgId)
    if (messages.length === 0) continue

    const cwd = extractSessionCwd(sRow)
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
}

/**
 * Bounded-memory batched loader: opens the verified SQLite DB once, processes
 * `sessionIds` in slices of `batchSize` (default 50), and invokes `onBatch` so
 * callers can compute fingerprints or import each slice and immediately release
 * message payloads before loading the next batch.
 */
export async function forEachOpenCodeSessionBatch(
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
    const opened = await openVerifiedSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
    db = opened.db
    const schema = inspectOpenCodeSchema(db)
    if (!schema) return

    const uniqueIds = [...new Set(sessionIds)]
    for (let i = 0; i < uniqueIds.length; i += batchSize) {
      if (options.signal?.aborted) return
      const slice = uniqueIds.slice(i, i + batchSize)
      const batch = loadOpenCodeSessionsChunkFromDb(db, schema, dbPath, slice)
      if (batch.length > 0) {
        await onBatch(batch)
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings?.push({
      source: 'opencode',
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
 * Import-phase batched loader: loads full normalized messages ONLY for the requested
 * `sessionIds` (or all top-level sessions if `sessionIds` is undefined) using batched
 * `IN (...)` queries with zero N+1 round-trips and strict path/identity verification.
 */
export async function loadOpenCodeSessions(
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
    const opened = await openVerifiedSqliteReadOnly(dbPath, {
      ...(options.allowedRoot ? { allowedRoot: options.allowedRoot } : {}),
      ...(options.expectedIdentity ? { expectedIdentity: options.expectedIdentity } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
    db = opened.db
    const schema = inspectOpenCodeSchema(db)
    if (!schema) return []
    return loadOpenCodeSessionsChunkFromDb(db, schema, dbPath, options.sessionIds)
  } catch (err) {
    if (err instanceof SecurityError) throw err
    options.warnings?.push({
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
      if (ctx.signal?.aborted) break
      const valid = await isValidSqliteFile(dbPath, ctx.maxFileBytes * 8, ctx.customDir)
      if (!valid) continue
      sessions.push(...await loadOpenCodeSessions(dbPath, { warnings: ctx.warnings }))
    }

    return sessions
  },
}

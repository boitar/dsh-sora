/**
 * Pi Coding Agent provider (v1-v3 tree-structured JSONL).
 *
 * Scans `PI_CODING_AGENT_SESSION_DIR` or `~/.pi/agent/sessions/--<path>--/*.jsonl`,
 * reconstructs the active leaf-to-root main chain via `id`/`parentId`, and links
 * tool results via `toolCallId`.
 * @module @dsh-sora/dsh-session-import/providers/pi
 */

import { basename, dirname, join } from 'node:path'
import {
  dedupExistingRealDirs,
  mergeAutoAndExplicitDirs,
  readJsonSessionDirPointer,
  type ResolvedProviderRootEntry,
} from '../core/discovery.ts'
import {
  getSafeAutoEnvPath,
  readFileBounded,
  sanitizeAutoBaseDir,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import { isCrossPlatformAbsolutePath, normalizePathForCompare, reconstructHyphenEncodedPath } from '../core/workspace-match.ts'
import type {
  DiscoveredSession,
  NormalizedMessage,
  NormalizedToolCall,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, extractTextAndReasoning, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'

/** Decode Pi / OMP's `--<encoded-path>--` folder name with hyphen-safe FS probing. */
export function decodePiDirName(folderName: string): string | undefined {
  if (!folderName.startsWith('--') || !folderName.endsWith('--') || folderName.length <= 4) {
    return undefined
  }
  const inner = folderName.slice(2, -2)
  if (inner.length === 0) return undefined
  // Windows drive pattern e.g. C--Users-alice-my-proj
  const winDrive = /^([A-Za-z])--(.*)$/.exec(inner)
  if (winDrive) {
    return reconstructHyphenEncodedPath(winDrive[2]!, { windowsDrive: winDrive[1]! })
  }
  return reconstructHyphenEncodedPath(inner)
}

/** Extract true `cwd` from Pi/OMP header or any transcript record before folder fallback. */
export function extractCwdFromPiRecords(
  header: Record<string, unknown> | undefined,
  records: readonly Record<string, unknown>[],
): string | undefined {
  const candidates: unknown[] = [header?.cwd, header?.workingDirectory]
  for (const rec of records) {
    if (typeof rec.cwd === 'string') candidates.push(rec.cwd)
    if (typeof rec.workingDirectory === 'string') candidates.push(rec.workingDirectory)
    const msg = rec.message && typeof rec.message === 'object' ? (rec.message as Record<string, unknown>) : undefined
    if (msg && typeof msg.cwd === 'string') candidates.push(msg.cwd)
  }
  for (const c of candidates) {
    if (typeof c === 'string' && isCrossPlatformAbsolutePath(c)) {
      return c.trim()
    }
  }
  return undefined
}

interface PiEntry {
  readonly id: string
  readonly parentId?: string
  readonly type: string
  readonly timestamp: number
  readonly raw: Record<string, unknown>
}

/**
 * Trace the active main branch from the active leaf back to root via `parentId`,
 * supporting Pi JSONL schema v1 (linear/implicit parent) and v2-v3 (explicit tree).
 */
export function tracePiMainChain(records: readonly Record<string, unknown>[]): {
  readonly header?: Record<string, unknown>
  readonly chain: readonly Record<string, unknown>[]
} {
  let header: Record<string, unknown> | undefined
  const entries: PiEntry[] = []
  const byId = new Map<string, PiEntry>()
  const parentSet = new Set<string>()
  let explicitLeafId: string | undefined

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]!
    const type = typeof rec.type === 'string' ? rec.type : ''
    if (type === 'session') {
      header = rec
      if (typeof rec.leafId === 'string' && rec.leafId.length > 0) {
        explicitLeafId = rec.leafId
      }
      continue
    }
    if (type === 'branch_active' || type === 'leaf') {
      if (typeof rec.leafId === 'string' && rec.leafId.length > 0) {
        explicitLeafId = rec.leafId
      }
      continue
    }

    const id = typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : `implicit-${idx}`
    const prevId = entries.length > 0 ? entries[entries.length - 1]!.id : undefined
    const parentId = typeof rec.parentId === 'string' && rec.parentId.length > 0
      ? rec.parentId
      : (rec.parentId === null ? undefined : (typeof rec.id === 'string' ? undefined : prevId))
    const ts = normalizeTimestamp(rec.timestamp ?? rec.createdAt, idx)
    const entry: PiEntry = { id, parentId, type, timestamp: ts, raw: rec }
    entries.push(entry)
    byId.set(id, entry)
    if (parentId) parentSet.add(parentId)
  }

  if (entries.length === 0) {
    return { header, chain: [] }
  }

  // Pick active leaf: explicit leafId > last leaf in file order (preferring latest timestamp among leaves).
  let activeLeaf: PiEntry | undefined
  if (explicitLeafId && byId.has(explicitLeafId)) {
    activeLeaf = byId.get(explicitLeafId)
  } else {
    const leaves = entries.filter((e) => !parentSet.has(e.id))
    const candidates = leaves.length > 0 ? leaves : entries
    activeLeaf = candidates.reduce((best, cur) => (cur.timestamp >= best.timestamp ? cur : best), candidates[0]!)
  }

  // Traceback from active leaf to root with cycle protection.
  const chain: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let cursor: PiEntry | undefined = activeLeaf
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    chain.push(cursor.raw)
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
  }
  chain.reverse()
  return { header, chain }
}

export function parsePiMessages(chain: readonly Record<string, unknown>[]): NormalizedMessage[] {
  const messages: NormalizedMessage[] = []
  const toolNameByCallId = new Map<string, string>()

  for (const rec of chain) {
    const type = typeof rec.type === 'string' ? rec.type : ''
    const ts = normalizeTimestamp(rec.timestamp ?? rec.createdAt, Date.now())

    // Pi v2/v3 wraps chat payloads under `message`; v1 may place `role`/`content` directly on the entry.
    const payload = (type === 'message' && rec.message && typeof rec.message === 'object')
      ? (rec.message as Record<string, unknown>)
      : rec

    const roleRaw = typeof payload.role === 'string' ? payload.role.toLowerCase() : ''

    if (roleRaw === 'user') {
      const { text } = extractTextAndReasoning(payload.content)
      if (text.length > 0) {
        messages.push({ role: 'user', content: text, timestamp: ts })
      }
      continue
    }

    if (roleRaw === 'system') {
      const { text } = extractTextAndReasoning(payload.content)
      if (text.length > 0) {
        messages.push({ role: 'system', content: text, timestamp: ts })
      }
      continue
    }

    if (roleRaw === 'assistant') {
      const { text, reasoning } = extractTextAndReasoning(payload.content)
      const toolCalls: NormalizedToolCall[] = []

      // Tool calls can appear in content blocks (Pi v2/v3) or `toolCalls` array (Pi v1).
      if (Array.isArray(payload.content)) {
        for (const block of payload.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if (b.type === 'toolCall' || b.type === 'tool_use' || b.type === 'tool_call') {
            const callId = String(b.id ?? b.toolCallId ?? b.callId ?? '')
            const name = String(b.name ?? 'tool')
            const argsRaw = b.arguments ?? b.input ?? {}
            const args = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw)
            if (callId) {
              toolNameByCallId.set(callId, name)
              toolCalls.push({ callId, name, arguments: args })
            }
          }
        }
      }
      if (Array.isArray(payload.toolCalls)) {
        for (const tc of payload.toolCalls) {
          if (!tc || typeof tc !== 'object') continue
          const t = tc as Record<string, unknown>
          const callId = String(t.id ?? t.callId ?? t.toolCallId ?? '')
          const name = String(t.name ?? 'tool')
          const argsRaw = t.arguments ?? {}
          const args = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw)
          if (callId) {
            toolNameByCallId.set(callId, name)
            toolCalls.push({ callId, name, arguments: args })
          }
        }
      }

      if (text.length > 0 || reasoning || toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: text,
          ...(reasoning ? { reasoning } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          timestamp: ts,
        })
      }
      continue
    }

    if (roleRaw === 'toolresult' || roleRaw === 'tool_result' || roleRaw === 'tool' || type === 'tool_result') {
      const callId = String(payload.toolCallId ?? payload.callId ?? payload.tool_call_id ?? '')
      if (!callId) continue
      const toolName = String(payload.toolName ?? payload.name ?? toolNameByCallId.get(callId) ?? 'tool')
      const { text } = extractTextAndReasoning(payload.content ?? payload.output ?? payload.result)
      messages.push({
        role: 'tool',
        content: text,
        timestamp: ts,
        toolResult: {
          callId,
          name: toolName,
          content: text,
          isError: Boolean(payload.isError ?? payload.error),
        },
      })
    }
  }

  return messages
}

async function resolvePiRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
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
  const candidates: string[] = []
  const envSessionDir = getSafeAutoEnvPath(ctx.env, 'PI_CODING_AGENT_SESSION_DIR')
  if (envSessionDir) candidates.push(envSessionDir)

  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  const envAgentDir = getSafeAutoEnvPath(ctx.env, 'PI_CODING_AGENT_DIR')
  if (envAgentDir) {
    candidates.push(join(envAgentDir, 'sessions'))
    if (safeHomeDir) {
      const fromEnvSettings = await readJsonSessionDirPointer(join(envAgentDir, 'settings.json'), safeHomeDir)
      if (fromEnvSettings) candidates.push(fromEnvSettings)
    }
  }

  if (safeHomeDir) {
    const defaultAgentDir = join(safeHomeDir, '.pi', 'agent')
    const fromDefaultSettings = await readJsonSessionDirPointer(join(defaultAgentDir, 'settings.json'), safeHomeDir)
    if (fromDefaultSettings) candidates.push(fromDefaultSettings)
    candidates.push(join(defaultAgentDir, 'sessions'))
  }

  if (ctx.extraRootsBySource?.pi) candidates.push(...ctx.extraRootsBySource.pi)

  return await mergeAutoAndExplicitDirs(candidates, ctx.sharedExtraRoots ?? [], probeOpts)
}

export async function resolvePiRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolvePiRootEntries(ctx)).map((r) => r.path)
}

export const piProvider: SessionProvider = {
  id: 'pi',

  resolveRoots: resolvePiRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolvePiRootEntries(ctx)
    const sessions: DiscoveredSession[] = []
    const seenFiles = new Set<string>()

    for (const { path: rootDir, allowUnc } of roots) {
      if (ctx.signal?.aborted) break
      const walked = await walkFilesSafelyWithMeta(
        rootDir,
        (_full, name) => name.endsWith('.jsonl'),
        {
          ...(allowUnc ? { allowUnc: true } : {}),
          ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
          ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
        },
      )
      if (walked.truncated) ctx.onTruncated?.()

      for (const filePath of walked.files) {
        if (seenFiles.has(filePath)) continue
        seenFiles.add(filePath)
        try {
          const raw = await readFileBounded(filePath, ctx.maxFileBytes, rootDir)
          const { records, badLines } = parseJsonlRecords(raw.toString('utf8'))
          if (badLines > 0) {
            ctx.warnings.push({
              source: 'pi',
              path: filePath,
              message: `Skipped ${badLines} malformed JSONL line(s)`,
            })
          }
          if (records.length === 0) continue

          // Require at least a Pi session header or tree-shaped entries so non-Pi JSONL in custom dirs isn't misclassified.
          const hasPiMarkers = records.some((r) =>
            r.type === 'session'
            || (r.type === 'message' && typeof r.message === 'object')
            || typeof r.parentId === 'string'
            || r.parentId === null,
          )
          if (!hasPiMarkers) continue

          const { header, chain } = tracePiMainChain(records)
          const messages = parsePiMessages(chain)
          if (messages.length === 0) continue

          const parentFolder = basename(dirname(filePath))
          const cwd = extractCwdFromPiRecords(header, records) ?? decodePiDirName(parentFolder)
          const sourceSessionId = (typeof header?.id === 'string' && header.id.length > 0)
            ? header.id
            : basename(filePath, '.jsonl')
          const createdAt = normalizeTimestamp(header?.timestamp ?? header?.createdAt, messages[0]!.timestamp)
          const updatedAt = messages[messages.length - 1]!.timestamp
          const title = deriveTitle(header?.title ?? header?.name, messages, sourceSessionId)

          sessions.push({
            source: 'pi',
            sourceSessionId,
            title,
            ...(cwd ? { cwd } : {}),
            createdAt,
            updatedAt,
            sourcePaths: [filePath],
            messages,
            metadata: { formatVersion: header?.version ?? 1 },
          })
        } catch (err) {
          ctx.warnings.push({
            source: 'pi',
            path: filePath,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    return sessions
  },
}

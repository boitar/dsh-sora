/**
 * DSH native session archive provider (`.jsonl` and `.jsonl.zstd`).
 *
 * Scans `$DSH_HOME/sessions/` or a user-selected backup directory, decompresses
 * `.jsonl.zstd` via Node 24 native `node:zlib` (`zstdDecompressSync`), and preserves
 * header `sessionId` so the deduplication layer prevents duplicate mounting.
 * @module @dsh-sora/dsh-session-import/providers/dsh
 */

import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  dedupExistingRealDirs,
  mergeAutoAndExplicitDirs,
  type ResolvedProviderRootEntry,
} from '../core/discovery.ts'
import {
  decompressZstdBounded,
  readFileBounded,
  sanitizeAutoBaseDir,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import { normalizePathForCompare } from '../core/workspace-match.ts'
import type {
  DiscoveredSession,
  NormalizedMessage,
  NormalizedToolCall,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, extractTextAndReasoning, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'

export function isZstdBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd
}

export function parseDshLogRecords(
  records: readonly Record<string, unknown>[],
  filePath: string,
): DiscoveredSession | undefined {
  if (records.length === 0) return undefined
  const first = records[0]!
  if (first.type !== 'session' || typeof first.id !== 'string' || typeof first.version !== 'number') {
    return undefined
  }

  const sessionId = first.id
  const cwd = typeof first.cwd === 'string' && first.cwd.length > 0 ? first.cwd : undefined
  const createdAt = normalizeTimestamp(first.createdAt, Date.now())
  let explicitTitle: string | undefined
  const messages: NormalizedMessage[] = []

  for (let i = 1; i < records.length; i += 1) {
    const ev = records[i]!
    const evType = typeof ev.type === 'string' ? ev.type : ''
    const ts = normalizeTimestamp(ev.time ?? ev.timestamp, createdAt + i)
    const data = (ev.data && typeof ev.data === 'object') ? (ev.data as Record<string, unknown>) : {}

    if (evType === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim().length > 0) {
        explicitTitle = data.title.trim()
      }
      continue
    }

    if (evType === 'user/message') {
      const { text } = extractTextAndReasoning(data.content ?? (data.message as { content?: unknown } | undefined)?.content)
      if (text.length > 0) {
        messages.push({ role: 'user', content: text, timestamp: ts })
      }
      continue
    }

    if (evType === 'system/message') {
      const msgObj = (data.message && typeof data.message === 'object')
        ? (data.message as Record<string, unknown>)
        : data
      const { text } = extractTextAndReasoning(msgObj.content)
      if (text.length > 0) {
        messages.push({ role: 'system', content: text, timestamp: ts })
      }
      continue
    }

    if (evType === 'assistant/message') {
      const msgObj = (data.message && typeof data.message === 'object')
        ? (data.message as Record<string, unknown>)
        : data
      const { text, reasoning: extractedReasoning } = extractTextAndReasoning(msgObj.content)
      const reasoning = typeof msgObj.reasoning === 'string' && msgObj.reasoning.length > 0
        ? msgObj.reasoning
        : extractedReasoning
      const toolCalls: NormalizedToolCall[] = []
      if (Array.isArray(msgObj.toolCalls)) {
        for (const tc of msgObj.toolCalls) {
          if (!tc || typeof tc !== 'object') continue
          const t = tc as Record<string, unknown>
          const callId = String(t.id ?? t.callId ?? '')
          const name = String(t.name ?? 'tool')
          const args = typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments ?? {})
          if (callId) toolCalls.push({ callId, name, arguments: args })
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

    if (evType === 'tool/result') {
      const msgObj = (data.message && typeof data.message === 'object')
        ? (data.message as Record<string, unknown>)
        : data
      const callId = String(msgObj.toolCallId ?? msgObj.callId ?? data.callId ?? '')
      if (!callId) continue
      const { text } = extractTextAndReasoning(msgObj.content ?? data.content)
      messages.push({
        role: 'tool',
        content: text,
        timestamp: ts,
        toolResult: {
          callId,
          name: String(msgObj.toolName ?? msgObj.name ?? 'tool'),
          content: text,
          isError: Boolean(msgObj.isError ?? data.isError),
        },
      })
    }
  }

  if (messages.length === 0) return undefined

  const updatedAt = messages[messages.length - 1]!.timestamp
  return {
    source: 'dsh',
    sourceSessionId: sessionId || basename(dirname(filePath)),
    title: deriveTitle(explicitTitle, messages, sessionId),
    ...(cwd ? { cwd } : {}),
    createdAt,
    updatedAt,
    sourcePaths: [filePath],
    messages,
    metadata: { sourceFormatVersion: first.version },
  }
}

async function canonicalComparePath(p: string): Promise<string> {
  try {
    return normalizePathForCompare(await realpath(resolve(p)))
  } catch {
    return normalizePathForCompare(resolve(p))
  }
}

async function resolveDshRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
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
  const safeDshHome = sanitizeAutoBaseDir(ctx.dshHome)
  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  const candidates: string[] = []
  if (safeDshHome) {
    candidates.push(join(safeDshHome, 'sessions'))
  }

  // When ctx.dshHome differs from ~/.dsh (e.g. custom data dir or portable profile),
  // automatically include ~/.dsh/sessions as a read-only historical candidate source.
  if (safeHomeDir) {
    const defaultDshHome = join(safeHomeDir, '.dsh')
    if (!safeDshHome) {
      candidates.push(join(defaultDshHome, 'sessions'))
    } else {
      const [curNorm, defNorm] = await Promise.all([
        canonicalComparePath(safeDshHome),
        canonicalComparePath(defaultDshHome),
      ])
      if (curNorm !== defNorm) {
        candidates.push(join(defaultDshHome, 'sessions'))
      }
    }
  }

  if (ctx.extraRootsBySource?.dsh) candidates.push(...ctx.extraRootsBySource.dsh)

  return await mergeAutoAndExplicitDirs(candidates, ctx.sharedExtraRoots ?? [], probeOpts)
}

export async function resolveDshRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolveDshRootEntries(ctx)).map((r) => r.path)
}

export const dshProvider: SessionProvider = {
  id: 'dsh',

  resolveRoots: resolveDshRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolveDshRootEntries(ctx)
    const activeRoot = ctx.customDir || !ctx.dshHome
      ? undefined
      : await canonicalComparePath(join(ctx.dshHome, 'sessions'))
    let visited = 0

    // Prefer newest generation (e.g. session.v4.jsonl.zstd) when multiple generations coexist for the same sessionId.
    const bySessionId = new Map<string, { version: number; session: DiscoveredSession }>()
    const seenFiles = new Set<string>()

    for (const { path: rootDir, allowUnc } of roots) {
      if (ctx.signal?.aborted) break
      const walked = await walkFilesSafelyWithMeta(
        rootDir,
        (_full, name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd'),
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
        if (++visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
        if (seenFiles.has(filePath)) continue
        // Only skip canonical live logs. Historical roots and explicit backups
        // still require bounded decoding and incremental comparison.
        if (activeRoot && normalizePathForCompare(filePath).startsWith(activeRoot + '/')
            && /^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(filePath))
            && ctx.activeSessionIds?.has(basename(dirname(filePath)))) continue
        seenFiles.add(filePath)
        try {
          const raw = await readFileBounded(filePath, ctx.maxFileBytes, rootDir)
          const plain = (filePath.endsWith('.zstd') || isZstdBuffer(raw))
            ? decompressZstdBounded(raw, ctx.maxFileBytes)
            : raw
          const { records, badLines } = parseJsonlRecords(plain.toString('utf8'))
          if (badLines > 0) {
            ctx.warnings.push({
              source: 'dsh',
              path: filePath,
              message: `Skipped ${badLines} malformed JSONL line(s)`,
            })
          }
          const session = parseDshLogRecords(records, filePath)
          if (!session) continue

          const ver = typeof session.metadata?.sourceFormatVersion === 'number'
            ? session.metadata.sourceFormatVersion
            : 0
          const prev = bySessionId.get(session.sourceSessionId)
          if (!prev || ver >= prev.version) {
            bySessionId.set(session.sourceSessionId, { version: ver, session })
          }
        } catch (err) {
          ctx.warnings.push({
            source: 'dsh',
            path: filePath,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    return [...bySessionId.values()].map((v) => v.session)
  },
}

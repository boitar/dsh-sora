/**
 * Claude Code JSONL provider (`~/.claude/projects/<encoded>/*.jsonl`).
 *
 * Decodes encoded project directory names, maps entries by `sessionId`,
 * filters sidechain/meta noise, and deduplicates resumed/duplicate transcripts
 * via first-message time-window matching.
 * @module @dsh-sora/dsh-session-import/providers/claude-code
 */

import { basename, dirname, join } from 'node:path'
import {
  dedupExistingRealDirs,
  mergeAutoAndExplicitDirs,
  readClaudeJsonProjectHints,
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

const FIRST_MESSAGE_DEDUP_WINDOW_MS = 5_000

/** Decode Claude Code's encoded project folder name with hyphen-safe FS probing. */
export function decodeClaudeProjectDir(encoded: string): string | undefined {
  if (!encoded || encoded === '.' || encoded === '..') return undefined
  // Windows style: C--Users-alice-my-repo -> C:\Users\alice\my-repo
  const winMatch = /^([A-Za-z])--(.*)$/.exec(encoded)
  if (winMatch) {
    return reconstructHyphenEncodedPath(winMatch[2]!, { windowsDrive: winMatch[1]! })
  }
  // POSIX style: -Users-alice-my-repo -> /Users/alice/my-repo (preserving hyphenated dirs on disk)
  if (encoded.startsWith('-')) {
    return reconstructHyphenEncodedPath(encoded.slice(1))
  }
  return undefined
}

export interface ParsedClaudeFile {
  readonly sessionId: string
  readonly cwd?: string
  readonly title?: string
  readonly filePath: string
  readonly messages: NormalizedMessage[]
}

export function parseClaudeRecords(
  records: readonly Record<string, unknown>[],
  filePath: string,
): ParsedClaudeFile[] {
  interface ClaudeSessionBucket {
    explicitCwd?: string
    title?: string
    messages: NormalizedMessage[]
    toolNames: Map<string, string>
  }
  const bySession = new Map<string, ClaudeSessionBucket>()

  const fallbackSessionId = basename(filePath, '.jsonl')
  let cachedFolderCwd: string | undefined | null = null
  const getFolderCwdFallback = (): string | undefined => {
    if (cachedFolderCwd === null) {
      cachedFolderCwd = decodeClaudeProjectDir(basename(dirname(filePath)))
    }
    return cachedFolderCwd
  }

  for (const rec of records) {
    if (rec.isSidechain === true || rec.isMeta === true) continue
    const recType = typeof rec.type === 'string' ? rec.type.toLowerCase() : ''
    if (recType === 'summary') {
      const sid = typeof rec.sessionId === 'string' && rec.sessionId.length > 0 ? rec.sessionId : fallbackSessionId
      const bucket: ClaudeSessionBucket = bySession.get(sid) ?? { messages: [], toolNames: new Map() }
      if (typeof rec.summary === 'string' && rec.summary.trim().length > 0) {
        bucket.title = rec.summary.trim()
      }
      if (typeof rec.cwd === 'string' && isCrossPlatformAbsolutePath(rec.cwd)) {
        bucket.explicitCwd = rec.cwd.trim()
      }
      bySession.set(sid, bucket)
      continue
    }

    if (recType !== 'user' && recType !== 'assistant' && recType !== 'system') continue

    const sid = typeof rec.sessionId === 'string' && rec.sessionId.length > 0
      ? rec.sessionId
      : fallbackSessionId
    let bucket = bySession.get(sid)
    if (!bucket) {
      bucket = { messages: [], toolNames: new Map() }
      bySession.set(sid, bucket)
    }

    if (typeof rec.cwd === 'string' && isCrossPlatformAbsolutePath(rec.cwd)) {
      bucket.explicitCwd = rec.cwd.trim()
    }

    const msgObj = (rec.message && typeof rec.message === 'object')
      ? (rec.message as Record<string, unknown>)
      : rec
    const role = typeof msgObj.role === 'string' ? msgObj.role.toLowerCase() : recType
    const ts = normalizeTimestamp(rec.timestamp ?? msgObj.timestamp, Date.now())

    if (role === 'user') {
      const content = msgObj.content
      // User content array in Claude Code can carry tool_result blocks alongside text.
      if (Array.isArray(content)) {
        const textParts: string[] = []
        for (const block of content) {
          if (typeof block === 'string') {
            textParts.push(block)
            continue
          }
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if (b.type === 'tool_result') {
            const callId = String(b.tool_use_id ?? b.toolUseId ?? b.callId ?? '')
            if (callId) {
              const { text: out } = extractTextAndReasoning(b.content)
              bucket.messages.push({
                role: 'tool',
                content: out,
                timestamp: ts,
                toolResult: {
                  callId,
                  name: bucket.toolNames.get(callId) ?? 'tool',
                  content: out,
                  isError: Boolean(b.is_error ?? b.isError),
                },
              })
            }
            continue
          }
          if (b.type === 'text' && typeof b.text === 'string') {
            textParts.push(b.text)
          }
        }
        const joined = textParts.join('\n').trim()
        if (joined.length > 0) {
          bucket.messages.push({ role: 'user', content: joined, timestamp: ts })
        }
      } else {
        const { text } = extractTextAndReasoning(content)
        if (text.trim().length > 0) {
          bucket.messages.push({ role: 'user', content: text.trim(), timestamp: ts })
        }
      }
      continue
    }

    if (role === 'assistant') {
      const { text, reasoning } = extractTextAndReasoning(msgObj.content)
      const toolCalls: NormalizedToolCall[] = []
      if (Array.isArray(msgObj.content)) {
        for (const block of msgObj.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if (b.type === 'tool_use') {
            const callId = String(b.id ?? '')
            const name = String(b.name ?? 'tool')
            const args = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {})
            if (callId) {
              bucket.toolNames.set(callId, name)
              toolCalls.push({ callId, name, arguments: args })
            }
          }
        }
      }
      if (text.length > 0 || reasoning || toolCalls.length > 0) {
        bucket.messages.push({
          role: 'assistant',
          content: text,
          ...(reasoning ? { reasoning } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          timestamp: ts,
        })
      }
      continue
    }

    if (role === 'system') {
      const { text } = extractTextAndReasoning(msgObj.content)
      if (text.trim().length > 0) {
        bucket.messages.push({ role: 'system', content: text.trim(), timestamp: ts })
      }
    }
  }

  const out: ParsedClaudeFile[] = []
  for (const [sessionId, bucket] of bySession.entries()) {
    if (bucket.messages.length === 0) continue
    const resolvedCwd = bucket.explicitCwd ?? getFolderCwdFallback()
    out.push({
      sessionId,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(bucket.title ? { title: bucket.title } : {}),
      filePath,
      messages: bucket.messages,
    })
  }
  return out
}

/**
 * Deduplicate Claude Code sessions that share the same `(cwd, firstUserPrompt)`
 * within `FIRST_MESSAGE_DEDUP_WINDOW_MS`, retaining the most complete transcript.
 */
export function deduplicateByFirstMessageWindow(
  sessions: readonly DiscoveredSession[],
  windowMs: number = FIRST_MESSAGE_DEDUP_WINDOW_MS,
): DiscoveredSession[] {
  const sorted = [...sessions].sort((a, b) => b.messages.length - a.messages.length || a.createdAt - b.createdAt)
  const kept: DiscoveredSession[] = []

  const windows = new Map<string, Map<number, number>>()
  const width = Math.max(1, windowMs)
  for (const cand of sorted) {
    const firstUser = cand.messages.find((m) => m.role === 'user')
    if (!firstUser) {
      kept.push(cand)
      continue
    }
    const signature = JSON.stringify([cand.cwd ?? '', firstUser.content.trim()])
    const buckets = windows.get(signature) ?? new Map<number, number>()
    const stamp = firstUser.timestamp
    const bucket = Math.floor(stamp / width)
    // At most one retained timestamp per bucket. Check both boundary neighbors.
    const duplicate = [bucket - 1, bucket, bucket + 1].some(key => {
      const prior = buckets.get(key)
      return prior !== undefined && Math.abs(prior - stamp) <= windowMs
    })
    if (!duplicate) {
      buckets.set(bucket, stamp)
      windows.set(signature, buckets)
      kept.push(cand)
    }
  }

  return kept.sort((a, b) => b.updatedAt - a.updatedAt)
}

async function resolveClaudeRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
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
  const envConfigDir = getSafeAutoEnvPath(ctx.env, 'CLAUDE_CONFIG_DIR')
  if (envConfigDir) candidates.push(join(envConfigDir, 'projects'))

  const xdgConfig = getSafeAutoEnvPath(ctx.env, 'XDG_CONFIG_HOME')
  if (xdgConfig) candidates.push(join(xdgConfig, 'claude', 'projects'))

  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  if (safeHomeDir) {
    candidates.push(join(safeHomeDir, '.claude', 'projects'))

    const claudeHints = await readClaudeJsonProjectHints(join(safeHomeDir, '.claude.json'), safeHomeDir)
    candidates.push(...claudeHints)
  }

  if (ctx.extraRootsBySource?.['claude-code']) candidates.push(...ctx.extraRootsBySource['claude-code'])

  return await mergeAutoAndExplicitDirs(candidates, ctx.sharedExtraRoots ?? [], probeOpts)
}

export async function resolveClaudeRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolveClaudeRootEntries(ctx)).map((r) => r.path)
}

export const claudeCodeProvider: SessionProvider = {
  id: 'claude-code',

  resolveRoots: resolveClaudeRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolveClaudeRootEntries(ctx)

    // Group chunks across multiple files that share the same explicit sessionId.
    const mergedById = new Map<string, {
      cwd?: string
      title?: string
      sourcePaths: Set<string>
      messages: NormalizedMessage[]
    }>()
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
              source: 'claude-code',
              path: filePath,
              message: `Skipped ${badLines} malformed JSONL line(s)`,
            })
          }
          if (records.length === 0) continue

          // Require Claude Code markers (`sessionId` or `type: 'user'|'assistant'` with `message`).
          const hasClaudeMarkers = records.some((r) =>
            typeof r.sessionId === 'string'
            || ((r.type === 'user' || r.type === 'assistant') && typeof r.message === 'object'),
          )
          if (!hasClaudeMarkers) continue

          for (const parsed of parseClaudeRecords(records, filePath)) {
            const existing = mergedById.get(parsed.sessionId)
            if (!existing) {
              mergedById.set(parsed.sessionId, {
                cwd: parsed.cwd,
                title: parsed.title,
                sourcePaths: new Set([parsed.filePath]),
                messages: [...parsed.messages],
              })
            } else {
              existing.sourcePaths.add(parsed.filePath)
              if (!existing.cwd && parsed.cwd) existing.cwd = parsed.cwd
              if (!existing.title && parsed.title) existing.title = parsed.title
              existing.messages.push(...parsed.messages)
            }
          }
        } catch (err) {
          ctx.warnings.push({
            source: 'claude-code',
            path: filePath,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    const discovered: DiscoveredSession[] = []
    let processed = 0
    for (const [sessionId, bucket] of mergedById.entries()) {
      if (++processed % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      bucket.messages.sort((a, b) => a.timestamp - b.timestamp)
      if (bucket.messages.length === 0) continue
      const createdAt = bucket.messages[0]!.timestamp
      const updatedAt = bucket.messages[bucket.messages.length - 1]!.timestamp
      discovered.push({
        source: 'claude-code',
        sourceSessionId: sessionId,
        title: deriveTitle(bucket.title, bucket.messages, sessionId),
        ...(bucket.cwd ? { cwd: bucket.cwd } : {}),
        createdAt,
        updatedAt,
        sourcePaths: [...bucket.sourcePaths].sort(),
        messages: bucket.messages,
      })
    }

    return deduplicateByFirstMessageWindow(discovered)
  },
}

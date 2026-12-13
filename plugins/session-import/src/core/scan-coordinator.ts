/**
 * Unified single-pass Scan Coordinator & Phase-2 Lazy Full-Session Loader.
 *
 * Architectural optimizations:
 * 1. Resolves roots ONCE per enabled provider and deduplicates physical directories.
 * 2. Walks each shared root directory ONCE (`walkDirectoryTreeShared`) with dirent
 *    fast-paths and bounded parallel `bigint` `lstat` on candidate files only.
 * 3. Checks `(realPath, size, mtimeNs, dev, ino, parserVersion)` LRU summary cache
 *    BEFORE opening any file (0 opens on cache hit).
 * 4. On cache miss, opens each file ONCE (`O_NOFOLLOW` + `bigint (dev, ino)` +
 *    cached verified real dirs), reads small files (`<= 128 KiB`) in one shot and
 *    large files (`> 128 KiB`) via 64 KiB head/tail windows + constant-memory chunk
 *    counting, sniffs format in memory, and dispatches directly to matching providers.
 * 5. Never retains `NormalizedMessage[]` in memory during scan — only lightweight
 *    `ScannedSessionDescriptor` objects survive into `ScanResult`.
 * 6. On import (Phase 2), loads ONLY selected sessions on demand (with batched SQLite
 *    `IN (...)` queries for OpenCode & Pi Desktop) so heap usage stays bounded.
 *
 * @module @dsh-sora/dsh-session-import/core/scan-coordinator
 */

import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  DEFAULT_FULL_READ_THRESHOLD_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_WINDOW_HEAD_BYTES,
  DEFAULT_WINDOW_TAIL_BYTES,
  decompressZstdBounded,
  isValidSqliteFile,
  readFileBounded,
  readFileWindowedBounded,
  walkDirectoryTreeShared,
  type SharedWalkedFile,
} from './security.ts'
import {
  SUMMARY_CACHE_PARSER_VERSION,
  SummaryLruCache,
  type FileIdentityKey,
} from './summary-cache.ts'
import type {
  DiscoveredSession,
  ImportSourceId,
  NormalizedMessage,
  ProviderScanContext,
  ScanDiscoveredRoot,
  ScannedSessionDescriptor,
  ScanProgress,
  ScanWarning,
  SourceFileMeta,
} from './types.ts'
import {
  createWorkspaceMatcher,
  normalizePathForCompare,
  type ExistingWorkspaceInfo,
} from './workspace-match.ts'
import {
  decodeClaudeProjectDir,
  parseClaudeRecords,
  resolveClaudeRoots,
} from '../providers/claude-code.ts'
import {
  mergeCodexRollouts,
  parseCodexRollout,
  resolveCodexRoots,
  type CodexRollout,
} from '../providers/codex.ts'
import {
  isZstdBuffer,
  parseDshLogRecords,
  resolveDshRoots,
} from '../providers/dsh.ts'
import {
  deriveTitle,
  normalizeTimestamp,
  parseJsonlRecords,
} from '../providers/helpers.ts'
import { resolveOmpRoots } from '../providers/omp.ts'
import {
  loadOpenCodeSessions,
  resolveOpenCodeRoots,
  scanOpenCodeDbSummaries,
} from '../providers/opencode.ts'
import {
  loadPiDesktopSessions,
  resolvePiDesktopRoots,
  scanPiDesktopDbSummaries,
} from '../providers/pi-desktop.ts'
import {
  decodePiDirName,
  extractCwdFromPiRecords,
  parsePiMessages,
  resolvePiRoots,
  tracePiMainChain,
} from '../providers/pi.ts'

export interface CoordinatedScanRequest {
  readonly scanId: string
  readonly homeDir: string
  readonly dshHome: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly sources: readonly ImportSourceId[]
  readonly customDir?: string
  readonly extraRootsBySource: Readonly<Partial<Record<ImportSourceId, readonly string[]>>>
  readonly sharedExtraRoots: readonly string[]
  readonly activeSessionIds: readonly string[]
  readonly maxFileBytes: number
  readonly walkMaxFiles?: number
  readonly walkDeadlineMs?: number
  readonly existingWorkspaces: readonly ExistingWorkspaceInfo[]
}

export interface CoordinatedScanResponse {
  readonly descriptors: ScannedSessionDescriptor[]
  readonly warnings: ScanWarning[]
  readonly discoveredRoots: ScanDiscoveredRoot[]
  readonly truncated: boolean
  readonly cacheHits: number
  readonly scannedFiles: number
}

export interface CoordinatorRuntime {
  readonly cache: SummaryLruCache<CachedFileParseOutcome>
  readonly isAborted?: () => boolean
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: ScanProgress) => void
  readonly yieldToEventLoop?: boolean
}

interface CodexRolloutSummary {
  readonly id: string
  readonly parentId?: string
  readonly rootHint?: string
  readonly cwd?: string
  readonly title?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly firstUserText?: string
  readonly firstUserTimestamp?: number
  readonly filePath: string
  readonly headSignature: string
  readonly sourceFileMeta: SourceFileMeta
  readonly rootDir: string
}

interface ClaudeBucketSummary {
  readonly sessionId: string
  readonly cwd?: string
  readonly title?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly firstUserText?: string
  readonly firstUserTimestamp?: number
  readonly filePath: string
  readonly headSignature: string
  readonly sourceFileMeta: SourceFileMeta
  readonly rootDir: string
}

interface PiTreeSummary {
  readonly sessionId: string
  readonly title: string
  readonly cwd?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly firstUserText?: string
  readonly firstUserTimestamp?: number
  readonly filePath: string
  readonly headSignature: string
  readonly sourceFileMeta: SourceFileMeta
  readonly rootDir: string
  readonly formatVersion: unknown
}

interface DshSummaryEntry {
  readonly version: number
  readonly descriptor: ScannedSessionDescriptor
}

export interface CachedFileParseOutcome {
  readonly coveredMask: number
  readonly codex?: CodexRolloutSummary
  readonly claude?: readonly ClaudeBucketSummary[]
  readonly piTree?: PiTreeSummary
  readonly dsh?: DshSummaryEntry
  readonly opencode?: readonly ScannedSessionDescriptor[]
  readonly piDesktop?: readonly ScannedSessionDescriptor[]
}

const SOURCE_BIT: Readonly<Record<ImportSourceId, number>> = {
  'pi': 1 << 0,
  'omp': 1 << 1,
  'pi-desktop': 1 << 2,
  'opencode': 1 << 3,
  'claude-code': 1 << 4,
  'codex': 1 << 5,
  'dsh': 1 << 6,
}

function computeSourceMask(sources: Iterable<ImportSourceId>): number {
  let mask = 0
  for (const s of sources) mask |= SOURCE_BIT[s]
  return mask
}

const FIRST_MESSAGE_DEDUP_WINDOW_MS = 5_000

function firstNonEmptyUser(messages: readonly NormalizedMessage[]): { readonly text: string; readonly timestamp: number } | undefined {
  for (const m of messages) {
    if (m.role === 'user' && m.content.trim().length > 0) {
      return { text: m.content.trim().slice(0, 256), timestamp: m.timestamp }
    }
  }
  return undefined
}

function computeContentSignature(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function computeWindowedSignature(head: Buffer, tail: Buffer, size: number): string {
  const hash = createHash('sha256')
  hash.update(`windowed:${size}:`)
  hash.update(head.subarray(0, Math.min(head.length, 32 * 1024)))
  hash.update(':')
  hash.update(tail.subarray(Math.max(0, tail.length - 32 * 1024)))
  return hash.digest('hex')
}

function parseCompleteLines(buf: Buffer, mode: 'head' | 'tail'): {
  readonly records: Record<string, unknown>[]
  readonly badLines: number
} {
  let text = buf.toString('utf8')
  if (mode === 'head') {
    const lastNl = text.lastIndexOf('\n')
    if (lastNl > 0) text = text.slice(0, lastNl)
  } else {
    const firstNl = text.indexOf('\n')
    if (firstNl >= 0 && firstNl + 1 < text.length) text = text.slice(firstNl + 1)
  }
  return parseJsonlRecords(text)
}

interface StreamLineCounters {
  nonEmptyLines: number
  codexMessageLines: number
  claudeMessageLines: number
  piMessageLines: number
  dshMessageLines: number
  carry: string
}

function feedStreamChunk(state: StreamLineCounters, chunk: Buffer): void {
  const text = state.carry + chunk.toString('utf8')
  let start = 0
  while (true) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) break
    const line = text.slice(start, nl).trim()
    start = nl + 1
    if (line.length === 0) continue
    state.nonEmptyLines += 1
    if (
      line.includes('"user_message"')
      || line.includes('"agent_message"')
      || (line.includes('"response_item"')
        && (line.includes('"message"') || line.includes('"function_call"')))
    ) {
      state.codexMessageLines += 1
    }
    if (
      !line.includes('"isSidechain":true')
      && !line.includes('"isMeta":true')
      && (line.includes('"type":"user"')
        || line.includes('"type": "user"')
        || line.includes('"type":"assistant"')
        || line.includes('"type": "assistant"')
        || line.includes('"type":"system"')
        || line.includes('"type": "system"'))
    ) {
      state.claudeMessageLines += 1
    }
    if (
      line.includes('"type":"message"')
      || line.includes('"type": "message"')
      || line.includes('"role":"user"')
      || line.includes('"role": "user"')
      || line.includes('"role":"assistant"')
      || line.includes('"role": "assistant"')
      || line.includes('"role":"toolResult"')
      || line.includes('"role":"tool_result"')
      || line.includes('"type":"tool_result"')
    ) {
      state.piMessageLines += 1
    }
    if (
      line.includes('"user/message"')
      || line.includes('"assistant/message"')
      || line.includes('"system/message"')
      || line.includes('"tool/result"')
    ) {
      state.dshMessageLines += 1
    }
  }
  // Keep trailing partial line capped to avoid unbounded memory on giant single-line payloads.
  const tailSlice = text.slice(start)
  state.carry = tailSlice.length <= 4096 ? tailSlice : tailSlice.slice(tailSlice.length - 4096)
}

function flushStreamCarry(state: StreamLineCounters): void {
  if (state.carry.trim().length > 0) {
    feedStreamChunk(state, Buffer.from('\n', 'utf8'))
  }
  state.carry = ''
}

function hasDshEvents(records: readonly Record<string, unknown>[]): boolean {
  if (records.length === 0) return false
  const first = records[0]!
  if (first.type !== 'session' || typeof first.id !== 'string' || typeof first.version !== 'number') {
    return false
  }
  for (let i = 1; i < records.length; i += 1) {
    const t = records[i]?.type
    if (
      t === 'user/message'
      || t === 'assistant/message'
      || t === 'system/message'
      || t === 'tool/result'
      || t === 'session/title'
      || t === 'turn/start'
    ) {
      return true
    }
  }
  return false
}

function hasClaudeMarkers(records: readonly Record<string, unknown>[]): boolean {
  return records.some((r) =>
    typeof r.sessionId === 'string'
    || ((r.type === 'user' || r.type === 'assistant') && typeof r.message === 'object'),
  )
}

function hasPiTreeMarkers(records: readonly Record<string, unknown>[]): boolean {
  return records.some((r) =>
    r.type === 'session'
    || (r.type === 'message' && typeof r.message === 'object')
    || typeof r.parentId === 'string'
    || r.parentId === null,
  )
}

function parseFullJsonlToOutcome(
  file: SharedWalkedFile,
  text: string,
  headSignature: string,
  interested: ReadonlySet<ImportSourceId>,
  warnings: ScanWarning[],
): CachedFileParseOutcome {
  const { records, badLines } = parseJsonlRecords(text)
  const sourceFileMeta: SourceFileMeta = { path: file.path, size: file.size, mtimeMs: file.mtimeMs }

  const wantCodex = interested.has('codex') && file.name.startsWith('rollout-')
  const wantClaude = interested.has('claude-code')
  const wantPiOrOmp = interested.has('pi') || interested.has('omp')
  const wantDsh = interested.has('dsh')

  let codex: CodexRolloutSummary | undefined
  let claude: ClaudeBucketSummary[] | undefined
  let piTree: PiTreeSummary | undefined
  let dsh: DshSummaryEntry | undefined

  const detectedDsh = wantDsh && hasDshEvents(records)
  const detectedCodex = wantCodex && records.length > 0
  const detectedClaude = wantClaude && !detectedDsh && hasClaudeMarkers(records)
  const detectedPiTree = wantPiOrOmp && !detectedDsh && hasPiTreeMarkers(records)

  if (badLines > 0) {
    const warnSource: ImportSourceId = detectedCodex
      ? 'codex'
      : (detectedDsh ? 'dsh' : (detectedClaude ? 'claude-code' : (interested.has('pi') ? 'pi' : 'omp')))
    warnings.push({
      source: warnSource,
      path: file.path,
      message: `Skipped ${badLines} malformed JSONL line(s)`,
    })
  }

  if (records.length === 0) {
    return { coveredMask: computeSourceMask(interested) }
  }

  if (detectedCodex) {
    const parsed = parseCodexRollout(records, file.path)
    if (parsed) {
      const firstUser = firstNonEmptyUser(parsed.messages)
      const updatedAt = parsed.messages[parsed.messages.length - 1]!.timestamp
      const derivedTitle = deriveTitle(parsed.title, parsed.messages, parsed.id)
      codex = {
        id: parsed.id,
        ...(parsed.parentId ? { parentId: parsed.parentId } : {}),
        ...(parsed.rootHint ? { rootHint: parsed.rootHint } : {}),
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        title: parsed.title ?? derivedTitle,
        createdAt: parsed.createdAt,
        updatedAt,
        messageCount: parsed.messages.length,
        ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
        filePath: file.path,
        headSignature,
        sourceFileMeta,
        rootDir: file.rootDir,
      }
    }
  }

  if (detectedDsh) {
    const parsed = parseDshLogRecords(records, file.path)
    if (parsed) {
      const firstUser = firstNonEmptyUser(parsed.messages)
      const ver = typeof parsed.metadata?.sourceFormatVersion === 'number'
        ? parsed.metadata.sourceFormatVersion
        : 0
      dsh = {
        version: ver,
        descriptor: {
          source: 'dsh',
          sourceSessionId: parsed.sourceSessionId,
          title: parsed.title,
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          createdAt: parsed.createdAt,
          updatedAt: parsed.updatedAt,
          messageCount: parsed.messages.length,
          ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
          sourcePaths: [file.path],
          headSignature,
          sourceFiles: [sourceFileMeta],
          rootDir: file.rootDir,
          ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
        },
      }
    }
  }

  if (detectedClaude) {
    const parsedBuckets = parseClaudeRecords(records, file.path)
    if (parsedBuckets.length > 0) {
      claude = parsedBuckets.map((b) => {
        b.messages.sort((a, c) => a.timestamp - c.timestamp)
        const firstUser = firstNonEmptyUser(b.messages)
        const createdAt = b.messages[0]!.timestamp
        const updatedAt = b.messages[b.messages.length - 1]!.timestamp
        return {
          sessionId: b.sessionId,
          ...(b.cwd ? { cwd: b.cwd } : {}),
          ...(b.title ? { title: b.title } : {}),
          createdAt,
          updatedAt,
          messageCount: b.messages.length,
          ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
          filePath: file.path,
          headSignature,
          sourceFileMeta,
          rootDir: file.rootDir,
        }
      })
    }
  }

  if (detectedPiTree) {
    const { header, chain } = tracePiMainChain(records)
    const messages = parsePiMessages(chain)
    if (messages.length > 0) {
      const parentFolder = basename(dirname(file.path))
      const cwd = extractCwdFromPiRecords(header, records) ?? decodePiDirName(parentFolder)
      const sessionId = (typeof header?.id === 'string' && header.id.length > 0)
        ? header.id
        : basename(file.path, '.jsonl')
      const createdAt = normalizeTimestamp(header?.timestamp ?? header?.createdAt, messages[0]!.timestamp)
      const updatedAt = messages[messages.length - 1]!.timestamp
      const title = deriveTitle(header?.title ?? header?.name, messages, sessionId)
      const firstUser = firstNonEmptyUser(messages)
      piTree = {
        sessionId,
        title,
        ...(cwd ? { cwd } : {}),
        createdAt,
        updatedAt,
        messageCount: messages.length,
        ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
        filePath: file.path,
        headSignature,
        sourceFileMeta,
        rootDir: file.rootDir,
        formatVersion: header?.version ?? 1,
      }
    }
  }

  return {
    coveredMask: computeSourceMask(interested),
    ...(codex ? { codex } : {}),
    ...(claude && claude.length > 0 ? { claude } : {}),
    ...(piTree ? { piTree } : {}),
    ...(dsh ? { dsh } : {}),
  }
}

function parseWindowedJsonlToOutcome(
  file: SharedWalkedFile,
  head: Buffer,
  tail: Buffer,
  counters: StreamLineCounters,
  headSignature: string,
  interested: ReadonlySet<ImportSourceId>,
): CachedFileParseOutcome {
  const { records: headRecords } = parseCompleteLines(head, 'head')
  const { records: tailRecords } = parseCompleteLines(tail, 'tail')
  if (headRecords.length === 0 && tailRecords.length === 0) {
    return { coveredMask: computeSourceMask(interested) }
  }

  const sourceFileMeta: SourceFileMeta = { path: file.path, size: file.size, mtimeMs: file.mtimeMs }
  const wantCodex = interested.has('codex') && file.name.startsWith('rollout-')
  const wantClaude = interested.has('claude-code')
  const wantPiOrOmp = interested.has('pi') || interested.has('omp')
  const wantDsh = interested.has('dsh')

  const detectedDsh = wantDsh && hasDshEvents(headRecords)
  const detectedCodex = wantCodex && headRecords.length > 0
  const detectedClaude = wantClaude && !detectedDsh && hasClaudeMarkers(headRecords)
  const detectedPiTree = wantPiOrOmp && !detectedDsh && hasPiTreeMarkers(headRecords)

  let codex: CodexRolloutSummary | undefined
  let claude: ClaudeBucketSummary[] | undefined
  let piTree: PiTreeSummary | undefined
  let dsh: DshSummaryEntry | undefined

  if (detectedCodex) {
    const headParsed = parseCodexRollout(headRecords, file.path)
    const tailParsed = parseCodexRollout(tailRecords, file.path)
    const primary = headParsed ?? tailParsed
    if (primary) {
      const firstUser = firstNonEmptyUser(primary.messages)
      const tailLastTs = tailParsed?.messages[tailParsed.messages.length - 1]?.timestamp
      const updatedAt = Math.max(
        primary.messages[primary.messages.length - 1]!.timestamp,
        tailLastTs ?? 0,
      )
      const estimatedCount = Math.max(primary.messages.length, counters.codexMessageLines)
      const derivedTitle = deriveTitle(primary.title ?? tailParsed?.title, primary.messages, primary.id)
      codex = {
        id: primary.id,
        ...(primary.parentId ? { parentId: primary.parentId } : {}),
        ...(primary.rootHint ? { rootHint: primary.rootHint } : {}),
        ...(primary.cwd ?? tailParsed?.cwd ? { cwd: primary.cwd ?? tailParsed?.cwd } : {}),
        title: primary.title ?? tailParsed?.title ?? derivedTitle,
        createdAt: primary.createdAt,
        updatedAt,
        messageCount: estimatedCount,
        ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
        filePath: file.path,
        headSignature,
        sourceFileMeta,
        rootDir: file.rootDir,
      }
    }
  }

  if (detectedDsh) {
    const combinedRecords = [...headRecords, ...tailRecords]
    const parsed = parseDshLogRecords(combinedRecords, file.path)
    if (parsed) {
      const firstUser = firstNonEmptyUser(parsed.messages)
      const ver = typeof parsed.metadata?.sourceFormatVersion === 'number'
        ? parsed.metadata.sourceFormatVersion
        : 0
      const estimatedCount = Math.max(parsed.messages.length, counters.dshMessageLines)
      dsh = {
        version: ver,
        descriptor: {
          source: 'dsh',
          sourceSessionId: parsed.sourceSessionId,
          title: parsed.title,
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          createdAt: parsed.createdAt,
          updatedAt: parsed.updatedAt,
          messageCount: estimatedCount,
          ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
          sourcePaths: [file.path],
          headSignature,
          sourceFiles: [sourceFileMeta],
          rootDir: file.rootDir,
          ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
        },
      }
    }
  }

  if (detectedClaude) {
    const headBuckets = parseClaudeRecords(headRecords, file.path)
    const tailBuckets = parseClaudeRecords(tailRecords, file.path)
    const tailById = new Map(tailBuckets.map((b) => [b.sessionId, b]))
    if (headBuckets.length > 0) {
      claude = headBuckets.map((b) => {
        b.messages.sort((a, c) => a.timestamp - c.timestamp)
        const tb = tailById.get(b.sessionId)
        const tailMaxTs = tb && tb.messages.length > 0
          ? Math.max(...tb.messages.map((m) => m.timestamp))
          : 0
        const firstUser = firstNonEmptyUser(b.messages)
        const createdAt = b.messages[0]!.timestamp
        const updatedAt = Math.max(b.messages[b.messages.length - 1]!.timestamp, tailMaxTs)
        const estimatedCount = headBuckets.length === 1
          ? Math.max(b.messages.length, counters.claudeMessageLines)
          : b.messages.length
        return {
          sessionId: b.sessionId,
          ...(b.cwd ?? tb?.cwd ? { cwd: b.cwd ?? tb?.cwd } : {}),
          ...(tb?.title ?? b.title ? { title: tb?.title ?? b.title } : {}),
          createdAt,
          updatedAt,
          messageCount: estimatedCount,
          ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
          filePath: file.path,
          headSignature,
          sourceFileMeta,
          rootDir: file.rootDir,
        }
      })
    }
  }

  if (detectedPiTree) {
    const { header, chain: headChain } = tracePiMainChain(headRecords)
    const headMessages = parsePiMessages(headChain)
    const { chain: tailChain } = tracePiMainChain(tailRecords)
    const tailMessages = parsePiMessages(tailChain)
    const sampleMessages = headMessages.length > 0 ? headMessages : tailMessages
    if (sampleMessages.length > 0) {
      const parentFolder = basename(dirname(file.path))
      const cwd = extractCwdFromPiRecords(header, headRecords) ?? decodePiDirName(parentFolder)
      const sessionId = (typeof header?.id === 'string' && header.id.length > 0)
        ? header.id
        : basename(file.path, '.jsonl')
      const createdAt = normalizeTimestamp(header?.timestamp ?? header?.createdAt, sampleMessages[0]!.timestamp)
      const tailLastTs = tailMessages.length > 0 ? tailMessages[tailMessages.length - 1]!.timestamp : 0
      const updatedAt = Math.max(sampleMessages[sampleMessages.length - 1]!.timestamp, tailLastTs)
      const title = deriveTitle(header?.title ?? header?.name, sampleMessages, sessionId)
      const firstUser = firstNonEmptyUser(sampleMessages)
      const estimatedCount = Math.max(sampleMessages.length, counters.piMessageLines)
      piTree = {
        sessionId,
        title,
        ...(cwd ? { cwd } : {}),
        createdAt,
        updatedAt,
        messageCount: estimatedCount,
        ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
        filePath: file.path,
        headSignature,
        sourceFileMeta,
        rootDir: file.rootDir,
        formatVersion: header?.version ?? 1,
      }
    }
  }

  return {
    coveredMask: computeSourceMask(interested),
    ...(codex ? { codex } : {}),
    ...(claude && claude.length > 0 ? { claude } : {}),
    ...(piTree ? { piTree } : {}),
    ...(dsh ? { dsh } : {}),
  }
}

function resolveCodexSummaryRoot(
  rollout: CodexRolloutSummary,
  byId: ReadonlyMap<string, CodexRolloutSummary>,
): string {
  if (rollout.rootHint) return rollout.rootHint
  const visited = new Set<string>([rollout.id])
  let currentId = rollout.id
  let parent = rollout.parentId
  while (parent && !visited.has(parent)) {
    visited.add(parent)
    currentId = parent
    const parentNode = byId.get(parent)
    if (!parentNode) break
    if (parentNode.rootHint) return parentNode.rootHint
    parent = parentNode.parentId
  }
  return currentId
}

function deduplicateClaudeDescriptorsByFirstMessage(
  sessions: readonly ScannedSessionDescriptor[],
  windowMs: number = FIRST_MESSAGE_DEDUP_WINDOW_MS,
): ScannedSessionDescriptor[] {
  const sorted = [...sessions].sort((a, b) => b.messageCount - a.messageCount || a.createdAt - b.createdAt)
  const kept: ScannedSessionDescriptor[] = []
  const windows = new Map<string, Map<number, number>>()
  const width = Math.max(1, windowMs)

  for (const cand of sorted) {
    if (!cand.firstUserText || cand.firstUserTimestamp === undefined) {
      kept.push(cand)
      continue
    }
    const signature = JSON.stringify([cand.cwd ?? '', cand.firstUserText.trim()])
    const buckets = windows.get(signature) ?? new Map<number, number>()
    const stamp = cand.firstUserTimestamp
    const bucket = Math.floor(stamp / width)
    const duplicate = [bucket - 1, bucket, bucket + 1].some((key) => {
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

async function canonicalComparePath(p: string): Promise<string> {
  try {
    return normalizePathForCompare(await realpath(resolve(p)))
  } catch {
    return normalizePathForCompare(resolve(p))
  }
}

async function resolveRootsForSource(
  source: ImportSourceId,
  ctx: ProviderScanContext,
): Promise<string[]> {
  switch (source) {
    case 'codex':
      return await resolveCodexRoots(ctx)
    case 'claude-code':
      return await resolveClaudeRoots(ctx)
    case 'pi':
      return await resolvePiRoots(ctx)
    case 'omp':
      return await resolveOmpRoots(ctx)
    case 'dsh':
      return await resolveDshRoots(ctx)
    case 'opencode':
      return await resolveOpenCodeRoots(ctx)
    case 'pi-desktop':
      return await resolvePiDesktopRoots(ctx)
  }
}

function isSqliteName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.sqlite3')
}

export async function runCoordinatedScan(
  request: CoordinatedScanRequest,
  runtime: CoordinatorRuntime,
): Promise<CoordinatedScanResponse> {
  const startedAt = Date.now()
  let lastProgressEmit = 0
  const emitProgress = (
    phase: ScanProgress['phase'],
    scannedFiles: number,
    discoveredSessions: number,
    cachedHits: number,
    totalFiles?: number,
    force = false,
  ): void => {
    if (!runtime.onProgress) return
    const now = Date.now()
    if (!force && now - lastProgressEmit < 50) return
    lastProgressEmit = now
    runtime.onProgress({
      scanId: request.scanId,
      phase,
      scannedFiles,
      ...(totalFiles !== undefined ? { totalFiles } : {}),
      discoveredSessions,
      cachedHits,
      startedAt,
      updatedAt: now,
    })
  }

  const checkAborted = (): boolean => Boolean(runtime.signal?.aborted || runtime.isAborted?.())

  runtime.cache.bindDshHome(request.dshHome)
  emitProgress('preparing', 0, 0, 0, undefined, true)

  const warnings: ScanWarning[] = []
  const discoveredRoots: ScanDiscoveredRoot[] = []
  const seenDiscoveredRoots = new Set<string>()
  const recordDiscoveredRoot = (info: ScanDiscoveredRoot): void => {
    const k = `${info.source}:${normalizePathForCompare(info.path)}`
    if (seenDiscoveredRoots.has(k)) return
    seenDiscoveredRoots.add(k)
    discoveredRoots.push(info)
  }

  const activeSessionIdSet = new Set(request.activeSessionIds)
  const baseCtx: ProviderScanContext = {
    activeSessionIds: activeSessionIdSet,
    homeDir: request.homeDir,
    dshHome: request.dshHome,
    env: request.env,
    platform: request.platform,
    ...(request.customDir ? { customDir: request.customDir } : {}),
    maxFileBytes: request.maxFileBytes,
    warnings,
    extraRootsBySource: request.extraRootsBySource,
    sharedExtraRoots: request.sharedExtraRoots,
    ...(request.walkMaxFiles !== undefined ? { walkMaxFiles: request.walkMaxFiles } : {}),
    ...(request.walkDeadlineMs !== undefined ? { walkDeadlineMs: request.walkDeadlineMs } : {}),
    ...(runtime.signal ? { signal: runtime.signal } : {}),
  }

  // Phase 1: Resolve roots ONCE per enabled source & deduplicate physical roots.
  const enabledSet = new Set<ImportSourceId>(request.sources)
  const uniqueDirRoots = new Map<string, { readonly path: string; readonly sources: Set<ImportSourceId> }>()
  const directSqliteFiles = new Map<string, { readonly path: string; readonly sources: Set<ImportSourceId> }>()

  const resolvedPerSource = await Promise.all(
    request.sources.map(async (source) => {
      try {
        const roots = await resolveRootsForSource(source, baseCtx)
        return { source, roots }
      } catch (err) {
        warnings.push({
          source,
          message: err instanceof Error ? err.message : String(err),
        })
        return { source, roots: [] as string[] }
      }
    }),
  )

  if (checkAborted()) {
    emitProgress('cancelled', 0, 0, 0, undefined, true)
    return { descriptors: [], warnings, discoveredRoots, truncated: false, cacheHits: 0, scannedFiles: 0 }
  }

  for (const { source, roots } of resolvedPerSource) {
    for (const r of roots) {
      recordDiscoveredRoot({
        source,
        path: r,
        layer: request.customDir ? 'custom' : 'default',
      })
      const cmp = normalizePathForCompare(r)
      if ((source === 'opencode' || source === 'pi-desktop') && isSqliteName(basename(r))) {
        const existing = directSqliteFiles.get(cmp)
        if (existing) existing.sources.add(source)
        else directSqliteFiles.set(cmp, { path: r, sources: new Set([source]) })
      } else {
        const existing = uniqueDirRoots.get(cmp)
        if (existing) existing.sources.add(source)
        else uniqueDirRoots.set(cmp, { path: r, sources: new Set([source]) })
      }
    }
  }

  // Phase 2: Single shared directory traversal per unique physical root.
  emitProgress('walking', 0, 0, 0, undefined, true)
  let truncated = false
  const fileEntries = new Map<
    string,
    {
      readonly file: SharedWalkedFile
      readonly sources: Set<ImportSourceId>
      readonly verifiedRealDirs: Set<string>
    }
  >()

  const dirRootList = [...uniqueDirRoots.values()]
  const walkedResults = await Promise.all(
    dirRootList.map(async ({ path: rootDir, sources }) => {
      if (checkAborted()) return undefined
      const wantCodexOnly = sources.size === 1 && sources.has('codex')
      const wantDsh = sources.has('dsh')
      const wantAnyJsonl = sources.has('codex') || sources.has('claude-code') || sources.has('pi') || sources.has('omp') || wantDsh
      const wantSqlite = sources.has('opencode') || sources.has('pi-desktop')

      const predicate = (_full: string, name: string): boolean => {
        if (wantSqlite && isSqliteName(name)) return true
        if (!wantAnyJsonl) return false
        if (wantCodexOnly) return name.startsWith('rollout-') && name.endsWith('.jsonl')
        if (name.endsWith('.jsonl')) return true
        if (wantDsh && name.endsWith('.jsonl.zstd')) return true
        return false
      }

      const walked = await walkDirectoryTreeShared(rootDir, predicate, {
        ...(request.walkMaxFiles !== undefined ? { maxFiles: request.walkMaxFiles } : {}),
        ...(request.walkDeadlineMs !== undefined ? { deadlineMs: request.walkDeadlineMs } : {}),
        ...(runtime.signal ? { signal: runtime.signal } : {}),
      })
      return { walked, sources }
    }),
  )

  if (checkAborted()) {
    emitProgress('cancelled', 0, 0, 0, undefined, true)
    return { descriptors: [], warnings, discoveredRoots, truncated, cacheHits: 0, scannedFiles: 0 }
  }

  for (const item of walkedResults) {
    if (!item) continue
    if (item.walked.truncated) truncated = true
    for (const file of item.walked.files) {
      const cmp = normalizePathForCompare(file.path)
      const existing = fileEntries.get(cmp)
      if (existing) {
        for (const s of item.sources) existing.sources.add(s)
      } else {
        fileEntries.set(cmp, {
          file,
          sources: new Set(item.sources),
          verifiedRealDirs: item.walked.verifiedRealDirs,
        })
      }
    }
  }

  // Add direct SQLite files (from OPENCODE_DB / PI_DESKTOP_DB / default file paths).
  if (directSqliteFiles.size > 0) {
    const { lstat } = await import('node:fs/promises')
    await Promise.all(
      [...directSqliteFiles.values()].map(async ({ path: dbPath, sources }) => {
        const cmp = normalizePathForCompare(dbPath)
        const existing = fileEntries.get(cmp)
        if (existing) {
          for (const s of sources) existing.sources.add(s)
          return
        }
        try {
          const lst = await lstat(dbPath, { bigint: true })
          if (lst.isSymbolicLink() || !lst.isFile()) return
          fileEntries.set(cmp, {
            file: {
              path: dbPath,
              rootDir: dirname(dbPath),
              name: basename(dbPath),
              size: Number(lst.size),
              mtimeMs: Number(lst.mtimeMs),
              mtimeNs: lst.mtimeNs,
              dev: lst.dev,
              ino: lst.ino,
            },
            sources: new Set(sources),
            verifiedRealDirs: new Set([dirname(dbPath)]),
          })
        } catch {
          // Ignore missing/unreadable direct DB files
        }
      }),
    )
  }

  const activeDshRoot = request.customDir
    ? undefined
    : await canonicalComparePath(join(request.dshHome, 'sessions'))

  const allFiles = [...fileEntries.values()]
  const totalFiles = allFiles.length
  let scannedFiles = 0
  let cacheHits = 0

  emitProgress('parsing', 0, 0, 0, totalFiles, true)

  const codexRollouts: CodexRolloutSummary[] = []
  const claudeBuckets = new Map<
    string,
    {
      cwd?: string
      title?: string
      createdAt: number
      updatedAt: number
      messageCount: number
      firstUserText?: string
      firstUserTimestamp?: number
      sourcePaths: Set<string>
      sourceFiles: SourceFileMeta[]
      headSignatures: string[]
      rootDir?: string
    }
  >()
  const piFiles: Array<{ readonly summary: PiTreeSummary; readonly sources: ReadonlySet<ImportSourceId> }> = []
  const dshBySessionId = new Map<string, DshSummaryEntry>()
  const sqliteDescriptors: ScannedSessionDescriptor[] = []

  const processOneFile = async (
    entry: {
      readonly file: SharedWalkedFile
      readonly sources: Set<ImportSourceId>
      readonly verifiedRealDirs: Set<string>
    },
  ): Promise<void> => {
    if (checkAborted()) return
    const { file, sources, verifiedRealDirs } = entry

    // Skip canonical live DSH session logs before opening or decompressing.
    const isLiveDshCanonical =
      Boolean(activeDshRoot)
      && normalizePathForCompare(file.path).startsWith(`${activeDshRoot!}/`)
      && /^session\.v4\.jsonl(?:\.zstd)?$/.test(file.name)
      && activeSessionIdSet.has(basename(dirname(file.path)))

    const effectiveSources = isLiveDshCanonical
      ? new Set([...sources].filter((s) => s !== 'dsh'))
      : sources
    if (effectiveSources.size === 0) {
      scannedFiles += 1
      return
    }

    const identity: FileIdentityKey = {
      size: file.size,
      mtimeNs: file.mtimeNs,
      dev: file.dev,
      ino: file.ino,
    }

    // Check LRU summary cache BEFORE opening the file!
    // Include interested format category in cache key? No — cache stores parsed outcome across all detected formats,
    // except if a narrower source subset ran earlier and a new source was enabled later we re-parse if needed.
    // Using a single cache entry per file that parses all relevant formats for that file extension guarantees
    // cache hits even across source filter toggles!
    const isDb = isSqliteName(file.name)
    const neededMask = computeSourceMask(effectiveSources)
    const cached = runtime.cache.get(file.path, identity, SUMMARY_CACHE_PARSER_VERSION)
    let outcome: CachedFileParseOutcome | undefined

    if (cached && (cached.payload.coveredMask & neededMask) === neededMask) {
      cacheHits += 1
      outcome = cached.payload
      if (cached.warnings.length > 0) {
        for (const w of cached.warnings) {
          if (effectiveSources.has(w.source)) warnings.push(w)
        }
      }
    } else {
      const fileWarnings: ScanWarning[] = []
      try {
        if (isDb) {
          const valid = await isValidSqliteFile(file.path, request.maxFileBytes * 8, request.customDir)
          if (valid) {
            const sourceFileMeta: SourceFileMeta = { path: file.path, size: file.size, mtimeMs: file.mtimeMs }
            const opencodeList = effectiveSources.has('opencode')
              ? await scanOpenCodeDbSummaries(file.path, { warnings: fileWarnings, signal: runtime.signal, sourceFileMeta })
              : []
            const piDesktopList = effectiveSources.has('pi-desktop')
              ? await scanPiDesktopDbSummaries(file.path, { warnings: fileWarnings, signal: runtime.signal, sourceFileMeta })
              : []
            outcome = {
              coveredMask: neededMask,
              ...(opencodeList.length > 0 ? { opencode: opencodeList } : {}),
              ...(piDesktopList.length > 0 ? { piDesktop: piDesktopList } : {}),
            }
          } else {
            outcome = { coveredMask: neededMask }
          }
        } else if (file.name.endsWith('.jsonl.zstd')) {
          if (!effectiveSources.has('dsh')) {
            outcome = { coveredMask: neededMask }
          } else {
            const readRes = await readFileWindowedBounded(file.path, {
              maxBytes: request.maxFileBytes,
              fullReadThresholdBytes: request.maxFileBytes,
              allowedRoot: file.rootDir,
              verifiedRealRoot: file.rootDir,
              verifiedRealDirs,
              preStat: { dev: file.dev, ino: file.ino, size: BigInt(file.size) },
            })
            if (readRes.mode === 'full') {
              const plain = decompressZstdBounded(readRes.buffer, request.maxFileBytes)
              const sig = computeContentSignature(readRes.buffer)
              outcome = parseFullJsonlToOutcome(file, plain.toString('utf8'), sig, new Set(['dsh']), fileWarnings)
            } else {
              outcome = { coveredMask: neededMask }
            }
          }
        } else {
          // Regular `.jsonl` file: single open, windowed if > 128 KiB, full if <= 128 KiB.
          const counters: StreamLineCounters = {
            nonEmptyLines: 0,
            codexMessageLines: 0,
            claudeMessageLines: 0,
            piMessageLines: 0,
            dshMessageLines: 0,
            carry: '',
          }
          const readRes = await readFileWindowedBounded(file.path, {
            maxBytes: request.maxFileBytes,
            fullReadThresholdBytes: DEFAULT_FULL_READ_THRESHOLD_BYTES,
            headBytes: DEFAULT_WINDOW_HEAD_BYTES,
            tailBytes: DEFAULT_WINDOW_TAIL_BYTES,
            allowedRoot: file.rootDir,
            verifiedRealRoot: file.rootDir,
            verifiedRealDirs,
            preStat: { dev: file.dev, ino: file.ino, size: BigInt(file.size) },
            onStreamChunk: (chunk) => feedStreamChunk(counters, chunk),
          })

          if (readRes.mode === 'full') {
            const plain = isZstdBuffer(readRes.buffer)
              ? decompressZstdBounded(readRes.buffer, request.maxFileBytes)
              : readRes.buffer
            const sig = computeContentSignature(readRes.buffer)
            outcome = parseFullJsonlToOutcome(file, plain.toString('utf8'), sig, effectiveSources, fileWarnings)
          } else {
            flushStreamCarry(counters)
            const sig = computeWindowedSignature(readRes.head, readRes.tail, readRes.size)
            outcome = parseWindowedJsonlToOutcome(file, readRes.head, readRes.tail, counters, sig, effectiveSources)
          }
        }
        // Only cache when not aborted mid-parse
        if (!checkAborted() && outcome !== undefined) {
          runtime.cache.set(file.path, identity, outcome, fileWarnings, SUMMARY_CACHE_PARSER_VERSION)
        }
        for (const w of fileWarnings) {
          if (effectiveSources.has(w.source)) warnings.push(w)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const errSource: ImportSourceId = file.name.startsWith('rollout-') && effectiveSources.has('codex')
          ? 'codex'
          : (file.name.endsWith('.zstd') && effectiveSources.has('dsh')
            ? 'dsh'
            : ([...effectiveSources][0] ?? 'codex'))
        warnings.push({ source: errSource, path: file.path, message: msg })
        outcome = undefined
      }
    }

    scannedFiles += 1
    if (!outcome) return

    if (outcome.codex && effectiveSources.has('codex')) {
      codexRollouts.push(outcome.codex)
    }
    if (outcome.claude && effectiveSources.has('claude-code')) {
      for (const b of outcome.claude) {
        const existing = claudeBuckets.get(b.sessionId)
        if (!existing) {
          claudeBuckets.set(b.sessionId, {
            cwd: b.cwd,
            title: b.title,
            createdAt: b.createdAt,
            updatedAt: b.updatedAt,
            messageCount: b.messageCount,
            firstUserText: b.firstUserText,
            firstUserTimestamp: b.firstUserTimestamp,
            sourcePaths: new Set([b.filePath]),
            sourceFiles: [b.sourceFileMeta],
            headSignatures: [b.headSignature],
            rootDir: b.rootDir,
          })
        } else {
          existing.sourcePaths.add(b.filePath)
          existing.sourceFiles.push(b.sourceFileMeta)
          existing.headSignatures.push(b.headSignature)
          if (!existing.cwd && b.cwd) existing.cwd = b.cwd
          if (!existing.title && b.title) existing.title = b.title
          existing.createdAt = Math.min(existing.createdAt, b.createdAt)
          existing.updatedAt = Math.max(existing.updatedAt, b.updatedAt)
          existing.messageCount += b.messageCount
          if (
            b.firstUserText
            && (existing.firstUserTimestamp === undefined
              || (b.firstUserTimestamp !== undefined && b.firstUserTimestamp < existing.firstUserTimestamp))
          ) {
            existing.firstUserText = b.firstUserText
            existing.firstUserTimestamp = b.firstUserTimestamp
          }
        }
      }
    }
    if (outcome.piTree && (effectiveSources.has('pi') || effectiveSources.has('omp'))) {
      piFiles.push({ summary: outcome.piTree, sources: effectiveSources })
    }
    if (outcome.dsh && effectiveSources.has('dsh')) {
      const sid = outcome.dsh.descriptor.sourceSessionId
      const prev = dshBySessionId.get(sid)
      if (!prev || outcome.dsh.version >= prev.version) {
        dshBySessionId.set(sid, outcome.dsh)
      }
    }
    if (outcome.opencode && effectiveSources.has('opencode')) {
      sqliteDescriptors.push(...outcome.opencode)
    }
    if (outcome.piDesktop && effectiveSources.has('pi-desktop')) {
      sqliteDescriptors.push(...outcome.piDesktop)
    }
  }

  // Process JSONL and SQLite files in bounded concurrent batches (keeps I/O pipelined and peak RSS flat).
  const PROCESS_CONCURRENCY = 16
  for (let i = 0; i < allFiles.length; i += PROCESS_CONCURRENCY) {
    if (checkAborted()) {
      emitProgress('cancelled', scannedFiles, 0, cacheHits, totalFiles, true)
      return { descriptors: [], warnings, discoveredRoots, truncated, cacheHits, scannedFiles }
    }
    const batch = allFiles.slice(i, i + PROCESS_CONCURRENCY)
    await Promise.all(batch.map((entry) => processOneFile(entry)))
    if (runtime.yieldToEventLoop && (i & 31) === 0) {
      await new Promise<void>((res) => setImmediate(res))
    }
    emitProgress(
      'parsing',
      scannedFiles,
      codexRollouts.length + claudeBuckets.size + piFiles.length + dshBySessionId.size + sqliteDescriptors.length,
      cacheHits,
      totalFiles,
    )
  }

  // Phase 3: Assemble lightweight session descriptors across all sources.
  const rawDescriptors: ScannedSessionDescriptor[] = []

  // 3a. Codex genealogy merge
  if (codexRollouts.length > 0) {
    const byId = new Map<string, CodexRolloutSummary>()
    for (const r of codexRollouts) byId.set(r.id, r)
    const grouped = new Map<string, CodexRolloutSummary[]>()
    for (const r of codexRollouts) {
      const rootId = resolveCodexSummaryRoot(r, byId)
      const list = grouped.get(rootId) ?? []
      list.push(r)
      grouped.set(rootId, list)
    }
    for (const [rootId, group] of grouped.entries()) {
      group.sort((a, b) => {
        if (a.id === rootId && b.id !== rootId) return -1
        if (b.id === rootId && a.id !== rootId) return 1
        return a.createdAt - b.createdAt || a.filePath.localeCompare(b.filePath)
      })
      let cwd: string | undefined
      let title: string | undefined
      let createdAt = Number.POSITIVE_INFINITY
      let updatedAt = 0
      let messageCount = 0
      let firstUserText: string | undefined
      let firstUserTimestamp: number | undefined
      const sourcePaths: string[] = []
      const sourceFiles: SourceFileMeta[] = []
      const sigs: string[] = []

      for (const r of group) {
        if (!cwd && r.cwd) cwd = r.cwd
        if (!title && r.title) title = r.title
        createdAt = Math.min(createdAt, r.createdAt)
        updatedAt = Math.max(updatedAt, r.updatedAt)
        messageCount += r.messageCount
        if (!firstUserText && r.firstUserText) {
          firstUserText = r.firstUserText
          firstUserTimestamp = r.firstUserTimestamp
        }
        sourcePaths.push(r.filePath)
        sourceFiles.push(r.sourceFileMeta)
        sigs.push(r.headSignature)
      }

      if (messageCount === 0) continue
      const firstUserMsgs: NormalizedMessage[] = firstUserText
        ? [{ role: 'user', content: firstUserText, timestamp: firstUserTimestamp ?? createdAt }]
        : []
      const headSignature = sigs.length === 1
        ? sigs[0]!
        : createHash('sha256').update(sigs.join('|')).digest('hex')

      rawDescriptors.push({
        source: 'codex',
        sourceSessionId: rootId,
        title: deriveTitle(title, firstUserMsgs, rootId),
        ...(cwd ? { cwd } : {}),
        createdAt,
        updatedAt,
        messageCount,
        ...(firstUserText ? { firstUserText, firstUserTimestamp } : {}),
        sourcePaths,
        headSignature,
        sourceFiles,
        rootDir: group[0]!.rootDir,
        metadata: { mergedRolloutCount: group.length },
      })
    }
  }

  // 3b. Claude Code multi-file merge + first-message window deduplication
  if (claudeBuckets.size > 0) {
    const claudeDescs: ScannedSessionDescriptor[] = []
    for (const [sessionId, bucket] of claudeBuckets.entries()) {
      if (bucket.messageCount === 0) continue
      const firstUserMsgs: NormalizedMessage[] = bucket.firstUserText
        ? [{ role: 'user', content: bucket.firstUserText, timestamp: bucket.firstUserTimestamp ?? bucket.createdAt }]
        : []
      const headSignature = bucket.headSignatures.length === 1
        ? bucket.headSignatures[0]!
        : createHash('sha256').update(bucket.headSignatures.sort().join('|')).digest('hex')
      claudeDescs.push({
        source: 'claude-code',
        sourceSessionId: sessionId,
        title: deriveTitle(bucket.title, firstUserMsgs, sessionId),
        ...(bucket.cwd ? { cwd: bucket.cwd } : {}),
        createdAt: bucket.createdAt,
        updatedAt: bucket.updatedAt,
        messageCount: bucket.messageCount,
        ...(bucket.firstUserText ? { firstUserText: bucket.firstUserText, firstUserTimestamp: bucket.firstUserTimestamp } : {}),
        sourcePaths: [...bucket.sourcePaths].sort(),
        headSignature,
        sourceFiles: bucket.sourceFiles,
        ...(bucket.rootDir ? { rootDir: bucket.rootDir } : {}),
      })
    }
    rawDescriptors.push(...deduplicateClaudeDescriptorsByFirstMessage(claudeDescs))
  }

  // 3c. Pi & OMP disambiguation (`.omp` path belongs to `omp`, others to `pi` when both enabled)
  for (const { summary, sources } of piFiles) {
    const isOmpPath = /(?:^|[/\\])\.omp(?:[/\\]|$)/i.test(summary.filePath)
    let chosen: 'pi' | 'omp'
    if (sources.has('pi') && sources.has('omp')) {
      chosen = isOmpPath ? 'omp' : 'pi'
    } else if (sources.has('omp')) {
      chosen = 'omp'
    } else {
      chosen = 'pi'
    }
    rawDescriptors.push({
      source: chosen,
      sourceSessionId: summary.sessionId,
      title: summary.title,
      ...(summary.cwd ? { cwd: summary.cwd } : {}),
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messageCount: summary.messageCount,
      ...(summary.firstUserText ? { firstUserText: summary.firstUserText, firstUserTimestamp: summary.firstUserTimestamp } : {}),
      sourcePaths: [summary.filePath],
      headSignature: summary.headSignature,
      sourceFiles: [summary.sourceFileMeta],
      rootDir: summary.rootDir,
      metadata: chosen === 'omp'
        ? { formatVersion: summary.formatVersion, providerFlavor: 'omp' }
        : { formatVersion: summary.formatVersion },
    })
  }

  // 3d. DSH + SQLite descriptors
  for (const entry of dshBySessionId.values()) {
    rawDescriptors.push(entry.descriptor)
  }
  rawDescriptors.push(...sqliteDescriptors)

  // Phase 4: Workspace matching (off-main-thread when running inside Worker!).
  emitProgress('matching', scannedFiles, rawDescriptors.length, cacheHits, totalFiles, true)
  const match = createWorkspaceMatcher(request.existingWorkspaces)
  const descriptors: ScannedSessionDescriptor[] = new Array(rawDescriptors.length)
  for (let i = 0; i < rawDescriptors.length; i += 1) {
    const d = rawDescriptors[i]!
    const workspace = match(d.cwd)
    descriptors[i] = { ...d, workspace }
    if (runtime.yieldToEventLoop && (i & 63) === 63) {
      await new Promise<void>((res) => setImmediate(res))
    }
  }

  emitProgress('done', scannedFiles, descriptors.length, cacheHits, totalFiles, true)
  return {
    descriptors,
    warnings,
    discoveredRoots,
    truncated,
    cacheHits,
    scannedFiles,
  }
}

/**
 * Phase-2 On-Demand Full-Session Loader for a single descriptor (JSONL/Zstd/SQLite).
 * Reads ONLY the files belonging to `descriptor` with full security bounds and returns
 * a complete `DiscoveredSession` ready for SHA-256 verification and v4 persistence.
 */
export async function loadFullSessionForDescriptor(
  descriptor: ScannedSessionDescriptor,
  maxFileBytes: number = DEFAULT_MAX_FILE_BYTES,
): Promise<DiscoveredSession | undefined> {
  if (descriptor.fullSession) return descriptor.fullSession

  if (descriptor.source === 'opencode') {
    const dbPath = descriptor.sourcePaths[0]
    if (!dbPath) return undefined
    const loaded = await loadOpenCodeSessions(dbPath, { sessionIds: [descriptor.sourceSessionId] })
    return loaded.find((s) => s.sourceSessionId === descriptor.sourceSessionId)
  }

  if (descriptor.source === 'pi-desktop') {
    const dbPath = descriptor.sourcePaths[0]
    if (!dbPath) return undefined
    const loaded = await loadPiDesktopSessions(dbPath, { sessionIds: [descriptor.sourceSessionId] })
    return loaded.find((s) => s.sourceSessionId === descriptor.sourceSessionId)
  }

  if (descriptor.source === 'codex') {
    const rollouts: CodexRollout[] = []
    for (const filePath of descriptor.sourcePaths) {
      const raw = await readFileBounded(filePath, maxFileBytes, descriptor.rootDir)
      const { records } = parseJsonlRecords(raw.toString('utf8'))
      const parsed = parseCodexRollout(records, filePath)
      if (parsed) rollouts.push(parsed)
    }
    const merged = mergeCodexRollouts(rollouts)
    return merged.find((s) => s.sourceSessionId === descriptor.sourceSessionId) ?? merged[0]
  }

  if (descriptor.source === 'claude-code') {
    const allMessages: NormalizedMessage[] = []
    let cwd: string | undefined = descriptor.cwd
    let title: string | undefined
    for (const filePath of descriptor.sourcePaths) {
      const raw = await readFileBounded(filePath, maxFileBytes, descriptor.rootDir)
      const { records } = parseJsonlRecords(raw.toString('utf8'))
      const parsed = parseClaudeRecords(records, filePath)
      for (const b of parsed) {
        if (b.sessionId !== descriptor.sourceSessionId) continue
        if (!cwd && b.cwd) cwd = b.cwd
        if (!title && b.title) title = b.title
        allMessages.push(...b.messages)
      }
    }
    if (allMessages.length === 0) return undefined
    allMessages.sort((a, b) => a.timestamp - b.timestamp)
    const fallbackCwd = cwd ?? (descriptor.sourcePaths[0] ? decodeClaudeProjectDir(basename(dirname(descriptor.sourcePaths[0]!))) : undefined)
    return {
      source: 'claude-code',
      sourceSessionId: descriptor.sourceSessionId,
      title: deriveTitle(title, allMessages, descriptor.sourceSessionId),
      ...(fallbackCwd ? { cwd: fallbackCwd } : {}),
      createdAt: allMessages[0]!.timestamp,
      updatedAt: allMessages[allMessages.length - 1]!.timestamp,
      sourcePaths: descriptor.sourcePaths,
      messages: allMessages,
    }
  }

  if (descriptor.source === 'pi' || descriptor.source === 'omp') {
    const filePath = descriptor.sourcePaths[0]
    if (!filePath) return undefined
    const raw = await readFileBounded(filePath, maxFileBytes, descriptor.rootDir)
    const { records } = parseJsonlRecords(raw.toString('utf8'))
    const { header, chain } = tracePiMainChain(records)
    const messages = parsePiMessages(chain)
    if (messages.length === 0) return undefined
    const parentFolder = basename(dirname(filePath))
    const cwd = extractCwdFromPiRecords(header, records) ?? decodePiDirName(parentFolder)
    const sourceSessionId = (typeof header?.id === 'string' && header.id.length > 0)
      ? header.id
      : basename(filePath, '.jsonl')
    const createdAt = normalizeTimestamp(header?.timestamp ?? header?.createdAt, messages[0]!.timestamp)
    const updatedAt = messages[messages.length - 1]!.timestamp
    const title = deriveTitle(header?.title ?? header?.name, messages, sourceSessionId)
    return {
      source: descriptor.source,
      sourceSessionId,
      title,
      ...(cwd ? { cwd } : {}),
      createdAt,
      updatedAt,
      sourcePaths: [filePath],
      messages,
      metadata: descriptor.source === 'omp'
        ? { formatVersion: header?.version ?? 1, providerFlavor: 'omp' }
        : { formatVersion: header?.version ?? 1 },
    }
  }

  if (descriptor.source === 'dsh') {
    const filePath = descriptor.sourcePaths[0]
    if (!filePath) return undefined
    const raw = await readFileBounded(filePath, maxFileBytes, descriptor.rootDir)
    const plain = (filePath.endsWith('.zstd') || isZstdBuffer(raw))
      ? decompressZstdBounded(raw, maxFileBytes)
      : raw
    const { records } = parseJsonlRecords(plain.toString('utf8'))
    return parseDshLogRecords(records, filePath)
  }

  return undefined
}

/**
 * Batch-load SQLite sessions grouped by `(source, dbPath)` in chunks to avoid
 * reopening SQLite databases per session during bulk imports, while keeping
 * non-SQLite JSONL sessions loaded lazily one-by-one.
 */
export async function loadSqliteBatchMap(
  descriptors: readonly ScannedSessionDescriptor[],
  chunkSize: number = 50,
): Promise<Map<string, DiscoveredSession>> {
  const result = new Map<string, DiscoveredSession>()
  const byDb = new Map<string, { readonly source: 'opencode' | 'pi-desktop'; readonly dbPath: string; readonly ids: string[] }>()
  for (const d of descriptors) {
    if (d.fullSession) continue
    if (d.source !== 'opencode' && d.source !== 'pi-desktop') continue
    const dbPath = d.sourcePaths[0]
    if (!dbPath) continue
    const k = `${d.source}:${dbPath}`
    const group = byDb.get(k) ?? { source: d.source, dbPath, ids: [] }
    group.ids.push(d.sourceSessionId)
    byDb.set(k, group)
  }
  for (const { source, dbPath, ids } of byDb.values()) {
    for (let i = 0; i < ids.length; i += chunkSize) {
      const slice = ids.slice(i, i + chunkSize)
      const loaded = source === 'opencode'
        ? await loadOpenCodeSessions(dbPath, { sessionIds: slice })
        : await loadPiDesktopSessions(dbPath, { sessionIds: slice })
      for (const s of loaded) {
        result.set(`${s.source}:${s.sourceSessionId}`, s)
      }
    }
  }
  return result
}

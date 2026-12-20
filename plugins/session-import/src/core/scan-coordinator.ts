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
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  classifySession,
  classifySessionSummary,
  makeDedupKey,
} from './dedup.ts'
import { dedupExistingRealDirs } from './discovery.ts'
import {
  DEFAULT_FULL_READ_THRESHOLD_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  assertNoSymlinkComponents,
  decompressZstdBounded,
  normalizeUserPath,
  readFileBounded,
  readFileWindowedBounded,
  SecurityError,
  statSqliteSidecarSignature,
  verifySqliteFileForRead,
  walkDirectoryTreeShared,
  type ExpectedFileIdentity,
  type SharedWalkedFile,
} from './security.ts'
import {
  SUMMARY_CACHE_PARSER_VERSION,
  SummaryLruCache,
  type FileIdentityKey,
} from './summary-cache.ts'
import type {
  DedupIndexFile,
  DiscoveredSession,
  ImportSourceId,
  NormalizedMessage,
  PrecomputedSessionClassification,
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
  forEachOpenCodeSessionBatch,
  loadOpenCodeSessions,
  resolveOpenCodeRoots,
  scanOpenCodeDbSummaries,
} from '../providers/opencode.ts'
import {
  forEachPiDesktopSessionBatch,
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
  readonly customDirAlreadyVerified?: boolean
  readonly extraRootsBySource: Readonly<Partial<Record<ImportSourceId, readonly string[]>>>
  readonly sharedExtraRoots: readonly string[]
  readonly activeSessionIds: readonly string[]
  readonly dedupIndex?: DedupIndexFile
  readonly maxFileBytes: number
  readonly walkMaxFiles?: number
  readonly walkDeadlineMs?: number
  readonly networkProbeTimeoutMs?: number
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

function buildSourceFileMeta(file: SharedWalkedFile, sidecarSignature?: string): SourceFileMeta {
  return {
    path: file.path,
    size: file.size,
    mtimeMs: file.mtimeMs,
    mtimeNs: file.mtimeNs.toString(),
    ctimeNs: file.ctimeNs.toString(),
    dev: file.dev.toString(),
    ino: file.ino.toString(),
    authorizedRoot: file.authorizedRoot,
    ...(sidecarSignature !== undefined ? { sidecarSignature } : {}),
  }
}

const STREAM_NORMAL_LINE_MAX_BYTES = 128 * 1024 // 128 KiB
const STREAM_LONG_LINE_PREFIX_BYTES = 16 * 1024 // 16 KiB
const STREAM_HEAD_SAMPLE_LIMIT = 40
const STREAM_TAIL_SAMPLE_LIMIT = 12

interface StreamingJsonlState {
  readonly fileHash: ReturnType<typeof createHash>
  readonly headRecords: Record<string, unknown>[]
  readonly tailRecords: Record<string, unknown>[]
  readonly oversizedPrefixes: string[]
  nonEmptyLines: number
  badLines: number
  sawOversizedLine: boolean
  codexMessageLines: number
  claudeMessageLines: number
  piMessageLines: number
  dshMessageLines: number
  // Per-format incremental metadata captured across ALL normal lines (never dropped in the middle)
  codexId?: string
  codexParentId?: string
  codexRootHint?: string
  codexCwd?: string
  codexTitle?: string
  codexCreatedAt?: number
  codexUpdatedAt: number
  codexFirstUser?: { readonly text: string; readonly timestamp: number }
  codexSawMeta: boolean
  claudeSessionIds: Set<string>
  // Current line buffer assembly state (byte-exact newline splitting so UTF-8 multi-byte chars never split)
  lineChunks: Buffer[]
  lineBytes: number
  lineOverflowed: boolean
  longPrefixChunks: Buffer[]
  longPrefixBytes: number
}

function createStreamingJsonlState(): StreamingJsonlState {
  return {
    fileHash: createHash('sha256'),
    headRecords: [],
    tailRecords: [],
    oversizedPrefixes: [],
    nonEmptyLines: 0,
    badLines: 0,
    sawOversizedLine: false,
    codexMessageLines: 0,
    claudeMessageLines: 0,
    piMessageLines: 0,
    dshMessageLines: 0,
    codexUpdatedAt: 0,
    codexSawMeta: false,
    claudeSessionIds: new Set<string>(),
    lineChunks: [],
    lineBytes: 0,
    lineOverflowed: false,
    longPrefixChunks: [],
    longPrefixBytes: 0,
  }
}

function recordStreamedLine(state: StreamingJsonlState, rawLine: Buffer, overflowed: boolean): void {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  if (overflowed) {
    state.nonEmptyLines += 1
    state.sawOversizedLine = true
    const prefix = decoder.decode(rawLine).trim()
    if (prefix.length > 0 && state.oversizedPrefixes.length < 16) {
      state.oversizedPrefixes.push(prefix)
    }
    return
  }

  const trimmed = decoder.decode(rawLine).trim()
  if (trimmed.length === 0) return
  state.nonEmptyLines += 1

  let rec: Record<string, unknown>
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      state.badLines += 1
      return
    }
    rec = parsed as Record<string, unknown>
  } catch {
    state.badLines += 1
    return
  }

  if (state.headRecords.length < STREAM_HEAD_SAMPLE_LIMIT) {
    state.headRecords.push(rec)
  }
  state.tailRecords.push(rec)
  if (state.tailRecords.length > STREAM_TAIL_SAMPLE_LIMIT) {
    state.tailRecords.shift()
  }

  const recType = typeof rec.type === 'string' ? rec.type : ''
  const payload = (rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload))
    ? (rec.payload as Record<string, unknown>)
    : rec

  // Codex incremental metadata & exact message counting on normal lines
  if (recType === 'session_meta') {
    state.codexSawMeta = true
    if (typeof payload.id === 'string' && payload.id.length > 0) state.codexId = payload.id
    const parentRaw = payload.parent_id ?? payload.parentSessionId ?? payload.forked_from ?? payload.forked_from_id
    if (typeof parentRaw === 'string' && parentRaw.length > 0) state.codexParentId = parentRaw
    const rootRaw = payload.root_id ?? payload.rootSessionId ?? payload.genealogy_root
    if (typeof rootRaw === 'string' && rootRaw.length > 0) state.codexRootHint = rootRaw
    if (typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) state.codexCwd = payload.cwd.trim()
    if (typeof payload.title === 'string' && payload.title.length > 0) state.codexTitle = payload.title
    const ts = normalizeTimestamp(payload.timestamp ?? rec.timestamp, Date.now())
    if (state.codexCreatedAt === undefined || ts < state.codexCreatedAt) state.codexCreatedAt = ts
  } else if (recType === 'turn_context') {
    const ctxCwd = payload.cwd ?? rec.cwd
    if (!state.codexCwd && typeof ctxCwd === 'string' && ctxCwd.trim().length > 0) {
      state.codexCwd = ctxCwd.trim()
    }
  } else if (recType === 'event_msg') {
    const evType = typeof payload.type === 'string' ? payload.type : ''
    if (evType === 'user_message' || evType === 'agent_message') {
      const text = String(payload.message ?? payload.text ?? '').trim()
      if (text.length > 0) {
        const ts = normalizeTimestamp(rec.timestamp ?? payload.timestamp, state.codexCreatedAt ?? Date.now())
        state.codexMessageLines += 1
        if (state.codexCreatedAt === undefined) state.codexCreatedAt = ts
        if (ts > state.codexUpdatedAt) state.codexUpdatedAt = ts
        if (evType === 'user_message' && !state.codexFirstUser) {
          state.codexFirstUser = { text: text.slice(0, 256), timestamp: ts }
        }
      }
    }
  } else if (recType === 'response_item') {
    const itemType = typeof payload.type === 'string' ? payload.type : ''
    if (itemType === 'message' || itemType === 'function_call' || itemType === 'function_call_output') {
      const parsedSingle = parseCodexRollout([rec], 'stream.jsonl')
      if (parsedSingle && parsedSingle.messages.length > 0) {
        state.codexMessageLines += parsedSingle.messages.length
        for (const m of parsedSingle.messages) {
          if (state.codexCreatedAt === undefined) state.codexCreatedAt = m.timestamp
          if (m.timestamp > state.codexUpdatedAt) state.codexUpdatedAt = m.timestamp
          if (m.role === 'user' && m.content.trim().length > 0 && !state.codexFirstUser) {
            state.codexFirstUser = { text: m.content.trim().slice(0, 256), timestamp: m.timestamp }
          }
        }
      }
    }
  }

  // Claude Code counting & multi-session detection
  if (typeof rec.sessionId === 'string' && rec.sessionId.length > 0) {
    state.claudeSessionIds.add(rec.sessionId)
  }
  if (
    rec.isSidechain !== true
    && rec.isMeta !== true
    && (recType === 'user' || recType === 'assistant' || recType === 'system')
  ) {
    state.claudeMessageLines += 1
  }

  // Pi / OMP counting
  if (
    recType === 'message'
    || rec.role === 'user'
    || rec.role === 'assistant'
    || rec.role === 'toolResult'
    || rec.role === 'tool_result'
    || recType === 'tool_result'
  ) {
    state.piMessageLines += 1
  }

  // DSH event counting
  if (
    recType === 'user/message'
    || recType === 'assistant/message'
    || recType === 'system/message'
    || recType === 'tool/result'
  ) {
    state.dshMessageLines += 1
  }
}

function appendBytesToCurrentLine(state: StreamingJsonlState, slice: Buffer): void {
  if (slice.length === 0) return
  if (state.lineOverflowed) {
    if (state.longPrefixBytes < STREAM_LONG_LINE_PREFIX_BYTES) {
      const remain = STREAM_LONG_LINE_PREFIX_BYTES - state.longPrefixBytes
      const take = slice.length <= remain ? slice : slice.subarray(0, remain)
      state.longPrefixChunks.push(Buffer.from(take))
      state.longPrefixBytes += take.length
    }
    return
  }

  const nextBytes = state.lineBytes + slice.length
  if (nextBytes > STREAM_NORMAL_LINE_MAX_BYTES) {
    // Transition this line into oversized mode while preserving the leading 16 KiB prefix
    // (never truncating away the leading type/metadata fields!).
    state.lineOverflowed = true
    const combined = state.lineChunks.length > 0
      ? Buffer.concat([...state.lineChunks, slice], Math.min(nextBytes, STREAM_LONG_LINE_PREFIX_BYTES))
      : Buffer.from(slice.subarray(0, Math.min(slice.length, STREAM_LONG_LINE_PREFIX_BYTES)))
    state.lineChunks = []
    state.lineBytes = 0
    state.longPrefixChunks = combined.length > 0 ? [combined] : []
    state.longPrefixBytes = combined.length
    return
  }

  state.lineChunks.push(Buffer.from(slice))
  state.lineBytes = nextBytes
}

function finishCurrentLine(state: StreamingJsonlState): void {
  if (state.lineOverflowed) {
    const prefixBuf = state.longPrefixChunks.length === 1
      ? state.longPrefixChunks[0]!
      : Buffer.concat(state.longPrefixChunks, state.longPrefixBytes)
    state.longPrefixChunks = []
    state.longPrefixBytes = 0
    state.lineOverflowed = false
    recordStreamedLine(state, prefixBuf, true)
    return
  }

  if (state.lineBytes === 0) return
  let lineBuf = state.lineChunks.length === 1
    ? state.lineChunks[0]!
    : Buffer.concat(state.lineChunks, state.lineBytes)
  state.lineChunks = []
  state.lineBytes = 0
  if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
    lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
  }
  recordStreamedLine(state, lineBuf, false)
}

function feedStreamChunk(state: StreamingJsonlState, chunk: Buffer): void {
  state.fileHash.update(chunk)
  let offset = 0
  while (offset < chunk.length) {
    const nl = chunk.indexOf(0x0a, offset)
    if (nl === -1) {
      appendBytesToCurrentLine(state, offset === 0 ? chunk : chunk.subarray(offset))
      return
    }
    if (nl > offset) {
      appendBytesToCurrentLine(state, chunk.subarray(offset, nl))
    }
    finishCurrentLine(state)
    offset = nl + 1
  }
}

function flushStreamCarry(state: StreamingJsonlState): string {
  finishCurrentLine(state)
  return state.fileHash.digest('hex')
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
  const sourceFileMeta = buildSourceFileMeta(file)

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

function parseStreamedJsonlToOutcome(
  file: SharedWalkedFile,
  streamState: StreamingJsonlState,
  headSignature: string,
  interested: ReadonlySet<ImportSourceId>,
  warnings: ScanWarning[],
): { readonly needsFullFallback: boolean; readonly outcome?: CachedFileParseOutcome } {
  // Whenever any line exceeded 128 KiB (oversized `session_meta`, giant message,
  // or oversized child record), fall back to bounded full parsing so metadata,
  // genealogy (`parentId`), and message counts are 100% exact with zero silent drops.
  if (streamState.sawOversizedLine) {
    return { needsFullFallback: true }
  }

  const headRecords = streamState.headRecords
  const tailRecords = streamState.tailRecords
  if (headRecords.length === 0 && tailRecords.length === 0) {
    return { needsFullFallback: false, outcome: { coveredMask: computeSourceMask(interested) } }
  }

  const sourceFileMeta = buildSourceFileMeta(file)
  const wantCodex = interested.has('codex') && file.name.startsWith('rollout-')
  const wantClaude = interested.has('claude-code')
  const wantPiOrOmp = interested.has('pi') || interested.has('omp')
  const wantDsh = interested.has('dsh')

  const detectedDsh = wantDsh && hasDshEvents(headRecords)
  const detectedCodex = wantCodex && (headRecords.length > 0 || streamState.codexMessageLines > 0)
  const detectedClaude = wantClaude && !detectedDsh && (hasClaudeMarkers(headRecords) || streamState.claudeSessionIds.size > 0)
  const detectedPiTree = wantPiOrOmp && !detectedDsh && hasPiTreeMarkers(headRecords)

  // Multi-session Claude files or Pi tree files with branching need full parsing
  // for exact per-session bucket counts / main-chain tracing.
  if (detectedClaude && streamState.claudeSessionIds.size > 1) {
    return { needsFullFallback: true }
  }

  if (streamState.badLines > 0) {
    const warnSource: ImportSourceId = detectedCodex
      ? 'codex'
      : (detectedDsh ? 'dsh' : (detectedClaude ? 'claude-code' : (interested.has('pi') ? 'pi' : 'omp')))
    warnings.push({
      source: warnSource,
      path: file.path,
      message: `Skipped ${streamState.badLines} malformed JSONL line(s)`,
    })
  }

  let codex: CodexRolloutSummary | undefined
  let claude: ClaudeBucketSummary[] | undefined
  let piTree: PiTreeSummary | undefined
  let dsh: DshSummaryEntry | undefined

  if (detectedCodex) {
    const headParsed = parseCodexRollout(headRecords, file.path)
    const tailParsed = parseCodexRollout(tailRecords, file.path)
    const primary = headParsed ?? tailParsed
    const id = streamState.codexId ?? primary?.id ?? basename(file.path, '.jsonl')
    const messageCount = Math.max(streamState.codexMessageLines, primary?.messages.length ?? 0)
    if (messageCount > 0) {
      const firstUser = streamState.codexFirstUser ?? (primary ? firstNonEmptyUser(primary.messages) : undefined)
      const tailLastTs = tailParsed?.messages[tailParsed.messages.length - 1]?.timestamp ?? 0
      const createdAt = streamState.codexCreatedAt ?? primary?.createdAt ?? Date.now()
      const updatedAt = Math.max(
        streamState.codexUpdatedAt,
        primary?.messages[primary.messages.length - 1]?.timestamp ?? 0,
        tailLastTs,
        createdAt,
      )
      const firstUserMsgs: NormalizedMessage[] = firstUser
        ? [{ role: 'user', content: firstUser.text, timestamp: firstUser.timestamp }]
        : (primary?.messages ?? [])
      const title = streamState.codexTitle ?? primary?.title ?? tailParsed?.title
      const derivedTitle = deriveTitle(title, firstUserMsgs, id)
      const parentId = streamState.codexParentId ?? primary?.parentId
      const rootHint = streamState.codexRootHint ?? primary?.rootHint
      const cwd = streamState.codexCwd ?? primary?.cwd ?? tailParsed?.cwd
      codex = {
        id,
        ...(parentId ? { parentId } : {}),
        ...(rootHint ? { rootHint } : {}),
        ...(cwd ? { cwd } : {}),
        title: title ?? derivedTitle,
        createdAt,
        updatedAt,
        messageCount,
        ...(firstUser ? { firstUserText: firstUser.text, firstUserTimestamp: firstUser.timestamp } : {}),
        filePath: file.path,
        headSignature,
        sourceFileMeta,
        rootDir: file.authorizedRoot,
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
      const estimatedCount = Math.max(parsed.messages.length, streamState.dshMessageLines)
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
          rootDir: file.authorizedRoot,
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
          ? Math.max(b.messages.length, streamState.claudeMessageLines)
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
          rootDir: file.authorizedRoot,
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
      const estimatedCount = Math.max(sampleMessages.length, streamState.piMessageLines)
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
        rootDir: file.authorizedRoot,
        formatVersion: header?.version ?? 1,
      }
    }
  }

  return {
    needsFullFallback: false,
    outcome: {
      coveredMask: computeSourceMask(interested),
      ...(codex ? { codex } : {}),
      ...(claude && claude.length > 0 ? { claude } : {}),
      ...(piTree ? { piTree } : {}),
      ...(dsh ? { dsh } : {}),
    },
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

  if (request.dshHome) {
    runtime.cache.bindDshHome(request.dshHome)
  }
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
  // Auto-discovery resolves under strict `allowUnc: false`; explicit user-added roots
  // (`customDir` and L3 `sharedExtraRoots` from `$DSH_HOME/import.json`) are resolved
  // separately under explicit trust-boundary rules (`allowUnc: true` + timeout + AbortSignal).
  const baseCtx: ProviderScanContext = {
    activeSessionIds: activeSessionIdSet,
    homeDir: request.homeDir,
    dshHome: request.dshHome,
    env: request.env,
    platform: request.platform,
    maxFileBytes: request.maxFileBytes,
    warnings,
    extraRootsBySource: request.extraRootsBySource,
    sharedExtraRoots: [],
    ...(request.walkMaxFiles !== undefined ? { walkMaxFiles: request.walkMaxFiles } : {}),
    ...(request.walkDeadlineMs !== undefined ? { walkDeadlineMs: request.walkDeadlineMs } : {}),
    ...(runtime.signal ? { signal: runtime.signal } : {}),
  }

  // Phase 1: Resolve roots ONCE per enabled source & deduplicate physical roots.
  const uniqueDirRoots = new Map<string, { readonly path: string; readonly sources: Set<ImportSourceId>; allowUnc: boolean }>()
  const directSqliteFiles = new Map<string, { readonly path: string; readonly sources: Set<ImportSourceId> }>()

  if (request.customDir) {
    let explicitDirs: string[]
    if (request.customDirAlreadyVerified) {
      explicitDirs = [normalizeUserPath(request.customDir, { allowUnc: true, rejectTraversal: true })]
    } else {
      explicitDirs = await dedupExistingRealDirs([request.customDir], {
        allowUnc: true,
        ...(runtime.signal ? { signal: runtime.signal } : {}),
        ...(request.networkProbeTimeoutMs !== undefined ? { timeoutMs: request.networkProbeTimeoutMs } : {}),
        onError: (rawPath, err) => {
          warnings.push({
            source: request.sources[0] ?? 'codex',
            path: rawPath,
            message: err instanceof Error ? err.message : String(err),
          })
        },
      })
    }
    for (const r of explicitDirs) {
      for (const src of request.sources) {
        recordDiscoveredRoot({ source: src, path: r, layer: 'custom' })
      }
      const cmp = normalizePathForCompare(r)
      uniqueDirRoots.set(cmp, { path: r, sources: new Set(request.sources), allowUnc: true })
    }
  } else {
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
          layer: 'default',
        })
        const cmp = normalizePathForCompare(r)
        if ((source === 'opencode' || source === 'pi-desktop') && isSqliteName(basename(r))) {
          const existing = directSqliteFiles.get(cmp)
          if (existing) existing.sources.add(source)
          else directSqliteFiles.set(cmp, { path: r, sources: new Set([source]) })
        } else {
          const existing = uniqueDirRoots.get(cmp)
          if (existing) existing.sources.add(source)
          else uniqueDirRoots.set(cmp, { path: r, sources: new Set([source]), allowUnc: false })
        }
      }
    }

    // Explicitly user-saved L3 roots (`$DSH_HOME/import.json`): allow valid UNC & mapped drives with timeout/cancel.
    if (request.sharedExtraRoots.length > 0) {
      const explicitSavedDirs = await dedupExistingRealDirs(request.sharedExtraRoots, {
        allowUnc: true,
        ...(runtime.signal ? { signal: runtime.signal } : {}),
        ...(request.networkProbeTimeoutMs !== undefined ? { timeoutMs: request.networkProbeTimeoutMs } : {}),
        onError: (rawPath, err) => {
          warnings.push({
            source: request.sources[0] ?? 'codex',
            path: rawPath,
            message: err instanceof Error ? err.message : String(err),
          })
        },
      })
      for (const r of explicitSavedDirs) {
        recordDiscoveredRoot({ source: 'all', path: r, layer: 'L3' })
        const cmp = normalizePathForCompare(r)
        const existing = uniqueDirRoots.get(cmp)
        if (existing) {
          for (const src of request.sources) existing.sources.add(src)
          existing.allowUnc = true
        } else {
          uniqueDirRoots.set(cmp, { path: r, sources: new Set(request.sources), allowUnc: true })
        }
      }
    }
  }

  if (checkAborted()) {
    emitProgress('cancelled', 0, 0, 0, undefined, true)
    return { descriptors: [], warnings, discoveredRoots, truncated: false, cacheHits: 0, scannedFiles: 0 }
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
    dirRootList.map(async ({ path: rootDir, sources, allowUnc }) => {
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
        ...(allowUnc ? { allowUnc: true } : {}),
        rootAlreadyVerified: true,
        ...(request.walkMaxFiles !== undefined ? { maxFiles: request.walkMaxFiles } : {}),
        ...(request.walkDeadlineMs !== undefined ? { deadlineMs: request.walkDeadlineMs } : {}),
        ...(request.networkProbeTimeoutMs !== undefined ? { probeTimeoutMs: request.networkProbeTimeoutMs } : {}),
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
    await Promise.all(
      [...directSqliteFiles.values()].map(async ({ path: dbPath, sources }) => {
        if (checkAborted()) return
        const cmp = normalizePathForCompare(dbPath)
        const existing = fileEntries.get(cmp)
        if (existing) {
          for (const s of sources) existing.sources.add(s)
          return
        }
        try {
          // Enforce strict auto-discovery boundary (allowUnc: false, no `..`, no ancestor/leaf symlinks)
          // BEFORE any filesystem syscall on direct SQLite candidates (B1 + B2).
          const verified = await assertNoSymlinkComponents(dbPath, {
            allowUnc: false,
            rejectTraversal: true,
            expect: 'file',
            ...(runtime.signal ? { signal: runtime.signal } : {}),
            ...(request.networkProbeTimeoutMs !== undefined ? { timeoutMs: request.networkProbeTimeoutMs } : {}),
          })
          const verifiedPath = verified.canonicalPath
          const lst = await lstat(verifiedPath, { bigint: true })
          if (lst.isSymbolicLink() || !lst.isFile()) return
          const parentReal = normalizeUserPath(await realpath(dirname(verifiedPath)), {
            allowUnc: false,
            rejectTraversal: true,
          })
          const parentLst = await lstat(parentReal, { bigint: true })
          if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) return
          const safeDbPath = join(parentReal, basename(verifiedPath))
          fileEntries.set(cmp, {
            file: {
              path: safeDbPath,
              rootDir: parentReal,
              authorizedRoot: parentReal,
              name: basename(safeDbPath),
              size: Number(lst.size),
              mtimeMs: Number(lst.mtimeMs),
              mtimeNs: lst.mtimeNs,
              ctimeNs: lst.ctimeNs,
              dev: lst.dev,
              ino: lst.ino,
              parentDev: parentLst.dev,
              parentIno: parentLst.ino,
            },
            sources: new Set(sources),
            verifiedRealDirs: new Set([parentReal]),
          })
        } catch {
          // Ignore missing/unreadable/unsafe direct DB files
        }
      }),
    )
  }

  const activeDshRoot = request.customDir || !request.dshHome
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

  const collectOutcome = (
    outcome: CachedFileParseOutcome,
    effectiveSources: ReadonlySet<ImportSourceId>,
  ): void => {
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

  // Synchronous fast-path for non-SQLite cache hits and policy rejections: avoids
  // allocating 2,000 async Promises / Promise.all rounds on warm scans while keeping
  // identical maxFileBytes + (size, mtimeNs, ctimeNs, dev, ino) verification.
  const asyncPending: Array<{
    readonly file: SharedWalkedFile
    readonly effectiveSources: Set<ImportSourceId>
    readonly verifiedRealDirs: Set<string>
    readonly isDb: boolean
    readonly effectiveMaxBytes: number
    readonly neededMask: number
  }> = []

  for (let i = 0; i < allFiles.length; i += 1) {
    if (checkAborted()) {
      emitProgress('cancelled', scannedFiles, 0, cacheHits, totalFiles, true)
      return { descriptors: [], warnings, discoveredRoots, truncated, cacheHits, scannedFiles }
    }
    const { file, sources, verifiedRealDirs } = allFiles[i]!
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
      continue
    }

    const isDb = isSqliteName(file.name)
    const effectiveMaxBytes = isDb ? request.maxFileBytes * 8 : request.maxFileBytes

    // Policy check BEFORE consulting summary cache (I3): lowering `maxFileBytes`
    // must immediately reject oversized files instead of hitting stale cached entries.
    if (file.size > effectiveMaxBytes) {
      const errSource: ImportSourceId = isDb
        ? (effectiveSources.has('opencode') ? 'opencode' : 'pi-desktop')
        : (file.name.startsWith('rollout-') && effectiveSources.has('codex')
          ? 'codex'
          : (file.name.endsWith('.zstd') && effectiveSources.has('dsh')
            ? 'dsh'
            : ([...effectiveSources][0] ?? 'codex')))
      warnings.push({
        source: errSource,
        path: file.path,
        message: `File exceeds safety size limit (${file.size} > ${effectiveMaxBytes} bytes): ${file.path}`,
      })
      scannedFiles += 1
      continue
    }

    const neededMask = computeSourceMask(effectiveSources)
    if (!isDb) {
      const identity: FileIdentityKey = {
        size: file.size,
        mtimeNs: file.mtimeNs,
        ctimeNs: file.ctimeNs,
        dev: file.dev,
        ino: file.ino,
      }
      const cached = runtime.cache.get(file.path, identity, SUMMARY_CACHE_PARSER_VERSION)
      if (cached && (cached.payload.coveredMask & neededMask) === neededMask) {
        cacheHits += 1
        if (cached.warnings.length > 0) {
          for (const w of cached.warnings) {
            if (effectiveSources.has(w.source)) warnings.push(w)
          }
        }
        scannedFiles += 1
        collectOutcome(cached.payload, effectiveSources)
        continue
      }
    }

    asyncPending.push({ file, effectiveSources, verifiedRealDirs, isDb, effectiveMaxBytes, neededMask })
  }

  const processOneFile = async (
    entry: {
      readonly file: SharedWalkedFile
      readonly effectiveSources: Set<ImportSourceId>
      readonly verifiedRealDirs: Set<string>
      readonly isDb: boolean
      readonly effectiveMaxBytes: number
      readonly neededMask: number
    },
  ): Promise<void> => {
    if (checkAborted()) return
    const { file, effectiveSources, verifiedRealDirs, isDb, effectiveMaxBytes, neededMask } = entry

    let sidecarSignature: string | undefined
    if (isDb) {
      try {
        sidecarSignature = await statSqliteSidecarSignature(file.path, file.authorizedRoot)
      } catch (err) {
        const errSource: ImportSourceId = effectiveSources.has('opencode') ? 'opencode' : 'pi-desktop'
        warnings.push({
          source: errSource,
          path: file.path,
          message: err instanceof Error ? err.message : String(err),
        })
        scannedFiles += 1
        return
      }
    }

    const identity: FileIdentityKey = {
      size: file.size,
      mtimeNs: file.mtimeNs,
      ctimeNs: file.ctimeNs,
      dev: file.dev,
      ino: file.ino,
      ...(sidecarSignature !== undefined ? { sidecarSignature } : {}),
    }

    let outcome: CachedFileParseOutcome | undefined
    if (isDb) {
      const cached = runtime.cache.get(file.path, identity, SUMMARY_CACHE_PARSER_VERSION)
      if (cached && (cached.payload.coveredMask & neededMask) === neededMask) {
        cacheHits += 1
        outcome = cached.payload
        if (cached.warnings.length > 0) {
          for (const w of cached.warnings) {
            if (effectiveSources.has(w.source)) warnings.push(w)
          }
        }
      }
    }

    if (outcome === undefined) {
      const fileWarnings: ScanWarning[] = []
      try {
        if (isDb) {
          let verifiedDb
          try {
            verifiedDb = await verifySqliteFileForRead(file.path, {
              maxBytes: effectiveMaxBytes,
              allowedRoot: file.authorizedRoot,
              expectedIdentity: { dev: file.dev, ino: file.ino },
              ...(sidecarSignature !== undefined ? { precomputedSidecarSignature: sidecarSignature } : {}),
            })
          } catch (err) {
            if (err instanceof SecurityError && err.code === 'INVALID_SQLITE') {
              verifiedDb = undefined
            } else {
              throw err
            }
          }
          if (verifiedDb) {
            const sourceFileMeta = buildSourceFileMeta(file, verifiedDb.sidecarSignature)
            const expectedIdentity: ExpectedFileIdentity = { dev: verifiedDb.dev, ino: verifiedDb.ino }
            const opencodeList = effectiveSources.has('opencode')
              ? await scanOpenCodeDbSummaries(file.path, {
                  warnings: fileWarnings,
                  signal: runtime.signal,
                  sourceFileMeta,
                  allowedRoot: file.authorizedRoot,
                  expectedIdentity,
                  maxBytes: effectiveMaxBytes,
                  verifiedSqlite: verifiedDb,
                })
              : []
            const piDesktopList = effectiveSources.has('pi-desktop')
              ? await scanPiDesktopDbSummaries(file.path, {
                  warnings: fileWarnings,
                  signal: runtime.signal,
                  sourceFileMeta,
                  allowedRoot: file.authorizedRoot,
                  expectedIdentity,
                  maxBytes: effectiveMaxBytes,
                  verifiedSqlite: verifiedDb,
                })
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
              allowedRoot: file.authorizedRoot,
              verifiedRealRoot: file.authorizedRoot,
              verifiedRealDirs,
              preStat: {
                dev: file.dev,
                ino: file.ino,
                size: BigInt(file.size),
                parentDev: file.parentDev,
                parentIno: file.parentIno,
              },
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
          // Regular `.jsonl` file: single open; full read if <= 128 KiB, or single-pass
          // streaming newline-bounded scan + full-file SHA-256 if > 128 KiB.
          // Automatically falls back to bounded full parse whenever oversized (>128 KiB)
          // lines could obscure metadata/genealogy/message counts (B1).
          const streamState = createStreamingJsonlState()
          const readRes = await readFileWindowedBounded(file.path, {
            maxBytes: request.maxFileBytes,
            fullReadThresholdBytes: DEFAULT_FULL_READ_THRESHOLD_BYTES,
            allowedRoot: file.authorizedRoot,
            verifiedRealRoot: file.authorizedRoot,
            verifiedRealDirs,
            preStat: {
              dev: file.dev,
              ino: file.ino,
              size: BigInt(file.size),
              parentDev: file.parentDev,
              parentIno: file.parentIno,
            },
            streamOnly: true,
            onStreamChunk: (chunk) => feedStreamChunk(streamState, chunk),
          })

          if (readRes.mode === 'full') {
            const plain = isZstdBuffer(readRes.buffer)
              ? decompressZstdBounded(readRes.buffer, request.maxFileBytes)
              : readRes.buffer
            const sig = computeContentSignature(readRes.buffer)
            outcome = parseFullJsonlToOutcome(file, plain.toString('utf8'), sig, effectiveSources, fileWarnings)
          } else {
            const fullDigest = flushStreamCarry(streamState)
            const streamed = parseStreamedJsonlToOutcome(file, streamState, fullDigest, effectiveSources, fileWarnings)
            if (streamed.needsFullFallback) {
              const fullBuf = await readFileBounded(
                file.path,
                request.maxFileBytes,
                file.authorizedRoot,
                { dev: file.dev, ino: file.ino },
              )
              const plain = isZstdBuffer(fullBuf)
                ? decompressZstdBounded(fullBuf, request.maxFileBytes)
                : fullBuf
              const sig = computeContentSignature(fullBuf)
              outcome = parseFullJsonlToOutcome(file, plain.toString('utf8'), sig, effectiveSources, fileWarnings)
            } else {
              outcome = streamed.outcome
            }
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
    collectOutcome(outcome, effectiveSources)
  }

  // Process remaining JSONL cache misses and SQLite files in bounded concurrent batches.
  const PROCESS_CONCURRENCY = 16
  for (let i = 0; i < asyncPending.length; i += PROCESS_CONCURRENCY) {
    if (checkAborted()) {
      emitProgress('cancelled', scannedFiles, 0, cacheHits, totalFiles, true)
      return { descriptors: [], warnings, discoveredRoots, truncated, cacheHits, scannedFiles }
    }
    const batch = asyncPending.slice(i, i + PROCESS_CONCURRENCY)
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

  // Phase 4 & 5: Single-pass workspace matching + off-main-thread dedup verification (inside Worker!).
  emitProgress('matching', scannedFiles, rawDescriptors.length, cacheHits, totalFiles, true)
  const match = createWorkspaceMatcher(request.existingWorkspaces)
  const descriptors: ScannedSessionDescriptor[] = new Array(rawDescriptors.length)
  const dedupIndex = request.dedupIndex
  const existingTargetSet = activeSessionIdSet
  const unresolvedSqliteByDb = new Map<
    string,
    {
      readonly source: 'opencode' | 'pi-desktop'
      readonly dbPath: string
      readonly allowedRoot?: string
      readonly expectedIdentity?: ExpectedFileIdentity
      readonly indicesBySessionId: Map<string, number>
    }
  >()
  const unresolvedFileIndices: number[] = []

  for (let i = 0; i < rawDescriptors.length; i += 1) {
    const d = rawDescriptors[i]!
    const workspace = match(d.cwd)
    if (dedupIndex) {
      const fast = classifySessionSummary(d, dedupIndex, existingTargetSet)
      if (fast.resolved) {
        descriptors[i] = { ...d, workspace, precomputedClassification: fast.result }
      } else if (d.source === 'opencode' || d.source === 'pi-desktop') {
        const dbPath = d.sourcePaths[0]
        if (!dbPath) {
          descriptors[i] = {
            ...d,
            workspace,
            precomputedClassification: { status: 'new', existingCount: 0, diverged: false },
          }
        } else {
          descriptors[i] = { ...d, workspace }
          const meta = resolveFileMetaForPath(d, dbPath)
          const groupKey = `${d.source}:${dbPath}:${meta.allowedRoot ?? ''}:${meta.expectedIdentity?.dev.toString() ?? ''}:${meta.expectedIdentity?.ino.toString() ?? ''}`
          let group = unresolvedSqliteByDb.get(groupKey)
          if (!group) {
            group = {
              source: d.source,
              dbPath,
              ...(meta.allowedRoot ? { allowedRoot: meta.allowedRoot } : {}),
              ...(meta.expectedIdentity ? { expectedIdentity: meta.expectedIdentity } : {}),
              indicesBySessionId: new Map(),
            }
            unresolvedSqliteByDb.set(groupKey, group)
          }
          group.indicesBySessionId.set(d.sourceSessionId, i)
        }
      } else {
        descriptors[i] = { ...d, workspace }
        unresolvedFileIndices.push(i)
      }
    } else {
      descriptors[i] = { ...d, workspace }
    }
    if (runtime.yieldToEventLoop && (i & 63) === 63) {
      await new Promise<void>((res) => setImmediate(res))
    }
  }

  // Resolve any modified/legacy already-imported sessions inside the Worker thread using
  // batched bounded-memory SQLite queries (chunkSize=50) so the host main event loop never
  // runs synchronous SQL prepares (I2).
  if (dedupIndex && !checkAborted()) {
    for (const group of unresolvedSqliteByDb.values()) {
      if (checkAborted()) break
      const idsToCheck = [...group.indicesBySessionId.keys()]
      const matchedIds = new Set<string>()
      const onBatch = (batch: readonly DiscoveredSession[]): void => {
        for (const full of batch) {
          const idx = group.indicesBySessionId.get(full.sourceSessionId)
          if (idx === undefined) continue
          matchedIds.add(full.sourceSessionId)
          const cls = classifySession(full, dedupIndex, existingTargetSet)
          descriptors[idx] = {
            ...descriptors[idx]!,
            messageCount: full.messages.length,
            precomputedClassification: cls,
          }
        }
      }
      try {
        if (group.source === 'opencode') {
          await forEachOpenCodeSessionBatch(group.dbPath, idsToCheck, onBatch, {
            batchSize: 50,
            ...(group.allowedRoot ? { allowedRoot: group.allowedRoot } : {}),
            ...(group.expectedIdentity ? { expectedIdentity: group.expectedIdentity } : {}),
            maxBytes: request.maxFileBytes * 8,
            warnings,
            signal: runtime.signal,
          })
        } else {
          await forEachPiDesktopSessionBatch(group.dbPath, idsToCheck, onBatch, {
            batchSize: 50,
            ...(group.allowedRoot ? { allowedRoot: group.allowedRoot } : {}),
            ...(group.expectedIdentity ? { expectedIdentity: group.expectedIdentity } : {}),
            maxBytes: request.maxFileBytes * 8,
            warnings,
            signal: runtime.signal,
          })
        }
      } catch (err) {
        warnings.push({
          source: group.source,
          path: group.dbPath,
          message: err instanceof Error ? err.message : String(err),
        })
      }
      for (const [sid, idx] of group.indicesBySessionId.entries()) {
        if (!matchedIds.has(sid)) {
          descriptors[idx] = {
            ...descriptors[idx]!,
            precomputedClassification: { status: 'new', existingCount: 0, diverged: false },
          }
        }
      }
    }

    for (const idx of unresolvedFileIndices) {
      if (checkAborted()) break
      const d = descriptors[idx]!
      let cls: PrecomputedSessionClassification = { status: 'new', existingCount: 0, diverged: false }
      let msgCount = d.messageCount
      try {
        const full = await loadFullSessionForDescriptor(d, request.maxFileBytes)
        if (full) {
          cls = classifySession(full, dedupIndex, existingTargetSet)
          msgCount = full.messages.length
        }
      } catch (err) {
        warnings.push({
          source: d.source,
          path: d.sourcePaths[0],
          message: err instanceof Error ? err.message : String(err),
        })
      }
      descriptors[idx] = { ...d, messageCount: msgCount, precomputedClassification: cls }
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

function resolveFileMetaForPath(
  descriptor: ScannedSessionDescriptor,
  filePath: string,
): { readonly allowedRoot?: string; readonly expectedIdentity?: ExpectedFileIdentity } {
  const matched = descriptor.sourceFiles?.find((f) => f.path === filePath)
    ?? (descriptor.sourceFiles?.length === 1 ? descriptor.sourceFiles[0] : undefined)
  const allowedRoot = matched?.authorizedRoot ?? descriptor.rootDir
  let expectedIdentity: ExpectedFileIdentity | undefined
  if (matched?.dev !== undefined && matched?.ino !== undefined) {
    try {
      expectedIdentity = { dev: BigInt(matched.dev), ino: BigInt(matched.ino) }
    } catch {
      expectedIdentity = undefined
    }
  }
  return {
    ...(allowedRoot ? { allowedRoot } : {}),
    ...(expectedIdentity ? { expectedIdentity } : {}),
  }
}

/**
 * Phase-2 On-Demand Full-Session Loader for a single descriptor (JSONL/Zstd/SQLite).
 * Enforces per-file authorized root containment (I3), `(dev, ino)` identity binding (B2),
 * strict `sourceSessionId` verification (B3), and explicit failure on unparseable
 * constituent files (B1).
 */
export async function loadFullSessionForDescriptor(
  descriptor: ScannedSessionDescriptor,
  maxFileBytes: number = DEFAULT_MAX_FILE_BYTES,
): Promise<DiscoveredSession | undefined> {
  if (descriptor.fullSession) return descriptor.fullSession

  if (descriptor.source === 'opencode') {
    const dbPath = descriptor.sourcePaths[0]
    if (!dbPath) return undefined
    const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, dbPath)
    const loaded = await loadOpenCodeSessions(dbPath, {
      sessionIds: [descriptor.sourceSessionId],
      ...(allowedRoot ? { allowedRoot } : {}),
      ...(expectedIdentity ? { expectedIdentity } : {}),
      maxBytes: maxFileBytes * 8,
    })
    const exact = loaded.find((s) => s.sourceSessionId === descriptor.sourceSessionId)
    if (!exact) {
      throw new SecurityError(
        'SESSION_IDENTITY_MISMATCH',
        `Expected OpenCode session "${descriptor.sourceSessionId}" not found in ${dbPath}`,
      )
    }
    return exact
  }

  if (descriptor.source === 'pi-desktop') {
    const dbPath = descriptor.sourcePaths[0]
    if (!dbPath) return undefined
    const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, dbPath)
    const loaded = await loadPiDesktopSessions(dbPath, {
      sessionIds: [descriptor.sourceSessionId],
      ...(allowedRoot ? { allowedRoot } : {}),
      ...(expectedIdentity ? { expectedIdentity } : {}),
      maxBytes: maxFileBytes * 8,
    })
    const exact = loaded.find((s) => s.sourceSessionId === descriptor.sourceSessionId)
    if (!exact) {
      throw new SecurityError(
        'SESSION_IDENTITY_MISMATCH',
        `Expected Pi Desktop session "${descriptor.sourceSessionId}" not found in ${dbPath}`,
      )
    }
    return exact
  }

  if (descriptor.source === 'codex') {
    const rollouts: CodexRollout[] = []
    for (const filePath of descriptor.sourcePaths) {
      const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, filePath)
      const raw = await readFileBounded(filePath, maxFileBytes, allowedRoot, expectedIdentity)
      const { records } = parseJsonlRecords(raw.toString('utf8'))
      const parsed = parseCodexRollout(records, filePath)
      if (!parsed) {
        throw new Error(`Failed to parse constituent Codex rollout file: ${filePath}`)
      }
      rollouts.push(parsed)
    }
    const merged = mergeCodexRollouts(rollouts)
    const exact = merged.find((s) => s.sourceSessionId === descriptor.sourceSessionId)
    if (!exact) {
      throw new SecurityError(
        'SESSION_IDENTITY_MISMATCH',
        `Codex source identity mismatch: expected "${descriptor.sourceSessionId}", found [${merged.map((s) => s.sourceSessionId).join(', ')}]`,
      )
    }
    return exact
  }

  if (descriptor.source === 'claude-code') {
    const allMessages: NormalizedMessage[] = []
    let cwd: string | undefined = descriptor.cwd
    let title: string | undefined
    for (const filePath of descriptor.sourcePaths) {
      const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, filePath)
      const raw = await readFileBounded(filePath, maxFileBytes, allowedRoot, expectedIdentity)
      const { records } = parseJsonlRecords(raw.toString('utf8'))
      const parsed = parseClaudeRecords(records, filePath)
      let matchedInFile = 0
      for (const b of parsed) {
        if (b.sessionId !== descriptor.sourceSessionId) continue
        if (!cwd && b.cwd) cwd = b.cwd
        if (!title && b.title) title = b.title
        allMessages.push(...b.messages)
        matchedInFile += b.messages.length
      }
      if (matchedInFile === 0) {
        throw new SecurityError(
          'SESSION_IDENTITY_MISMATCH',
          `Claude Code constituent file no longer contains session "${descriptor.sourceSessionId}": ${filePath}`,
        )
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
    const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, filePath)
    const raw = await readFileBounded(filePath, maxFileBytes, allowedRoot, expectedIdentity)
    const { records } = parseJsonlRecords(raw.toString('utf8'))
    const { header, chain } = tracePiMainChain(records)
    const messages = parsePiMessages(chain)
    if (messages.length === 0) return undefined
    const parentFolder = basename(dirname(filePath))
    const cwd = extractCwdFromPiRecords(header, records) ?? decodePiDirName(parentFolder)
    const sourceSessionId = (typeof header?.id === 'string' && header.id.length > 0)
      ? header.id
      : basename(filePath, '.jsonl')
    if (sourceSessionId !== descriptor.sourceSessionId) {
      throw new SecurityError(
        'SESSION_IDENTITY_MISMATCH',
        `${descriptor.source} source identity mismatch: expected "${descriptor.sourceSessionId}", found "${sourceSessionId}"`,
      )
    }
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
    const { allowedRoot, expectedIdentity } = resolveFileMetaForPath(descriptor, filePath)
    const raw = await readFileBounded(filePath, maxFileBytes, allowedRoot, expectedIdentity)
    const plain = (filePath.endsWith('.zstd') || isZstdBuffer(raw))
      ? decompressZstdBounded(raw, maxFileBytes)
      : raw
    const { records } = parseJsonlRecords(plain.toString('utf8'))
    const parsed = parseDshLogRecords(records, filePath)
    if (!parsed) return undefined
    if (parsed.sourceSessionId !== descriptor.sourceSessionId) {
      throw new SecurityError(
        'SESSION_IDENTITY_MISMATCH',
        `DSH source identity mismatch: expected "${descriptor.sourceSessionId}", found "${parsed.sourceSessionId}"`,
      )
    }
    return parsed
  }

  return undefined
}

/**
 * Stream-consume selected SQLite sessions grouped by `(source, dbPath, authorizedRoot, dev, ino)`
 * in bounded chunks of at most `chunkSize` (default 50). Each chunk is placed into a
 * fresh `Map<dedupKey, DiscoveredSession>` and immediately passed to `onBatch` so
 * callers can persist/attach each session, delete it from the map right away, and
 * release the entire batch map before the next SQLite chunk is loaded.
 */
export async function forEachSqliteImportBatch(
  descriptors: readonly ScannedSessionDescriptor[],
  onBatch: (batchMap: Map<string, DiscoveredSession>) => Promise<void> | void,
  options: {
    readonly chunkSize?: number
    readonly maxFileBytes?: number
    readonly onGroupError?: (keys: readonly string[], error: Error) => Promise<void> | void
  } = {},
): Promise<void> {
  const chunkSize = Math.max(1, options.chunkSize ?? 50)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const byDb = new Map<
    string,
    {
      readonly source: 'opencode' | 'pi-desktop'
      readonly dbPath: string
      readonly allowedRoot?: string
      readonly expectedIdentity?: ExpectedFileIdentity
      readonly ids: string[]
      readonly keys: string[]
    }
  >()

  for (const d of descriptors) {
    if (d.fullSession) continue
    if (d.source !== 'opencode' && d.source !== 'pi-desktop') continue
    const dbPath = d.sourcePaths[0]
    if (!dbPath) continue
    const meta = resolveFileMetaForPath(d, dbPath)
    const k = `${d.source}:${dbPath}:${meta.allowedRoot ?? ''}:${meta.expectedIdentity?.dev.toString() ?? ''}:${meta.expectedIdentity?.ino.toString() ?? ''}`
    const group = byDb.get(k) ?? {
      source: d.source,
      dbPath,
      ...(meta.allowedRoot ? { allowedRoot: meta.allowedRoot } : {}),
      ...(meta.expectedIdentity ? { expectedIdentity: meta.expectedIdentity } : {}),
      ids: [],
      keys: [],
    }
    group.ids.push(d.sourceSessionId)
    group.keys.push(makeDedupKey(d.source, d.sourceSessionId))
    byDb.set(k, group)
  }

  for (const group of byDb.values()) {
    const handledKeys = new Set<string>()
    const groupWarnings: ScanWarning[] = []
    try {
      const handleSlice = async (batch: readonly DiscoveredSession[]): Promise<void> => {
        let batchMap: Map<string, DiscoveredSession> | null = new Map()
        for (const s of batch) {
          const dedupKey = makeDedupKey(s.source, s.sourceSessionId)
          batchMap.set(dedupKey, s)
          handledKeys.add(dedupKey)
        }
        try {
          await onBatch(batchMap)
        } finally {
          batchMap.clear()
          batchMap = null
        }
      }
      if (group.source === 'opencode') {
        await forEachOpenCodeSessionBatch(group.dbPath, group.ids, handleSlice, {
          batchSize: chunkSize,
          ...(group.allowedRoot ? { allowedRoot: group.allowedRoot } : {}),
          ...(group.expectedIdentity ? { expectedIdentity: group.expectedIdentity } : {}),
          maxBytes: maxFileBytes * 8,
          warnings: groupWarnings,
        })
      } else {
        await forEachPiDesktopSessionBatch(group.dbPath, group.ids, handleSlice, {
          batchSize: chunkSize,
          ...(group.allowedRoot ? { allowedRoot: group.allowedRoot } : {}),
          ...(group.expectedIdentity ? { expectedIdentity: group.expectedIdentity } : {}),
          maxBytes: maxFileBytes * 8,
          warnings: groupWarnings,
        })
      }
      if (groupWarnings.length > 0 && options.onGroupError) {
        const remaining = group.keys.filter((k) => !handledKeys.has(k))
        if (remaining.length > 0) {
          await options.onGroupError(remaining, new Error(groupWarnings[0]!.message))
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (options.onGroupError) {
        const remaining = group.keys.filter((k) => !handledKeys.has(k))
        if (remaining.length > 0) {
          await options.onGroupError(remaining, error)
        }
      }
    }
  }
}

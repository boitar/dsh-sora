/**
 * Read-only, fail-closed, ReDoS-free full-text conversation search over
 * persisted DSH JSONL / JSONL.zstd session files under `$DSH_HOME/sessions/`.
 *
 * Security & performance invariants:
 * - Strictly read-only (zero disk writes).
 * - Uses `lstat` + `O_NOFOLLOW` + `(dev, ino)` verification to reject any
 *   symlink at root, project dir, session dir, or artifact file level.
 * - Zero `RegExp` constructed from user input (case-folded substring multi-token
 *   AND matching -> 0 ReDoS risk).
 * - Strict bounds on query length (`2..128`), control characters, duplicate
 *   query parameters, `limit` (`1..50`), max files scanned, per-file byte cap,
 *   total bytes scanned, and scan duration budget.
 * - Extracts ONLY user and assistant human-readable text blocks (excludes tool
 *   calls, tool results, system prompts, and binary attachments), returning a
 *   concise redacted snippet.
 *
 * @module @dsh-sora/dsh-task-sidebar/conversation-search
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'

const zstdDecompressAsync = promisify(zstdDecompress)

export const API_SEARCH_CONVERSATIONS_PATH = '/api/dsh-sora/search/conversations'
export const MIN_SEARCH_QUERY_LENGTH = 2
export const MAX_SEARCH_QUERY_LENGTH = 128
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 50
export const MAX_SCAN_FILES = 250
export const MAX_RAW_FILE_BYTES = 8 * 1024 * 1024
export const MAX_DECOMPRESSED_FILE_BYTES = 4 * 1024 * 1024
export const MAX_TOTAL_SCAN_BYTES = 32 * 1024 * 1024
export const MAX_SCAN_DURATION_MS = 2500
export const MAX_SNIPPET_LENGTH = 180

export interface ParsedConversationSearchQuery {
  readonly query: string
  readonly tokens: readonly string[]
  readonly limit: number
}

export type ParseConversationSearchResult =
  | { readonly ok: true; readonly value: ParsedConversationSearchQuery }
  | { readonly ok: false; readonly status: 400; readonly error: string }

export interface ConversationSearchHit {
  readonly sessionId: string
  readonly title: string
  readonly cwd: string | null
  readonly role: 'user' | 'assistant'
  readonly snippet: string
  readonly updatedAt: number
  readonly matchCount: number
}

export interface ConversationSearchResponse {
  readonly query: string
  readonly items: readonly ConversationSearchHit[]
  readonly truncated: boolean
}

export interface ConversationSearchLimits {
  readonly maxFiles?: number
  readonly maxRawFileBytes?: number
  readonly maxDecompressedFileBytes?: number
  readonly maxTotalBytes?: number
  readonly maxDurationMs?: number
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/
const POSITIVE_INT_RE = /^\d+$/
const SECRET_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi
const SECRET_API_KEY_RE = /\b(?:sk|pk|rk|ghp|gho|glpat|xox[baprs])-[A-Za-z0-9_-]{12,}/g

/**
 * Parse and strictly validate query parameters for `GET /api/dsh-sora/search/conversations`:
 * - Rejects duplicate `q` or `limit` parameters (`400`)
 * - Rejects NUL / ASCII / C1 control characters in `q` (`400`)
 * - Requires trimmed `q` length within `2..128` (`400`)
 * - Requires `limit` (if provided) to be an integer within `1..50` (`400`)
 */
export function parseConversationSearchQuery(reqUrl: string | undefined): ParseConversationSearchResult {
  if (typeof reqUrl !== 'string' || !reqUrl) {
    return { ok: false, status: 400, error: 'Missing required query parameter: q' }
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(reqUrl, 'http://localhost')
  } catch {
    return { ok: false, status: 400, error: 'Invalid request URL' }
  }

  const qValues = parsedUrl.searchParams.getAll('q')
  if (qValues.length === 0) {
    return { ok: false, status: 400, error: 'Missing required query parameter: q' }
  }
  if (qValues.length > 1) {
    return { ok: false, status: 400, error: 'Duplicate query parameter: q' }
  }

  const rawQ = qValues[0] ?? ''
  if (CONTROL_CHAR_RE.test(rawQ)) {
    return { ok: false, status: 400, error: 'Query contains disallowed control characters' }
  }
  const query = rawQ.trim()
  if (query.length < MIN_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      status: 400,
      error: `Query must be at least ${MIN_SEARCH_QUERY_LENGTH} characters`,
    }
  }
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      status: 400,
      error: `Query exceeds maximum length of ${MAX_SEARCH_QUERY_LENGTH} characters`,
    }
  }

  const rawTokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  const seenTokens = new Set<string>()
  const tokens: string[] = []
  for (const tok of rawTokens) {
    if (!seenTokens.has(tok)) {
      seenTokens.add(tok)
      tokens.push(tok)
    }
  }
  if (tokens.length === 0) {
    return { ok: false, status: 400, error: 'Query must contain searchable terms' }
  }

  const limitValues = parsedUrl.searchParams.getAll('limit')
  if (limitValues.length > 1) {
    return { ok: false, status: 400, error: 'Duplicate query parameter: limit' }
  }
  let limit = DEFAULT_SEARCH_LIMIT
  if (limitValues.length === 1) {
    const rawLimit = (limitValues[0] ?? '').trim()
    if (!POSITIVE_INT_RE.test(rawLimit)) {
      return { ok: false, status: 400, error: 'Invalid limit parameter' }
    }
    const n = Number(rawLimit)
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SEARCH_LIMIT) {
      return { ok: false, status: 400, error: `limit must be between 1 and ${MAX_SEARCH_LIMIT}` }
    }
    limit = n
  }

  return { ok: true, value: { query, tokens, limit } }
}

function decodeEncodedSegment(raw: string): string {
  // Decode DSH `~XXXX` segment escapes safely without throwing
  return raw.replace(/~([0-9A-Fa-f]{4})/g, (_m, hex: string) => {
    const code = Number.parseInt(hex, 16)
    return Number.isFinite(code) && code >= 0x20 ? String.fromCharCode(code) : ''
  })
}

function isSessionArtifactFilename(name: string): boolean {
  if (!name || name.startsWith('.') || name.endsWith('.tmp') || name.includes('.tmp.')) {
    return false
  }
  return name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd')
}

function stripSessionArtifactExt(name: string): string {
  return name
    .replace(/\.v\d+\.jsonl\.zstd$/, '')
    .replace(/\.jsonl\.zstd$/, '')
    .replace(/\.v\d+\.jsonl$/, '')
    .replace(/\.jsonl$/, '')
}

async function safeLstat(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch {
    return null
  }
}

interface CandidateSessionFile {
  readonly filePath: string
  readonly fallbackSessionId: string
  readonly compressed: boolean
  readonly mtimeMs: number
  readonly size: number
}

/**
 * Enumerate real (non-symlink) session `.jsonl` / `.jsonl.zstd` files under
 * `$DSH_HOME/sessions/` across both 3-tier (`<project>/<session>/session.v4.jsonl(.zstd)`)
 * and 2-tier/flat layouts, strictly rejecting symlinks at every level.
 */
async function collectSessionFilesNoFollow(
  dshHome: string,
  maxFiles: number,
  maxRawFileBytes: number,
): Promise<{ readonly files: readonly CandidateSessionFile[]; readonly truncated: boolean }> {
  const sessionsRoot = join(dshHome, 'sessions')
  const rootStat = await safeLstat(sessionsRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { files: [], truncated: false }
  }

  let topEntries
  try {
    topEntries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return { files: [], truncated: false }
  }

  const candidates: CandidateSessionFile[] = []
  const maybeAddFile = async (filePath: string, fallbackId: string): Promise<void> => {
    const st = await safeLstat(filePath)
    if (!st || st.isSymbolicLink() || !st.isFile()) return
    if (st.size <= 0 || st.size > maxRawFileBytes) return
    candidates.push({
      filePath,
      fallbackSessionId: fallbackId,
      compressed: filePath.endsWith('.zstd'),
      mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0,
      size: st.size,
    })
  }

  for (const top of topEntries) {
    if (top.isSymbolicLink() || top.name.startsWith('.')) continue
    const topPath = join(sessionsRoot, top.name)
    const topStat = await safeLstat(topPath)
    if (!topStat || topStat.isSymbolicLink()) continue

    if (topStat.isFile()) {
      if (isSessionArtifactFilename(top.name)) {
        const stem = stripSessionArtifactExt(top.name)
        if (stem) await maybeAddFile(topPath, decodeEncodedSegment(stem))
      }
      continue
    }

    if (!topStat.isDirectory()) continue
    let level2Entries
    try {
      level2Entries = await readdir(topPath, { withFileTypes: true })
    } catch {
      continue
    }

    for (const l2 of level2Entries) {
      if (l2.isSymbolicLink() || l2.name.startsWith('.')) continue
      const l2Path = join(topPath, l2.name)
      const l2Stat = await safeLstat(l2Path)
      if (!l2Stat || l2Stat.isSymbolicLink()) continue

      if (l2Stat.isFile()) {
        if (isSessionArtifactFilename(l2.name)) {
          const stem = stripSessionArtifactExt(l2.name)
          const fallbackId = stem && stem !== 'session' ? decodeEncodedSegment(stem) : decodeEncodedSegment(top.name)
          await maybeAddFile(l2Path, fallbackId)
        }
        continue
      }

      if (!l2Stat.isDirectory()) continue
      let level3Entries
      try {
        level3Entries = await readdir(l2Path, { withFileTypes: true })
      } catch {
        continue
      }

      for (const l3 of level3Entries) {
        if (l3.isSymbolicLink() || !isSessionArtifactFilename(l3.name)) continue
        const l3Path = join(l2Path, l3.name)
        await maybeAddFile(l3Path, decodeEncodedSegment(l2.name))
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (candidates.length > maxFiles) {
    return { files: candidates.slice(0, maxFiles), truncated: true }
  }
  return { files: candidates, truncated: false }
}

async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<Buffer | null> {
  const preStat = await safeLstat(filePath)
  if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) return null

  const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fh
  try {
    fh = await open(filePath, flags)
  } catch {
    return null
  }
  try {
    const fdStat = await fh.stat()
    if (!fdStat.isFile() || fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      return null
    }
    const targetLen = Math.min(fdStat.size, maxBytes)
    if (targetLen <= 0) return null
    const buf = Buffer.allocUnsafe(targetLen)
    let offset = 0
    while (offset < targetLen) {
      const { bytesRead } = await fh.read(buf, offset, targetLen - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return offset === targetLen ? buf : buf.subarray(0, offset)
  } catch {
    return null
  } finally {
    try {
      await fh.close()
    } catch {
      // ignore
    }
  }
}

async function readSessionFileText(
  candidate: CandidateSessionFile,
  maxRawBytes: number,
  maxDecompressedBytes: number,
): Promise<string | null> {
  const rawBuf = await readRegularFileNoFollow(candidate.filePath, maxRawBytes)
  if (!rawBuf || rawBuf.length === 0) return null
  if (!candidate.compressed) {
    const sliced = rawBuf.length > maxDecompressedBytes ? rawBuf.subarray(0, maxDecompressedBytes) : rawBuf
    return sliced.toString('utf8')
  }
  try {
    const decoded = await zstdDecompressAsync(rawBuf, { maxOutputLength: maxDecompressedBytes })
    return decoded.toString('utf8')
  } catch {
    return null
  }
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    // Strictly extract human-readable text blocks ONLY; skip tool-call, tool-result, binary, etc.
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      parts.push(rec.text)
    }
  }
  return parts.join('\n')
}

interface ExtractedMessage {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly time: number
}

interface ParsedSessionContent {
  readonly sessionId: string
  readonly title: string
  readonly cwd: string | null
  readonly updatedAt: number
  readonly messages: readonly ExtractedMessage[]
}

function parseSessionJsonlText(
  text: string,
  fallbackSessionId: string,
  fallbackUpdatedAt: number,
): ParsedSessionContent {
  let sessionId = fallbackSessionId
  let title = ''
  let cwd: string | null = null
  let updatedAt = fallbackUpdatedAt
  const messages: ExtractedMessage[] = []

  const lines = text.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line[0] !== '{') continue
    let obj: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      obj = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const lineTime =
      typeof obj.time === 'number' && Number.isFinite(obj.time)
        ? obj.time
        : typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp)
          ? obj.timestamp
          : 0
    if (lineTime > updatedAt) updatedAt = lineTime

    const type = typeof obj.type === 'string' ? obj.type : ''
    const data =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null

    if (type === 'session') {
      if (typeof obj.id === 'string' && obj.id.trim()) {
        sessionId = obj.id.trim()
      }
      if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
        cwd = obj.cwd.trim()
      }
      if (typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > updatedAt) {
        updatedAt = obj.createdAt
      }
      continue
    }

    if (type === 'session/title') {
      if (typeof data?.title === 'string' && data.title.trim()) {
        title = data.title.trim()
      }
      continue
    }

    // Explicitly skip tool / system / lifecycle records
    if (
      type === 'tool/call'
      || type === 'tool/result'
      || type === 'system/message'
      || type.startsWith('turn/')
      || type.startsWith('step/')
    ) {
      continue
    }

    if (type === 'user/message') {
      const msgObj =
        data?.message && typeof data.message === 'object' && !Array.isArray(data.message)
          ? (data.message as Record<string, unknown>)
          : data
      const extracted = extractTextBlocks(msgObj?.content)
      if (extracted.trim()) {
        messages.push({ role: 'user', text: extracted, time: lineTime || updatedAt })
      }
      continue
    }

    if (type === 'assistant/message') {
      const msgObj =
        data?.message && typeof data.message === 'object' && !Array.isArray(data.message)
          ? (data.message as Record<string, unknown>)
          : data
      const extracted = extractTextBlocks(msgObj?.content)
      if (extracted.trim()) {
        messages.push({ role: 'assistant', text: extracted, time: lineTime || updatedAt })
      }
      continue
    }

    // Generic / simplified message record support (strictly role === 'user' | 'assistant')
    const rawRole = typeof obj.role === 'string' ? obj.role : typeof data?.role === 'string' ? data.role : ''
    if (rawRole === 'user' || rawRole === 'assistant') {
      const extracted = extractTextBlocks(obj.content ?? data?.content)
      if (extracted.trim()) {
        messages.push({ role: rawRole, text: extracted, time: lineTime || updatedAt })
      }
    }
  }

  return { sessionId, title, cwd, updatedAt, messages }
}

function redactSnippetSecrets(text: string): string {
  return text
    .replace(SECRET_BEARER_RE, 'Bearer [REDACTED]')
    .replace(SECRET_API_KEY_RE, '[REDACTED]')
}

/**
 * Build a concise, readable context snippet centered around the earliest token
 * match using pure substring search (zero user RegExp).
 */
export function buildContextSnippet(
  rawText: string,
  tokens: readonly string[],
  maxLen: number = MAX_SNIPPET_LENGTH,
): string {
  const collapsed = redactSnippetSecrets(rawText.replace(/\s+/g, ' ').trim())
  if (collapsed.length <= maxLen) return collapsed

  const lower = collapsed.toLowerCase()
  let firstPos = -1
  for (const tok of tokens) {
    const idx = lower.indexOf(tok)
    if (idx !== -1 && (firstPos === -1 || idx < firstPos)) {
      firstPos = idx
    }
  }
  if (firstPos === -1) {
    return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
  }

  const lead = Math.floor(maxLen * 0.3)
  let start = Math.max(0, firstPos - lead)
  let end = Math.min(collapsed.length, start + maxLen)
  if (end - start < maxLen && start > 0) {
    start = Math.max(0, end - maxLen)
  }

  let slice = collapsed.slice(start, end).trim()
  if (start > 0) slice = `…${slice}`
  if (end < collapsed.length) slice = `${slice}…`
  return slice
}

/**
 * Execute read-only full-text conversation search under `$DSH_HOME/sessions/`.
 */
export async function searchConversationsInDshHome(
  dshHome: string,
  parsed: ParsedConversationSearchQuery,
  limits: ConversationSearchLimits = {},
): Promise<ConversationSearchResponse> {
  const maxFiles = limits.maxFiles ?? MAX_SCAN_FILES
  const maxRawFileBytes = limits.maxRawFileBytes ?? MAX_RAW_FILE_BYTES
  const maxDecompressedFileBytes = limits.maxDecompressedFileBytes ?? MAX_DECOMPRESSED_FILE_BYTES
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_SCAN_BYTES
  const maxDurationMs = limits.maxDurationMs ?? MAX_SCAN_DURATION_MS

  const startMs = Date.now()
  const collected = await collectSessionFilesNoFollow(dshHome, maxFiles, maxRawFileBytes)
  let truncated = collected.truncated
  let totalBytes = 0

  const bestBySession = new Map<
    string,
    { readonly hit: ConversationSearchHit; readonly singleMessageFullMatch: boolean }
  >()

  for (const candidate of collected.files) {
    if (Date.now() - startMs > maxDurationMs) {
      truncated = true
      break
    }
    if (totalBytes >= maxTotalBytes || (totalBytes + candidate.size > maxTotalBytes && totalBytes > 0)) {
      truncated = true
      break
    }

    const text = await readSessionFileText(candidate, maxRawFileBytes, maxDecompressedFileBytes)
    if (!text) continue
    totalBytes += Buffer.byteLength(text, 'utf8')

    // Fast pre-filter before JSONL line parsing: every token must exist somewhere in file text
    const fileLower = text.toLowerCase()
    let allInFile = true
    for (const tok of parsed.tokens) {
      if (fileLower.indexOf(tok) === -1) {
        allInFile = false
        break
      }
    }
    if (!allInFile) continue

    const session = parseSessionJsonlText(text, candidate.fallbackSessionId, candidate.mtimeMs)
    if (session.messages.length === 0) continue

    // Check which messages match tokens (strictly inside extracted user/assistant text!)
    const seenSessionTokens = new Set<string>()
    let bestMessage: ExtractedMessage | null = null
    let bestCoverage = 0
    let singleMessageFullMatch = false
    let matchCount = 0

    for (const msg of session.messages) {
      const msgLower = msg.text.toLowerCase()
      let covered = 0
      for (const tok of parsed.tokens) {
        if (msgLower.indexOf(tok) !== -1) {
          covered += 1
          seenSessionTokens.add(tok)
        }
      }
      if (covered > 0) {
        matchCount += 1
        const isFull = covered === parsed.tokens.length
        if (
          bestMessage === null
          || (isFull && !singleMessageFullMatch)
          || (isFull === singleMessageFullMatch && covered > bestCoverage)
          || (isFull === singleMessageFullMatch && covered === bestCoverage && msg.time >= bestMessage.time)
        ) {
          bestMessage = msg
          bestCoverage = covered
          singleMessageFullMatch = isFull
        }
      }
    }

    if (!bestMessage || seenSessionTokens.size < parsed.tokens.length) {
      continue
    }

    const hit: ConversationSearchHit = {
      sessionId: session.sessionId,
      title: session.title || session.sessionId,
      cwd: session.cwd,
      role: bestMessage.role,
      snippet: buildContextSnippet(bestMessage.text, parsed.tokens, MAX_SNIPPET_LENGTH),
      updatedAt: session.updatedAt,
      matchCount,
    }

    const existing = bestBySession.get(hit.sessionId)
    if (
      !existing
      || (singleMessageFullMatch && !existing.singleMessageFullMatch)
      || (singleMessageFullMatch === existing.singleMessageFullMatch && hit.updatedAt > existing.hit.updatedAt)
    ) {
      bestBySession.set(hit.sessionId, { hit, singleMessageFullMatch })
    }
  }

  const ranked = [...bestBySession.values()]
    .sort((a, b) => {
      if (a.singleMessageFullMatch !== b.singleMessageFullMatch) {
        return a.singleMessageFullMatch ? -1 : 1
      }
      return b.hit.updatedAt - a.hit.updatedAt
    })
    .slice(0, parsed.limit)
    .map((entry) => entry.hit)

  return {
    query: parsed.query,
    items: ranked,
    truncated,
  }
}

export interface ConversationSearchAdmitResult {
  readonly status: number
  readonly error: string
}

function sendSearchJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

/**
 * Create the Host HTTP handler for `GET /api/dsh-sora/search/conversations`.
 * Strictly enforces fail-closed owner admission, `GET`-only method, parameter
 * validation, `Cache-Control: no-store`, and bounded read-only scanning.
 */
export function createConversationSearchHandler(
  dshHome: string,
  admitOwner: (req: IncomingMessage) => ConversationSearchAdmitResult | null,
  limits: ConversationSearchLimits = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denied = admitOwner(req)
      if (denied) {
        sendSearchJson(res, denied.status, { error: denied.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET') {
        sendSearchJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET' })
        return
      }

      const parsed = parseConversationSearchQuery(req.url)
      if (!parsed.ok) {
        sendSearchJson(res, parsed.status, { error: parsed.error })
        return
      }

      const result = await searchConversationsInDshHome(dshHome, parsed.value, limits)
      sendSearchJson(res, 200, result)
    } catch (err) {
      sendSearchJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

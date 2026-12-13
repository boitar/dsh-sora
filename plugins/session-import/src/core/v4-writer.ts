/**
 * Native DSH v0.2.2-rc.5 `session-persistence-jsonl` v4 serializer, compressor,
 * incremental appender, and read-back verifier.
 *
 * Strictly writes the 3-tier layout expected by `@deepseek-ai/dsh-session-persistence-jsonl`:
 *   `$DSH_HOME/sessions/--<encoded-workspace-path>--/<encoded-session-id>/session.v4.jsonl.zstd`
 *   (or `$DSH_HOME/sessions/_no-cwd/<encoded-session-id>/session.v4.jsonl.zstd` when no cwd).
 *
 * Uses Node >= 24.9.0 built-in `node:zlib` (`zstdCompressSync` / `zstdDecompressSync`)
 * with zero external native dependencies, emitting an independent Zstd header frame
 * matching `assertZstdHeaderFrame()`. When running inside a DSH host context,
 * delegates to `hostPersistence` (`ctx.sessionPersistence` + `ctx.workspaceRegistry`).
 * @module @dsh-sora/dsh-session-import/core/v4-writer
 */

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, link, unlink, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { isCrossPlatformAbsolutePath } from './workspace-match.ts'
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_JSONL_RECORDS,
  SecurityError,
  decompressZstdBounded,
  ensureSafeWriteTarget,
  readFileBounded,
  sanitizeSessionDirName,
  withPathLock,
} from './security.ts'
import type {
  DiscoveredSession,
  HostSessionPersistence,
  ImportSourceId,
  NormalizedMessage,
  SessionFormatEventV4,
  SessionFormatHeaderV4,
} from './types.ts'

export const SESSION_FORMAT_VERSION_V4 = 4
export const V4_ZSTD_FILENAME = 'session.v4.jsonl.zstd'
export const V4_PLAIN_FILENAME = 'session.v4.jsonl'

export function sessionsRootDir(dshHome: string): string {
  return join(dshHome, 'sessions')
}

/**
 * Encode one path segment injectively, matching
 * `@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts#encodeSegment`.
 */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return out
}

/**
 * Build the readable project directory key for a workspace path, matching
 * `@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts#projectKey`.
 */
export function projectKey(cwd: string): string {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/**
 * Resolve the project directory under `$DSH_HOME/sessions`, matching
 * `@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts#projectDir`.
 */
export function projectDir(root: string, cwd: string | undefined): string {
  if (!cwd || cwd.trim().length === 0) return join(root, '_no-cwd')
  return join(root, projectKey(cwd))
}

/**
 * Compute the 3-tier session artifact path:
 * `$DSH_HOME/sessions/<projectDir>/<encodedSessionId>/session.v4.jsonl(.zstd)`.
 */
export function sessionArtifactPath(
  dshHome: string,
  sessionId: string,
  compression: 'zstd' | 'none' = 'zstd',
  cwd?: string,
): string {
  const safeId = sanitizeSessionDirName(sessionId)
  const dirName = encodeSegment(safeId)
  const fileName = compression === 'zstd' ? V4_ZSTD_FILENAME : V4_PLAIN_FILENAME
  const validCwd = isCrossPlatformAbsolutePath(cwd) ? cwd.trim() : undefined
  return join(projectDir(sessionsRootDir(dshHome), validCwd), dirName, fileName)
}

function isSessionArtifactFile(name: string): boolean {
  return (
    name === V4_ZSTD_FILENAME
    || name === V4_PLAIN_FILENAME
    || /\.jsonl(?:\.zstd)?$/.test(name)
  )
}

export async function artifactExists(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** List all existing session IDs mounted in `$DSH_HOME/sessions/` (3-tier project/session layout). */
export async function listExistingTargetSessionIds(dshHome: string, paths = new Map<string, string>()): Promise<Set<string>> {
  const ids = new Set<string>()
  const root = sessionsRootDir(dshHome)
  let topEntries
  try {
    topEntries = await readdir(root, { withFileTypes: true })
  } catch {
    return ids
  }

  const projectDirs: Array<{ readonly name: string; readonly subPath: string }> = []
  for (const entry of topEntries) {
    if (entry.isDirectory()) {
      projectDirs.push({ name: entry.name, subPath: join(root, entry.name) })
    } else if (entry.isFile() && isSessionArtifactFile(entry.name)) {
      const stripped = entry.name
        .replace(/\.v\d+\.jsonl\.zstd$/, '')
        .replace(/\.jsonl\.zstd$/, '')
        .replace(/\.v\d+\.jsonl$/, '')
        .replace(/\.jsonl$/, '')
      if (stripped.length > 0) {
        ids.add(stripped)
        paths.set(stripped, join(root, entry.name))
      }
    }
  }

  // Enumerate project subdirectories in bounded parallel batches to minimize round-trip latency.
  const CONCURRENCY = 16
  for (let i = 0; i < projectDirs.length; i += CONCURRENCY) {
    const batch = projectDirs.slice(i, i + CONCURRENCY)
    await Promise.all(
      batch.map(async ({ name, subPath }) => {
        let children
        try {
          children = await readdir(subPath, { withFileTypes: true })
        } catch {
          return
        }
        let hasDirectArtifact = false
        const sessionSubdirs: string[] = []
        for (const child of children) {
          if (child.isFile() && isSessionArtifactFile(child.name)) {
            hasDirectArtifact = true
            paths.set(name, join(subPath, child.name))
          } else if (child.isDirectory()) {
            sessionSubdirs.push(child.name)
          }
        }
        if (hasDirectArtifact) {
          ids.add(name)
        }
        for (let j = 0; j < sessionSubdirs.length; j += 32) {
          const sBatch = sessionSubdirs.slice(j, j + 32)
          await Promise.all(
            sBatch.map(async (childName) => {
              for (const filename of [V4_ZSTD_FILENAME, V4_PLAIN_FILENAME]) {
                const path = join(subPath, childName, filename)
                try {
                  if (await artifactExists(path)) {
                    ids.add(childName)
                    paths.set(childName, path)
                    break
                  }
                } catch {
                  // Ignore permission/stat errors on individual subdirectories
                }
              }
            }),
          )
        }
      }),
    )
  }

  return ids
}

/** Locate an existing v4 artifact for `sessionId` across all 3-tier project dirs (or preferred cwd). */
export async function findExistingSessionArtifact(
  dshHome: string,
  sessionId: string,
  preferredCompression: 'zstd' | 'none' = 'zstd',
  cwd?: string,
): Promise<{ readonly filePath: string; readonly compression: 'zstd' | 'none' } | undefined> {
  const root = sessionsRootDir(dshHome)
  const safeId = sanitizeSessionDirName(sessionId)
  const encodedId = encodeSegment(safeId)
  const fileOrder: readonly ('zstd' | 'none')[] = preferredCompression === 'zstd'
    ? ['zstd', 'none']
    : ['none', 'zstd']

  // Fast path: check expected project dir for cwd first.
  for (const comp of fileOrder) {
    const candidate = sessionArtifactPath(dshHome, safeId, comp, cwd)
    try {
      const st = await stat(candidate)
      if (st.isFile()) return { filePath: candidate, compression: comp }
    } catch {
      // Continue searching
    }
  }

  // Scan all project directories under `$DSH_HOME/sessions/`.
  let topEntries
  try {
    topEntries = await readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue
    for (const comp of fileOrder) {
      const fname = comp === 'zstd' ? V4_ZSTD_FILENAME : V4_PLAIN_FILENAME
      const nested = join(root, entry.name, encodedId, fname)
      try {
        const st = await stat(nested)
        if (st.isFile()) return { filePath: nested, compression: comp }
      } catch {
        // Continue
      }
    }
  }
  return undefined
}

export function buildV4Header(
  targetSessionId: string,
  session: DiscoveredSession,
  overrideCwd?: string,
): SessionFormatHeaderV4 {
  const chosenCwd = overrideCwd ?? session.cwd
  const validCwd = isCrossPlatformAbsolutePath(chosenCwd) ? chosenCwd.trim() : undefined
  return {
    type: 'session',
    version: SESSION_FORMAT_VERSION_V4,
    id: targetSessionId,
    createdAt: Number.isSafeInteger(session.createdAt) && session.createdAt >= 0
      ? session.createdAt
      : Date.now(),
    ...(validCwd ? { cwd: validCwd } : {}),
    isSeeded: false,
    delegationDepth: 0,
  }
}

/**
 * Convert normalized messages into DSH v0.2.2-rc.5 `SessionFormatEvent` records
 * matching `Session.create()` and `@deepseek-ai/dsh-deepseek-chat-import/src/conversation.ts`:
 *  - Turn 1 starts with a `system/message` head (empty or initial system text, `surfaceOp: 'append'`).
 *  - Every `user/message` uses `{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`
 *    with `surfaceOp: 'append'`.
 *  - Every `assistant/message` uses `{ turn, step, message: { id, role: 'assistant', content: ContentBlock[], source }, stream: [] }`
 *    with `surfaceOp: 'append'`.
 *  - Tool calls emit `tool/call` followed by `tool/result` (`role: 'tool'`, `surfaceOp: 'append'`, `sourceEventSeqs`).
 *  - `turn/end` uses `{ turn, reason: { kind: 'completed' } }`.
 *  - `session/title` uses `{ title, messageSeqs: [], source: { kind: 'user' } }`.
 */
export function buildV4Events(
  messages: readonly NormalizedMessage[],
  options: {
    readonly title?: string
    readonly source?: ImportSourceId | string
    readonly startSeq?: number
    readonly startTurn?: number
    readonly includeTitle?: boolean
    readonly includeSystemHead?: boolean
  } = {},
): { readonly events: SessionFormatEventV4[]; readonly nextSeq: number } {
  let seq = options.startSeq ?? 0
  let turn = options.startTurn ?? 0
  const events: SessionFormatEventV4[] = []
  const modelSource = {
    kind: 'model' as const,
    provider: 'session-import',
    model: options.source ?? 'imported',
  }

  let currentTime = messages[0]?.timestamp ?? Date.now()
  if (!Number.isSafeInteger(currentTime) || currentTime < 0) currentTime = Date.now()

  const advanceTime = (rawTs: number | undefined): number => {
    const candidate = Number.isSafeInteger(rawTs) && (rawTs as number) >= 0
      ? (rawTs as number)
      : currentTime
    if (candidate > currentTime) currentTime = candidate
    return currentTime
  }

  const pushEvent = (
    ev: Omit<SessionFormatEventV4, 'seq' | 'time'>,
    rawTs?: number,
  ): number => {
    const assignedSeq = seq++
    events.push({
      ...ev,
      seq: assignedSeq,
      time: advanceTime(rawTs),
    })
    return assignedSeq
  }

  const shouldEmitSystemHead = options.includeSystemHead ?? ((options.startSeq ?? 0) === 0)
  let systemHeadEmitted = !shouldEmitSystemHead
  let titleEmitted = !(options.includeTitle && options.title && options.title.trim().length > 0)

  // Collect leading system messages (before first user/assistant) into the single turn-1 system head
  // because DSH rejects appending a system/message after conversation history.
  const leadingSystemTexts: string[] = []
  let firstConvIndex = 0
  while (firstConvIndex < messages.length && messages[firstConvIndex]!.role === 'system') {
    const txt = messages[firstConvIndex]!.content.trim()
    if (txt.length > 0) leadingSystemTexts.push(txt)
    firstConvIndex += 1
  }

  let turnOpen = false
  let step = 0
  const callSeqById = new Map<string, number>()

  const openTurn = (ts: number): void => {
    if (turnOpen) return
    turn += 1
    step = 1
    turnOpen = true
    pushEvent({ type: 'turn/start', data: { turn } }, ts)
    pushEvent({ type: 'step/start', data: { turn, step } }, ts)
    if (!systemHeadEmitted) {
      systemHeadEmitted = true
      const sysContent = leadingSystemTexts.length > 0
        ? [{ type: 'text', text: leadingSystemTexts.join('\n\n') }]
        : []
      pushEvent(
        {
          type: 'system/message',
          data: {
            turn,
            step,
            message: {
              id: randomUUID(),
              role: 'system',
              content: sysContent,
              source: { kind: 'system-prompt' },
            },
          },
          surfaceOp: 'append',
        },
        ts,
      )
    }
  }

  const closeTurn = (ts: number): void => {
    if (!turnOpen) return
    pushEvent({ type: 'step/end', data: { turn, step } }, ts)
    pushEvent({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }, ts)
    turnOpen = false
    if (!titleEmitted && options.title && options.title.trim().length > 0) {
      titleEmitted = true
      pushEvent(
        {
          type: 'session/title',
          data: {
            title: options.title.trim(),
            messageSeqs: [],
            source: { kind: 'user' },
          },
        },
        ts,
      )
    }
  }

  for (let i = firstConvIndex; i < messages.length; i += 1) {
    const msg = messages[i]!
    const ts = advanceTime(msg.timestamp)

    if (msg.role === 'system') {
      // Mid-conversation system messages cannot be appended as system/message in DSH v4;
      // skip them safely to keep the session log strictly valid for Session.create().
      continue
    }

    if (msg.role === 'user') {
      if (turnOpen) closeTurn(ts)
      openTurn(ts)
      pushEvent(
        {
          type: 'user/message',
          data: {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: msg.content }],
            source: { kind: 'user' },
          },
          surfaceOp: 'append',
        },
        ts,
      )
      continue
    }

    if (msg.role === 'assistant') {
      openTurn(ts)
      const contentBlocks: Array<Record<string, unknown>> = []
      if (msg.reasoning && msg.reasoning.length > 0) {
        contentBlocks.push({ type: 'reasoning', text: msg.reasoning })
      }
      if (msg.content.length > 0 || (!msg.reasoning && (!msg.toolCalls || msg.toolCalls.length === 0))) {
        contentBlocks.push({ type: 'text', text: msg.content })
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          contentBlocks.push({
            type: 'tool-call',
            id: tc.callId,
            name: tc.name,
            arguments: tc.arguments,
          })
        }
      }
      pushEvent(
        {
          type: 'assistant/message',
          data: {
            turn,
            step,
            message: {
              id: randomUUID(),
              role: 'assistant',
              content: contentBlocks,
              source: modelSource,
            },
            stream: [],
          },
          surfaceOp: 'append',
        },
        ts,
      )
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          const callSeq = pushEvent(
            {
              type: 'tool/call',
              data: {
                turn,
                step,
                callId: tc.callId,
                name: tc.name,
                arguments: tc.arguments,
              },
            },
            ts,
          )
          callSeqById.set(tc.callId, callSeq)
        }
      }
      continue
    }

    if (msg.role === 'tool' && msg.toolResult) {
      openTurn(ts)
      const callSeq = callSeqById.get(msg.toolResult.callId)
      pushEvent(
        {
          type: 'tool/result',
          data: {
            turn,
            step,
            message: {
              id: randomUUID(),
              role: 'tool',
              content: [{ type: 'text', text: msg.toolResult.content }],
              isError: Boolean(msg.toolResult.isError),
              source: { kind: 'tool', callId: msg.toolResult.callId },
              toolCallId: msg.toolResult.callId,
            },
          },
          surfaceOp: 'append',
          ...(callSeq !== undefined ? { sourceEventSeqs: [callSeq] } : {}),
        },
        ts,
      )
    }
  }

  // If the entire session only contained leading system messages, emit one turn so the head is persisted.
  if (!turnOpen && leadingSystemTexts.length > 0 && events.length === 0) {
    openTurn(currentTime)
  }

  if (turnOpen) {
    closeTurn(currentTime)
  }

  if (!titleEmitted && options.title && options.title.trim().length > 0) {
    titleEmitted = true
    pushEvent(
      {
        type: 'session/title',
        data: {
          title: options.title.trim(),
          messageSeqs: [],
          source: { kind: 'user' },
        },
      },
      currentTime,
    )
  }

  return { events, nextSeq: seq }
}

/**
 * Encode header + events into canonical NDJSON UTF-8 bytes, optionally Zstd-compressed.
 *
 * For `zstd`, emits an independent first Zstd frame containing ONLY the header line
 * followed by a second Zstd frame for events, satisfying DSH's `assertZstdHeaderFrame()`.
 */
export function encodeV4Log(
  header: SessionFormatHeaderV4,
  events: readonly SessionFormatEventV4[],
  compression: 'zstd' | 'none' = 'zstd',
): Buffer {
  const headerBuf = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8')
  const eventsBuf = events.length > 0
    ? Buffer.from(`${events.map((ev) => JSON.stringify(ev)).join('\n')}\n`, 'utf8')
    : Buffer.alloc(0)

  if (compression !== 'zstd') {
    return eventsBuf.length > 0 ? Buffer.concat([headerBuf, eventsBuf]) : headerBuf
  }

  const headerFrame = Buffer.from(zstdCompressSync(headerBuf))
  if (eventsBuf.length === 0) {
    return headerFrame
  }
  const eventsFrame = Buffer.from(zstdCompressSync(eventsBuf))
  return Buffer.concat([headerFrame, eventsFrame])
}

/** Decode and verify a v4 `.jsonl` or `.jsonl.zstd` payload with bounded output & record caps. */
export function decodeV4Log(
  rawBytes: Buffer,
  isZstd: boolean,
  options: { readonly maxOutputBytes?: number; readonly maxRecords?: number } = {},
): { readonly header: SessionFormatHeaderV4; readonly events: SessionFormatEventV4[] } {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_JSONL_RECORDS
  const plain = isZstd ? decompressZstdBounded(rawBytes, maxOutputBytes) : rawBytes
  if (plain.length > maxOutputBytes) {
    throw new SecurityError(
      'FILE_TOO_LARGE',
      `Session payload exceeds safety size limit (${plain.length} > ${maxOutputBytes} bytes)`,
    )
  }
  const text = plain.toString('utf8')
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
  if (lines.length === 0) {
    throw new Error('Empty v4 session artifact')
  }
  if (lines.length > maxRecords) {
    throw new SecurityError(
      'TOO_MANY_RECORDS',
      `Session artifact exceeds record limit (${lines.length} > ${maxRecords})`,
    )
  }
  const header = JSON.parse(lines[0]!) as SessionFormatHeaderV4
  if (header.type !== 'session' || header.version !== SESSION_FORMAT_VERSION_V4 || typeof header.id !== 'string') {
    throw new Error(`Invalid v4 session header: version=${String((header as { version?: unknown }).version)}`)
  }
  const events: SessionFormatEventV4[] = []
  let prevSeq = -1
  for (let i = 1; i < lines.length; i += 1) {
    const ev = JSON.parse(lines[i]!) as SessionFormatEventV4
    if (typeof ev.type !== 'string' || typeof ev.seq !== 'number' || ev.seq <= prevSeq) {
      throw new Error(`Corrupt v4 event at line ${i + 1}: non-monotonic seq=${String(ev.seq)}`)
    }
    prevSeq = ev.seq
    events.push(ev)
  }
  return { header, events }
}

export async function readV4SessionFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_FILE_BYTES,
): Promise<{ readonly header: SessionFormatHeaderV4; readonly events: SessionFormatEventV4[] }> {
  const raw = await readFileBounded(filePath, maxBytes)
  const isZstd = filePath.endsWith('.zstd') || (raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd)
  return decodeV4Log(raw, isZstd, { maxOutputBytes: maxBytes })
}

async function writeAtomicInRoot(rootDir: string, filePath: string, bytes: Buffer, exclusive = false): Promise<string> {
  const safePath = await ensureSafeWriteTarget(rootDir, filePath)
  const tmpPath = `${safePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, bytes, { mode: 0o600, flag: 'wx' })
  if (exclusive) {
    // Publish without replacing a target concurrently created after enumeration.
    try {
      await link(tmpPath, safePath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV') throw err
      // Some removable volumes have no hard links. Only clean up a file we created.
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
      const file = await open(safePath, flags, 0o600)
      try {
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally {
          await file.close()
        }
      } catch (writeError) {
        await unlink(safePath)
        throw writeError
      }
    } finally {
      await unlink(tmpPath)
    }
  } else {
    await rename(tmpPath, safePath)
  }
  return safePath
}

function sessionLockKey(dshHome: string, sessionId: string): string {
  return `v4-session:${resolve(sessionsRootDir(dshHome))}:${sanitizeSessionDirName(sessionId)}`
}

/**
 * Persist a brand-new v4 session either through DSH's live host persistence
 * (`ctx.sessionPersistence` + `ctx.workspaceRegistry`) or directly to the 3-tier layout
 * `$DSH_HOME/sessions/<projectDir>/<encodedId>/session.v4.jsonl.zstd`, serialized per
 * target session with symlink-safe directory validation and read-back verification.
 */
export async function persistNewV4Session(params: {
  readonly onPersisted?: (lastSeq: number, path?: string) => void | Promise<void>
  readonly dshHome: string
  readonly targetSessionId: string
  readonly session: DiscoveredSession
  readonly compression: 'zstd' | 'none'
  readonly hostPersistence?: HostSessionPersistence
}): Promise<{ readonly artifactPath?: string; readonly lastSeq: number }> {
  return await withPathLock(sessionLockKey(params.dshHome, params.targetSessionId), async () => {
    const resolvedWorkspaceCwd = params.hostPersistence?.resolveWorkspaceCwd
      ? await params.hostPersistence.resolveWorkspaceCwd(params.session.cwd)
      : undefined
    // Preserve original cross-platform cwd in header even when local directory is missing
    const headerCwd = resolvedWorkspaceCwd ?? params.session.cwd

    const header = buildV4Header(params.targetSessionId, params.session, headerCwd)
    const { events, nextSeq } = buildV4Events(params.session.messages, {
      title: params.session.title,
      source: params.session.source,
      includeTitle: true,
      includeSystemHead: true,
      startSeq: 0,
      startTurn: 0,
    })

    if (params.hostPersistence?.createSession) {
      await params.hostPersistence.createSession(header, events)
      await params.onPersisted?.(nextSeq - 1)
      if (params.hostPersistence.attachSession) {
        await params.hostPersistence.attachSession(params.targetSessionId, {
          source: params.session.source,
          sourceSessionId: params.session.sourceSessionId,
          title: params.session.title,
          cwd: header.cwd,
        })
      }
      return { lastSeq: nextSeq - 1 }
    }

    const root = sessionsRootDir(params.dshHome)
    const outPath = sessionArtifactPath(params.dshHome, params.targetSessionId, params.compression, header.cwd)
    const payload = encodeV4Log(header, events, params.compression)
    const safeOutPath = await writeAtomicInRoot(root, outPath, payload, true)

    // Read-back verification to guarantee valid Zstd/JSONL roundtrip.
    const verified = await readV4SessionFile(safeOutPath)
    if (verified.header.id !== params.targetSessionId || verified.events.length !== events.length) {
      throw new Error(`Read-back verification failed for ${safeOutPath}`)
    }

    await params.onPersisted?.(nextSeq - 1, safeOutPath)
    if (params.hostPersistence?.attachSession) {
      await params.hostPersistence.attachSession(params.targetSessionId, {
        source: params.session.source,
        sourceSessionId: params.session.sourceSessionId,
        title: params.session.title,
        cwd: header.cwd,
        artifactPath: safeOutPath,
      })
    }

    return { artifactPath: safeOutPath, lastSeq: nextSeq - 1 }
  })
}

/**
 * Incrementally append newly arrived messages to an already-imported v4 session
 * inside a per-session async mutex to prevent concurrent read-modify-write lost updates.
 */
export async function appendV4SessionMessages(params: {
  readonly dshHome: string
  readonly targetSessionId: string
  readonly newMessages: readonly NormalizedMessage[]
  readonly startSeq: number
  readonly compression: 'zstd' | 'none'
  readonly cwd?: string
  readonly source?: ImportSourceId | string
  readonly hostPersistence?: HostSessionPersistence
}): Promise<{ readonly artifactPath?: string; readonly lastSeq: number }> {
  return await withPathLock(sessionLockKey(params.dshHome, params.targetSessionId), async () => {
    if (params.hostPersistence?.appendEvents) {
      const { events, nextSeq } = buildV4Events(params.newMessages, {
        source: params.source,
        startSeq: params.startSeq,
        startTurn: 0, // Relative turns, rebased by the native write handle.
        includeTitle: false,
        includeSystemHead: false,
      })
      const persisted = await params.hostPersistence.appendEvents(params.targetSessionId, events)
      return { lastSeq: persisted ?? nextSeq - 1 }
    }

    const root = sessionsRootDir(params.dshHome)
    const found = await findExistingSessionArtifact(
      params.dshHome,
      params.targetSessionId,
      params.compression,
      params.cwd,
    )
    if (!found) {
      throw new Error(`Existing v4 session artifact not found for ${params.targetSessionId}`)
    }

    // Ensure target path has no symlink redirection before reading & replacing.
    const safeExistingPath = await ensureSafeWriteTarget(root, found.filePath)
    const existing = await readV4SessionFile(safeExistingPath)
    const baseSeq = existing.events.length > 0 ? existing.events[existing.events.length - 1]!.seq + 1 : 0
    const maxTurn = existing.events.reduce((acc, ev) => {
      const t = typeof (ev.data as { turn?: unknown })?.turn === 'number'
        ? (ev.data as { turn: number }).turn
        : 0
      return Math.max(acc, t)
    }, 0)

    const { events: appended, nextSeq } = buildV4Events(params.newMessages, {
      source: params.source,
      startSeq: baseSeq,
      startTurn: maxTurn,
      includeTitle: false,
      includeSystemHead: false,
    })
    const combined = [...existing.events, ...appended]
    const payload = encodeV4Log(existing.header, combined, found.compression)
    const writtenPath = await writeAtomicInRoot(root, found.filePath, payload)

    const verified = await readV4SessionFile(writtenPath)
    if (verified.events.length !== combined.length) {
      throw new Error(`Append read-back verification failed for ${writtenPath}`)
    }

    return { artifactPath: writtenPath, lastSeq: nextSeq - 1 }
  })
}

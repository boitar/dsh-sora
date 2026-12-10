/**
 * Native DSH v0.2.2-rc.5 `session-persistence-jsonl` v4 serializer, compressor,
 * incremental appender, and read-back verifier.
 *
 * Uses Node >= 24.9.0 built-in `node:zlib` (`zstdCompressSync` / `zstdDecompressSync`)
 * with zero external native dependencies. When running inside a DSH host context,
 * prefers delegating to `hostPersistence` (`ctx.sessionPersistence` / `attachSession`).
 * @module @dsh-mygo/dsh-session-import/core/v4-writer
 */

import { mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { readFileBounded, sanitizeSessionDirName } from './security.ts'
import type {
  DiscoveredSession,
  HostSessionPersistence,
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

export function sessionArtifactPath(
  dshHome: string,
  sessionId: string,
  compression: 'zstd' | 'none' = 'zstd',
): string {
  const dirName = sanitizeSessionDirName(sessionId)
  const fileName = compression === 'zstd' ? V4_ZSTD_FILENAME : V4_PLAIN_FILENAME
  return join(sessionsRootDir(dshHome), dirName, fileName)
}

/** List all existing session directory IDs already mounted in `$DSH_HOME/sessions/`. */
export async function listExistingTargetSessionIds(dshHome: string): Promise<Set<string>> {
  const ids = new Set<string>()
  const root = sessionsRootDir(dshHome)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return ids
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      ids.add(entry.name)
    } else if (entry.isFile()) {
      const stripped = entry.name
        .replace(/\.v\d+\.jsonl\.zstd$/, '')
        .replace(/\.jsonl\.zstd$/, '')
        .replace(/\.v\d+\.jsonl$/, '')
        .replace(/\.jsonl$/, '')
      if (stripped.length > 0) ids.add(stripped)
    }
  }
  return ids
}

export function buildV4Header(
  targetSessionId: string,
  session: DiscoveredSession,
): SessionFormatHeaderV4 {
  return {
    type: 'session',
    version: SESSION_FORMAT_VERSION_V4,
    id: targetSessionId,
    createdAt: Number.isSafeInteger(session.createdAt) && session.createdAt >= 0
      ? session.createdAt
      : Date.now(),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    isSeeded: false,
    delegationDepth: 0,
  }
}

/**
 * Convert normalized messages into DSH v4 `SessionFormatEvent` records using
 * official `KNOWN_SESSION_EVENT_TYPES` (`session/title`, `turn/start`, `step/start`,
 * `user/message`, `assistant/message`, `system/message`, `tool/call`, `tool/result`,
 * `step/end`, `turn/end`).
 */
export function buildV4Events(
  messages: readonly NormalizedMessage[],
  options: {
    readonly title?: string
    readonly startSeq?: number
    readonly startTurn?: number
    readonly includeTitle?: boolean
  } = {},
): { readonly events: SessionFormatEventV4[]; readonly nextSeq: number } {
  let seq = options.startSeq ?? 0
  let turn = options.startTurn ?? 0
  const events: SessionFormatEventV4[] = []

  const firstTime = messages[0]?.timestamp ?? Date.now()
  if (options.includeTitle && options.title && options.title.trim().length > 0) {
    events.push({
      type: 'session/title',
      seq: seq++,
      time: firstTime,
      data: { title: options.title.trim() },
    })
  }

  let turnOpen = false
  let step = 0

  const openTurn = (ts: number): void => {
    if (turnOpen) return
    turn += 1
    step = 1
    turnOpen = true
    events.push({
      type: 'turn/start',
      seq: seq++,
      time: ts,
      data: { turn },
    })
    events.push({
      type: 'step/start',
      seq: seq++,
      time: ts,
      data: { turn, step },
    })
  }

  const closeTurn = (ts: number): void => {
    if (!turnOpen) return
    events.push({
      type: 'step/end',
      seq: seq++,
      time: ts,
      data: { turn, step },
    })
    events.push({
      type: 'turn/end',
      seq: seq++,
      time: ts,
      data: { turn, reason: 'completed' },
    })
    turnOpen = false
  }

  for (const msg of messages) {
    const ts = Number.isSafeInteger(msg.timestamp) && msg.timestamp >= 0 ? msg.timestamp : Date.now()

    if (msg.role === 'system') {
      openTurn(ts)
      events.push({
        type: 'system/message',
        seq: seq++,
        time: ts,
        data: {
          turn,
          step,
          message: { role: 'system', content: msg.content },
        },
      })
      continue
    }

    if (msg.role === 'user') {
      if (turnOpen) closeTurn(ts)
      openTurn(ts)
      events.push({
        type: 'user/message',
        seq: seq++,
        time: ts,
        data: {
          role: 'user',
          content: msg.content,
          source: 'human',
          timestamp: ts,
        },
      })
      continue
    }

    if (msg.role === 'assistant') {
      openTurn(ts)
      const assistantMessage: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content,
      }
      if (msg.reasoning) {
        assistantMessage.reasoning = msg.reasoning
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        assistantMessage.toolCalls = msg.toolCalls.map((tc) => ({
          id: tc.callId,
          name: tc.name,
          arguments: tc.arguments,
        }))
      }
      events.push({
        type: 'assistant/message',
        seq: seq++,
        time: ts,
        data: {
          turn,
          step,
          message: assistantMessage,
          stream: [],
        },
      })
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          events.push({
            type: 'tool/call',
            seq: seq++,
            time: ts,
            data: {
              turn,
              step,
              callId: tc.callId,
              name: tc.name,
              arguments: tc.arguments,
            },
          })
        }
      }
      continue
    }

    if (msg.role === 'tool' && msg.toolResult) {
      openTurn(ts)
      events.push({
        type: 'tool/result',
        seq: seq++,
        time: ts,
        data: {
          turn,
          step,
          message: {
            role: 'toolResult',
            toolCallId: msg.toolResult.callId,
            toolName: msg.toolResult.name ?? 'tool',
            content: msg.toolResult.content,
            isError: Boolean(msg.toolResult.isError),
          },
        },
      })
    }
  }

  if (turnOpen) {
    const endTs = messages[messages.length - 1]?.timestamp ?? Date.now()
    closeTurn(endTs)
  }

  return { events, nextSeq: seq }
}

/** Encode header + events into canonical NDJSON UTF-8 bytes, optionally Zstd-compressed. */
export function encodeV4Log(
  header: SessionFormatHeaderV4,
  events: readonly SessionFormatEventV4[],
  compression: 'zstd' | 'none' = 'zstd',
): Buffer {
  const lines = [JSON.stringify(header)]
  for (const ev of events) {
    lines.push(JSON.stringify(ev))
  }
  const ndjson = Buffer.from(`${lines.join('\n')}\n`, 'utf8')
  return compression === 'zstd' ? Buffer.from(zstdCompressSync(ndjson)) : ndjson
}

/** Decode and verify a v4 `.jsonl` or `.jsonl.zstd` payload. */
export function decodeV4Log(
  rawBytes: Buffer,
  isZstd: boolean,
): { readonly header: SessionFormatHeaderV4; readonly events: SessionFormatEventV4[] } {
  const plain = isZstd ? Buffer.from(zstdDecompressSync(rawBytes)) : rawBytes
  const text = plain.toString('utf8')
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
  if (lines.length === 0) {
    throw new Error('Empty v4 session artifact')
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
): Promise<{ readonly header: SessionFormatHeaderV4; readonly events: SessionFormatEventV4[] }> {
  const raw = await readFileBounded(filePath)
  const isZstd = filePath.endsWith('.zstd') || (raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd)
  return decodeV4Log(raw, isZstd)
}

async function writeAtomic(filePath: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, bytes, { mode: 0o600 })
  await rename(tmpPath, filePath)
}

/**
 * Persist a brand-new v4 session either through DSH's live host persistence
 * (`ctx.sessionPersistence` / `attachSession`) or directly to `$DSH_HOME/sessions/<id>/session.v4.jsonl.zstd`,
 * followed by a read-back integrity check.
 */
export async function persistNewV4Session(params: {
  readonly dshHome: string
  readonly targetSessionId: string
  readonly session: DiscoveredSession
  readonly compression: 'zstd' | 'none'
  readonly hostPersistence?: HostSessionPersistence
}): Promise<{ readonly artifactPath?: string; readonly lastSeq: number }> {
  const header = buildV4Header(params.targetSessionId, params.session)
  const { events, nextSeq } = buildV4Events(params.session.messages, {
    title: params.session.title,
    includeTitle: true,
    startSeq: 0,
    startTurn: 0,
  })

  if (params.hostPersistence?.createSession) {
    await params.hostPersistence.createSession(header, events)
    if (params.hostPersistence.attachSession) {
      await params.hostPersistence.attachSession(params.targetSessionId, {
        source: params.session.source,
        sourceSessionId: params.session.sourceSessionId,
        title: params.session.title,
      })
    }
    return { lastSeq: nextSeq - 1 }
  }

  const outPath = sessionArtifactPath(params.dshHome, params.targetSessionId, params.compression)
  const payload = encodeV4Log(header, events, params.compression)
  await writeAtomic(outPath, payload)

  // Read-back verification to guarantee valid Zstd/JSONL roundtrip.
  const verified = await readV4SessionFile(outPath)
  if (verified.header.id !== params.targetSessionId || verified.events.length !== events.length) {
    throw new Error(`Read-back verification failed for ${outPath}`)
  }

  if (params.hostPersistence?.attachSession) {
    await params.hostPersistence.attachSession(params.targetSessionId, {
      source: params.session.source,
      sourceSessionId: params.session.sourceSessionId,
      title: params.session.title,
      artifactPath: outPath,
    })
  }

  return { artifactPath: outPath, lastSeq: nextSeq - 1 }
}

/**
 * Incrementally append newly arrived messages to an already-imported v4 session.
 */
export async function appendV4SessionMessages(params: {
  readonly dshHome: string
  readonly targetSessionId: string
  readonly newMessages: readonly NormalizedMessage[]
  readonly startSeq: number
  readonly compression: 'zstd' | 'none'
  readonly hostPersistence?: HostSessionPersistence
}): Promise<{ readonly artifactPath?: string; readonly lastSeq: number }> {
  if (params.hostPersistence?.appendEvents) {
    const { events, nextSeq } = buildV4Events(params.newMessages, {
      startSeq: params.startSeq,
      startTurn: Math.max(1, Math.floor(params.startSeq / 4) + 1),
      includeTitle: false,
    })
    await params.hostPersistence.appendEvents(params.targetSessionId, events)
    return { lastSeq: nextSeq - 1 }
  }

  // Locate existing v4 file (preferring requested compression, falling back to the other).
  const preferredPath = sessionArtifactPath(params.dshHome, params.targetSessionId, params.compression)
  const altPath = sessionArtifactPath(
    params.dshHome,
    params.targetSessionId,
    params.compression === 'zstd' ? 'none' : 'zstd',
  )

  let existingPath = preferredPath
  let compressionToWrite: 'zstd' | 'none' = params.compression
  try {
    await stat(preferredPath)
  } catch {
    await stat(altPath)
    existingPath = altPath
    compressionToWrite = existingPath.endsWith('.zstd') ? 'zstd' : 'none'
  }

  const existing = await readV4SessionFile(existingPath)
  const baseSeq = existing.events.length > 0 ? existing.events[existing.events.length - 1]!.seq + 1 : 0
  const maxTurn = existing.events.reduce((acc, ev) => {
    const t = typeof (ev.data as { turn?: unknown })?.turn === 'number'
      ? (ev.data as { turn: number }).turn
      : 0
    return Math.max(acc, t)
  }, 0)

  const { events: appended, nextSeq } = buildV4Events(params.newMessages, {
    startSeq: baseSeq,
    startTurn: maxTurn,
    includeTitle: false,
  })
  const combined = [...existing.events, ...appended]
  const payload = encodeV4Log(existing.header, combined, compressionToWrite)
  await writeAtomic(existingPath, payload)

  const verified = await readV4SessionFile(existingPath)
  if (verified.events.length !== combined.length) {
    throw new Error(`Append read-back verification failed for ${existingPath}`)
  }

  return { artifactPath: existingPath, lastSeq: nextSeq - 1 }
}

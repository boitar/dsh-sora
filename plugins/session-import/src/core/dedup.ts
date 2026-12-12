/**
 * Idempotent deduplication and incremental append detection based on
 * `(source, sourceSessionId)` + SHA-256 message-prefix fingerprint.
 * @module @dsh-sora/dsh-session-import/core/dedup
 */

import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ensureSafeWriteTarget, withPathLock } from './security.ts'
import type {
  DedupIndexEntry,
  DedupIndexFile,
  DiscoveredSession,
  ImportSourceId,
  ImportStatus,
  NormalizedMessage,
} from './types.ts'

export const DEDUP_INDEX_FILENAME = 'session-import-index.json'

/** Build the composite dedup key `(source, sourceSessionId)`. */
export function makeDedupKey(source: ImportSourceId, sourceSessionId: string): string {
  return `${source}:${sourceSessionId}`
}

/**
 * Compute a deterministic SHA-256 prefix fingerprint over the first `count`
 * normalized messages. Timestamps are intentionally excluded so re-parsing
 * deterministic message content stays stable across runs.
 */
export function computePrefixFingerprint(
  messages: readonly NormalizedMessage[],
  count: number = messages.length,
): string {
  const hash = createHash('sha256')
  const limit = Math.min(Math.max(0, count), messages.length)
  hash.update(`count:${limit}\n`)
  for (let i = 0; i < limit; i += 1) {
    const m = messages[i]!
    const canonical = JSON.stringify({
      role: m.role,
      content: m.content,
      reasoning: m.reasoning ?? '',
      toolCalls: (m.toolCalls ?? []).map((tc) => ({
        callId: tc.callId,
        name: tc.name,
        arguments: tc.arguments,
      })),
      toolResult: m.toolResult
        ? {
            callId: m.toolResult.callId,
            name: m.toolResult.name ?? '',
            content: m.toolResult.content,
            isError: Boolean(m.toolResult.isError),
          }
        : null,
    })
    hash.update(canonical)
    hash.update('\n')
  }
  return hash.digest('hex')
}

/** Generate a deterministic, collision-resistant target DSH session ID. */
export function deriveTargetSessionId(
  source: ImportSourceId,
  sourceSessionId: string,
  divergedSuffix?: string,
): string {
  if (source === 'dsh' && !divergedSuffix) {
    const safe = sourceSessionId.replace(/[^A-Za-z0-9._-]/g, '_')
    if (safe.length > 0 && safe !== '.' && safe !== '..') {
      return safe.slice(0, 96)
    }
  }
  const digest = createHash('sha256')
    .update(`${source}:${sourceSessionId}${divergedSuffix ? `:${divergedSuffix}` : ''}`)
    .digest('hex')
    .slice(0, 16)
  return `imp-${source}-${digest}`
}

export interface ClassificationResult {
  readonly status: ImportStatus
  readonly existingCount: number
  readonly targetSessionId?: string
  readonly diverged: boolean
}

/**
 * Classify a discovered session against the persisted dedup index and existing
 * target session IDs in `$DSH_HOME/sessions/`.
 */
export function classifySession(
  session: DiscoveredSession,
  index: DedupIndexFile,
  existingTargetIds: ReadonlySet<string>,
): ClassificationResult {
  const key = makeDedupKey(session.source, session.sourceSessionId)
  const entry = index.entries[key]

  if (entry && existingTargetIds.has(entry.targetSessionId)) {
    if (entry.pendingAttach) {
      return { status: 'new', existingCount: entry.messageCount, targetSessionId: entry.targetSessionId, diverged: false }
    }
    const total = session.messages.length
    if (total === entry.messageCount) {
      const currentHash = computePrefixFingerprint(session.messages, total)
      if (currentHash === entry.prefixHash) {
        return {
          status: 'imported',
          existingCount: entry.messageCount,
          targetSessionId: entry.targetSessionId,
          diverged: false,
        }
      }
      return {
        status: 'new',
        existingCount: 0,
        diverged: true,
      }
    }

    if (total > entry.messageCount) {
      const prefixHash = computePrefixFingerprint(session.messages, entry.messageCount)
      if (prefixHash === entry.prefixHash) {
        return {
          status: 'appendable',
          existingCount: entry.messageCount,
          targetSessionId: entry.targetSessionId,
          diverged: false,
        }
      }
      return {
        status: 'new',
        existingCount: 0,
        diverged: true,
      }
    }

    // Source shrank or was rewritten; treat as a diverged new session to never overwrite history.
    return {
      status: 'new',
      existingCount: 0,
      diverged: true,
    }
  }

  // For DSH source backups, also guard against duplicating a sessionId already mounted in target $DSH_HOME/sessions.
  if (session.source === 'dsh' && existingTargetIds.has(session.sourceSessionId)) {
    return {
      status: 'imported',
      existingCount: session.messages.length,
      targetSessionId: session.sourceSessionId,
      diverged: false,
    }
  }

  return {
    status: 'new',
    existingCount: 0,
    diverged: false,
  }
}

export function indexFilePath(dshHome: string): string {
  return join(dshHome, DEDUP_INDEX_FILENAME)
}

export async function loadDedupIndex(dshHome: string): Promise<DedupIndexFile> {
  const filePath = indexFilePath(dshHome)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DedupIndexFile>
    if (parsed && parsed.schemaVersion === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return {
        schemaVersion: 1,
        entries: { ...parsed.entries },
      }
    }
  } catch {
    // Missing or corrupt index gracefully initializes empty.
  }
  return { schemaVersion: 1, entries: {} }
}

export async function saveDedupIndex(dshHome: string, index: DedupIndexFile): Promise<void> {
  const safePath = await ensureSafeWriteTarget(dshHome, indexFilePath(dshHome))
  const tmpPath = `${safePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(index, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmpPath, safePath)
}

/**
 * Run a read-modify-write update against `$DSH_HOME/session-import-index.json`
 * inside a canonical path mutex so concurrent imports never drop each other's entries.
 */
export async function updateDedupIndexLocked(
  dshHome: string,
  mutator: (current: DedupIndexFile) => DedupIndexFile,
): Promise<DedupIndexFile> {
  const lockKey = `dedup-index:${resolve(indexFilePath(dshHome))}`
  return await withPathLock(lockKey, async () => {
    const current = await loadDedupIndex(dshHome)
    const next = mutator(current)
    await saveDedupIndex(dshHome, next)
    return next
  })
}

export function upsertDedupEntry(
  index: DedupIndexFile,
  entry: DedupIndexEntry,
): DedupIndexFile {
  const key = makeDedupKey(entry.source, entry.sourceSessionId)
  return {
    schemaVersion: 1,
    entries: {
      ...index.entries,
      [key]: entry,
    },
  }
}

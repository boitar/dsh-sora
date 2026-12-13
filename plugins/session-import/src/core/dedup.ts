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
  ScannedSessionDescriptor,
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
    if (entry.inProgress) {
      return { status: 'new', existingCount: 0, targetSessionId: entry.targetSessionId, diverged: false }
    }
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

export type SummaryClassificationOutcome =
  | { readonly resolved: true; readonly result: ClassificationResult }
  | { readonly resolved: false }

/**
 * Fast-path classification on a lightweight `ScannedSessionDescriptor` (without
 * holding full `messages[]` in memory).
 *
 * Guarantees zero false positives/negatives:
 * - Unimported sessions immediately resolve to `new` (or `imported` for live DSH IDs).
 * - Unchanged single-file imported sessions whose `(size, mtimeMs, headSignature)`
 *   match the dedup index immediately resolve to `imported`.
 * - Modified or legacy already-imported sessions return `{ resolved: false }` so the
 *   caller loads ONLY that session's full messages and runs exact `classifySession`.
 */
export function classifySessionSummary(
  descriptor: ScannedSessionDescriptor,
  index: DedupIndexFile,
  existingTargetIds: ReadonlySet<string>,
): SummaryClassificationOutcome {
  const key = makeDedupKey(descriptor.source, descriptor.sourceSessionId)
  const entry = index.entries[key]

  if (entry && existingTargetIds.has(entry.targetSessionId)) {
    if (entry.inProgress) {
      return {
        resolved: true,
        result: {
          status: 'new',
          existingCount: 0,
          targetSessionId: entry.targetSessionId,
          diverged: false,
        },
      }
    }
    if (entry.pendingAttach) {
      return {
        resolved: true,
        result: {
          status: 'new',
          existingCount: entry.messageCount,
          targetSessionId: entry.targetSessionId,
          diverged: false,
        },
      }
    }

    // Fast path 1: exact prefixHash already computed during lightweight parse (e.g. small file)
    if (descriptor.prefixHash !== undefined && descriptor.messageCount === entry.messageCount) {
      if (descriptor.prefixHash === entry.prefixHash) {
        return {
          resolved: true,
          result: {
            status: 'imported',
            existingCount: entry.messageCount,
            targetSessionId: entry.targetSessionId,
            diverged: false,
          },
        }
      }
      return {
        resolved: true,
        result: {
          status: 'new',
          existingCount: 0,
          diverged: true,
        },
      }
    }

    // Fast path 2a: SQLite per-session full-content signature (immune to unrelated sessions
    // changing the shared `.db` file size/mtime/WAL).
    if (
      (descriptor.source === 'opencode' || descriptor.source === 'pi-desktop')
      && entry.headSignature !== undefined
      && descriptor.headSignature !== undefined
      && descriptor.headSignature.startsWith('full:')
      && descriptor.headSignature === entry.headSignature
      && descriptor.messageCount === entry.messageCount
    ) {
      return {
        resolved: true,
        result: {
          status: 'imported',
          existingCount: entry.messageCount,
          targetSessionId: entry.targetSessionId,
          diverged: false,
        },
      }
    }

    // Fast path 2b: unchanged single-file JSONL/Zstd metadata + full-file SHA-256 signature
    if (
      descriptor.source !== 'opencode'
      && descriptor.source !== 'pi-desktop'
      && entry.sourceSize !== undefined
      && entry.sourceMtimeMs !== undefined
      && entry.headSignature !== undefined
      && descriptor.headSignature !== undefined
      && descriptor.sourceFiles
      && descriptor.sourceFiles.length === 1
    ) {
      const meta = descriptor.sourceFiles[0]!
      if (
        meta.size === entry.sourceSize
        && meta.mtimeMs === entry.sourceMtimeMs
        && descriptor.headSignature === entry.headSignature
        && descriptor.messageCount === entry.messageCount
      ) {
        return {
          resolved: true,
          result: {
            status: 'imported',
            existingCount: entry.messageCount,
            targetSessionId: entry.targetSessionId,
            diverged: false,
          },
        }
      }
    }

    // Modified or legacy index entry: require exact full-message SHA-256 verification.
    return { resolved: false }
  }

  if (descriptor.source === 'dsh' && existingTargetIds.has(descriptor.sourceSessionId)) {
    return {
      resolved: true,
      result: {
        status: 'imported',
        existingCount: descriptor.messageCount,
        targetSessionId: descriptor.sourceSessionId,
        diverged: false,
      },
    }
  }

  return {
    resolved: true,
    result: {
      status: 'new',
      existingCount: 0,
      diverged: false,
    },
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

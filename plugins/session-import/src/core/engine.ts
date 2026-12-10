/**
 * Multi-source session import engine: orchestrates read-only scanning across
 * all 6 providers, SHA-256 prefix deduplication, incremental appending, and
 * DSH v4 `.jsonl.zstd` / host persistence commits.
 * @module @dsh-mygo/dsh-session-import/core/engine
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ALL_PROVIDERS, ALL_SOURCES } from '../providers/index.ts'
import {
  classifySession,
  computePrefixFingerprint,
  deriveTargetSessionId,
  loadDedupIndex,
  makeDedupKey,
  updateDedupIndexLocked,
  upsertDedupEntry,
} from './dedup.ts'
import { assertSafeScanRoot, DEFAULT_MAX_FILE_BYTES, withPathLock } from './security.ts'
import type {
  DiscoveredSession,
  ImportBatchOptions,
  ImportBatchResult,
  ImportItemResult,
  ImportSourceId,
  ImportStatus,
  ProviderScanContext,
  ScannedSessionItem,
  ScanResult,
  ScanWarning,
  SessionProvider,
} from './types.ts'
import {
  appendV4SessionMessages,
  listExistingTargetSessionIds,
  persistNewV4Session,
} from './v4-writer.ts'

export interface EngineScanOptions {
  readonly dshHome?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly sources?: readonly ImportSourceId[]
  readonly customDir?: string
  readonly maxFileBytes?: number
}

export class SessionImportEngine {
  private readonly providers: readonly SessionProvider[]
  private lastDiscovered = new Map<string, DiscoveredSession>()

  constructor(providers: readonly SessionProvider[] = ALL_PROVIDERS) {
    this.providers = providers
  }

  /** Scan all enabled sources (or a user-selected custom directory) strictly read-only. */
  async scan(options: EngineScanOptions = {}): Promise<ScanResult> {
    const homeDir = options.homeDir ?? homedir()
    const env = options.env ?? process.env
    const dshHome = options.dshHome ?? env.DSH_HOME ?? join(homeDir, '.dsh')
    const platform = options.platform ?? process.platform
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES

    let safeCustomDir: string | undefined
    if (options.customDir !== undefined) {
      safeCustomDir = await assertSafeScanRoot(options.customDir)
    }

    const enabledSources = options.sources && options.sources.length > 0
      ? new Set<ImportSourceId>(options.sources)
      : new Set<ImportSourceId>(ALL_SOURCES)

    const warnings: ScanWarning[] = []
    const ctx: ProviderScanContext = {
      homeDir,
      dshHome,
      env,
      platform,
      ...(safeCustomDir ? { customDir: safeCustomDir } : {}),
      maxFileBytes,
      warnings,
    }

    const activeProviders = this.providers.filter((p) => enabledSources.has(p.id))
    const discoveredLists = await Promise.all(
      activeProviders.map(async (provider) => {
        try {
          return await provider.scan(ctx)
        } catch (err) {
          warnings.push({
            source: provider.id,
            message: err instanceof Error ? err.message : String(err),
          })
          return [] as DiscoveredSession[]
        }
      }),
    )

    const allDiscovered = discoveredLists.flat()
    const index = await loadDedupIndex(dshHome)
    const existingTargetIds = await listExistingTargetSessionIds(dshHome)

    const countsBySource: Record<ImportSourceId, number> = {
      'pi': 0,
      'pi-desktop': 0,
      'opencode': 0,
      'claude-code': 0,
      'codex': 0,
      'dsh': 0,
    }
    const countsByStatus: Record<ImportStatus, number> = {
      new: 0,
      appendable: 0,
      imported: 0,
    }

    this.lastDiscovered.clear()
    const items: ScannedSessionItem[] = []

    for (const session of allDiscovered) {
      const key = makeDedupKey(session.source, session.sourceSessionId)
      if (this.lastDiscovered.has(key)) continue
      this.lastDiscovered.set(key, session)

      const cls = classifySession(session, index, existingTargetIds)
      countsBySource[session.source] += 1
      countsByStatus[cls.status] += 1

      items.push({
        key,
        source: session.source,
        sourceSessionId: session.sourceSessionId,
        title: session.title,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        messageCount: session.messages.length,
        existingCount: cls.existingCount,
        status: cls.status,
        ...(cls.targetSessionId ? { targetSessionId: cls.targetSessionId } : {}),
        sourcePaths: session.sourcePaths,
      })
    }

    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return { items, warnings, countsBySource, countsByStatus }
  }

  /**
   * Import (or incrementally append) the selected keys from the most recent scan,
   * or an explicit list of discovered sessions. Serializes critical sections per
   * `(dshHome, dedupKey)` and updates the dedup index under an atomic path lock.
   */
  async importSessions(
    options: ImportBatchOptions,
    explicitSessions?: readonly DiscoveredSession[],
  ): Promise<ImportBatchResult> {
    const compression = options.compression ?? 'zstd'

    const targets: DiscoveredSession[] = explicitSessions
      ? [...explicitSessions]
      : (options.keys && options.keys.length > 0
          ? options.keys
              .map((k) => this.lastDiscovered.get(k))
              .filter((s): s is DiscoveredSession => s !== undefined)
          : [...this.lastDiscovered.values()])

    const results: ImportItemResult[] = []
    let imported = 0
    let appended = 0
    let skipped = 0
    let failed = 0

    for (const session of targets) {
      const key = makeDedupKey(session.source, session.sourceSessionId)
      const importKeyLock = `import:${resolve(options.dshHome)}:${key}`

      const itemResult = await withPathLock(importKeyLock, async (): Promise<ImportItemResult> => {
        const index = await loadDedupIndex(options.dshHome)
        const existingTargetIds = await listExistingTargetSessionIds(options.dshHome)
        const cls = classifySession(session, index, existingTargetIds)

        if (cls.status === 'imported') {
          return {
            key,
            source: session.source,
            sourceSessionId: session.sourceSessionId,
            targetSessionId: cls.targetSessionId ?? session.sourceSessionId,
            action: 'skipped',
            addedMessages: 0,
            totalMessages: session.messages.length,
          }
        }

        try {
          if (cls.status === 'appendable' && cls.targetSessionId) {
            const entry = index.entries[key]!
            const delta = session.messages.slice(entry.messageCount)
            const res = await appendV4SessionMessages({
              dshHome: options.dshHome,
              targetSessionId: cls.targetSessionId,
              newMessages: delta,
              startSeq: entry.lastSeq + 1,
              compression,
              cwd: session.cwd,
              source: session.source,
              hostPersistence: options.hostPersistence,
            })
            await updateDedupIndexLocked(options.dshHome, (cur) =>
              upsertDedupEntry(cur, {
                source: session.source,
                sourceSessionId: session.sourceSessionId,
                targetSessionId: cls.targetSessionId!,
                messageCount: session.messages.length,
                prefixHash: computePrefixFingerprint(session.messages, session.messages.length),
                lastSeq: res.lastSeq,
                updatedAt: Date.now(),
              }),
            )
            return {
              key,
              source: session.source,
              sourceSessionId: session.sourceSessionId,
              targetSessionId: cls.targetSessionId,
              action: 'appended',
              addedMessages: delta.length,
              totalMessages: session.messages.length,
              ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
            }
          }

          // Brand-new (or diverged) session.
          const divergedSuffix = cls.diverged ? String(Date.now()) : undefined
          let targetSessionId = deriveTargetSessionId(session.source, session.sourceSessionId, divergedSuffix)
          if (existingTargetIds.has(targetSessionId)) {
            targetSessionId = deriveTargetSessionId(session.source, session.sourceSessionId, `${Date.now()}-${Math.random()}`)
          }
          if (options.hostPersistence?.hasSession && await options.hostPersistence.hasSession(targetSessionId)) {
            return {
              key,
              source: session.source,
              sourceSessionId: session.sourceSessionId,
              targetSessionId,
              action: 'skipped',
              addedMessages: 0,
              totalMessages: session.messages.length,
            }
          }

          const res = await persistNewV4Session({
            dshHome: options.dshHome,
            targetSessionId,
            session,
            compression,
            hostPersistence: options.hostPersistence,
          })
          await updateDedupIndexLocked(options.dshHome, (cur) =>
            upsertDedupEntry(cur, {
              source: session.source,
              sourceSessionId: session.sourceSessionId,
              targetSessionId,
              messageCount: session.messages.length,
              prefixHash: computePrefixFingerprint(session.messages, session.messages.length),
              lastSeq: res.lastSeq,
              updatedAt: Date.now(),
            }),
          )
          return {
            key,
            source: session.source,
            sourceSessionId: session.sourceSessionId,
            targetSessionId,
            action: 'imported',
            addedMessages: session.messages.length,
            totalMessages: session.messages.length,
            ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
          }
        } catch (err) {
          return {
            key,
            source: session.source,
            sourceSessionId: session.sourceSessionId,
            targetSessionId: cls.targetSessionId ?? '',
            action: 'failed',
            addedMessages: 0,
            totalMessages: session.messages.length,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      })

      results.push(itemResult)
      if (itemResult.action === 'imported') imported += 1
      else if (itemResult.action === 'appended') appended += 1
      else if (itemResult.action === 'skipped') skipped += 1
      else failed += 1
    }

    return {
      results,
      summary: { imported, appended, skipped, failed },
    }
  }
}

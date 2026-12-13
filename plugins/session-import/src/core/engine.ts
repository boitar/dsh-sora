/**
 * Multi-source session import engine: orchestrates read-only scanning across
 * all 6 providers, SHA-256 prefix deduplication, incremental appending, and
 * DSH v4 `.jsonl.zstd` / host persistence commits.
 * @module @dsh-sora/dsh-session-import/core/engine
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
  indexFilePath,
  saveDedupIndex,
} from './dedup.ts'
import {
  partitionSavedDirs,
  probeNonSystemFixedDrives,
} from './discovery.ts'
import { loadSavedDirs } from './saved-dirs.ts'
import {
  assertSafeScanRoot,
  DEFAULT_MAX_FILE_BYTES,
  getEnvCaseInsensitive,
  withPathLock,
} from './security.ts'
import { resolveActivityMs, resolveSettledAtIso } from './settle-policy.ts'
import type {
  DiscoveredSession,
  ImportBatchOptions,
  ImportBatchResult,
  ImportItemResult,
  ImportSourceId,
  ImportStatus,
  ProviderScanContext,
  ScanDiscoveredRoot,
  ScannedSessionItem,
  ScanResult,
  ScanWarning,
  SessionProvider,
} from './types.ts'
import {
  createWorkspaceMatcher,
  normalizePathForCompare,
  type ExistingWorkspaceInfo,
} from './workspace-match.ts'
import {
  appendV4SessionMessages,
  artifactExists,
  buildV4Events,
  readV4SessionFile,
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
  readonly fixedDrives?: readonly string[]
  readonly driveRootMapper?: (driveRoot: string) => string | undefined
  readonly maxFileBytes?: number
  readonly walkMaxFiles?: number
  readonly walkDeadlineMs?: number
  readonly hasSession?: (id: string) => Promise<boolean>
  readonly existingWorkspaces?: readonly ExistingWorkspaceInfo[]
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
    const dshHome = options.dshHome ?? getEnvCaseInsensitive(env, 'DSH_HOME') ?? join(homeDir, '.dsh')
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
    const discoveredRoots: ScanDiscoveredRoot[] = []
    const seenDiscoveredRoots = new Set<string>()
    const recordDiscoveredRoot = (info: ScanDiscoveredRoot): void => {
      const k = `${info.source}:${normalizePathForCompare(info.path)}`
      if (seenDiscoveredRoots.has(k)) return
      seenDiscoveredRoots.add(k)
      discoveredRoots.push(info)
    }

    let truncated = false
    const extraRootsBySource: Partial<Record<ImportSourceId, string[]>> = {}
    let sharedExtraRoots: string[] = []

    if (safeCustomDir) {
      recordDiscoveredRoot({ source: 'all', path: safeCustomDir, layer: 'custom' })
    } else {
      // L3: Persisted saved directories (enabled -> scan roots; disabled -> L4 suppression blocklist)
      const savedFile = await loadSavedDirs(dshHome)
      const { enabledPaths, disabledKeys } = partitionSavedDirs(savedFile.dirs)
      sharedExtraRoots = enabledPaths
      for (const p of enabledPaths) {
        recordDiscoveredRoot({ source: 'all', path: p, layer: 'L3' })
      }

      // L4: O(1) fixed-anchor probing on validated non-system Windows fixed drives
      const l4Hits = await probeNonSystemFixedDrives({
        fixedDrives: options.fixedDrives,
        homeDir,
        env,
        disabledPathKeys: disabledKeys,
        ...(options.driveRootMapper ? { driveRootMapper: options.driveRootMapper } : {}),
      })
      for (const hit of l4Hits) {
        recordDiscoveredRoot(hit)
        if (hit.source !== 'all') {
          const list = extraRootsBySource[hit.source] ?? []
          list.push(hit.path)
          extraRootsBySource[hit.source] = list
        }
      }
    }

    const index = await loadDedupIndex(dshHome)
    const existingTargetIds = await listExistingTargetSessionIds(dshHome)
    const match = createWorkspaceMatcher(options.existingWorkspaces ?? [])
    const ctx: ProviderScanContext = {
      activeSessionIds: existingTargetIds,
      homeDir,
      dshHome,
      env,
      platform,
      ...(safeCustomDir ? { customDir: safeCustomDir } : {}),
      maxFileBytes,
      warnings,
      extraRootsBySource,
      sharedExtraRoots,
      onDiscoveredRoot: recordDiscoveredRoot,
      onTruncated: () => {
        truncated = true
      },
      ...(options.walkMaxFiles !== undefined ? { walkMaxFiles: options.walkMaxFiles } : {}),
      ...(options.walkDeadlineMs !== undefined ? { walkDeadlineMs: options.walkDeadlineMs } : {}),
    }

    const activeProviders = this.providers.filter((p) => enabledSources.has(p.id))
    const discoveredLists = await Promise.all(
      activeProviders.map(async (provider) => {
        try {
          if (typeof provider.resolveRoots === 'function') {
            const roots = await provider.resolveRoots(ctx)
            for (const r of roots) {
              recordDiscoveredRoot({
                source: provider.id,
                path: r,
                layer: safeCustomDir ? 'custom' : 'default',
              })
            }
          }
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

    const rawDiscovered = discoveredLists.flat()
    // When scanning a shared customDir with both `pi` and `omp` enabled, avoid emitting
    // duplicate records for the exact same JSONL file: `.omp` paths belong to `omp`, others to `pi`.
    const ompFileSet = new Set<string>()
    const piFileSet = new Set<string>()
    for (const s of rawDiscovered) {
      const p0 = s.sourcePaths[0]
      if (!p0) continue
      if (s.source === 'omp') ompFileSet.add(p0)
      if (s.source === 'pi') piFileSet.add(p0)
    }
    const allDiscovered = rawDiscovered.filter((s) => {
      const p0 = s.sourcePaths[0]
      if (!p0 || (s.source !== 'pi' && s.source !== 'omp')) return true
      if (!ompFileSet.has(p0) || !piFileSet.has(p0)) return true
      const isOmpPath = /(?:^|[/\\])\.omp(?:[/\\]|$)/i.test(p0)
      return isOmpPath ? s.source === 'omp' : s.source === 'pi'
    })



    const countsBySource: Record<ImportSourceId, number> = {
      'pi': 0,
      'omp': 0,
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

    // Track first-user-message fingerprints to surface `similar` cross-source hints.
    const firstUserSig = (session: DiscoveredSession): string | undefined => {
      const firstUser = session.messages.find((m) => m.role === 'user' && m.content.trim().length > 0)
      if (!firstUser) return undefined
      const norm = firstUser.content.trim().replace(/\s+/g, ' ').slice(0, 160).toLowerCase()
      return norm.length >= 8 ? norm : undefined
    }

    const discovered = new Map<string, DiscoveredSession>()
    let processed = 0
    const items: ScannedSessionItem[] = []
    const sigOwners = new Map<string, { readonly key: string; readonly title: string; readonly source: ImportSourceId; readonly status: ImportStatus }>()

    const classifiedList = []
    for (const session of allDiscovered) {
      const key = makeDedupKey(session.source, session.sourceSessionId)
      if (discovered.has(key)) continue
      discovered.set(key, session)
      if (++processed % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      const target = index.entries[key]?.targetSessionId
      if (target && !existingTargetIds.has(target) && await options.hasSession?.(target)) existingTargetIds.add(target)
      const cls = classifySession(session, index, existingTargetIds)
      const sig = firstUserSig(session)
      if (sig) {
        const prev = sigOwners.get(sig)
        if (!prev || (prev.status !== 'imported' && cls.status === 'imported')) {
          sigOwners.set(sig, { key, title: session.title, source: session.source, status: cls.status })
        }
      }
      classifiedList.push({ session, key, cls, sig })
    }

    for (const { session, key, cls, sig } of classifiedList) {
      if (++processed % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      countsBySource[session.source] += 1
      countsByStatus[cls.status] += 1

      const workspace = match(session.cwd)
      const owner = sig ? sigOwners.get(sig) : undefined
      const similar =
        cls.status === 'new' && owner && owner.key !== key
          ? { matchedTitle: owner.title, matchedSource: owner.source }
          : undefined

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
        workspace,
        ...(similar ? { similar } : {}),
      })
    }

    this.lastDiscovered = discovered
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return {
      items,
      warnings,
      countsBySource,
      countsByStatus,
      discoveredRoots,
      truncated,
    }
  }

  /**
   * Import (or incrementally append) the selected keys from the most recent scan,
   * or an explicit list of discovered sessions. Serializes batches per index so checkpoints cannot overwrite concurrent updates.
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

    const lock = 'dedup-index:' + resolve(indexFilePath(options.dshHome))
    return withPathLock(lock, () => this.importBatch(options, targets, compression))
  }

  private async importBatch(
    options: ImportBatchOptions,
    targets: readonly DiscoveredSession[],
    compression: 'zstd' | 'none',
  ): Promise<ImportBatchResult> {
    if (!targets.length) return { results: [], summary: { imported: 0, appended: 0, skipped: 0, failed: 0 } }
    const index = await loadDedupIndex(options.dshHome)
    const paths = new Map<string, string>()
    const ids = await listExistingTargetSessionIds(options.dshHome, paths)
    const host = options.hostPersistence
    let dirty = false
    const checkpoint = async () => {
      if (!dirty) return
      await saveDedupIndex(options.dshHome, index)
      dirty = false
    }
    const results: ImportItemResult[] = []
    const summary = { imported: 0, appended: 0, skipped: 0, failed: 0 }
    for (const session of targets) {
      const key = makeDedupKey(session.source, session.sourceSessionId)
      const activity = resolveActivityMs(session)
      const base = {
        key, source: session.source, sourceSessionId: session.sourceSessionId,
        totalMessages: session.messages.length,
        ...(activity !== null ? { lastActivityAt: resolveSettledAtIso(activity) } : {}),
      }
      const prior = index.entries[key]
      let targetSessionId = prior?.targetSessionId ?? deriveTargetSessionId(session.source, session.sourceSessionId)
      const record = (lastSeq: number, pendingAttach = false, path?: string) => {
        ids.add(targetSessionId)
        if (path) paths.set(targetSessionId, path)
        index.entries[key] = {
          source: session.source, sourceSessionId: session.sourceSessionId, targetSessionId,
          prefixHash: computePrefixFingerprint(session.messages), messageCount: session.messages.length,
          lastSeq, updatedAt: Date.now(), ...(pendingAttach ? { pendingAttach: true } : {}),
        }
        dirty = true
      }
      const importOne = async (): Promise<ImportItemResult> => {
        let path = paths.get(targetSessionId)
        if (path && !await artifactExists(path)) {
          ids.delete(targetSessionId)
          paths.delete(targetSessionId)
          path = undefined
        }
        const mounted = host?.hasSession && await host.hasSession(targetSessionId)
        if (mounted) {
          ids.add(targetSessionId)
          if (!prior) {
            // Host-only imports have no readable artifact. Native appends rebase
            // this initial sequence estimate against the live write handle.
            const lastSeq = path
              ? (await readV4SessionFile(path)).events.at(-1)?.seq ?? -1
              : buildV4Events(session.messages, {
                  source: session.source, title: session.title, includeTitle: true, includeSystemHead: true,
                }).nextSeq - 1
            record(lastSeq)
          }
        }
        let recovered = false
        if (prior?.pendingAttach && ids.has(targetSessionId)) {
          if (!host?.attachSession) throw new Error('Session attachment service unavailable')
          // Restore visibility first, even if the source was rewritten. The
          // original checkpoint below still governs append vs. divergence.
          const cwd = await host.resolveWorkspaceCwd?.(session.cwd) ?? session.cwd
          await host.attachSession(targetSessionId, {
            source: session.source, sourceSessionId: session.sourceSessionId,
            title: session.title, cwd, ...(path ? { artifactPath: path } : {}),
          })
          index.entries[key] = { ...prior, pendingAttach: false }
          dirty = recovered = true
        }
        const cls = classifySession(session, index, ids)
        if (cls.status === 'imported') {
          return { ...base, targetSessionId: cls.targetSessionId!, action: recovered ? 'imported' : 'skipped',
            addedMessages: 0, ...(path ? { artifactPath: path } : {}) }
        }
        if (cls.status === 'appendable' && prior) {
          const delta = session.messages.slice(prior.messageCount)
          const res = await appendV4SessionMessages({
            dshHome: options.dshHome, targetSessionId, newMessages: delta, startSeq: prior.lastSeq + 1,
            compression, cwd: session.cwd, source: session.source, hostPersistence: host,
          })
          record(res.lastSeq, false, res.artifactPath)
          return { ...base, targetSessionId, action: 'appended', addedMessages: delta.length,
            ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}) }
        }
        if (cls.diverged || ids.has(targetSessionId)) {
          targetSessionId = deriveTargetSessionId(session.source, session.sourceSessionId, Date.now() + '-' + Math.random())
        }
        const res = await persistNewV4Session({
          dshHome: options.dshHome, targetSessionId, session, compression, hostPersistence: host,
          onPersisted: async (seq, path) => {
            const pendingAttach = Boolean(host?.attachSession)
            record(seq, pendingAttach, path)
            if (pendingAttach) await checkpoint()
          },
        })
        if (index.entries[key]?.pendingAttach) {
          index.entries[key] = { ...index.entries[key]!, pendingAttach: false }
          dirty = true
        }
        return { ...base, targetSessionId, action: 'imported', addedMessages: session.messages.length,
          ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}) }
      }
      let result: ImportItemResult
      try {
        result = await importOne()
      } catch (err) {
        if (index.entries[key]?.pendingAttach) await checkpoint()
        result = { ...base, targetSessionId, action: 'failed', addedMessages: 0,
          error: err instanceof Error ? err.message : String(err) }
      }
      results.push(result)
      summary[result.action]++
      if (results.length % 20 === 0) {
        await checkpoint()
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
    await checkpoint()
    return { results, summary }
  }
}

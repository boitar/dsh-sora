/**
 * Multi-source session import engine: orchestrates read-only scanning across
 * all 7 providers (isolated in a reusable Node Worker with shared traversal,
 * two-phase lazy summary parsing, LRU summary cache, and batched SQLite reads),
 * SHA-256 prefix deduplication, incremental appending, and DSH v4 `.jsonl.zstd`
 * / host persistence commits.
 * @module @dsh-sora/dsh-session-import/core/engine
 */

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ALL_PROVIDERS, ALL_SOURCES } from '../providers/index.ts'
import { parseDshLogRecords } from '../providers/dsh.ts'
import {
  classifySession,
  classifySessionSummary,
  computePrefixFingerprint,
  deriveTargetSessionId,
  loadDedupIndex,
  makeDedupKey,
  indexFilePath,
  saveDedupIndex,
  type ClassificationResult,
} from './dedup.ts'
import {
  DEFAULT_L4_DRIVE_TIMEOUT_MS,
  partitionSavedDirs,
  probeNonSystemFixedDrives,
} from './discovery.ts'
import { loadSavedDirs } from './saved-dirs.ts'
import {
  forEachSqliteImportBatch,
  loadFullSessionForDescriptor,
  type CoordinatedScanRequest,
} from './scan-coordinator.ts'
import { ScanAbortedError, ScanWorkerHost } from './scan-worker-host.ts'
import {
  assertSafeScanRoot,
  DEFAULT_MAX_FILE_BYTES,
  resolveEffectiveDshHome,
  SecurityError,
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
  ScannedSessionDescriptor,
  ScannedSessionItem,
  ScanProgress,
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

export { ScanAbortedError } from './scan-worker-host.ts'

export class ScanSnapshotError extends Error {
  readonly code = 'SCAN_SNAPSHOT_EXPIRED'
  readonly status = 409

  constructor(scanId: string) {
    super(`Scan snapshot "${scanId}" is expired or unknown; please rescan before importing`)
    this.name = 'ScanSnapshotError'
  }
}

export class DuplicateScanIdError extends Error {
  readonly code = 'DUPLICATE_SCAN_ID'
  readonly status = 409

  constructor(scanId: string) {
    super(`Scan ID "${scanId}" already exists; supply a unique scanId or omit it to generate one`)
    this.name = 'DuplicateScanIdError'
  }
}

interface ScanSnapshot {
  readonly scanId: string
  readonly clientScanId?: string
  readonly createdAt: number
  readonly maxFileBytes: number
  readonly descriptors: Map<string, ScannedSessionDescriptor>
}

const MAX_SCAN_SNAPSHOTS = 8

export interface EngineScanOptions {
  readonly dshHome?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly sources?: readonly ImportSourceId[]
  readonly customDir?: string
  readonly fixedDrives?: readonly string[]
  readonly driveRootMapper?: (driveRoot: string) => string | undefined
  readonly driveProbeTimeoutMs?: number
  readonly networkProbeTimeoutMs?: number
  readonly maxFileBytes?: number
  readonly walkMaxFiles?: number
  readonly walkDeadlineMs?: number
  readonly hasSession?: (id: string) => Promise<boolean>
  readonly existingWorkspaces?: readonly ExistingWorkspaceInfo[]
  /** Optional client correlation ID for progress polling/cancel; never used as the snapshot import credential. */
  readonly clientScanId?: string
  /** Alias for `clientScanId`; never used as the snapshot import credential. */
  readonly scanId?: string
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: ScanProgress) => void
  /** Optional synchronous callback invoked with the server-minted snapshot credential as soon as a scan starts. */
  readonly onSnapshotId?: (snapshotId: string) => void
  readonly useWorker?: boolean
}

const BUILTIN_PROVIDER_SET = new Set<SessionProvider>(ALL_PROVIDERS)

function firstUserSigFromText(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined
  const norm = rawText.trim().replace(/\s+/g, ' ').slice(0, 160).toLowerCase()
  return norm.length >= 8 ? norm : undefined
}

function descriptorFromFullSession(session: DiscoveredSession): ScannedSessionDescriptor {
  const firstUser = session.messages.find((m) => m.role === 'user' && m.content.trim().length > 0)
  return {
    source: session.source,
    sourceSessionId: session.sourceSessionId,
    title: session.title,
    ...(session.cwd ? { cwd: session.cwd } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    ...(firstUser ? { firstUserText: firstUser.content.trim().slice(0, 256), firstUserTimestamp: firstUser.timestamp } : {}),
    sourcePaths: session.sourcePaths,
    ...(session.metadata ? { metadata: session.metadata } : {}),
    fullSession: session,
  }
}

function v4ArtifactMatchesSession(
  existing: { readonly header: { readonly id: string }; readonly events: readonly { readonly type: string; readonly data: unknown }[] },
  targetSessionId: string,
  session: DiscoveredSession,
  artifactPath: string,
): boolean {
  if (existing.header.id !== targetSessionId) return false
  const records: Record<string, unknown>[] = [
    existing.header as unknown as Record<string, unknown>,
    ...(existing.events as unknown as readonly Record<string, unknown>[]),
  ]
  const parsed = parseDshLogRecords(records, artifactPath)
  if (!parsed) return false
  if (parsed.messages.length !== session.messages.length) return false
  return computePrefixFingerprint(parsed.messages) === computePrefixFingerprint(session.messages)
}

export class SessionImportEngine {
  private readonly providers: readonly SessionProvider[]
  private readonly usesBuiltInProviders: boolean
  private readonly workerHost = new ScanWorkerHost()
  private readonly scanSnapshots = new Map<string, ScanSnapshot>()
  private readonly activeSnapshotIds = new Set<string>()
  private readonly activeClientScanIds = new Set<string>()
  private snapshotSeq = 0
  private latestScanId: string | undefined
  private lastMaxFileBytes: number = DEFAULT_MAX_FILE_BYTES

  constructor(providers: readonly SessionProvider[] = ALL_PROVIDERS) {
    this.providers = providers
    this.usesBuiltInProviders = providers.length > 0 && providers.every((p) => BUILTIN_PROVIDER_SET.has(p))
  }

  private hasRetainedClientScanId(clientScanId: string): boolean {
    for (const snap of this.scanSnapshots.values()) {
      if (snap.clientScanId === clientScanId) return true
    }
    return false
  }

  private mintSnapshotId(): string {
    let id: string
    do {
      this.snapshotSeq += 1
      id = `snap-${this.snapshotSeq}-${randomBytes(12).toString('hex')}`
    } while (this.hasScanId(id))
    return id
  }

  /** Return true if `scanId` matches an in-flight or retained snapshot credential or client scan ID. */
  hasScanId(scanId: string): boolean {
    return (
      this.scanSnapshots.has(scanId)
      || this.activeSnapshotIds.has(scanId)
      || this.activeClientScanIds.has(scanId)
      || this.hasRetainedClientScanId(scanId)
    )
  }

  /** Clear cached scan summaries (both in worker and fallback cache). */
  clearCache(): void {
    this.workerHost.clearCache()
  }

  /** Cleanly terminate the reusable background scan Worker and release cached state. */
  async dispose(): Promise<void> {
    this.scanSnapshots.clear()
    this.activeSnapshotIds.clear()
    this.activeClientScanIds.clear()
    this.latestScanId = undefined
    await this.workerHost.dispose()
  }

  private recordScanSnapshot(snapshot: ScanSnapshot): void {
    if (this.scanSnapshots.has(snapshot.scanId)) {
      throw new DuplicateScanIdError(snapshot.scanId)
    }
    if (snapshot.clientScanId !== undefined && this.hasRetainedClientScanId(snapshot.clientScanId)) {
      throw new DuplicateScanIdError(snapshot.clientScanId)
    }
    if (this.scanSnapshots.size >= MAX_SCAN_SNAPSHOTS) {
      const oldest = this.scanSnapshots.keys().next().value
      if (oldest !== undefined) this.scanSnapshots.delete(oldest)
    }
    this.scanSnapshots.set(snapshot.scanId, snapshot)
    this.latestScanId = snapshot.scanId
  }

  /** Scan all enabled sources (or a user-selected custom directory) strictly read-only. */
  async scan(options: EngineScanOptions = {}): Promise<ScanResult> {
    if (options.signal?.aborted) {
      throw new ScanAbortedError()
    }

    const rawClientId = options.clientScanId ?? options.scanId
    const clientScanId = typeof rawClientId === 'string' && rawClientId.trim().length > 0
      ? rawClientId.trim().slice(0, 128)
      : undefined
    if (clientScanId !== undefined && this.hasScanId(clientScanId)) {
      throw new DuplicateScanIdError(clientScanId)
    }
    const snapshotId = this.mintSnapshotId()
    this.activeSnapshotIds.add(snapshotId)
    if (clientScanId !== undefined) {
      this.activeClientScanIds.add(clientScanId)
    }
    options.onSnapshotId?.(snapshotId)
    try {
      return await this.scanWithId(snapshotId, clientScanId, options)
    } finally {
      this.activeSnapshotIds.delete(snapshotId)
      if (clientScanId !== undefined) {
        this.activeClientScanIds.delete(clientScanId)
      }
    }
  }

  private async scanWithId(
    scanId: string,
    clientScanId: string | undefined,
    options: EngineScanOptions,
  ): Promise<ScanResult> {
    const homeDir = options.homeDir ?? homedir()
    const env = options.env ?? process.env
    const dshHome = resolveEffectiveDshHome({ dshHome: options.dshHome, homeDir, env })
    const platform = options.platform ?? process.platform
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.lastMaxFileBytes = maxFileBytes

    let safeCustomDir: string | undefined
    if (options.customDir !== undefined) {
      safeCustomDir = await assertSafeScanRoot(options.customDir, {
        allowUnc: true,
        rejectTraversal: true,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.networkProbeTimeoutMs !== undefined ? { timeoutMs: options.networkProbeTimeoutMs } : {}),
      })
    }

    const enabledSources = options.sources && options.sources.length > 0
      ? new Set<ImportSourceId>(options.sources)
      : new Set<ImportSourceId>(ALL_SOURCES)
    const activeProviders = this.providers.filter((p) => enabledSources.has(p.id))
    const activeSourceIds = activeProviders.map((p) => p.id)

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
      let disabledKeys = new Set<string>()
      if (dshHome) {
        try {
          const savedFile = await loadSavedDirs(dshHome)
          const partitioned = partitionSavedDirs(savedFile.dirs)
          sharedExtraRoots = partitioned.enabledPaths
          disabledKeys = partitioned.disabledKeys
          // Only record unverified L3 roots here for custom non-builtin providers;
          // built-in coordinated scans verify every L3 root before recording it (B1).
          if (!this.usesBuiltInProviders) {
            for (const p of partitioned.enabledPaths) {
              recordDiscoveredRoot({ source: 'all', path: p, layer: 'L3' })
            }
          }
        } catch (err) {
          warnings.push({
            source: activeSourceIds[0] ?? 'codex',
            path: join(dshHome, 'import.json'),
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // L4: O(1) fixed-anchor probing on validated non-system Windows fixed drives (1.5s budget per drive)
      const l4Hits = await probeNonSystemFixedDrives({
        fixedDrives: options.fixedDrives,
        homeDir,
        env,
        disabledPathKeys: disabledKeys,
        driveTimeoutMs: options.driveProbeTimeoutMs ?? DEFAULT_L4_DRIVE_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
        onDriveTimeout: (drive, timeoutMs) => {
          warnings.push({
            source: 'codex',
            path: drive,
            message: `Skipped slow drive ${drive} after ${timeoutMs}ms timeout budget`,
          })
        },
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

    if (options.signal?.aborted) {
      throw new ScanAbortedError()
    }

    const [index, existingTargetIds]: [Awaited<ReturnType<typeof loadDedupIndex>>, Set<string>] = dshHome
      ? await Promise.all([
          loadDedupIndex(dshHome),
          listExistingTargetSessionIds(dshHome),
        ])
      : [{ schemaVersion: 1, entries: {} }, new Set<string>()]

    let rawDescriptors: ScannedSessionDescriptor[] = []
    let cacheHits = 0

    if (this.usesBuiltInProviders) {
      // Serialize env as a plain object for structured clone into the Node Worker.
      const plainEnv: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(env)) {
        if (typeof v === 'string') plainEnv[k] = v
      }

      const coordRequest: CoordinatedScanRequest = {
        scanId,
        homeDir,
        dshHome: dshHome ?? '',
        env: plainEnv,
        platform,
        sources: activeSourceIds,
        ...(safeCustomDir ? { customDir: safeCustomDir, customDirAlreadyVerified: true } : {}),
        extraRootsBySource,
        sharedExtraRoots,
        activeSessionIds: [...existingTargetIds],
        dedupIndex: index,
        maxFileBytes,
        ...(options.walkMaxFiles !== undefined ? { walkMaxFiles: options.walkMaxFiles } : {}),
        ...(options.walkDeadlineMs !== undefined ? { walkDeadlineMs: options.walkDeadlineMs } : {}),
        ...(options.networkProbeTimeoutMs !== undefined ? { networkProbeTimeoutMs: options.networkProbeTimeoutMs } : {}),
        existingWorkspaces: [...(options.existingWorkspaces ?? [])],
      }

      const coordRes = await this.workerHost.runScan(coordRequest, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.useWorker !== undefined ? { useWorker: options.useWorker } : {}),
      })

      if (coordRes.truncated) truncated = true
      cacheHits = coordRes.cacheHits
      for (const r of coordRes.discoveredRoots) recordDiscoveredRoot(r)
      warnings.push(...coordRes.warnings)
      rawDescriptors = coordRes.descriptors
    } else {
      // Custom/mock providers injected by unit tests execute directly on the main thread.
      const ctx: ProviderScanContext = {
        activeSessionIds: existingTargetIds,
        homeDir,
        dshHome: dshHome ?? '',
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
        ...(options.signal ? { signal: options.signal } : {}),
      }

      const discoveredLists = await Promise.all(
        activeProviders.map(async (provider) => {
          try {
            let resolvedRoots: string[] | undefined
            if (typeof provider.resolveRoots === 'function') {
              resolvedRoots = await provider.resolveRoots(ctx)
              for (const r of resolvedRoots) {
                recordDiscoveredRoot({
                  source: provider.id,
                  path: r,
                  layer: safeCustomDir ? 'custom' : 'default',
                })
              }
            }
            const providerCtx: ProviderScanContext = resolvedRoots
              ? { ...ctx, resolvedRoots }
              : ctx
            return await provider.scan(providerCtx)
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
      const ompFileSet = new Set<string>()
      const piFileSet = new Set<string>()
      for (const s of rawDiscovered) {
        const p0 = s.sourcePaths[0]
        if (!p0) continue
        if (s.source === 'omp') ompFileSet.add(p0)
        if (s.source === 'pi') piFileSet.add(p0)
      }
      const filtered = rawDiscovered.filter((s) => {
        const p0 = s.sourcePaths[0]
        if (!p0 || (s.source !== 'pi' && s.source !== 'omp')) return true
        if (!ompFileSet.has(p0) || !piFileSet.has(p0)) return true
        const isOmpPath = /(?:^|[/\\])\.omp(?:[/\\]|$)/i.test(p0)
        return isOmpPath ? s.source === 'omp' : s.source === 'pi'
      })
      const match = createWorkspaceMatcher(options.existingWorkspaces ?? [])
      rawDescriptors = filtered.map((s) => ({
        ...descriptorFromFullSession(s),
        workspace: match(s.cwd),
      }))
    }

    if (options.signal?.aborted) {
      throw new ScanAbortedError()
    }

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

    const discovered = new Map<string, ScannedSessionDescriptor>()
    let processed = 0
    const items: ScannedSessionItem[] = []
    const sigOwners = new Map<
      string,
      { readonly key: string; readonly title: string; readonly source: ImportSourceId; readonly status: ImportStatus }
    >()

    const classifiedList: Array<{
      readonly descriptor: ScannedSessionDescriptor
      readonly key: string
      readonly cls: ClassificationResult
      readonly sig?: string
      readonly messageCount: number
    }> = []

    let fallbackMatcher: ReturnType<typeof createWorkspaceMatcher> | undefined
    const getFallbackMatcher = () => fallbackMatcher ??= createWorkspaceMatcher(options.existingWorkspaces ?? [])

    for (const descriptor of rawDescriptors) {
      if (options.signal?.aborted) {
        throw new ScanAbortedError()
      }
      const key = makeDedupKey(descriptor.source, descriptor.sourceSessionId)
      if (discovered.has(key)) continue
      discovered.set(key, descriptor)
      if (++processed % 128 === 0) {
        await new Promise<void>((res) => setImmediate(res))
      }

      const target = index.entries[key]?.targetSessionId
      let targetAddedByHost = false
      if (target && !existingTargetIds.has(target) && await options.hasSession?.(target)) {
        existingTargetIds.add(target)
        targetAddedByHost = true
      }

      let cls: ClassificationResult
      let effectiveMessageCount = descriptor.messageCount
      if (descriptor.fullSession) {
        cls = classifySession(descriptor.fullSession, index, existingTargetIds)
      } else if (descriptor.precomputedClassification && !targetAddedByHost) {
        cls = descriptor.precomputedClassification
      } else {
        const fast = classifySessionSummary(descriptor, index, existingTargetIds)
        if (fast.resolved) {
          cls = fast.result
        } else {
          // Rare fallback (e.g. host-only session discovered via `hasSession` without disk file)
          try {
            const full = await loadFullSessionForDescriptor(descriptor, maxFileBytes)
            if (full) {
              cls = classifySession(full, index, existingTargetIds)
              effectiveMessageCount = full.messages.length
            } else {
              cls = { status: 'new', existingCount: 0, diverged: false }
            }
          } catch {
            cls = { status: 'new', existingCount: 0, diverged: false }
          }
        }
      }

      const sig = firstUserSigFromText(descriptor.firstUserText)
      if (sig) {
        const prev = sigOwners.get(sig)
        if (!prev || (prev.status !== 'imported' && cls.status === 'imported')) {
          sigOwners.set(sig, { key, title: descriptor.title, source: descriptor.source, status: cls.status })
        }
      }
      classifiedList.push({ descriptor, key, cls, sig, messageCount: effectiveMessageCount })
    }

    for (const { descriptor, key, cls, sig, messageCount } of classifiedList) {
      if (++processed % 256 === 0) {
        await new Promise<void>((res) => setImmediate(res))
      }
      countsBySource[descriptor.source] += 1
      countsByStatus[cls.status] += 1

      const workspace = descriptor.workspace ?? getFallbackMatcher()(descriptor.cwd)
      const owner = sig ? sigOwners.get(sig) : undefined
      const similar =
        cls.status === 'new' && owner && owner.key !== key
          ? { matchedTitle: owner.title, matchedSource: owner.source }
          : undefined

      items.push({
        key,
        source: descriptor.source,
        sourceSessionId: descriptor.sourceSessionId,
        title: descriptor.title,
        ...(descriptor.cwd ? { cwd: descriptor.cwd } : {}),
        createdAt: descriptor.createdAt,
        updatedAt: descriptor.updatedAt,
        messageCount,
        existingCount: cls.existingCount,
        status: cls.status,
        ...(cls.targetSessionId ? { targetSessionId: cls.targetSessionId } : {}),
        sourcePaths: descriptor.sourcePaths,
        ...(workspace ? { workspace } : {}),
        ...(similar ? { similar } : {}),
      })
    }

    this.recordScanSnapshot({
      scanId,
      ...(clientScanId !== undefined ? { clientScanId } : {}),
      createdAt: Date.now(),
      maxFileBytes,
      descriptors: discovered,
    })
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return {
      items,
      warnings,
      countsBySource,
      countsByStatus,
      discoveredRoots,
      truncated,
      scanId,
      cacheHits,
    }
  }

  /**
   * Import (or incrementally append) the selected keys from the specified `scanId`
   * snapshot (or the most recent scan when omitted), or an explicit list of discovered
   * sessions. Phase-2 lazily loads full message payloads ONLY for the selected targets
   * and verifies file identity & session identity before writing.
   */
  async importSessions(
    options: ImportBatchOptions,
    explicitSessions?: readonly DiscoveredSession[],
  ): Promise<ImportBatchResult> {
    const compression = options.compression ?? 'zstd'

    let snapshotMaxFileBytes = this.lastMaxFileBytes
    let targets: ScannedSessionDescriptor[]
    if (explicitSessions) {
      targets = explicitSessions.map((s) => descriptorFromFullSession(s))
    } else {
      let snapshot: ScanSnapshot | undefined
      if (options.scanId !== undefined) {
        snapshot = this.scanSnapshots.get(options.scanId)
        if (!snapshot) {
          throw new ScanSnapshotError(options.scanId)
        }
      } else if (this.latestScanId !== undefined) {
        snapshot = this.scanSnapshots.get(this.latestScanId)
      }
      if (!snapshot) {
        return { results: [], summary: { imported: 0, appended: 0, skipped: 0, failed: 0 } }
      }
      snapshotMaxFileBytes = snapshot.maxFileBytes
      targets = options.keys && options.keys.length > 0
        ? options.keys
            .map((k) => snapshot!.descriptors.get(k))
            .filter((s): s is ScannedSessionDescriptor => s !== undefined)
        : [...snapshot.descriptors.values()]
    }

    const lock = 'dedup-index:' + resolve(indexFilePath(options.dshHome))
    return withPathLock(lock, () => this.importBatch(options, targets, compression, snapshotMaxFileBytes))
  }

  private async importBatch(
    options: ImportBatchOptions,
    targets: readonly ScannedSessionDescriptor[],
    compression: 'zstd' | 'none',
    maxFileBytes: number,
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

    // Pre-persist deterministic `inProgress` import intents once per batch BEFORE writing
    // any new target session artifact so a crash between target file creation and final
    // index rename recovers cleanly on retry without duplicating sessions (I4), while
    // keeping index checkpoint renames bounded for large batches.
    const prePersistedIntentIds = new Map<string, string>()
    for (const descriptor of targets) {
      const key = makeDedupKey(descriptor.source, descriptor.sourceSessionId)
      const prior = index.entries[key]
      if (prior) continue
      const detId = deriveTargetSessionId(descriptor.source, descriptor.sourceSessionId)
      if (ids.has(detId)) continue
      if (descriptor.source === 'dsh' && ids.has(descriptor.sourceSessionId)) continue
      index.entries[key] = {
        source: descriptor.source,
        sourceSessionId: descriptor.sourceSessionId,
        targetSessionId: detId,
        prefixHash: descriptor.prefixHash ?? '',
        messageCount: descriptor.messageCount,
        lastSeq: -1,
        inProgress: true,
        updatedAt: Date.now(),
        ...(descriptor.headSignature ? { headSignature: descriptor.headSignature } : {}),
      }
      prePersistedIntentIds.set(key, detId)
      dirty = true
    }
    if (dirty) {
      await checkpoint()
    }

    const resultsByIndex = new Array<ImportItemResult>(targets.length)
    const summary = { imported: 0, appended: 0, skipped: 0, failed: 0 }
    let completedCount = 0

    const processDescriptor = async (
      descriptor: ScannedSessionDescriptor,
      origIdx: number,
      preloadedSession?: DiscoveredSession,
      preloadedError?: Error,
    ): Promise<void> => {
      const key = makeDedupKey(descriptor.source, descriptor.sourceSessionId)
      const prior = index.entries[key]
      let targetSessionId = prior?.targetSessionId ?? deriveTargetSessionId(descriptor.source, descriptor.sourceSessionId)

      // Phase-2 lazy full load: only holds this single session's messages in RAM while importing it.
      let loadedSession: DiscoveredSession | undefined
      try {
        if (preloadedError) {
          throw preloadedError
        }
        loadedSession = descriptor.fullSession
          ?? preloadedSession
          ?? await loadFullSessionForDescriptor(descriptor, maxFileBytes)
        if (loadedSession && (loadedSession.source !== descriptor.source || loadedSession.sourceSessionId !== descriptor.sourceSessionId)) {
          throw new Error(
            `Source session identity mismatch: expected ${descriptor.source}:${descriptor.sourceSessionId}, got ${loadedSession.source}:${loadedSession.sourceSessionId}`,
          )
        }
      } catch (err) {
        if (prePersistedIntentIds.has(key) && index.entries[key]?.inProgress) {
          delete index.entries[key]
          dirty = true
        }
        resultsByIndex[origIdx] = {
          key,
          source: descriptor.source,
          sourceSessionId: descriptor.sourceSessionId,
          targetSessionId,
          action: 'failed',
          addedMessages: 0,
          totalMessages: descriptor.messageCount,
          error: err instanceof Error ? err.message : String(err),
        }
        summary.failed++
        completedCount++
        if (completedCount % 25 === 0) {
          await checkpoint()
          await new Promise<void>((res) => setImmediate(res))
        }
        return
      }

      if (!loadedSession) {
        if (prePersistedIntentIds.has(key) && index.entries[key]?.inProgress) {
          delete index.entries[key]
          dirty = true
        }
        resultsByIndex[origIdx] = {
          key,
          source: descriptor.source,
          sourceSessionId: descriptor.sourceSessionId,
          targetSessionId,
          action: 'failed',
          addedMessages: 0,
          totalMessages: descriptor.messageCount,
          error: 'Source session could not be loaded for import',
        }
        summary.failed++
        completedCount++
        if (completedCount % 25 === 0) {
          await checkpoint()
          await new Promise<void>((res) => setImmediate(res))
        }
        return
      }

      const session = loadedSession
      const activity = resolveActivityMs(session)
      const base = {
        key,
        source: session.source,
        sourceSessionId: session.sourceSessionId,
        totalMessages: session.messages.length,
        ...(activity !== null ? { lastActivityAt: resolveSettledAtIso(activity) } : {}),
      }

      const singleFileMeta = descriptor.sourceFiles && descriptor.sourceFiles.length === 1
        ? descriptor.sourceFiles[0]
        : undefined
      const record = (lastSeq: number, pendingAttach = false, path?: string, inProgress = false) => {
        if (!inProgress) {
          ids.add(targetSessionId)
          if (path) paths.set(targetSessionId, path)
        }
        index.entries[key] = {
          source: session.source,
          sourceSessionId: session.sourceSessionId,
          targetSessionId,
          prefixHash: computePrefixFingerprint(session.messages),
          messageCount: session.messages.length,
          lastSeq,
          updatedAt: Date.now(),
          ...(inProgress ? { inProgress: true } : {}),
          ...(pendingAttach ? { pendingAttach: true } : {}),
          ...(singleFileMeta ? { sourceSize: singleFileMeta.size, sourceMtimeMs: singleFileMeta.mtimeMs } : {}),
          ...(descriptor.headSignature ? { headSignature: descriptor.headSignature } : {}),
          ...(singleFileMeta?.sidecarSignature !== undefined ? { sidecarSignature: singleFileMeta.sidecarSignature } : {}),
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
          if (!prior || prior.inProgress) {
            const lastSeq = path
              ? (await readV4SessionFile(path)).events.at(-1)?.seq ?? -1
              : buildV4Events(session.messages, {
                  source: session.source, title: session.title, includeTitle: true, includeSystemHead: true,
                }).nextSeq - 1
            record(lastSeq)
          }
        }
        let recovered = false
        if (prior?.pendingAttach && !prior.inProgress && ids.has(targetSessionId)) {
          if (!host?.attachSession) throw new Error('Session attachment service unavailable')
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
          return {
            ...base,
            targetSessionId: cls.targetSessionId!,
            action: recovered ? 'imported' : 'skipped',
            addedMessages: 0,
            ...(path ? { artifactPath: path } : {}),
          }
        }
        if (cls.status === 'appendable' && prior && !prior.inProgress) {
          const delta = session.messages.slice(prior.messageCount)
          const res = await appendV4SessionMessages({
            dshHome: options.dshHome, targetSessionId, newMessages: delta, startSeq: prior.lastSeq + 1,
            compression, cwd: session.cwd, source: session.source, hostPersistence: host,
          })
          record(res.lastSeq, false, res.artifactPath)
          return {
            ...base,
            targetSessionId,
            action: 'appended',
            addedMessages: delta.length,
            ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
          }
        }

        // Crash recovery (I4 / R2-B2): if the deterministic target artifact already exists on disk
        // (either recorded via persisted `inProgress` intent or left by a crash right before
        // index rename) and its decoded V4 content matches this exact session, adopt it in
        // place instead of creating a duplicate target session. Narrow `try/catch` strictly to
        // inspecting/decoding the pre-existing file so any `attachSession` error fails this item
        // with `pendingAttach: true` preserved instead of falling through to create a duplicate.
        if (!cls.diverged && ids.has(targetSessionId) && path && (!prior || prior.inProgress)) {
          let recoveredLastSeq: number | undefined
          try {
            const existingArtifact = await readV4SessionFile(path)
            if (v4ArtifactMatchesSession(existingArtifact as unknown as Parameters<typeof v4ArtifactMatchesSession>[0], targetSessionId, session, path)) {
              recoveredLastSeq = existingArtifact.events.at(-1)?.seq ?? -1
            }
          } catch {
            // Corrupt/unreadable pre-existing file falls through to fresh target ID allocation
            recoveredLastSeq = undefined
          }

          if (recoveredLastSeq !== undefined) {
            const pendingAttach = Boolean(host?.attachSession && !mounted)
            record(recoveredLastSeq, pendingAttach, path, false)
            await checkpoint()
            if (pendingAttach && host?.attachSession) {
              const cwd = await host.resolveWorkspaceCwd?.(session.cwd) ?? session.cwd
              await host.attachSession(targetSessionId, {
                source: session.source,
                sourceSessionId: session.sourceSessionId,
                title: session.title,
                cwd,
                artifactPath: path,
              })
              index.entries[key] = { ...index.entries[key]!, pendingAttach: false }
              dirty = true
            }
            return {
              ...base,
              targetSessionId,
              action: 'imported',
              addedMessages: session.messages.length,
              artifactPath: path,
            }
          }
        }

        if (cls.diverged || ids.has(targetSessionId)) {
          targetSessionId = deriveTargetSessionId(session.source, session.sourceSessionId, Date.now() + '-' + Math.random())
        }

        // Persist deterministic `inProgress` import intent BEFORE creating the target
        // session file if this target wasn't already recorded in the batch intent checkpoint.
        if (prePersistedIntentIds.get(key) !== targetSessionId) {
          record(-1, false, undefined, true)
          await checkpoint()
        }

        const res = await persistNewV4Session({
          dshHome: options.dshHome,
          targetSessionId,
          session,
          compression,
          hostPersistence: host,
          onPersisted: async (seq, p) => {
            const pendingAttach = Boolean(host?.attachSession)
            record(seq, pendingAttach, p, false)
            if (pendingAttach) await checkpoint()
          },
        })
        if (index.entries[key]?.pendingAttach) {
          index.entries[key] = { ...index.entries[key]!, pendingAttach: false }
          dirty = true
        }
        return {
          ...base,
          targetSessionId,
          action: 'imported',
          addedMessages: session.messages.length,
          ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
        }
      }

      let result: ImportItemResult
      try {
        result = await importOne()
      } catch (err) {
        if (index.entries[key]?.pendingAttach) await checkpoint()
        result = {
          ...base,
          targetSessionId,
          action: 'failed',
          addedMessages: 0,
          error: err instanceof Error ? err.message : String(err),
        }
      }
      resultsByIndex[origIdx] = result
      summary[result.action]++
      completedCount++
      if (completedCount % 25 === 0) {
        await checkpoint()
        await new Promise<void>((res) => setImmediate(res))
      }
    }

    // Partition non-SQLite descriptors from SQLite descriptors so SQLite sessions are
    // stream-consumed in bounded chunks of at most 50 per DB and immediately released
    // from RAM after each session is written (R2-I2).
    const nonSqliteItems: Array<{ readonly descriptor: ScannedSessionDescriptor; readonly origIdx: number }> = []
    const sqliteDescriptors: ScannedSessionDescriptor[] = []
    const sqliteItemsByKey = new Map<string, Array<{ readonly descriptor: ScannedSessionDescriptor; readonly origIdx: number }>>()

    for (let i = 0; i < targets.length; i += 1) {
      const descriptor = targets[i]!
      if (
        !descriptor.fullSession
        && (descriptor.source === 'opencode' || descriptor.source === 'pi-desktop')
        && Boolean(descriptor.sourcePaths[0])
      ) {
        sqliteDescriptors.push(descriptor)
        const key = makeDedupKey(descriptor.source, descriptor.sourceSessionId)
        const list = sqliteItemsByKey.get(key) ?? []
        list.push({ descriptor, origIdx: i })
        sqliteItemsByKey.set(key, list)
      } else {
        nonSqliteItems.push({ descriptor, origIdx: i })
      }
    }

    for (const item of nonSqliteItems) {
      await processDescriptor(item.descriptor, item.origIdx)
    }

    if (sqliteDescriptors.length > 0) {
      const handledIndices = new Set<number>()
      await forEachSqliteImportBatch(
        sqliteDescriptors,
        async (batchMap) => {
          options.onSqliteBatchMapSize?.(batchMap.size)
          for (const key of [...batchMap.keys()]) {
            const loaded = batchMap.get(key)
            batchMap.delete(key)
            options.onSqliteBatchMapSize?.(batchMap.size)
            const matchedItems = sqliteItemsByKey.get(key)
            if (!matchedItems) continue
            for (const item of matchedItems) {
              if (handledIndices.has(item.origIdx)) continue
              handledIndices.add(item.origIdx)
              await processDescriptor(item.descriptor, item.origIdx, loaded)
            }
          }
        },
        {
          chunkSize: 50,
          maxFileBytes,
          onGroupError: async (keys, err) => {
            for (const key of keys) {
              const matchedItems = sqliteItemsByKey.get(key)
              if (!matchedItems) continue
              for (const item of matchedItems) {
                if (handledIndices.has(item.origIdx)) continue
                handledIndices.add(item.origIdx)
                await processDescriptor(item.descriptor, item.origIdx, undefined, err)
              }
            }
          },
        },
      )

      // Any requested SQLite session absent from its DB fails explicitly without re-opening the DB.
      for (const matchedItems of sqliteItemsByKey.values()) {
        for (const item of matchedItems) {
          if (handledIndices.has(item.origIdx)) continue
          handledIndices.add(item.origIdx)
          const dbPath = item.descriptor.sourcePaths[0] ?? ''
          await processDescriptor(
            item.descriptor,
            item.origIdx,
            undefined,
            new SecurityError(
              'SESSION_IDENTITY_MISMATCH',
              `Expected ${item.descriptor.source} session "${item.descriptor.sourceSessionId}" not found in ${dbPath}`,
            ),
          )
        }
      }
    }

    await checkpoint()
    return { results: resultsByIndex, summary }
  }
}

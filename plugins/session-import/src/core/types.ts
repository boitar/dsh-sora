/**
 * Shared types for the multi-source DSH Sora session importer.
 * @module @dsh-sora/dsh-session-import/core/types
 */

export type ImportSourceId =
  | 'pi'
  | 'omp'
  | 'pi-desktop'
  | 'opencode'
  | 'claude-code'
  | 'codex'
  | 'dsh'

export type ImportStatus = 'new' | 'appendable' | 'imported'

export type WorkspaceAssignmentStatus = 'matched' | 'create' | 'missing' | 'nocwd'

export interface ScannedWorkspaceAssignment {
  readonly status: WorkspaceAssignmentStatus
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly resolvedCwd?: string
  readonly originalCwd?: string
  readonly mergedFromWorktree?: boolean
  readonly projectLabel?: string
}

export interface SimilarSessionHint {
  readonly matchedTitle: string
  readonly matchedSource: string
}

export interface NormalizedToolCall {
  readonly callId: string
  readonly name: string
  readonly arguments: string
}

export interface NormalizedToolResult {
  readonly callId: string
  readonly name?: string
  readonly content: string
  readonly isError?: boolean
}

export interface NormalizedMessage {
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  readonly content: string
  readonly reasoning?: string
  readonly timestamp: number
  readonly toolCalls?: readonly NormalizedToolCall[]
  readonly toolResult?: NormalizedToolResult
}

export interface DiscoveredSession {
  readonly source: ImportSourceId
  readonly sourceSessionId: string
  readonly title: string
  readonly cwd?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly sourcePaths: readonly string[]
  readonly messages: readonly NormalizedMessage[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ScannedSessionItem {
  readonly key: string
  readonly source: ImportSourceId
  readonly sourceSessionId: string
  readonly title: string
  readonly cwd?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly existingCount: number
  readonly status: ImportStatus
  readonly targetSessionId?: string
  readonly sourcePaths: readonly string[]
  readonly workspace?: ScannedWorkspaceAssignment
  readonly similar?: SimilarSessionHint
}

export interface ScanWarning {
  readonly source: ImportSourceId
  readonly path?: string
  readonly message: string
}

export type ScanDiscoveryLayer = 'L1' | 'L2' | 'L3' | 'L4' | 'default' | 'custom'

export interface ScanDiscoveredRoot {
  readonly source: ImportSourceId | 'all'
  readonly path: string
  readonly layer: ScanDiscoveryLayer
}

export type ScanProgressPhase =
  | 'preparing'
  | 'walking'
  | 'parsing'
  | 'sqlite'
  | 'matching'
  | 'done'
  | 'cancelled'
  | 'error'

export interface ScanProgress {
  readonly scanId: string
  readonly phase: ScanProgressPhase
  readonly scannedFiles: number
  readonly totalFiles?: number
  readonly discoveredSessions: number
  readonly cachedHits?: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly error?: string
}

export interface SourceFileMeta {
  readonly path: string
  readonly size: number
  readonly mtimeMs: number
  readonly mtimeNs?: string
  readonly ctimeNs?: string
  readonly dev?: string
  readonly ino?: string
  readonly authorizedRoot?: string
  readonly sidecarSignature?: string
}

export interface PrecomputedSessionClassification {
  readonly status: ImportStatus
  readonly existingCount: number
  readonly targetSessionId?: string
  readonly diverged: boolean
}

export interface ScannedSessionDescriptor {
  readonly source: ImportSourceId
  readonly sourceSessionId: string
  readonly title: string
  readonly cwd?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly messageCount: number
  readonly firstUserText?: string
  readonly firstUserTimestamp?: number
  readonly sourcePaths: readonly string[]
  readonly headSignature?: string
  readonly prefixHash?: string
  readonly sourceFiles?: readonly SourceFileMeta[]
  readonly rootDir?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Pre-computed workspace assignment (filled inside worker when available). */
  readonly workspace?: ScannedWorkspaceAssignment
  /** Pre-computed exact classification (filled inside worker when dedup index is provided). */
  readonly precomputedClassification?: PrecomputedSessionClassification
  /** Present only for custom non-builtin mock providers or explicit sessions. */
  readonly fullSession?: DiscoveredSession
}

export interface ScanResult {
  readonly items: readonly ScannedSessionItem[]
  readonly warnings: readonly ScanWarning[]
  readonly countsBySource: Readonly<Record<ImportSourceId, number>>
  readonly countsByStatus: Readonly<Record<ImportStatus, number>>
  readonly discoveredRoots?: readonly ScanDiscoveredRoot[]
  readonly truncated?: boolean
  readonly scanId?: string
  readonly cacheHits?: number
}

export interface ProviderScanContext {
  readonly activeSessionIds?: ReadonlySet<string>
  readonly homeDir: string
  readonly dshHome: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly customDir?: string
  readonly maxFileBytes: number
  readonly warnings: ScanWarning[]
  readonly extraRootsBySource?: Readonly<Partial<Record<ImportSourceId, readonly string[]>>>
  readonly sharedExtraRoots?: readonly string[]
  readonly resolvedRoots?: readonly string[]
  readonly onDiscoveredRoot?: (info: ScanDiscoveredRoot) => void
  readonly onTruncated?: () => void
  readonly walkMaxFiles?: number
  readonly walkDeadlineMs?: number
  readonly signal?: AbortSignal
  /** Test-only filesystem hooks for deterministic cross-platform UNC/timeout verification. */
  readonly fsOps?: {
    readonly stat?: typeof import('node:fs/promises').stat
    readonly lstat?: typeof import('node:fs/promises').lstat
    readonly readlink?: typeof import('node:fs/promises').readlink
    readonly realpath?: typeof import('node:fs/promises').realpath
    readonly readdir?: typeof import('node:fs/promises').readdir
  }
}

export interface SessionProvider {
  readonly id: ImportSourceId
  resolveRoots?(ctx: ProviderScanContext): Promise<string[]>
  scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]>
}

export interface SessionFormatHeaderV4 {
  readonly type: 'session'
  readonly version: 4
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  readonly isSeeded: false
  readonly delegationDepth: 0
}

export interface SessionFormatEventV4 {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  readonly surfaceOp?: 'append'
  readonly sourceEventSeqs?: readonly number[]
}

export interface HostSessionPersistence {
  createSession?(header: SessionFormatHeaderV4, events: readonly SessionFormatEventV4[]): Promise<void>
  appendEvents?(sessionId: string, events: readonly SessionFormatEventV4[]): Promise<void | number>
  attachSession?(sessionId: string, metadata?: Readonly<Record<string, unknown>>): Promise<void>
  hasSession?(sessionId: string): Promise<boolean>
  resolveWorkspaceCwd?(preferredCwd?: string): Promise<string | undefined>
}

export interface ImportBatchOptions {
  readonly dshHome: string
  readonly scanId?: string
  readonly keys?: readonly string[]
  readonly compression?: 'zstd' | 'none'
  readonly hostPersistence?: HostSessionPersistence
  /** Optional instrumentation hook reporting live SQLite batch Map size during chunked import. */
  readonly onSqliteBatchMapSize?: (size: number) => void
}

export interface ImportItemResult {
  readonly key: string
  readonly source: ImportSourceId
  readonly sourceSessionId: string
  readonly targetSessionId: string
  readonly action: 'imported' | 'appended' | 'skipped' | 'failed'
  readonly addedMessages: number
  readonly totalMessages: number
  readonly lastActivityAt?: string
  readonly artifactPath?: string
  readonly error?: string
}

export interface ImportBatchResult {
  readonly results: readonly ImportItemResult[]
  readonly summary: {
    readonly imported: number
    readonly appended: number
    readonly skipped: number
    readonly failed: number
  }
}

export interface DedupIndexEntry {
  readonly source: ImportSourceId
  readonly sourceSessionId: string
  readonly targetSessionId: string
  readonly messageCount: number
  readonly prefixHash: string
  readonly pendingAttach?: boolean
  readonly inProgress?: boolean
  readonly lastSeq: number
  readonly updatedAt: number
  readonly sourceSize?: number
  readonly sourceMtimeMs?: number
  readonly headSignature?: string
  readonly sidecarSignature?: string
}

export interface DedupIndexFile {
  readonly schemaVersion: 1
  readonly entries: Record<string, DedupIndexEntry>
}

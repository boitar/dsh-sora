/**
 * Persistent unified import configuration store (`$DSH_HOME/import.json`) with
 * automatic lossless one-way migration from legacy `$DSH_HOME/session-import-dirs.json`.
 *
 * Implements L3 discovery storage + user preferences with strict atomic persistence:
 * - Follows configurable `$DSH_HOME` (never hardcodes `~/.dsh/import.json`)
 * - Serialized under `withPathLock`
 * - Parent/file symlink rejection via `ensureSafeWriteTarget`
 * - `0o600` permissions + explicit `fsync` + atomic `rename` (tmp cleanup on error)
 * - `schemaVersion: 1` and max 32 deduplicated custom source entries
 * - Supports both `'directory'` and `'mcp-file'` custom sources, preserving
 *   `displayPath` (UI) and `canonicalPath` (dedup) for local, mapped-drive, and
 *   explicitly authorized UNC network paths
 * - `enabled: false` acts as a persistent blocklist suppressing L4 auto-discovery
 *   so dismissed/disabled paths are never silently re-scanned.
 *
 * @module @dsh-sora/dsh-session-import/core/saved-dirs
 */

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
  SecurityError,
  ensureSafeWriteTarget,
  isUncPath,
  normalizeUserPath,
  readFileBounded,
  runWithTimeoutAndAbort,
  withPathLock,
} from './security.ts'
import {
  clampSettleDays,
  type SettlePresetId,
} from './settle-policy.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const IMPORT_CONFIG_FILENAME = 'import.json'
export const SAVED_DIRS_FILENAME = 'session-import-dirs.json'
export const IMPORT_CONFIG_SCHEMA_VERSION = 1 as const
export const MAX_CUSTOM_SOURCES = 32
export const MAX_SAVED_DIRS = MAX_CUSTOM_SOURCES
const MAX_IMPORT_CONFIG_BYTES = 1024 * 1024 // 1 MiB

export type CustomSourceKind = 'directory' | 'mcp-file'
export type ConflictPolicyPreference = 'skip' | 'overwrite' | 'rename'

export interface CustomSourceEntry {
  readonly id: string
  readonly kind: CustomSourceKind
  /** User-facing path (preserves e.g. Windows mapped drive `Z:\...` or entered UNC path). */
  readonly displayPath: string
  /** Canonical normalized/realpath path used for deduplication and safe scanning. */
  readonly canonicalPath: string
  /** Compatibility alias equal to `canonicalPath`. */
  readonly path: string
  readonly addedAt: number
  readonly label?: string
  readonly enabled: boolean
  readonly isNetworkPath?: boolean
}

export interface ImportUserPreferences {
  readonly settlePreset?: SettlePresetId
  readonly customSettleDays?: number
  readonly sessionViewMode?: 'grouped' | 'flat'
  readonly skillConflictAction?: ConflictPolicyPreference
  readonly mcpConflictAction?: ConflictPolicyPreference
}

export interface ImportConfigFile {
  readonly schemaVersion: 1
  readonly sources: readonly CustomSourceEntry[]
  readonly preferences: ImportUserPreferences
}

export interface SavedDirEntry {
  readonly path: string
  readonly displayPath?: string
  readonly canonicalPath?: string
  readonly kind?: CustomSourceKind
  readonly addedAt: number
  readonly label?: string
  readonly enabled: boolean
  readonly isNetworkPath?: boolean
}

export interface SavedDirsFile {
  readonly schemaVersion: 1
  readonly dirs: readonly SavedDirEntry[]
}

const VALID_SETTLE_PRESETS: ReadonlySet<string> = new Set([
  '1d',
  '3d',
  '7d',
  '30d',
  'all-active',
  'all-settled',
  'custom',
])

const VALID_CONFLICT_POLICIES: ReadonlySet<string> = new Set(['skip', 'overwrite', 'rename'])

export function importConfigFilePath(dshHome: string): string {
  return join(dshHome, IMPORT_CONFIG_FILENAME)
}

export function savedDirsFilePath(dshHome: string): string {
  return join(dshHome, SAVED_DIRS_FILENAME)
}

function makeCustomSourceId(kind: CustomSourceKind, canonicalPath: string): string {
  const key = `${kind}:${normalizePathForCompare(canonicalPath)}`
  return `src-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`
}

function sanitizeLabel(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0
    ? raw.trim().slice(0, 80)
    : undefined
}

function sanitizePreferences(raw: unknown): ImportUserPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const obj = raw as Record<string, unknown>
  const out: {
    settlePreset?: SettlePresetId
    customSettleDays?: number
    sessionViewMode?: 'grouped' | 'flat'
    skillConflictAction?: ConflictPolicyPreference
    mcpConflictAction?: ConflictPolicyPreference
  } = {}
  if (typeof obj.settlePreset === 'string' && VALID_SETTLE_PRESETS.has(obj.settlePreset)) {
    out.settlePreset = obj.settlePreset as SettlePresetId
  }
  if (typeof obj.customSettleDays === 'number' && Number.isFinite(obj.customSettleDays)) {
    out.customSettleDays = clampSettleDays(obj.customSettleDays)
  }
  if (obj.sessionViewMode === 'grouped' || obj.sessionViewMode === 'flat') {
    out.sessionViewMode = obj.sessionViewMode
  }
  if (typeof obj.skillConflictAction === 'string' && VALID_CONFLICT_POLICIES.has(obj.skillConflictAction)) {
    out.skillConflictAction = obj.skillConflictAction as ConflictPolicyPreference
  }
  if (typeof obj.mcpConflictAction === 'string' && VALID_CONFLICT_POLICIES.has(obj.mcpConflictAction)) {
    out.mcpConflictAction = obj.mcpConflictAction as ConflictPolicyPreference
  }
  return out
}

function parseSourceEntries(rawList: unknown): CustomSourceEntry[] {
  if (!Array.isArray(rawList)) return []
  const seen = new Set<string>()
  const valid: CustomSourceEntry[] = []

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const kind: CustomSourceKind = rec.kind === 'mcp-file' ? 'mcp-file' : 'directory'
    const rawDisplay = typeof rec.displayPath === 'string'
      ? rec.displayPath
      : (typeof rec.path === 'string' ? rec.path : '')
    const rawCanonical = typeof rec.canonicalPath === 'string'
      ? rec.canonicalPath
      : (typeof rec.path === 'string' ? rec.path : rawDisplay)
    if (!rawDisplay && !rawCanonical) continue

    let displayPath: string
    let canonicalPath: string
    try {
      displayPath = normalizeUserPath(rawDisplay || rawCanonical, { allowUnc: true, rejectTraversal: true })
      canonicalPath = normalizeUserPath(rawCanonical || displayPath, { allowUnc: true, rejectTraversal: true })
    } catch {
      continue
    }
    if (kind === 'mcp-file' && !displayPath.toLowerCase().endsWith('.json') && !canonicalPath.toLowerCase().endsWith('.json')) {
      continue
    }

    const dedupKey = `${kind}:${normalizePathForCompare(canonicalPath)}`
    const displayKey = `${kind}:${normalizePathForCompare(displayPath)}`
    if (seen.has(dedupKey) || seen.has(displayKey)) continue
    seen.add(dedupKey)
    seen.add(displayKey)

    const addedAt = typeof rec.addedAt === 'number' && Number.isFinite(rec.addedAt)
      ? rec.addedAt
      : Date.now()
    const label = sanitizeLabel(rec.label)
    const enabled = rec.enabled !== false
    const isNetworkPath = rec.isNetworkPath === true || isUncPath(displayPath) || isUncPath(canonicalPath)
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0
      ? rec.id.trim().slice(0, 48)
      : makeCustomSourceId(kind, canonicalPath)

    valid.push({
      id,
      kind,
      displayPath,
      canonicalPath,
      path: canonicalPath,
      addedAt,
      ...(label ? { label } : {}),
      enabled,
      ...(isNetworkPath ? { isNetworkPath: true } : {}),
    })
    if (valid.length >= MAX_CUSTOM_SOURCES) break
  }

  return valid
}

async function canonicalizeCustomSourcePath(
  rawPath: string,
  kind: CustomSourceKind,
  options: {
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly realpathImpl?: typeof realpath
  } = {},
): Promise<{
  readonly displayPath: string
  readonly canonicalPath: string
  readonly compareKeys: readonly string[]
  readonly isNetworkPath: boolean
}> {
  const cleaned = normalizeUserPath(rawPath, { allowUnc: true, rejectTraversal: true })
  if (kind === 'mcp-file' && !cleaned.toLowerCase().endsWith('.json')) {
    throw new SecurityError('INVALID_MCP_FILE', `MCP config file must have a .json extension: ${cleaned}`)
  }

  const inputIsUnc = isUncPath(cleaned)
  const lookupTarget = inputIsUnc ? cleaned : resolve(cleaned)
  const realpathFn = options.realpathImpl ?? realpath

  let canonicalPath = cleaned
  try {
    const resolvedReal = await runWithTimeoutAndAbort(
      async () => await realpathFn(lookupTarget),
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
        label: `Canonicalize custom source (${cleaned})`,
      },
    )
    // Secondary post-realpath validation: allows mapped drive -> UNC while hard-rejecting device paths.
    canonicalPath = normalizeUserPath(resolvedReal, { allowUnc: true, rejectTraversal: true })
  } catch (err) {
    // Re-throw explicit security errors from post-realpath validation; tolerate unmounted/ENOENT paths.
    if (err instanceof SecurityError && (err.code === 'UNSAFE_PATH' || err.code === 'PATH_TRAVERSAL')) {
      throw err
    }
    canonicalPath = cleaned
  }

  const isNetworkPath = inputIsUnc || isUncPath(canonicalPath)
  const keys = new Set<string>([
    normalizePathForCompare(canonicalPath),
    normalizePathForCompare(cleaned),
  ])
  return {
    displayPath: cleaned,
    canonicalPath,
    compareKeys: [...keys],
    isNetworkPath,
  }
}

async function fileExistsSafe(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    return true
  }
}

async function writeImportConfigAtomic(dshHome: string, data: ImportConfigFile): Promise<void> {
  const safePath = await ensureSafeWriteTarget(dshHome, importConfigFilePath(dshHome))
  const tmpPath = `${safePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const payload = `${JSON.stringify(data, null, 2)}\n`
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(tmpPath, flags, 0o600)
    await fh.writeFile(payload, 'utf8')
    await fh.sync()
    await fh.close()
    fh = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, safePath)
  } catch (err) {
    if (fh) {
      try { await fh.close() } catch { /* ignore */ }
    }
    try { await unlink(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

async function readImportConfigFileDirectly(filePath: string): Promise<ImportConfigFile | null> {
  try {
    const rawBuf = await readFileBounded(filePath, MAX_IMPORT_CONFIG_BYTES)
    const parsed = JSON.parse(rawBuf.toString('utf8')) as Partial<ImportConfigFile> & { dirs?: unknown }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.schemaVersion === 1) {
        const sources = parseSourceEntries(Array.isArray(parsed.sources) ? parsed.sources : parsed.dirs)
        const preferences = sanitizePreferences(parsed.preferences)
        return { schemaVersion: 1, sources, preferences }
      }
    }
  } catch {
    // Missing or unreadable
  }
  return null
}

async function readLegacySavedDirsDirectly(dshHome: string): Promise<CustomSourceEntry[] | null> {
  const legacyPath = savedDirsFilePath(dshHome)
  if (!(await fileExistsSafe(legacyPath))) return null
  try {
    const rawBuf = await readFileBounded(legacyPath, MAX_IMPORT_CONFIG_BYTES)
    const parsed = JSON.parse(rawBuf.toString('utf8')) as Partial<SavedDirsFile>
    if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.dirs)) {
      return parseSourceEntries(parsed.dirs)
    }
  } catch {
    // Corrupt or unreadable legacy file
  }
  return null
}

/**
 * Internal unlocked reader (callers mutating or migrating MUST hold `import-config` lock).
 * When `$DSH_HOME/import.json` does not exist yet and legacy `$DSH_HOME/session-import-dirs.json`
 * exists, performs a lossless one-way migration into `$DSH_HOME/import.json`.
 */
async function loadImportConfigUnlocked(
  dshHome: string,
  options: { readonly persistMigration: boolean },
): Promise<ImportConfigFile> {
  const configPath = importConfigFilePath(dshHome)
  if (await fileExistsSafe(configPath)) {
    const existing = await readImportConfigFileDirectly(configPath)
    if (existing) return existing
    return { schemaVersion: 1, sources: [], preferences: {} }
  }

  const migratedSources = await readLegacySavedDirsDirectly(dshHome)
  if (migratedSources !== null) {
    const migrated: ImportConfigFile = {
      schemaVersion: 1,
      sources: migratedSources,
      preferences: {},
    }
    if (options.persistMigration) {
      try {
        await writeImportConfigAtomic(dshHome, migrated)
      } catch {
        // Non-fatal if dshHome is read-only during a pure scan; still return migrated entries in memory.
      }
    }
    return migrated
  }

  return { schemaVersion: 1, sources: [], preferences: {} }
}

/** Load `$DSH_HOME/import.json`, automatically migrating legacy `$DSH_HOME/session-import-dirs.json` if needed. */
export async function loadImportConfig(dshHome: string): Promise<ImportConfigFile> {
  const configPath = importConfigFilePath(dshHome)
  if (await fileExistsSafe(configPath)) {
    const direct = await readImportConfigFileDirectly(configPath)
    return direct ?? { schemaVersion: 1, sources: [], preferences: {} }
  }
  const legacyPath = savedDirsFilePath(dshHome)
  if (!(await fileExistsSafe(legacyPath))) {
    return { schemaVersion: 1, sources: [], preferences: {} }
  }
  const lockKey = `import-config:${resolve(configPath)}`
  return await withPathLock(lockKey, () => loadImportConfigUnlocked(dshHome, { persistMigration: true }))
}

export async function updateImportConfigLocked(
  dshHome: string,
  mutator: (current: ImportConfigFile) => ImportConfigFile | Promise<ImportConfigFile>,
): Promise<ImportConfigFile> {
  const lockKey = `import-config:${resolve(importConfigFilePath(dshHome))}`
  return await withPathLock(lockKey, async () => {
    const current = await loadImportConfigUnlocked(dshHome, { persistMigration: false })
    const next = await mutator(current)
    const normalized: ImportConfigFile = {
      schemaVersion: 1,
      sources: next.sources.slice(0, MAX_CUSTOM_SOURCES),
      preferences: sanitizePreferences(next.preferences),
    }
    await writeImportConfigAtomic(dshHome, normalized)
    return normalized
  })
}

export async function upsertCustomSource(
  dshHome: string,
  input: {
    readonly path: string
    readonly kind?: CustomSourceKind
    readonly label?: string
    readonly enabled?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly realpathImpl?: typeof realpath
  },
): Promise<{ readonly config: ImportConfigFile; readonly entry: CustomSourceEntry }> {
  const kind: CustomSourceKind = input.kind === 'mcp-file' ? 'mcp-file' : 'directory'
  const { displayPath, canonicalPath, compareKeys, isNetworkPath } = await canonicalizeCustomSourcePath(
    input.path,
    kind,
    {
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.realpathImpl ? { realpathImpl: input.realpathImpl } : {}),
    },
  )
  const cleanLabel = sanitizeLabel(input.label)
  const keySet = new Set(compareKeys)
  let savedEntry!: CustomSourceEntry

  const config = await updateImportConfigLocked(dshHome, (cur) => {
    const idx = cur.sources.findIndex(
      (s) =>
        s.kind === kind
        && (keySet.has(normalizePathForCompare(s.canonicalPath)) || keySet.has(normalizePathForCompare(s.displayPath))),
    )
    const nextSources = [...cur.sources]
    if (idx >= 0) {
      const prev = nextSources[idx]!
      savedEntry = {
        id: prev.id,
        kind,
        displayPath,
        canonicalPath,
        path: canonicalPath,
        addedAt: prev.addedAt,
        ...(cleanLabel !== undefined ? { label: cleanLabel } : (prev.label ? { label: prev.label } : {})),
        enabled: input.enabled ?? true,
        ...(isNetworkPath ? { isNetworkPath: true } : {}),
      }
      nextSources[idx] = savedEntry
    } else {
      if (nextSources.length >= MAX_CUSTOM_SOURCES) {
        throw new SecurityError('SAVED_DIRS_LIMIT', `Maximum of ${MAX_CUSTOM_SOURCES} custom sources reached`)
      }
      savedEntry = {
        id: makeCustomSourceId(kind, canonicalPath),
        kind,
        displayPath,
        canonicalPath,
        path: canonicalPath,
        addedAt: Date.now(),
        ...(cleanLabel ? { label: cleanLabel } : {}),
        enabled: input.enabled ?? true,
        ...(isNetworkPath ? { isNetworkPath: true } : {}),
      }
      nextSources.push(savedEntry)
    }
    return {
      schemaVersion: 1,
      sources: nextSources,
      preferences: cur.preferences,
    }
  })

  return { config, entry: savedEntry }
}

export async function setCustomSourceEnabled(
  dshHome: string,
  rawPath: string,
  enabled: boolean,
  options: { readonly kind?: CustomSourceKind; readonly label?: string } = {},
): Promise<ImportConfigFile> {
  const { config } = await upsertCustomSource(dshHome, {
    path: rawPath,
    kind: options.kind ?? 'directory',
    enabled,
    ...(options.label ? { label: options.label } : {}),
  })
  return config
}

export async function removeCustomSource(
  dshHome: string,
  rawPath: string,
  kind?: CustomSourceKind,
): Promise<{ readonly config: ImportConfigFile; readonly removed?: CustomSourceEntry }> {
  const effectiveKind: CustomSourceKind = kind ?? (rawPath.trim().toLowerCase().endsWith('.json') ? 'mcp-file' : 'directory')
  const { compareKeys } = await canonicalizeCustomSourcePath(rawPath, effectiveKind)
  const keySet = new Set(compareKeys)
  let removed: CustomSourceEntry | undefined

  const config = await updateImportConfigLocked(dshHome, (cur) => {
    const kept: CustomSourceEntry[] = []
    for (const s of cur.sources) {
      const kindMatches = kind === undefined || s.kind === kind
      const pathMatches =
        keySet.has(normalizePathForCompare(s.canonicalPath))
        || keySet.has(normalizePathForCompare(s.displayPath))
      if (kindMatches && pathMatches && !removed) {
        removed = s
        continue
      }
      kept.push(s)
    }
    return {
      schemaVersion: 1,
      sources: kept,
      preferences: cur.preferences,
    }
  })

  return { config, ...(removed ? { removed } : {}) }
}

export async function updateImportPreferences(
  dshHome: string,
  patch: Partial<ImportUserPreferences>,
): Promise<ImportConfigFile> {
  return await updateImportConfigLocked(dshHome, (cur) => ({
    schemaVersion: 1,
    sources: cur.sources,
    preferences: sanitizePreferences({
      ...cur.preferences,
      ...patch,
    }),
  }))
}

function toSavedDirsFile(config: ImportConfigFile): SavedDirsFile {
  return {
    schemaVersion: 1,
    dirs: config.sources
      .filter((s) => s.kind === 'directory')
      .map((s): SavedDirEntry => ({
        path: s.canonicalPath,
        displayPath: s.displayPath,
        canonicalPath: s.canonicalPath,
        kind: s.kind,
        addedAt: s.addedAt,
        ...(s.label ? { label: s.label } : {}),
        enabled: s.enabled,
        ...(s.isNetworkPath ? { isNetworkPath: true } : {}),
      })),
  }
}

/** Backward-compatible reader returning custom directory entries from `$DSH_HOME/import.json` (with auto-migration). */
export async function loadSavedDirs(dshHome: string): Promise<SavedDirsFile> {
  return toSavedDirsFile(await loadImportConfig(dshHome))
}

export async function updateSavedDirsLocked(
  dshHome: string,
  mutator: (current: SavedDirsFile) => SavedDirsFile | Promise<SavedDirsFile>,
): Promise<SavedDirsFile> {
  const updated = await updateImportConfigLocked(dshHome, async (cur) => {
    const dirFile = toSavedDirsFile(cur)
    const nextDirFile = await mutator(dirFile)
    const nonDirSources = cur.sources.filter((s) => s.kind !== 'directory')
    const nextDirSources = parseSourceEntries(nextDirFile.dirs)
    return {
      schemaVersion: 1,
      sources: [...nextDirSources, ...nonDirSources].slice(0, MAX_CUSTOM_SOURCES),
      preferences: cur.preferences,
    }
  })
  return toSavedDirsFile(updated)
}

export async function upsertSavedDir(
  dshHome: string,
  input: { readonly path: string; readonly label?: string; readonly enabled?: boolean },
): Promise<SavedDirsFile> {
  const { config } = await upsertCustomSource(dshHome, {
    path: input.path,
    kind: 'directory',
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  })
  return toSavedDirsFile(config)
}

export async function setSavedDirEnabled(
  dshHome: string,
  rawPath: string,
  enabled: boolean,
  label?: string,
): Promise<SavedDirsFile> {
  return await upsertSavedDir(dshHome, {
    path: rawPath,
    enabled,
    ...(label ? { label } : {}),
  })
}

export async function removeSavedDir(
  dshHome: string,
  rawPath: string,
): Promise<SavedDirsFile> {
  const { config } = await removeCustomSource(dshHome, rawPath, 'directory')
  return toSavedDirsFile(config)
}

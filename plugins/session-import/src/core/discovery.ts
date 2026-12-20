/**
 * 4-layer zero-stall session root discovery engine:
 * - L1: Case-insensitive environment variables (`getEnvCaseInsensitive`)
 * - L2: Read-only config file pointers (`settings.json`, `config.toml`, `.claude.json`)
 *       via `O_NOFOLLOW` + `(dev, ino)` bounded reads (`< 1 MiB`)
 * - L3: Persisted saved directories (`$DSH_HOME/session-import-dirs.json`) with
 *       `enabled: false` blocklist support
 * - L4: O(1) fixed-anchor `lstat` probing on caller-supplied Windows fixed non-C
 *       drives (STRICTLY no recursive walk; never probes `D:`-`Z:` on its own)
 *
 * @module @dsh-sora/dsh-session-import/core/discovery
 */

import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
  getEnvCaseInsensitive,
  isUncPath,
  normalizeUserPath,
  readFileBounded,
  runWithTimeoutAndAbort,
} from './security.ts'
import type { SavedDirEntry } from './saved-dirs.ts'
import type { ImportSourceId } from './types.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const MAX_CONFIG_FILE_BYTES = 1024 * 1024 // 1 MiB
export const MAX_OMP_PROFILE_DIRS = 32
export const DEFAULT_L4_DRIVE_TIMEOUT_MS = 1_500
const FIXED_DRIVE_RE = /^[A-Za-z]:\\$/

export type DiscoveryLayer = 'L1' | 'L2' | 'L3' | 'L4' | 'default' | 'custom'

export interface DiscoveredRootInfo {
  readonly source: ImportSourceId | 'all'
  readonly path: string
  readonly layer: DiscoveryLayer
}

/** Expand leading `~` against `homeDir`. */
export function expandTildePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

/**
 * Validate a config-sourced path (`~` expansion + UNC/device/bare-drive rejection +
 * non-symlink check) and return its canonical realpath if it exists as expected.
 */
export async function resolveSafeConfigPointer(
  rawPath: string,
  homeDir: string,
  expect: 'dir' | 'file' = 'dir',
): Promise<string | undefined> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return undefined
  const expanded = expandTildePath(rawPath, homeDir)
  let cleaned: string
  try {
    cleaned = normalizeUserPath(expanded)
  } catch {
    return undefined
  }
  const abs = resolve(cleaned)
  try {
    const lst = await lstat(abs)
    if (lst.isSymbolicLink()) return undefined
    if (expect === 'dir' && !lst.isDirectory()) return undefined
    if (expect === 'file' && !lst.isFile()) return undefined
    return await realpath(abs)
  } catch {
    return undefined
  }
}

/** Safely read a UTF-8 config file (< 1 MiB) using `O_NOFOLLOW` + `(dev, ino)` checks. */
export async function readBoundedConfigText(
  filePath: string,
  maxBytes: number = MAX_CONFIG_FILE_BYTES,
): Promise<string | undefined> {
  try {
    const buf = await readFileBounded(filePath, maxBytes)
    return buf.toString('utf8')
  } catch {
    return undefined
  }
}

/** L2: Read `<agentDir>/settings.json#sessionDir` safely. */
export async function readJsonSessionDirPointer(
  settingsJsonPath: string,
  homeDir: string,
): Promise<string | undefined> {
  const text = await readBoundedConfigText(settingsJsonPath)
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const candidate = parsed.sessionDir ?? parsed.sessionsDir
    if (typeof candidate !== 'string' || candidate.trim().length === 0) return undefined
    return await resolveSafeConfigPointer(candidate, homeDir, 'dir')
  } catch {
    return undefined
  }
}

/** L2: Read-only path hints from `~/.claude.json` (`projectsDir` / `configDir`). */
export async function readClaudeJsonProjectHints(
  claudeJsonPath: string,
  homeDir: string,
): Promise<string[]> {
  const text = await readBoundedConfigText(claudeJsonPath)
  if (!text) return []
  const hints: string[] = []
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    for (const key of ['projectsDir', 'sessionsDir']) {
      const val = parsed[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        const safe = await resolveSafeConfigPointer(val, homeDir, 'dir')
        if (safe) hints.push(safe)
      }
    }
    const cfgDir = parsed.configDir ?? parsed.claudeConfigDir
    if (typeof cfgDir === 'string' && cfgDir.trim().length > 0) {
      const safe = await resolveSafeConfigPointer(join(expandTildePath(cfgDir, homeDir), 'projects'), homeDir, 'dir')
      if (safe) hints.push(safe)
    }
  } catch {
    // Non-fatal malformed JSON
  }
  return hints
}

function unquoteTomlValue(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return undefined
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return undefined
}

/**
 * L2: Read-only extraction of custom Codex session/home paths from `config.toml`
 * (`sessions_dir`, `session_dir`, `archived_sessions_dir`, `codex_home`).
 */
export async function readCodexConfigDirHints(
  configTomlPath: string,
  homeDir: string,
): Promise<string[]> {
  const text = await readBoundedConfigText(configTomlPath)
  if (!text) return []
  const hints: string[] = []
  let inRootSection = true
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      const section = line.toLowerCase()
      inRootSection = section === '[history]' || section === '[sessions]' || section === '[storage]'
      continue
    }
    if (!inRootSection) continue
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(['"][^'"]*['"])/.exec(line)
    if (!m) continue
    const key = m[1]!.toLowerCase()
    const val = unquoteTomlValue(m[2]!)
    if (!val) continue
    if (key === 'sessions_dir' || key === 'session_dir' || key === 'archived_sessions_dir') {
      const safe = await resolveSafeConfigPointer(val, homeDir, 'dir')
      if (safe) hints.push(safe)
    } else if (key === 'codex_home') {
      const base = expandTildePath(val, homeDir)
      const s1 = await resolveSafeConfigPointer(join(base, 'sessions'), homeDir, 'dir')
      const s2 = await resolveSafeConfigPointer(join(base, 'archived_sessions'), homeDir, 'dir')
      if (s1) hints.push(s1)
      if (s2) hints.push(s2)
    }
  }
  return hints
}

/**
 * Enumerate non-symlink profile subdirectories under `<ompRoot>/profiles/`
 * capped strictly at `MAX_OMP_PROFILE_DIRS` (32).
 */
export async function listOmpProfileDirs(ompRoot: string): Promise<string[]> {
  const profilesDir = join(ompRoot, 'profiles')
  let entries
  try {
    const rootLst = await lstat(profilesDir)
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return []
    entries = await readdir(profilesDir, { withFileTypes: true })
  } catch {
    return []
  }

  const dirs: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (dirs.length >= MAX_OMP_PROFILE_DIRS) break
    if (entry.name.includes('\0') || entry.name === '.' || entry.name === '..') continue
    const full = join(profilesDir, entry.name)
    try {
      const lst = await lstat(full)
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue
      dirs.push(await realpath(full))
    } catch {
      continue
    }
  }
  return dirs
}

/**
 * Validate caller-supplied `fixedDrives` strictly on the Host:
 * - Only accepts exact `/^[A-Za-z]:\\$/` drive roots (blocks path injection)
 * - Excludes the system drive (`C:\` or `SystemDrive` env var)
 * - Deduplicates case-insensitively
 */
export function sanitizeNonSystemFixedDrives(
  rawDrives: unknown,
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  if (!Array.isArray(rawDrives) || rawDrives.length === 0) return []
  const sysDriveEnv = getEnvCaseInsensitive(env, 'SystemDrive') ?? 'C:'
  const sysLetter = /^[A-Za-z]/.test(sysDriveEnv) ? sysDriveEnv[0]!.toUpperCase() : 'C'

  const seen = new Set<string>()
  const result: string[] = []
  for (const item of rawDrives) {
    if (typeof item !== 'string') continue
    if (!FIXED_DRIVE_RE.test(item)) continue
    const letter = item[0]!.toUpperCase()
    if (letter === sysLetter) continue
    const normalized = `${letter}:\\`
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

interface L4AnchorSpec {
  readonly source: ImportSourceId
  readonly segments: readonly string[]
  readonly kind: 'dir' | 'file'
}

function buildL4Anchors(username?: string): L4AnchorSpec[] {
  const anchors: L4AnchorSpec[] = [
    { source: 'claude-code', segments: ['.claude', 'projects'], kind: 'dir' },
    { source: 'codex', segments: ['.codex', 'sessions'], kind: 'dir' },
    { source: 'codex', segments: ['.codex', 'archived_sessions'], kind: 'dir' },
    { source: 'pi', segments: ['.pi', 'agent', 'sessions'], kind: 'dir' },
    { source: 'omp', segments: ['.omp', 'agent', 'sessions'], kind: 'dir' },
    { source: 'dsh', segments: ['.dsh', 'sessions'], kind: 'dir' },
    { source: 'opencode', segments: ['opencode', 'opencode.db'], kind: 'file' },
    { source: 'opencode', segments: ['AppData', 'Local', 'opencode', 'opencode.db'], kind: 'file' },
    { source: 'pi-desktop', segments: ['AppData', 'Roaming', 'pi-desktop'], kind: 'dir' },
  ]
  if (username && /^[A-Za-z0-9._ -]+$/.test(username) && username !== '.' && username !== '..') {
    anchors.push(
      { source: 'claude-code', segments: ['Users', username, '.claude', 'projects'], kind: 'dir' },
      { source: 'codex', segments: ['Users', username, '.codex', 'sessions'], kind: 'dir' },
      { source: 'codex', segments: ['Users', username, '.codex', 'archived_sessions'], kind: 'dir' },
      { source: 'pi', segments: ['Users', username, '.pi', 'agent', 'sessions'], kind: 'dir' },
      { source: 'omp', segments: ['Users', username, '.omp', 'agent', 'sessions'], kind: 'dir' },
      { source: 'dsh', segments: ['Users', username, '.dsh', 'sessions'], kind: 'dir' },
      { source: 'opencode', segments: ['Users', username, '.local', 'share', 'opencode', 'opencode.db'], kind: 'file' },
    )
  }
  return anchors
}

async function probeL4AnchorSafe(
  driveRootReal: string,
  segments: readonly string[],
  kind: 'dir' | 'file',
  signal?: AbortSignal,
  fsOps?: { readonly lstat?: typeof lstat; readonly realpath?: typeof realpath },
): Promise<string | undefined> {
  if (signal?.aborted) return undefined
  const lstatFn = fsOps?.lstat ?? lstat
  const realpathFn = fsOps?.realpath ?? realpath
  // Check each intermediate segment for symlinks so no symlink escape can occur on any component.
  let cursor = driveRootReal
  for (const seg of segments) {
    if (signal?.aborted) return undefined
    cursor = join(cursor, seg)
    try {
      const lst = await lstatFn(cursor)
      if (signal?.aborted) return undefined
      if (lst.isSymbolicLink()) return undefined
    } catch {
      return undefined
    }
  }
  if (signal?.aborted) return undefined
  try {
    const finalLst = await lstatFn(cursor)
    if (signal?.aborted) return undefined
    if (finalLst.isSymbolicLink()) return undefined
    if (kind === 'dir' && !finalLst.isDirectory()) return undefined
    if (kind === 'file' && !finalLst.isFile()) return undefined
    const realTarget = await realpathFn(cursor)
    if (signal?.aborted) return undefined
    const rel = relative(driveRootReal, realTarget)
    if (rel.startsWith('..') || isAbsolute(rel)) return undefined
    return realTarget
  } catch {
    return undefined
  }
}

/**
 * L4: Perform O(1) fixed-anchor `lstat` probing on non-system fixed drives.
 * Strictly NEVER walks directories recursively, honors L3 `disabledPathKeys`,
 * and enforces an independent per-drive timeout budget (`DEFAULT_L4_DRIVE_TIMEOUT_MS` = 1.5s)
 * so a sleeping or slow VDI drive can never stall global discovery.
 */
export async function probeNonSystemFixedDrives(options: {
  readonly fixedDrives?: unknown
  readonly homeDir: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly disabledPathKeys?: ReadonlySet<string>
  readonly driveTimeoutMs?: number
  readonly signal?: AbortSignal
  readonly onDriveTimeout?: (drive: string, timeoutMs: number) => void
  /** Test-only hook mapping e.g. `D:\` to a local temporary fixture root. */
  readonly driveRootMapper?: (driveRoot: string) => string | undefined
  /** Test-only hook overriding per-drive anchor probing for deterministic slow-drive tests. */
  readonly probeDriveImpl?: (
    drive: string,
    mappedRoot: string,
    anchors: readonly L4AnchorSpec[],
    signal?: AbortSignal,
  ) => Promise<Array<{ readonly source: ImportSourceId; readonly path: string }>>
  /** Test-only hook overriding `realpath` / `lstat` for deterministic timeout cancellation tests. */
  readonly fsOps?: {
    readonly realpath?: typeof realpath
    readonly lstat?: typeof lstat
  }
}): Promise<DiscoveredRootInfo[]> {
  if (options.signal?.aborted) return []
  const drives = sanitizeNonSystemFixedDrives(options.fixedDrives, options.env)
  if (drives.length === 0) return []

  const username = getEnvCaseInsensitive(options.env, 'USERNAME')
    ?? getEnvCaseInsensitive(options.env, 'USER')
    ?? basename(options.homeDir)
  const anchors = buildL4Anchors(username)
  const disabled = options.disabledPathKeys ?? new Set<string>()
  const driveTimeoutMs = Math.max(1, options.driveTimeoutMs ?? DEFAULT_L4_DRIVE_TIMEOUT_MS)

  const probeOneDrive = async (
    drive: string,
  ): Promise<Array<{ readonly source: ImportSourceId; readonly path: string }>> => {
    if (options.signal?.aborted) return []
    const mappedRoot = options.driveRootMapper ? options.driveRootMapper(drive) : drive
    if (!mappedRoot) return []

    const driveController = new AbortController()
    const driveSignal = driveController.signal

    const work = async (): Promise<Array<{ readonly source: ImportSourceId; readonly path: string }>> => {
      if (driveSignal.aborted) return []
      if (options.probeDriveImpl) {
        return await options.probeDriveImpl(drive, mappedRoot, anchors, driveSignal)
      }
      let realDriveRoot: string
      try {
        realDriveRoot = await (options.fsOps?.realpath ?? realpath)(mappedRoot)
      } catch {
        return []
      }
      if (driveSignal.aborted) return []
      const probed = await Promise.all(
        anchors.map(async (anchor) => {
          if (driveSignal.aborted) return undefined
          const hitPath = await probeL4AnchorSafe(realDriveRoot, anchor.segments, anchor.kind, driveSignal, options.fsOps)
          return hitPath ? { source: anchor.source, path: hitPath } : undefined
        }),
      )
      if (driveSignal.aborted) return []
      return probed.filter((h): h is { readonly source: ImportSourceId; readonly path: string } => h !== undefined)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      const outcome = await Promise.race<
        | { readonly kind: 'ok'; readonly hits: Array<{ readonly source: ImportSourceId; readonly path: string }> }
        | { readonly kind: 'timeout' }
        | { readonly kind: 'aborted' }
      >([
        work().then((hits) => ({ kind: 'ok' as const, hits })),
        new Promise<{ readonly kind: 'timeout' }>((res) => {
          timer = setTimeout(() => {
            driveController.abort()
            res({ kind: 'timeout' })
          }, driveTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
        ...(options.signal
          ? [
              new Promise<{ readonly kind: 'aborted' }>((res) => {
                if (options.signal!.aborted) {
                  driveController.abort()
                  res({ kind: 'aborted' })
                  return
                }
                onAbort = () => {
                  driveController.abort()
                  res({ kind: 'aborted' })
                }
                options.signal!.addEventListener('abort', onAbort, { once: true })
              }),
            ]
          : []),
      ])
      if (outcome.kind === 'timeout') {
        driveController.abort()
        options.onDriveTimeout?.(drive, driveTimeoutMs)
        return []
      }
      if (outcome.kind === 'aborted') {
        driveController.abort()
        return []
      }
      return outcome.hits
    } catch {
      return []
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort && options.signal) {
        options.signal.removeEventListener('abort', onAbort)
      }
    }
  }

  const perDriveResults = await Promise.all(drives.map((drive) => probeOneDrive(drive)))

  const hits: DiscoveredRootInfo[] = []
  const seen = new Set<string>()
  for (const driveHits of perDriveResults) {
    for (const hit of driveHits) {
      const cmpKey = normalizePathForCompare(hit.path)
      if (disabled.has(cmpKey)) continue
      const dedupKey = `${hit.source}:${cmpKey}`
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      hits.push({ source: hit.source, path: hit.path, layer: 'L4' })
    }
  }

  return hits
}

/** Partition L3 saved directories into enabled roots and disabled blocklist keys. */
export function partitionSavedDirs(dirs: readonly SavedDirEntry[]): {
  readonly enabledPaths: string[]
  readonly disabledKeys: Set<string>
} {
  const enabledPaths: string[] = []
  const disabledKeys = new Set<string>()
  for (const entry of dirs) {
    const key = normalizePathForCompare(entry.path)
    if (entry.enabled) {
      enabledPaths.push(entry.path)
    } else {
      disabledKeys.add(key)
    }
  }
  return { enabledPaths, disabledKeys }
}

export interface DedupDirsOptions {
  /** Set `true` ONLY for explicitly user-added/selected custom scan roots (never for auto-discovery). */
  readonly allowUnc?: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly onError?: (rawPath: string, error: unknown) => void
  readonly fsOps?: {
    readonly realpath?: typeof realpath
    readonly lstat?: typeof lstat
  }
}

/** Normalize and deduplicate candidate existing directories via `realpath` (rejects UNC by default). */
export async function dedupExistingRealDirs(
  candidates: readonly string[],
  options: DedupDirsOptions = {},
): Promise<string[]> {
  const allowUnc = Boolean(options.allowUnc)
  const realpathFn = options.fsOps?.realpath ?? realpath
  const lstatFn = options.fsOps?.lstat ?? lstat
  const timeoutMs = options.timeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of candidates) {
    if (options.signal?.aborted) break
    if (!raw || typeof raw !== 'string') continue
    let cleaned: string
    try {
      cleaned = normalizeUserPath(raw, { allowUnc, rejectTraversal: allowUnc })
    } catch (err) {
      options.onError?.(raw, err)
      continue
    }
    try {
      const lookupTarget = isUncPath(cleaned) ? cleaned : resolve(cleaned)
      const probe = async (): Promise<string | undefined> => {
        const real = await realpathFn(lookupTarget)
        const validated = normalizeUserPath(real, { allowUnc, rejectTraversal: allowUnc })
        const lst = await lstatFn(validated)
        if (!lst.isDirectory()) return undefined
        return validated
      }
      const real = (allowUnc || options.signal || options.timeoutMs !== undefined)
        ? await runWithTimeoutAndAbort(() => probe(), {
            timeoutMs,
            ...(options.signal ? { signal: options.signal } : {}),
            label: `Probe directory (${cleaned})`,
          })
        : await probe()
      if (!real) continue
      const key = normalizePathForCompare(real)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(real)
    } catch (err) {
      options.onError?.(raw, err)
      continue
    }
  }
  return result
}

/** Normalize and deduplicate candidate existing regular files via `realpath`. */
export async function dedupExistingRealFiles(candidates: readonly string[]): Promise<string[]> {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue
    let cleaned: string
    try {
      cleaned = normalizeUserPath(raw)
    } catch {
      continue
    }
    try {
      const abs = resolve(cleaned)
      const lst = await lstat(abs)
      if (lst.isSymbolicLink() || !lst.isFile()) continue
      const real = await realpath(abs)
      const key = normalizePathForCompare(real)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(real)
    } catch {
      continue
    }
  }
  return result
}

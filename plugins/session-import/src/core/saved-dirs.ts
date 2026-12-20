/**
 * Persistent unified import configuration store (`$DSH_HOME/import.json`) with
 * automatic lossless one-way migration from legacy `$DSH_HOME/session-import-dirs.json`.
 *
 * Implements L3 discovery storage + user preferences with strict atomic persistence:
 * - Follows configurable `$DSH_HOME` (never hardcodes `~/.dsh/import.json`)
 * - Serialized across both threads and processes (`withPathLock` + cross-process
 *   `O_CREAT | O_EXCL | O_NOFOLLOW` lock file with stale recovery & backoff retry)
 * - Fail-closed config reading: non-`ENOENT` read/parse/size errors abort writes
 *   rather than silently wiping valid config or shadowing legacy `session-import-dirs.json`
 * - Enforces pre-write 1 MiB UTF-8 byte cap aligned with reader cap
 * - Eliminates tmp-file race window via handle-bound `fh.chmod(0o600)` + `fh.sync()`
 *   and pre-`rename` `(dev, ino)` + non-symlink parent/target verification
 * - Unconditionally validates leaf & ancestor non-symlink components on save, Undo,
 *   toggle-enable, and legacy `/saved-dirs` paths
 * - `enabled: false` acts as a persistent blocklist suppressing L4 auto-discovery
 *
 * @module @dsh-sora/dsh-session-import/core/saved-dirs
 */

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, open, readdir, realpath, rename, unlink, utimes } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { formatSafeJsonParseError } from './parsers.ts'
import {
  DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
  SecurityError,
  assertNoSymlinkComponents,
  ensureSafeWriteTarget,
  isUncPath,
  normalizeUserPath,
  raceWithAbortAndDeadline,
  withPathLock,
} from './security.ts'
import {
  clampSettleDays,
  type SettlePresetId,
} from './settle-policy.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const IMPORT_CONFIG_FILENAME = 'import.json'
export const SAVED_DIRS_FILENAME = 'session-import-dirs.json'
export const IMPORT_CONFIG_LOCK_FILENAME = '.import.json.lock'
export const IMPORT_CONFIG_LOCK_DIRNAME = '.import-config-lock.d'
export const IMPORT_CONFIG_SCHEMA_VERSION = 1 as const
export const MAX_CUSTOM_SOURCES = 32
export const MAX_SAVED_DIRS = MAX_CUSTOM_SOURCES
export const MAX_IMPORT_CONFIG_BYTES = 1024 * 1024 // 1 MiB
const CROSS_PROCESS_LOCK_TIMEOUT_MS = 10_000
const CROSS_PROCESS_LOCK_STALE_MS = 15_000
const SLOT_LOCK_ENTRY_RE = /^slot-(\d+)\.(lock|done)$/
const SINGLE_HANDLE_READ_CHUNK_BYTES = 64 * 1024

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
  /** Monotonic persisted write revision used for cross-request/client ordering (I4 + I7). */
  readonly revision: number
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

function importConfigLockFilePath(dshHome: string): string {
  return join(dshHome, IMPORT_CONFIG_LOCK_FILENAME)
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

function sanitizeRevision(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0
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

function throwIfAborted(signal: AbortSignal | undefined, action: string): void {
  if (signal?.aborted) {
    throw new SecurityError('SCAN_ABORTED', `${action} cancelled`)
  }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal, 'Import config lock wait')
  await new Promise<void>((resolveSleep, rejectSleep) => {
    let onAbort: (() => void) | undefined
    const timer = setTimeout(() => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    if (signal) {
      onAbort = () => {
        clearTimeout(timer)
        rejectSleep(new SecurityError('SCAN_ABORTED', 'Import config lock wait cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export interface CrossProcessLockOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly staleMs?: number
  readonly heartbeatMs?: number
}

export interface ConfigWriteHookOptions {
  /** Test-only hook invoked after final pre-rename identity checks and immediately before `rename`. */
  readonly onBeforeRename?: (tmpPath: string, targetPath: string) => Promise<void>
}

class ConfigWriteConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigWriteConflictError'
  }
}

async function readLockTokenIdentity(
  lockPath: string,
  expectedToken: string,
  expectedDev: bigint,
  expectedIno: bigint,
): Promise<boolean> {
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(lockPath, fsConstants.O_RDONLY | noFollowFlag)
    const st = await fh.stat({ bigint: true })
    if (!st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno || st.size > 4096n) {
      return false
    }
    const buf = Buffer.allocUnsafe(Number(st.size))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const raw = buf.subarray(0, bytesRead).toString('utf8').trim()
    try {
      const parsed = JSON.parse(raw) as { token?: unknown }
      return parsed?.token === expectedToken
    } catch {
      return raw === expectedToken
    }
  } catch {
    return false
  } finally {
    if (fh) {
      try { await fh.close() } catch { /* ignore */ }
    }
  }
}

async function createExclusiveLockFile(
  lockPath: string,
  token: string,
  epoch: number,
): Promise<{ readonly dev: bigint; readonly ino: bigint }> {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  const fh = await open(lockPath, flags, 0o600)
  try {
    const now = Date.now()
    await fh.writeFile(JSON.stringify({ token, epoch, pid: process.pid, createdAt: now, heartbeatAt: now }), 'utf8')
    if (process.platform !== 'win32') {
      await fh.chmod(0o600)
    }
    await fh.sync()
    const st = await fh.stat({ bigint: true })
    return { dev: st.dev, ino: st.ino }
  } finally {
    await fh.close()
  }
}

interface LockSlotSnapshot {
  readonly maxEpoch: number
  readonly maxHasLock: boolean
  readonly maxHasDone: boolean
  readonly entries: ReadonlyArray<{ readonly name: string; readonly epoch: number; readonly kind: 'lock' | 'done' }>
}

async function scanLockSlots(lockDir: string): Promise<LockSlotSnapshot> {
  const names = await readdir(lockDir)
  let maxEpoch = 0
  let maxHasLock = false
  let maxHasDone = false
  const entries: Array<{ readonly name: string; readonly epoch: number; readonly kind: 'lock' | 'done' }> = []
  for (const name of names) {
    const m = SLOT_LOCK_ENTRY_RE.exec(name)
    if (!m) continue
    const epoch = Number(m[1])
    if (!Number.isSafeInteger(epoch) || epoch <= 0) continue
    const kind = m[2] as 'lock' | 'done'
    entries.push({ name, epoch, kind })
    if (epoch > maxEpoch) {
      maxEpoch = epoch
      maxHasLock = kind === 'lock'
      maxHasDone = kind === 'done'
    } else if (epoch === maxEpoch) {
      if (kind === 'lock') maxHasLock = true
      if (kind === 'done') maxHasDone = true
    }
  }
  return { maxEpoch, maxHasLock, maxHasDone, entries }
}

async function ensureSafeLockDir(dshHome: string): Promise<string> {
  const lockDirTarget = join(dshHome, IMPORT_CONFIG_LOCK_DIRNAME)
  // Ensure `dshHome` itself exists & is not a symlink, then safely create/verify `lockDir` with 0o700.
  const safeAnchor = await ensureSafeWriteTarget(dshHome, join(lockDirTarget, '.anchor'))
  const lockDir = dirname(safeAnchor)
  if (process.platform !== 'win32') {
    try {
      await chmod(lockDir, 0o700)
    } catch {
      // Best-effort tightening if already owned by user
    }
  }
  return lockDir
}

/**
 * Cross-Worker / cross-process exclusive lock using monotonic Epoch slots under
 * `$DSH_HOME/.import-config-lock.d/slot-<E>.{lock,done}` (I4):
 *
 * - NEVER calls `unlink` on a shared fixed lock path or another writer's slot to steal a stale lock,
 *   eliminating ALL late-`unlink` TOCTOU races across concurrent reclaimers and >15s stalls!
 * - Acquires via `O_CREAT | O_EXCL | O_NOFOLLOW` on `slot-<maxEpoch + 1>.lock`, then re-scans
 *   `lockDir` to prove no `K > E` or `slot-<E>.done` exists before entering the critical section.
 * - Refreshes its own `slot-<E>.lock` mtime via heartbeat and re-verifies highest-epoch ownership
 *   immediately before atomic `rename(tmp, import.json)` publish.
 * - Releases via atomic `rename(slot-<E>.lock, slot-<E>.done)` so `maxEpoch` NEVER resets to 0,
 *   and only garbage-collects strictly older `K < E` historical artifacts.
 * - Preserves fail-closed timeout behavior (zero unlink busy-loop) if a non-regular legacy
 *   `.import.json.lock` directory is present.
 */
async function withCrossProcessFileLock<T>(
  dshHome: string,
  fn: (verifyLockOwned: () => Promise<boolean>) => Promise<T>,
  options: CrossProcessLockOptions = {},
): Promise<T> {
  throwIfAborted(options.signal, 'Import config write')
  const legacyLockPath = join(dshHome, IMPORT_CONFIG_LOCK_FILENAME)
  const lockDir = await ensureSafeLockDir(dshHome)
  const token = `${process.pid}:${Date.now()}:${randomBytes(8).toString('hex')}`
  const timeoutMs = Math.max(50, options.timeoutMs ?? CROSS_PROCESS_LOCK_TIMEOUT_MS)
  const staleMs = Math.max(100, options.staleMs ?? CROSS_PROCESS_LOCK_STALE_MS)
  const heartbeatMs = Math.max(25, options.heartbeatMs ?? Math.min(2_000, Math.floor(staleMs / 3)))
  const deadline = Date.now() + timeoutMs

  let acquired = false
  let myEpoch = 0
  let myLockPath = ''
  let lockDev = 0n
  let lockIno = 0n
  let attempt = 0

  const isStillHighestEpochOwner = async (
    targetPath: string,
    targetEpoch: number,
    targetDev: bigint,
    targetIno: bigint,
  ): Promise<boolean> => {
    const owned = await readLockTokenIdentity(targetPath, token, targetDev, targetIno)
    if (!owned) return false
    try {
      const snap = await scanLockSlots(lockDir)
      return snap.maxEpoch === targetEpoch && !snap.maxHasDone
    } catch {
      return false
    }
  }

  while (!acquired) {
    throwIfAborted(options.signal, 'Import config lock acquisition')
    if (Date.now() >= deadline) {
      throw new SecurityError('IMPORT_CONFIG_LOCK_TIMEOUT', 'Timed out waiting for import configuration lock')
    }

    // 1. Respect any pre-existing legacy `.import.json.lock` entry (symlink -> reject;
    //    directory -> obey deadline & backoff with 0 unlink calls; active file -> wait;
    //    stale regular file -> proceed directly to monotonic slot acquisition without racing unlink).
    let blockedByLegacy = false
    try {
      const legLst = await lstat(legacyLockPath, { bigint: true })
      if (legLst.isSymbolicLink()) {
        throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink lock file: ${legacyLockPath}`)
      }
      if (!legLst.isFile() || Date.now() - Number(legLst.mtimeMs) <= staleMs) {
        blockedByLegacy = true
      }
    } catch (legErr) {
      if (legErr instanceof SecurityError) throw legErr
      if ((legErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        blockedByLegacy = true
      }
    }

    if (!blockedByLegacy) {
      // 2. Inspect monotonic epoch slots in `$DSH_HOME/.import-config-lock.d/`
      const snap = await scanLockSlots(lockDir)
      let canAdvanceEpoch = true
      if (snap.maxEpoch > 0 && !snap.maxHasDone && snap.maxHasLock) {
        const topLockPath = join(lockDir, `slot-${snap.maxEpoch}.lock`)
        try {
          const topLst = await lstat(topLockPath, { bigint: true })
          if (topLst.isSymbolicLink()) {
            throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink slot lock: ${topLockPath}`)
          }
          if (!topLst.isFile() || Date.now() - Number(topLst.mtimeMs) <= staleMs) {
            // Active slot lock (or non-regular blocker): wait with backoff, NEVER unlink.
            canAdvanceEpoch = false
          }
        } catch (topErr) {
          if (topErr instanceof SecurityError) throw topErr
          if ((topErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            // Top slot was just renamed to `.done`; immediately re-scan on next iteration.
            if (Date.now() >= deadline) {
              throw new SecurityError('IMPORT_CONFIG_LOCK_TIMEOUT', 'Timed out waiting for import configuration lock')
            }
            continue
          }
          canAdvanceEpoch = false
        }
      }

      if (canAdvanceEpoch) {
        const candidateEpoch = snap.maxEpoch + 1
        const candidatePath = join(lockDir, `slot-${candidateEpoch}.lock`)
        try {
          const created = await createExclusiveLockFile(candidatePath, token, candidateEpoch)
          // Post-create fence: verify NO higher epoch `K > candidateEpoch` and NO `slot-<E>.done` appeared.
          const isHighest = await isStillHighestEpochOwner(candidatePath, candidateEpoch, created.dev, created.ino)
          if (isHighest) {
            myEpoch = candidateEpoch
            myLockPath = candidatePath
            lockDev = created.dev
            lockIno = created.ino
            acquired = true
            break
          }
          // We lost the race to a higher epoch; safely unlink ONLY our own losing slot file and retry.
          try {
            if (await readLockTokenIdentity(candidatePath, token, created.dev, created.ino)) {
              await unlink(candidatePath)
            }
          } catch {
            // Best-effort cleanup of our own losing slot
          }
        } catch (createErr) {
          const code = (createErr as NodeJS.ErrnoException | null)?.code
          if (code === 'ELOOP') {
            throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink slot lock: ${candidatePath}`)
          }
          if (code !== 'EEXIST') {
            throw createErr
          }
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new SecurityError('IMPORT_CONFIG_LOCK_TIMEOUT', 'Timed out waiting for import configuration lock')
    }
    attempt += 1
    const remaining = Math.max(1, deadline - Date.now())
    const backoff = Math.min(remaining, Math.min(80, 8 + attempt * 4 + Math.floor(Math.random() * 12)))
    await sleepWithAbort(backoff, options.signal)
  }

  // Opportunistically clean up an already-stale legacy single-file `.import.json.lock` ONLY
  // while safely holding our monotonic slot lock (never used for mutual exclusion).
  try {
    const legLst = await lstat(legacyLockPath, { bigint: true })
    if (!legLst.isSymbolicLink() && legLst.isFile() && Date.now() - Number(legLst.mtimeMs) > staleMs) {
      await unlink(legacyLockPath)
    }
  } catch {
    // Ignore ENOENT or already-removed legacy lock
  }

  const verifyLockOwned = async (): Promise<boolean> =>
    await isStillHighestEpochOwner(myLockPath, myEpoch, lockDev, lockIno)

  let heartbeatBusy = false
  const heartbeatTimer = setInterval(() => {
    if (heartbeatBusy) return
    heartbeatBusy = true
    void (async () => {
      try {
        const lst = await lstat(myLockPath, { bigint: true })
        if (!lst.isSymbolicLink() && lst.isFile() && lst.dev === lockDev && lst.ino === lockIno) {
          const nowDate = new Date()
          await utimes(myLockPath, nowDate, nowDate)
        }
      } catch {
        // Best-effort heartbeat; highest-epoch check before publish handles lost lock cleanly.
      } finally {
        heartbeatBusy = false
      }
    })()
  }, heartbeatMs)
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()

  try {
    return await fn(verifyLockOwned)
  } finally {
    clearInterval(heartbeatTimer)
    try {
      // Atomic release: `rename(slot-<E>.lock, slot-<E>.done)` preserves monotonic `maxEpoch` so it NEVER resets to 0.
      if (await readLockTokenIdentity(myLockPath, token, lockDev, lockIno)) {
        const donePath = join(lockDir, `slot-${myEpoch}.done`)
        await rename(myLockPath, donePath)
      }
    } catch {
      // Already moved or no longer owned by us
    }
    // Safe bounded GC of strictly older `K < myEpoch` artifacts:
    // - `K < myEpoch` `.done` markers are unconditionally safe to remove (we keep `slot-<myEpoch>.done` as the floor)
    // - `K < myEpoch` zombie `.lock` files are only removed once aged beyond `2 * staleMs`
    // NEVER touches `K >= myEpoch`.
    try {
      const snap = await scanLockSlots(lockDir)
      if (snap.maxEpoch >= myEpoch) {
        const now = Date.now()
        for (const entry of snap.entries) {
          if (entry.epoch >= myEpoch) continue
          const oldPath = join(lockDir, entry.name)
          if (entry.kind === 'done') {
            try { await unlink(oldPath) } catch { /* ignore */ }
          } else {
            try {
              const oldLst = await lstat(oldPath, { bigint: true })
              if (!oldLst.isSymbolicLink() && oldLst.isFile() && now - Number(oldLst.mtimeMs) > staleMs * 2) {
                await unlink(oldPath)
              }
            } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // Best-effort historical GC
    }
  }
}

/**
 * Validate and canonicalize a custom source path:
 * - Always rejects control chars (before trim), Win32 device paths, and `..` traversal
 * - Walks EVERY existing ancestor and leaf component via `lstat()` BEFORE `realpath()`
 *   so symlinks on leaf OR ancestor directories are unconditionally rejected (B1)
 * - Re-validates post-`realpath()` result under `allowUnc: true, rejectTraversal: true`
 */
async function canonicalizeCustomSourcePath(
  rawPath: string,
  kind: CustomSourceKind,
  options: {
    readonly requireExisting?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly realpathImpl?: typeof realpath
  } = {},
): Promise<{
  readonly displayPath: string
  readonly canonicalPath: string
  readonly compareKeys: readonly string[]
  readonly isNetworkPath: boolean
  readonly exists: boolean
}> {
  throwIfAborted(options.signal, 'Canonicalize custom source')
  const cleaned = normalizeUserPath(rawPath, { allowUnc: true, rejectTraversal: true })
  if (kind === 'mcp-file' && !cleaned.toLowerCase().endsWith('.json')) {
    throw new SecurityError('INVALID_MCP_FILE', `MCP config file must have a .json extension: ${cleaned}`)
  }

  const verified = await assertNoSymlinkComponents(cleaned, {
    allowUnc: true,
    rejectTraversal: true,
    expect: kind === 'mcp-file' ? 'file' : 'dir',
    allowNotExistLeaf: !options.requireExisting,
    allowNotExistAncestors: !options.requireExisting,
    timeoutMs: options.timeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.realpathImpl ? { fsOps: { realpath: options.realpathImpl } } : {}),
  })

  const keys = new Set<string>([
    normalizePathForCompare(verified.canonicalPath),
    normalizePathForCompare(verified.displayPath),
  ])
  return {
    displayPath: verified.displayPath,
    canonicalPath: verified.canonicalPath,
    compareKeys: [...keys],
    isNetworkPath: verified.isNetworkPath,
    exists: verified.exists,
  }
}

async function neutralizeTamperedConfigPublish(
  safePath: string,
  tamperedDev: bigint,
  tamperedIno: bigint,
  previousValidBytes: Buffer | null,
): Promise<void> {
  // If a verified valid `import.json` existed prior to the tampered publish, restore it atomically
  // with strict 0o600 permissions; otherwise unlink the forged file so a subsequent GET can NEVER
  // adopt forged data or stay shadowed over a genuine legacy `session-import-dirs.json` (I3).
  if (previousValidBytes !== null) {
    const restoreTmp = `${safePath}.restore-${process.pid}-${randomBytes(6).toString('hex')}`
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
    let rfh: Awaited<ReturnType<typeof open>> | null = null
    let restored = false
    try {
      rfh = await open(restoreTmp, flags, 0o600)
      await rfh.writeFile(previousValidBytes)
      if (process.platform !== 'win32') {
        await rfh.chmod(0o600)
      }
      await rfh.sync()
      const rStat = await rfh.stat({ bigint: true })
      if (process.platform === 'win32') {
        await rfh.close()
        rfh = null
      }
      await rename(restoreTmp, safePath)
      restored = true
      const checkLst = await lstat(safePath, { bigint: true })
      if (
        !checkLst.isSymbolicLink()
        && checkLst.isFile()
        && checkLst.dev === rStat.dev
        && checkLst.ino === rStat.ino
        && (process.platform === 'win32' || (Number(checkLst.mode) & 0o777) === 0o600)
      ) {
        return
      }
    } catch {
      // Fall through to strict unlink cleanup below
    } finally {
      if (rfh) {
        try { await rfh.close() } catch { /* ignore */ }
      }
      if (!restored) {
        try { await unlink(restoreTmp) } catch { /* ignore */ }
      }
    }
  }

  try {
    const curLst = await lstat(safePath, { bigint: true })
    if (
      curLst.isSymbolicLink()
      || (curLst.dev === tamperedDev && curLst.ino === tamperedIno)
      || (process.platform !== 'win32' && (Number(curLst.mode) & 0o077) !== 0)
    ) {
      await unlink(safePath)
    }
  } catch {
    // Ignore ENOENT / cleanup failure; caller still throws CONFIG_INTEGRITY_VIOLATION.
  }
}

async function writeImportConfigAtomic(
  dshHome: string,
  data: ImportConfigFile,
  options: {
    readonly signal?: AbortSignal
    readonly expectedRevision?: number
    readonly verifyLockOwned?: () => Promise<boolean>
    readonly onBeforeRename?: (tmpPath: string, targetPath: string) => Promise<void>
  } = {},
): Promise<void> {
  const signal = options.signal
  throwIfAborted(signal, 'Write import configuration')
  const payload = `${JSON.stringify(data, null, 2)}\n`
  const payloadBytes = Buffer.byteLength(payload, 'utf8')
  if (payloadBytes > MAX_IMPORT_CONFIG_BYTES) {
    throw new SecurityError(
      'IMPORT_CONFIG_TOO_LARGE',
      `Import configuration exceeds maximum size (${payloadBytes} > ${MAX_IMPORT_CONFIG_BYTES} bytes)`,
    )
  }

  const safePath = await ensureSafeWriteTarget(dshHome, importConfigFilePath(dshHome))
  const tmpPath = `${safePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  let renamed = false
  let previousValidBytes: Buffer | null = null
  try {
    throwIfAborted(signal, 'Write import configuration')
    fh = await open(tmpPath, flags, 0o600)
    await fh.writeFile(payload, 'utf8')
    // Set restrictive permissions & fsync directly on the open FileHandle (eliminates path-based chmod race, I3).
    if (process.platform !== 'win32') {
      await fh.chmod(0o600)
    }
    await fh.sync()
    const handleStat = await fh.stat({ bigint: true })

    // On POSIX, keep `fh` open across `rename` + post-rename verification so the kernel pins
    // `(handleStat.dev, handleStat.ino)` and no replacement file can ever reuse that inode (I3).
    // On Windows, close before `rename` because renaming an open handle fails with EPERM/EBUSY.
    if (process.platform === 'win32') {
      await fh.close()
      fh = null
    }

    // Aborted signal must never commit the staged file to disk (I2).
    throwIfAborted(signal, 'Write import configuration')

    // Re-verify tmp file identity `(dev, ino)` plus non-symlink parent & target before atomic rename (I3).
    const tmpLst = await lstat(tmpPath, { bigint: true })
    if (
      tmpLst.isSymbolicLink()
      || !tmpLst.isFile()
      || tmpLst.dev !== handleStat.dev
      || tmpLst.ino !== handleStat.ino
      || (process.platform !== 'win32' && (Number(tmpLst.mode) & 0o777) !== 0o600)
    ) {
      throw new SecurityError('SYMLINK_ESCAPE', 'Temporary import config file identity changed before rename')
    }
    const parentLst = await lstat(dirname(safePath))
    if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
      throw new SecurityError('SYMLINK_ESCAPE', 'Import configuration parent directory is not a safe directory')
    }
    // Snapshot the prior verified `import.json` bytes via a SINGLE `O_RDONLY | O_NOFOLLOW`
    // handle (`fh.stat()` + same-handle read) so we never snapshot a symlink or forged 0o644 file (I3).
    const priorSnap = await readConfigSingleHandle(safePath, MAX_IMPORT_CONFIG_BYTES, {
      ...(signal ? { signal } : {}),
      label: 'Snapshot existing import configuration',
    })
    if (priorSnap !== null && (process.platform === 'win32' || (priorSnap.mode & 0o077) === 0)) {
      previousValidBytes = priorSnap.buffer
    }

    // CAS ownership + revision check right before publish prevents a slow writer from clobbering a newer commit (I4).
    if (options.verifyLockOwned) {
      const stillOwned = await options.verifyLockOwned()
      if (!stillOwned) {
        throw new ConfigWriteConflictError('Import configuration lock ownership lost before rename')
      }
    }
    if (options.expectedRevision !== undefined) {
      const onDisk = await readImportConfigFileStrict(safePath, signal)
      const diskRev = onDisk ? onDisk.revision : 0
      if (diskRev !== options.expectedRevision) {
        throw new ConfigWriteConflictError(
          `Import configuration revision changed before publish (expected ${options.expectedRevision}, found ${diskRev})`,
        )
      }
    }

    if (options.onBeforeRename) {
      await options.onBeforeRename(tmpPath, safePath)
    }

    // Final synchronous abort check immediately adjacent to `rename` (I2).
    throwIfAborted(signal, 'Write import configuration')

    await rename(tmpPath, safePath)
    renamed = true

    // Post-rename verification while `fh` is still open on POSIX closes the pre-rename swap window (I3):
    // if `tmpPath` was replaced with a forged file (e.g. 0o644) right before `rename`, `(dev, ino)` or mode mismatches!
    // Immediately neutralize/restore the tampered target so a subsequent GET can NEVER adopt forged data.
    const publishedLst = await lstat(safePath, { bigint: true })
    if (
      publishedLst.isSymbolicLink()
      || !publishedLst.isFile()
      || publishedLst.dev !== handleStat.dev
      || publishedLst.ino !== handleStat.ino
      || (process.platform !== 'win32' && (Number(publishedLst.mode) & 0o777) !== 0o600)
    ) {
      await neutralizeTamperedConfigPublish(safePath, publishedLst.dev, publishedLst.ino, previousValidBytes)
      throw new SecurityError(
        'CONFIG_INTEGRITY_VIOLATION',
        'Published import configuration failed post-rename identity or permission verification',
      )
    }
  } catch (err) {
    if (!renamed) {
      try { await unlink(tmpPath) } catch { /* ignore */ }
    }
    throw err
  } finally {
    if (fh) {
      try { await fh.close() } catch { /* ignore */ }
    }
  }
}

/**
 * Open a configuration file ONCE with `O_RDONLY | O_NOFOLLOW`, verify file type/size/mode
 * via `fh.stat()` on that EXACT descriptor, and read all bytes from the SAME descriptor.
 * Eliminates the `lstat(path)` -> `open(path)` TOCTOU window where a concurrent `rename()`
 * could swap in a forged `0o644` file between permission check and content read (I3).
 */
async function readConfigSingleHandle(
  filePath: string,
  maxBytes: number,
  options: { readonly signal?: AbortSignal; readonly label: string },
): Promise<{ readonly buffer: Buffer; readonly mode: number } | null> {
  const signal = options.signal
  throwIfAborted(signal, options.label)
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0

  let preWinDev: bigint | undefined
  let preWinIno: bigint | undefined
  if (noFollowFlag === 0) {
    let preLst
    try {
      preLst = await raceWithAbortAndDeadline(lstat(filePath, { bigint: true }), {
        ...(signal ? { signal } : {}),
        label: options.label,
      })
    } catch (err) {
      if (err instanceof SecurityError) throw err
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
      throw new SecurityError(
        'IMPORT_CONFIG_UNREADABLE',
        `Failed to inspect configuration: ${(err as NodeJS.ErrnoException)?.code ?? 'I/O error'}`,
      )
    }
    if (preLst.isSymbolicLink()) {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink configuration file: ${filePath}`)
    }
    if (!preLst.isFile()) {
      throw new SecurityError('IMPORT_CONFIG_UNREADABLE', `Refusing non-regular configuration file: ${filePath}`)
    }
    preWinDev = preLst.dev
    preWinIno = preLst.ino
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await raceWithAbortAndDeadline(open(filePath, fsConstants.O_RDONLY | noFollowFlag), {
      ...(signal ? { signal } : {}),
      label: options.label,
      onLateResolve: (lateFh) => {
        void lateFh.close().catch(() => {})
      },
    })
  } catch (err) {
    if (err instanceof SecurityError) throw err
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') {
      throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink configuration file: ${filePath}`)
    }
    throw new SecurityError(
      'IMPORT_CONFIG_UNREADABLE',
      `Failed to open configuration: ${code ?? 'I/O error'}`,
    )
  }

  let pendingIo: Promise<unknown> | null = null
  let aborted = false
  try {
    throwIfAborted(signal, options.label)
    const statPromise = fh.stat({ bigint: true })
    pendingIo = statPromise
    const st = await raceWithAbortAndDeadline(statPromise, {
      ...(signal ? { signal } : {}),
      label: options.label,
    })
    pendingIo = null
    if (!st.isFile()) {
      throw new SecurityError('IMPORT_CONFIG_UNREADABLE', 'Refusing non-regular configuration file')
    }
    if (preWinDev !== undefined && preWinIno !== undefined && (st.dev !== preWinDev || st.ino !== preWinIno)) {
      throw new SecurityError('SYMLINK_ESCAPE', 'Configuration file identity changed during open')
    }
    if (st.size > BigInt(maxBytes)) {
      throw new SecurityError(
        'IMPORT_CONFIG_TOO_LARGE',
        `Configuration exceeds maximum size (${st.size.toString()} > ${maxBytes} bytes)`,
      )
    }

    const chunks: Buffer[] = []
    let totalRead = 0
    while (totalRead <= maxBytes) {
      throwIfAborted(signal, options.label)
      const toRead = Math.min(SINGLE_HANDLE_READ_CHUNK_BYTES, maxBytes + 1 - totalRead)
      const chunk = Buffer.allocUnsafe(toRead)
      const readPromise = fh.read(chunk, 0, toRead, null)
      pendingIo = readPromise
      const { bytesRead } = await raceWithAbortAndDeadline(readPromise, {
        ...(signal ? { signal } : {}),
        label: options.label,
      })
      pendingIo = null
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > maxBytes) {
        throw new SecurityError(
          'IMPORT_CONFIG_TOO_LARGE',
          `Configuration exceeds maximum size (>${maxBytes} bytes)`,
        )
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead))
    }

    return {
      buffer: Buffer.concat(chunks, totalRead),
      mode: Number(st.mode),
    }
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      aborted = true
      throw err
    }
    if (err instanceof SecurityError) throw err
    throw new SecurityError(
      'IMPORT_CONFIG_UNREADABLE',
      `Failed to read configuration: ${(err as NodeJS.ErrnoException)?.code ?? 'I/O error'}`,
    )
  } finally {
    if (aborted && pendingIo) {
      const late = pendingIo
      void fh.close().catch(() => {})
      void late.then(
        () => fh.close().catch(() => {}),
        () => fh.close().catch(() => {}),
      )
    } else {
      await fh.close().catch(() => {})
    }
  }
}

/**
 * Strictly read `$DSH_HOME/import.json` via a single `O_RDONLY | O_NOFOLLOW` descriptor:
 * - Returns `null` ONLY when the file genuinely does not exist (`ENOENT`).
 * - Verifies `fh.stat()` (type, size, POSIX `0o600` mode) and reads content from the EXACT
 *   same open file descriptor, closing the concurrent-GET publish-window TOCTOU (I3).
 * - Throws `SecurityError` (`IMPORT_CONFIG_TOO_LARGE` / `IMPORT_CONFIG_CORRUPT` /
 *   `CONFIG_INTEGRITY_VIOLATION` / `IMPORT_CONFIG_UNREADABLE`) on ANY non-`ENOENT` error (B4).
 */
async function readImportConfigFileStrict(
  filePath: string,
  signal?: AbortSignal,
): Promise<ImportConfigFile | null> {
  const opened = await readConfigSingleHandle(filePath, MAX_IMPORT_CONFIG_BYTES, {
    ...(signal ? { signal } : {}),
    label: 'Read import configuration',
  })
  if (opened === null) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(opened.buffer.toString('utf8'))
  } catch (err) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', `Import configuration is invalid JSON: ${formatSafeJsonParseError(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', 'Import configuration root must be a JSON object')
  }
  const obj = parsed as Partial<ImportConfigFile> & { dirs?: unknown }
  if (obj.schemaVersion !== 1 || (!Array.isArray(obj.sources) && !Array.isArray(obj.dirs))) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', 'Import configuration has unsupported schemaVersion or missing sources list')
  }
  // Verified from the EXACT `fh.stat()` of the descriptor whose bytes we just parsed (I3).
  if (process.platform !== 'win32' && (opened.mode & 0o077) !== 0) {
    throw new SecurityError(
      'CONFIG_INTEGRITY_VIOLATION',
      'Refusing import configuration with insecure permissions (expected 0o600)',
    )
  }
  const sources = parseSourceEntries(Array.isArray(obj.sources) ? obj.sources : obj.dirs)
  const preferences = sanitizePreferences(obj.preferences)
  const revision = sanitizeRevision(obj.revision)
  return { schemaVersion: 1, revision, sources, preferences }
}

/**
 * Strictly read legacy `$DSH_HOME/session-import-dirs.json` via single `O_RDONLY | O_NOFOLLOW` descriptor:
 * Returns `null` ONLY on `ENOENT`; throws `SecurityError` on any non-`ENOENT` error
 * so a write never creates an empty `import.json` that permanently shadows legacy data (B4).
 */
async function readLegacySavedDirsStrict(
  dshHome: string,
  signal?: AbortSignal,
): Promise<CustomSourceEntry[] | null> {
  const legacyPath = savedDirsFilePath(dshHome)
  const opened = await readConfigSingleHandle(legacyPath, MAX_IMPORT_CONFIG_BYTES, {
    ...(signal ? { signal } : {}),
    label: 'Read legacy saved-dirs configuration',
  })
  if (opened === null) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(opened.buffer.toString('utf8'))
  } catch (err) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', `Legacy saved-dirs file is invalid JSON: ${formatSafeJsonParseError(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', 'Legacy saved-dirs root must be a JSON object')
  }
  const obj = parsed as Partial<SavedDirsFile>
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.dirs)) {
    throw new SecurityError('IMPORT_CONFIG_CORRUPT', 'Legacy saved-dirs file has invalid schemaVersion or dirs array')
  }
  return parseSourceEntries(obj.dirs)
}

async function fileExistsStrict(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    // Non-ENOENT (EACCES, EIO, etc.) must be handled by strict reader, not treated as absent.
    return true
  }
}

/**
 * Internal unlocked reader (callers mutating or migrating MUST hold both intra-process
 * and cross-process locks).
 * When `$DSH_HOME/import.json` is genuinely `ENOENT` and legacy `$DSH_HOME/session-import-dirs.json`
 * exists, performs a lossless one-way migration into `$DSH_HOME/import.json`.
 */
async function loadImportConfigUnlocked(
  dshHome: string,
  options: {
    readonly persistMigration: boolean
    readonly signal?: AbortSignal
    readonly verifyLockOwned?: () => Promise<boolean>
    readonly onBeforeRename?: (tmpPath: string, targetPath: string) => Promise<void>
  },
): Promise<ImportConfigFile> {
  throwIfAborted(options.signal, 'Load import configuration')
  const configPath = importConfigFilePath(dshHome)
  const existing = await readImportConfigFileStrict(configPath, options.signal)
  if (existing !== null) {
    return existing
  }

  const migratedSources = await readLegacySavedDirsStrict(dshHome, options.signal)
  if (migratedSources !== null) {
    const migrated: ImportConfigFile = {
      schemaVersion: 1,
      revision: 1,
      sources: migratedSources,
      preferences: {},
    }
    if (options.persistMigration) {
      try {
        await writeImportConfigAtomic(dshHome, migrated, {
          ...(options.signal ? { signal: options.signal } : {}),
          expectedRevision: 0,
          ...(options.verifyLockOwned ? { verifyLockOwned: options.verifyLockOwned } : {}),
          ...(options.onBeforeRename ? { onBeforeRename: options.onBeforeRename } : {}),
        })
      } catch (err) {
        // NEVER swallow SecurityError (CONFIG_INTEGRITY_VIOLATION, SYMLINK_ESCAPE, SCAN_ABORTED,
        // IMPORT_CONFIG_TOO_LARGE, etc.) during migration (I3).
        if (err instanceof SecurityError) {
          throw err
        }
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
          // Non-fatal if dshHome is read-only during a pure scan; still return migrated entries in memory.
          return migrated
        }
        throw err
      }
    }
    return migrated
  }

  return { schemaVersion: 1, revision: 0, sources: [], preferences: {} }
}

/** Load `$DSH_HOME/import.json`, automatically migrating legacy `$DSH_HOME/session-import-dirs.json` if needed. */
export async function loadImportConfig(
  dshHome: string,
  options: {
    readonly signal?: AbortSignal
    readonly lockOptions?: CrossProcessLockOptions
    readonly onBeforeRename?: (tmpPath: string, targetPath: string) => Promise<void>
  } = {},
): Promise<ImportConfigFile> {
  throwIfAborted(options.signal, 'Load import configuration')
  const configPath = importConfigFilePath(dshHome)
  const existing = await readImportConfigFileStrict(configPath, options.signal)
  if (existing !== null) {
    return existing
  }
  const legacyPath = savedDirsFilePath(dshHome)
  if (!(await fileExistsStrict(legacyPath))) {
    return { schemaVersion: 1, revision: 0, sources: [], preferences: {} }
  }
  const lockKey = `import-config:${resolve(configPath)}`
  return await withPathLock(lockKey, async () => {
    try {
      return await withCrossProcessFileLock(
        dshHome,
        (verifyLockOwned) =>
          loadImportConfigUnlocked(dshHome, {
            persistMigration: true,
            verifyLockOwned,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onBeforeRename ? { onBeforeRename: options.onBeforeRename } : {}),
          }),
        { ...options.lockOptions, ...(options.signal ? { signal: options.signal } : {}) },
      )
    } catch (err) {
      if (err instanceof SecurityError) {
        throw err
      }
      // If dshHome is read-only so lock file cannot be created, fall back to read-only in-memory migration
      // while NEVER swallowing corruption/size/integrity/abort errors.
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
        return await loadImportConfigUnlocked(dshHome, { persistMigration: false, ...(options.signal ? { signal: options.signal } : {}) })
      }
      throw err
    }
  })
}

export async function updateImportConfigLocked(
  dshHome: string,
  mutator: (current: ImportConfigFile) => ImportConfigFile | Promise<ImportConfigFile>,
  options: {
    readonly signal?: AbortSignal
    readonly lockOptions?: CrossProcessLockOptions
    readonly onBeforeRename?: (tmpPath: string, targetPath: string) => Promise<void>
  } = {},
): Promise<ImportConfigFile> {
  throwIfAborted(options.signal, 'Update import configuration')
  const lockKey = `import-config:${resolve(importConfigFilePath(dshHome))}`
  const MAX_CAS_RETRIES = 10
  return await withPathLock(lockKey, async () => {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      throwIfAborted(options.signal, 'Update import configuration')
      try {
        return await withCrossProcessFileLock(
          dshHome,
          async (verifyLockOwned) => {
            throwIfAborted(options.signal, 'Update import configuration')
            const configPath = importConfigFilePath(dshHome)
            const diskBefore = await readImportConfigFileStrict(configPath, options.signal)
            const expectedDiskRevision = diskBefore ? diskBefore.revision : 0
            const current = diskBefore ?? (await loadImportConfigUnlocked(dshHome, {
              persistMigration: false,
              ...(options.signal ? { signal: options.signal } : {}),
            }))
            const next = await mutator(current)
            throwIfAborted(options.signal, 'Update import configuration')
            const normalized: ImportConfigFile = {
              schemaVersion: 1,
              revision: Math.max(current.revision, sanitizeRevision(next.revision)) + 1,
              sources: next.sources.slice(0, MAX_CUSTOM_SOURCES),
              preferences: sanitizePreferences(next.preferences),
            }
            await writeImportConfigAtomic(dshHome, normalized, {
              ...(options.signal ? { signal: options.signal } : {}),
              expectedRevision: expectedDiskRevision,
              verifyLockOwned,
              ...(options.onBeforeRename ? { onBeforeRename: options.onBeforeRename } : {}),
            })
            return normalized
          },
          { ...options.lockOptions, ...(options.signal ? { signal: options.signal } : {}) },
        )
      } catch (err) {
        if (err instanceof ConfigWriteConflictError && attempt + 1 < MAX_CAS_RETRIES) {
          await sleepWithAbort(10 + Math.floor(Math.random() * 15), options.signal)
          continue
        }
        if (err instanceof ConfigWriteConflictError) {
          throw new SecurityError('IMPORT_CONFIG_CONFLICT', err.message)
        }
        throw err
      }
    }
    throw new SecurityError('IMPORT_CONFIG_CONFLICT', 'Exceeded retry budget while updating import configuration')
  })
}

export async function upsertCustomSource(
  dshHome: string,
  input: {
    readonly path: string
    readonly kind?: CustomSourceKind
    readonly label?: string
    readonly enabled?: boolean
    readonly requireExisting?: boolean
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly realpathImpl?: typeof realpath
  },
): Promise<{ readonly config: ImportConfigFile; readonly entry: CustomSourceEntry }> {
  throwIfAborted(input.signal, 'Save custom source')
  const kind: CustomSourceKind = input.kind === 'mcp-file' ? 'mcp-file' : 'directory'
  const { displayPath, canonicalPath, compareKeys, isNetworkPath } = await canonicalizeCustomSourcePath(
    input.path,
    kind,
    {
      ...(input.requireExisting !== undefined ? { requireExisting: input.requireExisting } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.realpathImpl ? { realpathImpl: input.realpathImpl } : {}),
    },
  )
  const cleanLabel = sanitizeLabel(input.label)
  const keySet = new Set(compareKeys)
  let savedEntry!: CustomSourceEntry

  const config = await updateImportConfigLocked(
    dshHome,
    (cur) => {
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
        revision: cur.revision,
        sources: nextSources,
        preferences: cur.preferences,
      }
    },
    { ...(input.signal ? { signal: input.signal } : {}) },
  )

  return { config, entry: savedEntry }
}

export async function setCustomSourceEnabled(
  dshHome: string,
  rawPath: string,
  enabled: boolean,
  options: { readonly kind?: CustomSourceKind; readonly label?: string; readonly signal?: AbortSignal } = {},
): Promise<ImportConfigFile> {
  throwIfAborted(options.signal, 'Toggle custom source')
  const kind: CustomSourceKind = options.kind ?? 'directory'
  const cleaned = normalizeUserPath(rawPath, { allowUnc: true, rejectTraversal: true })
  if (kind === 'mcp-file' && !cleaned.toLowerCase().endsWith('.json')) {
    throw new SecurityError('INVALID_MCP_FILE', `MCP config file must have a .json extension: ${cleaned}`)
  }

  // Enabling a source MUST re-verify EVERY component of both the requested path
  // AND any persisted `displayPath`/`canonicalPath` against post-save symlink replacement (B1).
  if (enabled) {
    const verified = await canonicalizeCustomSourcePath(cleaned, kind, {
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const keySet = new Set(verified.compareKeys)
    const cleanLabel = sanitizeLabel(options.label)
    return await updateImportConfigLocked(
      dshHome,
      async (cur) => {
        const idx = cur.sources.findIndex(
          (s) =>
            s.kind === kind
            && (keySet.has(normalizePathForCompare(s.canonicalPath)) || keySet.has(normalizePathForCompare(s.displayPath))),
        )
        const nextSources = [...cur.sources]
        if (idx >= 0) {
          const prev = nextSources[idx]!
          // Re-verify persisted displayPath (prevents enabling a saved entry whose original path became a symlink).
          if (normalizePathForCompare(prev.displayPath) !== normalizePathForCompare(verified.displayPath)) {
            await canonicalizeCustomSourcePath(prev.displayPath, kind, {
              ...(options.signal ? { signal: options.signal } : {}),
            })
          }
          nextSources[idx] = {
            ...prev,
            displayPath: prev.displayPath,
            canonicalPath: verified.canonicalPath,
            path: verified.canonicalPath,
            ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
            enabled: true,
            ...(verified.isNetworkPath ? { isNetworkPath: true } : {}),
          }
        } else {
          if (nextSources.length >= MAX_CUSTOM_SOURCES) {
            throw new SecurityError('SAVED_DIRS_LIMIT', `Maximum of ${MAX_CUSTOM_SOURCES} custom sources reached`)
          }
          nextSources.push({
            id: makeCustomSourceId(kind, verified.canonicalPath),
            kind,
            displayPath: verified.displayPath,
            canonicalPath: verified.canonicalPath,
            path: verified.canonicalPath,
            addedAt: Date.now(),
            ...(cleanLabel ? { label: cleanLabel } : {}),
            enabled: true,
            ...(verified.isNetworkPath ? { isNetworkPath: true } : {}),
          })
        }
        return {
          schemaVersion: 1,
          revision: cur.revision,
          sources: nextSources,
          preferences: cur.preferences,
        }
      },
      { ...(options.signal ? { signal: options.signal } : {}) },
    )
  }

  // Disabling: allow disabling an existing saved source even if its target on disk
  // was subsequently replaced by a symlink; for a brand-new L4 blocklist entry, still reject symlinks.
  const rawKey = normalizePathForCompare(cleaned)
  let canonicalKeys: string[] = [rawKey]
  let verifiedNew:
    | { readonly displayPath: string; readonly canonicalPath: string; readonly isNetworkPath: boolean }
    | undefined
  let symlinkErr: unknown
  try {
    const v = await canonicalizeCustomSourcePath(cleaned, kind, {
      ...(options.signal ? { signal: options.signal } : {}),
    })
    canonicalKeys = [...v.compareKeys]
    verifiedNew = v
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'UNSAFE_PATH' || err.code === 'PATH_TRAVERSAL')) {
      throw err
    }
    symlinkErr = err
  }
  const keySet = new Set(canonicalKeys)
  const cleanLabel = sanitizeLabel(options.label)

  return await updateImportConfigLocked(
    dshHome,
    (cur) => {
      const idx = cur.sources.findIndex(
        (s) =>
          s.kind === kind
          && (keySet.has(normalizePathForCompare(s.canonicalPath)) || keySet.has(normalizePathForCompare(s.displayPath))),
      )
      const nextSources = [...cur.sources]
      if (idx >= 0) {
        const prev = nextSources[idx]!
        nextSources[idx] = {
          ...prev,
          ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
          enabled: false,
        }
      } else {
        if (symlinkErr) throw symlinkErr
        if (!verifiedNew) {
          throw new SecurityError('INVALID_PATH', `Cannot disable unrecognized source: ${cleaned}`)
        }
        if (nextSources.length >= MAX_CUSTOM_SOURCES) {
          throw new SecurityError('SAVED_DIRS_LIMIT', `Maximum of ${MAX_CUSTOM_SOURCES} custom sources reached`)
        }
        nextSources.push({
          id: makeCustomSourceId(kind, verifiedNew.canonicalPath),
          kind,
          displayPath: verifiedNew.displayPath,
          canonicalPath: verifiedNew.canonicalPath,
          path: verifiedNew.canonicalPath,
          addedAt: Date.now(),
          ...(cleanLabel ? { label: cleanLabel } : {}),
          enabled: false,
          ...(verifiedNew.isNetworkPath ? { isNetworkPath: true } : {}),
        })
      }
      return {
        schemaVersion: 1,
        revision: cur.revision,
        sources: nextSources,
        preferences: cur.preferences,
      }
    },
    { ...(options.signal ? { signal: options.signal } : {}) },
  )
}

export async function removeCustomSource(
  dshHome: string,
  rawPath: string,
  kind?: CustomSourceKind,
  options: { readonly signal?: AbortSignal } = {},
): Promise<{ readonly config: ImportConfigFile; readonly removed?: CustomSourceEntry }> {
  throwIfAborted(options.signal, 'Remove custom source')
  const cleaned = normalizeUserPath(rawPath, { allowUnc: true, rejectTraversal: true })
  const effectiveKind: CustomSourceKind = kind ?? (cleaned.toLowerCase().endsWith('.json') ? 'mcp-file' : 'directory')
  const keySet = new Set<string>([normalizePathForCompare(cleaned)])
  try {
    const { compareKeys } = await canonicalizeCustomSourcePath(cleaned, effectiveKind, {
      ...(options.signal ? { signal: options.signal } : {}),
    })
    for (const k of compareKeys) keySet.add(k)
  } catch (err) {
    if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
    // Allow removing an already-persisted entry even if its target on disk became a symlink or wrong file type.
  }

  let removed: CustomSourceEntry | undefined
  const config = await updateImportConfigLocked(
    dshHome,
    (cur) => {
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
        revision: cur.revision,
        sources: kept,
        preferences: cur.preferences,
      }
    },
    { ...(options.signal ? { signal: options.signal } : {}) },
  )

  return { config, ...(removed ? { removed } : {}) }
}

export async function updateImportPreferences(
  dshHome: string,
  patch: Partial<ImportUserPreferences>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<ImportConfigFile> {
  return await updateImportConfigLocked(
    dshHome,
    (cur) => ({
      schemaVersion: 1,
      revision: cur.revision,
      sources: cur.sources,
      preferences: sanitizePreferences({
        ...cur.preferences,
        ...patch,
      }),
    }),
    options,
  )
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
      revision: cur.revision,
      sources: [...nextDirSources, ...nonDirSources].slice(0, MAX_CUSTOM_SOURCES),
      preferences: cur.preferences,
    }
  })
  return toSavedDirsFile(updated)
}

export async function upsertSavedDir(
  dshHome: string,
  input: { readonly path: string; readonly label?: string; readonly enabled?: boolean; readonly signal?: AbortSignal },
): Promise<SavedDirsFile> {
  const { config } = await upsertCustomSource(dshHome, {
    path: input.path,
    kind: 'directory',
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return toSavedDirsFile(config)
}

export async function setSavedDirEnabled(
  dshHome: string,
  rawPath: string,
  enabled: boolean,
  label?: string,
  signal?: AbortSignal,
): Promise<SavedDirsFile> {
  const updated = await setCustomSourceEnabled(dshHome, rawPath, enabled, {
    kind: 'directory',
    ...(label ? { label } : {}),
    ...(signal ? { signal } : {}),
  })
  return toSavedDirsFile(updated)
}

export async function removeSavedDir(
  dshHome: string,
  rawPath: string,
  signal?: AbortSignal,
): Promise<SavedDirsFile> {
  const { config } = await removeCustomSource(dshHome, rawPath, 'directory', {
    ...(signal ? { signal } : {}),
  })
  return toSavedDirsFile(config)
}

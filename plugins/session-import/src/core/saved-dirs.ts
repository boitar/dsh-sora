/**
 * Persistent saved-directories registry (`$DSH_HOME/session-import-dirs.json`).
 *
 * Implements L3 discovery storage with strict atomic persistence:
 * - Serialized under `withPathLock`
 * - Parent/file symlink rejection via `ensureSafeWriteTarget`
 * - `0o600` permissions + explicit `fsync` + atomic `rename`
 * - Max 32 normalized, deduplicated entries
 * - `enabled: false` acts as a persistent blocklist suppressing L4 auto-discovery
 *   so dismissed/disabled paths are never silently re-scanned.
 *
 * @module @dsh-mygo/dsh-session-import/core/saved-dirs
 */

import { open, realpath, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  SecurityError,
  ensureSafeWriteTarget,
  normalizeUserPath,
  readFileBounded,
  withPathLock,
} from './security.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const SAVED_DIRS_FILENAME = 'session-import-dirs.json'
export const MAX_SAVED_DIRS = 32
const MAX_SAVED_DIRS_BYTES = 1024 * 1024 // 1 MiB

export interface SavedDirEntry {
  readonly path: string
  readonly addedAt: number
  readonly label?: string
  readonly enabled: boolean
}

export interface SavedDirsFile {
  readonly schemaVersion: 1
  readonly dirs: readonly SavedDirEntry[]
}

export function savedDirsFilePath(dshHome: string): string {
  return join(dshHome, SAVED_DIRS_FILENAME)
}

async function canonicalizeSavedPath(rawPath: string): Promise<{ readonly displayPath: string; readonly compareKey: string }> {
  const cleaned = normalizeUserPath(rawPath)
  const resolvedPath = resolve(cleaned)
  try {
    const real = await realpath(resolvedPath)
    return {
      displayPath: real,
      compareKey: normalizePathForCompare(real),
    }
  } catch {
    // Allow recording paths that are not currently mounted (e.g. cross-platform tests or disabled L4 drives)
    return {
      displayPath: cleaned,
      compareKey: normalizePathForCompare(cleaned),
    }
  }
}

export async function loadSavedDirs(dshHome: string): Promise<SavedDirsFile> {
  const filePath = savedDirsFilePath(dshHome)
  try {
    const rawBuf = await readFileBounded(filePath, MAX_SAVED_DIRS_BYTES)
    const parsed = JSON.parse(rawBuf.toString('utf8')) as Partial<SavedDirsFile>
    if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.dirs)) {
      const seen = new Set<string>()
      const valid: SavedDirEntry[] = []
      for (const item of parsed.dirs) {
        if (!item || typeof item !== 'object') continue
        const rawPath = (item as { path?: unknown }).path
        if (typeof rawPath !== 'string') continue
        let cleaned: string
        try {
          cleaned = normalizeUserPath(rawPath)
        } catch {
          continue
        }
        const key = normalizePathForCompare(cleaned)
        if (seen.has(key)) continue
        seen.add(key)
        const addedAt = typeof (item as { addedAt?: unknown }).addedAt === 'number'
          && Number.isFinite((item as { addedAt: number }).addedAt)
          ? (item as { addedAt: number }).addedAt
          : Date.now()
        const labelRaw = (item as { label?: unknown }).label
        const label = typeof labelRaw === 'string' && labelRaw.trim().length > 0
          ? labelRaw.trim().slice(0, 80)
          : undefined
        const enabled = (item as { enabled?: unknown }).enabled !== false
        valid.push({
          path: cleaned,
          addedAt,
          ...(label ? { label } : {}),
          enabled,
        })
        if (valid.length >= MAX_SAVED_DIRS) break
      }
      return { schemaVersion: 1, dirs: valid }
    }
  } catch {
    // Missing or unreadable file initializes empty.
  }
  return { schemaVersion: 1, dirs: [] }
}

async function writeSavedDirsAtomic(dshHome: string, data: SavedDirsFile): Promise<void> {
  const safePath = await ensureSafeWriteTarget(dshHome, savedDirsFilePath(dshHome))
  const tmpPath = `${safePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const payload = `${JSON.stringify(data, null, 2)}\n`
  const fh = await open(tmpPath, 'wx', 0o600)
  try {
    await fh.writeFile(payload, 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  await rename(tmpPath, safePath)
}

export async function updateSavedDirsLocked(
  dshHome: string,
  mutator: (current: SavedDirsFile) => SavedDirsFile | Promise<SavedDirsFile>,
): Promise<SavedDirsFile> {
  const lockKey = `saved-dirs:${resolve(savedDirsFilePath(dshHome))}`
  return await withPathLock(lockKey, async () => {
    const current = await loadSavedDirs(dshHome)
    const next = await mutator(current)
    await writeSavedDirsAtomic(dshHome, next)
    return next
  })
}

export async function upsertSavedDir(
  dshHome: string,
  input: { readonly path: string; readonly label?: string; readonly enabled?: boolean },
): Promise<SavedDirsFile> {
  const { displayPath, compareKey } = await canonicalizeSavedPath(input.path)
  const cleanLabel = typeof input.label === 'string' && input.label.trim().length > 0
    ? input.label.trim().slice(0, 80)
    : undefined

  return await updateSavedDirsLocked(dshHome, (cur) => {
    const idx = cur.dirs.findIndex((d) => normalizePathForCompare(d.path) === compareKey)
    const nextDirs = [...cur.dirs]
    if (idx >= 0) {
      const prev = nextDirs[idx]!
      nextDirs[idx] = {
        path: displayPath,
        addedAt: prev.addedAt,
        ...(cleanLabel !== undefined ? { label: cleanLabel } : (prev.label ? { label: prev.label } : {})),
        enabled: input.enabled ?? true,
      }
    } else {
      if (nextDirs.length >= MAX_SAVED_DIRS) {
        throw new SecurityError('SAVED_DIRS_LIMIT', `Maximum of ${MAX_SAVED_DIRS} saved directories reached`)
      }
      nextDirs.push({
        path: displayPath,
        addedAt: Date.now(),
        ...(cleanLabel ? { label: cleanLabel } : {}),
        enabled: input.enabled ?? true,
      })
    }
    return { schemaVersion: 1, dirs: nextDirs }
  })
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
  const { compareKey } = await canonicalizeSavedPath(rawPath)
  return await updateSavedDirsLocked(dshHome, (cur) => ({
    schemaVersion: 1,
    dirs: cur.dirs.filter((d) => normalizePathForCompare(d.path) !== compareKey),
  }))
}

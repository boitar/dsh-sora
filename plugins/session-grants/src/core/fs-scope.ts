/**
 * Filesystem direct-parent directory scope derivation, containment, symlink/junction
 * rejection, and TOCTOU-safe pinned-directory verification & write helpers.
 *
 * Security invariants (RFC §4):
 * - Only `write` and `edit` may derive `edit:<canonical-parent-directory>` grants.
 * - Scope covers ONLY the direct parent directory (`src/a.txt` + `src/b.txt`),
 *   NEVER subdirectories (`src/sub/c.txt`), NEVER string-prefix siblings (`src2/a.txt`),
 *   and NEVER symlink / Windows junction escapes.
 * - Target parent directory MUST already exist as a real physical directory so its
 *   `(dev, ino)` identity can be verified before approval, before grant hit, and
 *   immediately before publication.
 * - On platforms where a kernel-pinned directory handle cannot be established
 *   (e.g., Windows without `DSH_SORA_ROOTFS_HELPER`), safely fails closed and
 *   degrades to single-shot approval.
 *
 * @module @dsh-sora/dsh-session-grants/fs-scope
 */

import { spawn } from 'node:child_process'
import { constants as fsConstants, realpath as fsRealpath } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { PinnedDirIdentity } from './grant-spec.ts'

const realpathNative = promisify(fsRealpath.native)

export interface ResolvedFsTargetLike {
  readonly displayPath: string
  readonly targetKey: string
}

export interface FsContainmentProviderLike {
  isPathContained?(candidatePath: string, rootPath: string, caseSensitive?: boolean): Promise<boolean>
}

export interface FsScopeOptions {
  readonly platform?: NodeJS.Platform
  readonly rootfsHelperBin?: string
}

export interface DirectParentScopeResult {
  readonly scopeKey: string
  readonly scopeLabel: string
  readonly pinnedDir: PinnedDirIdentity
}

function pathApiFor(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === 'win32' ? win32 : posix
}

/**
 * Normalize a canonical directory path for strict equality comparisons:
 * - POSIX: strip trailing `/` except filesystem root `/`.
 * - Windows: normalize via `path.win32.resolve`, strip trailing `\` except
 *   drive/UNC root, and fold ASCII/Unicode case consistently.
 */
export function normalizeCanonicalDirKey(rawDir: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof rawDir !== 'string' || rawDir.length === 0 || rawDir.includes('\0')) {
    throw new TypeError('session-grants: canonical directory path must be a non-empty NUL-free string')
  }
  const api = pathApiFor(platform)
  const resolved = api.resolve(rawDir)
  const root = api.parse(resolved).root
  let trimmed = resolved
  while (trimmed.length > root.length && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    trimmed = trimmed.slice(0, -1)
  }
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * Check whether this host runtime can safely pin a directory handle against
 * parent-replacement TOCTOU during session-grant-reused file writes.
 *
 * Requires Go's `--internal-rootfs-helper` (`os.OpenRoot` kernel-pinned directory
 * capability) on ALL platforms (macOS, Linux, and Windows) so file creation
 * (`createIfAbsent`), CAS reading, and atomic publication never fall back to
 * string-path `writeFileAtomic`. When absent, fail-closed -> single-shot approval.
 */
export function canSafelyPinDirectory(options: FsScopeOptions = {}): boolean {
  const helper = (options.rootfsHelperBin ?? process.env.DSH_SORA_ROOTFS_HELPER ?? '').trim()
  return helper.length > 0
}

function isMissingErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Inspect whether `candidatePath` is a symlink without following the final component.
 * Returns `true` if the path exists and is a symlink, `false` if absent or non-symlink,
 * and throws on unexpected I/O faults (fail-closed).
 */
async function isFinalComponentSymlink(candidatePath: string): Promise<boolean> {
  try {
    const info = await lstat(candidatePath, { bigint: true })
    return info.isSymbolicLink()
  } catch (error) {
    if (isMissingErrno(error)) return false
    throw error
  }
}

/**
 * Verify that `target` resolves to a direct child of an existing physical
 * directory (no symlink/junction at final target or parent directory), and
 * return its canonical direct-parent scope key plus `(dev, ino)` identity.
 *
 * Returns `null` (fail-closed -> `canAllowSession = false`) if:
 * - platform cannot safely pin directory handles;
 * - target is empty, relative, root, `.`, `..`, or contains NUL;
 * - final target (`displayPath` or `targetKey`) is a symlink;
 * - parent directory does not yet exist on disk, is a symlink, or fails realpath verification;
 * - target is not strictly a direct child of its canonical parent directory.
 */
export async function resolveDirectParentScope(
  target: ResolvedFsTargetLike,
  options: FsScopeOptions = {},
): Promise<DirectParentScopeResult | null> {
  const platform = options.platform ?? process.platform
  if (!canSafelyPinDirectory(options)) return null

  const targetKey = target?.targetKey
  const displayPath = target?.displayPath
  if (
    typeof targetKey !== 'string' || targetKey.length === 0 || targetKey.includes('\0')
    || typeof displayPath !== 'string' || displayPath.length === 0 || displayPath.includes('\0')
  ) {
    return null
  }
  const api = pathApiFor(platform)
  if (!api.isAbsolute(targetKey)) return null

  const parentDir = api.dirname(targetKey)
  const leafName = api.basename(targetKey)
  if (!parentDir || !leafName || leafName === '.' || leafName === '..' || parentDir === targetKey) {
    return null
  }
  if (leafName.includes('/') || leafName.includes('\\')) return null

  // Reject symlink targets (including dangling symlinks on displayPath or targetKey).
  try {
    if (await isFinalComponentSymlink(displayPath)) return null
    if (displayPath !== targetKey && await isFinalComponentSymlink(targetKey)) return null
  } catch {
    return null
  }

  // Parent directory MUST already exist as a real physical directory (no symlink/junction).
  let parentLstat
  let parentReal: string
  try {
    parentLstat = await lstat(parentDir, { bigint: true })
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) return null
    parentReal = await realpathNative(parentDir)
  } catch {
    return null
  }

  const normalizedParent = normalizeCanonicalDirKey(parentDir, platform)
  const normalizedReal = normalizeCanonicalDirKey(parentReal, platform)
  if (normalizedParent !== normalizedReal) {
    // Parent directory itself traversed a symlink / junction -> fail-closed!
    return null
  }

  // Also ensure the physical stat matches lstat (no concurrent swap during realpath).
  try {
    const parentStat = await stat(parentReal, { bigint: true })
    if (!parentStat.isDirectory()) return null
    if (parentStat.dev !== parentLstat.dev || parentStat.ino !== parentLstat.ino) return null
  } catch {
    return null
  }

  // Verify displayPath's parent also resolves physically to the exact same directory identity!
  // (Handles macOS /var -> /private/var and /tmp -> /private/tmp legitimately while
  // blocking symlinked subdirectories pointing to a different directory.)
  const displayParent = api.dirname(displayPath)
  try {
    const displayParentStat = await stat(displayParent, { bigint: true })
    if (!displayParentStat.isDirectory()) return null
    if (displayParentStat.dev !== parentLstat.dev || displayParentStat.ino !== parentLstat.ino) {
      return null
    }
  } catch {
    return null
  }

  // Verify the leaf basename of displayPath matches leafName (prevents symlinked leaf aliasing).
  const displayLeaf = api.basename(displayPath)
  const leafMatches = platform === 'win32'
    ? displayLeaf.toLowerCase() === leafName.toLowerCase()
    : displayLeaf === leafName
  if (!leafMatches) return null

  const scopeKey = `edit:${normalizedReal}`
  return {
    scopeKey,
    scopeLabel: parentReal,
    pinnedDir: {
      parentDir: parentReal,
      leafName,
      targetKey: api.join(parentReal, leafName),
      displayPath,
      dirDev: parentLstat.dev,
      dirIno: parentLstat.ino,
      platform,
    },
  }
}

/**
 * Pure lexical + identity check confirming `candidateTargetPath` is strictly
 * a DIRECT child of `grantedParentDir` (NOT a subdirectory, NOT a prefix sibling
 * like `src2`, NOT `..`, NOT the directory itself).
 */
export function isStrictDirectChildPath(
  candidateTargetPath: string,
  grantedParentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!candidateTargetPath || !grantedParentDir) return false
  if (candidateTargetPath.includes('\0') || grantedParentDir.includes('\0')) return false
  const api = pathApiFor(platform)
  if (!api.isAbsolute(candidateTargetPath) || !api.isAbsolute(grantedParentDir)) return false
  const candParent = api.dirname(candidateTargetPath)
  const candLeaf = api.basename(candidateTargetPath)
  if (!candLeaf || candLeaf === '.' || candLeaf === '..' || candParent === candidateTargetPath) {
    return false
  }
  const rel = api.relative(grantedParentDir, candidateTargetPath)
  if (!rel || rel === '.' || rel === '..' || rel.includes('/') || rel.includes('\\') || api.isAbsolute(rel)) {
    return false
  }
  return normalizeCanonicalDirKey(candParent, platform) === normalizeCanonicalDirKey(grantedParentDir, platform)
}

/**
 * Re-verify immediately before write/edit execution that:
 * 1. `freshTarget` still sits strictly as a direct child of `pinnedDir.parentDir`;
 * 2. `pinnedDir.parentDir` is still the exact same physical directory `(dev, ino)`
 *    with zero symlink/junction swap;
 * 3. Neither `freshTarget.displayPath` nor `freshTarget.targetKey` is a symlink;
 * 4. If `fsProvider.isPathContained` is exposed (`dsh-fs-sandbox`), confirms containment.
 */
export async function verifyPinnedDirTarget(
  freshTarget: ResolvedFsTargetLike,
  pinnedDir: PinnedDirIdentity,
  fsProvider?: FsContainmentProviderLike,
): Promise<boolean> {
  const platform = pinnedDir.platform
  if (!isStrictDirectChildPath(freshTarget.targetKey, pinnedDir.parentDir, platform)) {
    return false
  }
  const api = pathApiFor(platform)
  if (api.basename(freshTarget.targetKey) !== pinnedDir.leafName) {
    return false
  }
  try {
    if (await isFinalComponentSymlink(freshTarget.displayPath)) return false
    if (freshTarget.displayPath !== freshTarget.targetKey && await isFinalComponentSymlink(freshTarget.targetKey)) {
      return false
    }
    const parentLstat = await lstat(pinnedDir.parentDir, { bigint: true })
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) return false
    if (parentLstat.dev !== pinnedDir.dirDev || parentLstat.ino !== pinnedDir.dirIno) return false
    const parentReal = await realpathNative(pinnedDir.parentDir)
    if (normalizeCanonicalDirKey(parentReal, platform) !== normalizeCanonicalDirKey(pinnedDir.parentDir, platform)) {
      return false
    }
    const displayParentStat = await stat(api.dirname(freshTarget.displayPath), { bigint: true })
    if (!displayParentStat.isDirectory()) return false
    if (displayParentStat.dev !== pinnedDir.dirDev || displayParentStat.ino !== pinnedDir.dirIno) {
      return false
    }
    if (fsProvider && typeof fsProvider.isPathContained === 'function') {
      const contained = await fsProvider.isPathContained(
        freshTarget.targetKey,
        pinnedDir.parentDir,
        platform !== 'win32',
      )
      if (!contained) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Execute one atomic single-file operation through the Go `--internal-rootfs-helper`
 * (`os.OpenRoot`) pinned directly to `parentDir`, guaranteeing kernel-enforced
 * relative-path containment with zero symlink or parent-swap TOCTOU on macOS & Windows.
 */
export async function runRootfsHelperSingleOp(
  helperBin: string,
  parentDir: string,
  request: {
    readonly op: 'stat_root' | 'stat' | 'read' | 'write_atomic'
    readonly relPath?: string
    readonly relDir?: string
    readonly relName?: string
    readonly dataBase64?: string
    readonly maxBytes?: number
    readonly mode?: number
    readonly createDirs?: boolean
    readonly createIfAbsent?: boolean
    readonly expectedVersion?: string
    readonly expectedDirDev?: number
    readonly expectedDirIno?: number
  },
  signal?: AbortSignal,
): Promise<{
  readonly ok: boolean
  readonly code?: string
  readonly error?: string
  readonly exists?: boolean
  readonly isRegular?: boolean
  readonly isSymlink?: boolean
  readonly size?: number
  readonly mode?: number
  readonly version?: string
  readonly operation?: string
  readonly dirDev?: number
  readonly dirIno?: number
  readonly dataBase64?: string
}> {
  if (signal?.aborted) {
    throw new Error('session-grants: rootfs helper operation aborted')
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(helperBin, ['--internal-rootfs-helper', '--root', parentDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const onAbort = (): void => {
      try { child.kill() } catch { /* ignore */ }
      if (!settled) {
        settled = true
        rejectPromise(new Error('session-grants: rootfs helper operation aborted'))
      }
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      if (!settled) {
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        rejectPromise(new Error('session-grants: rootfs helper timed out'))
      }
    }, 15_000)
    timer.unref?.()

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      rejectPromise(err)
    })
    child.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      const line = stdout.split('\n').find((l) => l.trim().length > 0)
      if (!line) {
        rejectPromise(new Error(`session-grants: rootfs helper produced no response (${stderr.trim()})`))
        return
      }
      try {
        resolvePromise(JSON.parse(line))
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      }
    })

    const payload = JSON.stringify({ id: '1', ...request }) + '\n'
    child.stdin.end(payload, 'utf8')
  })
}

/**
 * Open a POSIX directory file descriptor pinned with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`
 * and verify its `(dev, ino)` matches `pinnedDir`. Returns a handle whose `.close()`
 * must be invoked in a `finally` block. Throws on mismatch or symlink.
 */
export async function openVerifiedPosixParentDir(pinnedDir: PinnedDirIdentity): Promise<{
  readonly close: () => Promise<void>
  readonly verifyStillSame: () => Promise<boolean>
}> {
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
  const handle = await open(pinnedDir.parentDir, flags)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isDirectory() || info.dev !== pinnedDir.dirDev || info.ino !== pinnedDir.dirIno) {
      await handle.close()
      throw new Error('session-grants: pinned parent directory identity mismatch (TOCTOU detected)')
    }
    return {
      close: () => handle.close(),
      async verifyStillSame(): Promise<boolean> {
        try {
          const [fdInfo, pathInfo, realPath] = await Promise.all([
            handle.stat({ bigint: true }),
            lstat(pinnedDir.parentDir, { bigint: true }),
            realpathNative(pinnedDir.parentDir),
          ])
          if (pathInfo.isSymbolicLink() || !pathInfo.isDirectory()) return false
          if (fdInfo.dev !== pinnedDir.dirDev || fdInfo.ino !== pinnedDir.dirIno) return false
          if (pathInfo.dev !== pinnedDir.dirDev || pathInfo.ino !== pinnedDir.dirIno) return false
          return normalizeCanonicalDirKey(realPath, pinnedDir.platform)
            === normalizeCanonicalDirKey(pinnedDir.parentDir, pinnedDir.platform)
        } catch {
          return false
        }
      },
    }
  } catch (err) {
    try { await handle.close() } catch { /* ignore */ }
    throw err
  }
}

/**
 * Check whether an absolute or relative path resolves strictly inside `cwdCanonical`
 * without escaping via `..` or symlinks (used by shell read-only command path verification).
 */
export async function isPathStrictlyInsideCwd(
  rawPath: string,
  cwdCanonical: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) return false
  const api = pathApiFor(platform)
  const resolved = isAbsolute(rawPath) || api.isAbsolute(rawPath)
    ? api.resolve(rawPath)
    : api.resolve(cwdCanonical, rawPath)
  const normCwd = normalizeCanonicalDirKey(cwdCanonical, platform)

  // Check lexical containment first
  const normResolved = normalizeCanonicalDirKey(resolved, platform)
  const cwdPrefix = normCwd.endsWith('/') || normCwd.endsWith('\\')
    ? normCwd
    : `${normCwd}${platform === 'win32' ? '\\' : '/'}`
  if (normResolved !== normCwd && !normResolved.startsWith(cwdPrefix)) {
    return false
  }

  // Top-down symlink rejection inside cwd: reject ANY symlink segment under cwd
  // (even one currently pointing inside cwd) so a granted command cannot be
  // redirected outside cwd via subsequent symlink retargeting.
  const relFromCwd = api.relative(cwdCanonical, resolved)
  if (relFromCwd && relFromCwd !== '.') {
    const segments = relFromCwd.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.')
    let walkCursor = cwdCanonical
    for (const seg of segments) {
      if (seg === '..') return false
      walkCursor = api.join(walkCursor, seg)
      try {
        const segLstat = await lstat(walkCursor, { bigint: true })
        if (segLstat.isSymbolicLink()) return false
      } catch (segErr) {
        if (isMissingErrno(segErr)) break
        return false
      }
    }
  }

  // Realpath containment check (double-confirms resolved target remains inside cwd)
  try {
    const realTarget = await realpathNative(resolved)
    const normReal = normalizeCanonicalDirKey(realTarget, platform)
    if (normReal === normCwd) return true
    return normReal.startsWith(cwdPrefix)
  } catch (error) {
    if (!isMissingErrno(error)) return false
    // Missing target: check if it's a dangling symlink, and verify nearest existing ancestor is inside cwd
    try {
      if (await isFinalComponentSymlink(resolved)) return false
    } catch {
      return false
    }
    let cursor = api.dirname(resolved)
    while (true) {
      try {
        const realAnc = await realpathNative(cursor)
        const normAnc = normalizeCanonicalDirKey(realAnc, platform)
        if (normAnc === normCwd) return true
        return normAnc.startsWith(cwdPrefix)
      } catch (ancErr) {
        if (!isMissingErrno(ancErr)) return false
        const parent = api.dirname(cursor)
        if (parent === cursor) return false
        cursor = parent
      }
    }
  }
}

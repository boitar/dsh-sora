/**
 * Cross-platform path handling, hyphen-safe encoded directory decoding,
 * Git worktree-to-main-repo resolution, and 5-state workspace assignment.
 *
 * Strictly read-only — never writes to user source directories or creates
 * fallback workspaces for missing/foreign paths.
 *
 * @module @dsh-sora/dsh-session-import/core/workspace-match
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/
const WIN_UNC_ABS_RE = /^\\\\[^\\]+\\[^\\]+/

/**
 * Detect POSIX (`/foo`), Windows drive (`C:\foo` or `C:/foo`), and UNC (`\\host\share`)
 * absolute paths regardless of the host OS running Node.js.
 */
export function isCrossPlatformAbsolutePath(raw: string | undefined | null): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  return (
    trimmed.startsWith('/') ||
    WIN_DRIVE_ABS_RE.test(trimmed) ||
    WIN_UNC_ABS_RE.test(trimmed)
  )
}

export function isWindowsAbsolutePath(raw: string): boolean {
  return WIN_DRIVE_ABS_RE.test(raw) || WIN_UNC_ABS_RE.test(raw)
}

/**
 * Normalize a cross-platform path for comparison (forward slashes, no trailing slash
 * except root, lowercased Windows drive letter).
 */
export function normalizePathForCompare(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(s)) {
    s = s[0]!.toLowerCase() + s.slice(1)
  }
  while (s.length > 1 && s.endsWith('/') && !/^[a-z]:\/$/.test(s)) {
    s = s.slice(0, -1)
  }
  return s
}

/**
 * Extract the last meaningful segment of a POSIX or Windows path as a human project label.
 */
export function extractProjectBasename(rawCwd: string | undefined): string | undefined {
  if (!rawCwd || !rawCwd.trim()) return undefined
  const norm = normalizePathForCompare(rawCwd)
  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 0) return undefined
  const last = parts[parts.length - 1]!
  return /^[a-z]:$/i.test(last) ? undefined : last
}

/**
 * Reconstruct a hyphen-encoded directory slug (`Users-alice-code-dsh-sora`) into a real
 * filesystem path by greedily probing existing directory entries on disk so hyphenated
 * directory names (like `dsh-sora` or `my-app`) are NOT split into `dsh/sora`.
 *
 * Falls back to naive `-` -> `/` splitting only for segments that do not exist on disk.
 */
export function reconstructHyphenEncodedPath(
  encodedInner: string,
  options: { readonly windowsDrive?: string; readonly probeFs?: boolean } = {},
): string {
  const probeFs = options.probeFs !== false
  const tokens = encodedInner.split('-').filter((t) => t.length > 0)
  if (tokens.length === 0) {
    return options.windowsDrive ? `${options.windowsDrive}:\\` : '/'
  }

  const isWin = Boolean(options.windowsDrive)
  const sep = isWin ? '\\' : '/'
  const prefix = isWin ? `${options.windowsDrive}:\\` : '/'

  // On non-Windows host, skip fs probing for Windows drive paths
  const canProbe = probeFs && (!isWin || process.platform === 'win32')
  if (!canProbe) {
    return `${prefix}${tokens.join(sep)}`
  }

  // Greedy longest-existing-segment backtracking with memoization (bounded search)
  const memo = new Map<string, string[] | null>()
  const search = (baseDir: string, startIdx: number): string[] | null => {
    if (startIdx >= tokens.length) return []
    const cacheKey = `${baseDir}|${startIdx}`
    if (memo.has(cacheKey)) return memo.get(cacheKey)!

    // Try longest hyphen-joined segment first (e.g. "dsh-sora" before "dsh")
    for (let end = tokens.length; end > startIdx; end -= 1) {
      const seg = tokens.slice(startIdx, end).join('-')
      const candidate = baseDir === '/' ? `/${seg}` : join(baseDir, seg)
      try {
        if (existsSync(candidate)) {
          const rest = search(candidate, end)
          if (rest !== null) {
            const out = [seg, ...rest]
            memo.set(cacheKey, out)
            return out
          }
        }
      } catch {
        // ignore permission errors
      }
    }
    memo.set(cacheKey, null)
    return null
  }

  const exact = search(prefix, 0)
  if (exact) {
    return `${prefix}${exact.join(sep)}`
  }

  // Partial greedy advance: resolve as far as existing dirs go, preserving hyphenated existing prefixes
  const resolvedSegs: string[] = []
  let currentBase = prefix
  let idx = 0
  while (idx < tokens.length) {
    let matchedEnd = -1
    let matchedSeg = ''
    for (let end = tokens.length; end > idx; end -= 1) {
      const seg = tokens.slice(idx, end).join('-')
      const candidate = currentBase === '/' ? `/${seg}` : join(currentBase, seg)
      try {
        if (existsSync(candidate)) {
          matchedEnd = end
          matchedSeg = seg
          break
        }
      } catch {
        // ignore
      }
    }
    if (matchedEnd !== -1) {
      resolvedSegs.push(matchedSeg)
      currentBase = currentBase === '/' ? `/${matchedSeg}` : join(currentBase, matchedSeg)
      idx = matchedEnd
    } else {
      // No remaining existing path; keep remaining tokens joined with hyphen if only 1 parent missed,
      // or fall back to standard separator for remaining segments.
      resolvedSegs.push(tokens[idx]!)
      idx += 1
    }
  }

  return `${prefix}${resolvedSegs.join(sep)}`
}

/**
 * If `dirPath` is a Git worktree (i.e. contains a `.git` file pointing to
 * `<main-repo>/.git/worktrees/<name>`), return the resolved main repository root path.
 * Otherwise return `undefined`. Strictly read-only.
 */
export function resolveGitWorktreeMainRepo(dirPath: string): string | undefined {
  try {
    let cursor = resolve(dirPath)
    // Walk up at most 6 ancestor directories in case cwd is a subdirectory of a worktree
    for (let depth = 0; depth < 6; depth += 1) {
      const dotGit = join(cursor, '.git')
      if (existsSync(dotGit)) {
        const st = lstatSync(dotGit)
        if (st.isDirectory()) {
          // Regular git repo (not a linked worktree)
          return undefined
        }
        if (st.isFile() && st.size < 4096) {
          const content = readFileSync(dotGit, 'utf8')
          const m = /^gitdir:\s*(.+)$/im.exec(content)
          if (!m) return undefined
          const rawGitDir = m[1]!.trim()
          const gitDirAbs = isCrossPlatformAbsolutePath(rawGitDir)
            ? rawGitDir
            : resolve(cursor, rawGitDir)

          // Case A: `<main>/.git/worktrees/<name>`
          const normalized = gitDirAbs.replace(/\\/g, '/')
          const wtMatch = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(normalized)
          if (wtMatch && wtMatch[1]) {
            const mainRepo = wtMatch[1]
            if (existsSync(mainRepo) && lstatSync(mainRepo).isDirectory()) {
              return realpathSync(mainRepo)
            }
          }

          // Case B: read `commondir` inside `gitDirAbs`
          const commonDirFile = join(gitDirAbs, 'commondir')
          if (existsSync(commonDirFile)) {
            const relCommon = readFileSync(commonDirFile, 'utf8').trim()
            const commonAbs = resolve(gitDirAbs, relCommon)
            if (basename(commonAbs) === '.git') {
              const parentRepo = dirname(commonAbs)
              if (existsSync(parentRepo) && lstatSync(parentRepo).isDirectory()) {
                return realpathSync(parentRepo)
              }
            }
          }
        }
        return undefined
      }
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  } catch {
    // Non-fatal
  }
  return undefined
}

export interface ExistingWorkspaceInfo {
  readonly id: string
  readonly path: string
  readonly title?: string
}

export type WorkspaceAssignmentStatus = 'matched' | 'create' | 'missing' | 'nocwd'

export interface WorkspaceAssignment {
  readonly status: WorkspaceAssignmentStatus
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  /** Resolved local workspace directory to attach/create (only set for `matched` or `create`). */
  readonly resolvedCwd?: string
  /** Original raw cwd preserved from source session. */
  readonly originalCwd?: string
  /** True when `originalCwd` was a Git worktree folded into its main repository. */
  readonly mergedFromWorktree?: boolean
  /** Display project label (workspace title, directory basename, or undefined for `nocwd`). */
  readonly projectLabel?: string
}

function isExistingLocalDirectory(candidate: string): string | undefined {
  if (isWindowsAbsolutePath(candidate) && process.platform !== 'win32') {
    return undefined
  }
  try {
    const real = realpathSync(candidate)
    if (lstatSync(real).isDirectory()) return real
  } catch {
    // Missing on this machine
  }
  return undefined
}

/**
 * Strictly classify how a discovered session's `cwd` maps to DSH workspaces:
 * 1. Missing/non-absolute `cwd` -> `'nocwd'` (ungrouped)
 * 2. Local existing directory -> resolve realpath + fold Git worktree into main repo
 * 3. Longest-prefix match against `existingWorkspaces` -> `'matched'`
 * 4. Directory exists locally -> `'create'` (will create dedicated workspace)
 * 5. Directory does NOT exist locally -> `'missing'` (ungrouped, NEVER attached to an unrelated workspace!)
 */
export function classifyWorkspaceAssignment(
  rawCwd: string | undefined,
  existingWorkspaces: readonly ExistingWorkspaceInfo[] = [],
): WorkspaceAssignment {
  return createWorkspaceMatcher(existingWorkspaces)(rawCwd)
}

export function createWorkspaceMatcher(existingWorkspaces: readonly ExistingWorkspaceInfo[]) {
  const directories = new Map<string, string | undefined>()
  const localDir = (path: string) => {
    if (!directories.has(path)) directories.set(path, isExistingLocalDirectory(path))
    return directories.get(path)
  }
  const roots = new Map<string, { ws: ExistingWorkspaceInfo; path: string }>()
  const assignments = new Map<string, WorkspaceAssignment>()
  function addWorkspace(ws: ExistingWorkspaceInfo) {
    if (!isCrossPlatformAbsolutePath(ws.path)) return
    const path = localDir(ws.path) ?? ws.path
    const key = normalizePathForCompare(path)
    if (roots.has(key)) return
    roots.set(key, { ws, path })
    // A new root can change the longest prefix for cached descendants.
    assignments.clear()
  }
  existingWorkspaces.forEach(addWorkspace)
  return Object.assign(match, { addWorkspace })

  function match(cwd?: string): WorkspaceAssignment {
    const key = cwd?.trim() ?? ''
    if (!assignments.has(key)) assignments.set(key, classify(key))
    return assignments.get(key)!
  }

  function classify(rawCwd: string): WorkspaceAssignment {
    if (!isCrossPlatformAbsolutePath(rawCwd)) {
      return { status: 'nocwd' }
    }

    const trimmedCwd = rawCwd.trim()
    const localReal = localDir(trimmedCwd)
    let effectiveLocal = localReal
    let mergedFromWorktree = false

    if (localReal) {
      const mainRepo = resolveGitWorktreeMainRepo(localReal)
      if (mainRepo && normalizePathForCompare(mainRepo) !== normalizePathForCompare(localReal)) {
        effectiveLocal = mainRepo
        mergedFromWorktree = true
      }
    }

    const targetCompare = normalizePathForCompare(effectiveLocal ?? trimmedCwd)

    // Longest-prefix match against existing workspaces
    let bestWs: ExistingWorkspaceInfo | undefined
    let bestWsPath: string | undefined
    let prefix = targetCompare
    while (prefix) {
      const match = roots.get(prefix)
      if (match) {
        bestWs = match.ws
        bestWsPath = match.path
        break
      }
      const slash = prefix.lastIndexOf('/')
      if (slash < 0 || prefix === '/' || /^[a-z]:\/$/.test(prefix)) break
      prefix = slash === 0 ? '/' : slash === 2 && prefix[1] === ':' ? prefix.slice(0, 3) : prefix.slice(0, slash)
    }
    if (bestWs) {
      return {
        status: 'matched',
        workspaceId: bestWs.id,
        workspaceTitle: bestWs.title || extractProjectBasename(bestWs.path) || bestWs.path,
        resolvedCwd: bestWsPath ?? bestWs.path,
        originalCwd: trimmedCwd,
        ...(mergedFromWorktree ? { mergedFromWorktree: true } : {}),
        projectLabel: bestWs.title || extractProjectBasename(bestWs.path),
      }
    }

    if (effectiveLocal) {
      const label = extractProjectBasename(effectiveLocal)
      return {
        status: 'create',
        resolvedCwd: effectiveLocal,
        originalCwd: trimmedCwd,
        ...(mergedFromWorktree ? { mergedFromWorktree: true } : {}),
        ...(label ? { projectLabel: label } : {}),
      }
    }

    const label = extractProjectBasename(trimmedCwd)
    return {
      status: 'missing',
      originalCwd: trimmedCwd,
      ...(label ? { projectLabel: label } : {}),
    }
  }
}

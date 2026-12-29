/**
 * Core Git & Worktree automation service (`ctx.gitWorkbench`) for
 * `@dsh-sora/dsh-git-workbench`.
 *
 * Designed for direct reuse by Phase 2 workflows as a shared Cordis service.
 * Strictly zero shell execution: every `git`, `gh`, and allowlisted gate command
 * uses `execFile` / `spawn(..., { shell: false })`.
 *
 * @module @dsh-sora/dsh-git-workbench/git-service
 */

import { execFile as execFileCb, spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  assertPathContainedInRoots,
  buildWorktreeSlug,
  GitValidationError,
  isPathInsideRoot,
  parseSafeGateCommand,
  validateCommitMessage,
  validateExistingDirectory,
  validateGitRefName,
  validateRepoRelativePath,
} from './validation.ts'

const execFileAsync = promisify(execFileCb)

const GIT_MAX_BUFFER = 8 * 1024 * 1024 // 8 MiB
const DEFAULT_GIT_TIMEOUT_MS = 30_000
const DEFAULT_GATE_TIMEOUT_MS = 120_000
const DEFAULT_DIFF_MAX_LINES = 800
const DEFAULT_DIFF_MAX_BYTES = 128 * 1024
const GH_PROBE_TTL_MS = 60_000
const INSPECT_CACHE_TTL_MS = 3_000
const WORKTREE_ROOTS_CACHE_TTL_MS = 30_000
const MAX_DOT_GIT_FILE_BYTES = 8192
const SIZE_WALK_MAX_ENTRIES = 6000

const CONFLICT_CODES = new Set(['UU', 'AA', 'DD', 'DU', 'UD', 'AU', 'UA'])

export type ConflictKind = 'none' | 'merging' | 'rebasing' | 'cherry-picking'
export type RemoteType = 'github' | 'gitlab' | 'other' | 'local'
export type MergeStrategy = 'squash' | 'ff-only' | 'rebase-ff'
export type WorktreeState = 'main' | 'active' | 'merged' | 'orphan' | 'dirty' | 'detached_unmerged'

export interface GitInspectResult {
  readonly isGitRepo: boolean
  readonly cwd: string
  readonly repoRoot?: string
  readonly mainRepoRoot?: string
  readonly currentBranch?: string
  readonly detached?: boolean
  readonly baseBranch?: string
  readonly ahead?: number
  readonly behind?: number
  readonly isWorktree?: boolean
  readonly conflictKind: ConflictKind
  readonly conflictFiles: readonly string[]
  readonly remoteType: RemoteType
  readonly remoteUrl?: string
  readonly ghAvailable: boolean
  readonly totalChanged: number
  readonly isClean: boolean
}

export interface GitFastInspectResult {
  readonly isGitRepo: boolean
  readonly confirmedNotGitRepo?: boolean
  readonly error?: string
  readonly cwd: string
  readonly repoRoot?: string
  readonly mainRepoRoot?: string
  readonly currentBranch?: string
  readonly detached?: boolean
  readonly isWorktree?: boolean
  readonly worktreeName?: string
  readonly conflictKind: ConflictKind
  readonly partial: true
}

export interface GitFileStatusEntry {
  readonly path: string
  readonly origPath?: string
  readonly indexStatus: string
  readonly workTreeStatus: string
  readonly code: string
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflicted: boolean
}

export interface GitStatusResult {
  readonly repoRoot: string
  readonly staged: readonly GitFileStatusEntry[]
  readonly unstaged: readonly GitFileStatusEntry[]
  readonly untracked: readonly GitFileStatusEntry[]
  readonly conflicts: readonly GitFileStatusEntry[]
  readonly totalChanged: number
  readonly isClean: boolean
}

export interface GitDiffResult {
  readonly filePath: string
  readonly staged: boolean
  readonly diff: string
  readonly truncated: boolean
  readonly binary: boolean
  readonly lineCount: number
}

export interface GitBranchInfo {
  readonly name: string
  readonly current: boolean
  readonly headSha: string
  readonly subject: string
  readonly upstream?: string
}

export interface GitCommitEntry {
  readonly sha: string
  readonly shortSha: string
  readonly subject: string
  readonly author: string
  readonly relativeTime: string
}

export interface GitWorktreeEntry {
  readonly path: string
  readonly head: string
  readonly branch: string | null
  readonly detached: boolean
  readonly isMain: boolean
  readonly isCurrent: boolean
  readonly state: WorktreeState
  readonly dirtyCount: number
  readonly estimatedBytes: number
  readonly prunable: boolean
  readonly locked: boolean
}

export interface GitWorktreeListResult {
  readonly mainRepoRoot: string
  readonly baseBranch: string
  readonly items: readonly GitWorktreeEntry[]
  readonly totalCount: number
  readonly totalEstimatedBytes: number
  readonly safeReclaimableCount: number
}

export interface ConflictState {
  readonly kind: ConflictKind
  readonly files: readonly string[]
  readonly cwd: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly aiPrompt: string
}

export interface MergeLocalOptions {
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly strategy?: MergeStrategy
  readonly gateCmd?: string
  readonly cleanupAfterMerge?: boolean
  readonly commitMessage?: string
}

export interface MergeLocalResult {
  readonly ok: boolean
  readonly strategy: MergeStrategy
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly stage?: 'gate' | 'preflight' | 'merge' | 'rebase' | 'cleanup' | 'done'
  readonly code?: string
  readonly error?: string
  readonly exitCode?: number
  readonly outputTail?: string
  readonly conflict?: ConflictState
  readonly commitSha?: string
  readonly worktreeRemoved?: boolean
  readonly branchDeleted?: boolean
  readonly branchDeleteSkippedReason?: string
}

export interface PrStatusInfo {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly state: string
  readonly isDraft: boolean
  readonly mergeable?: string
  readonly headRefName?: string
  readonly baseRefName?: string
}

export interface PrStatusResult {
  readonly available: boolean
  readonly remoteType: RemoteType
  readonly pr: PrStatusInfo | null
}

export interface LlmServiceLike {
  listProviders?(): readonly { readonly id: string; readonly name?: string; readonly models?: readonly (string | { readonly id: string })[] }[]
  stream?(options: Record<string, unknown>): AsyncIterable<{ readonly type?: string; readonly text?: string; readonly delta?: string }>
  generate?(options: Record<string, unknown>): Promise<{ readonly text?: string; readonly content?: string }>
  complete?(options: Record<string, unknown>): Promise<{ readonly text?: string; readonly content?: string }>
}

export interface GitWorkbenchServiceOptions {
  readonly getLlm?: () => LlmServiceLike | undefined
  readonly probeGh?: () => Promise<boolean>
  readonly onGitExec?: (cwd: string, args: readonly string[]) => void
  readonly beforeGitExec?: (cwd: string, args: readonly string[]) => Promise<void> | void
}

interface ExecResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    LC_ALL: 'C',
    LANG: 'C',
  }
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { readonly allowFailure?: boolean; readonly timeoutMs?: number },
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--literal-pathspecs', ...args], {
      cwd,
      env: gitEnv(),
      maxBuffer: GIT_MAX_BUFFER,
      timeout: options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      encoding: 'utf8',
    })
    return { stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const exitCode = typeof e.code === 'number' ? e.code : 1
    if (options?.allowFailure) {
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? ''),
        exitCode,
      }
    }
    const detail = (typeof e.stderr === 'string' && e.stderr.trim())
      || (typeof e.stdout === 'string' && e.stdout.trim())
      || e.message
      || 'git command failed'
    throw new GitValidationError('GIT_COMMAND_FAILED', detail, 400)
  }
}

async function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['--literal-pathspecs', ...args], {
      cwd,
      env: gitEnv(),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        rejectPromise(new GitValidationError('GIT_TIMEOUT', 'git command timed out', 504))
      }
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 512 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        rejectPromise(new GitValidationError('GIT_COMMAND_FAILED', err.message, 500))
      }
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        const exitCode = typeof code === 'number' ? code : 1
        if (exitCode !== 0) {
          rejectPromise(new GitValidationError('GIT_COMMAND_FAILED', stderr.trim() || stdout.trim() || `git exited ${exitCode}`, 400))
          return
        }
        resolvePromise({ stdout, stderr, exitCode: 0 })
      }
    })

    child.stdin.end(stdinText, 'utf8')
  })
}

async function runGateProcess(
  cwd: string,
  bin: string,
  args: readonly string[],
  timeoutMs: number = DEFAULT_GATE_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(bin, [...args], {
      cwd,
      env: { ...process.env, CI: 'true', GIT_TERMINAL_PROMPT: '0' },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const maxCapture = 64 * 1024
    let combinedOut = ''
    let combinedErr = ''
    let finished = false

    const appendTail = (prev: string, chunk: string): string => {
      const next = prev + chunk
      return next.length > maxCapture ? next.slice(next.length - maxCapture) : next
    }

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        resolvePromise({
          stdout: combinedOut,
          stderr: appendTail(combinedErr, '\n[gate command timed out]'),
          exitCode: 124,
        })
      }
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      combinedOut = appendTail(combinedOut, chunk.toString('utf8'))
    })
    child.stderr.on('data', (chunk: Buffer) => {
      combinedErr = appendTail(combinedErr, chunk.toString('utf8'))
    })
    child.on('error', (err) => {
      if (!finished) {
        finished = true
        clearTimeout(timer)
        resolvePromise({ stdout: combinedOut, stderr: err.message, exitCode: 127 })
      }
    })
    child.on('close', (code) => {
      if (!finished) {
        finished = true
        clearTimeout(timer)
        resolvePromise({
          stdout: combinedOut,
          stderr: combinedErr,
          exitCode: typeof code === 'number' ? code : 1,
        })
      }
    })
  })
}

export function detectRemoteType(remoteUrl: string | undefined): RemoteType {
  const raw = (remoteUrl ?? '').trim().toLowerCase()
  if (!raw) return 'local'
  if (raw.includes('github.com') || raw.includes('github:')) return 'github'
  if (raw.includes('gitlab')) return 'gitlab'
  return 'other'
}

export function parsePorcelainStatusZ(raw: string): {
  readonly staged: GitFileStatusEntry[]
  readonly unstaged: GitFileStatusEntry[]
  readonly untracked: GitFileStatusEntry[]
  readonly conflicts: GitFileStatusEntry[]
} {
  const staged: GitFileStatusEntry[] = []
  const unstaged: GitFileStatusEntry[] = []
  const untracked: GitFileStatusEntry[] = []
  const conflicts: GitFileStatusEntry[] = []

  if (!raw) return { staged, unstaged, untracked, conflicts }

  const parts = raw.split('\u0000')
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const code = `${x}${y}`
    const path = entry.slice(3)
    if (!path) continue

    let origPath: string | undefined
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = parts[i + 1]
      i += 1
    }

    const isConflict = CONFLICT_CODES.has(code)
    const isUntracked = code === '??'
    const isStaged = !isUntracked && !isConflict && x !== ' ' && x !== '?'
    const isUnstaged = !isUntracked && !isConflict && y !== ' ' && y !== '?'

    const item: GitFileStatusEntry = {
      path,
      ...(origPath ? { origPath } : {}),
      indexStatus: x,
      workTreeStatus: y,
      code,
      staged: isStaged,
      unstaged: isUnstaged,
      untracked: isUntracked,
      conflicted: isConflict,
    }

    if (isConflict) {
      conflicts.push(item)
    } else if (isUntracked) {
      untracked.push(item)
    } else {
      if (isStaged) staged.push(item)
      if (isUnstaged) unstaged.push(item)
    }
  }

  return { staged, unstaged, untracked, conflicts }
}

interface RawWorktreePorcelain {
  path: string
  head: string
  branch: string | null
  detached: boolean
  bare: boolean
  prunable: boolean
  locked: boolean
}

export function parseWorktreeListPorcelain(raw: string): RawWorktreePorcelain[] {
  const result: RawWorktreePorcelain[] = []
  let current: RawWorktreePorcelain | null = null

  const flush = (): void => {
    if (current && current.path) {
      result.push(current)
    }
    current = null
  }

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      current = {
        path: line.slice('worktree '.length).trim(),
        head: '',
        branch: null,
        detached: false,
        bare: false,
        prunable: false,
        locked: false,
      }
      continue
    }
    if (!current) continue
    if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim()
    } else if (line.startsWith('branch ')) {
      const fullRef = line.slice('branch '.length).trim()
      current.branch = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : fullRef
    } else if (line === 'detached') {
      current.detached = true
    } else if (line === 'bare') {
      current.bare = true
    } else if (line.startsWith('prunable')) {
      current.prunable = true
    } else if (line.startsWith('locked')) {
      current.locked = true
    }
  }
  flush()
  return result
}

function estimateDirectoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let total = 0
  let visited = 0
  const stack: string[] = [dirPath]

  while (stack.length > 0 && visited < SIZE_WALK_MAX_ENTRIES) {
    const cur = stack.pop()!
    let entries: string[]
    try {
      entries = readdirSync(cur)
    } catch {
      continue
    }
    for (const name of entries) {
      if (visited >= SIZE_WALK_MAX_ENTRIES) break
      if (name === '.git' || name === 'node_modules') continue
      const full = join(cur, name)
      visited += 1
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          stack.push(full)
        } else if (st.isFile()) {
          total += st.size
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return total
}

function buildConflictAiPrompt(input: {
  readonly kind: ConflictKind
  readonly files: readonly string[]
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly cwd: string
}): string {
  const opLabel =
    input.kind === 'rebasing'
      ? '变基（Rebase）'
      : input.kind === 'cherry-picking'
        ? '拣选（Cherry-pick）'
        : '本地合入（Merge）'
  const branchCtx =
    input.sourceBranch && input.targetBranch
      ? `（从分支 \`${input.sourceBranch}\` 合入到 \`${input.targetBranch}\`）`
      : ''
  const fileList = input.files.map((f) => `- \`${f}\``).join('\n')
  return [
    `当前仓库在执行${opLabel}${branchCtx}时发生了合并冲突，请帮我检查并解决以下冲突文件：`,
    '',
    fileList || '- （请先运行 git status 确认冲突文件）',
    '',
    `工作目录：\`${input.cwd}\``,
    '要求：',
    '1. 逐个阅读冲突标记（<<<<<<< / ======= / >>>>>>>）并结合上下文保留双方有效改动；',
    '2. 解决后运行必要检查确认代码可编译/测试通过；',
    '3. 完成后使用 `git add` 标记已解决，并告诉我是否可以继续完成合并/变基。',
  ].join('\n')
}

function truncateDiff(
  raw: string,
  maxLines: number = DEFAULT_DIFF_MAX_LINES,
  maxBytes: number = DEFAULT_DIFF_MAX_BYTES,
): { readonly diff: string; readonly truncated: boolean; readonly lineCount: number } {
  let text = raw
  let truncated = false
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
    truncated = true
  }
  const lines = text.split('\n')
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join('\n')
    truncated = true
    return { diff: text, truncated, lineCount: maxLines }
  }
  return { diff: text, truncated, lineCount: lines.length }
}

interface FastGitMetadata {
  readonly cwd: string
  readonly repoRoot: string
  readonly gitDir: string
  readonly gitCommonDir: string
  readonly mainRepoRoot: string
  readonly isWorktree: boolean
  readonly worktreeName?: string
  readonly dotGitPath: string
  readonly isDotGitFile: boolean
}

function normalizeTrustedRoots(trustedRoots?: readonly string[]): string[] {
  if (!Array.isArray(trustedRoots) || trustedRoots.length === 0) return []
  const realTrustedRoots: string[] = []
  const seen = new Set<string>()
  for (const candidate of trustedRoots) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue
    try {
      const real = realpathSync(candidate.trim())
      if (!seen.has(real)) {
        seen.add(real)
        realTrustedRoots.push(real)
      }
    } catch {
      // Ignore nonexistent trusted root entries
    }
  }
  return realTrustedRoots
}

type FastGitDiscoveryResult =
  | { readonly kind: 'found'; readonly meta: FastGitMetadata }
  | { readonly kind: 'not_git' }
  | { readonly kind: 'error'; readonly error: string }

function isMissingEntryError(err: unknown): boolean {
  const code = (err as { readonly code?: unknown } | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function formatFsError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  return fallback
}

/**
 * Pure Node `fs` repository discovery (0 `git` child processes) that strictly
 * distinguishes:
 * - `'found'`: valid `.git` directory or `gitdir:` file resolved cleanly
 * - `'not_git'`: walked to trusted boundary / filesystem root with ONLY missing-entry (`ENOENT`/`ENOTDIR`) probes
 * - `'error'`: `.git` marker exists or ancestor probe hit I/O, permission, symlink, or corrupt metadata error
 */
function discoverGitMetadataFast(
  realCwd: string,
  stopRoots?: readonly string[],
): FastGitDiscoveryResult {
  const boundedRoots =
    stopRoots && stopRoots.length > 0 && stopRoots.some((r) => isPathInsideRoot(realCwd, r))
      ? stopRoots
      : null

  let cursor = realCwd
  while (true) {
    const dotGitPath = join(cursor, '.git')
    let st: ReturnType<typeof lstatSync> | null = null
    try {
      st = lstatSync(dotGitPath)
    } catch (err) {
      if (isMissingEntryError(err)) {
        st = null
      } else {
        return { kind: 'error', error: formatFsError(err, `failed to stat ${dotGitPath}`) }
      }
    }

    if (st !== null) {
      if (st.isSymbolicLink()) {
        // Fail-closed: never trust symlinked `.git` entries on the fast path.
        return { kind: 'error', error: `symlinked .git entry is not permitted: ${dotGitPath}` }
      }
      if (st.isDirectory()) {
        let repoRoot: string
        let gitDir: string
        try {
          repoRoot = realpathSync(cursor)
          gitDir = realpathSync(dotGitPath)
        } catch (err) {
          return { kind: 'error', error: formatFsError(err, `failed to resolve ${dotGitPath}`) }
        }
        if (isPathInsideRoot(realCwd, gitDir)) {
          return { kind: 'error', error: `cwd is inside .git metadata directory: ${realCwd}` }
        }
        return {
          kind: 'found',
          meta: {
            cwd: realCwd,
            repoRoot,
            gitDir,
            gitCommonDir: gitDir,
            mainRepoRoot: repoRoot,
            isWorktree: false,
            dotGitPath,
            isDotGitFile: false,
          },
        }
      }
      if (st.isFile()) {
        if (st.size > MAX_DOT_GIT_FILE_BYTES) {
          return { kind: 'error', error: `.git pointer file exceeds ${MAX_DOT_GIT_FILE_BYTES} bytes` }
        }
        let rawContent: string
        try {
          rawContent = readFileSync(dotGitPath, 'utf8')
        } catch (err) {
          return { kind: 'error', error: formatFsError(err, `failed to read ${dotGitPath}`) }
        }
        const firstLine = rawContent.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? ''
        const match = /^gitdir:\s*(.+)$/i.exec(firstLine)
        if (!match || !match[1]?.trim()) {
          return { kind: 'error', error: `malformed .git pointer file: ${dotGitPath}` }
        }

        let repoRoot: string
        let gitDir: string
        try {
          repoRoot = realpathSync(cursor)
          const rawTarget = match[1].trim()
          const resolvedGitDir = isAbsolute(rawTarget) ? rawTarget : resolve(repoRoot, rawTarget)
          if (!statSync(resolvedGitDir).isDirectory()) {
            return { kind: 'error', error: `gitdir target is not a directory: ${resolvedGitDir}` }
          }
          gitDir = realpathSync(resolvedGitDir)
        } catch (err) {
          return { kind: 'error', error: formatFsError(err, `failed to resolve gitdir in ${dotGitPath}`) }
        }
        if (isPathInsideRoot(realCwd, gitDir)) {
          return { kind: 'error', error: `cwd is inside .git metadata directory: ${realCwd}` }
        }

        let gitCommonDir = gitDir
        const commonDirPath = join(gitDir, 'commondir')
        let commonSt: ReturnType<typeof lstatSync> | null = null
        try {
          commonSt = lstatSync(commonDirPath)
        } catch (err) {
          if (isMissingEntryError(err)) {
            commonSt = null
          } else {
            return { kind: 'error', error: formatFsError(err, `failed to stat ${commonDirPath}`) }
          }
        }
        if (commonSt !== null) {
          if (!commonSt.isFile() || commonSt.isSymbolicLink() || commonSt.size > MAX_DOT_GIT_FILE_BYTES) {
            return { kind: 'error', error: `invalid commondir metadata entry: ${commonDirPath}` }
          }
          let relCommon: string
          try {
            relCommon = readFileSync(commonDirPath, 'utf8').trim()
          } catch (err) {
            return { kind: 'error', error: formatFsError(err, `failed to read ${commonDirPath}`) }
          }
          if (!relCommon) {
            return { kind: 'error', error: `empty commondir metadata file: ${commonDirPath}` }
          }
          try {
            const resolvedCommon = isAbsolute(relCommon) ? relCommon : resolve(gitDir, relCommon)
            if (!statSync(resolvedCommon).isDirectory()) {
              return { kind: 'error', error: `commondir target is not a directory: ${resolvedCommon}` }
            }
            gitCommonDir = realpathSync(resolvedCommon)
          } catch (err) {
            return { kind: 'error', error: formatFsError(err, `failed to resolve commondir in ${commonDirPath}`) }
          }
        }

        const isWorktree = gitDir !== gitCommonDir
        const worktreeName = isWorktree ? basename(gitDir) : undefined
        const mainRepoRoot = isWorktree
          ? (basename(gitCommonDir) === '.git' ? dirname(gitCommonDir) : gitCommonDir)
          : repoRoot

        return {
          kind: 'found',
          meta: {
            cwd: realCwd,
            repoRoot,
            gitDir,
            gitCommonDir,
            mainRepoRoot,
            isWorktree,
            ...(worktreeName ? { worktreeName } : {}),
            dotGitPath,
            isDotGitFile: true,
          },
        }
      }
      return { kind: 'error', error: `unsupported .git entry type: ${dotGitPath}` }
    }

    const parent = dirname(cursor)
    if (parent === cursor) break
    if (boundedRoots && !boundedRoots.some((r) => isPathInsideRoot(parent, r))) {
      break
    }
    cursor = parent
  }

  return { kind: 'not_git' }
}

function resolveGitMetadataFast(
  realCwd: string,
  stopRoots?: readonly string[],
): FastGitMetadata | null {
  const discovered = discoverGitMetadataFast(realCwd, stopRoots)
  return discovered.kind === 'found' ? discovered.meta : null
}

/**
 * Pure-FS bidirectional verification for external linked worktrees.
 * Defeats one-way forged `.git` pointer files and symlink `.git` attacks:
 * 1. `meta.dotGitPath` MUST be a regular file (not a symlink).
 * 2. `meta.mainRepoRoot` MUST reside inside `realTrustedRoots`.
 * 3. `meta.gitDir` MUST reside inside `<gitCommonDir>/worktrees/<name>`.
 * 4. `<meta.gitDir>/gitdir` MUST be a regular file whose resolved path points
 *    identically back to `meta.dotGitPath` inside `meta.repoRoot`.
 */
function verifyBidirectionalWorktreeFast(
  meta: FastGitMetadata,
  realTrustedRoots: readonly string[],
  requireMainInTrustedRoots: boolean = true,
): boolean {
  if (!meta.isDotGitFile || !meta.isWorktree) return false
  if (
    requireMainInTrustedRoots &&
    !realTrustedRoots.some((root) => isPathInsideRoot(meta.mainRepoRoot, root))
  ) {
    return false
  }
  const worktreesAdminRoot = join(meta.gitCommonDir, 'worktrees')
  if (!isPathInsideRoot(meta.gitDir, worktreesAdminRoot) || meta.gitDir === worktreesAdminRoot) {
    return false
  }
  try {
    const dotGitStat = lstatSync(meta.dotGitPath)
    if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink()) return false

    const reversePointerPath = join(meta.gitDir, 'gitdir')
    const revFileStat = lstatSync(reversePointerPath)
    if (!revFileStat.isFile() || revFileStat.isSymbolicLink() || revFileStat.size > MAX_DOT_GIT_FILE_BYTES) {
      return false
    }
    const reverseRaw = readFileSync(reversePointerPath, 'utf8').trim()
    if (!reverseRaw) return false
    const reverseResolved = isAbsolute(reverseRaw) ? reverseRaw : resolve(meta.gitDir, reverseRaw)
    const revTargetStat = lstatSync(reverseResolved)
    if (!revTargetStat.isFile() || revTargetStat.isSymbolicLink()) return false

    const realReverseTarget = realpathSync(reverseResolved)
    const realDotGit = realpathSync(meta.dotGitPath)
    return realReverseTarget === realDotGit && dirname(realReverseTarget) === meta.repoRoot
  } catch {
    return false
  }
}

function detectConflictKindFast(gitDir: string): ConflictKind {
  if (
    existsSync(join(gitDir, 'rebase-merge')) ||
    existsSync(join(gitDir, 'rebase-apply')) ||
    existsSync(join(gitDir, 'REBASE_HEAD'))
  ) {
    return 'rebasing'
  }
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return 'cherry-picking'
  }
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
    return 'merging'
  }
  return 'none'
}

function readHeadFastDetailed(
  gitDir: string,
):
  | { readonly ok: true; readonly currentBranch: string; readonly detached: boolean }
  | { readonly ok: false; readonly error: string } {
  const headPath = join(gitDir, 'HEAD')
  let raw: string
  try {
    raw = readFileSync(headPath, 'utf8').trim()
  } catch (err) {
    return { ok: false, error: formatFsError(err, `failed to read ${headPath}`) }
  }
  if (!raw) return { ok: false, error: `empty Git HEAD file: ${headPath}` }
  if (raw.startsWith('ref:')) {
    const refTarget = raw.slice('ref:'.length).trim()
    if (!refTarget) return { ok: false, error: `malformed Git HEAD ref: ${headPath}` }
    const branch = refTarget.startsWith('refs/heads/')
      ? refTarget.slice('refs/heads/'.length)
      : refTarget.replace(/^refs\//, '')
    return { ok: true, currentBranch: branch, detached: false }
  }
  if (/^[0-9a-fA-F]{7,64}$/.test(raw)) {
    return { ok: true, currentBranch: raw.slice(0, 7), detached: true }
  }
  return { ok: true, currentBranch: 'HEAD', detached: true }
}

function readHeadFast(gitDir: string): { readonly currentBranch: string; readonly detached: boolean } | null {
  const res = readHeadFastDetailed(gitDir)
  return res.ok ? { currentBranch: res.currentBranch, detached: res.detached } : null
}

export class GitWorkbenchService {
  private readonly getLlm?: () => LlmServiceLike | undefined
  private readonly probeGhOverride?: () => Promise<boolean>
  private readonly onGitExec?: (cwd: string, args: readonly string[]) => void
  private readonly beforeGitExec?: (cwd: string, args: readonly string[]) => Promise<void> | void
  private ghCache: { readonly value: boolean; readonly checkedAt: number } | null = null
  private readonly inspectCache = new Map<string, { readonly data: GitInspectResult; readonly at: number }>()
  private readonly inspectInFlight = new Map<string, Promise<GitInspectResult>>()
  private readonly inspectGenByCwd = new Map<string, number>()
  private readonly inspectMainRepoGen = new Map<string, number>()
  private inspectGlobalGen = 0
  private nextInspectGen = 1
  private readonly worktreeRootsCache = new Map<string, { readonly roots: readonly string[]; readonly at: number }>()
  private readonly worktreeRootsInFlight = new Map<string, Promise<readonly string[]>>()
  private worktreeCacheGen = 0

  constructor(options: GitWorkbenchServiceOptions = {}) {
    this.getLlm = options.getLlm
    this.probeGhOverride = options.probeGh
    this.onGitExec = options.onGitExec
    this.beforeGitExec = options.beforeGitExec
  }

  private async execGit(
    cwd: string,
    args: readonly string[],
    options?: { readonly allowFailure?: boolean; readonly timeoutMs?: number },
  ): Promise<ExecResult> {
    this.onGitExec?.(cwd, args)
    if (this.beforeGitExec) {
      await this.beforeGitExec(cwd, args)
    }
    return runGit(cwd, args, options)
  }

  private currentInspectGen(cwd: string): number {
    return Math.max(this.inspectGlobalGen, this.inspectGenByCwd.get(cwd) ?? 0)
  }

  private normalizeCacheKey(raw: string): string {
    try {
      return realpathSync(raw)
    } catch {
      return raw
    }
  }

  invalidateInspectCache(cwd?: string, mainRepoRoot?: string): void {
    if (!cwd && !mainRepoRoot) {
      this.inspectGlobalGen = this.nextInspectGen++
      this.inspectCache.clear()
      this.inspectInFlight.clear()
      return
    }
    const gen = this.nextInspectGen++
    if (cwd) {
      const normCwd = this.normalizeCacheKey(cwd)
      this.inspectGenByCwd.set(normCwd, gen)
      this.inspectCache.delete(normCwd)
      this.inspectInFlight.delete(normCwd)
    }
    if (mainRepoRoot) {
      const normMain = this.normalizeCacheKey(mainRepoRoot)
      this.inspectMainRepoGen.set(normMain, gen)
      this.inspectGenByCwd.set(normMain, gen)
      this.inspectCache.delete(normMain)
      this.inspectInFlight.delete(normMain)
      for (const [key, entry] of this.inspectCache.entries()) {
        if (
          key === normMain ||
          entry.data.mainRepoRoot === normMain ||
          entry.data.repoRoot === normMain ||
          isPathInsideRoot(key, normMain)
        ) {
          this.inspectGenByCwd.set(key, gen)
          this.inspectCache.delete(key)
        }
      }
      for (const key of this.inspectInFlight.keys()) {
        if (key === normMain || isPathInsideRoot(key, normMain)) {
          this.inspectGenByCwd.set(key, gen)
          this.inspectInFlight.delete(key)
        } else {
          const meta = resolveGitMetadataFast(key)
          if (meta && meta.mainRepoRoot === normMain) {
            this.inspectGenByCwd.set(key, gen)
            this.inspectInFlight.delete(key)
          }
        }
      }
    }
  }

  invalidateWorktreeRootsCache(): void {
    this.worktreeCacheGen += 1
    this.worktreeRootsCache.clear()
    this.worktreeRootsInFlight.clear()
  }

  private async probeGhAvailable(): Promise<boolean> {
    if (this.probeGhOverride) {
      try {
        return await this.probeGhOverride()
      } catch {
        return false
      }
    }
    const now = Date.now()
    if (this.ghCache && now - this.ghCache.checkedAt < GH_PROBE_TTL_MS) {
      return this.ghCache.value
    }
    let ok = false
    try {
      await execFileAsync('gh', ['--version'], {
        timeout: 2500,
        maxBuffer: 64 * 1024,
        env: gitEnv(),
      })
      ok = true
    } catch {
      ok = false
    }
    this.ghCache = { value: ok, checkedAt: now }
    return ok
  }

  /**
   * Pure Node `fs` sub-millisecond repository HEAD & worktree inspector (0 `git` child processes).
   */
  inspectHeadFast(rawCwd: string, trustedRoots?: readonly string[]): GitFastInspectResult {
    const cwd = validateExistingDirectory(rawCwd, 'cwd')
    const realTrustedRoots = normalizeTrustedRoots(trustedRoots)
    const discovery = discoverGitMetadataFast(cwd, realTrustedRoots)
    if (discovery.kind === 'not_git') {
      return {
        isGitRepo: false,
        confirmedNotGitRepo: true,
        cwd,
        conflictKind: 'none',
        partial: true,
      }
    }
    if (discovery.kind === 'error') {
      return {
        isGitRepo: false,
        confirmedNotGitRepo: false,
        error: discovery.error,
        cwd,
        conflictKind: 'none',
        partial: true,
      }
    }
    const meta = discovery.meta
    const head = readHeadFastDetailed(meta.gitDir)
    if (!head.ok) {
      return {
        isGitRepo: false,
        confirmedNotGitRepo: false,
        error: head.error,
        cwd,
        repoRoot: meta.repoRoot,
        conflictKind: 'none',
        partial: true,
      }
    }
    const conflictKind = detectConflictKindFast(meta.gitDir)
    return {
      isGitRepo: true,
      confirmedNotGitRepo: false,
      cwd,
      repoRoot: meta.repoRoot,
      mainRepoRoot: meta.mainRepoRoot,
      currentBranch: head.currentBranch,
      detached: head.detached,
      isWorktree: meta.isWorktree,
      ...(meta.worktreeName ? { worktreeName: meta.worktreeName } : {}),
      conflictKind,
      partial: true,
    }
  }

  private async listRegisteredWorktreeRootsForSingleRoot(root: string): Promise<readonly string[]> {
    const now = Date.now()
    const cached = this.worktreeRootsCache.get(root)
    if (cached && now - cached.at < WORKTREE_ROOTS_CACHE_TTL_MS) {
      return cached.roots
    }
    const existing = this.worktreeRootsInFlight.get(root)
    if (existing) return existing

    const reqGen = this.worktreeCacheGen
    const req = (async (): Promise<readonly string[]> => {
      // Only query `git worktree list` if `root` itself contains its `.git` root
      // (never allow a trusted subdirectory inside an untrusted parent repo to
      // walk up and whitelist the untrusted parent repo!).
      const rootMeta = resolveGitMetadataFast(root)
      if (!rootMeta || !isPathInsideRoot(rootMeta.repoRoot, root)) {
        if (this.worktreeCacheGen === reqGen) {
          this.worktreeRootsCache.set(root, { roots: [], at: Date.now() })
        }
        return []
      }
      const wtRes = await this.execGit(root, ['worktree', 'list', '--porcelain'], { allowFailure: true })
      const roots: string[] = []
      if (wtRes.exitCode === 0) {
        for (const wt of parseWorktreeListPorcelain(wtRes.stdout)) {
          if (wt.bare || !wt.path || !existsSync(wt.path)) continue
          try {
            roots.push(realpathSync(wt.path))
          } catch {
            // ignore unreadable worktree
          }
        }
      }
      if (this.worktreeCacheGen === reqGen) {
        this.worktreeRootsCache.set(root, { roots, at: Date.now() })
      }
      return roots
    })().finally(() => {
      if (this.worktreeRootsInFlight.get(root) === req) {
        this.worktreeRootsInFlight.delete(root)
      }
    })
    this.worktreeRootsInFlight.set(root, req)
    return req
  }

  private async listRegisteredWorktreeRoots(realTrustedRoots: readonly string[]): Promise<readonly string[]> {
    const allowed = new Set<string>(realTrustedRoots)
    const lists = await Promise.all(
      realTrustedRoots.map((root) => this.listRegisteredWorktreeRootsForSingleRoot(root)),
    )
    for (const list of lists) {
      for (const item of list) allowed.add(item)
    }
    return [...allowed]
  }

  /**
   * Fail-closed server-side workspace boundary enforcement for HTTP requests.
   *
   * Fast Path 1 (0 `git` processes): `realCwd` directly inside `realTrustedRoots`,
   *   and any enclosing `.git` repo root (plus `mainRepoRoot` for linked worktrees)
   *   also resides within `realTrustedRoots`.
   * Fast Path 2 (0 `git` processes): External linked worktree verified bidirectionally
   *   via `<wt>/.git` -> `<main>/.git/worktrees/<name>/gitdir` -> `<wt>/.git` with
   *   `<main>` strictly inside `realTrustedRoots` (immune to forged `.git` pointers).
   * Fallback Path 3: Parallel, in-flight deduplicated, 30s TTL cached
   *   `git worktree list --porcelain` queried strictly from `realTrustedRoots`.
   */
  async assertTrustedCwd(rawCwd: string, trustedRoots: readonly string[]): Promise<string> {
    const realCwd = validateExistingDirectory(rawCwd, 'cwd')
    const realTrustedRoots = normalizeTrustedRoots(trustedRoots)
    if (realTrustedRoots.length === 0) {
      throw new GitValidationError('UNTRUSTED_CWD', '当前没有已授权的服务端工作区边界，拒绝访问', 403)
    }

    const fsMeta = resolveGitMetadataFast(realCwd)

    // Fast Path 1: directly inside trusted roots (0 git subprocesses!)
    const directTrusted = realTrustedRoots.some((root) => isPathInsideRoot(realCwd, root))
    if (directTrusted) {
      if (!fsMeta) {
        return realCwd
      }
      const repoInsideTrusted = realTrustedRoots.some((root) => isPathInsideRoot(fsMeta.repoRoot, root))
      if (repoInsideTrusted) {
        if (!fsMeta.isDotGitFile) {
          return realCwd
        }
        if (fsMeta.isWorktree) {
          if (verifyBidirectionalWorktreeFast(fsMeta, realTrustedRoots, false)) {
            return realCwd
          }
        } else if (realTrustedRoots.some((root) => isPathInsideRoot(fsMeta.mainRepoRoot, root))) {
          return realCwd
        }
      }
    }

    // Fast Path 2: external linked worktree with bidirectional FS verification (0 git subprocesses!)
    if (!directTrusted && fsMeta && verifyBidirectionalWorktreeFast(fsMeta, realTrustedRoots)) {
      return realCwd
    }

    // Fallback Path 3: parallel cached `git worktree list --porcelain` from trusted roots
    const allowedList = await this.listRegisteredWorktreeRoots(realTrustedRoots)
    const cwdAllowed = allowedList.some((root) => isPathInsideRoot(realCwd, root))
    if (!cwdAllowed) {
      throw new GitValidationError(
        'UNTRUSTED_CWD',
        '目标目录不在服务端已授权的工作区或合法关联工作树边界内',
        403,
      )
    }

    // If `realCwd` is inside a Git repository, its `repoRoot` must ALSO be
    // contained within an authorized root or registered linked worktree so a
    // subdirectory inside a trusted folder cannot walk up to an untrusted parent repo.
    const repoCtx = fsMeta ?? (await this.resolveRepoContext(realCwd))
    if (repoCtx) {
      const repoAllowed = allowedList.some((root) => isPathInsideRoot(repoCtx.repoRoot, root))
      if (!repoAllowed) {
        throw new GitValidationError(
          'UNTRUSTED_REPO_ROOT',
          '解析出的 Git 仓库根目录超出服务端已授权工作区边界',
          403,
        )
      }
    }

    return realCwd
  }

  private async resolveRepoContext(rawCwd: string): Promise<{
    readonly cwd: string
    readonly repoRoot: string
    readonly gitDir: string
    readonly gitCommonDir: string
    readonly mainRepoRoot: string
    readonly isWorktree: boolean
  } | null> {
    const cwd = validateExistingDirectory(rawCwd, 'cwd')
    const fsMeta = resolveGitMetadataFast(cwd)
    if (fsMeta) {
      return {
        cwd: fsMeta.cwd,
        repoRoot: fsMeta.repoRoot,
        gitDir: fsMeta.gitDir,
        gitCommonDir: fsMeta.gitCommonDir,
        mainRepoRoot: fsMeta.mainRepoRoot,
        isWorktree: fsMeta.isWorktree,
      }
    }
    // Pure-FS already checked every ancestor up to filesystem root; avoid spawning git for plain non-Git dirs.
    return null
  }

  private async requireRepoContext(rawCwd: string) {
    const cwd = validateExistingDirectory(rawCwd, 'cwd')
    const discovery = discoverGitMetadataFast(cwd)
    if (discovery.kind === 'error') {
      throw new GitValidationError('GIT_METADATA_UNREADABLE', discovery.error, 500)
    }
    if (discovery.kind === 'not_git') {
      throw new GitValidationError('NOT_A_GIT_REPO', '当前目录不是 Git 仓库', 400)
    }
    return {
      cwd: discovery.meta.cwd,
      repoRoot: discovery.meta.repoRoot,
      gitDir: discovery.meta.gitDir,
      gitCommonDir: discovery.meta.gitCommonDir,
      mainRepoRoot: discovery.meta.mainRepoRoot,
      isWorktree: discovery.meta.isWorktree,
    }
  }

  private detectConflictKind(gitDir: string, conflictFiles: readonly string[]): ConflictKind {
    const fastKind = detectConflictKindFast(gitDir)
    if (fastKind !== 'none') return fastKind
    if (conflictFiles.length > 0) {
      // `git merge --squash` conflicts leave unmerged index entries without MERGE_HEAD.
      return 'merging'
    }
    return 'none'
  }

  private async resolveDefaultBaseBranchWithLocals(repoRoot: string): Promise<{
    readonly baseBranch: string
    readonly localBranches: readonly string[]
  }> {
    const branchesRes = await this.execGit(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
      allowFailure: true,
    })
    const localBranches = branchesRes.exitCode === 0
      ? branchesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : []

    if (localBranches.includes('main')) return { baseBranch: 'main', localBranches }
    if (localBranches.includes('master')) return { baseBranch: 'master', localBranches }

    const originHead = await this.execGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
      allowFailure: true,
    })
    if (originHead.exitCode === 0) {
      const candidate = originHead.stdout.trim().replace(/^origin\//, '')
      if (candidate && localBranches.includes(candidate)) return { baseBranch: candidate, localBranches }
    }

    return { baseBranch: localBranches[0] ?? 'main', localBranches }
  }

  private async resolveDefaultBaseBranch(repoRoot: string): Promise<string> {
    const { baseBranch } = await this.resolveDefaultBaseBranchWithLocals(repoRoot)
    return baseBranch
  }

  private async hasLocalBranch(repoRoot: string, branch: string): Promise<boolean> {
    const res = await this.execGit(repoRoot, ['show-ref', '--verify', '--quiet', '--', `refs/heads/${branch}`], {
      allowFailure: true,
    })
    return res.exitCode === 0
  }

  private async hasHeadCommit(repoRoot: string): Promise<boolean> {
    const res = await this.execGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
    return res.exitCode === 0
  }

  private async readStatusInRepo(repoRoot: string): Promise<GitStatusResult> {
    const res = await this.execGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall'])
    const parsed = parsePorcelainStatusZ(res.stdout)
    const uniquePaths = new Set<string>()
    for (const item of [...parsed.staged, ...parsed.unstaged, ...parsed.untracked, ...parsed.conflicts]) {
      uniquePaths.add(item.path)
    }
    return {
      repoRoot,
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      untracked: parsed.untracked,
      conflicts: parsed.conflicts,
      totalChanged: uniquePaths.size,
      isClean: uniquePaths.size === 0,
    }
  }

  async inspect(rawCwd: string, options?: { readonly force?: boolean }): Promise<GitInspectResult> {
    const cwd = validateExistingDirectory(rawCwd, 'cwd')
    const now = Date.now()
    if (!options?.force) {
      const cached = this.inspectCache.get(cwd)
      if (cached && now - cached.at < INSPECT_CACHE_TTL_MS) {
        return cached.data
      }
      const existing = this.inspectInFlight.get(cwd)
      if (existing) return existing
    } else {
      // Force refresh bumps the generation for `cwd` so any older slow in-flight
      // inspect cannot later overwrite this fresher refresh in `inspectCache`.
      const forceGen = this.nextInspectGen++
      this.inspectGenByCwd.set(cwd, forceGen)
      this.inspectCache.delete(cwd)
      this.inspectInFlight.delete(cwd)
    }

    const reqGen = this.currentInspectGen(cwd)
    const startWatermark = this.nextInspectGen

    const req = this.computeInspect(cwd)
      .then((result) => {
        const mainGen = result.mainRepoRoot ? (this.inspectMainRepoGen.get(result.mainRepoRoot) ?? 0) : 0
        if (this.currentInspectGen(cwd) === reqGen && mainGen < startWatermark) {
          this.inspectCache.set(cwd, { data: result, at: Date.now() })
        }
        return result
      })
      .finally(() => {
        if (this.inspectInFlight.get(cwd) === req) {
          this.inspectInFlight.delete(cwd)
        }
      })

    this.inspectInFlight.set(cwd, req)
    return req
  }

  private async computeInspect(cwd: string): Promise<GitInspectResult> {
    const ctx = await this.resolveRepoContext(cwd)
    if (!ctx) {
      return {
        isGitRepo: false,
        cwd,
        conflictKind: 'none',
        conflictFiles: [],
        remoteType: 'local',
        ghAvailable: false,
        totalChanged: 0,
        isClean: true,
      }
    }

    const headFast = readHeadFast(ctx.gitDir)
    const [statusRes, baseInfo, remoteRes, upstreamRes] = await Promise.all([
      this.readStatusInRepo(ctx.repoRoot),
      this.resolveDefaultBaseBranchWithLocals(ctx.repoRoot),
      this.execGit(ctx.repoRoot, ['remote', 'get-url', 'origin'], { allowFailure: true }),
      this.execGit(ctx.repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
        allowFailure: true,
      }),
    ])

    const baseBranch = baseInfo.baseBranch
    const detached = headFast ? headFast.detached : false
    const currentBranch = headFast
      ? (headFast.detached ? 'HEAD' : headFast.currentBranch)
      : baseBranch

    let ahead = 0
    let behind = 0
    const compareRef = upstreamRes.exitCode === 0
      ? upstreamRes.stdout.trim()
      : (currentBranch !== baseBranch && baseInfo.localBranches.includes(baseBranch) ? baseBranch : '')
    if (compareRef) {
      const countRes = await this.execGit(ctx.repoRoot, ['rev-list', '--left-right', '--count', `${compareRef}...HEAD`], {
        allowFailure: true,
      })
      if (countRes.exitCode === 0) {
        const [bStr, aStr] = countRes.stdout.trim().split(/\s+/)
        behind = Number.parseInt(bStr ?? '0', 10) || 0
        ahead = Number.parseInt(aStr ?? '0', 10) || 0
      }
    }

    const remoteUrl = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : undefined
    const remoteType = detectRemoteType(remoteUrl)
    // Never probe `gh --version` on the inspect() hot path; `getPrStatus()` / `createPr()` probe on demand.
    const ghAvailable = remoteType === 'github' ? (this.ghCache?.value ?? false) : false
    const conflictFiles = statusRes.conflicts.map((c) => c.path)
    const conflictKind = this.detectConflictKind(ctx.gitDir, conflictFiles)

    return {
      isGitRepo: true,
      cwd,
      repoRoot: ctx.repoRoot,
      mainRepoRoot: ctx.mainRepoRoot,
      currentBranch,
      detached,
      baseBranch,
      ahead,
      behind,
      isWorktree: ctx.isWorktree,
      conflictKind,
      conflictFiles,
      remoteType,
      ...(remoteUrl ? { remoteUrl } : {}),
      ghAvailable,
      totalChanged: statusRes.totalChanged,
      isClean: statusRes.isClean,
    }
  }

  async status(rawCwd: string): Promise<GitStatusResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    return this.readStatusInRepo(ctx.repoRoot)
  }

  async diff(
    rawCwd: string,
    rawFilePath: string,
    options?: { readonly staged?: boolean; readonly maxLines?: number; readonly maxBytes?: number },
  ): Promise<GitDiffResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    const filePath = validateRepoRelativePath(rawFilePath)
    const absTarget = resolve(ctx.repoRoot, filePath)
    assertPathContainedInRoots(absTarget, [ctx.repoRoot], true)

    const staged = Boolean(options?.staged)
    const args = staged
      ? ['diff', '--no-ext-diff', '--staged', '--', filePath]
      : ['diff', '--no-ext-diff', '--', filePath]
    const res = await runGit(ctx.repoRoot, args, { allowFailure: true })

    if (res.stdout.trim().length > 0) {
      const binary = res.stdout.includes('Binary files ') && res.stdout.includes(' differ')
      const { diff, truncated, lineCount } = truncateDiff(res.stdout, options?.maxLines, options?.maxBytes)
      return { filePath, staged, diff, truncated, binary, lineCount }
    }

    // Fallback preview for untracked new files when unstaged diff is empty.
    if (!staged && existsSync(absTarget)) {
      const realFile = assertPathContainedInRoots(absTarget, [ctx.repoRoot], false)
      const st = lstatSync(realFile)
      if (st.isFile()) {
        const maxBytes = options?.maxBytes ?? DEFAULT_DIFF_MAX_BYTES
        const rawBuf = readFileSync(realFile)
        const slice = rawBuf.subarray(0, maxBytes)
        const isBinary = slice.includes(0)
        if (isBinary) {
          return {
            filePath,
            staged: false,
            diff: `Binary file ${filePath} (${st.size} bytes)`,
            truncated: false,
            binary: true,
            lineCount: 1,
          }
        }
        const text = slice.toString('utf8')
        const lines = text.split('\n')
        const synthetic = [
          `--- /dev/null`,
          `+++ b/${filePath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
        ].join('\n')
        const out = truncateDiff(synthetic, options?.maxLines, maxBytes)
        return {
          filePath,
          staged: false,
          diff: out.diff,
          truncated: out.truncated || rawBuf.length > maxBytes,
          binary: false,
          lineCount: out.lineCount,
        }
      }
    }

    return { filePath, staged, diff: '', truncated: false, binary: false, lineCount: 0 }
  }

  async stage(rawCwd: string, files: readonly string[] | 'all'): Promise<GitStatusResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    if (files === 'all') {
      await this.execGit(ctx.repoRoot, ['add', '-A'])
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return this.readStatusInRepo(ctx.repoRoot)
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new GitValidationError('INVALID_FILES', 'files must be a non-empty array or "all"')
    }
    const cleanFiles = files.map((f) => {
      const rel = validateRepoRelativePath(f)
      assertPathContainedInRoots(resolve(ctx.repoRoot, rel), [ctx.repoRoot], true)
      return rel
    })
    await this.execGit(ctx.repoRoot, ['add', '--', ...cleanFiles])
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    return this.readStatusInRepo(ctx.repoRoot)
  }

  async unstage(rawCwd: string, files: readonly string[] | 'all'): Promise<GitStatusResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    const hasHead = await this.hasHeadCommit(ctx.repoRoot)
    if (files === 'all') {
      if (hasHead) {
        await this.execGit(ctx.repoRoot, ['reset', '-q', 'HEAD'])
      } else {
        await this.execGit(ctx.repoRoot, ['rm', '-r', '--cached', '--ignore-unmatch', '.'], { allowFailure: true })
      }
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return this.readStatusInRepo(ctx.repoRoot)
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new GitValidationError('INVALID_FILES', 'files must be a non-empty array or "all"')
    }
    const cleanFiles = files.map((f) => {
      const rel = validateRepoRelativePath(f)
      assertPathContainedInRoots(resolve(ctx.repoRoot, rel), [ctx.repoRoot], true)
      return rel
    })
    if (hasHead) {
      await this.execGit(ctx.repoRoot, ['reset', '-q', 'HEAD', '--', ...cleanFiles])
    } else {
      await this.execGit(ctx.repoRoot, ['rm', '--cached', '--ignore-unmatch', '--', ...cleanFiles])
    }
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    return this.readStatusInRepo(ctx.repoRoot)
  }

  async discard(rawCwd: string, files: readonly string[]): Promise<GitStatusResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    if (!Array.isArray(files) || files.length === 0) {
      throw new GitValidationError('INVALID_FILES', 'files must be a non-empty array')
    }
    const currentStatus = await this.readStatusInRepo(ctx.repoRoot)
    const untrackedSet = new Set(currentStatus.untracked.map((u) => u.path))

    const trackedToRestore: string[] = []
    const untrackedToRemove: string[] = []

    for (const rawFile of files) {
      const rel = validateRepoRelativePath(rawFile)
      const abs = resolve(ctx.repoRoot, rel)
      if (untrackedSet.has(rel)) {
        // Validate the parent directory realpath WITHOUT resolving the leaf symlink!
        const realParent = assertPathContainedInRoots(dirname(abs), [ctx.repoRoot], false)
        untrackedToRemove.push(join(realParent, basename(abs)))
      } else {
        assertPathContainedInRoots(abs, [ctx.repoRoot], true)
        trackedToRestore.push(rel)
      }
    }

    if (trackedToRestore.length > 0) {
      await this.execGit(ctx.repoRoot, ['checkout', '--', ...trackedToRestore])
    }
    for (const safePath of untrackedToRemove) {
      let st
      try {
        st = lstatSync(safePath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        // Strictly unlink the symlink itself; NEVER follow or delete its target!
        unlinkSync(safePath)
      } else if (st.isFile()) {
        // Double-check regular file realpath stays inside repoRoot before unlink.
        assertPathContainedInRoots(safePath, [ctx.repoRoot], false)
        unlinkSync(safePath)
      }
    }
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    return this.readStatusInRepo(ctx.repoRoot)
  }

  async commit(
    rawCwd: string,
    options: { readonly message: string; readonly amend?: boolean },
  ): Promise<{ readonly sha: string; readonly message: string }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const message = validateCommitMessage(options.message)
    const args = ['commit', '--file=-']
    if (options.amend) {
      if (!(await this.hasHeadCommit(ctx.repoRoot))) {
        throw new GitValidationError('NO_HEAD_COMMIT', '当前仓库尚无提交记录，无法追加到上一条提交')
      }
      args.push('--amend')
    }
    await runGitWithStdin(ctx.repoRoot, args, `${message}\n`)
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    const rev = await this.execGit(ctx.repoRoot, ['rev-parse', '--short', 'HEAD'])
    return { sha: rev.stdout.trim(), message }
  }

  async generateCommitMessage(
    rawCwd: string,
    options?: { readonly llm?: LlmServiceLike; readonly sessionId?: string },
  ): Promise<{ readonly ok: boolean; readonly message?: string; readonly error?: string }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const status = await this.readStatusInRepo(ctx.repoRoot)
    if (status.isClean) {
      return { ok: false, error: '当前没有可提交的改动，无法生成提交说明。' }
    }

    const useStaged = status.staged.length > 0
    const diffRes = await runGit(
      ctx.repoRoot,
      useStaged ? ['diff', '--staged', '--stat', '--patch'] : ['diff', '--stat', '--patch'],
      { allowFailure: true },
    )
    const diffSnippet = diffRes.stdout.slice(0, 8192)
    const summaryFiles = (useStaged ? status.staged : [...status.unstaged, ...status.untracked])
      .slice(0, 30)
      .map((f) => `${f.code.trim() || 'M'} ${f.path}`)
      .join('\n')

    const llm = options?.llm ?? this.getLlm?.()
    if (!llm) {
      return { ok: false, error: '当前未检测到可用模型服务，请先在设置中配置模型或手动填写提交信息。' }
    }

    const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    const firstProvider = Array.isArray(providers) ? providers.find((p) => p && p.id) : undefined
    const providerId = firstProvider?.id
    const rawModels = firstProvider?.models
    const firstModel = Array.isArray(rawModels) && rawModels.length > 0
      ? (typeof rawModels[0] === 'string' ? rawModels[0] : rawModels[0]?.id)
      : undefined

    const promptText = [
      '请根据以下 Git 变更生成一条简洁、规范的单行提交信息（Conventional Commits 风格，如 `feat: ...` 或 `fix: ...`，不超过 72 字符，不要包含引号或代码块）：',
      '',
      '变更文件：',
      summaryFiles,
      '',
      '变更内容节选：',
      diffSnippet || '(仅新增未跟踪文件)',
    ].join('\n')

    const reqOpts: Record<string, unknown> = {
      ...(providerId ? { provider: providerId } : {}),
      ...(firstModel ? { model: firstModel } : {}),
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      purpose: 'git-commit-message',
      system: '你是专业的软件工程师。仅输出一条简洁规范的 Git commit 标题，不附加解释或 Markdown 代码块。',
      messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
    }

    try {
      let generated = ''
      if (typeof llm.stream === 'function') {
        for await (const chunk of llm.stream(reqOpts)) {
          if (typeof chunk?.text === 'string') generated += chunk.text
          else if (typeof chunk?.delta === 'string') generated += chunk.delta
        }
      } else if (typeof llm.generate === 'function') {
        const res = await llm.generate(reqOpts)
        generated = res?.text ?? res?.content ?? ''
      } else if (typeof llm.complete === 'function') {
        const res = await llm.complete(reqOpts)
        generated = res?.text ?? res?.content ?? ''
      } else {
        return { ok: false, error: '模型服务不支持文本生成，请手动输入提交信息。' }
      }

      const cleaned = generated
        .replace(/^```[^\n]*\n?/, '')
        .replace(/```$/, '')
        .split(/\r?\n/)[0]
        ?.replace(/^["'`]+|["'`]+$/g, '')
        .trim()
      if (!cleaned) {
        return { ok: false, error: '模型未返回有效的提交信息，请手动输入或重试。' }
      }
      return { ok: true, message: cleaned.slice(0, 120) }
    } catch {
      return { ok: false, error: '调用模型生成提交信息失败，请检查模型连接后重试。' }
    }
  }

  async listBranches(rawCwd: string): Promise<{ readonly currentBranch: string; readonly branches: readonly GitBranchInfo[] }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const fmt = '%(HEAD)\t%(refname:short)\t%(objectname:short)\t%(upstream:short)\t%(subject)'
    const res = await runGit(ctx.repoRoot, ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads'], {
      allowFailure: true,
    })
    const branches: GitBranchInfo[] = []
    let currentBranch = ''
    if (res.exitCode === 0) {
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line) continue
        const [headMark, name, sha, upstream, ...subjectParts] = line.split('\t')
        if (!name) continue
        const current = headMark.trim() === '*'
        if (current) currentBranch = name
        branches.push({
          name,
          current,
          headSha: sha ?? '',
          subject: subjectParts.join('\t').trim(),
          ...(upstream ? { upstream } : {}),
        })
      }
    }
    return { currentBranch, branches }
  }

  async switchBranch(rawCwd: string, rawBranch: string): Promise<{ readonly branch: string }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const branch = validateGitRefName(rawBranch, 'branch')
    const st = await this.readStatusInRepo(ctx.repoRoot)
    if (!st.isClean) {
      throw new GitValidationError(
        'DIRTY_WORKTREE',
        '当前工作区存在未提交改动，请先暂存提交或丢弃改动后再切换分支。',
        409,
      )
    }
    if (!(await this.hasLocalBranch(ctx.repoRoot, branch))) {
      throw new GitValidationError('BRANCH_NOT_FOUND', `本地分支 '${branch}' 不存在`, 404)
    }
    await this.execGit(ctx.repoRoot, ['checkout', branch])
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    return { branch }
  }

  async listCommits(
    rawCwd: string,
    options?: { readonly baseBranch?: string; readonly limit?: number },
  ): Promise<{ readonly baseBranch: string; readonly commits: readonly GitCommitEntry[] }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const baseBranch = options?.baseBranch
      ? validateGitRefName(options.baseBranch, 'baseBranch')
      : await this.resolveDefaultBaseBranch(ctx.repoRoot)
    const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? 30)), 100)

    if (!(await this.hasHeadCommit(ctx.repoRoot))) {
      return { baseBranch, commits: [] }
    }

    const curRef = await runGit(ctx.repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true })
    const curBranch = curRef.exitCode === 0 ? curRef.stdout.trim() : ''
    const hasBase = await this.hasLocalBranch(ctx.repoRoot, baseBranch)
    const range = curBranch && curBranch !== baseBranch && hasBase ? `${baseBranch}..HEAD` : 'HEAD'

    const fmt = '%H\t%h\t%s\t%an\t%ar'
    const res = await runGit(ctx.repoRoot, ['log', `-n`, String(limit), `--format=${fmt}`, range], {
      allowFailure: true,
    })
    const commits: GitCommitEntry[] = []
    if (res.exitCode === 0) {
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line) continue
        const [sha, shortSha, subject, author, relativeTime] = line.split('\t')
        if (!sha) continue
        commits.push({
          sha,
          shortSha: shortSha ?? sha.slice(0, 7),
          subject: subject ?? '',
          author: author ?? '',
          relativeTime: relativeTime ?? '',
        })
      }
    }
    return { baseBranch, commits }
  }

  async createWorktree(
    rawCwd: string,
    options: { readonly branch: string; readonly baseBranch?: string; readonly ownerRef?: string },
  ): Promise<{ readonly path: string; readonly branch: string; readonly baseBranch: string }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const branch = validateGitRefName(options.branch, 'branch')
    const baseBranch = options.baseBranch
      ? validateGitRefName(options.baseBranch, 'baseBranch')
      : await this.resolveDefaultBaseBranch(ctx.repoRoot)

    const slug = buildWorktreeSlug(branch)
    const worktreesParent = join(ctx.mainRepoRoot, '.agents', 'worktrees')
    mkdirSync(worktreesParent, { recursive: true })
    assertPathContainedInRoots(worktreesParent, [ctx.mainRepoRoot], false)

    // Ensure `.agents/worktrees/` is excluded locally in `.git/info/exclude` so
    // isolated worktrees never show up as untracked files in the main repo's git status.
    try {
      const infoDir = join(ctx.gitCommonDir, 'info')
      const excludeFile = join(infoDir, 'exclude')
      mkdirSync(infoDir, { recursive: true })
      const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
      const pattern = '/.agents/worktrees/'
      if (!existing.split(/\r?\n/).some((line) => line.trim() === pattern || line.trim() === '.agents/worktrees/')) {
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
        writeFileSync(excludeFile, `${existing}${prefix}${pattern}\n`, 'utf8')
      }
    } catch {
      // Non-fatal if .git/info/exclude is read-only
    }

    const targetPath = join(worktreesParent, slug)
    assertPathContainedInRoots(targetPath, [worktreesParent], true)
    if (existsSync(targetPath)) {
      throw new GitValidationError('WORKTREE_EXISTS', `工作树目录已存在：${targetPath}`, 409)
    }

    const branchExists = await this.hasLocalBranch(ctx.mainRepoRoot, branch)
    if (branchExists) {
      await this.execGit(ctx.mainRepoRoot, ['worktree', 'add', targetPath, branch])
    } else {
      await this.execGit(ctx.mainRepoRoot, ['worktree', 'add', '-b', branch, targetPath, baseBranch])
    }

    const realTarget = assertPathContainedInRoots(targetPath, [worktreesParent], false)
    this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
    this.invalidateWorktreeRootsCache()
    return { path: realTarget, branch, baseBranch }
  }

  async listWorktrees(rawCwd: string): Promise<GitWorktreeListResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    const baseBranch = await this.resolveDefaultBaseBranch(ctx.mainRepoRoot)
    const wtRes = await runGit(ctx.mainRepoRoot, ['worktree', 'list', '--porcelain'])
    const rawItems = parseWorktreeListPorcelain(wtRes.stdout)
    const hasBase = await this.hasLocalBranch(ctx.mainRepoRoot, baseBranch)

    const items: GitWorktreeEntry[] = []
    let totalEstimatedBytes = 0
    let safeReclaimableCount = 0

    for (const raw of rawItems) {
      if (raw.bare) continue
      const dirExists = existsSync(raw.path)
      let normalizedPath = raw.path
      if (dirExists) {
        try {
          normalizedPath = realpathSync(raw.path)
        } catch {
          normalizedPath = raw.path
        }
      }
      const isMain = isPathInsideRoot(normalizedPath, ctx.mainRepoRoot) && normalizedPath === ctx.mainRepoRoot
      const isCurrent = normalizedPath === ctx.repoRoot

      let dirtyCount = 0
      if (dirExists) {
        const st = await this.readStatusInRepo(normalizedPath)
        dirtyCount = st.totalChanged
      }

      let state: WorktreeState
      if (isMain) {
        state = 'main'
      } else if (!dirExists || raw.prunable) {
        // Truly missing / prunable worktree directory
        state = 'orphan'
      } else if (dirtyCount > 0) {
        state = 'dirty'
      } else if (raw.detached || !raw.branch) {
        // Existing clean detached worktree: only safe to reclaim when its HEAD commit
        // is already reachable from baseBranch or at least one surviving local branch.
        const headContained = await this.isCommitContainedInAnyBranch(ctx.mainRepoRoot, raw.head, baseBranch, hasBase)
        state = headContained ? 'orphan' : 'detached_unmerged'
      } else if (raw.branch === baseBranch) {
        state = 'active'
      } else if (hasBase) {
        const anc = await runGit(
          ctx.mainRepoRoot,
          ['merge-base', '--is-ancestor', `refs/heads/${raw.branch}`, `refs/heads/${baseBranch}`],
          { allowFailure: true },
        )
        state = anc.exitCode === 0 ? 'merged' : 'active'
      } else {
        state = 'active'
      }

      const estimatedBytes = dirExists ? estimateDirectoryBytes(normalizedPath) : 0
      totalEstimatedBytes += estimatedBytes
      if (!isMain && (state === 'merged' || state === 'orphan') && dirtyCount === 0 && !raw.locked) {
        safeReclaimableCount += 1
      }

      items.push({
        path: normalizedPath,
        head: raw.head,
        branch: raw.branch,
        detached: raw.detached,
        isMain,
        isCurrent,
        state,
        dirtyCount,
        estimatedBytes,
        prunable: raw.prunable || !dirExists,
        locked: raw.locked,
      })
    }

    return {
      mainRepoRoot: ctx.mainRepoRoot,
      baseBranch,
      items,
      totalCount: items.length,
      totalEstimatedBytes,
      safeReclaimableCount,
    }
  }

  private async isCommitContainedInAnyBranch(
    mainRepoRoot: string,
    headSha: string,
    baseBranch: string,
    hasBase: boolean,
  ): Promise<boolean> {
    if (!headSha || !/^[0-9a-fA-F]{7,64}$/.test(headSha)) return false
    if (hasBase) {
      const ancBase = await runGit(
        mainRepoRoot,
        ['merge-base', '--is-ancestor', headSha, `refs/heads/${baseBranch}`],
        { allowFailure: true },
      )
      if (ancBase.exitCode === 0) return true
    }
    const containing = await runGit(
      mainRepoRoot,
      ['for-each-ref', '--format=%(refname:short)', '--contains', headSha, 'refs/heads'],
      { allowFailure: true },
    )
    if (containing.exitCode !== 0) return false
    return containing.stdout.split(/\r?\n/).some((line) => line.trim().length > 0)
  }

  async pruneSafeWorktrees(rawCwd: string): Promise<{
    readonly removed: readonly string[]
    readonly skipped: readonly string[]
    readonly prunedMetadata: boolean
  }> {
    const list = await this.listWorktrees(rawCwd)
    const removed: string[] = []
    const skipped: string[] = []

    // First clean stale git worktree administrative files whose directories vanished.
    await runGit(list.mainRepoRoot, ['worktree', 'prune'], { allowFailure: true })

    for (const item of list.items) {
      if (item.isMain || item.isCurrent) continue
      if (item.locked || item.dirtyCount > 0 || (item.state !== 'merged' && item.state !== 'orphan')) {
        skipped.push(item.path)
        continue
      }
      if (!existsSync(item.path)) {
        removed.push(item.path)
        continue
      }
      // Double-check clean status right before non-force removal.
      const st = await this.readStatusInRepo(item.path)
      if (!st.isClean) {
        skipped.push(item.path)
        continue
      }
      const rmRes = await runGit(list.mainRepoRoot, ['worktree', 'remove', item.path], { allowFailure: true })
      if (rmRes.exitCode === 0) {
        removed.push(item.path)
        if (item.branch && item.branch !== list.baseBranch) {
          // Strictly lowercase -d: never force-delete unmerged commits.
          await runGit(list.mainRepoRoot, ['branch', '-d', item.branch], { allowFailure: true })
        }
      } else {
        skipped.push(item.path)
      }
    }

    await this.execGit(list.mainRepoRoot, ['worktree', 'prune'], { allowFailure: true })
    this.invalidateInspectCache(rawCwd, list.mainRepoRoot)
    this.invalidateWorktreeRootsCache()
    return { removed, skipped, prunedMetadata: true }
  }

  async removeWorktree(
    rawCwd: string,
    options: { readonly worktreePath: string; readonly force?: boolean; readonly deleteBranch?: boolean },
  ): Promise<{
    readonly removed: boolean
    readonly path: string
    readonly branchDeleted: boolean
    readonly branchDeleteSkippedReason?: string
  }> {
    const list = await this.listWorktrees(rawCwd)
    if (typeof options.worktreePath !== 'string' || !options.worktreePath.trim()) {
      throw new GitValidationError('INVALID_WORKTREE_PATH', 'worktreePath is required')
    }

    let targetPath = options.worktreePath.trim()
    if (existsSync(targetPath)) {
      targetPath = realpathSync(targetPath)
    }

    const registered = list.items.find((item) => item.path === targetPath)
    if (!registered) {
      throw new GitValidationError('UNKNOWN_WORKTREE', '目标路径不属于当前仓库已注册的隔离工作树', 403)
    }
    if (registered.isMain) {
      throw new GitValidationError('CANNOT_REMOVE_MAIN', '禁止移除主仓库目录', 403)
    }
    if (registered.locked) {
      throw new GitValidationError('WORKTREE_LOCKED', '该工作树已被锁定，请先解锁后再移除', 409)
    }

    if (registered.state === 'detached_unmerged' && !options.force) {
      throw new GitValidationError(
        'WORKTREE_DETACHED_UNMERGED',
        '该游离工作树包含尚未合入任何分支的独有提交，如需强制移除请显式确认强制操作。',
        409,
      )
    }

    if (existsSync(registered.path)) {
      const st = await this.readStatusInRepo(registered.path)
      if (!st.isClean && !options.force) {
        throw new GitValidationError(
          'WORKTREE_DIRTY',
          `该工作树仍有 ${st.totalChanged} 个未提交改动，如需强制移除请显式确认强制操作。`,
          409,
        )
      }
    }

    if (!existsSync(registered.path)) {
      await runGit(list.mainRepoRoot, ['worktree', 'prune'])
    } else {
      const args = options.force
        ? ['worktree', 'remove', '--force', registered.path]
        : ['worktree', 'remove', registered.path]
      await runGit(list.mainRepoRoot, args)
    }

    let branchDeleted = false
    let branchDeleteSkippedReason: string | undefined
    if (options.deleteBranch && registered.branch && registered.branch !== list.baseBranch) {
      // Strictly lowercase -d: never escalate to -D.
      const delRes = await runGit(list.mainRepoRoot, ['branch', '-d', registered.branch], { allowFailure: true })
      if (delRes.exitCode === 0) {
        branchDeleted = true
      } else {
        branchDeleteSkippedReason = delRes.stderr.trim() || '分支尚有未合入提交，已按安全策略保留'
      }
    }

    this.invalidateInspectCache(rawCwd, list.mainRepoRoot)
    this.invalidateWorktreeRootsCache()
    return {
      removed: true,
      path: registered.path,
      branchDeleted,
      ...(branchDeleteSkippedReason ? { branchDeleteSkippedReason } : {}),
    }
  }

  async abortOperation(rawCwd: string): Promise<{ readonly aborted: boolean; readonly previousKind: ConflictKind }> {
    const ctx = await this.requireRepoContext(rawCwd)
    const status = await this.readStatusInRepo(ctx.repoRoot)
    const conflictKind = this.detectConflictKind(
      ctx.gitDir,
      status.conflicts.map((c) => c.path),
    )

    if (existsSync(join(ctx.gitDir, 'rebase-merge')) || existsSync(join(ctx.gitDir, 'rebase-apply'))) {
      await this.execGit(ctx.repoRoot, ['rebase', '--abort'])
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return { aborted: true, previousKind: 'rebasing' }
    }
    if (existsSync(join(ctx.gitDir, 'MERGE_HEAD'))) {
      await this.execGit(ctx.repoRoot, ['merge', '--abort'])
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return { aborted: true, previousKind: 'merging' }
    }
    if (existsSync(join(ctx.gitDir, 'CHERRY_PICK_HEAD'))) {
      await this.execGit(ctx.repoRoot, ['cherry-pick', '--abort'])
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return { aborted: true, previousKind: 'cherry-picking' }
    }
    if (status.conflicts.length > 0) {
      // Cleanly restore index & worktree from `git merge --squash` conflict state.
      await this.execGit(ctx.repoRoot, ['reset', '--merge'])
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      return { aborted: true, previousKind: conflictKind }
    }
    return { aborted: false, previousKind: 'none' }
  }

  async mergeLocal(rawCwd: string, options: MergeLocalOptions): Promise<MergeLocalResult> {
    const ctx = await this.requireRepoContext(rawCwd)
    const sourceBranch = validateGitRefName(options.sourceBranch, 'sourceBranch')
    const targetBranch = validateGitRefName(options.targetBranch, 'targetBranch')
    const strategy: MergeStrategy = options.strategy ?? 'squash'
    if (strategy !== 'squash' && strategy !== 'ff-only' && strategy !== 'rebase-ff') {
      throw new GitValidationError('INVALID_STRATEGY', `unsupported merge strategy '${String(strategy)}'`)
    }
    if (sourceBranch === targetBranch) {
      throw new GitValidationError('SAME_BRANCH', '源分支与目标分支不能相同')
    }

    if (!(await this.hasLocalBranch(ctx.mainRepoRoot, sourceBranch))) {
      throw new GitValidationError('SOURCE_BRANCH_MISSING', `源分支 '${sourceBranch}' 不存在`, 404)
    }
    if (!(await this.hasLocalBranch(ctx.mainRepoRoot, targetBranch))) {
      throw new GitValidationError('TARGET_BRANCH_MISSING', `目标分支 '${targetBranch}' 不存在`, 404)
    }

    const wtList = await this.listWorktrees(ctx.mainRepoRoot)
    const sourceWt = wtList.items.find((w) => w.branch === sourceBranch)
    const targetWt = wtList.items.find((w) => w.branch === targetBranch)
      ?? wtList.items.find((w) => w.isMain)
      ?? { path: ctx.mainRepoRoot, branch: null, isMain: true }

    // 1. Optional pre-merge verification gate (runs inside source worktree or current cwd, zero shell)
    if (typeof options.gateCmd === 'string' && options.gateCmd.trim().length > 0) {
      const parsedGate = parseSafeGateCommand(options.gateCmd)
      const gateCwd = sourceWt && existsSync(sourceWt.path) ? sourceWt.path : ctx.repoRoot
      const gateRes = await runGateProcess(gateCwd, parsedGate.bin, parsedGate.args)
      if (gateRes.exitCode !== 0) {
        const combined = [gateRes.stdout.trim(), gateRes.stderr.trim()].filter(Boolean).join('\n')
        const outputTail = combined.length > 4000 ? combined.slice(combined.length - 4000) : combined
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch,
          stage: 'gate',
          code: 'GATE_FAILED',
          exitCode: gateRes.exitCode,
          outputTail,
          error: `合入前校验门禁执行失败（退出码 ${gateRes.exitCode}），已阻断本地合入。`,
        }
      }
    }

    // 2. Verify target worktree is clean before mutating it
    const targetStatus = await this.readStatusInRepo(targetWt.path)
    if (!targetStatus.isClean) {
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch,
        stage: 'preflight',
        code: 'TARGET_DIRTY',
        error: `目标工作区（${targetWt.path}）存在未提交改动，请先提交或清理后再合入。`,
      }
    }

    // Ensure target worktree is on targetBranch
    const targetCurRef = await runGit(targetWt.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true })
    if (targetCurRef.exitCode !== 0 || targetCurRef.stdout.trim() !== targetBranch) {
      await runGit(targetWt.path, ['checkout', targetBranch])
    }

    // 3. Execute selected strategy
    try {
    if (strategy === 'squash') {
      const mergeRes = await runGit(targetWt.path, ['merge', '--squash', sourceBranch], { allowFailure: true })
      if (mergeRes.exitCode !== 0) {
        const afterStatus = await this.readStatusInRepo(targetWt.path)
        if (afterStatus.conflicts.length > 0) {
          const conflictFiles = afterStatus.conflicts.map((c) => c.path)
          return {
            ok: false,
            strategy,
            sourceBranch,
            targetBranch,
            stage: 'merge',
            code: 'MERGE_CONFLICT',
            error: `压缩合入时在 ${conflictFiles.length} 个文件上发生冲突。`,
            conflict: {
              kind: 'merging',
              files: conflictFiles,
              cwd: targetWt.path,
              sourceBranch,
              targetBranch,
              aiPrompt: buildConflictAiPrompt({
                kind: 'merging',
                files: conflictFiles,
                sourceBranch,
                targetBranch,
                cwd: targetWt.path,
              }),
            },
          }
        }
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch,
          stage: 'merge',
          code: 'MERGE_FAILED',
          error: mergeRes.stderr.trim() || mergeRes.stdout.trim() || '压缩合入失败',
        }
      }

      const diffCached = await runGit(targetWt.path, ['diff', '--cached', '--quiet'], { allowFailure: true })
      if (diffCached.exitCode !== 0) {
        const msg = options.commitMessage?.trim()
          ? validateCommitMessage(options.commitMessage)
          : `squash: merge ${sourceBranch} into ${targetBranch}`
        await runGitWithStdin(targetWt.path, ['commit', '--file=-'], `${msg}\n`)
      }
    } else if (strategy === 'ff-only') {
      const ffRes = await runGit(targetWt.path, ['merge', '--ff-only', sourceBranch], { allowFailure: true })
      if (ffRes.exitCode !== 0) {
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch,
          stage: 'merge',
          code: 'FF_ONLY_FAILED',
          error: ffRes.stderr.trim() || '目标分支已有新提交，无法快进合入，请改用压缩合入或变基合入。',
        }
      }
    } else {
      // rebase-ff: rebase sourceBranch onto targetBranch, then ff-only into targetBranch
      const rebaseCwd = sourceWt && existsSync(sourceWt.path) ? sourceWt.path : targetWt.path
      const tempCheckoutInTarget = rebaseCwd === targetWt.path
      if (!tempCheckoutInTarget) {
        const srcStatus = await this.readStatusInRepo(rebaseCwd)
        if (!srcStatus.isClean) {
          return {
            ok: false,
            strategy,
            sourceBranch,
            targetBranch,
            stage: 'preflight',
            code: 'SOURCE_DIRTY',
            error: `源工作区（${rebaseCwd}）存在未提交改动，请先提交后再执行变基合入。`,
          }
        }
      } else {
        await runGit(targetWt.path, ['checkout', sourceBranch])
      }

      const rbRes = await runGit(rebaseCwd, ['rebase', targetBranch], { allowFailure: true })
      if (rbRes.exitCode !== 0) {
        const rbStatus = await this.readStatusInRepo(rebaseCwd)
        const conflictFiles = rbStatus.conflicts.map((c) => c.path)
        if (conflictFiles.length > 0) {
          return {
            ok: false,
            strategy,
            sourceBranch,
            targetBranch,
            stage: 'rebase',
            code: 'REBASE_CONFLICT',
            error: `变基合入时在 ${conflictFiles.length} 个文件上发生冲突。`,
            conflict: {
              kind: 'rebasing',
              files: conflictFiles,
              cwd: rebaseCwd,
              sourceBranch,
              targetBranch,
              aiPrompt: buildConflictAiPrompt({
                kind: 'rebasing',
                files: conflictFiles,
                sourceBranch,
                targetBranch,
                cwd: rebaseCwd,
              }),
            },
          }
        }
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch,
          stage: 'rebase',
          code: 'REBASE_FAILED',
          error: rbRes.stderr.trim() || rbRes.stdout.trim() || '变基操作失败',
        }
      }

      if (tempCheckoutInTarget) {
        await runGit(targetWt.path, ['checkout', targetBranch])
      }
      const ffAfterRb = await runGit(targetWt.path, ['merge', '--ff-only', sourceBranch], { allowFailure: true })
      if (ffAfterRb.exitCode !== 0) {
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch,
          stage: 'merge',
          code: 'FF_AFTER_REBASE_FAILED',
          error: ffAfterRb.stderr.trim() || '变基后快进合入失败',
        }
      }
    }

    const headShaRes = await runGit(targetWt.path, ['rev-parse', '--short', 'HEAD'], { allowFailure: true })
    const commitSha = headShaRes.exitCode === 0 ? headShaRes.stdout.trim() : undefined

    // 4. Optional post-merge safe cleanup: non-force worktree remove + strict lowercase `git branch -d`
    let worktreeRemoved = false
    let branchDeleted = false
    let branchDeleteSkippedReason: string | undefined

    if (options.cleanupAfterMerge) {
      if (sourceWt && !sourceWt.isMain && sourceWt.path !== targetWt.path && existsSync(sourceWt.path)) {
        const srcAfter = await this.readStatusInRepo(sourceWt.path)
        if (srcAfter.isClean) {
          const rmWt = await runGit(ctx.mainRepoRoot, ['worktree', 'remove', sourceWt.path], { allowFailure: true })
          worktreeRemoved = rmWt.exitCode === 0
        }
      }

      // STRICT: lowercase `-d` ONLY! Never `-D`, so unmerged commits can never be lost.
      const delBranch = await runGit(ctx.mainRepoRoot, ['branch', '-d', sourceBranch], { allowFailure: true })
      if (delBranch.exitCode === 0) {
        branchDeleted = true
      } else {
        branchDeleteSkippedReason = delBranch.stderr.trim()
          || '按安全策略（git branch -d）保留了分支，未强制删除。'
      }
    }

    return {
      ok: true,
      strategy,
      sourceBranch,
      targetBranch,
      stage: 'done',
      ...(commitSha ? { commitSha } : {}),
      worktreeRemoved,
      branchDeleted,
      ...(branchDeleteSkippedReason ? { branchDeleteSkippedReason } : {}),
    }
    } finally {
      this.invalidateInspectCache(ctx.cwd, ctx.mainRepoRoot)
      this.invalidateWorktreeRootsCache()
    }
  }

  async getPrStatus(rawCwd: string): Promise<PrStatusResult> {
    const info = await this.inspect(rawCwd)
    if (!info.isGitRepo || info.remoteType !== 'github' || !info.repoRoot) {
      return { available: false, remoteType: info.remoteType, pr: null }
    }
    const ghAvailable = await this.probeGhAvailable()
    if (!ghAvailable) {
      return { available: false, remoteType: info.remoteType, pr: null }
    }
    try {
      const { stdout } = await execFileAsync(
        'gh',
        ['pr', 'view', '--json', 'number,title,url,state,isDraft,mergeable,headRefName,baseRefName'],
        {
          cwd: info.repoRoot,
          env: gitEnv(),
          timeout: 10_000,
          maxBuffer: 512 * 1024,
          encoding: 'utf8',
        },
      )
      const parsed = JSON.parse(stdout) as Partial<PrStatusInfo>
      if (typeof parsed.number === 'number' && typeof parsed.url === 'string') {
        return {
          available: true,
          remoteType: 'github',
          pr: {
            number: parsed.number,
            title: String(parsed.title ?? ''),
            url: parsed.url,
            state: String(parsed.state ?? 'OPEN'),
            isDraft: Boolean(parsed.isDraft),
            ...(typeof parsed.mergeable === 'string' ? { mergeable: parsed.mergeable } : {}),
            ...(typeof parsed.headRefName === 'string' ? { headRefName: parsed.headRefName } : {}),
            ...(typeof parsed.baseRefName === 'string' ? { baseRefName: parsed.baseRefName } : {}),
          },
        }
      }
      return { available: true, remoteType: 'github', pr: null }
    } catch {
      return { available: true, remoteType: 'github', pr: null }
    }
  }

  async createPr(
    rawCwd: string,
    options: { readonly title: string; readonly body?: string; readonly baseBranch?: string; readonly draft?: boolean },
  ): Promise<{ readonly url: string }> {
    const info = await this.inspect(rawCwd)
    const ghAvailable = info.isGitRepo && info.remoteType === 'github' ? await this.probeGhAvailable() : false
    if (!info.isGitRepo || !info.repoRoot || info.remoteType !== 'github' || !ghAvailable) {
      throw new GitValidationError('GH_UNAVAILABLE', '当前仓库未连接 GitHub 远端或本机未安装 gh CLI', 400)
    }
    const title = validateCommitMessage(options.title).split(/\r?\n/)[0] ?? ''
    if (!title) {
      throw new GitValidationError('INVALID_PR_TITLE', 'PR 标题不能为空')
    }
    const body = typeof options.body === 'string' ? options.body.slice(0, 32 * 1024) : ''
    const baseBranch = options.baseBranch
      ? validateGitRefName(options.baseBranch, 'baseBranch')
      : (info.baseBranch ?? 'main')

    const args = ['pr', 'create', '--title', title, '--body', body, '--base', baseBranch]
    if (options.draft) args.push('--draft')

    try {
      const { stdout } = await execFileAsync('gh', args, {
        cwd: info.repoRoot,
        env: gitEnv(),
        timeout: 25_000,
        maxBuffer: 512 * 1024,
        encoding: 'utf8',
      })
      return { url: stdout.trim() }
    } catch (err) {
      const e = err as { stderr?: string; message?: string }
      throw new GitValidationError('PR_CREATE_FAILED', e.stderr?.trim() || e.message || '创建 PR 失败', 400)
    }
  }
}

export function createGitWorkbenchService(options: GitWorkbenchServiceOptions = {}): GitWorkbenchService {
  return new GitWorkbenchService(options)
}

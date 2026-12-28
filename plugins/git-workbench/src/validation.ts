/**
 * Fail-closed argument, ref, path containment, and gate command validators
 * for `@dsh-sora/dsh-git-workbench`.
 *
 * Security invariants:
 * - Zero shell execution: every external command runs via `execFile` / `spawn(..., { shell: false })`.
 * - Reject leading `-`, `..`, NUL, control characters, and option-injection patterns on all refs/paths.
 * - Enforce `fs.realpathSync` boundary containment against target repo roots and worktree trees.
 * - Strictly tokenize `gateCmd` without shell metacharacters and allowlist safe build/test executables.
 *
 * @module @dsh-sora/dsh-git-workbench/validation
 */

import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'

export const MAX_REF_LENGTH = 200
export const MAX_REL_PATH_LENGTH = 1024
export const MAX_CWD_LENGTH = 2048
export const MAX_COMMIT_MESSAGE_BYTES = 16 * 1024
export const MAX_GATE_CMD_LENGTH = 512

export class GitValidationError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number = 400) {
    super(message)
    this.name = 'GitValidationError'
    this.code = code
    this.status = status
  }
}

export function hasControlOrNul(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function hasNul(raw: string): boolean {
  return raw.includes('\u0000')
}

/**
 * Validate a Git branch / ref name against option injection and illegal ref chars.
 */
export function validateGitRefName(raw: unknown, fieldName: string = 'branch'): string {
  if (typeof raw !== 'string') {
    throw new GitValidationError('INVALID_REF', `${fieldName} must be a string`)
  }
  const ref = raw.trim()
  if (!ref || ref.length > MAX_REF_LENGTH) {
    throw new GitValidationError('INVALID_REF', `${fieldName} is empty or too long`)
  }
  if (hasControlOrNul(ref)) {
    throw new GitValidationError('INVALID_REF', `${fieldName} contains illegal control characters`)
  }
  if (ref.startsWith('-')) {
    throw new GitValidationError('OPTION_INJECTION', `${fieldName} must not start with '-'`)
  }
  if (ref === '@' || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock')) {
    throw new GitValidationError('INVALID_REF', `${fieldName} has invalid prefix or suffix`)
  }
  if (
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    ref.includes('\\') ||
    /[\s~^:?*[\]]/.test(ref)
  ) {
    throw new GitValidationError('INVALID_REF', `${fieldName} contains disallowed Git ref characters`)
  }
  for (const part of ref.split('/')) {
    if (!part || part === '.' || part === '..' || part.startsWith('.') || part.endsWith('.lock')) {
      throw new GitValidationError('INVALID_REF', `${fieldName} contains an invalid path segment`)
    }
  }
  return ref
}

/**
 * Validate a repository-relative file path against option injection and path traversal.
 */
export function validateRepoRelativePath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new GitValidationError('INVALID_PATH', 'file path must be a string')
  }
  if (!raw || raw.length > MAX_REL_PATH_LENGTH) {
    throw new GitValidationError('INVALID_PATH', 'file path is empty or too long')
  }
  if (hasControlOrNul(raw)) {
    throw new GitValidationError('INVALID_PATH', 'file path contains control characters')
  }
  if (raw.startsWith('-')) {
    throw new GitValidationError('OPTION_INJECTION', "file path must not start with '-'")
  }
  if (raw.includes('\\') || isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new GitValidationError('PATH_TRAVERSAL', 'file path must be repository-relative POSIX path')
  }
  const parts = raw.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new GitValidationError('PATH_TRAVERSAL', 'file path contains traversal or empty segment')
    }
  }
  if (parts[0] === '.git') {
    throw new GitValidationError('FORBIDDEN_PATH', 'direct access to .git metadata is forbidden')
  }
  return raw
}

/**
 * Validate a working directory argument and return its realpath.
 */
export function validateExistingDirectory(raw: unknown, fieldName: string = 'cwd'): string {
  if (typeof raw !== 'string') {
    throw new GitValidationError('INVALID_CWD', `${fieldName} must be a string`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_CWD_LENGTH) {
    throw new GitValidationError('INVALID_CWD', `${fieldName} is empty or too long`)
  }
  if (hasControlOrNul(trimmed)) {
    throw new GitValidationError('INVALID_CWD', `${fieldName} contains control characters`)
  }
  if (!isAbsolute(trimmed)) {
    throw new GitValidationError('INVALID_CWD', `${fieldName} must be an absolute path`)
  }
  try {
    return realpathSync(trimmed)
  } catch {
    throw new GitValidationError('INVALID_CWD', `${fieldName} does not exist or is not accessible`)
  }
}

/**
 * Returns true if `realCandidate` is equal to or strictly inside `realRoot`.
 */
export function isPathInsideRoot(realCandidate: string, realRoot: string): boolean {
  const normRoot = normalize(realRoot)
  const normCand = normalize(realCandidate)
  if (normCand === normRoot) return true
  const rel = relative(normRoot, normCand)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    return false
  }
  return true
}

/**
 * Verify a candidate path (existing or to-be-created) stays strictly inside at least one
 * of the `allowedRoots` after resolving symlinks via `fs.realpathSync`.
 */
export function assertPathContainedInRoots(
  candidatePath: string,
  allowedRoots: readonly string[],
  allowMissingLeaf: boolean = false,
): string {
  const realRoots = allowedRoots
    .map((r) => {
      try {
        return realpathSync(r)
      } catch {
        return null
      }
    })
    .filter((r): r is string => r !== null)

  if (realRoots.length === 0) {
    throw new GitValidationError('PATH_CONTAINMENT', 'no accessible repository root boundary')
  }

  let resolvedCandidate: string
  if (existsSync(candidatePath)) {
    resolvedCandidate = realpathSync(candidatePath)
  } else if (allowMissingLeaf) {
    // Walk up until an existing ancestor is found, resolve its realpath, and re-append tail segments.
    const abs = resolve(candidatePath)
    const tail: string[] = []
    let cursor = abs
    while (!existsSync(cursor)) {
      const parent = dirname(cursor)
      if (parent === cursor) break
      const base = cursor.slice(parent.length).replace(/^[/\\]+/, '')
      if (base === '..' || base === '.') {
        throw new GitValidationError('PATH_TRAVERSAL', 'candidate path contains traversal')
      }
      tail.unshift(base)
      cursor = parent
    }
    if (!existsSync(cursor)) {
      throw new GitValidationError('PATH_CONTAINMENT', 'candidate path ancestor does not exist')
    }
    const realAncestor = realpathSync(cursor)
    resolvedCandidate = resolve(realAncestor, ...tail)
  } else {
    throw new GitValidationError('PATH_NOT_FOUND', 'target path does not exist')
  }

  const contained = realRoots.some((root) => isPathInsideRoot(resolvedCandidate, root))
  if (!contained) {
    throw new GitValidationError('PATH_OUTSIDE_REPO', 'target path escapes repository or worktree boundary', 403)
  }
  return resolvedCandidate
}

/**
 * Build a safe filesystem directory slug from a Git branch name for `.agents/worktrees/<slug>`.
 */
export function buildWorktreeSlug(branch: string): string {
  const valid = validateGitRefName(branch, 'branch')
  const slug = valid
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '-')
    .slice(0, 64)
  if (!slug || slug === '.' || slug === '..') {
    throw new GitValidationError('INVALID_WORKTREE_SLUG', 'unable to derive safe worktree directory name from branch')
  }
  return slug
}

/**
 * Allowlisted build/test executables for optional local merge gate verification.
 * Executed directly with `shell: false` (never via `/bin/sh` or `cmd.exe`).
 */
export const ALLOWED_GATE_COMMANDS: ReadonlySet<string> = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'node',
  'go',
  'cargo',
  'pytest',
  'python',
  'python3',
  'mvn',
  'gradle',
  'make',
  'dotnet',
  'just',
  'tsc',
  'vitest',
  'jest',
  'eslint',
  'ruff',
])

const FORBIDDEN_SHELL_META_RE = /[;|&$><`\r\n\u0000(){}*?~!#]/

export interface ParsedGateCommand {
  readonly bin: string
  readonly args: readonly string[]
  readonly raw: string
}

/**
 * Tokenize and validate a `gateCmd` string without invoking a shell.
 * Rejects any shell metacharacter, inline eval flags (`-e`/`--eval`/`-c`),
 * path separators in executable name, or non-allowlisted binaries.
 */
export function parseSafeGateCommand(raw: unknown): ParsedGateCommand {
  if (typeof raw !== 'string') {
    throw new GitValidationError('INVALID_GATE_CMD', 'gateCmd must be a string')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_GATE_CMD_LENGTH) {
    throw new GitValidationError('INVALID_GATE_CMD', 'gateCmd is empty or exceeds maximum length')
  }
  if (FORBIDDEN_SHELL_META_RE.test(trimmed) || hasControlOrNul(trimmed)) {
    throw new GitValidationError(
      'UNSAFE_GATE_CMD',
      'gateCmd must not contain shell metacharacters (;|&$><`(){} etc.) or control characters',
    )
  }

  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '\\') {
      throw new GitValidationError('UNSAFE_GATE_CMD', 'backslash escapes are not permitted in gateCmd')
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote !== null) {
    throw new GitValidationError('INVALID_GATE_CMD', 'unterminated quote in gateCmd')
  }
  if (current.length > 0) {
    tokens.push(current)
  }
  if (tokens.length === 0) {
    throw new GitValidationError('INVALID_GATE_CMD', 'gateCmd is empty')
  }

  const bin = tokens[0]
  if (bin.includes('/') || bin.includes('\\') || !ALLOWED_GATE_COMMANDS.has(bin)) {
    throw new GitValidationError(
      'UNSAFE_GATE_CMD',
      `gateCmd executable '${bin}' is not in the safe build/test allowlist`,
    )
  }

  const args = tokens.slice(1)
  // Block direct inline-code evaluation flags on interpreters (`node -e`, `python3 -c`, etc.)
  if (bin === 'node' || bin === 'python' || bin === 'python3' || bin === 'bun') {
    for (const arg of args) {
      if (
        arg === '-e' ||
        arg === '--eval' ||
        arg === '-p' ||
        arg === '--print' ||
        arg === '-c' ||
        arg.startsWith('--eval=')
      ) {
        throw new GitValidationError(
          'UNSAFE_GATE_CMD',
          `inline code execution flag '${arg}' is not permitted in gateCmd`,
        )
      }
    }
  }

  return { bin, args, raw: trimmed }
}

export function validateCommitMessage(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new GitValidationError('INVALID_MESSAGE', 'commit message must be a string')
  }
  if (hasNul(raw)) {
    throw new GitValidationError('INVALID_MESSAGE', 'commit message must not contain NUL bytes')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new GitValidationError('EMPTY_MESSAGE', 'commit message cannot be empty')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) {
    throw new GitValidationError('MESSAGE_TOO_LARGE', 'commit message exceeds 16 KiB limit')
  }
  return trimmed
}

/**
 * Fail-closed argument, ref, path containment, and strict per-binary gate
 * command validators for `@dsh-sora/dsh-git-workbench`.
 *
 * Security invariants:
 * - Zero shell execution: every external command runs via `execFile` / `spawn(..., { shell: false })`.
 * - Reject leading `-`, leading `:` (Git magic pathspecs), `..`, NUL, control characters,
 *   and option-injection patterns on all refs/paths.
 * - Enforce `fs.realpathSync` boundary containment against target repo roots and worktree trees.
 * - Strictly validate `gateCmd` per binary, per subcommand, and per argument — blocking
 *   arbitrary command forwarders (`npm exec`, `npx`, `pnpm exec`, `yarn dlx`, `go test -exec`)
 *   and concatenated inline-eval flags (`python3 -c"..."`, `node -e"..."`).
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
 * Validate a repository-relative file path against option injection, Git magic
 * pathspecs (`:` prefix such as `:(top)**`), and path traversal.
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
  if (raw.startsWith(':')) {
    throw new GitValidationError('MAGIC_PATHSPEC', "file path must not start with ':' (Git magic pathspec is forbidden)")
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
 * Strictly allowlisted build/test executables for optional local merge gate verification.
 * Arbitrary command forwarders (`npx`, `sh`, `bash`, etc.) are explicitly excluded.
 */
export const ALLOWED_GATE_COMMANDS: ReadonlySet<string> = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'node',
  'go',
  'cargo',
  'pytest',
  'python',
  'python3',
  'mvn',
  'gradle',
  'dotnet',
  'tsc',
  'vitest',
  'jest',
  'eslint',
  'ruff',
])

const FORBIDDEN_SHELL_META_RE = /[;|&$><`\r\n\u0000(){}*?~!#]/
const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/
const SAFE_RELATIVE_ARG_RE = /^[A-Za-z0-9._/@:+-]+$/
const SAFE_GO_PKG_ARG_RE = /^[A-Za-z0-9._/@+-]+$/
const SAFE_FILTER_VALUE_RE = /^[A-Za-z0-9._/:@ -]{1,128}$/

/**
 * Cross-tool denylist of long flags that can load arbitrary JS/native modules,
 * execute code inline, spawn external commands, or swap runner config files.
 * Short flags (`-c`, `-e`, `-p`, `-r`) and concatenated short forms (`-r./x`,
 * `-c"..."`) are scoped per binary inside `isForbiddenModuleOrExecArg` so
 * legitimate single-dash multi-letter flags such as `go test -run` / `-race` /
 * `-count` / `-cover` / `-p` are never falsely rejected.
 */
const FORBIDDEN_MODULE_OR_EXEC_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-global-setup',
  '--preload',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--inspect-port',
  '--eval',
  '--print',
  '--env-file',
  '--env-file-if-exists',
  '--config',
  '--setupfiles',
  '--setupfilesafterenv',
  '--globalsetup',
  '--globalteardown',
  '--reporter',
  '--reporters',
  '--plugin',
  '--plugins',
  '--rulesdir',
  '-exec',
  '--exec',
  '-toolexec',
  '--toolexec',
  '--script-shell',
  '--shell',
  '--prefix',
  '--cwd',
  '--dir',
  '--userconfig',
  '--globalconfig',
])

const JS_PKG_MANAGER_BINS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const JS_RUNNER_BINS: ReadonlySet<string> = new Set(['vitest', 'jest', 'eslint'])

function isForbiddenModuleOrExecArg(bin: string, arg: string): boolean {
  if (!arg.startsWith('-')) return false
  const eqIdx = arg.indexOf('=')
  const rawFlag = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).toLowerCase()
  if (FORBIDDEN_MODULE_OR_EXEC_LONG_FLAGS.has(rawFlag)) return true
  if (rawFlag.startsWith('--inspect')) return true
  if (rawFlag.startsWith('--env-file')) return true
  if (rawFlag.startsWith('--setupfiles')) return true
  if (rawFlag.startsWith('--test-reporter')) return true

  // Scope short flags & concatenated short flags strictly per executable so
  // Go's single-dash flags (-run, -race, -count, -cover, -p) and tsc/cargo/unittest `-p`
  // are preserved while inline-eval / module-preload / config-swap bypasses stay blocked.
  if (bin === 'python' || bin === 'python3') {
    if (rawFlag === '-c' || /^-c.+/.test(arg)) return true
    return false
  }
  if (bin === 'pytest') {
    if (rawFlag === '-c' || /^-c.+/.test(arg)) return true
    return false
  }
  if (bin === 'node') {
    if (rawFlag === '-r' || rawFlag === '-e' || rawFlag === '-p' || rawFlag === '--run') return true
    if (/^-[epr].+/.test(arg)) return true
    return false
  }
  if (JS_PKG_MANAGER_BINS.has(bin) || JS_RUNNER_BINS.has(bin)) {
    if (rawFlag === '-r' || rawFlag === '-e' || rawFlag === '-p' || rawFlag === '-c') return true
    if (/^-[eprc].+/.test(arg)) return true
    return false
  }
  return false
}

function isSafeRelativeArg(arg: string): boolean {
  if (!arg || arg.startsWith('-') || arg.startsWith('/') || arg.includes('\\') || /^[A-Za-z]:/.test(arg)) {
    return false
  }
  if (arg === '..' || arg.startsWith('../') || arg.includes('/../') || arg.endsWith('/..')) {
    return false
  }
  return SAFE_RELATIVE_ARG_RE.test(arg)
}

function rejectUnsafeGate(reason: string): never {
  throw new GitValidationError('UNSAFE_GATE_CMD', reason)
}

function validateGoGateArgs(args: readonly string[]): void {
  const sub = args[0]
  if (sub !== 'test' && sub !== 'vet' && sub !== 'build') {
    rejectUnsafeGate("go gateCmd only allows 'go test', 'go vet', or 'go build'")
  }
  const allowedNoValFlags = new Set(['-v', '-race', '-short', '-json', '-failfast', '-cover', '-a', '-n'])
  const allowedValFlags = new Set([
    '-run',
    '-skip',
    '-count',
    '-timeout',
    '-p',
    '-parallel',
    '-tags',
    '-bench',
    '-benchtime',
    '-cpu',
    '-covermode',
    '-coverpkg',
  ])

  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('-')) {
      const eqIdx = a.indexOf('=')
      const flagName = eqIdx >= 0 ? a.slice(0, eqIdx) : a
      // Normalize `--flag` to `-flag` for explicit blocklist + allowlist checks
      const normFlag = flagName.startsWith('--') ? flagName.slice(1) : flagName
      if (
        normFlag === '-exec' ||
        normFlag === '-toolexec' ||
        normFlag === '-overlay' ||
        normFlag === '-modfile' ||
        normFlag === '-o' ||
        normFlag === '-C'
      ) {
        rejectUnsafeGate(`go flag '${flagName}' is forbidden in gateCmd`)
      }
      if (allowedNoValFlags.has(normFlag) && eqIdx < 0) {
        continue
      }
      if (allowedValFlags.has(normFlag)) {
        if (eqIdx >= 0) {
          const val = a.slice(eqIdx + 1)
          if (!val || val.startsWith('-')) rejectUnsafeGate(`invalid value for go flag '${flagName}'`)
          continue
        }
        const next = args[i + 1]
        if (!next || next.startsWith('-')) {
          rejectUnsafeGate(`missing value for go flag '${flagName}'`)
        }
        i += 1
        continue
      }
      rejectUnsafeGate(`go flag '${flagName}' is not in the gateCmd allowlist`)
    }
    if (!SAFE_GO_PKG_ARG_RE.test(a) || a.startsWith('/') || a.includes('..') && a !== './...' && !a.endsWith('/...')) {
      rejectUnsafeGate(`disallowed go package argument '${a}'`)
    }
  }
}

function validateNodePkgManagerGateArgs(bin: 'npm' | 'pnpm' | 'yarn' | 'bun', args: readonly string[]): void {
  const sub = args[0]
  if (!sub) rejectUnsafeGate(`${bin} gateCmd requires a subcommand`)

  const directAllowed = bin === 'npm'
    ? new Set(['test'])
    : bin === 'bun'
      ? new Set(['test'])
      : new Set(['test', 'typecheck', 'lint', 'build'])

  let idx = 1
  if (sub === 'run') {
    const scriptName = args[1]
    if (!scriptName || !SAFE_SCRIPT_NAME_RE.test(scriptName)) {
      rejectUnsafeGate(`${bin} run requires a safe script name`)
    }
    idx = 2
  } else if (!directAllowed.has(sub)) {
    rejectUnsafeGate(`${bin} subcommand '${sub}' is not permitted in gateCmd (exec/dlx/create/install are forbidden)`)
  }

  const allowedPkgFlags = new Set(['--silent', '-s', '--if-present', '--quiet', '-q'])
  const allowedPassthroughBool = new Set([
    '--bail',
    '-b',
    '--verbose',
    '-v',
    '--silent',
    '--quiet',
    '-q',
    '--ci',
    '--run',
    '--runInBand',
    '--passWithNoTests',
    '--watch=false',
    '--no-watch',
    '--test-only',
    '--test-force-exit',
    '--failfast',
    '--noEmit',
  ])
  const allowedPassthroughVal = new Set([
    '-t',
    '--grep',
    '--test-name-pattern',
    '--test-skip-pattern',
    '--test-concurrency',
    '--test-timeout',
    '--test-shard',
    '--maxWorkers',
  ])

  let afterDoubleDash = false
  for (let i = idx; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      afterDoubleDash = true
      continue
    }
    if (isForbiddenModuleOrExecArg(bin, a)) {
      rejectUnsafeGate(`disallowed module-loader or execution flag '${a}' in ${bin} gateCmd`)
    }

    if (!afterDoubleDash) {
      if (a.startsWith('-')) {
        if (allowedPkgFlags.has(a)) continue
        if (/^(?:--workspace|-w)=[A-Za-z0-9@._/-]+$/.test(a) && !a.includes('..')) continue
        rejectUnsafeGate(`disallowed ${bin} flag '${a}' in gateCmd`)
      }
      if (!isSafeRelativeArg(a)) {
        rejectUnsafeGate(`disallowed ${bin} argument '${a}' in gateCmd`)
      }
      continue
    }

    // Strict allowlist for passthrough args after `--`
    if (a.startsWith('-')) {
      if (allowedPassthroughBool.has(a)) continue
      const eqIdx = a.indexOf('=')
      if (eqIdx >= 0) {
        const flagName = a.slice(0, eqIdx)
        const val = a.slice(eqIdx + 1)
        if (allowedPassthroughVal.has(flagName) && SAFE_FILTER_VALUE_RE.test(val) && !val.includes('..')) {
          continue
        }
        rejectUnsafeGate(`disallowed passthrough flag '${a}' after '--' in ${bin} gateCmd`)
      }
      if (allowedPassthroughVal.has(a)) {
        const next = args[i + 1]
        if (!next || next.startsWith('-') || !SAFE_FILTER_VALUE_RE.test(next) || next.includes('..')) {
          rejectUnsafeGate(`invalid value for passthrough flag '${a}' in ${bin} gateCmd`)
        }
        i += 1
        continue
      }
      rejectUnsafeGate(`disallowed passthrough flag '${a}' after '--' in ${bin} gateCmd`)
    }
    if (!isSafeRelativeArg(a)) {
      rejectUnsafeGate(`disallowed passthrough argument '${a}' after '--' in ${bin} gateCmd`)
    }
  }
}

function validateNodeGateArgs(args: readonly string[]): void {
  if (args.length === 0) {
    rejectUnsafeGate("node gateCmd requires '--test' or '--version'")
  }
  if (args.length === 1 && args[0] === '--version') {
    return
  }
  if (args[0] !== '--test') {
    rejectUnsafeGate("node gateCmd only allows 'node --test ...' (inline eval/preload/script execution is forbidden)")
  }
  // Strictly exclude `--test-reporter` / `--test-global-setup` (which load arbitrary JS modules)
  const allowedEqPrefixes = [
    '--test-concurrency=',
    '--test-name-pattern=',
    '--test-skip-pattern=',
    '--test-timeout=',
    '--test-shard=',
  ]
  const allowedBoolFlags = new Set(['--test-only', '--test-force-exit'])

  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (isForbiddenModuleOrExecArg('node', a)) {
      rejectUnsafeGate(`node module-loader or execution flag '${a}' is forbidden in gateCmd`)
    }
    if (a.startsWith('-')) {
      if (allowedBoolFlags.has(a)) continue
      if (
        allowedEqPrefixes.some((p) => {
          if (!a.startsWith(p)) return false
          const val = a.slice(p.length)
          return val.length > 0 && SAFE_FILTER_VALUE_RE.test(val) && !val.includes('..')
        })
      ) {
        continue
      }
      rejectUnsafeGate(`node flag '${a}' is not permitted in gateCmd`)
    }
    if (!isSafeRelativeArg(a)) {
      rejectUnsafeGate(`disallowed node test target '${a}'`)
    }
  }
}

function validatePythonGateArgs(args: readonly string[]): void {
  // Strictly allow ONLY `python(3) -m unittest ...` or `python(3) -m pytest ...`.
  // Any `-c`, `-c"..."`, `-ic...`, or direct script execution is impossible by construction.
  if (args.length < 2 || args[0] !== '-m' || (args[1] !== 'unittest' && args[1] !== 'pytest')) {
    rejectUnsafeGate("python gateCmd only allows 'python3 -m unittest ...' or 'python3 -m pytest ...'")
  }
  if (args[1] === 'pytest') {
    validatePytestArgs(args.slice(2))
    return
  }
  // unittest arguments
  const allowedNoVal = new Set(['discover', '-v', '--verbose', '-q', '--quiet', '-f', '--failfast', '-b', '--buffer'])
  const allowedVal = new Set(['-s', '--start-directory', '-p', '--pattern', '-t', '--top-level-directory', '-k'])
  for (let i = 2; i < args.length; i++) {
    const a = args[i]
    if (allowedNoVal.has(a)) continue
    if (allowedVal.has(a)) {
      const next = args[i + 1]
      if (!next || next.startsWith('-') || next.includes('..') || next.startsWith('/') || next.includes('\\')) {
        rejectUnsafeGate(`invalid value for unittest flag '${a}'`)
      }
      i += 1
      continue
    }
    if (a.startsWith('-')) {
      rejectUnsafeGate(`unittest flag '${a}' is not permitted in gateCmd`)
    }
    if (!isSafeRelativeArg(a)) {
      rejectUnsafeGate(`disallowed unittest target '${a}'`)
    }
  }
}

function validatePytestArgs(args: readonly string[]): void {
  const allowedBool = new Set(['-q', '-v', '-vv', '-x', '-s', '--quiet', '--verbose', '--exitfirst', '--lf', '--ff'])
  const allowedVal = new Set(['-k', '-m', '--maxfail', '--tb'])
  const allowedEq = ['--maxfail=', '--tb=']
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('-')) {
      if (allowedBool.has(a)) continue
      if (allowedEq.some((p) => a.startsWith(p) && a.length > p.length)) continue
      if (allowedVal.has(a)) {
        const next = args[i + 1]
        if (!next || next.startsWith('-')) rejectUnsafeGate(`missing value for pytest flag '${a}'`)
        i += 1
        continue
      }
      rejectUnsafeGate(`pytest flag '${a}' is not permitted in gateCmd`)
    }
    if (!isSafeRelativeArg(a)) {
      rejectUnsafeGate(`disallowed pytest path '${a}'`)
    }
  }
}

function validateCargoGateArgs(args: readonly string[]): void {
  const sub = args[0]
  if (sub !== 'test' && sub !== 'check' && sub !== 'clippy' && sub !== 'build') {
    rejectUnsafeGate("cargo gateCmd only allows 'cargo test', 'cargo check', 'cargo clippy', or 'cargo build'")
  }
  const allowedBool = new Set(['--workspace', '--all-targets', '--lib', '--bins', '--tests', '--release', '--locked', '--offline', '--quiet', '-q'])
  const allowedVal = new Set(['-p', '--package', '--bin', '--test', '--features'])
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a === '--') continue
    if (a.startsWith('-')) {
      if (allowedBool.has(a)) continue
      if (allowedVal.has(a)) {
        const next = args[i + 1]
        if (!next || next.startsWith('-')) rejectUnsafeGate(`missing value for cargo flag '${a}'`)
        i += 1
        continue
      }
      rejectUnsafeGate(`cargo flag '${a}' is not permitted in gateCmd`)
    }
    if (!isSafeRelativeArg(a)) {
      rejectUnsafeGate(`disallowed cargo argument '${a}'`)
    }
  }
}

function validateSimpleToolGateArgs(bin: string, args: readonly string[]): void {
  if (bin === 'mvn') {
    const allowedGoals = new Set(['test', 'verify', 'compile', 'test-compile', 'checkstyle:check'])
    if (args.length === 0 || !allowedGoals.has(args[0])) {
      rejectUnsafeGate("mvn gateCmd only allows 'test', 'verify', 'compile', or 'test-compile'")
    }
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (allowedGoals.has(a) || a === '-q' || a === '-B' || a === '-o' || a === '--batch-mode' || a === '--offline') {
        continue
      }
      rejectUnsafeGate(`mvn argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'gradle') {
    const allowedTasks = new Set(['test', 'check', 'build', 'compileJava', 'compileKotlin'])
    if (args.length === 0 || !allowedTasks.has(args[0])) {
      rejectUnsafeGate("gradle gateCmd only allows 'test', 'check', or 'build'")
    }
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (allowedTasks.has(a) || a === '--offline' || a === '--no-daemon' || a === '--quiet' || a === '-q') {
        continue
      }
      rejectUnsafeGate(`gradle argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'dotnet') {
    if (args[0] !== 'test' && args[0] !== 'build') {
      rejectUnsafeGate("dotnet gateCmd only allows 'dotnet test' or 'dotnet build'")
    }
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === '--no-restore' || a === '--no-build' || a === '-q' || a === '--nologo' || isSafeRelativeArg(a)) {
        continue
      }
      rejectUnsafeGate(`dotnet argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'tsc') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '--noEmit' || a === '--pretty' || a === '--strict') continue
      if (a === '-p' || a === '--project') {
        const next = args[i + 1]
        if (!next || !isSafeRelativeArg(next)) rejectUnsafeGate('invalid tsc project path')
        i += 1
        continue
      }
      rejectUnsafeGate(`tsc argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'vitest' || bin === 'jest') {
    const allowedBool = new Set(['run', '--run', '--runInBand', '--ci', '--silent', '--passWithNoTests', '--bail'])
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (allowedBool.has(a) || isSafeRelativeArg(a)) continue
      rejectUnsafeGate(`${bin} argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'eslint') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '--quiet' || a === '--max-warnings=0' || a === '--no-warn-ignored' || isSafeRelativeArg(a)) {
        continue
      }
      rejectUnsafeGate(`eslint argument '${a}' is not permitted in gateCmd`)
    }
    return
  }

  if (bin === 'ruff') {
    if (args[0] !== 'check' && args[0] !== 'format') {
      rejectUnsafeGate("ruff gateCmd only allows 'ruff check' or 'ruff format --check'")
    }
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === '--check' || a === '--quiet' || a === '--no-fix' || isSafeRelativeArg(a)) continue
      rejectUnsafeGate(`ruff argument '${a}' is not permitted in gateCmd`)
    }
  }
}

export interface ParsedGateCommand {
  readonly bin: string
  readonly args: readonly string[]
  readonly raw: string
}

/**
 * Tokenize and strictly validate a `gateCmd` string without invoking a shell.
 * Enforces per-binary, per-subcommand, and per-argument allowlists.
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
  for (const a of args) {
    if (isForbiddenModuleOrExecArg(bin, a)) {
      rejectUnsafeGate(`module-loader or arbitrary execution flag '${a}' is forbidden in gateCmd`)
    }
  }
  switch (bin) {
    case 'go':
      validateGoGateArgs(args)
      break
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      validateNodePkgManagerGateArgs(bin, args)
      break
    case 'node':
      validateNodeGateArgs(args)
      break
    case 'python':
    case 'python3':
      validatePythonGateArgs(args)
      break
    case 'pytest':
      validatePytestArgs(args)
      break
    case 'cargo':
      validateCargoGateArgs(args)
      break
    default:
      validateSimpleToolGateArgs(bin, args)
      break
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

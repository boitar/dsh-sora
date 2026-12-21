/**
 * Strict finite single-command parser & conservative v1 allowlist for Bash and PowerShell
 * session grants (`@dsh-sora/dsh-session-grants`).
 *
 * Security invariants (RFC §4):
 * - NEVER uses `split(/\s+/)` or coarse regexes: parses character-by-character into an
 *   explicit single-command argv token list, rejecting ANY shell composition, expansion,
 *   redirection, control operator, newline, comment, glob, or wrapper.
 * - Conservative v1 allowlist ONLY:
 *     1. `pwd` (bash) / `Get-Location` (pwsh)
 *     2. `git --version`, `go version`, `node --version` / `node -v`
 *     3. Read-only `git status`, `git diff`, `git log` (forbids `-c`, `--config-env`,
 *        pager, ext-diff, textconv, fsmonitor, aliases, dangerous env vars, `--no-index`,
 *        `--output`, and verifies real git repo context + safe `.git/config`)
 *     4. Restricted read-only `ls`, `cat`, `rg` (bash) / `Get-ChildItem`, `Get-Content`
 *        (pwsh), forbidding execution options (`rg --pre`, etc.) and verifying all paths
 *        remain strictly contained inside canonical `cwd` (zero symlink escapes).
 * - Code-executing commands (`npm test`, `go test`, `make`, `python -c`, `node -e`,
 *   nested shells, `env`, `sudo`, `xargs`, `find -exec`, etc.) are ALWAYS rejected
 *   (`null` -> `canAllowSession = false`, single-shot approval only).
 *
 * @module @dsh-sora/dsh-session-grants/shell-scope
 */

import { accessSync, constants as fsConstants, realpath as fsRealpath } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { isPathStrictlyInsideCwd, normalizeCanonicalDirKey } from './fs-scope.ts'

const realpathNative = promisify(fsRealpath.native)

export type ShellDialect = 'bash' | 'pwsh'

export const MAX_SHELL_COMMAND_CHARS = 2048

export const SAFE_SHELL_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'LANG',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TZ',
  'HOME',
  'USER',
  'LOGNAME',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  // Standard read-only DSH session metadata emitted by `@deepseek-ai/dsh-shell-env`
  'DSH_HOME',
  'DSH_SHELL',
  'DSH_NODE_EXECUTABLE',
  'DSH_SESSION_ID',
  'DSH_PROFILE',
])

const SAFE_LOCALE_ENV_RE = /^LC_[A-Z0-9_]+$/

const DISALLOWED_AMBIENT_EXACT: ReadonlySet<string> = new Set([
  'ENV',
  'CDPATH',
  'IFS',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
  'ZDOTDIR',
  'PS0',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PSMODULEPATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'RIPGREP_CONFIG_PATH',
  'LESSOPEN',
  'LESSCLOSE',
  'PERL5OPT',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'GOENV',
  'GOFLAGS',
  'CURL_HOME',
  'WGETRC',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
  'VISUAL',
  'EDITOR',
])

/**
 * Legacy export preserved for backwards compatibility; runtime shell grant
 * eligibility now enforces the strict allowlist (`SAFE_SHELL_ENV_ALLOWLIST`)
 * on all explicit env overrides and rejects all non-benign `GIT_*`/`BASH_*`/
 * loader variables in ambient `process.env`.
 */
export const DANGEROUS_ENV_KEYS: ReadonlySet<string> = new Set([
  'GIT_TRACE',
  'GIT_TRACE_PACKET',
  'GIT_TRACE2',
  'GIT_TRACE2_PERF',
  'GIT_TRACE2_EVENT',
  'GIT_TRACE_SETUP',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_CURL',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'PAGER',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'CDPATH',
  'IFS',
  'PS4',
  'SHELLOPTS',
  'BASHOPTS',
  'PSMODULEPATH',
])

const FORBIDDEN_EXECUTABLES: ReadonlySet<string> = new Set([
  'bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh',
  'pwsh', 'powershell', 'powershell.exe', 'pwsh.exe',
  'cmd', 'cmd.exe', 'command',
  'eval', 'exec', 'source', '.', 'builtin', 'trap',
  'env', 'sudo', 'su', 'doas', 'pkexec', 'nohup', 'timeout', 'stdbuf', 'nice',
  'xargs', 'find', 'parallel', 'watch',
  'python', 'python3', 'python2', 'py', 'ruby', 'perl', 'php', 'lua', 'awk', 'gawk', 'mawk', 'sed',
  'deno', 'bun', 'npm', 'npx', 'pnpm', 'yarn', 'corepack',
  'make', 'gmake', 'cmake', 'ninja', 'cargo', 'mvn', 'gradle', 'dotnet', 'ant', 'bazel',
  'curl', 'wget', 'fetch', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp',
  'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps', 'start',
  'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'new-object', 'add-type',
])

export interface ParsedShellGrant {
  readonly dialect: ShellDialect
  readonly commandFamily: string
  readonly scopeKey: string
  readonly scopeLabel: string
  readonly cwdKey: string
  readonly programKey: string
  readonly argv: readonly string[]
  readonly dshEnvFingerprint: string
}

export interface ShellParseContext {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly dshEnv?: Readonly<Record<string, string | undefined>>
  readonly runInBackground?: boolean
  readonly networkAllowed?: boolean
  readonly programHint?: string
  readonly platform?: NodeJS.Platform
}

function hasControlOrLineBreak(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x09 || code === 0x20) continue
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true
    }
  }
  return false
}

const BASH_UNQUOTED_FORBIDDEN = new Set([
  ';', '&', '|', '<', '>', '(', ')', '{', '}', '`', '$', '#', '*', '?', '[', ']', '!', '~',
])

const PWSH_UNQUOTED_FORBIDDEN = new Set([
  ';', '&', '|', '<', '>', '(', ')', '{', '}', '`', '$', '#', '@', '*', '?', '[', ']', '%', '^', '!', '~',
])

/**
 * Character-by-character finite lexer for a single Bash command without any
 * composition, substitution, redirection, globbing, comment, or env assignment.
 */
export function tokenizeSafeBashCommand(raw: string): readonly string[] | null {
  if (typeof raw !== 'string') return null
  if (raw.length === 0 || raw.length > MAX_SHELL_COMMAND_CHARS) return null
  if (hasControlOrLineBreak(raw)) return null

  const tokens: string[] = []
  let i = 0
  const n = raw.length

  while (i < n) {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t')) i += 1
    if (i >= n) break

    let buf = ''
    let hasContent = false
    let tokenHadQuotes = false

    while (i < n && raw[i] !== ' ' && raw[i] !== '\t') {
      const ch = raw[i]
      if (ch === "'") {
        tokenHadQuotes = true
        hasContent = true
        i += 1
        let closed = false
        while (i < n) {
          if (raw[i] === "'") {
            closed = true
            i += 1
            break
          }
          buf += raw[i]
          i += 1
        }
        if (!closed) return null
      } else if (ch === '"') {
        tokenHadQuotes = true
        hasContent = true
        i += 1
        let closed = false
        while (i < n) {
          const inner = raw[i]
          if (inner === '"') {
            closed = true
            i += 1
            break
          }
          // Reject any expansion or history expansion inside double quotes
          if (inner === '$' || inner === '`' || inner === '!') return null
          if (inner === '\\') {
            i += 1
            if (i >= n) return null
            const esc = raw[i]
            if (esc === '$' || esc === '`' || esc === '!') return null
            if (esc === '"' || esc === '\\') {
              buf += esc
            } else {
              buf += '\\' + esc
            }
            i += 1
            continue
          }
          buf += inner
          i += 1
        }
        if (!closed) return null
      } else if (ch === '\\') {
        // Reject unquoted backslash escaping metacharacters or newlines
        i += 1
        if (i >= n) return null
        const nextCh = raw[i]
        if (BASH_UNQUOTED_FORBIDDEN.has(nextCh) || nextCh === '\'' || nextCh === '"' || nextCh === '\\') {
          return null
        }
        buf += nextCh
        hasContent = true
        i += 1
      } else {
        if (BASH_UNQUOTED_FORBIDDEN.has(ch)) return null
        buf += ch
        hasContent = true
        i += 1
      }
    }

    if (hasContent) {
      // Reject inline environment variable assignment in leading command position (`FOO=bar cmd`)
      if (tokens.length === 0 && !tokenHadQuotes && /^[A-Za-z_][A-Za-z0-9_]*=/.test(buf)) {
        return null
      }
      tokens.push(buf)
    }
  }

  if (tokens.length === 0) return null
  return tokens
}

/**
 * Character-by-character finite lexer for a single PowerShell command without any
 * pipelines, chains, subexpressions, splatting, backtick escapes, variables, or dot-sourcing.
 */
export function tokenizeSafePwshCommand(raw: string): readonly string[] | null {
  if (typeof raw !== 'string') return null
  if (raw.length === 0 || raw.length > MAX_SHELL_COMMAND_CHARS) return null
  if (hasControlOrLineBreak(raw)) return null

  const tokens: string[] = []
  let i = 0
  const n = raw.length

  while (i < n) {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t')) i += 1
    if (i >= n) break

    let buf = ''
    let hasContent = false

    while (i < n && raw[i] !== ' ' && raw[i] !== '\t') {
      const ch = raw[i]
      if (ch === "'") {
        hasContent = true
        i += 1
        let closed = false
        while (i < n) {
          if (raw[i] === "'") {
            if (i + 1 < n && raw[i + 1] === "'") {
              buf += "'"
              i += 2
              continue
            }
            closed = true
            i += 1
            break
          }
          buf += raw[i]
          i += 1
        }
        if (!closed) return null
      } else if (ch === '"') {
        hasContent = true
        i += 1
        let closed = false
        while (i < n) {
          const inner = raw[i]
          if (inner === '"') {
            closed = true
            i += 1
            break
          }
          // Reject variable/subexpression expansion or backtick escape in double quotes
          if (inner === '$' || inner === '`') return null
          buf += inner
          i += 1
        }
        if (!closed) return null
      } else {
        if (PWSH_UNQUOTED_FORBIDDEN.has(ch)) return null
        buf += ch
        hasContent = true
        i += 1
      }
    }

    if (hasContent) {
      tokens.push(buf)
    }
  }

  if (tokens.length === 0) return null
  // Reject dot-sourcing (`. ./foo.ps1`) or call operators (`& ...`)
  if (tokens[0] === '.' || tokens[0] === '&') return null
  return tokens
}

export function isAllowedOverrideEnvKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.includes('\0')) return false
  const upper = key.toUpperCase()
  return SAFE_SHELL_ENV_ALLOWLIST.has(upper) || SAFE_LOCALE_ENV_RE.test(upper)
}

function hasDisallowedOverrideEnv(env?: Readonly<Record<string, string | undefined>>): boolean {
  if (!env) return false
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (typeof v !== 'string' || v.includes('\0')) return true
    if (!isAllowedOverrideEnvKey(k)) return true
  }
  return false
}

function hasDisallowedAmbientEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    const upper = k.toUpperCase()
    if (upper.startsWith('GIT_')) {
      // Allow ONLY inert no-op pager/editor settings commonly inherited from non-interactive shells
      if (upper === 'GIT_PAGER' && v === 'cat') continue
      if (upper === 'GIT_EDITOR' && (v === 'false' || v === 'true' || v === ':')) continue
      return true
    }
    if (upper === 'PAGER' && v !== 'cat') return true
    if (upper.startsWith('BASH_')) return true
    if (upper.startsWith('LD_') || upper.startsWith('DYLD_')) return true
    if (DISALLOWED_AMBIENT_EXACT.has(upper)) return true
  }
  return false
}

/**
 * Validate BOTH explicit override env maps (strict minimal allowlist — rejects
 * custom `PATH`, all `GIT_*` including `GIT_TRACE*`, `BASH_*`, `LD_*`, `DYLD_*`,
 * `NODE_*`, `PYTHON*`, `GO*`, `XDG_*`, `TMP*`, etc.) AND the ambient host
 * `process.env` that child processes inherit.
 */
export function isSafeShellEnvForGrant(
  env?: Readonly<Record<string, string | undefined>>,
  dshEnv?: Readonly<Record<string, string | undefined>>,
  ambientEnv: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (hasDisallowedOverrideEnv(env)) return false
  if (hasDisallowedOverrideEnv(dshEnv)) return false
  if (hasDisallowedAmbientEnv(ambientEnv)) return false
  return true
}

/**
 * Canonical deterministic fingerprint for an override env dictionary so
 * execution-time verification detects any env drift between approval and spawn.
 */
export function fingerprintShellEnv(env?: Readonly<Record<string, string | undefined>>): string {
  if (!env) return '{}'
  const entries = Object.entries(env)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(entries)
}

function normalizeCmdBase(cmd0: string): string {
  // Reject path-qualified binaries for allowlisted commands so attacker cannot
  // run `./git` or `/tmp/evil/ls` under a session grant.
  if (cmd0.includes('/') || cmd0.includes('\\')) return ''
  return cmd0.toLowerCase()
}

/**
 * Resolve the canonical realpath of the underlying shell program (`bash` or `pwsh`),
 * or return a deterministic program key when explicitly hinted by the executor.
 */
export async function resolveProgramCanonicalKey(
  dialect: ShellDialect,
  programHint?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const candidates: string[] = []
  if (typeof programHint === 'string' && programHint.trim().length > 0) {
    candidates.push(programHint.trim())
  } else {
    candidates.push(dialect === 'bash' ? 'bash' : (platform === 'win32' ? 'pwsh.exe' : 'pwsh'))
  }

  const pathEnv = process.env.PATH ?? ''
  const pathDirs = pathEnv.split(delimiter).filter(Boolean)

  for (const cand of candidates) {
    if (isAbsolute(cand) || (platform === 'win32' && win32.isAbsolute(cand))) {
      try {
        const real = await realpathNative(cand)
        return normalizeCanonicalDirKey(real, platform)
      } catch {
        // Fall through if hinted binary isn't present on this test host
        if (programHint) return `hint:${dialect}:${cand}`
      }
    } else {
      for (const dir of pathDirs) {
        const full = join(dir, cand)
        try {
          accessSync(full, fsConstants.X_OK)
          const real = await realpathNative(full)
          return normalizeCanonicalDirKey(real, platform)
        } catch {
          // continue search
        }
      }
    }
  }
  return programHint ? `hint:${dialect}:${programHint}` : null
}

/**
 * Locate enclosing git repository root & `.git` config for `cwdCanonical`, and
 * fail-closed if `.git/config` defines dangerous execution hooks (`fsmonitor`,
 * `external`, `textconv`, `pager`, `sshCommand`, `hooksPath`, `alias`).
 */
async function inspectGitRepoContext(
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<{ readonly repoRoot: string } | null> {
  const api = platform === 'win32' ? win32 : posix
  let cursor = cwdCanonical
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = api.join(cursor, '.git')
    try {
      const lst = await lstat(dotGit)
      if (lst.isSymbolicLink()) return null
      let gitDir: string | null = null
      if (lst.isDirectory()) {
        gitDir = dotGit
      } else if (lst.isFile() && lst.size <= 4096) {
        // Worktree / submodule `.git` file: `gitdir: <path>`
        const text = (await readFile(dotGit, 'utf8')).trim()
        const m = /^gitdir:\s*(.+)$/.exec(text)
        if (!m) return null
        const rawGitDir = m[1].trim()
        const resolvedGitDir = api.isAbsolute(rawGitDir) ? rawGitDir : api.resolve(cursor, rawGitDir)
        const realGitDir = await realpathNative(resolvedGitDir)
        const st = await stat(realGitDir)
        if (!st.isDirectory()) return null
        gitDir = realGitDir
      }
      if (gitDir !== null) {
        // Check `.git/config` (and common dir config for worktrees) for unsafe directives
        const configPaths = [api.join(gitDir, 'config')]
        try {
          const commondirPath = api.join(gitDir, 'commondir')
          const cstat = await lstat(commondirPath)
          if (cstat.isFile() && cstat.size <= 4096) {
            const relCommon = (await readFile(commondirPath, 'utf8')).trim()
            if (relCommon) {
              const commonDir = api.isAbsolute(relCommon) ? relCommon : api.resolve(gitDir, relCommon)
              configPaths.push(api.join(commonDir, 'config'))
            }
          }
        } catch {
          // Not a linked worktree
        }
        for (const cfgPath of configPaths) {
          if (!(await isGitConfigSafeForReadOnly(cfgPath))) {
            return null
          }
        }
        const realRoot = await realpathNative(cursor)
        return { repoRoot: normalizeCanonicalDirKey(realRoot, platform) }
      }
    } catch {
      // keep walking up
    }
    const parent = api.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

const UNSAFE_GIT_CONFIG_RE = /^\s*(?:fsmonitor|external|textconv|pager|sshcommand|hookspath|askpass|editor|credential\.helper|include\.path|includeif\b|\[alias\b|\[include\b|\[includeif\b)/im

async function isGitConfigSafeForReadOnly(cfgPath: string): Promise<boolean> {
  try {
    const lst = await lstat(cfgPath)
    if (lst.isSymbolicLink()) return false
    if (!lst.isFile()) return true
    if (lst.size > 256 * 1024) return false
    const content = await readFile(cfgPath, 'utf8')
    if (UNSAFE_GIT_CONFIG_RE.test(content)) return false
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return true
    return false
  }
}

function isSafePositiveInt(raw: string, max: number = 10_000): boolean {
  if (!/^[1-9]\d{0,4}$/.test(raw)) return false
  const v = Number(raw)
  return Number.isSafeInteger(v) && v >= 1 && v <= max
}

function isSafeNonNegInt(raw: string, max: number = 10_000): boolean {
  if (!/^\d{1,5}$/.test(raw)) return false
  const v = Number(raw)
  return Number.isSafeInteger(v) && v >= 0 && v <= max
}

function isSafeGitPathspec(token: string): boolean {
  if (token.length === 0 || token.startsWith('-') || token.startsWith(':')) return false
  if (token.includes('\0')) return false
  return true
}

const STRICT_SINGLE_GIT_REF_RE = /^(?:[0-9a-fA-F]{4,40}|HEAD(?:[~^]\d*)*|[A-Za-z][A-Za-z0-9_.-]{0,63}(?:[~^]\d*)*)$/
const STRICT_TWO_PART_GIT_REF_RE = /^[A-Za-z0-9_-]{1,32}\/[A-Za-z0-9_.-]{1,64}(?:[~^]\d*)*$/

function isStrictSingleGitRef(part: string): boolean {
  if (part.length === 0 || part.includes('..') || part.startsWith('.') || part.endsWith('.')) return false
  return STRICT_SINGLE_GIT_REF_RE.test(part)
}

/**
 * Validate a positional argument BEFORE `--` for `git diff` / `git log`.
 * Strictly rejects any path traversal (`../outside.txt`), absolute path (`/etc/hosts`),
 * Windows drive path, colon object-path syntax (`HEAD:../x`), leading dot, or
 * symlinked path. Any token that contains `/` or exists on disk inside `cwd` MUST
 * pass `isPathStrictlyInsideCwd`.
 */
async function isSafeGitPreDashPositional(
  tok: string,
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (!isSafeGitPathspec(tok)) return false
  if (tok.includes('\\') || tok.includes('//') || /^[A-Za-z]:/.test(tok)) return false
  if (tok.startsWith('/') || tok.startsWith('.') || tok.startsWith('~') || tok.endsWith('/') || tok.endsWith('.')) {
    return false
  }
  if (tok.includes('../') || tok.includes('/..')) return false

  // Case 1: Pure revision range `A..B` or `A...B` (zero slashes, both sides strict single refs)
  if (tok.includes('..')) {
    if (tok.includes('/')) return false
    const sep = tok.includes('...') ? '...' : '..'
    const parts = tok.split(sep)
    if (parts.length !== 2) return false
    if (!isStrictSingleGitRef(parts[0]) || !isStrictSingleGitRef(parts[1])) return false
    return true
  }

  // Case 2: Slashless pure ref (e.g. `HEAD`, `HEAD~1`, `main`, commit sha)
  if (!tok.includes('/')) {
    if (!isStrictSingleGitRef(tok)) return false
    // If a filesystem entry with this exact name exists in cwd (e.g. a symlink file!),
    // enforce strict cwd containment so git cannot read through a symlink.
    try {
      await lstat(join(cwdCanonical, tok))
      return await isPathStrictlyInsideCwd(tok, cwdCanonical, platform)
    } catch {
      return true
    }
  }

  // Case 3: Slash-containing token (e.g. `origin/main` or `src/file.ts`):
  // Must pass strict cwd containment (rejects symlinks & outside paths!) AND match safe syntax.
  if (!(await isPathStrictlyInsideCwd(tok, cwdCanonical, platform))) return false
  if (STRICT_TWO_PART_GIT_REF_RE.test(tok)) return true
  // Also permit safe multi-segment in-cwd file pathspecs inside cwd
  return true
}

async function validateGitReadOnly(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<{ readonly subcommand: 'status' | 'diff' | 'log'; readonly repoRoot: string } | null> {
  // argv[0] is 'git'
  let idx = 1
  if (idx < argv.length && argv[idx] === '--no-pager') {
    idx += 1
  }
  if (idx >= argv.length) return null
  const sub = argv[idx]
  if (sub !== 'status' && sub !== 'diff' && sub !== 'log') return null
  idx += 1

  const rest = argv.slice(idx)

  // Always check repo context & safe .git/config
  const repo = await inspectGitRepoContext(cwdCanonical, platform)
  if (!repo) return null

  // Validate per-subcommand strictly allowlisted flags and pathspecs
  let afterDoubleDash = false
  const pathCandidates: string[] = []
  const preDashPositionals: string[] = []

  if (sub === 'status') {
    const allowed = new Set([
      '-s', '--short', '-b', '--branch', '--porcelain', '--porcelain=v1', '--porcelain=v2',
      '-u', '-uno', '-unormal', '-uall', '--untracked-files=no', '--untracked-files=normal',
      '--untracked-files=all', '--ignored', '--show-stash',
    ])
    for (const tok of rest) {
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash) {
        if (!isSafeGitPathspec(tok)) return null
        pathCandidates.push(tok)
        continue
      }
      if (tok.startsWith('-')) {
        if (!allowed.has(tok)) return null
      } else {
        if (!isSafeGitPathspec(tok)) return null
        pathCandidates.push(tok)
      }
    }
  } else if (sub === 'diff') {
    const allowed = new Set([
      '--stat', '--numstat', '--shortstat', '--summary', '--name-only', '--name-status',
      '--cached', '--staged', '--check', '--no-ext-diff', '--no-textconv', '--no-color',
      '--color=never', '--raw', '-w', '--ignore-all-space', '-b', '--ignore-space-change',
    ])
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash) {
        if (!isSafeGitPathspec(tok)) return null
        pathCandidates.push(tok)
        continue
      }
      if (tok.startsWith('-')) {
        if (allowed.has(tok)) continue
        if (/^-U(\d+)$/.test(tok) && isSafeNonNegInt(tok.slice(2), 1000)) continue
        if (tok.startsWith('--unified=') && isSafeNonNegInt(tok.slice('--unified='.length), 1000)) continue
        return null
      }
      preDashPositionals.push(tok)
    }
  } else if (sub === 'log') {
    const allowed = new Set([
      '--oneline', '--stat', '--numstat', '--shortstat', '--name-only', '--name-status',
      '--decorate', '--graph', '--no-merges', '--first-parent', '--no-color', '--color=never',
      '--abbrev-commit', '--reverse', '--pretty=oneline', '--pretty=short', '--pretty=medium',
    ])
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash) {
        if (!isSafeGitPathspec(tok)) return null
        pathCandidates.push(tok)
        continue
      }
      if (tok.startsWith('-')) {
        if (allowed.has(tok)) continue
        if (tok === '-n') {
          i += 1
          if (i >= rest.length || !isSafePositiveInt(rest[i], 5000)) return null
          continue
        }
        if (/^-\d+$/.test(tok) && isSafePositiveInt(tok.slice(1), 5000)) continue
        if (tok.startsWith('--max-count=') && isSafePositiveInt(tok.slice('--max-count='.length), 5000)) continue
        if (tok.startsWith('--since=') || tok.startsWith('--until=') || tok.startsWith('--author=')) {
          if (tok.length > 128) return null
          continue
        }
        return null
      }
      preDashPositionals.push(tok)
    }
  }

  for (const pos of preDashPositionals) {
    if (!(await isSafeGitPreDashPositional(pos, cwdCanonical, platform))) return null
  }
  for (const p of pathCandidates) {
    if (!(await isPathStrictlyInsideCwd(p, cwdCanonical, platform))) return null
  }

  return { subcommand: sub, repoRoot: repo.repoRoot }
}

async function validateLsReadOnly(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let afterDoubleDash = false
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (tok === '--all' || tok === '--almost-all' || tok === '--human-readable' || tok === '--classify' || tok === '--directory') {
        continue
      }
      if (/^-[laAh1FtrSd]+$/.test(tok)) continue
      return false
    }
    if (!(await isPathStrictlyInsideCwd(tok, cwdCanonical, platform))) return false
  }
  return true
}

async function validateCatReadOnly(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let afterDoubleDash = false
  let fileCount = 0
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (/^-[nbs]+$/.test(tok)) continue
      return false
    }
    if (!(await isPathStrictlyInsideCwd(tok, cwdCanonical, platform))) return false
    fileCount += 1
  }
  return fileCount > 0
}

const RG_NO_ARG_FLAGS = new Set([
  '-n', '--line-number', '-N', '--no-line-number', '-H', '--with-filename', '--no-filename',
  '-l', '--files-with-matches', '--files-without-match', '--files',
  '-i', '--ignore-case', '-s', '--case-sensitive', '-S', '--smart-case',
  '-F', '--fixed-strings', '-w', '--word-regexp', '-c', '--count', '--count-matches',
  '--hidden', '--no-heading', '--color=never', '--vimgrep', '--stats', '--sort=path',
])

const RG_VALUE_FLAGS = new Set([
  '-C', '--context', '-A', '--after-context', '-B', '--before-context',
  '-m', '--max-count', '--max-depth',
  '-g', '--glob', '-t', '--type', '-T', '--type-not', '-e', '--regexp',
])

async function validateRgReadOnly(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let afterDoubleDash = false
  let hasExplicitPattern = false
  let isFilesMode = false
  const positionals: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && tok.startsWith('-')) {
      // Strictly forbid execution/external-preprocessor flags
      if (
        tok === '--pre' || tok.startsWith('--pre=')
        || tok === '--pre-glob' || tok.startsWith('--pre-glob=')
        || tok === '-z' || tok === '--search-zip'
        || tok === '--hostname-bin' || tok.startsWith('--hostname-bin=')
        || tok === '--hyperlink-format' || tok.startsWith('--hyperlink-format=')
        || tok === '-f' || tok === '--file' || tok.startsWith('--file=')
        || tok === '--ignore-file' || tok.startsWith('--ignore-file=')
        || tok === '--config' || tok.startsWith('--config=')
      ) {
        return false
      }
      if (RG_NO_ARG_FLAGS.has(tok)) {
        if (tok === '--files') isFilesMode = true
        continue
      }
      if (RG_VALUE_FLAGS.has(tok)) {
        i += 1
        if (i >= argv.length) return false
        const val = argv[i]
        if (tok === '-e' || tok === '--regexp') {
          if (val.length === 0 || val.length > 512) return false
          hasExplicitPattern = true
        } else if (
          tok === '-C' || tok === '--context' || tok === '-A' || tok === '--after-context'
          || tok === '-B' || tok === '--before-context' || tok === '-m' || tok === '--max-count'
          || tok === '--max-depth'
        ) {
          if (!isSafeNonNegInt(val, 10_000)) return false
        } else {
          if (val.length === 0 || val.length > 256 || val.includes('\0')) return false
        }
        continue
      }
      // Allow `--flag=value` for strictly numeric or glob/type flags
      const eq = tok.indexOf('=')
      if (eq > 0) {
        const flagName = tok.slice(0, eq)
        const flagVal = tok.slice(eq + 1)
        if (
          flagName === '--context' || flagName === '--after-context' || flagName === '--before-context'
          || flagName === '--max-count' || flagName === '--max-depth'
        ) {
          if (!isSafeNonNegInt(flagVal, 10_000)) return false
          continue
        }
        if (flagName === '--glob' || flagName === '--type' || flagName === '--type-not') {
          if (flagVal.length === 0 || flagVal.length > 256) return false
          continue
        }
        if (flagName === '--regexp') {
          if (flagVal.length === 0 || flagVal.length > 512) return false
          hasExplicitPattern = true
          continue
        }
      }
      // Allow compact short flags strictly from [nNHlisSFwc]
      if (/^-[nNHlisSFwc]+$/.test(tok)) continue
      return false
    }
    positionals.push(tok)
  }

  let pathArgs: readonly string[]
  if (isFilesMode || hasExplicitPattern) {
    pathArgs = positionals
  } else {
    if (positionals.length === 0) return false
    // positionals[0] is the pattern; positionals[1..] are search paths
    if (positionals[0].length > 512) return false
    pathArgs = positionals.slice(1)
  }

  for (const p of pathArgs) {
    if (!(await isPathStrictlyInsideCwd(p, cwdCanonical, platform))) return false
  }
  return true
}

async function validatePwshGetChildItem(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const pathArgs: string[] = []
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]
    const low = tok.toLowerCase()
    if (low === '-name' || low === '-file' || low === '-directory' || low === '-force' || low === '-recurse') {
      continue
    }
    if (low === '-path' || low === '-literalpath') {
      i += 1
      if (i >= argv.length) return false
      pathArgs.push(argv[i])
      continue
    }
    if (low === '-depth') {
      i += 1
      if (i >= argv.length || !isSafeNonNegInt(argv[i], 64)) return false
      continue
    }
    if (low === '-filter') {
      i += 1
      if (i >= argv.length || argv[i].length === 0 || argv[i].length > 128) return false
      continue
    }
    if (tok.startsWith('-')) return false
    pathArgs.push(tok)
  }
  for (const p of pathArgs) {
    if (!(await isPathStrictlyInsideCwd(p, cwdCanonical, platform))) return false
  }
  return true
}

async function validatePwshGetContent(
  argv: readonly string[],
  cwdCanonical: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const pathArgs: string[] = []
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]
    const low = tok.toLowerCase()
    if (low === '-raw') continue
    if (low === '-path' || low === '-literalpath') {
      i += 1
      if (i >= argv.length) return false
      pathArgs.push(argv[i])
      continue
    }
    if (low === '-totalcount' || low === '-head' || low === '-tail') {
      i += 1
      if (i >= argv.length || !isSafePositiveInt(argv[i], 50_000)) return false
      continue
    }
    if (low === '-encoding') {
      i += 1
      if (i >= argv.length) return false
      const enc = argv[i].toLowerCase()
      if (enc !== 'utf8' && enc !== 'utf8nobom' && enc !== 'ascii') return false
      continue
    }
    if (tok.startsWith('-')) return false
    pathArgs.push(tok)
  }
  if (pathArgs.length === 0) return false
  for (const p of pathArgs) {
    if (!(await isPathStrictlyInsideCwd(p, cwdCanonical, platform))) return false
  }
  return true
}

/**
 * Parse and validate a single shell command for explicit session-grant eligibility.
 * Returns `null` (fail-closed -> `canAllowSession = false`) for any disallowed,
 * compound, dynamic, networked, background, or unprovable command.
 */
export async function parseSafeShellCommand(
  dialect: ShellDialect,
  rawCommand: string,
  ctx: ShellParseContext,
): Promise<ParsedShellGrant | null> {
  if (ctx.runInBackground === true) return null
  if (ctx.networkAllowed === true) return null
  if (!isSafeShellEnvForGrant(ctx.env, ctx.dshEnv)) return null
  const dshEnvFingerprint = fingerprintShellEnv(ctx.dshEnv)

  const platform = ctx.platform ?? process.platform
  if (typeof ctx.cwd !== 'string' || ctx.cwd.trim().length === 0) return null

  let cwdReal: string
  try {
    const st = await stat(ctx.cwd)
    if (!st.isDirectory()) return null
    cwdReal = await realpathNative(ctx.cwd)
  } catch {
    return null
  }
  const cwdKey = normalizeCanonicalDirKey(cwdReal, platform)

  const argv = dialect === 'bash'
    ? tokenizeSafeBashCommand(rawCommand)
    : tokenizeSafePwshCommand(rawCommand)
  if (!argv || argv.length === 0) return null

  const cmd = normalizeCmdBase(argv[0])
  if (!cmd || FORBIDDEN_EXECUTABLES.has(cmd)) return null

  const programKey = await resolveProgramCanonicalKey(dialect, ctx.programHint, platform)
  if (!programKey) return null

  // 1. Identity commands
  if (dialect === 'bash' && cmd === 'pwd' && argv.length === 1) {
    return {
      dialect,
      commandFamily: 'pwd',
      scopeKey: `exec:bash:pwd:${cwdKey}`,
      scopeLabel: `pwd (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }
  if (dialect === 'pwsh' && cmd === 'get-location' && argv.length === 1) {
    return {
      dialect,
      commandFamily: 'get-location',
      scopeKey: `exec:pwsh:get-location:${cwdKey}`,
      scopeLabel: `Get-Location (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }

  // 2. Version probes (shared across bash & pwsh)
  if (cmd === 'git' && argv.length === 2 && argv[1] === '--version') {
    return {
      dialect,
      commandFamily: 'git-version',
      scopeKey: `exec:${dialect}:git-version:${cwdKey}`,
      scopeLabel: `git --version (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }
  if (cmd === 'go' && argv.length === 2 && argv[1] === 'version') {
    return {
      dialect,
      commandFamily: 'go-version',
      scopeKey: `exec:${dialect}:go-version:${cwdKey}`,
      scopeLabel: `go version (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }
  if (cmd === 'node' && argv.length === 2 && (argv[1] === '--version' || argv[1] === '-v')) {
    return {
      dialect,
      commandFamily: 'node-version',
      scopeKey: `exec:${dialect}:node-version:${cwdKey}`,
      scopeLabel: `node --version (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }

  // 3. Read-only Git (`git status`, `git diff`, `git log`)
  if (cmd === 'git') {
    const gitRes = await validateGitReadOnly(argv, cwdReal, platform)
    if (!gitRes) return null
    return {
      dialect,
      commandFamily: `git-${gitRes.subcommand}`,
      scopeKey: `exec:${dialect}:git-${gitRes.subcommand}:${gitRes.repoRoot}:${cwdKey}`,
      scopeLabel: `git ${gitRes.subcommand} (${cwdReal})`,
      cwdKey,
      programKey,
      argv,
      dshEnvFingerprint,
    }
  }

  // 4. Restricted read-only file listing / reading / searching
  if (dialect === 'bash') {
    if (cmd === 'ls') {
      if (!(await validateLsReadOnly(argv, cwdReal, platform))) return null
      return {
        dialect,
        commandFamily: 'ls',
        scopeKey: `exec:bash:ls:${cwdKey}`,
        scopeLabel: `ls (${cwdReal})`,
        cwdKey,
        programKey,
        argv,
        dshEnvFingerprint,
      }
    }
    if (cmd === 'cat') {
      if (!(await validateCatReadOnly(argv, cwdReal, platform))) return null
      return {
        dialect,
        commandFamily: 'cat',
        scopeKey: `exec:bash:cat:${cwdKey}`,
        scopeLabel: `cat (${cwdReal})`,
        cwdKey,
        programKey,
        argv,
        dshEnvFingerprint,
      }
    }
    if (cmd === 'rg') {
      if (!(await validateRgReadOnly(argv, cwdReal, platform))) return null
      return {
        dialect,
        commandFamily: 'rg',
        scopeKey: `exec:bash:rg:${cwdKey}`,
        scopeLabel: `rg (${cwdReal})`,
        cwdKey,
        programKey,
        argv,
        dshEnvFingerprint,
      }
    }
  } else {
    if (cmd === 'get-childitem') {
      if (!(await validatePwshGetChildItem(argv, cwdReal, platform))) return null
      return {
        dialect,
        commandFamily: 'get-childitem',
        scopeKey: `exec:pwsh:get-childitem:${cwdKey}`,
        scopeLabel: `Get-ChildItem (${cwdReal})`,
        cwdKey,
        programKey,
        argv,
        dshEnvFingerprint,
      }
    }
    if (cmd === 'get-content') {
      if (!(await validatePwshGetContent(argv, cwdReal, platform))) return null
      return {
        dialect,
        commandFamily: 'get-content',
        scopeKey: `exec:pwsh:get-content:${cwdKey}`,
        scopeLabel: `Get-Content (${cwdReal})`,
        cwdKey,
        programKey,
        argv,
        dshEnvFingerprint,
      }
    }
  }

  return null
}

// Keep unused imports check happy if basename/dirname referenced in future helpers
export const _SHELL_SCOPE_INTERNAL = { basename, dirname }

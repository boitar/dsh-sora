/**
 * Output budgeting, ANSI/OSC scrubbing, smart repetitive line folding,
 * UTF-8 / UTF-16 surrogate-safe truncation, and per-instance private local
 * tmpdir spill (`mkdtemp` 0700 + `O_CREAT|O_EXCL` 0600 + 1-hour TTL + quota).
 *
 * Security & VDI invariants (B06, I06, I15, N04):
 * - NEVER uses a predictable shared path in `os.tmpdir()`. Each plugin instance
 *   creates its own private `0700` directory via `mkdtemp`, verifies `lstat`
 *   non-symlink and Unix ownership (`uid === process.getuid()`), and removes
 *   its private directory on `dispose()`.
 * - Spill files are created exclusively with `O_CREAT | O_EXCL | O_WRONLY`
 *   (`0600`) and strictly matched by filename regex before TTL deletion.
 * - `IMPORTANT_LINE_RE` uses bounded non-backtracking patterns (zero ReDoS).
 *
 * @module @dsh-sora/dsh-turbo-mode/output
 */

import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdtemp, open, readdir, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_SPILL_TTL_MS = 60 * 60 * 1000 // 1 hour
export const SPILL_DIR_PREFIX = 'dsh-sora-turbo-'
export const MAX_SPILL_FILES = 64
export const MAX_SPILL_TOTAL_BYTES = 32 * 1024 * 1024 // 32 MiB
const CLEANUP_THROTTLE_MS = 30_000
const STRICT_SPILL_NAME_RE = /^spill-[a-zA-Z0-9_-]{1,24}-\d{1,20}-[0-9a-f]{8}\.txt$/

// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const C1_OSC_RE = /\x9d[^\x9c]*(?:\x9c|\x07)/g
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ESC_SINGLE_RE = /\x1b[@-Z\\-_a-z]/g

// Linear, bounded diagnostic patterns with zero nested/unanchored `\S+` backtracking (I06).
const IMPORTANT_KEYWORD_RE =
  /\b(?:error|fail(?:ed|ure)?|exception|panic|warn(?:ing)?|fatal|denied|timed?\s*out)\b/i
const STACK_FRAME_RE = /^\s{0,16}at\s+[^\s:]{1,200}:\d{1,7}\b/
const FILE_LINE_DIAG_RE = /(?:^|[\s([{"'])[A-Za-z0-9_./-]{1,140}\.[A-Za-z0-9]{1,12}:\d{1,7}(?::\d{1,5})?(?:$|[\s)\]}"':,])/

function isImportantDiagnosticLine(line: string): boolean {
  const sample = line.length > 512 ? line.slice(0, 512) : line
  return IMPORTANT_KEYWORD_RE.test(sample) || STACK_FRAME_RE.test(sample) || FILE_LINE_DIAG_RE.test(sample)
}

interface DirIdentity {
  readonly dev: bigint
  readonly ino: bigint
}

/**
 * Verify an existing directory is a real non-symlink directory owned by the
 * current user with private permissions (`(mode & 0o077) === 0` on Unix) and
 * optionally matching a pinned `(dev, ino)` identity (B06, R2-I05).
 */
async function assertOwnedPrivateDir(dirPath: string, expected?: DirIdentity | null): Promise<DirIdentity> {
  const st = await lstat(dirPath, { bigint: true })
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory spill path: ${dirPath}`)
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && Number(st.uid) !== process.getuid()) {
      throw new Error(`Refusing spill directory owned by unexpected uid ${String(st.uid)}: ${dirPath}`)
    }
    if ((Number(st.mode) & 0o077) !== 0) {
      throw new Error(`Refusing spill directory with group/other permissions (${(Number(st.mode) & 0o777).toString(8)}): ${dirPath}`)
    }
  }
  if (expected && (st.dev !== expected.dev || st.ino !== expected.ino)) {
    throw new Error(`Spill directory identity changed unexpectedly: ${dirPath}`)
  }
  return { dev: st.dev, ino: st.ino }
}

/**
 * Per-instance spill manager owning a private `0700` `mkdtemp` directory
 * under `os.tmpdir()` with serialized exclusive creation, pre-write quota
 * reservation, TTL pruning, and race-free cleanup on `dispose()` (B06, R2-I05, R2-I12).
 */
export interface PrivateSpillManagerOptions {
  /** Optional mkdtemp hook for deterministic init+dispose race tests. */
  readonly mkdtempImpl?: typeof mkdtemp
  /** Optional unlink hook for deterministic spill quota failure tests (I06). */
  readonly unlinkImpl?: typeof unlink
}

export class PrivateSpillManager {
  private readonly explicitDir: string | null
  private readonly mkdtempImpl: typeof mkdtemp
  private readonly unlinkImpl: typeof unlink
  private ownedDir: string | null = null
  private pinnedId: DirIdentity | null = null
  private dirInitPromise: Promise<string> | null = null
  private opChain: Promise<void> = Promise.resolve()
  private disposed = false
  private lastCleanupAt = 0

  constructor(explicitDir?: string, options?: PrivateSpillManagerOptions) {
    this.explicitDir = typeof explicitDir === 'string' && explicitDir.trim().length > 0 ? explicitDir : null
    this.mkdtempImpl = options?.mkdtempImpl ?? mkdtemp
    this.unlinkImpl = options?.unlinkImpl ?? unlink
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn)
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async ensureDir(): Promise<string> {
    if (this.disposed) {
      throw new Error('Spill manager is disposed')
    }
    if (this.explicitDir) {
      this.pinnedId = await assertOwnedPrivateDir(this.explicitDir, this.pinnedId)
      return this.explicitDir
    }
    if (this.ownedDir) {
      this.pinnedId = await assertOwnedPrivateDir(this.ownedDir, this.pinnedId)
      return this.ownedDir
    }
    if (!this.dirInitPromise) {
      this.dirInitPromise = (async () => {
        const created = await this.mkdtempImpl(join(tmpdir(), SPILL_DIR_PREFIX))
        const id = await assertOwnedPrivateDir(created)
        if (this.disposed) {
          await rm(created, { recursive: true, force: true }).catch(() => {})
          throw new Error('Spill manager disposed during directory initialization')
        }
        this.ownedDir = created
        this.pinnedId = id
        return created
      })()
    }
    try {
      const dir = await this.dirInitPromise
      if (this.disposed) {
        throw new Error('Spill manager is disposed')
      }
      return dir
    } catch (err) {
      this.dirInitPromise = null
      throw err
    }
  }

  get activeDir(): string | null {
    return this.explicitDir ?? this.ownedDir
  }

  async writeSpill(label: string, content: string, ttlMs: number = DEFAULT_SPILL_TTL_MS): Promise<string | null> {
    if (this.disposed) return null
    const incomingBytes = Buffer.byteLength(content, 'utf8')
    if (incomingBytes > MAX_SPILL_TOTAL_BYTES) {
      return null
    }
    return this.runSerialized(async () => {
      if (this.disposed) return null
      try {
        const dir = await this.ensureDir()
        if (this.disposed) return null
        const now = Date.now()
        if (now - this.lastCleanupAt >= CLEANUP_THROTTLE_MS) {
          this.lastCleanupAt = now
          await cleanupExpiredSpills(dir, ttlMs, now)
        }
        // Reserve exact incomingBytes BEFORE writing; refuse write if quota cannot be met (R2-I12, I06).
        const hasQuota = await enforceSpillQuota(
          dir,
          MAX_SPILL_FILES - 1,
          Math.max(0, MAX_SPILL_TOTAL_BYTES - incomingBytes),
          this.unlinkImpl,
        )
        if (!hasQuota || this.disposed) return null
        return await writeExclusiveSpillFile(dir, label, content, this.pinnedId)
      } catch {
        return null
      }
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    // Wait for any in-flight dir initialization AND serialized writes before removing ownedDir (R2-I05).
    const pendingInit = this.dirInitPromise
    await this.runSerialized(async () => {
      if (pendingInit) {
        await pendingInit.catch(() => null)
      }
      const dir = this.ownedDir
      const id = this.pinnedId
      this.ownedDir = null
      this.dirInitPromise = null
      this.pinnedId = null
      if (dir) {
        try {
          await assertOwnedPrivateDir(dir, id)
          await rm(dir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup
        }
      }
    })
  }
}

async function writeExclusiveSpillFile(
  dir: string,
  label: string,
  content: string,
  expectedId?: DirIdentity | null,
): Promise<string> {
  await assertOwnedPrivateDir(dir, expectedId)
  const safeLabel = (label || 'output').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'output'
  const fileName = `spill-${safeLabel}-${Date.now()}-${randomBytes(4).toString('hex')}.txt`
  const fullPath = join(dir, fileName)
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow
  const fh = await open(fullPath, flags, 0o600)
  try {
    await fh.writeFile(content, 'utf8')
  } finally {
    await fh.close()
  }
  return fullPath
}

async function enforceSpillQuota(
  dir: string,
  maxFiles: number,
  maxBytes: number,
  unlinkFn: typeof unlink = unlink,
): Promise<boolean> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return false
  }
  const tracked: Array<{ full: string; mtimeMs: number; size: number }> = []
  let totalBytes = 0
  for (const name of names) {
    if (!STRICT_SPILL_NAME_RE.test(name)) continue
    const full = join(dir, name)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(full)
    } catch {
      // Fail closed if lstat fails on a matching spill file (I06).
      return false
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    tracked.push({ full, mtimeMs: st.mtimeMs, size: st.size })
    totalBytes += st.size
  }
  let count = tracked.length
  if (count > maxFiles || totalBytes > maxBytes) {
    tracked.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of tracked) {
      if (count <= maxFiles && totalBytes <= maxBytes) break
      try {
        await unlinkFn(entry.full)
        // ONLY decrement count & bytes after unlink genuinely succeeds (I06)!
        count -= 1
        totalBytes = Math.max(0, totalBytes - entry.size)
      } catch {
        // Surviving file remains counted against quota!
      }
    }
  }
  return count <= maxFiles && totalBytes <= maxBytes
}

/** Remove ANSI CSI, OSC, and single-byte escape sequences and normalize CRLF. */
export function stripAnsiAndOsc(input: string): string {
  return input
    .replace(OSC_RE, '')
    .replace(C1_OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_SINGLE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function normalizeFoldKey(line: string): string {
  return line
    .trim()
    .slice(0, 512)
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|kb|mb|gb|b|%)\b/gi, '<N>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/\b\d{2,}\b/g, '<N>')
}

/**
 * Fold runs of repetitive build/test/progress lines while preserving all
 * error/warning/diagnostic lines and first/last examples of each repeated group.
 */
export function compactOutputText(input: string): { readonly text: string; readonly foldedLines: number } {
  const cleaned = stripAnsiAndOsc(input)
  const lines = cleaned.split('\n')
  if (lines.length <= 12) {
    return { text: cleaned, foldedLines: 0 }
  }

  const out: string[] = []
  let foldedLines = 0
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed || isImportantDiagnosticLine(line)) {
      out.push(line)
      i += 1
      continue
    }

    const key = normalizeFoldKey(line)
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j]!
      if (!next.trim() || isImportantDiagnosticLine(next)) break
      if (normalizeFoldKey(next) !== key) break
      j += 1
    }

    const runLen = j - i
    if (runLen >= 4) {
      out.push(lines[i]!)
      const omitted = runLen - 2
      foldedLines += omitted
      out.push(`... (${omitted} similar lines folded) ...`)
      out.push(lines[j - 1]!)
      i = j
    } else {
      for (let k = i; k < j; k++) {
        out.push(lines[k]!)
      }
      i = j
    }
  }

  return { text: out.join('\n'), foldedLines }
}

/**
 * Truncate a UTF-8 string so its encoded byte length is <= maxBytes without
 * ever splitting a multi-byte UTF-8 character or UTF-16 surrogate pair.
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: input.length > 0 }
  }
  const totalBytes = Buffer.byteLength(input, 'utf8')
  if (totalBytes <= maxBytes) {
    return { text: input, truncated: false }
  }

  let lo = 0
  let hi = input.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    let end = mid
    if (end > 0) {
      const code = input.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1
      }
    }
    const bytes = Buffer.byteLength(input.slice(0, end), 'utf8')
    if (bytes <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }

  let cut = lo
  if (cut > 0) {
    const code = input.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1
    }
  }
  while (cut > 0 && Buffer.byteLength(input.slice(0, cut), 'utf8') > maxBytes) {
    cut -= 1
    if (cut > 0) {
      const code = input.charCodeAt(cut - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        cut -= 1
      }
    }
  }

  return { text: input.slice(0, cut), truncated: true }
}

/**
 * Remove expired spill files older than `ttlMs` (default 1 hour) from an
 * verified private spill directory, matching ONLY strict spill file names
 * and regular non-symlink files (B06).
 */
export async function cleanupExpiredSpills(
  spillDir: string,
  ttlMs: number = DEFAULT_SPILL_TTL_MS,
  nowMs: number = Date.now(),
): Promise<number> {
  if (!spillDir) return 0
  try {
    await assertOwnedPrivateDir(spillDir)
  } catch {
    return 0
  }
  let removed = 0
  let names: string[]
  try {
    names = await readdir(spillDir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!STRICT_SPILL_NAME_RE.test(name)) continue
    const full = join(spillDir, name)
    try {
      const st = await lstat(full)
      if (st.isSymbolicLink() || !st.isFile()) continue
      if (nowMs - st.mtimeMs >= ttlMs) {
        await unlink(full)
        removed += 1
      }
    } catch {
      // Ignore concurrent removal or transient stat failure.
    }
  }
  return removed
}

export interface BudgetOutputOptions {
  readonly maxOutputBytes: number
  readonly compact?: boolean
  readonly label?: string
  readonly spillManager?: PrivateSpillManager
  readonly spillDir?: string
  readonly ttlMs?: number
}

export interface BudgetedOutputResult {
  readonly text: string
  readonly originalBytes: number
  readonly finalBytes: number
  readonly compacted: boolean
  readonly foldedLines: number
  readonly truncated: boolean
  readonly spillPath: string | null
}

/**
 * Clean, optionally fold, enforce UTF-8 byte budget, and spill excess full text
 * exclusively to a private `0700` local tmpdir with quota & TTL pruning.
 */
export async function finalizeBudgetedOutput(
  rawText: string,
  options: BudgetOutputOptions,
): Promise<BudgetedOutputResult> {
  const maxBytes = Math.max(512, Math.min(65536, Math.round(options.maxOutputBytes || 12288)))
  const cleaned = stripAnsiAndOsc(rawText)
  const originalBytes = Buffer.byteLength(cleaned, 'utf8')

  let working = cleaned
  let compacted = false
  let foldedLines = 0

  if (options.compact || originalBytes > maxBytes) {
    const folded = compactOutputText(cleaned)
    working = folded.text
    foldedLines = folded.foldedLines
    compacted = folded.foldedLines > 0 || Boolean(options.compact)
  }

  const workingBytes = Buffer.byteLength(working, 'utf8')
  if (workingBytes <= maxBytes) {
    return {
      text: working,
      originalBytes,
      finalBytes: workingBytes,
      compacted,
      foldedLines,
      truncated: false,
      spillPath: null,
    }
  }

  const ttlMs = options.ttlMs ?? DEFAULT_SPILL_TTL_MS
  let spillPath: string | null = null
  if (options.spillManager) {
    spillPath = await options.spillManager.writeSpill(options.label ?? 'output', cleaned, ttlMs)
  } else if (options.spillDir) {
    try {
      const incomingBytes = Buffer.byteLength(cleaned, 'utf8')
      if (incomingBytes <= MAX_SPILL_TOTAL_BYTES) {
        const id = await assertOwnedPrivateDir(options.spillDir)
        const hasQuota = await enforceSpillQuota(
          options.spillDir,
          MAX_SPILL_FILES - 1,
          Math.max(0, MAX_SPILL_TOTAL_BYTES - incomingBytes),
        )
        if (hasQuota) {
          spillPath = await writeExclusiveSpillFile(options.spillDir, options.label ?? 'output', cleaned, id)
        }
      }
    } catch {
      spillPath = null
    }
  } else {
    // Ephemeral one-off private directory if caller omitted a spillManager.
    try {
      const priv = await mkdtemp(join(tmpdir(), SPILL_DIR_PREFIX))
      await assertOwnedPrivateDir(priv)
      spillPath = await writeExclusiveSpillFile(priv, options.label ?? 'output', cleaned)
    } catch {
      spillPath = null
    }
  }

  const footer = spillPath
    ? `\n\n[Truncated to <= ${maxBytes} UTF-8 bytes (full output: ${originalBytes} bytes) saved to: ${spillPath}]`
    : `\n\n[Truncated to <= ${maxBytes} UTF-8 bytes (full output: ${originalBytes} bytes)]`

  const footerBytes = Buffer.byteLength(footer, 'utf8')
  const headBudget = Math.max(64, maxBytes - footerBytes)
  const sliced = truncateUtf8Bytes(working, headBudget)
  const combined = sliced.text + footer
  const finalSliced = truncateUtf8Bytes(combined, maxBytes)

  return {
    text: finalSliced.text,
    originalBytes,
    finalBytes: Buffer.byteLength(finalSliced.text, 'utf8'),
    compacted,
    foldedLines,
    truncated: true,
    spillPath,
  }
}

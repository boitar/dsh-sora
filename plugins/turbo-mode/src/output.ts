/**
 * Output budgeting, ANSI/OSC scrubbing, smart repetitive line folding,
 * UTF-8 byte-safe truncation, and local-tmpdir spill with 1-hour TTL cleanup.
 *
 * Spill files ALWAYS go under `os.tmpdir()/dsh-sora-turbo/` (never roaming
 * `%APPDATA%` / `$DSH_HOME`) to stay VDI-friendly.
 *
 * @module @dsh-sora/dsh-turbo-mode/output
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_SPILL_TTL_MS = 60 * 60 * 1000 // 1 hour
export const SPILL_DIR_NAME = 'dsh-sora-turbo'

// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ESC_SINGLE_RE = /\x1b[@-Z\\-_]/g

const IMPORTANT_LINE_RE =
  /(?:\berror\b|\bfail(?:ed|ure)?\b|\bexception\b|\bpanic\b|\bwarn(?:ing)?\b|\bfatal\b|\bdenied\b|\btimed?\s*out\b|^\s*at\s+\S+:\d+|\S+\.\w+:\d+(?::\d+)?)/i

export function defaultSpillDir(): string {
  return join(tmpdir(), SPILL_DIR_NAME)
}

/** Remove ANSI CSI, OSC, and single-byte escape sequences and normalize CRLF. */
export function stripAnsiAndOsc(input: string): string {
  return input
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_SINGLE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function normalizeFoldKey(line: string): string {
  return line
    .trim()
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

    if (!trimmed || IMPORTANT_LINE_RE.test(line)) {
      out.push(line)
      i += 1
      continue
    }

    const key = normalizeFoldKey(line)
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j]!
      if (!next.trim() || IMPORTANT_LINE_RE.test(next)) break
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
 * ever splitting a multi-byte character or UTF-16 surrogate pair.
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: input.length > 0 }
  }
  const totalBytes = Buffer.byteLength(input, 'utf8')
  if (totalBytes <= maxBytes) {
    return { text: input, truncated: false }
  }

  // Binary search on UTF-16 code unit index, snapping back off a trailing high surrogate.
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
 * Remove expired spill files older than `ttlMs` (default 1 hour) from spillDir.
 */
export async function cleanupExpiredSpills(
  spillDir: string = defaultSpillDir(),
  ttlMs: number = DEFAULT_SPILL_TTL_MS,
  nowMs: number = Date.now(),
): Promise<number> {
  let removed = 0
  let names: string[]
  try {
    names = await readdir(spillDir)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!name.startsWith('spill-') || !name.endsWith('.txt')) continue
    const full = join(spillDir, name)
    try {
      const st = await stat(full)
      if (!st.isFile()) continue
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
 * to local tmpdir with automatic TTL cleanup.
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

  // Spill full cleaned output to local tmpdir (never roaming %APPDATA%).
  const spillDir = options.spillDir ?? defaultSpillDir()
  const ttlMs = options.ttlMs ?? DEFAULT_SPILL_TTL_MS
  let spillPath: string | null = null
  try {
    await mkdir(spillDir, { recursive: true, mode: 0o700 })
    void cleanupExpiredSpills(spillDir, ttlMs)
    const safeLabel = (options.label ?? 'output').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'output'
    const fileName = `spill-${safeLabel}-${Date.now()}-${randomBytes(4).toString('hex')}.txt`
    const fullPath = join(spillDir, fileName)
    await writeFile(fullPath, cleaned, { encoding: 'utf8', mode: 0o600 })
    spillPath = fullPath
  } catch {
    spillPath = null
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

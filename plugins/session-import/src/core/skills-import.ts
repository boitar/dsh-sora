/**
 * Safe one-click Skill scanner & importer targeting `$DSH_HOME/skills/<name>/`.
 *
 * Security & DSH v0.2.2-rc.5 compatibility guarantees:
 * - Zero `fs.cp`: uses `copyDirSafely` with layer-by-layer `lstat` (regular files
 *   and directories only; strictly refuses every symlink), `O_NOFOLLOW` + bigint
 *   `(dev, ino)` verified bounded reads, Windows reserved device-name rejection,
 *   and hard budgets (<= 10 MiB total, <= 100 files, <= 2 MiB/file, depth <= 5).
 * - Frontmatter-only normalization: supports UTF-8 BOM & CRLF, normalizes `name`
 *   to kebab-case (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`), migrates legacy camelCase
 *   invocation keys (`disableModelInvocation` / `modelInvocable` / `userInvocable`)
 *   to DSH canonical kebab-case (`disable-model-invocation` / `user-invocable`),
 *   preserves all unknown valid fields and leaves the Markdown body untouched.
 * - Anti-Chokidar same-volume staging at `$DSH_HOME/.tmp-skill-import/<uuid>`
 *   (NEVER inside `$DSH_HOME/skills/`), re-read verification, and backup+rollback
 *   for `overwrite` conflicts.
 * - Detects `~/.agents/skills` and `$DSH_AGENTS_HOME/skills` as `already_loaded`.
 *
 * @module @dsh-sora/dsh-session-import/core/skills-import
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { dedupExistingRealDirs, listOmpProfileDirs } from './discovery.ts'
import { loadImportConfig } from './saved-dirs.ts'
import {
  DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
  DEFAULT_WALK_DEADLINE_MS,
  SecurityError,
  assertSafeScanRoot,
  ensureSafeWriteTarget,
  getSafeAutoEnvPath,
  normalizeUserPath,
  raceWithAbortAndDeadline,
  readFileBounded,
  resolveEffectiveDshHome,
  runWithTimeoutAndAbort,
  sanitizeAutoBaseDir,
  withPathLock,
} from './security.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const MAX_SKILL_TOTAL_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_SKILL_FILES = 100
export const MAX_SKILL_SINGLE_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_SKILL_DEPTH = 5
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const SCAN_CACHE_TTL_MS = 15 * 60 * 1000
const MAX_CACHED_SCANS = 16

export type SkillSourceId =
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'opencode'
  | 'pi'
  | 'omp'
  | 'antigravity'
  | 'agents-native'
  | 'custom'

export type SkillItemStatus = 'new' | 'conflict' | 'already_loaded' | 'invalid'
export type SkillConflictAction = 'skip' | 'overwrite' | 'rename'

export interface SkillSourceOccurrence {
  readonly itemId: string
  readonly source: SkillSourceId
  readonly sourceDir: string
  readonly status: SkillItemStatus
  readonly fileCount: number
  readonly totalBytes: number
}

export interface ScannedSkillItem {
  readonly itemId: string
  readonly source: SkillSourceId
  readonly sourceDir: string
  readonly rawName: string
  readonly targetName: string
  readonly description: string
  readonly status: SkillItemStatus
  readonly invalidReason?: string
  readonly migratedKeys: readonly string[]
  readonly fileCount: number
  readonly totalBytes: number
  /** Number of scanned sources sharing this normalized `targetName` (`>= 1`). */
  readonly duplicateCount: number
  /** All occurrences sharing this `targetName`. */
  readonly mergedSources: readonly SkillSourceOccurrence[]
}

export interface SkillScanWarning {
  readonly source: SkillSourceId
  readonly path?: string
  readonly message: string
}

export interface SkillScanResult {
  readonly scanId: string
  readonly items: readonly ScannedSkillItem[]
  readonly warnings: readonly SkillScanWarning[]
}

export interface SkillImportSelection {
  readonly itemId: string
  readonly conflictAction?: SkillConflictAction
  readonly targetName?: string
}

export interface SkillImportItemResult {
  readonly itemId: string
  readonly source: SkillSourceId
  readonly targetName: string
  readonly action: 'imported' | 'overwritten' | 'renamed' | 'skipped' | 'failed'
  readonly targetDir?: string
  readonly error?: string
}

export interface SkillImportBatchResult {
  readonly results: readonly SkillImportItemResult[]
  readonly summary: {
    readonly imported: number
    readonly overwritten: number
    readonly renamed: number
    readonly skipped: number
    readonly failed: number
  }
}

export interface NormalizedFrontmatterResult {
  readonly ok: boolean
  readonly rawName: string
  readonly targetName: string
  readonly description: string
  readonly migratedKeys: readonly string[]
  readonly normalizedContent?: string
  readonly invalidReason?: string
}

/** Normalize an arbitrary skill identifier into DSH-valid kebab-case (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). */
export function normalizeSkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return cleaned
}

function isSafePathEntryName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false
  if (WINDOWS_RESERVED_NAME_RE.test(name)) return false
  return true
}

function parseScalarBool(rawValue: string): boolean | undefined {
  const v = rawValue.trim().replace(/^['"]|['"]$/g, '').toLowerCase()
  if (v === 'true' || v === 'yes' || v === 'on' || v === '1') return true
  if (v === 'false' || v === 'no' || v === 'off' || v === '0') return false
  return undefined
}

function unquoteYamlScalar(rawValue: string): string {
  const v = rawValue.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string
    } catch {
      return v.slice(1, -1)
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'")
  }
  return v
}

function formatYamlScalar(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value)) return value
  return JSON.stringify(value)
}

interface FrontmatterEntry {
  readonly key: string | null // null for comments / blank / continuation lines
  readonly rawLines: string[]
  readonly scalarValue?: string
  readonly isBlockScalar?: boolean
}

function parseFrontmatterEntries(fmLines: readonly string[]): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = []
  let i = 0
  while (i < fmLines.length) {
    const line = fmLines[i]!
    const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line)
    if (!m) {
      entries.push({ key: null, rawLines: [line] })
      i += 1
      continue
    }
    const key = m[1]!
    const rest = m[2]!.trim()
    const rawLines = [line]
    const isBlockScalar = /^[|>][+-]?\d*$/.test(rest)

    // Collect indented continuation lines (for block scalars, nested maps/lists, or wrapped scalars)
    let j = i + 1
    while (j < fmLines.length) {
      const nextLine = fmLines[j]!
      if (nextLine.length === 0) {
        if (isBlockScalar) {
          rawLines.push(nextLine)
          j += 1
          continue
        }
        break
      }
      if (/^[ \t]/.test(nextLine)) {
        rawLines.push(nextLine)
        j += 1
        continue
      }
      break
    }

    let scalarValue: string | undefined
    if (isBlockScalar) {
      const contentLines = rawLines.slice(1).map((l) => l.replace(/^[ \t]+/, ''))
      scalarValue = contentLines.join(' ').trim()
    } else if (rest.length > 0) {
      scalarValue = unquoteYamlScalar(rest)
    } else if (rawLines.length > 1) {
      // Nested object or YAML list — preserve rawLines verbatim
      scalarValue = undefined
    } else {
      scalarValue = ''
    }

    entries.push({
      key,
      rawLines,
      ...(scalarValue !== undefined ? { scalarValue } : {}),
      isBlockScalar,
    })
    i = j
  }
  return entries
}

/**
 * Normalize ONLY the YAML frontmatter header of `SKILL.md`, preserving UTF-8
 * body content byte-for-byte and keeping all unknown valid frontmatter fields.
 */
export function normalizeSkillFrontmatter(
  rawContent: string,
  fallbackDirName: string,
  overrideTargetName?: string,
): NormalizedFrontmatterResult {
  const withoutBom = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent
  const lineEnding = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const firstNl = withoutBom.indexOf('\n')
  if (firstNl < 0) {
    return {
      ok: false,
      rawName: fallbackDirName,
      targetName: normalizeSkillName(overrideTargetName ?? fallbackDirName),
      description: '',
      migratedKeys: [],
      invalidReason: 'missing_frontmatter',
    }
  }
  const firstLine = withoutBom.slice(0, firstNl).replace(/\r$/, '')
  if (firstLine !== '---') {
    return {
      ok: false,
      rawName: fallbackDirName,
      targetName: normalizeSkillName(overrideTargetName ?? fallbackDirName),
      description: '',
      migratedKeys: [],
      invalidReason: 'missing_frontmatter',
    }
  }

  // Locate closing `---` line while capturing exact byte offset of the body.
  let lineStart = firstNl + 1
  let closingLineStart = -1
  let bodyStart = -1
  while (lineStart <= withoutBom.length) {
    const nextNl = withoutBom.indexOf('\n', lineStart)
    const lineEnd = nextNl < 0 ? withoutBom.length : nextNl
    const candidate = withoutBom.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (candidate === '---') {
      closingLineStart = lineStart
      bodyStart = nextNl < 0 ? withoutBom.length : nextNl + 1
      break
    }
    if (nextNl < 0) break
    lineStart = nextNl + 1
  }

  if (closingLineStart < 0 || bodyStart < 0) {
    return {
      ok: false,
      rawName: fallbackDirName,
      targetName: normalizeSkillName(overrideTargetName ?? fallbackDirName),
      description: '',
      migratedKeys: [],
      invalidReason: 'unclosed_frontmatter',
    }
  }

  const rawFmBlock = withoutBom.slice(firstNl + 1, closingLineStart).replace(/\r?\n$/, '')
  const bodyExact = withoutBom.slice(bodyStart)
  const fmLines = rawFmBlock.length === 0 ? [] : rawFmBlock.split(/\r?\n/)
  const entries = parseFrontmatterEntries(fmLines)

  let rawName = ''
  let description = ''
  let hasCanonicalDisableModel = false
  let hasCanonicalUserInvocable = false

  for (const e of entries) {
    if (e.key === 'name' && typeof e.scalarValue === 'string') rawName = e.scalarValue
    if (e.key === 'description' && typeof e.scalarValue === 'string') description = e.scalarValue
    if (e.key === 'disable-model-invocation') hasCanonicalDisableModel = true
    if (e.key === 'user-invocable') hasCanonicalUserInvocable = true
  }

  const effectiveRawName = rawName.trim() || fallbackDirName
  const targetName = normalizeSkillName(overrideTargetName ?? effectiveRawName)

  if (!description || description.trim().length === 0) {
    return {
      ok: false,
      rawName: effectiveRawName,
      targetName,
      description: '',
      migratedKeys: [],
      invalidReason: 'missing_description',
    }
  }

  if (!targetName || !SKILL_NAME_RE.test(targetName)) {
    return {
      ok: false,
      rawName: effectiveRawName,
      targetName,
      description: description.trim(),
      migratedKeys: [],
      invalidReason: 'invalid_name',
    }
  }

  const migratedKeys: string[] = []
  const outLines: string[] = []
  let wroteName = false

  for (const e of entries) {
    if (e.key === 'name') {
      wroteName = true
      outLines.push(`name: ${formatYamlScalar(targetName)}`)
      continue
    }
    if (e.key === 'disableModelInvocation') {
      migratedKeys.push('disableModelInvocation')
      if (!hasCanonicalDisableModel) {
        const parsedBool = parseScalarBool(e.scalarValue ?? '')
        if (parsedBool !== undefined) {
          outLines.push(`disable-model-invocation: ${String(parsedBool)}`)
          hasCanonicalDisableModel = true
        }
      }
      continue
    }
    if (e.key === 'modelInvocable') {
      migratedKeys.push('modelInvocable')
      if (!hasCanonicalDisableModel) {
        const parsedBool = parseScalarBool(e.scalarValue ?? '')
        if (parsedBool !== undefined) {
          // `modelInvocable: false` -> `disable-model-invocation: true`
          outLines.push(`disable-model-invocation: ${String(!parsedBool)}`)
          hasCanonicalDisableModel = true
        }
      }
      continue
    }
    if (e.key === 'userInvocable') {
      migratedKeys.push('userInvocable')
      if (!hasCanonicalUserInvocable) {
        const parsedBool = parseScalarBool(e.scalarValue ?? '')
        if (parsedBool !== undefined) {
          outLines.push(`user-invocable: ${String(parsedBool)}`)
          hasCanonicalUserInvocable = true
        }
      }
      continue
    }
    outLines.push(...e.rawLines)
  }

  if (!wroteName) {
    outLines.unshift(`name: ${formatYamlScalar(targetName)}`)
  }

  const normalizedHeader = `---${lineEnding}${outLines.join(lineEnding)}${lineEnding}---${lineEnding}`
  return {
    ok: true,
    rawName: effectiveRawName,
    targetName,
    description: description.trim(),
    migratedKeys,
    normalizedContent: `${normalizedHeader}${bodyExact}`,
  }
}

export interface CopyDirStats {
  readonly fileCount: number
  readonly totalBytes: number
}

/**
 * Recursively copy a skill directory without ever using `fs.cp`:
 * - Layer-by-layer `lstat` permitting ONLY regular files & directories (refuses ALL symlinks)
 * - Rejects `..`, path separators, NUL, and Windows reserved device names (`CON`, `NUL`, etc.)
 * - Reads files with `O_NOFOLLOW` + bigint `(dev, ino)` verification via `readFileBounded`
 * - Enforces hard budgets (<= 10 MiB total, <= 100 files, <= 2 MiB single file, depth <= 5)
 */
export async function copyDirSafely(
  srcDir: string,
  destDir: string,
  limits: {
    readonly maxTotalBytes?: number
    readonly maxFiles?: number
    readonly maxSingleFileBytes?: number
    readonly maxDepth?: number
  } = {},
): Promise<CopyDirStats> {
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_SKILL_TOTAL_BYTES
  const maxFiles = limits.maxFiles ?? MAX_SKILL_FILES
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? MAX_SKILL_SINGLE_FILE_BYTES
  const maxDepth = limits.maxDepth ?? MAX_SKILL_DEPTH

  const srcAbs = resolve(srcDir)
  const srcLst = await lstat(srcAbs)
  if (srcLst.isSymbolicLink()) {
    throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink skill directory: ${srcAbs}`)
  }
  if (!srcLst.isDirectory()) {
    throw new SecurityError('NOT_A_DIRECTORY', `Skill source is not a directory: ${srcAbs}`)
  }
  const realSrcRoot = await realpath(srcAbs)
  await mkdir(destDir, { recursive: true })

  let fileCount = 0
  let totalBytes = 0

  async function walkCopy(curSrc: string, curDest: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      throw new SecurityError('SKILL_DEPTH_LIMIT', `Skill directory exceeds maximum depth (${maxDepth})`)
    }
    const entries = await readdir(curSrc, { withFileTypes: true })
    for (const entry of entries) {
      if (!isSafePathEntryName(entry.name)) {
        throw new SecurityError('UNSAFE_FILENAME', `Refusing unsafe skill entry name: ${entry.name}`)
      }
      const srcPath = join(curSrc, entry.name)
      const destPath = join(curDest, entry.name)
      const lst = await lstat(srcPath)
      if (lst.isSymbolicLink()) {
        throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink inside skill directory: ${srcPath}`)
      }
      if (lst.isDirectory()) {
        if (depth + 1 > maxDepth) {
          throw new SecurityError('SKILL_DEPTH_LIMIT', `Skill directory exceeds maximum depth (${maxDepth})`)
        }
        await mkdir(destPath, { recursive: true })
        await walkCopy(srcPath, destPath, depth + 1)
      } else if (lst.isFile()) {
        fileCount += 1
        if (fileCount > maxFiles) {
          throw new SecurityError('SKILL_FILE_LIMIT', `Skill exceeds maximum file count (${maxFiles})`)
        }
        const bytes = await readFileBounded(srcPath, maxSingleFileBytes, realSrcRoot)
        totalBytes += bytes.length
        if (totalBytes > maxTotalBytes) {
          throw new SecurityError('SKILL_SIZE_LIMIT', `Skill exceeds maximum total size (${maxTotalBytes} bytes)`)
        }
        await writeFile(destPath, bytes, { mode: 0o644 })
      } else {
        throw new SecurityError('UNSAFE_FILE_TYPE', `Refusing non-regular filesystem entry: ${srcPath}`)
      }
    }
  }

  await walkCopy(realSrcRoot, destDir, 0)
  return { fileCount, totalBytes }
}

async function measureSkillDirSafe(
  srcDir: string,
  options: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number } = {},
): Promise<{ readonly ok: boolean; readonly fileCount: number; readonly totalBytes: number; readonly error?: string }> {
  let fileCount = 0
  let totalBytes = 0
  const checkBudget = (): void => {
    if (options.signal?.aborted) {
      throw new SecurityError('SCAN_ABORTED', 'Skill scan cancelled')
    }
    if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
      throw new SecurityError('NETWORK_TIMEOUT', 'Skill scan timed out')
    }
  }
  const raceOpts = (label: string) => ({
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.deadlineAtMs !== undefined ? { deadlineAtMs: options.deadlineAtMs } : {}),
    label,
  })
  try {
    checkBudget()
    const srcLst = await raceWithAbortAndDeadline(lstat(srcDir), raceOpts(`Inspect skill dir (${srcDir})`))
    checkBudget()
    if (srcLst.isSymbolicLink() || !srcLst.isDirectory()) {
      return { ok: false, fileCount: 0, totalBytes: 0, error: 'symlink_or_not_dir' }
    }
    const visit = async (dir: string, depth: number): Promise<void> => {
      checkBudget()
      if (depth > MAX_SKILL_DEPTH) {
        throw new SecurityError('SKILL_DEPTH_LIMIT', `Skill exceeds max depth ${MAX_SKILL_DEPTH}`)
      }
      const entries = await raceWithAbortAndDeadline(
        readdir(dir, { withFileTypes: true }),
        raceOpts(`Read skill dir (${dir})`),
      )
      checkBudget()
      for (const entry of entries) {
        checkBudget()
        if (!isSafePathEntryName(entry.name)) {
          throw new SecurityError('UNSAFE_FILENAME', `Unsafe filename: ${entry.name}`)
        }
        const full = join(dir, entry.name)
        const lst = await raceWithAbortAndDeadline(lstat(full), raceOpts(`Inspect skill entry (${full})`))
        checkBudget()
        if (lst.isSymbolicLink()) {
          throw new SecurityError('SYMLINK_ESCAPE', `Contains symlink: ${entry.name}`)
        }
        if (lst.isDirectory()) {
          if (depth + 1 > MAX_SKILL_DEPTH) {
            throw new SecurityError('SKILL_DEPTH_LIMIT', `Skill exceeds max depth ${MAX_SKILL_DEPTH}`)
          }
          await visit(full, depth + 1)
        } else if (lst.isFile()) {
          fileCount += 1
          if (fileCount > MAX_SKILL_FILES) {
            throw new SecurityError('SKILL_FILE_LIMIT', `Exceeds ${MAX_SKILL_FILES} files`)
          }
          if (lst.size > MAX_SKILL_SINGLE_FILE_BYTES) {
            throw new SecurityError('SKILL_SINGLE_FILE_LIMIT', `Single file exceeds 2 MiB: ${entry.name}`)
          }
          totalBytes += lst.size
          if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
            throw new SecurityError('SKILL_SIZE_LIMIT', `Total size exceeds 10 MiB`)
          }
        } else {
          throw new SecurityError('UNSAFE_FILE_TYPE', `Unsupported file type: ${entry.name}`)
        }
      }
    }
    await visit(srcDir, 0)
    return { ok: true, fileCount, totalBytes }
  } catch (err) {
    if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
      throw err
    }
    return {
      ok: false,
      fileCount,
      totalBytes,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

interface InternalSkillCandidate extends ScannedSkillItem {
  readonly normalizedSkillMd?: string
}

interface CachedSkillScan {
  readonly createdAt: number
  readonly dshHome: string
  readonly items: Map<string, InternalSkillCandidate>
}

export interface ScanSkillsOptions {
  readonly dshHome?: string
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly customDir?: string
  readonly signal?: AbortSignal
  readonly networkProbeTimeoutMs?: number
}

export interface ImportSkillsOptions {
  readonly dshHome: string
  readonly scanId: string
  readonly selections: readonly SkillImportSelection[]
  /** Optional rename override for testing atomic rollback. */
  readonly renameImpl?: (oldPath: string, newPath: string) => Promise<void>
  /** Optional rollback rename override for testing restore failure handling. */
  readonly rollbackRenameImpl?: (oldPath: string, newPath: string) => Promise<void>
}

export class SkillImportManager {
  private readonly scans = new Map<string, CachedSkillScan>()

  private pruneExpiredScans(): void {
    const now = Date.now()
    for (const [id, entry] of this.scans.entries()) {
      if (now - entry.createdAt > SCAN_CACHE_TTL_MS) {
        this.scans.delete(id)
      }
    }
    while (this.scans.size > MAX_CACHED_SCANS) {
      const oldest = this.scans.keys().next().value
      if (!oldest) break
      this.scans.delete(oldest)
    }
  }

  async scan(options: ScanSkillsOptions = {}): Promise<SkillScanResult> {
    this.pruneExpiredScans()
    const checkAborted = (): void => {
      if (options.signal?.aborted) {
        throw new SecurityError('SCAN_ABORTED', 'Skill scan cancelled')
      }
    }
    checkAborted()

    const homeDir = options.homeDir ?? homedir()
    const safeHomeDir = sanitizeAutoBaseDir(homeDir)
    const env = options.env ?? process.env
    const dshHome = resolveEffectiveDshHome({ dshHome: options.dshHome, homeDir, env })
    const warnings: SkillScanWarning[] = []
    const probeTimeoutMs = options.networkProbeTimeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS
    const scanDeadlineAt = Date.now() + (
      options.networkProbeTimeoutMs !== undefined
        ? Math.max(options.networkProbeTimeoutMs, 1)
        : DEFAULT_WALK_DEADLINE_MS
    )
    const checkBudget = (): void => {
      checkAborted()
      if (Date.now() >= scanDeadlineAt) {
        throw new SecurityError('NETWORK_TIMEOUT', 'Skill scan exceeded timeout budget')
      }
    }

    const targetSkillsDir = dshHome ? join(dshHome, 'skills') : null
    const existingTargetNames = new Set<string>()
    if (targetSkillsDir) {
      try {
        const existingEntries = await raceWithAbortAndDeadline(
          readdir(targetSkillsDir, { withFileTypes: true }),
          {
            ...(options.signal ? { signal: options.signal } : {}),
            deadlineAtMs: scanDeadlineAt,
            label: `Read target skills dir (${targetSkillsDir})`,
          },
        )
        for (const e of existingEntries) {
          if (e.isDirectory()) existingTargetNames.add(e.name.toLowerCase())
        }
      } catch (err) {
        if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
          throw err
        }
        // Target skills dir may not exist yet.
      }
    }

    // Native `~/.agents/skills` and `$DSH_AGENTS_HOME/skills` roots (already natively loaded by DSH)
    const nativeAgentsCandidates: string[] = safeHomeDir ? [join(safeHomeDir, '.agents', 'skills')] : []
    const dshAgentsHome = getSafeAutoEnvPath(env, 'DSH_AGENTS_HOME')
    if (dshAgentsHome) nativeAgentsCandidates.push(join(dshAgentsHome, 'skills'))
    const nativeAgentsRoots = await dedupExistingRealDirs(nativeAgentsCandidates, {
      allowUnc: false,
      throwOnAbort: true,
      timeoutMs: probeTimeoutMs,
      deadlineAtMs: scanDeadlineAt,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    const nativeSkillNames = new Set<string>()

    const rootsToScan: Array<{ source: SkillSourceId; dir: string; isNativeAgents: boolean; allowUnc: boolean }> = []
    const seenRootKeys = new Set<string>()
    const targetSkillsKey = targetSkillsDir ? normalizePathForCompare(resolve(targetSkillsDir)) : null
    const addRoot = (source: SkillSourceId, dir: string, isNativeAgents = false, allowUnc = false) => {
      const k = normalizePathForCompare(dir)
      if (seenRootKeys.has(k)) return
      // Never scan target `$DSH_HOME/skills` as an import source.
      if (targetSkillsKey !== null && k === targetSkillsKey) return
      seenRootKeys.add(k)
      rootsToScan.push({ source, dir, isNativeAgents, allowUnc })
    }

    // First register native ~/.agents/skills roots so we know which skills DSH already loads natively.
    for (const nr of nativeAgentsRoots) {
      addRoot('agents-native', nr, true, false)
    }

    if (options.customDir) {
      const safeCustom = await assertSafeScanRoot(options.customDir, {
        allowUnc: true,
        rejectTraversal: true,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: probeTimeoutMs,
        deadlineAtMs: scanDeadlineAt,
      })
      addRoot('custom', safeCustom, false, true)
    } else {
      const claudeCfgEnv = getSafeAutoEnvPath(env, 'CLAUDE_CONFIG_DIR')
      const codexHomeEnv = getSafeAutoEnvPath(env, 'CODEX_HOME')
      const xdgCfgEnv = getSafeAutoEnvPath(env, 'XDG_CONFIG_HOME')
      const piAgentEnv = getSafeAutoEnvPath(env, 'PI_CODING_AGENT_DIR')
      const ompAgentEnv = getSafeAutoEnvPath(env, 'OMP_AGENT_DIR')
      const ompCfgEnv = getSafeAutoEnvPath(env, 'OMP_CONFIG_DIR')
      const sourceDefs: Array<{ source: SkillSourceId; candidates: string[] }> = [
        {
          source: 'claude-code',
          candidates: [
            ...(claudeCfgEnv ? [join(claudeCfgEnv, 'skills')] : []),
            ...(safeHomeDir ? [join(safeHomeDir, '.claude', 'skills')] : []),
          ],
        },
        {
          source: 'codex',
          candidates: [
            ...(codexHomeEnv ? [join(codexHomeEnv, 'skills')] : []),
            ...(safeHomeDir ? [join(safeHomeDir, '.codex', 'skills')] : []),
          ],
        },
        {
          source: 'cursor',
          candidates: safeHomeDir ? [join(safeHomeDir, '.cursor', 'skills')] : [],
        },
        {
          source: 'opencode',
          candidates: [
            ...(xdgCfgEnv ? [join(xdgCfgEnv, 'opencode', 'skills')] : []),
            ...(safeHomeDir ? [join(safeHomeDir, '.config', 'opencode', 'skills')] : []),
          ],
        },
        {
          source: 'pi',
          candidates: [
            ...(piAgentEnv ? [join(piAgentEnv, 'skills')] : []),
            ...(safeHomeDir ? [join(safeHomeDir, '.pi', 'agent', 'skills')] : []),
          ],
        },
        {
          source: 'omp',
          candidates: [
            ...(ompAgentEnv ? [join(ompAgentEnv, 'skills')] : []),
            ...(ompCfgEnv ? [join(ompCfgEnv, 'agent', 'skills')] : []),
            ...(safeHomeDir
              ? [
                  join(safeHomeDir, '.omp', 'agent', 'skills'),
                  join(safeHomeDir, '.omp', 'managed-skills'),
                  ...(await listOmpProfileDirs(join(safeHomeDir, '.omp'))).map((p) => join(p, 'agent', 'skills')),
                ]
              : []),
          ],
        },
        {
          source: 'antigravity',
          candidates: safeHomeDir ? [join(safeHomeDir, '.gemini', 'antigravity', 'skills')] : [],
        },
      ]

      for (const def of sourceDefs) {
        checkAborted()
        const dirs = await dedupExistingRealDirs(def.candidates, {
          allowUnc: false,
          throwOnAbort: true,
          timeoutMs: probeTimeoutMs,
          deadlineAtMs: scanDeadlineAt,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        for (const d of dirs) addRoot(def.source, d, false, false)
      }

      // Include enabled L3 custom directories from `$DSH_HOME/import.json` (re-verifying `displayPath` against symlinks, B1)
      let importCfg: Awaited<ReturnType<typeof loadImportConfig>> | undefined
      if (dshHome) {
        try {
          importCfg = await loadImportConfig(dshHome, { ...(options.signal ? { signal: options.signal } : {}) })
        } catch (err) {
          if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
          warnings.push({
            source: 'custom',
            path: join(dshHome, 'import.json'),
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
      if (importCfg) {
        const enabledSaved = await dedupExistingRealDirs(
          importCfg.sources.filter((s) => s.enabled && s.kind === 'directory').map((s) => s.displayPath),
          {
            allowUnc: true,
            throwOnAbort: true,
            ...(options.signal ? { signal: options.signal } : {}),
            timeoutMs: probeTimeoutMs,
            deadlineAtMs: scanDeadlineAt,
            onError: (rawPath, err) => {
              warnings.push({
                source: 'custom',
                path: rawPath,
                message: err instanceof Error ? err.message : String(err),
              })
            },
          },
        )
        for (const sd of enabledSaved) {
          addRoot('custom', sd, false, true)
          const nested = await dedupExistingRealDirs([join(sd, 'skills')], {
            allowUnc: true,
            throwOnAbort: true,
            ...(options.signal ? { signal: options.signal } : {}),
            timeoutMs: probeTimeoutMs,
            deadlineAtMs: scanDeadlineAt,
          })
          for (const nd of nested) addRoot('custom', nd, false, true)
        }
      }
    }

    const itemsMap = new Map<string, InternalSkillCandidate>()
    const seenSkillDirs = new Set<string>()

    const inspectSkillDirectory = async (
      source: SkillSourceId,
      skillDir: string,
      isNativeAgents: boolean,
    ): Promise<void> => {
      checkBudget()
      const dirKey = normalizePathForCompare(skillDir)
      if (seenSkillDirs.has(dirKey)) return
      seenSkillDirs.add(dirKey)

      const skillMdPath = join(skillDir, 'SKILL.md')
      let mdBuf: Buffer
      try {
        mdBuf = await readFileBounded(skillMdPath, MAX_SKILL_SINGLE_FILE_BYTES, skillDir, undefined, {
          ...(options.signal ? { signal: options.signal } : {}),
          deadlineAtMs: scanDeadlineAt,
        })
      } catch (err) {
        if (err instanceof SecurityError && (err.code === 'SCAN_ABORTED' || err.code === 'NETWORK_TIMEOUT')) {
          throw err
        }
        return
      }
      checkBudget()

      const fallbackDirName = basename(skillDir)
      const norm = normalizeSkillFrontmatter(mdBuf.toString('utf8'), fallbackDirName)
      const measured = await measureSkillDirSafe(skillDir, {
        ...(options.signal ? { signal: options.signal } : {}),
        deadlineAtMs: scanDeadlineAt,
      })
      checkBudget()

      const itemId = `sk-${createHash('sha256').update(`${source}:${dirKey}`).digest('hex').slice(0, 14)}`
      let status: SkillItemStatus
      let invalidReason: string | undefined

      if (!norm.ok) {
        status = 'invalid'
        invalidReason = norm.invalidReason
      } else if (!measured.ok) {
        status = 'invalid'
        invalidReason = measured.error ?? 'security_check_failed'
      } else if (isNativeAgents) {
        status = 'already_loaded'
        nativeSkillNames.add(norm.targetName)
      } else if (nativeSkillNames.has(norm.targetName)) {
        status = 'already_loaded'
      } else if (existingTargetNames.has(norm.targetName)) {
        status = 'conflict'
      } else {
        status = 'new'
      }

      const targetName = norm.targetName || normalizeSkillName(fallbackDirName)
      const selfOccurrence: SkillSourceOccurrence = {
        itemId,
        source,
        sourceDir: skillDir,
        status,
        fileCount: measured.fileCount,
        totalBytes: measured.totalBytes,
      }

      itemsMap.set(itemId, {
        itemId,
        source,
        sourceDir: skillDir,
        rawName: norm.rawName,
        targetName,
        description: norm.description,
        status,
        ...(invalidReason ? { invalidReason } : {}),
        migratedKeys: norm.migratedKeys,
        fileCount: measured.fileCount,
        totalBytes: measured.totalBytes,
        duplicateCount: 1,
        mergedSources: [selfOccurrence],
        ...(norm.normalizedContent ? { normalizedSkillMd: norm.normalizedContent } : {}),
      })
    }

    let skillScanTimedOut = false
    for (const root of rootsToScan) {
      checkAborted()
      if (skillScanTimedOut || Date.now() >= scanDeadlineAt) {
        if (!skillScanTimedOut) {
          warnings.push({ source: root.source, path: root.dir, message: 'Skill scan exceeded timeout budget' })
          skillScanTimedOut = true
        }
        break
      }
      // Check if root itself is a skill directory containing SKILL.md
      try {
        const directMd = await runWithTimeoutAndAbort(
          async () => await lstat(join(root.dir, 'SKILL.md')),
          {
            timeoutMs: probeTimeoutMs,
            deadlineAtMs: scanDeadlineAt,
            ...(options.signal ? { signal: options.signal } : {}),
            label: `Inspect skill root (${root.dir})`,
          },
        )
        if (!directMd.isSymbolicLink() && directMd.isFile()) {
          await inspectSkillDirectory(root.source, root.dir, root.isNativeAgents)
          continue
        }
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
        if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
          warnings.push({ source: root.source, path: root.dir, message: err.message })
          skillScanTimedOut = true
          break
        }
        // Not a direct skill dir; enumerate children
      }

      let entries
      try {
        entries = await runWithTimeoutAndAbort(
          async () => await readdir(root.dir, { withFileTypes: true }),
          {
            timeoutMs: probeTimeoutMs,
            deadlineAtMs: scanDeadlineAt,
            ...(options.signal ? { signal: options.signal } : {}),
            label: `Read skill root (${root.dir})`,
          },
        )
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
        warnings.push({
          source: root.source,
          path: root.dir,
          message: err instanceof Error ? err.message : String(err),
        })
        if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
          skillScanTimedOut = true
          break
        }
        continue
      }

      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        checkAborted()
        if (Date.now() >= scanDeadlineAt) {
          warnings.push({ source: root.source, path: root.dir, message: 'Skill scan exceeded timeout budget' })
          skillScanTimedOut = true
          break
        }
        if (entry.name.startsWith('.') || !isSafePathEntryName(entry.name)) continue
        const childPath = join(root.dir, entry.name)
        try {
          const lst = await runWithTimeoutAndAbort(
            async () => await lstat(childPath),
            {
              timeoutMs: probeTimeoutMs,
              deadlineAtMs: scanDeadlineAt,
              ...(options.signal ? { signal: options.signal } : {}),
              label: `Inspect skill entry (${childPath})`,
            },
          )
          checkBudget()
          if (lst.isSymbolicLink() || !lst.isDirectory()) continue
          const realRaw = await runWithTimeoutAndAbort(
            async () => await realpath(childPath),
            {
              timeoutMs: probeTimeoutMs,
              deadlineAtMs: scanDeadlineAt,
              ...(options.signal ? { signal: options.signal } : {}),
              label: `Resolve skill entry (${childPath})`,
            },
          )
          checkBudget()
          const realChild = normalizeUserPath(realRaw, {
            allowUnc: root.allowUnc,
            rejectTraversal: true,
          })
          await inspectSkillDirectory(root.source, realChild, root.isNativeAgents)
        } catch (err) {
          if (err instanceof SecurityError && err.code === 'SCAN_ABORTED') throw err
          if (err instanceof SecurityError && err.code === 'NETWORK_TIMEOUT') {
            warnings.push({
              source: root.source,
              path: childPath,
              message: err.message,
            })
            skillScanTimedOut = true
            break
          }
          continue
        }
      }
    }

    // Merge duplicate skills sharing the same valid `targetName` across sources (`×n`),
    // keeping every raw `itemId` addressable in the server-side scan cache.
    const statusRank: Readonly<Record<SkillItemStatus, number>> = {
      already_loaded: 0,
      new: 1,
      conflict: 2,
      invalid: 3,
    }
    const sourceRank: Readonly<Record<SkillSourceId, number>> = {
      'agents-native': 0,
      'claude-code': 1,
      'codex': 2,
      'cursor': 3,
      'opencode': 4,
      'pi': 5,
      'omp': 6,
      'antigravity': 7,
      'custom': 8,
    }

    const groupedByKey = new Map<string, InternalSkillCandidate[]>()
    for (const candidate of itemsMap.values()) {
      const groupKey = candidate.targetName && SKILL_NAME_RE.test(candidate.targetName)
        ? candidate.targetName
        : `__invalid:${candidate.itemId}`
      const list = groupedByKey.get(groupKey) ?? []
      list.push(candidate)
      groupedByKey.set(groupKey, list)
    }

    const mergedPublicItems: ScannedSkillItem[] = []
    for (const group of groupedByKey.values()) {
      group.sort((a, b) =>
        (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9)
        || (sourceRank[a.source] ?? 99) - (sourceRank[b.source] ?? 99)
        || a.sourceDir.localeCompare(b.sourceDir),
      )
      const primary = group[0]!
      const occurrences: SkillSourceOccurrence[] = group.map((g) => ({
        itemId: g.itemId,
        source: g.source,
        sourceDir: g.sourceDir,
        status: g.status,
        fileCount: g.fileCount,
        totalBytes: g.totalBytes,
      }))
      const updatedPrimary: InternalSkillCandidate = {
        ...primary,
        duplicateCount: occurrences.length,
        mergedSources: occurrences,
      }
      itemsMap.set(primary.itemId, updatedPrimary)
      const { normalizedSkillMd: _omit, ...pub } = updatedPrimary
      mergedPublicItems.push(pub)
    }

    const scanId = randomUUID()
    this.scans.set(scanId, {
      createdAt: Date.now(),
      dshHome: dshHome ? resolve(dshHome) : '',
      items: itemsMap,
    })

    mergedPublicItems.sort((a, b) => a.targetName.localeCompare(b.targetName) || a.source.localeCompare(b.source))

    return { scanId, items: mergedPublicItems, warnings }
  }

  async importSkills(options: ImportSkillsOptions): Promise<SkillImportBatchResult> {
    this.pruneExpiredScans()
    const cached = this.scans.get(options.scanId)
    if (!cached) {
      throw new SecurityError('INVALID_SCAN_ID', 'Skill scan session expired or invalid; please scan again')
    }
    if (normalizePathForCompare(cached.dshHome) !== normalizePathForCompare(resolve(options.dshHome))) {
      throw new SecurityError('SCAN_SCOPE_MISMATCH', 'Skill scan session does not match current DSH home')
    }

    const renameOp = options.renameImpl ?? rename
    const rollbackRenameOp = options.rollbackRenameImpl ?? rename
    const dshHome = resolve(options.dshHome)
    const skillsRoot = join(dshHome, 'skills')
    const stagingRoot = join(dshHome, '.tmp-skill-import')
    await ensureSafeWriteTarget(dshHome, join(skillsRoot, '.probe'))
    await ensureSafeWriteTarget(dshHome, join(stagingRoot, '.probe'))

    const results: SkillImportItemResult[] = []
    let imported = 0
    let overwritten = 0
    let renamed = 0
    let skipped = 0
    let failed = 0

    for (const sel of options.selections) {
      const candidate = cached.items.get(sel.itemId)
      if (!candidate) {
        results.push({
          itemId: sel.itemId,
          source: 'custom',
          targetName: '',
          action: 'failed',
          error: 'Unknown skill itemId in scan session',
        })
        failed += 1
        continue
      }

      if (candidate.status === 'already_loaded') {
        results.push({
          itemId: candidate.itemId,
          source: candidate.source,
          targetName: candidate.targetName,
          action: 'skipped',
        })
        skipped += 1
        continue
      }

      if (candidate.status === 'invalid') {
        results.push({
          itemId: candidate.itemId,
          source: candidate.source,
          targetName: candidate.targetName,
          action: 'failed',
          error: candidate.invalidReason ?? 'Invalid skill',
        })
        failed += 1
        continue
      }

      const conflictAction: SkillConflictAction = sel.conflictAction ?? 'skip'
      const requestedName = sel.targetName ? normalizeSkillName(sel.targetName) : candidate.targetName
      if (!requestedName || !SKILL_NAME_RE.test(requestedName) || !isSafePathEntryName(requestedName)) {
        results.push({
          itemId: candidate.itemId,
          source: candidate.source,
          targetName: requestedName,
          action: 'failed',
          error: `Invalid target skill name: ${requestedName}`,
        })
        failed += 1
        continue
      }

      const lockKey = `skill-import:${dshHome}:${requestedName}`
      const itemRes = await withPathLock(lockKey, async (): Promise<SkillImportItemResult> => {
        const stageDir = join(stagingRoot, `stage-${randomUUID()}`)
        let backupDir: string | undefined
        let shouldCleanBackup = false
        try {
          let finalName = requestedName
          let targetDir = join(skillsRoot, finalName)
          let exists = false
          try {
            await stat(targetDir)
            exists = true
          } catch {
            exists = false
          }

          let wasRenamed = false
          let wasOverwritten = false

          if (exists) {
            if (conflictAction === 'skip') {
              return {
                itemId: candidate.itemId,
                source: candidate.source,
                targetName: finalName,
                action: 'skipped',
                targetDir,
              }
            }
            if (conflictAction === 'rename') {
              let foundName: string | undefined
              for (let n = 1; n <= 99; n += 1) {
                const suffix = n === 1 ? '-imported' : `-imported-${n}`
                const baseMax = 64 - suffix.length
                const alt = `${requestedName.slice(0, Math.max(1, baseMax)).replace(/-+$/, '')}${suffix}`
                const altDir = join(skillsRoot, alt)
                try {
                  await stat(altDir)
                } catch {
                  foundName = alt
                  targetDir = altDir
                  break
                }
              }
              if (!foundName) {
                throw new Error(`Could not allocate unique renamed skill directory for ${requestedName}`)
              }
              finalName = foundName
              wasRenamed = true
            } else if (conflictAction === 'overwrite') {
              wasOverwritten = true
            }
          }

          // 1. Copy entire skill directory into same-volume staging (outside $DSH_HOME/skills/)
          await copyDirSafely(candidate.sourceDir, stageDir)

          // 2. Normalize SKILL.md frontmatter for finalName (body untouched)
          const stagedSkillMdPath = join(stageDir, 'SKILL.md')
          const rawStagedMd = (await readFileBounded(stagedSkillMdPath, MAX_SKILL_SINGLE_FILE_BYTES, stageDir)).toString('utf8')
          const normalized = normalizeSkillFrontmatter(rawStagedMd, finalName, finalName)
          if (!normalized.ok || !normalized.normalizedContent) {
            throw new Error(`Skill frontmatter normalization failed: ${normalized.invalidReason ?? 'unknown'}`)
          }
          await writeFile(stagedSkillMdPath, normalized.normalizedContent, { encoding: 'utf8', mode: 0o644 })

          // 3. Re-read & verify staged SKILL.md before publishing into $DSH_HOME/skills/
          const reread = (await readFileBounded(stagedSkillMdPath, MAX_SKILL_SINGLE_FILE_BYTES, stageDir)).toString('utf8')
          const verified = normalizeSkillFrontmatter(reread, finalName)
          if (!verified.ok || verified.targetName !== finalName || verified.migratedKeys.length > 0) {
            throw new Error('Staged SKILL.md failed post-write verification')
          }

          // 4. Publish atomically with backup + automatic rollback on overwrite
          try {
            const targetLst = await lstat(targetDir)
            if (targetLst.isSymbolicLink()) {
              throw new SecurityError('SYMLINK_ESCAPE', `Refusing symlink target skill directory: ${targetDir}`)
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
          }

          if (wasOverwritten) {
            const candidateBackupDir = join(stagingRoot, `bak-${randomUUID()}`)
            await renameOp(targetDir, candidateBackupDir)
            backupDir = candidateBackupDir
          }

          try {
            await renameOp(stageDir, targetDir)
          } catch (publishErr) {
            if (backupDir) {
              try {
                await rollbackRenameOp(backupDir, targetDir)
                // Restore succeeded: backupDir has been moved back to targetDir.
                backupDir = undefined
              } catch (restoreErr) {
                // CRITICAL: Restore failed — NEVER delete backupDir in `finally`!
                // Preserve the sole backup on disk and include its exact path in the error.
                shouldCleanBackup = false
                const pubMsg = publishErr instanceof Error ? publishErr.message : String(publishErr)
                const resMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
                throw new Error(
                  `Failed to publish skill (${pubMsg}) and failed to restore original skill (${resMsg}); original backup preserved at: ${backupDir}`,
                )
              }
            }
            throw publishErr
          }

          if (backupDir) {
            shouldCleanBackup = true
            await rm(backupDir, { recursive: true, force: true }).catch(() => {})
            backupDir = undefined
          }

          return {
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: finalName,
            action: wasOverwritten ? 'overwritten' : (wasRenamed ? 'renamed' : 'imported'),
            targetDir,
          }
        } catch (err) {
          return {
            itemId: candidate.itemId,
            source: candidate.source,
            targetName: requestedName,
            action: 'failed',
            error: err instanceof Error ? err.message : String(err),
          }
        } finally {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {})
          if (backupDir && shouldCleanBackup) {
            await rm(backupDir, { recursive: true, force: true }).catch(() => {})
          }
        }
      })

      results.push(itemRes)
      if (itemRes.action === 'imported') imported += 1
      else if (itemRes.action === 'overwritten') overwritten += 1
      else if (itemRes.action === 'renamed') renamed += 1
      else if (itemRes.action === 'skipped') skipped += 1
      else failed += 1
    }

    return {
      results,
      summary: { imported, overwritten, renamed, skipped, failed },
    }
  }
}

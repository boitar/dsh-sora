/**
 * OMP (`oh-my-pi`) Coding Agent read-only JSONL provider.
 *
 * Scans `OMP_SESSION_DIR` or `~/.omp/agent/sessions/<encoded-cwd>/*.jsonl` (or `<customDir>`).
 * Compatible with Pi v1-v3 tree-structured JSONL (branch traceback via `id`/`parentId`,
 * toolCall/toolResult linking, header/entry `cwd` extraction, and hyphen-safe directory decoding).
 * Strictly read-only — never writes to source directories.
 *
 * @module @dsh-sora/dsh-session-import/providers/omp
 */

import { basename, dirname, join } from 'node:path'
import {
  dedupExistingRealDirs,
  listOmpProfileDirs,
  mergeAutoAndExplicitDirs,
  readJsonSessionDirPointer,
  type ResolvedProviderRootEntry,
} from '../core/discovery.ts'
import {
  getEnvCaseInsensitive,
  getSafeAutoEnvPath,
  readFileBounded,
  sanitizeAutoBaseDir,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import { normalizePathForCompare } from '../core/workspace-match.ts'
import type {
  DiscoveredSession,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'
import { decodePiDirName, extractCwdFromPiRecords, parsePiMessages, tracePiMainChain } from './pi.ts'

async function resolveOmpRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
  const probeOpts = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
  }
  if (ctx.resolvedRoots) {
    if (ctx.customDir) {
      return ctx.resolvedRoots.map((p) => ({ path: p, allowUnc: true }))
    }
    const explicitDirs = ctx.sharedExtraRoots && ctx.sharedExtraRoots.length > 0
      ? await dedupExistingRealDirs(ctx.sharedExtraRoots, { ...probeOpts, allowUnc: true })
      : []
    const explicitKeys = new Set(explicitDirs.map(normalizePathForCompare))
    return ctx.resolvedRoots.map((p) => ({ path: p, allowUnc: explicitKeys.has(normalizePathForCompare(p)) }))
  }
  if (ctx.customDir) {
    const dirs = await dedupExistingRealDirs([ctx.customDir], { ...probeOpts, allowUnc: true })
    return dirs.map((p) => ({ path: p, allowUnc: true }))
  }
  const candidates: string[] = []
  const envSessionDir = getSafeAutoEnvPath(ctx.env, 'OMP_SESSION_DIR')
  if (envSessionDir) candidates.push(envSessionDir)

  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  const envAgentDir = getSafeAutoEnvPath(ctx.env, 'OMP_AGENT_DIR')
  if (envAgentDir) {
    candidates.push(join(envAgentDir, 'sessions'))
    if (safeHomeDir) {
      const fromAgentSettings = await readJsonSessionDirPointer(join(envAgentDir, 'settings.json'), safeHomeDir)
      if (fromAgentSettings) candidates.push(fromAgentSettings)
    }
  }

  const envConfigDir = getSafeAutoEnvPath(ctx.env, 'OMP_CONFIG_DIR')
  if (envConfigDir) {
    const cfgAgent = join(envConfigDir, 'agent')
    candidates.push(join(cfgAgent, 'sessions'))
    if (safeHomeDir) {
      const fromCfgSettings = await readJsonSessionDirPointer(join(cfgAgent, 'settings.json'), safeHomeDir)
      if (fromCfgSettings) candidates.push(fromCfgSettings)
    }
  }

  if (safeHomeDir) {
    const defaultOmpRoot = join(safeHomeDir, '.omp')
    const envProfile = getEnvCaseInsensitive(ctx.env, 'OMP_PROFILE')
    if (envProfile && !envProfile.includes('/') && !envProfile.includes('\\') && envProfile !== '.' && envProfile !== '..') {
      const profAgent = join(defaultOmpRoot, 'profiles', envProfile, 'agent')
      candidates.push(join(profAgent, 'sessions'))
      const fromProfSettings = await readJsonSessionDirPointer(join(profAgent, 'settings.json'), safeHomeDir)
      if (fromProfSettings) candidates.push(fromProfSettings)
    }

    // Enumerate up to 32 non-symlink profiles under ~/.omp/profiles/*/agent/sessions
    const profileDirs = await listOmpProfileDirs(defaultOmpRoot)
    for (const profDir of profileDirs) {
      const profAgent = join(profDir, 'agent')
      candidates.push(join(profAgent, 'sessions'))
      const fromProfSettings = await readJsonSessionDirPointer(join(profAgent, 'settings.json'), safeHomeDir)
      if (fromProfSettings) candidates.push(fromProfSettings)
    }

    const defaultAgentDir = join(defaultOmpRoot, 'agent')
    const fromDefaultSettings = await readJsonSessionDirPointer(join(defaultAgentDir, 'settings.json'), safeHomeDir)
    if (fromDefaultSettings) candidates.push(fromDefaultSettings)
    candidates.push(join(defaultAgentDir, 'sessions'))
  }

  if (ctx.extraRootsBySource?.omp) candidates.push(...ctx.extraRootsBySource.omp)

  return await mergeAutoAndExplicitDirs(candidates, ctx.sharedExtraRoots ?? [], probeOpts)
}

export async function resolveOmpRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolveOmpRootEntries(ctx)).map((r) => r.path)
}

export const ompProvider: SessionProvider = {
  id: 'omp',

  resolveRoots: resolveOmpRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolveOmpRootEntries(ctx)
    const sessions: DiscoveredSession[] = []
    const seenFiles = new Set<string>()

    for (const { path: rootDir, allowUnc } of roots) {
      if (ctx.signal?.aborted) break
      const walked = await walkFilesSafelyWithMeta(
        rootDir,
        (_full, name) => name.endsWith('.jsonl'),
        {
          ...(allowUnc ? { allowUnc: true } : {}),
          ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
          ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.fsOps ? { fsOps: ctx.fsOps } : {}),
        },
      )
      if (walked.truncated) ctx.onTruncated?.()

      for (const filePath of walked.files) {
        if (seenFiles.has(filePath)) continue
        seenFiles.add(filePath)
        try {
          const raw = await readFileBounded(filePath, ctx.maxFileBytes, rootDir)
          const { records, badLines } = parseJsonlRecords(raw.toString('utf8'))
          if (badLines > 0) {
            ctx.warnings.push({
              source: 'omp',
              path: filePath,
              message: `Skipped ${badLines} malformed JSONL line(s)`,
            })
          }
          if (records.length === 0) continue

          const hasTreeMarkers = records.some((r) =>
            r.type === 'session'
            || (r.type === 'message' && typeof r.message === 'object')
            || typeof r.parentId === 'string'
            || r.parentId === null,
          )
          if (!hasTreeMarkers) continue

          const { header, chain } = tracePiMainChain(records)
          const messages = parsePiMessages(chain)
          if (messages.length === 0) continue

          const parentFolder = basename(dirname(filePath))
          const cwd = extractCwdFromPiRecords(header, records) ?? decodePiDirName(parentFolder)
          const sourceSessionId = (typeof header?.id === 'string' && header.id.length > 0)
            ? header.id
            : basename(filePath, '.jsonl')
          const createdAt = normalizeTimestamp(header?.timestamp ?? header?.createdAt, messages[0]!.timestamp)
          const updatedAt = messages[messages.length - 1]!.timestamp
          const title = deriveTitle(header?.title ?? header?.name, messages, sourceSessionId)

          sessions.push({
            source: 'omp',
            sourceSessionId,
            title,
            ...(cwd ? { cwd } : {}),
            createdAt,
            updatedAt,
            sourcePaths: [filePath],
            messages,
            metadata: { formatVersion: header?.version ?? 1, providerFlavor: 'omp' },
          })
        } catch (err) {
          ctx.warnings.push({
            source: 'omp',
            path: filePath,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    return sessions
  },
}

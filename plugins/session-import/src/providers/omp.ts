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
  readJsonSessionDirPointer,
} from '../core/discovery.ts'
import {
  getEnvCaseInsensitive,
  readFileBounded,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import type {
  DiscoveredSession,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'
import { decodePiDirName, extractCwdFromPiRecords, parsePiMessages, tracePiMainChain } from './pi.ts'

export async function resolveOmpRoots(ctx: ProviderScanContext): Promise<string[]> {
  if (ctx.resolvedRoots) {
    return [...ctx.resolvedRoots]
  }
  if (ctx.customDir) {
    return await dedupExistingRealDirs([ctx.customDir], { allowUnc: true, ...(ctx.signal ? { signal: ctx.signal } : {}) })
  }
  const candidates: string[] = []
  const envSessionDir = getEnvCaseInsensitive(ctx.env, 'OMP_SESSION_DIR')
  if (envSessionDir) candidates.push(envSessionDir)

  const envAgentDir = getEnvCaseInsensitive(ctx.env, 'OMP_AGENT_DIR')
  if (envAgentDir) {
    candidates.push(join(envAgentDir, 'sessions'))
    const fromAgentSettings = await readJsonSessionDirPointer(join(envAgentDir, 'settings.json'), ctx.homeDir)
    if (fromAgentSettings) candidates.push(fromAgentSettings)
  }

  const envConfigDir = getEnvCaseInsensitive(ctx.env, 'OMP_CONFIG_DIR')
  if (envConfigDir) {
    const cfgAgent = join(envConfigDir, 'agent')
    candidates.push(join(cfgAgent, 'sessions'))
    const fromCfgSettings = await readJsonSessionDirPointer(join(cfgAgent, 'settings.json'), ctx.homeDir)
    if (fromCfgSettings) candidates.push(fromCfgSettings)
  }

  const defaultOmpRoot = join(ctx.homeDir, '.omp')
  const envProfile = getEnvCaseInsensitive(ctx.env, 'OMP_PROFILE')
  if (envProfile && !envProfile.includes('/') && !envProfile.includes('\\') && envProfile !== '.' && envProfile !== '..') {
    const profAgent = join(defaultOmpRoot, 'profiles', envProfile, 'agent')
    candidates.push(join(profAgent, 'sessions'))
    const fromProfSettings = await readJsonSessionDirPointer(join(profAgent, 'settings.json'), ctx.homeDir)
    if (fromProfSettings) candidates.push(fromProfSettings)
  }

  // Enumerate up to 32 non-symlink profiles under ~/.omp/profiles/*/agent/sessions
  const profileDirs = await listOmpProfileDirs(defaultOmpRoot)
  for (const profDir of profileDirs) {
    const profAgent = join(profDir, 'agent')
    candidates.push(join(profAgent, 'sessions'))
    const fromProfSettings = await readJsonSessionDirPointer(join(profAgent, 'settings.json'), ctx.homeDir)
    if (fromProfSettings) candidates.push(fromProfSettings)
  }

  const defaultAgentDir = join(defaultOmpRoot, 'agent')
  const fromDefaultSettings = await readJsonSessionDirPointer(join(defaultAgentDir, 'settings.json'), ctx.homeDir)
  if (fromDefaultSettings) candidates.push(fromDefaultSettings)
  candidates.push(join(defaultAgentDir, 'sessions'))

  if (ctx.extraRootsBySource?.omp) candidates.push(...ctx.extraRootsBySource.omp)
  if (ctx.sharedExtraRoots) candidates.push(...ctx.sharedExtraRoots)

  return await dedupExistingRealDirs(candidates)
}

export const ompProvider: SessionProvider = {
  id: 'omp',

  resolveRoots: resolveOmpRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolveOmpRoots(ctx)
    const sessions: DiscoveredSession[] = []
    const seenFiles = new Set<string>()

    for (const rootDir of roots) {
      const walked = await walkFilesSafelyWithMeta(
        rootDir,
        (_full, name) => name.endsWith('.jsonl'),
        {
          ...(ctx.walkMaxFiles !== undefined ? { maxFiles: ctx.walkMaxFiles } : {}),
          ...(ctx.walkDeadlineMs !== undefined ? { deadlineMs: ctx.walkDeadlineMs } : {}),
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

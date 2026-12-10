/**
 * OMP (`oh-my-pi`) Coding Agent read-only JSONL provider.
 *
 * Scans `OMP_SESSION_DIR` or `~/.omp/agent/sessions/<encoded-cwd>/*.jsonl` (or `<customDir>`).
 * Compatible with Pi v1-v3 tree-structured JSONL (branch traceback via `id`/`parentId`,
 * toolCall/toolResult linking, header/entry `cwd` extraction, and hyphen-safe directory decoding).
 * Strictly read-only — never writes to source directories.
 *
 * @module @dsh-mygo/dsh-session-import/providers/omp
 */

import { basename, dirname, join } from 'node:path'
import { readFileBounded, walkFilesSafely } from '../core/security.ts'
import type {
  DiscoveredSession,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'
import { decodePiDirName, extractCwdFromPiRecords, parsePiMessages, tracePiMainChain } from './pi.ts'

export const ompProvider: SessionProvider = {
  id: 'omp',

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const rootDir = ctx.customDir
      ?? (ctx.env.OMP_SESSION_DIR?.trim()
        || join(ctx.homeDir, '.omp', 'agent', 'sessions'))

    const files = await walkFilesSafely(rootDir, (_full, name) => name.endsWith('.jsonl'))
    const sessions: DiscoveredSession[] = []

    for (const filePath of files) {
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

        // Require tree/session JSONL markers so unrelated JSONL files in custom dirs aren't misclassified.
        const hasTreeMarkers = records.some((r) =>
          r.type === 'session'
          || (r.type === 'message' && typeof r.message === 'object')
          || typeof r.parentId === 'string'
          || r.parentId === null,
        )
        if (!hasTreeMarkers) continue

        // When scanning a shared customDir alongside piProvider, avoid double-counting unless
        // path belongs to `.omp` or header explicitly marks omp (or only omp was requested).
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

    return sessions
  },
}

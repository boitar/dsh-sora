/**
 * Codex CLI rollout JSONL provider (`~/.codex/sessions/.../rollout-*.jsonl`).
 *
 * Groups multi-turn and subagent rollout files by their genealogy root
 * (`parent_id` / `parentSessionId` / `forked_from` / `root_id`) and merges
 * them chronologically into one complete session per root.
 * @module @dsh-sora/dsh-session-import/providers/codex
 */

import { basename, join } from 'node:path'
import {
  dedupExistingRealDirs,
  mergeAutoAndExplicitDirs,
  readCodexConfigDirHints,
  type ResolvedProviderRootEntry,
} from '../core/discovery.ts'
import {
  getSafeAutoEnvPath,
  readFileBounded,
  sanitizeAutoBaseDir,
  walkFilesSafelyWithMeta,
} from '../core/security.ts'
import { normalizePathForCompare } from '../core/workspace-match.ts'
import type {
  DiscoveredSession,
  NormalizedMessage,
  ProviderScanContext,
  SessionProvider,
} from '../core/types.ts'
import { deriveTitle, extractTextAndReasoning, normalizeTimestamp, parseJsonlRecords } from './helpers.ts'

export interface CodexRollout {
  readonly id: string
  readonly parentId?: string
  readonly rootHint?: string
  readonly cwd?: string
  readonly title?: string
  readonly createdAt: number
  readonly filePath: string
  readonly messages: NormalizedMessage[]
}

export function parseCodexRollout(
  records: readonly Record<string, unknown>[],
  filePath: string,
): CodexRollout | undefined {
  let id = basename(filePath, '.jsonl')
  let parentId: string | undefined
  let rootHint: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let createdAt: number | undefined

  const messages: NormalizedMessage[] = []
  const callNames = new Map<string, string>()

  for (const rec of records) {
    const recType = typeof rec.type === 'string' ? rec.type : ''
    const payload = (rec.payload && typeof rec.payload === 'object')
      ? (rec.payload as Record<string, unknown>)
      : rec
    const ts = normalizeTimestamp(rec.timestamp ?? payload.timestamp, createdAt ?? Date.now())

    if (recType === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id.length > 0) id = payload.id
      const parentRaw = payload.parent_id ?? payload.parentSessionId ?? payload.forked_from ?? payload.forked_from_id
      if (typeof parentRaw === 'string' && parentRaw.length > 0) parentId = parentRaw
      const rootRaw = payload.root_id ?? payload.rootSessionId ?? payload.genealogy_root
      if (typeof rootRaw === 'string' && rootRaw.length > 0) rootHint = rootRaw
      if (typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) cwd = payload.cwd.trim()
      if (typeof payload.title === 'string' && payload.title.length > 0) title = payload.title
      createdAt = normalizeTimestamp(payload.timestamp ?? rec.timestamp, ts)
      continue
    }

    // Fallback: extract cwd from `turn_context` records when `session_meta.cwd` is absent
    if (recType === 'turn_context') {
      const ctxCwd = payload.cwd ?? rec.cwd
      if (!cwd && typeof ctxCwd === 'string' && ctxCwd.trim().length > 0) {
        cwd = ctxCwd.trim()
      }
      continue
    }

    if (!cwd && typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) {
      cwd = payload.cwd.trim()
    }

    if (recType === 'event_msg') {
      const evType = typeof payload.type === 'string' ? payload.type : ''
      if (evType === 'user_message') {
        const text = String(payload.message ?? payload.text ?? '').trim()
        if (text.length > 0) {
          messages.push({ role: 'user', content: text, timestamp: ts })
        }
      } else if (evType === 'agent_message') {
        const text = String(payload.message ?? payload.text ?? '').trim()
        if (text.length > 0) {
          messages.push({ role: 'assistant', content: text, timestamp: ts })
        }
      }
      continue
    }

    if (recType === 'response_item') {
      const itemType = typeof payload.type === 'string' ? payload.type : ''
      if (itemType === 'message') {
        const role = String(payload.role ?? '').toLowerCase()
        const { text, reasoning } = extractTextAndReasoning(payload.content)
        if (role === 'user' && text.length > 0) {
          messages.push({ role: 'user', content: text, timestamp: ts })
        } else if (role === 'assistant' && (text.length > 0 || reasoning)) {
          messages.push({
            role: 'assistant',
            content: text,
            ...(reasoning ? { reasoning } : {}),
            timestamp: ts,
          })
        } else if (role === 'system' && text.length > 0) {
          messages.push({ role: 'system', content: text, timestamp: ts })
        }
      } else if (itemType === 'function_call') {
        const callId = String(payload.call_id ?? payload.callId ?? payload.id ?? '')
        const name = String(payload.name ?? 'tool')
        const args = typeof payload.arguments === 'string'
          ? payload.arguments
          : JSON.stringify(payload.arguments ?? {})
        if (callId) {
          callNames.set(callId, name)
          messages.push({
            role: 'assistant',
            content: '',
            toolCalls: [{ callId, name, arguments: args }],
            timestamp: ts,
          })
        }
      } else if (itemType === 'function_call_output') {
        const callId = String(payload.call_id ?? payload.callId ?? '')
        if (callId) {
          const out = typeof payload.output === 'string'
            ? payload.output
            : JSON.stringify(payload.output ?? '')
          messages.push({
            role: 'tool',
            content: out,
            timestamp: ts,
            toolResult: {
              callId,
              name: callNames.get(callId) ?? 'tool',
              content: out,
              isError: Boolean(payload.is_error ?? payload.error),
            },
          })
        }
      }
    }
  }

  if (messages.length === 0) return undefined

  return {
    id,
    ...(parentId ? { parentId } : {}),
    ...(rootHint ? { rootHint } : {}),
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    createdAt: createdAt ?? messages[0]!.timestamp,
    filePath,
    messages,
  }
}

/** Resolve each rollout to its genealogy root ID with cycle detection. */
export function resolveGenealogyRoot(
  rollout: CodexRollout,
  byId: ReadonlyMap<string, CodexRollout>,
): string {
  if (rollout.rootHint) return rollout.rootHint
  const visited = new Set<string>([rollout.id])
  let currentId = rollout.id
  let parent = rollout.parentId
  while (parent && !visited.has(parent)) {
    visited.add(parent)
    currentId = parent
    const parentNode = byId.get(parent)
    if (!parentNode) break
    if (parentNode.rootHint) return parentNode.rootHint
    parent = parentNode.parentId
  }
  return currentId
}

export function mergeCodexRollouts(rollouts: readonly CodexRollout[]): DiscoveredSession[] {
  const byId = new Map<string, CodexRollout>()
  for (const r of rollouts) {
    byId.set(r.id, r)
  }

  // Group rollouts under their genealogy root.
  const grouped = new Map<string, CodexRollout[]>()
  for (const r of rollouts) {
    const rootId = resolveGenealogyRoot(r, byId)
    const list = grouped.get(rootId) ?? []
    list.push(r)
    grouped.set(rootId, list)
  }

  const sessions: DiscoveredSession[] = []
  for (const [rootId, group] of grouped.entries()) {
    // Order root first, then child/continuation rollouts chronologically.
    group.sort((a, b) => {
      if (a.id === rootId && b.id !== rootId) return -1
      if (b.id === rootId && a.id !== rootId) return 1
      return a.createdAt - b.createdAt || a.filePath.localeCompare(b.filePath)
    })

    const mergedMessages: NormalizedMessage[] = []
    const seenExact = new Set<string>()
    let cwd: string | undefined
    let title: string | undefined

    for (const r of group) {
      if (!cwd && r.cwd) cwd = r.cwd
      if (!title && r.title) title = r.title
      for (const msg of r.messages) {
        const dedupSig = `${msg.role}|${msg.timestamp}|${msg.content}|${JSON.stringify(msg.toolCalls ?? [])}|${JSON.stringify(msg.toolResult ?? null)}`
        if (seenExact.has(dedupSig)) continue
        seenExact.add(dedupSig)
        mergedMessages.push(msg)
      }
    }

    if (mergedMessages.length === 0) continue
    mergedMessages.sort((a, b) => a.timestamp - b.timestamp)

    const createdAt = Math.min(...group.map((g) => g.createdAt), mergedMessages[0]!.timestamp)
    const updatedAt = mergedMessages[mergedMessages.length - 1]!.timestamp
    sessions.push({
      source: 'codex',
      sourceSessionId: rootId,
      title: deriveTitle(title, mergedMessages, rootId),
      ...(cwd ? { cwd } : {}),
      createdAt,
      updatedAt,
      sourcePaths: group.map((g) => g.filePath),
      messages: mergedMessages,
      metadata: { mergedRolloutCount: group.length },
    })
  }

  return sessions.sort((a, b) => b.updatedAt - a.updatedAt)
}

async function resolveCodexRootEntries(ctx: ProviderScanContext): Promise<ResolvedProviderRootEntry[]> {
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
  const safeHomeDir = sanitizeAutoBaseDir(ctx.homeDir)
  const envCodexHome = getSafeAutoEnvPath(ctx.env, 'CODEX_HOME')
  if (envCodexHome) {
    candidates.push(join(envCodexHome, 'sessions'))
    candidates.push(join(envCodexHome, 'archived_sessions'))
    if (safeHomeDir) {
      const envHints = await readCodexConfigDirHints(join(envCodexHome, 'config.toml'), safeHomeDir)
      candidates.push(...envHints)
    }
  }

  if (safeHomeDir) {
    const defaultCodexHome = join(safeHomeDir, '.codex')
    candidates.push(join(defaultCodexHome, 'sessions'))
    candidates.push(join(defaultCodexHome, 'archived_sessions'))
    const defaultHints = await readCodexConfigDirHints(join(defaultCodexHome, 'config.toml'), safeHomeDir)
    candidates.push(...defaultHints)
  }

  if (ctx.extraRootsBySource?.codex) candidates.push(...ctx.extraRootsBySource.codex)

  return await mergeAutoAndExplicitDirs(candidates, ctx.sharedExtraRoots ?? [], probeOpts)
}

export async function resolveCodexRoots(ctx: ProviderScanContext): Promise<string[]> {
  return (await resolveCodexRootEntries(ctx)).map((r) => r.path)
}

export const codexProvider: SessionProvider = {
  id: 'codex',

  resolveRoots: resolveCodexRoots,

  async scan(ctx: ProviderScanContext): Promise<DiscoveredSession[]> {
    const roots = await resolveCodexRootEntries(ctx)

    const rollouts: CodexRollout[] = []
    const seenFiles = new Set<string>()
    for (const { path: rootDir, allowUnc } of roots) {
      if (ctx.signal?.aborted) break
      const walked = await walkFilesSafelyWithMeta(
        rootDir,
        (_full, name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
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
              source: 'codex',
              path: filePath,
              message: `Skipped ${badLines} malformed JSONL line(s)`,
            })
          }
          const parsed = parseCodexRollout(records, filePath)
          if (parsed) rollouts.push(parsed)
        } catch (err) {
          ctx.warnings.push({
            source: 'codex',
            path: filePath,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    return mergeCodexRollouts(rollouts)
  },
}

/**
 * Agent tool registrations (`sora_turbo_batch`, `sora_turbo_fetch`,
 * `sora_turbo_status`) adhering strictly to `@deepseek-ai/dsh-tools`
 * `defineTool` & enforced JSON Schema subset contracts.
 *
 * Hardening (B02, B03, B06, I08, I10, I11, I15, N03):
 * - Fuses `exec.signal` with plugin lifecycle `AbortSignal` so disposal stops
 *   all in-flight work immediately.
 * - Live per-`exec` re-authorization callback before every `exec` job dispatches.
 * - Serialized config sync (`helperClient.syncConfig`) before dispatching batches.
 * - Strict fail-closed `isConcurrencySafe` on BOTH `sora_turbo_batch` and `sora_turbo_fetch`.
 * - Independent structured JSON output byte budget (I15) so large results return
 *   compact summaries + `spillPath` instead of bloating tool return payloads.
 *
 * @module @dsh-sora/dsh-turbo-mode/tools
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { TurboModeConfigValues } from './config.ts'
import type {
  ContentBlock,
  JsonValue,
  ToolDefinitionLike,
  ToolRunContextLike,
  ToolsServiceLike,
  TurboHostContext,
} from './dsh-types.ts'
import type { TurboHelperClient } from './engine/client.ts'
import {
  GlobalConcurrencyPool,
  MAX_BATCH_JOBS,
  isBatchArgsStrictlyReadonlyAndValid,
  runTurboBatch,
  validateAndNormalizeBatch,
  type ExecAuthorizationDecision,
  type TurboBatchInput,
  type TurboBatchJobInput,
  type TurboBatchJobOutcome,
  type TurboBatchRunResult,
} from './engine/dag.ts'
import { finalizeBudgetedOutput, stripAnsiAndOsc, truncateUtf8Bytes, type PrivateSpillManager } from './output.ts'
import {
  checkTurboBatchPermission,
  checkTurboFetchPermission,
  resolveSessionPermissions,
} from './permissions.ts'
import type { WebDigestService } from './web-digest.ts'

// ── Bridge to real @deepseek-ai/dsh-tools defineTool (with bare-repo fallback)

interface DefineToolInput {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: JsonValue): ContentBlock[]
  }
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
}

interface DshToolsModuleLike {
  defineTool?(options: DefineToolInput): ToolDefinitionLike
}

function loadDefineTool(): ((options: DefineToolInput) => ToolDefinitionLike) | null {
  try {
    const req = createRequire(import.meta.url)
    let mod: DshToolsModuleLike | undefined
    try {
      const resolvedUrl = import.meta.resolve('@deepseek-ai/dsh-tools')
      mod = req(fileURLToPath(resolvedUrl)) as DshToolsModuleLike
    } catch {
      mod = req('@deepseek-ai/dsh-tools') as DshToolsModuleLike
    }
    if (mod && typeof mod.defineTool === 'function') {
      return mod.defineTool
    }
  } catch {
    // Bare checkout without node_modules: fall back to faithful local wrapper below.
  }
  return null
}

function compileFallbackSchema(spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.type === 'json') {
    const out: Record<string, unknown> = {}
    if (typeof spec.description === 'string') out.description = spec.description
    return out
  }
  if (spec.type === 'object') {
    const rawProps = (spec.properties as Record<string, Record<string, unknown>> | undefined) ?? {}
    const props: Record<string, unknown> = {}
    const required: string[] = []
    for (const [k, v] of Object.entries(rawProps)) {
      if (v.required === true) required.push(k)
      props[k] = compileFallbackSchema(v)
    }
    return {
      type: 'object',
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      properties: props,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: Boolean(spec.additionalProperties),
    }
  }
  if (spec.type === 'array') {
    return {
      type: 'array',
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      ...(spec.items ? { items: compileFallbackSchema(spec.items as Record<string, unknown>) } : {}),
    }
  }
  const out: Record<string, unknown> = {}
  for (const key of ['type', 'enum', 'const', 'description', 'title', 'default', 'examples'] as const) {
    if (spec[key] !== undefined) out[key] = spec[key]
  }
  return out
}

function compileFallbackParameters(params: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  const required: string[] = []
  for (const [k, v] of Object.entries(params)) {
    if (v.required === true) required.push(k)
    props[k] = compileFallbackSchema(v)
  }
  return {
    type: 'object',
    properties: props,
    ...(required.length > 0 ? { required } : {}),
  }
}

function createTool(options: DefineToolInput): ToolDefinitionLike {
  const upstreamDefineTool = loadDefineTool()
  if (upstreamDefineTool) {
    return upstreamDefineTool(options)
  }
  return {
    name: options.name,
    description: options.description,
    parameters: compileFallbackParameters(options.parameters as Record<string, Record<string, unknown>>),
    output: {
      schema: compileFallbackSchema(options.output.schema),
      render: options.output.render,
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.isConcurrencySafe ? { isConcurrencySafe: options.isConcurrencySafe } : {}),
    execute: options.execute,
  }
}

// ── Human + model-friendly batch formatting & structured budget (I15) ───────

function formatBatchSummary(res: TurboBatchRunResult): string {
  const lines: string[] = [
    `# Turbo Batch (${res.results.length} job(s), ${res.durationMs}ms, engines: ${res.enginesUsed.join(', ') || 'none'})`,
  ]
  for (const item of res.results) {
    lines.push(`\n## [${item.id}] op=${item.op} status=${item.status} engine=${item.engine} (${item.durationMs}ms)`)
    if (item.status !== 'ok' && item.error) {
      lines.push(`ERROR [${item.error.code}]: ${item.error.message}`)
    }
    const d = item.data
    if (!d) continue
    if (item.op === 'scan') {
      const entries = Array.isArray(d.entries) ? (d.entries as Array<{ path?: string; isDir?: boolean; size?: number }>) : []
      lines.push(`Found ${entries.length} entries (truncated=${Boolean(d.truncated)}, skippedSymlinks=${Number(d.skippedSymlinks ?? 0)}, skippedIgnored=${Number(d.skippedIgnored ?? 0)})`)
      for (const e of entries) {
        lines.push(`- ${e.path ?? ''}${e.isDir ? '/' : ''}`)
      }
    } else if (item.op === 'search') {
      const matches = Array.isArray(d.matches)
        ? (d.matches as Array<{ path?: string; line?: number; text?: string; before?: string[]; after?: string[] }>)
        : []
      lines.push(
        `Scanned ${Number(d.filesScanned ?? 0)} files, ${matches.length} match(es) (truncated=${Boolean(d.truncated)}, cacheHits=${Number(d.cacheHits ?? 0)})`,
      )
      for (const m of matches) {
        if (Array.isArray(m.before)) {
          for (const b of m.before) lines.push(`  | ${b}`)
        }
        lines.push(`${m.path ?? ''}:${m.line ?? 0}: ${m.text ?? ''}`)
        if (Array.isArray(m.after)) {
          for (const a of m.after) lines.push(`  | ${a}`)
        }
      }
    } else if (item.op === 'read') {
      const slices = Array.isArray(d.slices)
        ? (d.slices as Array<{ path?: string; ok?: boolean; error?: string; code?: string; startLine?: number; endLine?: number; totalLines?: number; binary?: boolean; content?: string }>)
        : []
      for (const s of slices) {
        if (!s.ok) {
          lines.push(`### ${s.path ?? ''} -> ERROR [${s.code ?? 'IO_ERROR'}]: ${s.error ?? 'failed'}`)
        } else if (s.binary) {
          lines.push(`### ${s.path ?? ''} (binary file skipped)`)
        } else {
          lines.push(`### ${s.path ?? ''} (L${s.startLine ?? 1}-L${s.endLine ?? 0} / ${s.totalLines ?? 0})`)
          if (s.content) lines.push(s.content)
        }
      }
    } else if (item.op === 'outline') {
      const files = Array.isArray(d.files)
        ? (d.files as Array<{ path?: string; language?: string; symbols?: Array<{ line?: number; text?: string }>; error?: string }>)
        : []
      for (const f of files) {
        if (f.error) {
          lines.push(`### ${f.path ?? ''} -> ERROR: ${f.error}`)
          continue
        }
        lines.push(`### ${f.path ?? ''} (${f.language ?? ''})`)
        for (const sym of f.symbols ?? []) {
          lines.push(`  L${sym.line ?? 0}: ${sym.text ?? ''}`)
        }
      }
    } else if (item.op === 'exec') {
      lines.push(
        `cwd=${String(d.cwd ?? '')} exitCode=${String(d.exitCode ?? '')} timedOut=${Boolean(d.timedOut)} cancelled=${Boolean(d.cancelled)} orphanReaped=${Boolean(d.orphanReaped)}`,
      )
      if (typeof d.stdout === 'string' && d.stdout.length > 0) {
        lines.push('--- stdout ---', d.stdout)
      }
      if (typeof d.stderr === 'string' && d.stderr.length > 0) {
        lines.push('--- stderr ---', d.stderr)
      }
    }
  }
  return lines.join('\n')
}

function compactSingleOutcomeForBudget(item: TurboBatchJobOutcome): Record<string, JsonValue> {
  const base: Record<string, JsonValue> = {
    id: item.id,
    op: item.op,
    status: item.status,
    engine: item.engine,
    durationMs: Math.round(item.durationMs),
    ...(item.error ? { error: { code: item.error.code, message: truncateUtf8Bytes(item.error.message, 300).text } } : {}),
  }
  const d = item.data
  if (!d) return base

  if (item.op === 'scan') {
    const entries = Array.isArray(d.entries) ? d.entries : []
    base.summary = {
      totalFound: entries.length,
      truncated: Boolean(d.truncated),
      skippedSymlinks: Number(d.skippedSymlinks ?? 0),
      skippedIgnored: Number(d.skippedIgnored ?? 0),
    }
  } else if (item.op === 'search') {
    const matches = Array.isArray(d.matches) ? d.matches : []
    base.summary = {
      filesScanned: Number(d.filesScanned ?? 0),
      filesMatched: Number(d.filesMatched ?? 0),
      matchCount: matches.length,
      truncated: Boolean(d.truncated),
      cacheHits: Number(d.cacheHits ?? 0),
    }
  } else if (item.op === 'read') {
    const slices = Array.isArray(d.slices) ? (d.slices as Array<{ ok?: boolean }>) : []
    base.summary = {
      sliceCount: slices.length,
      succeededSlices: slices.filter((s) => s?.ok).length,
      truncated: Boolean(d.truncated),
    }
  } else if (item.op === 'outline') {
    const files = Array.isArray(d.files) ? (d.files as Array<{ symbols?: unknown[] }>) : []
    const symbolCount = files.reduce((acc, f) => acc + (Array.isArray(f?.symbols) ? f.symbols.length : 0), 0)
    base.summary = {
      fileCount: files.length,
      symbolCount,
      truncated: Boolean(d.truncated),
    }
  } else if (item.op === 'exec') {
    base.summary = {
      exitCode: typeof d.exitCode === 'number' ? d.exitCode : -1,
      timedOut: Boolean(d.timedOut),
      cancelled: Boolean(d.cancelled),
      orphanReaped: Boolean(d.orphanReaped),
      stdoutBytes: Number(d.stdoutBytes ?? 0),
      stderrBytes: Number(d.stderrBytes ?? 0),
    }
  }
  return base
}

/**
 * Enforce an independent byte budget on the structured `results` payload (I15, R2-I12).
 * Guarantees mathematically that `Buffer.byteLength(JSON.stringify(results), 'utf8') <= budgetBytes`.
 */
export function budgetStructuredResults(
  outcomes: readonly TurboBatchJobOutcome[],
  budgetBytes: number,
): { readonly results: JsonValue[]; readonly structuredTruncated: boolean } {
  const safeBudget = Math.max(256, budgetBytes)
  const fullJson = JSON.stringify(outcomes)
  if (Buffer.byteLength(fullJson, 'utf8') <= safeBudget) {
    return { results: JSON.parse(fullJson) as JsonValue[], structuredTruncated: false }
  }

  let compacted: JsonValue[] = outcomes.map((o) => compactSingleOutcomeForBudget(o))
  if (Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= safeBudget) {
    return { results: compacted, structuredTruncated: true }
  }

  // Further trim verbose error messages if compacted summaries still exceed budget.
  compacted = outcomes.map((o) => ({
    id: truncateUtf8Bytes(o.id, 64).text,
    op: o.op,
    status: o.status,
    engine: o.engine,
    durationMs: Math.round(o.durationMs),
    ...(o.error ? { error: { code: o.error.code, message: truncateUtf8Bytes(o.error.message, 80).text } } : {}),
  }))
  if (Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= safeBudget) {
    return { results: compacted, structuredTruncated: true }
  }

  // Final hard truncation: keep exact prefix that strictly fits within safeBudget with sentinel.
  const kept: JsonValue[] = []
  for (let i = 0; i < compacted.length; i++) {
    const remaining = compacted.length - (i + 1)
    const candidate = remaining > 0
      ? [...kept, compacted[i]!, { omitted: remaining, truncated: true }]
      : [...kept, compacted[i]!]
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > safeBudget) {
      break
    }
    kept.push(compacted[i]!)
  }
  const omitted = compacted.length - kept.length
  if (omitted > 0) {
    const withSentinel: JsonValue[] = [...kept, { omitted, truncated: true }]
    if (Buffer.byteLength(JSON.stringify(withSentinel), 'utf8') <= safeBudget) {
      return { results: withSentinel, structuredTruncated: true }
    }
  }
  return { results: kept, structuredTruncated: true }
}

function fuseSignals(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
  if (!a) return b
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b])
  }
  if (a.aborted) return a
  if (b.aborted) return b
  const ctrl = new AbortController()
  const onAbort = (): void => ctrl.abort()
  a.addEventListener('abort', onAbort, { once: true })
  b.addEventListener('abort', onAbort, { once: true })
  return ctrl.signal
}

export interface RegisterTurboToolsDeps {
  readonly ctx: TurboHostContext
  readonly tools: ToolsServiceLike
  readonly readConfig: () => TurboModeConfigValues
  readonly helperClient: TurboHelperClient
  readonly webDigest: WebDigestService
  readonly spillManager: PrivateSpillManager
  readonly concurrencyPool: GlobalConcurrencyPool
  readonly lifecycleSignal: AbortSignal
  readonly requireTurboHelper?: boolean
  readonly allowUnpinnedNodeFallback?: boolean
}

export interface RegisteredTurboTools {
  readonly batchTool: ToolDefinitionLike
  readonly fetchTool: ToolDefinitionLike
  readonly statusTool: ToolDefinitionLike
  readonly dispose: () => void
}

/**
 * Define and register `sora_turbo_batch`, `sora_turbo_fetch`, and `sora_turbo_status`
 * with step-time `when` predicates and strict enforced JSON Schema contracts.
 */
export function registerTurboTools(deps: RegisterTurboToolsDeps): RegisteredTurboTools {
  const {
    ctx,
    tools,
    readConfig,
    helperClient,
    webDigest,
    spillManager,
    concurrencyPool,
    lifecycleSignal,
    requireTurboHelper,
    allowUnpinnedNodeFallback,
  } = deps

  const batchTool = createTool({
    name: 'sora_turbo_batch',
    description:
      'Execute up to 16 workspace operations in a single concurrent DAG batch (scan, search, read, outline, and permission-gated direct exec). '
      + 'Prefer batching independent exploration calls instead of sequential single-file tool turns. '
      + 'Direct exec jobs require an active Go turbo helper and are strictly permitted ONLY when session permissions are danger-full-access AND allowDirectExec is enabled.',
    timeoutMs: 120_000,
    parameters: {
      jobs: {
        type: 'array',
        required: true,
        description: `1 to ${MAX_BATCH_JOBS} workspace jobs to execute concurrently (with optional after / afterAny DAG dependencies).`,
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string', description: 'Optional unique job id referenced by after/afterAny.' },
            op: {
              type: 'string',
              enum: ['scan', 'search', 'read', 'outline', 'exec'],
              description: 'Operation kind: scan | search | read | outline | exec.',
            },
            after: {
              type: 'array',
              items: { type: 'string' },
              description: 'Run only after all listed job ids succeed.',
            },
            afterAny: {
              type: 'array',
              items: { type: 'string' },
              description: 'Run after all listed job ids settle regardless of status.',
            },
            subpath: { type: 'string', description: 'Optional relative subdirectory inside workspaceRoot.' },
            glob: { type: 'string', description: 'Glob filter for scan.' },
            include: { type: 'string', description: 'Glob filter for search or outline.' },
            patterns: {
              type: 'array',
              items: { type: 'string' },
              description: 'Multiple patterns searched in a single workspace pass.',
            },
            pattern: { type: 'string', description: 'Single search pattern.' },
            literal: { type: 'boolean', description: 'Match search patterns as literal substrings.' },
            caseSensitive: { type: 'boolean', description: 'Case-sensitive search matching.' },
            contextLines: { type: 'integer', description: 'Context lines around search matches (0-5).' },
            maxMatches: { type: 'integer', description: 'Maximum matches returned by search.' },
            maxPerFile: { type: 'integer', description: 'Maximum matches per file.' },
            maxEntries: { type: 'integer', description: 'Maximum entries returned by scan.' },
            maxDepth: { type: 'integer', description: 'Maximum recursion depth for scan.' },
            includeIgnored: { type: 'boolean', description: 'Include normally skipped noise directories.' },
            includeDirs: { type: 'boolean', description: 'Include directory entries in scan output.' },
            requests: {
              type: 'array',
              description: 'Batch of { path, startLine?, endLine? } slices for op="read".',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  startLine: { type: 'integer' },
                  endLine: { type: 'integer' },
                },
              },
            },
            path: { type: 'string', description: 'Single relative file path shortcut for op="read".' },
            startLine: { type: 'integer', description: '1-based start line for op="read".' },
            endLine: { type: 'integer', description: '1-based end line for op="read".' },
            maxLines: { type: 'integer', description: 'Max lines per read slice.' },
            paths: { type: 'array', items: { type: 'string' }, description: 'Explicit relative paths for op="outline".' },
            match: { type: 'string', description: 'Optional regex filter for op="outline".' },
            maxFiles: { type: 'integer', description: 'Max files for op="outline".' },
            maxSymbols: { type: 'integer', description: 'Max symbols for op="outline".' },
            program: { type: 'string', description: 'Executable name or path for op="exec" (shell: false).' },
            args: { type: 'array', items: { type: 'string' }, description: 'Argument list for op="exec".' },
            timeoutMs: { type: 'integer', description: 'Optional per-job timeout in milliseconds.' },
            maxOutputBytes: { type: 'integer', description: 'Optional per-stream capture ceiling for op="exec".' },
            env: { type: 'object', additionalProperties: true, description: 'Explicit extra environment variables for op="exec".' },
          },
        },
      },
      maxParallel: {
        type: 'integer',
        description: 'Optional concurrency override capped by settings maxParallel (1-8).',
      },
      failFast: {
        type: 'boolean',
        description: 'Stop scheduling remaining jobs when any job fails.',
      },
      compact: {
        type: 'boolean',
        description: 'Fold repetitive build/test lines aggressively before returning.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          durationMs: { type: 'integer', required: true },
          enginesUsed: { type: 'array', items: { type: 'string' }, required: true },
          jobCount: { type: 'integer', required: true },
          succeededCount: { type: 'integer', required: true },
          failedCount: { type: 'integer', required: true },
          skippedCount: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          structuredTruncated: { type: 'boolean', required: true },
          compacted: { type: 'boolean', required: true },
          spillPath: { type: 'string' },
          rendered: { type: 'string', required: true },
          results: { type: 'array', required: true },
        },
      },
      render(_args, value) {
        const rec = value as Record<string, unknown>
        return [{ type: 'text', text: typeof rec.rendered === 'string' ? rec.rendered : JSON.stringify(value) }]
      },
    },
    isConcurrencySafe(args) {
      return isBatchArgsStrictlyReadonlyAndValid(args)
    },
    async execute(rawArgs, exec) {
      const fusedSignal = fuseSignals(exec.signal, lifecycleSignal)
      if (fusedSignal.aborted) {
        throw new Error('[CANCELLED] Turbo batch cancelled or plugin disposed')
      }

      const cfg = readConfig()
      const initialPerms = resolveSessionPermissions(ctx, exec.agent?.session, cfg)
      const denial = checkTurboBatchPermission(initialPerms, rawArgs)
      if (denial) {
        throw new Error(`[${denial.info?.code ?? 'TURBO_DENIED'}] ${denial.reason}`)
      }

      // Strictly validate rawArgs BEFORE any config override or helper.syncConfig (Important-05).
      validateAndNormalizeBatch(rawArgs)

      const args = rawArgs as TurboBatchInput
      concurrencyPool.setLimit(cfg.maxParallel)
      const effectiveMaxParallel = Math.min(
        cfg.maxParallel,
        typeof args.maxParallel === 'number' ? Math.max(1, args.maxParallel) : cfg.maxParallel,
      )

      // Push any hot-updated cacheMaxMb/maxParallel into an already-running helper BEFORE dispatch.
      // Fail closed if live configuration synchronization fails (R2-I08: never run with stale config!).
      try {
        await helperClient.syncConfig(cfg.cacheMaxMb, cfg.maxParallel, fusedSignal)
      } catch (syncErr) {
        const msg = syncErr instanceof Error ? syncErr.message : String(syncErr)
        throw new Error(`[CONFIG_SYNC_FAILED] Failed to synchronize live Turbo configuration to Go helper: ${msg}`)
      }

      const initialWorkspaceRoot = initialPerms.workspaceRoot
      // Live per-exec re-authorization callback evaluated immediately before each exec dispatches AND before stdin.write (B03, R2-B02).
      const authorizeExec = (): ExecAuthorizationDecision => {
        if (lifecycleSignal.aborted || fusedSignal.aborted) {
          return { ok: false, code: 'CANCELLED', reason: 'Plugin disposed or request cancelled before exec dispatch.' }
        }
        const liveCfg = readConfig()
        const livePerms = resolveSessionPermissions(ctx, exec.agent?.session, liveCfg)
        if (!livePerms.directExecAllowed) {
          return {
            ok: false,
            code: 'TURBO_EXEC_DENIED',
            reason: livePerms.directExecDenyReason ?? 'Direct exec revoked before dispatch.',
          }
        }
        if (!livePerms.workspaceRoot || livePerms.workspaceRoot !== initialWorkspaceRoot) {
          return {
            ok: false,
            code: 'TURBO_EXEC_DENIED',
            reason: 'Session workspaceRoot changed or became unavailable before exec dispatch.',
          }
        }
        return { ok: true, workspaceRoot: livePerms.workspaceRoot }
      }

      const runRes = await runTurboBatch(
        {
          jobs: args.jobs as readonly TurboBatchJobInput[],
          maxParallel: effectiveMaxParallel,
          failFast: args.failFast,
          compact: args.compact,
        },
        {
          workspaceRoot: initialWorkspaceRoot,
          defaultMaxParallel: effectiveMaxParallel,
          helperClient,
          signal: fusedSignal,
          authorizeExec,
          requireTurboHelper,
          allowUnpinnedNodeFallback: allowUnpinnedNodeFallback === true,
          concurrencyPool,
        },
      )

      const formatted = formatBatchSummary(runRes)
      const budgeted = await finalizeBudgetedOutput(formatted, {
        maxOutputBytes: cfg.maxOutputBytes,
        compact: Boolean(args.compact),
        label: 'turbo-batch',
        spillManager,
      })

      const succeededCount = runRes.results.filter((r) => r.status === 'ok').length
      const failedCount = runRes.results.filter((r) => r.status === 'error').length
      const skippedCount = runRes.results.filter((r) => r.status === 'skipped').length

      // Independent byte budget for structured JSON results (I15).
      const structuredBudget = Math.max(cfg.maxOutputBytes, 8192)
      const { results: boundedResults, structuredTruncated } = budgetStructuredResults(runRes.results, structuredBudget)

      // Aggregate child truncation flags (data.truncated / stdoutTruncated / stderrTruncated) into top-level truncated (Important-04).
      const anyChildTruncated = runRes.results.some((r) => {
        const d = r.data
        if (!d || typeof d !== 'object') return false
        return Boolean(d.truncated || d.stdoutTruncated || d.stderrTruncated)
      })

      return {
        ok: failedCount === 0 && !runRes.aborted,
        durationMs: Math.round(runRes.durationMs),
        enginesUsed: [...runRes.enginesUsed],
        jobCount: runRes.results.length,
        succeededCount,
        failedCount,
        skippedCount,
        truncated: budgeted.truncated || structuredTruncated || anyChildTruncated,
        structuredTruncated,
        compacted: budgeted.compacted,
        ...(budgeted.spillPath ? { spillPath: budgeted.spillPath } : {}),
        rendered: budgeted.text,
        results: boundedResults,
      }
    },
  })

  const fetchTool = createTool({
    name: 'sora_turbo_fetch',
    description:
      'Fetch and digest an HTTP(S) web page into structured Markdown with an L-numbered heading outline map, cached locally for 1 hour. '
      + 'Use query, section, or lines="A-B" on cached pages for instant targeted reading without re-fetching.',
    timeoutMs: 30_000,
    parameters: {
      url: { type: 'string', required: true, description: 'Target http:// or https:// URL.' },
      query: { type: 'string', description: 'Optional keyword query against the cached Markdown.' },
      section: { type: 'string', description: 'Optional heading title substring to extract one section.' },
      lines: { type: 'string', description: 'Optional line range "start-end" (e.g. "40-120").' },
      refresh: { type: 'boolean', description: 'Bypass 1-hour cache and re-fetch from origin.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          finalUrl: { type: 'string', required: true },
          title: { type: 'string', required: true },
          cacheHit: { type: 'boolean', required: true },
          mode: { type: 'string', enum: ['outline', 'query', 'section', 'lines'], required: true },
          totalLines: { type: 'integer', required: true },
          headingCount: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          spillPath: { type: 'string' },
          content: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        const rec = value as Record<string, unknown>
        return [{ type: 'text', text: typeof rec.content === 'string' ? rec.content : JSON.stringify(value) }]
      },
    },
    isConcurrencySafe(args) {
      // Fail closed on missing/invalid/non-HTTP(S) url arguments (I10, R2-I10, N03).
      if (!args || typeof args !== 'object' || Array.isArray(args)) return false
      const rawUrl = (args as { url?: unknown }).url
      if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return false
      try {
        const parsed = new URL(rawUrl.trim())
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
      } catch {
        return false
      }
    },
    async execute(rawArgs, exec) {
      const fusedSignal = fuseSignals(exec.signal, lifecycleSignal)
      const cfg = readConfig()
      const perms = resolveSessionPermissions(ctx, exec.agent?.session, cfg)
      const denial = checkTurboFetchPermission(perms)
      if (denial) {
        throw new Error(`[${denial.info?.code ?? 'TURBO_WEB_DIGEST_DISABLED'}] ${denial.reason}`)
      }

      const args = rawArgs as {
        url: string
        query?: string
        section?: string
        lines?: string
        refresh?: boolean
      }
      const res = await webDigest.fetchOrQuery({
        url: args.url,
        query: args.query,
        section: args.section,
        lines: args.lines,
        refresh: args.refresh,
        allowedCidrs: cfg.webAllowedCidrs,
        signal: fusedSignal,
      })

      // Sanitize ANSI/OSC control sequences ONCE so spill files AND secondary
      // budget truncation share identical clean text with 0 ESC/OSC residue (I08).
      const sanitizedContent = stripAnsiAndOsc(res.content)

      // Enforce strict total serialized JSON byte budget <= cfg.maxOutputBytes,
      // accounting for JSON string escaping expansion (e.g. `"` -> `\"`) and extreme spillPath length (Important-04, I08).
      const hardTotalBytes = cfg.maxOutputBytes
      const maxTitleBytes = Math.min(256, Math.max(64, Math.floor(hardTotalBytes / 8)))
      const boundedTitle = truncateUtf8Bytes(stripAnsiAndOsc(res.title), maxTitleBytes)
      const boundedUrl = truncateUtf8Bytes(res.url, 1024)
      const boundedFinalUrl = truncateUtf8Bytes(res.finalUrl, 1024)
      let titleText = boundedTitle.text
      let urlText = boundedUrl.text
      let finalUrlText = boundedFinalUrl.text
      let wasTruncated = boundedTitle.truncated || boundedUrl.truncated || boundedFinalUrl.truncated

      const metaBytes =
        Buffer.byteLength(urlText, 'utf8') +
        Buffer.byteLength(finalUrlText, 'utf8') +
        Buffer.byteLength(titleText, 'utf8') +
        256
      const initialContentBudget = Math.max(256, hardTotalBytes - metaBytes)

      const budgeted = await finalizeBudgetedOutput(sanitizedContent, {
        maxOutputBytes: initialContentBudget,
        label: 'turbo-fetch',
        spillManager,
      })
      let contentText = budgeted.text
      let spillPath: string | null = budgeted.spillPath
      if (budgeted.truncated) wasTruncated = true

      const buildFetchPayload = () => ({
        url: urlText,
        finalUrl: finalUrlText,
        title: titleText,
        cacheHit: res.cacheHit,
        mode: res.mode,
        totalLines: res.totalLines,
        headingCount: res.headingCount,
        truncated: wasTruncated,
        ...(spillPath ? { spillPath } : {}),
        content: contentText,
      })

      let outPayload = buildFetchPayload()
      if (Buffer.byteLength(JSON.stringify(outPayload), 'utf8') > hardTotalBytes) {
        wasTruncated = true
        if (!spillPath) {
          spillPath = await spillManager.writeSpill('turbo-fetch', sanitizedContent)
        }
        const emptyEnvelopeBytes = () =>
          Buffer.byteLength(
            JSON.stringify({
              url: urlText,
              finalUrl: finalUrlText,
              title: titleText,
              cacheHit: res.cacheHit,
              mode: res.mode,
              totalLines: res.totalLines,
              headingCount: res.headingCount,
              truncated: true,
              ...(spillPath ? { spillPath } : {}),
              content: '',
            }),
            'utf8',
          )
        // Drop optional spillPath first if an extreme spillPath prevents envelope from fitting (I08).
        if (spillPath && emptyEnvelopeBytes() > hardTotalBytes) {
          spillPath = null
        }
        while (emptyEnvelopeBytes() > hardTotalBytes && Buffer.byteLength(titleText, 'utf8') > 0) {
          const cur = Buffer.byteLength(titleText, 'utf8')
          titleText = truncateUtf8Bytes(titleText, Math.floor(cur / 2)).text
        }
        while (emptyEnvelopeBytes() > hardTotalBytes && Buffer.byteLength(finalUrlText, 'utf8') > 0) {
          const cur = Buffer.byteLength(finalUrlText, 'utf8')
          finalUrlText = truncateUtf8Bytes(finalUrlText, Math.floor(cur / 2)).text
        }
        while (emptyEnvelopeBytes() > hardTotalBytes && Buffer.byteLength(urlText, 'utf8') > 0) {
          const cur = Buffer.byteLength(urlText, 'utf8')
          urlText = truncateUtf8Bytes(urlText, Math.floor(cur / 2)).text
        }

        // Binary-search exact UTF-8 byte cap on sanitizedContent so JSON.stringify strictly <= hardTotalBytes!
        const suffix = spillPath ? `\n[truncated; full: ${spillPath}]` : '\n[truncated]'
        const candidateSource = sanitizedContent
        const fitsWith = (text: string): boolean => {
          contentText = text
          return Buffer.byteLength(JSON.stringify(buildFetchPayload()), 'utf8') <= hardTotalBytes
        }

        let lo = 0
        let hi = Buffer.byteLength(candidateSource, 'utf8')
        let bestText = ''
        const suffixFitsAlone = fitsWith(suffix)
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2)
          const cut = truncateUtf8Bytes(candidateSource, mid).text
          const candidate = suffixFitsAlone ? cut + suffix : cut
          if (fitsWith(candidate)) {
            bestText = candidate
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        contentText = bestText
        outPayload = buildFetchPayload()

        // Final absolute safety check: drop spillPath if still over budget.
        if (spillPath && Buffer.byteLength(JSON.stringify(outPayload), 'utf8') > hardTotalBytes) {
          spillPath = null
          contentText = ''
          outPayload = buildFetchPayload()
        }
      }

      return outPayload
    },
  })

  const statusTool = createTool({
    name: 'sora_turbo_status',
    description:
      'Inspect DSH Sora Turbo Mode configuration, active session permission status (preset/sandbox/approval/directExecAllowed), '
      + 'and Go Turbo Helper engine health/latency/cache statistics.',
    timeoutMs: 10_000,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
          maxParallel: { type: 'integer', required: true },
          cacheMaxMb: { type: 'integer', required: true },
          maxOutputBytes: { type: 'integer', required: true },
          allowDirectExec: { type: 'boolean', required: true },
          allowWebDigest: { type: 'boolean', required: true },
          guardReadonlyShell: { type: 'boolean', required: true },
          permissions: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              preset: { type: 'string', required: true },
              sandboxMode: { type: 'string', required: true },
              approvalPolicy: { type: 'string', required: true },
              workspaceRoot: { type: 'string', required: true },
              directExecAllowed: { type: 'boolean', required: true },
              directExecDenyReason: { type: 'string' },
            },
          },
          helper: {
            type: 'object',
            additionalProperties: true,
            required: true,
          },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(_args, exec) {
      const fusedSignal = fuseSignals(exec.signal, lifecycleSignal)
      const cfg = readConfig()
      const perms = resolveSessionPermissions(ctx, exec.agent?.session, cfg)
      const helper = await helperClient.getStatus({
        cacheMaxMb: cfg.cacheMaxMb,
        maxParallel: cfg.maxParallel,
        signal: fusedSignal,
      })
      return {
        enabled: cfg.enabled,
        maxParallel: cfg.maxParallel,
        cacheMaxMb: cfg.cacheMaxMb,
        maxOutputBytes: cfg.maxOutputBytes,
        allowDirectExec: cfg.allowDirectExec,
        allowWebDigest: cfg.allowWebDigest,
        guardReadonlyShell: cfg.guardReadonlyShell,
        permissions: {
          preset: perms.preset,
          sandboxMode: perms.sandboxMode,
          approvalPolicy: perms.approvalPolicy,
          workspaceRoot: perms.workspaceRoot,
          directExecAllowed: perms.directExecAllowed,
          ...(perms.directExecDenyReason ? { directExecDenyReason: perms.directExecDenyReason } : {}),
        },
        helper: JSON.parse(JSON.stringify(helper)) as Record<string, JsonValue>,
      }
    },
  })

  const disposers: Array<() => void> = [
    tools.register(batchTool, {
      when: () => readConfig().enabled,
    }),
    tools.register(fetchTool, {
      when: () => {
        const c = readConfig()
        return c.enabled && c.allowWebDigest
      },
    }),
    tools.register(statusTool, {
      when: () => readConfig().enabled,
    }),
  ]

  return {
    batchTool,
    fetchTool,
    statusTool,
    dispose: () => {
      for (const fn of disposers) {
        try { fn() } catch { /* ignore */ }
      }
    },
  }
}

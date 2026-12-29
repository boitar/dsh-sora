/**
 * Hot-reloadable configuration schema (`@deepseek-ai/schemastery` `.volatile()`)
 * and live value reader for `@dsh-sora/dsh-turbo-mode`.
 *
 * Uses real `@deepseek-ai/schemastery` when present inside the DSH runtime and
 * degrades cleanly to a metadata-compatible descriptor in bare-repo tests.
 *
 * @module @dsh-sora/dsh-turbo-mode/config
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { MaybeVolatile, VolatileLike } from './dsh-types.ts'

export interface TurboModeConfigValues {
  readonly enabled: boolean
  readonly maxParallel: number
  readonly cacheMaxMb: number
  readonly maxOutputBytes: number
  readonly allowDirectExec: boolean
  readonly allowWebDigest: boolean
  readonly webAllowedCidrs: string
  readonly guardReadonlyShell: boolean
}

export interface TurboModePluginConfig {
  readonly enabled?: MaybeVolatile<boolean>
  readonly maxParallel?: MaybeVolatile<number>
  readonly cacheMaxMb?: MaybeVolatile<number>
  readonly maxOutputBytes?: MaybeVolatile<number>
  readonly allowDirectExec?: MaybeVolatile<boolean>
  readonly allowWebDigest?: MaybeVolatile<boolean>
  readonly webAllowedCidrs?: MaybeVolatile<string>
  readonly guardReadonlyShell?: MaybeVolatile<boolean>
  /** Optional explicit Go helper binary path (overrides DSH_SORA_TURBO_HELPER for tests). */
  readonly helperBin?: string
  /** Optional spill directory override (defaults to os.tmpdir()/dsh-sora-turbo). */
  readonly spillDir?: string
  /** Optional persistent UI state directory override (defaults to $DSH_HOME/storages/dsh-sora-turbo-mode). */
  readonly stateDir?: string
  /**
   * Internal test-only opt-in to allow unpinned Node read-only fallback when Go helper is unavailable (B02).
   * Ignored whenever `DSH_SORA_REQUIRE_TURBO_HELPER=1` is set; defaults to `false` (strict fail-closed).
   */
  readonly allowUnpinnedNodeFallback?: boolean
}

export const DEFAULT_TURBO_CONFIG: TurboModeConfigValues = Object.freeze({
  enabled: false,
  maxParallel: 4,
  cacheMaxMb: 16,
  maxOutputBytes: 12288,
  allowDirectExec: false,
  allowWebDigest: false,
  webAllowedCidrs: '',
  guardReadonlyShell: false,
})

interface SchemasteryNodeLike {
  default(v: unknown): SchemasteryNodeLike
  min(v: number): SchemasteryNodeLike
  max(v: number): SchemasteryNodeLike
  step(v: number): SchemasteryNodeLike
  description(text: string): SchemasteryNodeLike
  volatile(): SchemasteryNodeLike
}

interface SchemasteryStaticLike {
  object(dict: Record<string, SchemasteryNodeLike>): unknown
  boolean(): SchemasteryNodeLike
  number(): SchemasteryNodeLike
  string(): SchemasteryNodeLike
}

function loadSchemastery(): SchemasteryStaticLike | null {
  try {
    const req = createRequire(import.meta.url)
    let mod: ({ default?: SchemasteryStaticLike } & SchemasteryStaticLike) | undefined
    try {
      const resolvedUrl = import.meta.resolve('@deepseek-ai/schemastery')
      mod = req(fileURLToPath(resolvedUrl)) as { default?: SchemasteryStaticLike } & SchemasteryStaticLike
    } catch {
      mod = req('@deepseek-ai/schemastery') as { default?: SchemasteryStaticLike } & SchemasteryStaticLike
    }
    const z = mod?.default ?? mod
    if (z && typeof z.object === 'function' && typeof z.boolean === 'function') {
      return z
    }
  } catch {
    // Bare checkout without node_modules: fall back to static descriptor below.
  }
  return null
}

function buildConfigSchema(): unknown {
  const z = loadSchemastery()
  if (z) {
    return z.object({
      enabled: z
        .boolean()
        .default(DEFAULT_TURBO_CONFIG.enabled)
        .description('Enable DSH Sora Turbo Mode batch & high-throughput tools.')
        .volatile(),
      maxParallel: z
        .number()
        .min(1)
        .max(8)
        .step(1)
        .default(DEFAULT_TURBO_CONFIG.maxParallel)
        .description('Maximum concurrent workers (1-8; 4 is recommended for VDI environments).')
        .volatile(),
      cacheMaxMb: z
        .number()
        .min(0)
        .max(32)
        .step(1)
        .default(DEFAULT_TURBO_CONFIG.cacheMaxMb)
        .description('In-memory file LRU cache ceiling in MiB (0 disables caching; max 32 MiB).')
        .volatile(),
      maxOutputBytes: z
        .number()
        .min(4096)
        .max(32768)
        .step(512)
        .default(DEFAULT_TURBO_CONFIG.maxOutputBytes)
        .description('Maximum UTF-8 bytes returned inline per tool call before compacting/spilling.')
        .volatile(),
      allowDirectExec: z
        .boolean()
        .default(DEFAULT_TURBO_CONFIG.allowDirectExec)
        .description('Allow direct shell-free command execution inside sora_turbo_batch (ONLY when session permission is danger-full-access).')
        .volatile(),
      allowWebDigest: z
        .boolean()
        .default(DEFAULT_TURBO_CONFIG.allowWebDigest)
        .description('Expose sora_turbo_fetch for structured web page digesting (disabled by default for offline/intranet environments).')
        .volatile(),
      webAllowedCidrs: z
        .string()
        .default(DEFAULT_TURBO_CONFIG.webAllowedCidrs)
        .description('Comma-separated CIDR blocks or domain suffixes explicitly permitted for sora_turbo_fetch (empty strictly blocks private/IMDS networks).')
        .volatile(),
      guardReadonlyShell: z
        .boolean()
        .default(DEFAULT_TURBO_CONFIG.guardReadonlyShell)
        .description('Gently steer obvious read-only bulk shell exploration toward sora_turbo_batch (always allows # allow-shell and run_in_background).')
        .volatile(),
    })
  }

  return {
    type: 'object',
    dict: {
      enabled: { type: 'boolean', meta: { default: DEFAULT_TURBO_CONFIG.enabled, volatile: true } },
      maxParallel: { type: 'number', meta: { min: 1, max: 8, step: 1, default: DEFAULT_TURBO_CONFIG.maxParallel, volatile: true } },
      cacheMaxMb: { type: 'number', meta: { min: 0, max: 32, step: 1, default: DEFAULT_TURBO_CONFIG.cacheMaxMb, volatile: true } },
      maxOutputBytes: { type: 'number', meta: { min: 4096, max: 32768, step: 512, default: DEFAULT_TURBO_CONFIG.maxOutputBytes, volatile: true } },
      allowDirectExec: { type: 'boolean', meta: { default: DEFAULT_TURBO_CONFIG.allowDirectExec, volatile: true } },
      allowWebDigest: { type: 'boolean', meta: { default: DEFAULT_TURBO_CONFIG.allowWebDigest, volatile: true } },
      webAllowedCidrs: { type: 'string', meta: { default: DEFAULT_TURBO_CONFIG.webAllowedCidrs, volatile: true } },
      guardReadonlyShell: { type: 'boolean', meta: { default: DEFAULT_TURBO_CONFIG.guardReadonlyShell, volatile: true } },
    },
  }
}

/** Cordis / Schemastery plugin configuration schema. */
export const Config: unknown = buildConfigSchema()

function unwrapVolatile<T>(input: MaybeVolatile<T> | undefined): T | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input === 'object' && typeof (input as VolatileLike<T>).get === 'function') {
    try {
      return (input as VolatileLike<T>).get()
    } catch {
      return undefined
    }
  }
  return input as T
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const n = Math.round(raw)
  if (n < min) return min
  if (n > max) return max
  return n
}

/**
 * Snapshot live plugin configuration values, transparently unwrapping Cordis
 * `Volatile<T>` references as well as plain unit-test config objects.
 */
export function readLiveConfig(config: TurboModePluginConfig | undefined): TurboModeConfigValues {
  if (!config) return DEFAULT_TURBO_CONFIG
  const enabled = unwrapVolatile(config.enabled)
  const maxParallel = unwrapVolatile(config.maxParallel)
  const cacheMaxMb = unwrapVolatile(config.cacheMaxMb)
  const maxOutputBytes = unwrapVolatile(config.maxOutputBytes)
  const allowDirectExec = unwrapVolatile(config.allowDirectExec)
  const allowWebDigest = unwrapVolatile(config.allowWebDigest)
  const webAllowedCidrs = unwrapVolatile(config.webAllowedCidrs)
  const guardReadonlyShell = unwrapVolatile(config.guardReadonlyShell)

  return {
    enabled: typeof enabled === 'boolean' ? enabled : DEFAULT_TURBO_CONFIG.enabled,
    maxParallel: clampInt(maxParallel, DEFAULT_TURBO_CONFIG.maxParallel, 1, 8),
    cacheMaxMb: clampInt(cacheMaxMb, DEFAULT_TURBO_CONFIG.cacheMaxMb, 0, 32),
    maxOutputBytes: clampInt(maxOutputBytes, DEFAULT_TURBO_CONFIG.maxOutputBytes, 4096, 32768),
    allowDirectExec: typeof allowDirectExec === 'boolean' ? allowDirectExec : DEFAULT_TURBO_CONFIG.allowDirectExec,
    allowWebDigest: typeof allowWebDigest === 'boolean' ? allowWebDigest : DEFAULT_TURBO_CONFIG.allowWebDigest,
    webAllowedCidrs: typeof webAllowedCidrs === 'string' ? webAllowedCidrs.trim() : DEFAULT_TURBO_CONFIG.webAllowedCidrs,
    guardReadonlyShell: typeof guardReadonlyShell === 'boolean' ? guardReadonlyShell : DEFAULT_TURBO_CONFIG.guardReadonlyShell,
  }
}

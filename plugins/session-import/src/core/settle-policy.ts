/**
 * Activity-window settlement policy & per-row override logic for
 * `@dsh-sora/dsh-session-import` (#9, D2).
 *
 * Default policy: keep sessions active if last activity is within 7 days,
 * auto-settle sessions older than 7 days with `settledAt` preserving the
 * session's historical `lastActivityAt` ISO timestamp (falling back to import
 * time when absent).
 *
 * @module @dsh-sora/dsh-session-import/core/settle-policy
 */

export const DEFAULT_SETTLE_DAYS = 7
export const MIN_SETTLE_DAYS = 1
export const MAX_SETTLE_DAYS = 365
export const MS_PER_DAY = 86_400_000

export type SettlePresetId =
  | '1d'
  | '3d'
  | '7d'
  | '30d'
  | 'all-active'
  | 'all-settled'
  | 'custom'

export type SettleDisposition = 'active' | 'settled'

export type SettlePolicy =
  | { readonly mode: 'recent-days'; readonly days: number }
  | { readonly mode: 'all-active' }
  | { readonly mode: 'all-settled' }

export interface SettleTarget {
  readonly sessionId: string
  readonly settledAt: string
}

export interface SettleDecisionResult {
  readonly disposition: SettleDisposition
  readonly defaultDisposition: SettleDisposition
  readonly overridden: boolean
}

export interface SettleSelectionSummary {
  readonly total: number
  readonly newCount: number
  readonly appendableCount: number
  readonly activeCount: number
  readonly settledCount: number
  readonly overrideCount: number
}

export type ParseCustomDaysResult =
  | { readonly ok: true; readonly days: number }
  | { readonly ok: false; readonly reason: 'empty' | 'not-integer' | 'out-of-range' }

export const DEFAULT_SETTLE_POLICY: SettlePolicy = {
  mode: 'recent-days',
  days: DEFAULT_SETTLE_DAYS,
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/

export function isValidIsoUtcString(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

export function clampSettleDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_SETTLE_DAYS
  const floored = Math.floor(days)
  if (floored < MIN_SETTLE_DAYS) return MIN_SETTLE_DAYS
  if (floored > MAX_SETTLE_DAYS) return MAX_SETTLE_DAYS
  return floored
}

export function parseCustomSettleDays(raw: string | number): ParseCustomDaysResult {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      return { ok: false, reason: 'not-integer' }
    }
    if (raw < MIN_SETTLE_DAYS || raw > MAX_SETTLE_DAYS) {
      return { ok: false, reason: 'out-of-range' }
    }
    return { ok: true, days: raw }
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) {
    return { ok: false, reason: 'empty' }
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, reason: 'not-integer' }
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < MIN_SETTLE_DAYS || parsed > MAX_SETTLE_DAYS) {
    return { ok: false, reason: 'out-of-range' }
  }
  return { ok: true, days: parsed }
}

export function policyFromPreset(
  preset: SettlePresetId,
  customDays: number = DEFAULT_SETTLE_DAYS,
): SettlePolicy {
  switch (preset) {
    case '1d':
      return { mode: 'recent-days', days: 1 }
    case '3d':
      return { mode: 'recent-days', days: 3 }
    case '7d':
      return { mode: 'recent-days', days: 7 }
    case '30d':
      return { mode: 'recent-days', days: 30 }
    case 'all-active':
      return { mode: 'all-active' }
    case 'all-settled':
      return { mode: 'all-settled' }
    case 'custom':
      return { mode: 'recent-days', days: clampSettleDays(customDays) }
  }
}

export function resolveActivityMs(item: {
  readonly updatedAt?: number
  readonly createdAt?: number
}): number | null {
  if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) && item.updatedAt > 0) {
    return item.updatedAt
  }
  if (typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0) {
    return item.createdAt
  }
  return null
}

/**
 * D2 contract: preserve historical `lastActivityAt` ISO UTC timestamp when
 * available, falling back to import time (`fallbackNowMs`) when missing/invalid.
 */
export function resolveSettledAtIso(
  activityMs: number | null | undefined,
  fallbackNowMs: number = Date.now(),
): string {
  const safeNow = Number.isFinite(fallbackNowMs) && fallbackNowMs > 0 ? fallbackNowMs : Date.now()
  if (typeof activityMs === 'number' && Number.isFinite(activityMs) && activityMs > 0) {
    const d = new Date(activityMs)
    const t = d.getTime()
    // Ensure valid UTC year range (`YYYY` 4-digit) accepted by task-sidebar ISO_UTC_RE
    if (Number.isFinite(t) && d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 9999) {
      const iso = d.toISOString()
      if (isValidIsoUtcString(iso)) return iso
    }
  }
  return new Date(safeNow).toISOString()
}

export function computeDefaultDisposition(
  item: { readonly updatedAt?: number; readonly createdAt?: number },
  policy: SettlePolicy,
  nowMs: number = Date.now(),
): SettleDisposition {
  if (policy.mode === 'all-active') return 'active'
  if (policy.mode === 'all-settled') return 'settled'
  const activityMs = resolveActivityMs(item)
  if (activityMs === null) return 'settled'
  const cutoffMs = nowMs - clampSettleDays(policy.days) * MS_PER_DAY
  return activityMs >= cutoffMs ? 'active' : 'settled'
}

export function resolveSessionSettleDisposition(
  item: { readonly key: string; readonly updatedAt?: number; readonly createdAt?: number },
  policy: SettlePolicy,
  overrides: Readonly<Record<string, SettleDisposition>> = {},
  nowMs: number = Date.now(),
): SettleDecisionResult {
  const defaultDisposition = computeDefaultDisposition(item, policy, nowMs)
  const manual = overrides[item.key]
  if (manual === 'active' || manual === 'settled') {
    return {
      disposition: manual,
      defaultDisposition,
      overridden: true,
    }
  }
  return {
    disposition: defaultDisposition,
    defaultDisposition,
    overridden: false,
  }
}

export function toggleRowSettleOverride(
  overrides: Readonly<Record<string, SettleDisposition>>,
  key: string,
  defaultDisposition: SettleDisposition,
  currentDisposition: SettleDisposition,
): Record<string, SettleDisposition> {
  const nextDisposition: SettleDisposition = currentDisposition === 'active' ? 'settled' : 'active'
  const next: Record<string, SettleDisposition> = { ...overrides }
  if (nextDisposition === defaultDisposition) {
    delete next[key]
  } else {
    next[key] = nextDisposition
  }
  return next
}

export function computeSettleSelectionSummary(
  items: ReadonlyArray<{
    readonly key: string
    readonly status: 'new' | 'appendable' | 'imported'
    readonly updatedAt?: number
    readonly createdAt?: number
  }>,
  selectedKeys: ReadonlySet<string>,
  policy: SettlePolicy,
  overrides: Readonly<Record<string, SettleDisposition>> = {},
  nowMs: number = Date.now(),
): SettleSelectionSummary {
  let newCount = 0
  let appendableCount = 0
  let activeCount = 0
  let settledCount = 0
  let overrideCount = 0

  for (const item of items) {
    if (item.status === 'imported') continue
    const decision = resolveSessionSettleDisposition(item, policy, overrides, nowMs)
    if (decision.overridden) overrideCount += 1
    if (!selectedKeys.has(item.key)) continue
    if (item.status === 'new') newCount += 1
    else if (item.status === 'appendable') appendableCount += 1
    if (decision.disposition === 'active') activeCount += 1
    else settledCount += 1
  }

  return {
    total: newCount + appendableCount,
    newCount,
    appendableCount,
    activeCount,
    settledCount,
    overrideCount,
  }
}

export type RelativeAgeParts =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'justNow' }
  | { readonly kind: 'minutes'; readonly value: number }
  | { readonly kind: 'hours'; readonly value: number }
  | { readonly kind: 'days'; readonly value: number }

export function computeRelativeAgeParts(
  activityMs: number | null | undefined,
  nowMs: number = Date.now(),
): RelativeAgeParts {
  if (typeof activityMs !== 'number' || !Number.isFinite(activityMs) || activityMs <= 0) {
    return { kind: 'unknown' }
  }
  const diffMs = Math.max(0, nowMs - activityMs)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return { kind: 'justNow' }
  if (mins < 60) return { kind: 'minutes', value: mins }
  const hours = Math.floor(mins / 60)
  if (hours < 24) return { kind: 'hours', value: hours }
  const days = Math.floor(hours / 24)
  return { kind: 'days', value: days }
}

/**
 * Pure in-memory per-session HMAC placeholder vault and zero-plaintext audit
 * metadata store for `@dsh-sora/dsh-privacy-mask`.
 *
 * Security invariants:
 * - Sensitive raw values and request original/masked diff snippets live ONLY in
 *   process RAM (bounded LRU). Restarting or exiting destroys all raw values.
 * - Deterministic per-session HMAC-SHA256 placeholder derivation
 *   (`{{<KIND>_<hmac8>}}`) keeps KV Cache and thinking signatures 100% stable
 *   across multi-turn conversations while preventing cross-session correlation.
 * - Disk audit (`$DSH_HOME/privacy-mask-audit.jsonl`, mode `0600`) records ONLY
 *   metadata and truncated head/tail previews (e.g. `sk-p…wX (40)`), NEVER raw
 *   sensitive values or full request payloads.
 *
 * @module @dsh-sora/dsh-privacy-mask/vault
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  AUDIT_FILENAME,
  atomicWriteFile0600,
  normalizeKindName,
  type MaskAction,
} from './config.ts'
import type { DetectionSource } from './detector.ts'

export const DEFAULT_SESSION_KEY = '__default__'
export const MAX_VAULT_SESSIONS = 64
export const MAX_ENTRIES_PER_SESSION = 4000
export const MAX_MEMORY_SNAPSHOTS = 50
export const MAX_DISK_AUDIT_RECORDS = 500
export const MAX_SNIPPET_CHARS = 4000

export type SessionOverrideMode = 'inherit' | 'on' | 'off'

export interface AuditHitMetadata {
  readonly kind: string
  readonly placeholder: string
  readonly headPreview: string
  readonly length: number
  readonly count: number
  readonly by: DetectionSource
  readonly action: MaskAction
  readonly shape?: boolean
}

export interface AuditRecordMetadata {
  readonly id: string
  readonly ts: number
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly purpose: string
  readonly blocked: boolean
  readonly blockReason?: string
  readonly rulesOnly?: boolean
  readonly maskedCount: number
  readonly warnCount: number
  readonly putBackCount: number
  readonly unresolvedCount: number
  readonly hits: readonly AuditHitMetadata[]
}

export interface MemoryRequestSnapshot {
  readonly id: string
  readonly sessionId: string
  readonly originalPreview: string
  readonly maskedPreview: string
  readonly rawByPlaceholder: Readonly<Record<string, string>>
}

export interface AuditRecordDetail extends AuditRecordMetadata {
  readonly inMemory: boolean
  readonly originalPreview?: string
  readonly maskedPreview?: string
}

export interface AuditValueAggregate {
  readonly placeholder: string
  readonly kind: string
  readonly headPreview: string
  readonly length: number
  readonly by: DetectionSource
  readonly action: MaskAction
  readonly totalCount: number
  readonly requestCount: number
  readonly lastSeenTs: number
  readonly sessionId: string
  readonly inMemory: boolean
}

export interface AuditSummaryResponse {
  readonly days: number
  readonly totalRequests: number
  readonly maskedRequests: number
  readonly blockedRequests: number
  readonly totalMasked: number
  readonly totalWarn: number
  readonly totalPutBack: number
  readonly totalUnresolved: number
  readonly byKind: Readonly<Record<string, number>>
  readonly session?: {
    readonly sessionId: string
    readonly override: SessionOverrideMode
    readonly maskedCount: number
    readonly warnCount: number
    readonly blockedCount: number
    readonly putBackCount: number
    readonly unresolvedCount: number
    readonly activePlaceholders: number
  }
}

interface SessionVaultBucket {
  readonly salt: Buffer
  readonly rawToPlaceholder: Map<string, string>
  readonly placeholderToRaw: Map<string, string>
  shapedCache: readonly string[] | null
  version: number
}

/**
 * Produce a safe metadata preview that NEVER discloses the full secret.
 * Short values (`<= 6` chars) are reduced to `*** (len)` so short PINs/passwords
 * are never leaked into `audit.jsonl`.
 */
export function buildSafeHeadPreview(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  const len = raw.length
  if (len <= 6 || cleaned.length <= 6) {
    return `*** (${len})`
  }
  if (len <= 12) {
    return `${cleaned.slice(0, 2)}…${cleaned.slice(-1)} (${len})`
  }
  return `${cleaned.slice(0, 4)}…${cleaned.slice(-2)} (${len})`
}

export function normalizeSessionKey(sessionId?: string): string {
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    return sessionId.trim()
  }
  return DEFAULT_SESSION_KEY
}

export class SessionVault {
  private readonly sessions = new Map<string, SessionVaultBucket>()
  private readonly overrides = new Map<string, SessionOverrideMode>()
  private readonly snapshots = new Map<string, MemoryRequestSnapshot>()
  private readonly auditPath: string
  private readonly diskRecords: AuditRecordMetadata[] = []

  constructor(options: { readonly dshHome: string }) {
    this.auditPath = join(options.dshHome, AUDIT_FILENAME)
    this.loadAuditFromDisk()
  }

  getAuditPath(): string {
    return this.auditPath
  }

  // ── Session Override (pure in-memory) ─────────────────────────────────────

  getSessionOverride(sessionId?: string): SessionOverrideMode {
    const key = normalizeSessionKey(sessionId)
    return this.overrides.get(key) ?? 'inherit'
  }

  setSessionOverride(sessionId: string, mode: SessionOverrideMode): SessionOverrideMode {
    const key = normalizeSessionKey(sessionId)
    if (mode === 'inherit') {
      this.overrides.delete(key)
      return 'inherit'
    }
    this.overrides.set(key, mode)
    return mode
  }

  // ── Deterministic Per-Session HMAC Placeholder Vault ──────────────────────

  private getOrCreateBucket(sessionId?: string): SessionVaultBucket {
    const key = normalizeSessionKey(sessionId)
    const existing = this.sessions.get(key)
    if (existing) {
      // Touch LRU order
      this.sessions.delete(key)
      this.sessions.set(key, existing)
      return existing
    }
    if (this.sessions.size >= MAX_VAULT_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value
      if (oldestKey !== undefined) this.sessions.delete(oldestKey)
    }
    const bucket: SessionVaultBucket = {
      salt: randomBytes(32),
      rawToPlaceholder: new Map<string, string>(),
      placeholderToRaw: new Map<string, string>(),
      shapedCache: null,
      version: 0,
    }
    this.sessions.set(key, bucket)
    return bucket
  }

  /**
   * Deterministically obtain or mint `{{<KIND>_<hmacHex8>}}` for `(sessionId, kind, rawValue)`.
   * Guaranteed stable across turns within the same session and process lifetime.
   */
  intern(sessionId: string | undefined, kind: string, rawValue: string): string {
    const bucket = this.getOrCreateBucket(sessionId)
    const normKind = normalizeKindName(kind)
    const compositeKey = `${normKind}\u0000${rawValue}`
    const existing = bucket.rawToPlaceholder.get(compositeKey)
    if (existing !== undefined) {
      // Refresh LRU position
      bucket.rawToPlaceholder.delete(compositeKey)
      bucket.rawToPlaceholder.set(compositeKey, existing)
      bucket.placeholderToRaw.delete(existing)
      bucket.placeholderToRaw.set(existing, rawValue)
      return existing
    }

    // Derive deterministic 8-char lowercase hex HMAC, resolving any rare hash collision deterministically.
    let counter = 0
    let placeholder = ''
    while (true) {
      const mac = createHmac('sha256', bucket.salt)
        .update(normKind)
        .update('\u0000')
        .update(rawValue)
      if (counter > 0) mac.update(`\u0000${counter}`)
      const hex8 = mac.digest('hex').slice(0, 8)
      const candidate = `{{${normKind}_${hex8}}}`
      const collisionRaw = bucket.placeholderToRaw.get(candidate)
      if (collisionRaw === undefined || collisionRaw === rawValue) {
        placeholder = candidate
        break
      }
      counter += 1
    }

    // Enforce bounded LRU capacity per session
    while (bucket.rawToPlaceholder.size >= MAX_ENTRIES_PER_SESSION) {
      const oldest = bucket.rawToPlaceholder.entries().next().value as [string, string] | undefined
      if (!oldest) break
      bucket.rawToPlaceholder.delete(oldest[0])
      bucket.placeholderToRaw.delete(oldest[1])
    }

    bucket.rawToPlaceholder.set(compositeKey, placeholder)
    bucket.placeholderToRaw.set(placeholder, rawValue)
    bucket.shapedCache = null
    bucket.version += 1
    return placeholder
  }

  /**
   * Register externally generated placeholder -> raw mappings (e.g. from the
   * Go redact helper, including both `{{KIND_...}}` tags and `keepKeyForm`
   * shaped stand-ins) into this session's bounded LRU RAM vault.
   */
  registerPlaceholders(
    sessionId: string | undefined,
    phToRaw: Readonly<Record<string, string>>,
  ): void {
    const entries = Object.entries(phToRaw)
    if (entries.length === 0) return
    const bucket = this.getOrCreateBucket(sessionId)
    let changed = false
    for (const [placeholder, rawValue] of entries) {
      if (!placeholder || typeof rawValue !== 'string' || rawValue.length === 0) continue
      const existingRaw = bucket.placeholderToRaw.get(placeholder)
      if (existingRaw === rawValue) {
        bucket.placeholderToRaw.delete(placeholder)
        bucket.placeholderToRaw.set(placeholder, rawValue)
        continue
      }
      while (bucket.placeholderToRaw.size >= MAX_ENTRIES_PER_SESSION) {
        const oldest = bucket.placeholderToRaw.entries().next().value as [string, string] | undefined
        if (!oldest) break
        bucket.placeholderToRaw.delete(oldest[0])
        for (const [rk, pv] of bucket.rawToPlaceholder.entries()) {
          if (pv === oldest[0]) {
            bucket.rawToPlaceholder.delete(rk)
            break
          }
        }
      }
      bucket.placeholderToRaw.set(placeholder, rawValue)
      changed = true
    }
    if (changed) {
      bucket.shapedCache = null
      bucket.version += 1
    }
  }

  /**
   * Return all active non-brace placeholders (e.g. `keepKeyForm` shaped keys
   * or stand-ins) for this session, sorted longest-first for greedy matching.
   */
  getShapedPlaceholders(sessionId?: string): { readonly list: readonly string[]; readonly version: number } {
    const key = normalizeSessionKey(sessionId)
    const bucket = this.sessions.get(key)
    if (!bucket || bucket.placeholderToRaw.size === 0) {
      return { list: [], version: 0 }
    }
    if (bucket.shapedCache !== null) {
      return { list: bucket.shapedCache, version: bucket.version }
    }
    const shaped: string[] = []
    for (const ph of bucket.placeholderToRaw.keys()) {
      if (!ph.startsWith('{{') || !ph.endsWith('}}')) {
        shaped.push(ph)
      }
    }
    shaped.sort((a, b) => b.length - a.length)
    bucket.shapedCache = shaped
    return { list: shaped, version: bucket.version }
  }

  /**
   * Return all active placeholders (both `{{...}}` and shaped stand-ins) for a session.
   */
  getActivePlaceholders(sessionId?: string): readonly string[] {
    const key = normalizeSessionKey(sessionId)
    const bucket = this.sessions.get(key)
    if (!bucket) return []
    return [...bucket.placeholderToRaw.keys()]
  }

  lookup(sessionId: string | undefined, placeholder: string): string | undefined {
    const key = normalizeSessionKey(sessionId)
    const bucket = this.sessions.get(key)
    if (!bucket) return undefined
    const raw = bucket.placeholderToRaw.get(placeholder)
    if (raw !== undefined) {
      // Refresh LRU recency
      bucket.placeholderToRaw.delete(placeholder)
      bucket.placeholderToRaw.set(placeholder, raw)
    }
    return raw
  }

  /**
   * Lookup raw value for a placeholder (used strictly by owner-authenticated
   * `POST /reveal` and `POST /allow`).
   *
   * Strict session isolation:
   * - When `sessionId` is provided, searches ONLY that session's bucket and
   *   snapshots belonging to that exact `sessionId` — NEVER falling back across
   *   other sessions.
   * - Only when `sessionId` is omitted (global by-value view) does it scan
   *   across live in-memory sessions/snapshots.
   */
  revealPlaceholder(placeholder: string, sessionId?: string): string | undefined {
    const trimmedSid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (trimmedSid.length > 0) {
      const key = normalizeSessionKey(trimmedSid)
      const direct = this.lookup(key, placeholder)
      if (direct !== undefined) return direct
      for (const snap of this.snapshots.values()) {
        if (snap.sessionId === key && Object.prototype.hasOwnProperty.call(snap.rawByPlaceholder, placeholder)) {
          return snap.rawByPlaceholder[placeholder]
        }
      }
      return undefined
    }
    for (const bucket of this.sessions.values()) {
      const hit = bucket.placeholderToRaw.get(placeholder)
      if (hit !== undefined) return hit
    }
    for (const snap of this.snapshots.values()) {
      if (Object.prototype.hasOwnProperty.call(snap.rawByPlaceholder, placeholder)) {
        return snap.rawByPlaceholder[placeholder]
      }
    }
    return undefined
  }

  sessionEntryCount(sessionId?: string): number {
    const key = normalizeSessionKey(sessionId)
    return this.sessions.get(key)?.placeholderToRaw.size ?? 0
  }

  // ── Audit Metadata & In-Memory Snapshot Ring ──────────────────────────────

  private loadAuditFromDisk(): void {
    this.diskRecords.length = 0
    if (!existsSync(this.auditPath)) return
    try {
      const raw = readFileSync(this.auditPath, 'utf8')
      const lines = raw.split('\n')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed) as AuditRecordMetadata
          if (parsed && typeof parsed.id === 'string' && typeof parsed.ts === 'number' && Array.isArray(parsed.hits)) {
            // Defensively strip any unexpected fields on load
            this.diskRecords.push(sanitizeAuditMetadata(parsed))
          }
        } catch {
          // Skip malformed line
        }
      }
      if (this.diskRecords.length > MAX_DISK_AUDIT_RECORDS) {
        this.diskRecords.splice(0, this.diskRecords.length - MAX_DISK_AUDIT_RECORDS)
      }
    } catch {
      this.diskRecords.length = 0
    }
  }

  private flushAuditToDisk(): void {
    const lines = this.diskRecords.map((r) => JSON.stringify(sanitizeAuditMetadata(r)))
    const content = lines.length > 0 ? `${lines.join('\n')}\n` : ''
    atomicWriteFile0600(this.auditPath, content)
  }

  recordRequest(input: {
    readonly sessionId?: string
    readonly provider: string
    readonly model: string
    readonly purpose?: string
    readonly blocked: boolean
    readonly blockReason?: string
    readonly rulesOnly?: boolean
    readonly maskedCount: number
    readonly warnCount: number
    readonly hits: readonly AuditHitMetadata[]
    readonly originalPreview: string
    readonly maskedPreview: string
    readonly rawByPlaceholder: Readonly<Record<string, string>>
  }): AuditRecordMetadata {
    const id = randomUUID()
    const sessionKey = normalizeSessionKey(input.sessionId)
    const meta: AuditRecordMetadata = sanitizeAuditMetadata({
      id,
      ts: Date.now(),
      sessionId: sessionKey,
      provider: input.provider || 'unknown',
      model: input.model || 'unknown',
      purpose: input.purpose || 'chat',
      blocked: input.blocked,
      ...(input.blockReason ? { blockReason: input.blockReason } : {}),
      ...(input.rulesOnly ? { rulesOnly: true } : {}),
      maskedCount: input.maskedCount,
      warnCount: input.warnCount,
      putBackCount: 0,
      unresolvedCount: 0,
      hits: input.hits,
    })

    this.diskRecords.push(meta)
    while (this.diskRecords.length > MAX_DISK_AUDIT_RECORDS) {
      this.diskRecords.shift()
    }
    this.flushAuditToDisk()

    // Pure in-memory snapshot ring (capped at 50)
    const snap: MemoryRequestSnapshot = {
      id,
      sessionId: sessionKey,
      originalPreview: input.originalPreview.slice(0, MAX_SNIPPET_CHARS),
      maskedPreview: input.maskedPreview.slice(0, MAX_SNIPPET_CHARS),
      rawByPlaceholder: { ...input.rawByPlaceholder },
    }
    this.snapshots.set(id, snap)
    while (this.snapshots.size > MAX_MEMORY_SNAPSHOTS) {
      const oldestId = this.snapshots.keys().next().value
      if (oldestId !== undefined) this.snapshots.delete(oldestId)
    }

    return meta
  }

  updateStreamStats(recordId: string, putBackCount: number, unresolvedCount: number): void {
    if (putBackCount === 0 && unresolvedCount === 0) return
    const idx = this.diskRecords.findIndex((r) => r.id === recordId)
    if (idx < 0) return
    const existing = this.diskRecords[idx]!
    this.diskRecords[idx] = {
      ...existing,
      putBackCount: existing.putBackCount + putBackCount,
      unresolvedCount: existing.unresolvedCount + unresolvedCount,
    }
    this.flushAuditToDisk()
  }

  getSummary(days: number = 7, sessionId?: string): AuditSummaryResponse {
    const safeDays = days === 30 ? 30 : 7
    const cutoff = Date.now() - safeDays * 24 * 60 * 60 * 1000
    let totalRequests = 0
    let maskedRequests = 0
    let blockedRequests = 0
    let totalMasked = 0
    let totalWarn = 0
    let totalPutBack = 0
    let totalUnresolved = 0
    const byKind: Record<string, number> = {}

    for (const r of this.diskRecords) {
      if (r.ts < cutoff) continue
      totalRequests += 1
      if (r.maskedCount > 0) maskedRequests += 1
      if (r.blocked) blockedRequests += 1
      totalMasked += r.maskedCount
      totalWarn += r.warnCount
      totalPutBack += r.putBackCount
      totalUnresolved += r.unresolvedCount
      for (const h of r.hits) {
        byKind[h.kind] = (byKind[h.kind] ?? 0) + h.count
      }
    }

    let sessionSummary: AuditSummaryResponse['session']
    if (sessionId) {
      const key = normalizeSessionKey(sessionId)
      let sMasked = 0
      let sWarn = 0
      let sBlocked = 0
      let sPutBack = 0
      let sUnresolved = 0
      for (const r of this.diskRecords) {
        if (r.sessionId !== key) continue
        sMasked += r.maskedCount
        sWarn += r.warnCount
        if (r.blocked) sBlocked += 1
        sPutBack += r.putBackCount
        sUnresolved += r.unresolvedCount
      }
      sessionSummary = {
        sessionId: key,
        override: this.getSessionOverride(key),
        maskedCount: sMasked,
        warnCount: sWarn,
        blockedCount: sBlocked,
        putBackCount: sPutBack,
        unresolvedCount: sUnresolved,
        activePlaceholders: this.sessionEntryCount(key),
      }
    }

    return {
      days: safeDays,
      totalRequests,
      maskedRequests,
      blockedRequests,
      totalMasked,
      totalWarn,
      totalPutBack,
      totalUnresolved,
      byKind,
      ...(sessionSummary ? { session: sessionSummary } : {}),
    }
  }

  listRecords(options: {
    readonly sessionId?: string
    readonly mode?: 'req' | 'val'
    readonly q?: string
    readonly limit?: number
  } = {}): {
    readonly mode: 'req' | 'val'
    readonly records?: readonly (AuditRecordMetadata & { readonly inMemory: boolean })[]
    readonly values?: readonly AuditValueAggregate[]
  } {
    const mode = options.mode === 'val' ? 'val' : 'req'
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)))
    const qLower = typeof options.q === 'string' ? options.q.trim().toLowerCase() : ''
    const filterSession = options.sessionId ? normalizeSessionKey(options.sessionId) : null

    const matchesQuery = (rec: AuditRecordMetadata): boolean => {
      if (!qLower) return true
      if (rec.provider.toLowerCase().includes(qLower) || rec.model.toLowerCase().includes(qLower)) return true
      if (rec.purpose.toLowerCase().includes(qLower)) return true
      for (const h of rec.hits) {
        if (
          h.kind.toLowerCase().includes(qLower) ||
          h.placeholder.toLowerCase().includes(qLower) ||
          h.headPreview.toLowerCase().includes(qLower)
        ) {
          return true
        }
        // In-memory raw value search (never returns raw value directly, only matches)
        const raw = this.revealPlaceholder(h.placeholder, rec.sessionId)
        if (raw && raw.toLowerCase().includes(qLower)) {
          return true
        }
      }
      return false
    }

    const filtered: AuditRecordMetadata[] = []
    for (let i = this.diskRecords.length - 1; i >= 0; i -= 1) {
      const rec = this.diskRecords[i]!
      if (filterSession && rec.sessionId !== filterSession) continue
      if (!matchesQuery(rec)) continue
      filtered.push(rec)
    }

    if (mode === 'req') {
      return {
        mode: 'req',
        records: filtered.slice(0, limit).map((rec) => ({
          ...rec,
          inMemory: this.snapshots.has(rec.id),
        })),
      }
    }

    // Aggregate by placeholder (mode === 'val')
    const byPlaceholder = new Map<string, AuditValueAggregate>()
    for (const rec of filtered) {
      for (const h of rec.hits) {
        if (qLower) {
          const raw = this.revealPlaceholder(h.placeholder, rec.sessionId)
          const hitMatch =
            h.kind.toLowerCase().includes(qLower) ||
            h.placeholder.toLowerCase().includes(qLower) ||
            h.headPreview.toLowerCase().includes(qLower) ||
            (raw !== undefined && raw.toLowerCase().includes(qLower))
          if (!hitMatch) continue
        }
        const existing = byPlaceholder.get(h.placeholder)
        const inMem = this.revealPlaceholder(h.placeholder, rec.sessionId) !== undefined
        if (!existing) {
          byPlaceholder.set(h.placeholder, {
            placeholder: h.placeholder,
            kind: h.kind,
            headPreview: h.headPreview,
            length: h.length,
            by: h.by,
            action: h.action,
            totalCount: h.count,
            requestCount: 1,
            lastSeenTs: rec.ts,
            sessionId: rec.sessionId,
            inMemory: inMem,
          })
        } else {
          byPlaceholder.set(h.placeholder, {
            ...existing,
            totalCount: existing.totalCount + h.count,
            requestCount: existing.requestCount + 1,
            lastSeenTs: Math.max(existing.lastSeenTs, rec.ts),
            inMemory: existing.inMemory || inMem,
          })
        }
      }
    }

    const values = [...byPlaceholder.values()]
      .sort((a, b) => b.lastSeenTs - a.lastSeenTs)
      .slice(0, limit)
    return { mode: 'val', values }
  }

  getRecordDetail(id: string): AuditRecordDetail | null {
    const rec = this.diskRecords.find((r) => r.id === id)
    if (!rec) return null
    const snap = this.snapshots.get(id)
    if (!snap) {
      return { ...rec, inMemory: false }
    }
    return {
      ...rec,
      inMemory: true,
      originalPreview: snap.originalPreview,
      maskedPreview: snap.maskedPreview,
    }
  }

  clearAllRecords(): { readonly clearedRecords: number; readonly clearedSnapshots: number } {
    const clearedRecords = this.diskRecords.length
    const clearedSnapshots = this.snapshots.size
    this.diskRecords.length = 0
    this.snapshots.clear()
    try {
      if (existsSync(this.auditPath)) {
        unlinkSync(this.auditPath)
      }
    } catch {
      this.flushAuditToDisk()
    }
    return { clearedRecords, clearedSnapshots }
  }

  dispose(): void {
    this.sessions.clear()
    this.overrides.clear()
    this.snapshots.clear()
  }
}

function sanitizeAuditMetadata(raw: AuditRecordMetadata): AuditRecordMetadata {
  const hits: AuditHitMetadata[] = Array.isArray(raw.hits)
    ? raw.hits.map((h) => ({
        kind: String(h.kind ?? 'UNKNOWN'),
        placeholder: String(h.placeholder ?? ''),
        headPreview: String(h.headPreview ?? ''),
        length: typeof h.length === 'number' && Number.isFinite(h.length) ? Math.max(0, Math.floor(h.length)) : 0,
        count: typeof h.count === 'number' && Number.isFinite(h.count) ? Math.max(1, Math.floor(h.count)) : 1,
        by: h.by,
        action: h.action,
        ...(h.shape ? { shape: true } : {}),
      }))
    : []
  return {
    id: String(raw.id),
    ts: typeof raw.ts === 'number' ? raw.ts : Date.now(),
    sessionId: normalizeSessionKey(raw.sessionId),
    provider: String(raw.provider ?? 'unknown'),
    model: String(raw.model ?? 'unknown'),
    purpose: String(raw.purpose ?? 'chat'),
    blocked: Boolean(raw.blocked),
    ...(typeof raw.blockReason === 'string' && raw.blockReason.length > 0 ? { blockReason: raw.blockReason } : {}),
    ...(raw.rulesOnly ? { rulesOnly: true } : {}),
    maskedCount: typeof raw.maskedCount === 'number' ? Math.max(0, Math.floor(raw.maskedCount)) : 0,
    warnCount: typeof raw.warnCount === 'number' ? Math.max(0, Math.floor(raw.warnCount)) : 0,
    putBackCount: typeof raw.putBackCount === 'number' ? Math.max(0, Math.floor(raw.putBackCount)) : 0,
    unresolvedCount: typeof raw.unresolvedCount === 'number' ? Math.max(0, Math.floor(raw.unresolvedCount)) : 0,
    hits,
  }
}

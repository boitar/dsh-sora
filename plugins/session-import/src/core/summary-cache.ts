/**
 * Bounded LRU summary cache keyed by canonical file path and validated against
 * `(size, mtimeNs, dev, ino, parserVersion)` + active `dshHome`.
 *
 * Eliminates redundant file opens and JSON/SQLite re-parsing on repeat scans
 * while strictly capping in-memory entries to keep RSS bounded.
 * @module @dsh-sora/dsh-session-import/core/summary-cache
 */

import type { ScanWarning } from './types.ts'
import { normalizePathForCompare } from './workspace-match.ts'

export const SUMMARY_CACHE_PARSER_VERSION = 2
export const DEFAULT_SUMMARY_CACHE_MAX_ENTRIES = 5_000

export interface FileIdentityKey {
  readonly size: number
  readonly mtimeNs: bigint
  readonly ctimeNs?: bigint
  readonly dev: bigint
  readonly ino: bigint
  readonly sidecarSignature?: string
}

export interface SummaryCacheRecord<T> {
  readonly size: number
  readonly mtimeNs: bigint
  readonly ctimeNs?: bigint
  readonly dev: bigint
  readonly ino: bigint
  readonly sidecarSignature?: string
  readonly parserVersion: number
  readonly payload: T
  readonly warnings: readonly ScanWarning[]
}

export class SummaryLruCache<T = unknown> {
  private readonly maxEntries: number
  private readonly map = new Map<string, SummaryCacheRecord<T>>()
  private boundDshHome: string | undefined

  constructor(maxEntries: number = DEFAULT_SUMMARY_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  /**
   * Bind cache to the active `dshHome`. If `dshHome` changes, clears all entries
   * so cross-profile state cannot leak between homes.
   */
  bindDshHome(dshHome: string): void {
    const normalized = normalizePathForCompare(dshHome)
    if (this.boundDshHome !== undefined && this.boundDshHome !== normalized) {
      this.map.clear()
    }
    this.boundDshHome = normalized
  }

  get size(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  get(
    filePath: string,
    identity: FileIdentityKey,
    parserVersion: number = SUMMARY_CACHE_PARSER_VERSION,
  ): { readonly payload: T; readonly warnings: readonly ScanWarning[] } | undefined {
    const key = normalizePathForCompare(filePath)
    const entry = this.map.get(key)
    if (!entry) return undefined

    if (
      entry.parserVersion !== parserVersion
      || entry.size !== identity.size
      || entry.mtimeNs !== identity.mtimeNs
      || entry.ctimeNs !== identity.ctimeNs
      || entry.dev !== identity.dev
      || entry.ino !== identity.ino
      || entry.sidecarSignature !== identity.sidecarSignature
    ) {
      this.map.delete(key)
      return undefined
    }

    // Refresh LRU recency.
    this.map.delete(key)
    this.map.set(key, entry)
    return { payload: entry.payload, warnings: entry.warnings }
  }

  set(
    filePath: string,
    identity: FileIdentityKey,
    payload: T,
    warnings: readonly ScanWarning[] = [],
    parserVersion: number = SUMMARY_CACHE_PARSER_VERSION,
  ): void {
    const key = normalizePathForCompare(filePath)
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
    this.map.set(key, {
      size: identity.size,
      mtimeNs: identity.mtimeNs,
      ...(identity.ctimeNs !== undefined ? { ctimeNs: identity.ctimeNs } : {}),
      dev: identity.dev,
      ino: identity.ino,
      ...(identity.sidecarSignature !== undefined ? { sidecarSignature: identity.sidecarSignature } : {}),
      parserVersion,
      payload,
      warnings: warnings.length > 0 ? [...warnings] : [],
    })
  }
}

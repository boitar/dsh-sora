/**
 * SSRF-hardened web page digesting (`sora_turbo_fetch`) for
 * `@dsh-sora/dsh-turbo-mode`.
 *
 * Security & performance guarantees (B01, B06, I07, I13, I14, I15, N04):
 * - Strictly allows only `http:` / `https:` schemes and rejects embedded credentials.
 * - Blocks `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`,
 *   single-label hosts, cloud IMDS (`169.254.169.254`), loopback, RFC1918,
 *   CGNAT (`100.64.0.0/10`), link-local, multicast/reserved IPv4 & IPv6, and
 *   IPv4-mapped IPv6 addresses unless explicitly matched by strict `webAllowedCidrs`.
 * - Resolves DNS ONCE per hop, validates EVERY returned IP, and pins the actual
 *   `node:http` / `node:https` TCP socket to the validated IP via custom `lookup`
 *   while preserving original `Host` header, TLS SNI (`servername`), and strict
 *   certificate verification (eliminating DNS rebinding TOCTOU).
 * - Fails closed on DNS failures (no unverified ambient proxy bypass).
 * - Re-validates every manual redirect hop (max 5 redirects) and streams bodies
 *   with a hard pre-allocation 2 MiB ceiling (zero `arrayBuffer()` fallback).
 * - Uses a linear O(N) HTML tokenizer/scanner with bounded tags/lines/headings/
 *   code blocks and segment joining (zero ReDoS, zero `$&`/`$1` replacement bug).
 * - Stores local disk cache in a per-instance private `0700` `mkdtemp` directory
 *   with `O_CREAT|O_EXCL` atomic temp+rename writes, fd-verified `fstat` reads,
 *   policy-bound cache keys, redirect-chain re-validation, accurate memory/disk
 *   quotas, and automatic teardown on `dispose()`.
 *
 * @module @dsh-sora/dsh-turbo-mode/web-digest
 */

import { createHash, randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

export const MAX_WEB_FETCH_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_WEB_DISK_CACHE_ENTRY_BYTES = 4 * 1024 * 1024 // 4 MiB hard cap before disk read
export const MAX_WEB_REDIRECTS = 5
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000
export const WEB_CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour
export const WEB_CACHE_MAX_ENTRIES = 32
export const WEB_CACHE_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB
export const WEB_CACHE_DIR_PREFIX = 'dsh-sora-turbo-web-'

export const MAX_HTML_TAGS = 50_000
export const MAX_MD_LINES = 20_000
export const MAX_HEADINGS = 500
export const MAX_CODE_BLOCKS = 500

const STRICT_WEB_CACHE_FILE_RE = /^web-[0-9a-f]{64}(?:-[0-9a-f]{16})?\.json$/
const STRICT_WEB_TMP_FILE_RE = /^\.tmp-web-[0-9a-f]{64}-\d+-\d+-[0-9a-f]{12}\.json$/
const STRICT_CIDR_PREFIX_RE = /^(?:0|[1-9]\d*)$/
const STRICT_DOMAIN_RULE_RE = /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const STALE_TMP_TTL_MS = 5 * 60 * 1000

export class WebDigestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WebDigestError'
    this.code = code
  }
}

// ── IPv4 / IPv6 CIDR parsing & SSRF filtering ───────────────────────────────

interface ParsedCidrV4 {
  readonly kind: 'ipv4'
  readonly base: number
  readonly mask: number
}

interface ParsedCidrV6 {
  readonly kind: 'ipv6'
  readonly base: bigint
  readonly mask: bigint
}

interface ParsedDomainRule {
  readonly kind: 'domain'
  readonly suffix: string // lowercase, either exact or leading-dot suffix
  readonly exact: boolean
}

export type AllowRule = ParsedCidrV4 | ParsedCidrV6 | ParsedDomainRule

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    acc = ((acc << 8) | n) >>> 0
  }
  return acc
}

function parseIpv6ToBigInt(raw: string, allowZone: boolean = false): bigint | null {
  let ip = raw.trim().toLowerCase()
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx !== -1) {
    // Reject IPv6 zone suffixes in CIDR / allowlist configuration (I13).
    if (!allowZone) return null
    ip = ip.slice(0, zoneIdx)
  }
  if (!ip) return null

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':')
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4ToUint32(ip.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const dbl = ip.split('::')
  if (dbl.length > 2) return null

  const left = dbl[0] ? dbl[0].split(':') : []
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(':') : []
  if (dbl.length === 1 && left.length !== 8) return null
  if (dbl.length === 2 && left.length + right.length >= 8) return null

  const missing = dbl.length === 2 ? 8 - (left.length + right.length) : 0
  const groups = [...left, ...new Array<string>(missing).fill('0'), ...right]
  if (groups.length !== 8) return null

  let val = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    val = (val << 16n) | BigInt(parseInt(g, 16))
  }
  return val
}

function ipv4Mask(prefix: number): number {
  if (prefix <= 0) return 0
  if (prefix >= 32) return 0xffffffff
  return (0xffffffff << (32 - prefix)) >>> 0
}

function ipv6Mask(prefix: number): bigint {
  if (prefix <= 0) return 0n
  if (prefix >= 128) return (1n << 128n) - 1n
  return (((1n << 128n) - 1n) << BigInt(128 - prefix)) & ((1n << 128n) - 1n)
}

/**
 * Strictly parse `webAllowedCidrs` entries (IPv4/IPv6 CIDR, single IP, or
 * domain/suffix). Rejects malformed prefixes (e.g. `192.0.2.0/`, `10.0.0.0/33`,
 * `10.0.0.0/-1`, `10.0.0.0/8/16`, `10.0.0.0/1.5`) fail-closed with `INVALID_CIDR`
 * (I13).
 */
export function parseAllowedCidrs(raw: string): readonly AllowRule[] {
  if (!raw || !raw.trim()) return []
  const rules: AllowRule[] = []
  for (const token of raw.split(/[\s,;]+/)) {
    const item = token.trim().toLowerCase()
    if (!item) continue
    if (item.includes('%')) {
      throw new WebDigestError('INVALID_CIDR', `IPv6 zone suffix is disallowed in allowlist entry ${JSON.stringify(token)}`)
    }

    if (item.includes('/')) {
      const slashParts = item.split('/')
      if (slashParts.length !== 2) {
        throw new WebDigestError('INVALID_CIDR', `Malformed CIDR entry ${JSON.stringify(token)}: unexpected '/' count`)
      }
      const addr = slashParts[0]!
      const prefixStr = slashParts[1]!
      if (!addr || !STRICT_CIDR_PREFIX_RE.test(prefixStr)) {
        throw new WebDigestError(
          'INVALID_CIDR',
          `Malformed CIDR prefix in ${JSON.stringify(token)}: prefix must be an unsigned decimal integer`,
        )
      }
      const prefix = Number(prefixStr)
      const v4 = parseIpv4ToUint32(addr)
      if (v4 !== null) {
        if (prefix < 0 || prefix > 32) {
          throw new WebDigestError('INVALID_CIDR', `IPv4 CIDR prefix out of range (0..32) in ${JSON.stringify(token)}`)
        }
        const mask = ipv4Mask(prefix)
        rules.push({ kind: 'ipv4', base: (v4 & mask) >>> 0, mask })
        continue
      }
      const v6 = parseIpv6ToBigInt(addr)
      if (v6 !== null) {
        if (prefix < 0 || prefix > 128) {
          throw new WebDigestError('INVALID_CIDR', `IPv6 CIDR prefix out of range (0..128) in ${JSON.stringify(token)}`)
        }
        const mask = ipv6Mask(prefix)
        rules.push({ kind: 'ipv6', base: v6 & mask, mask })
        continue
      }
      throw new WebDigestError('INVALID_CIDR', `Invalid IP address in CIDR entry ${JSON.stringify(token)}`)
    }

    const v4 = parseIpv4ToUint32(item)
    if (v4 !== null) {
      rules.push({ kind: 'ipv4', base: v4, mask: 0xffffffff })
      continue
    }
    const v6 = parseIpv6ToBigInt(item)
    if (v6 !== null) {
      rules.push({ kind: 'ipv6', base: v6, mask: (1n << 128n) - 1n })
      continue
    }

    // Reject malformed IP-like strings (e.g. "999.0.0.1", "127.0.0.1:8080", "2001::zzz")
    if (/^\d+(?:\.\d+)*$/.test(item) || item.includes(':')) {
      throw new WebDigestError('INVALID_CIDR', `Invalid IP/CIDR entry ${JSON.stringify(token)}`)
    }

    // Domain suffix rule (e.g. ".example.org", "*.example.org", or "docs.example.org")
    const cleaned = item.startsWith('*.') ? item.slice(1) : item
    if (!STRICT_DOMAIN_RULE_RE.test(cleaned) || cleaned === '.') {
      throw new WebDigestError('INVALID_CIDR', `Invalid domain allowlist entry ${JSON.stringify(token)}`)
    }
    if (cleaned.startsWith('.')) {
      rules.push({ kind: 'domain', suffix: cleaned, exact: false })
    } else {
      rules.push({ kind: 'domain', suffix: cleaned, exact: true })
    }
  }
  return rules
}

/** Deterministic SHA-256 digest of normalized allowlist policy (I14). */
export function computePolicyDigest(rules: readonly AllowRule[]): string {
  const canonical = new Set<string>()
  for (const r of rules) {
    if (r.kind === 'ipv4') {
      canonical.add(`v4:${r.base.toString(16)}/${r.mask.toString(16)}`)
    } else if (r.kind === 'ipv6') {
      canonical.add(`v6:${r.base.toString(16)}/${r.mask.toString(16)}`)
    } else {
      canonical.add(`dom:${r.exact ? 'exact' : 'suffix'}:${r.suffix}`)
    }
  }
  const sorted = [...canonical].sort().join('\n')
  return createHash('sha256').update(sorted).digest('hex')
}

function isDomainExplicitlyAllowed(hostname: string, rules: readonly AllowRule[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  for (const r of rules) {
    if (r.kind !== 'domain') continue
    if (r.exact) {
      if (host === r.suffix) return true
    } else {
      if (host === r.suffix.slice(1) || host.endsWith(r.suffix)) return true
    }
  }
  return false
}

function isIpExplicitlyAllowed(ip: string, rules: readonly AllowRule[]): boolean {
  const v4 = parseIpv4ToUint32(ip)
  if (v4 !== null) {
    for (const r of rules) {
      if (r.kind === 'ipv4' && ((v4 & r.mask) >>> 0) === r.base) return true
    }
    return false
  }
  const v6 = parseIpv6ToBigInt(ip, true)
  if (v6 !== null) {
    for (const r of rules) {
      if (r.kind === 'ipv6' && (v6 & r.mask) === r.base) return true
    }
    // Also check IPv4-mapped IPv6 against IPv4 allow rules
    if ((v6 >> 32n) === 0xffffn) {
      const mappedV4 = Number(v6 & 0xffffffffn) >>> 0
      for (const r of rules) {
        if (r.kind === 'ipv4' && ((mappedV4 & r.mask) >>> 0) === r.base) return true
      }
    }
  }
  return false
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number, string]> = [
  [0x00000000, ipv4Mask(8), '0.0.0.0/8 (unspecified)'],
  [0x0a000000, ipv4Mask(8), '10.0.0.0/8 (RFC1918 private)'],
  [0x64400000, ipv4Mask(10), '100.64.0.0/10 (CGNAT)'],
  [0x7f000000, ipv4Mask(8), '127.0.0.0/8 (loopback)'],
  [0xa9fe0000, ipv4Mask(16), '169.254.0.0/16 (link-local / IMDS)'],
  [0xac100000, ipv4Mask(12), '172.16.0.0/12 (RFC1918 private)'],
  [0xc0000000, ipv4Mask(24), '192.0.0.0/24 (reserved)'],
  [0xc0000200, ipv4Mask(24), '192.0.2.0/24 (TEST-NET-1)'],
  [0xc0a80000, ipv4Mask(16), '192.168.0.0/16 (RFC1918 private)'],
  [0xc6120000, ipv4Mask(15), '198.18.0.0/15 (benchmarking)'],
  [0xc6336400, ipv4Mask(24), '198.51.100.0/24 (TEST-NET-2)'],
  [0xcb007100, ipv4Mask(24), '203.0.113.0/24 (TEST-NET-3)'],
  [0xe0000000, ipv4Mask(4), '224.0.0.0/4 (multicast)'],
  [0xf0000000, ipv4Mask(4), '240.0.0.0/4 (reserved)'],
]

/** High-risk ranges that remain blocked even for domain-allowlisted hosts unless explicitly IP/CIDR-allowlisted. */
function classifyAlwaysDangerousIp(ip: string): string | null {
  const v4 = parseIpv4ToUint32(ip)
  if (v4 !== null) {
    if (((v4 & ipv4Mask(8)) >>> 0) === 0x00000000) return '0.0.0.0/8 (unspecified)'
    if (((v4 & ipv4Mask(8)) >>> 0) === 0x7f000000) return '127.0.0.0/8 (loopback)'
    if (((v4 & ipv4Mask(16)) >>> 0) === 0xa9fe0000) return '169.254.0.0/16 (link-local / IMDS)'
    return null
  }
  const v6 = parseIpv6ToBigInt(ip, true)
  if (v6 !== null) {
    if (v6 === 0n) return '::/128 (unspecified)'
    if (v6 === 1n) return '::1/128 (loopback)'
    if ((v6 & ipv6Mask(10)) === (0xfe80n << 112n)) return 'fe80::/10 (IPv6 link-local)'
    if ((v6 >> 32n) === 0xffffn) {
      const mapped = Number(v6 & 0xffffffffn) >>> 0
      if (((mapped & ipv4Mask(8)) >>> 0) === 0x00000000) return 'IPv4-mapped 0.0.0.0/8 (unspecified)'
      if (((mapped & ipv4Mask(8)) >>> 0) === 0x7f000000) return 'IPv4-mapped 127.0.0.0/8 (loopback)'
      if (((mapped & ipv4Mask(16)) >>> 0) === 0xa9fe0000) return 'IPv4-mapped 169.254.0.0/16 (link-local / IMDS)'
    }
    return null
  }
  return 'unparseable IP address'
}

function classifyBlockedIpv4(v4: number): string | null {
  for (const [base, mask, label] of BLOCKED_IPV4_CIDRS) {
    if (((v4 & mask) >>> 0) === base) return label
  }
  return null
}

function classifyBlockedIp(ip: string): string | null {
  const v4 = parseIpv4ToUint32(ip)
  if (v4 !== null) {
    return classifyBlockedIpv4(v4)
  }
  const v6 = parseIpv6ToBigInt(ip, true)
  if (v6 !== null) {
    if (v6 === 0n) return '::/128 (unspecified)'
    if (v6 === 1n) return '::1/128 (loopback)'
    if ((v6 & ipv6Mask(7)) === (0xfc00n << 112n)) return 'fc00::/7 (IPv6 ULA private)'
    if ((v6 & ipv6Mask(10)) === (0xfe80n << 112n)) return 'fe80::/10 (IPv6 link-local)'
    if ((v6 & ipv6Mask(8)) === (0xff00n << 112n)) return 'ff00::/8 (IPv6 multicast)'
    if ((v6 & ipv6Mask(96)) === (0x0064ff9bn << 96n)) return '64:ff9b::/96 (NAT64)'
    if ((v6 >> 32n) === 0xffffn) {
      const mapped = Number(v6 & 0xffffffffn) >>> 0
      const reason = classifyBlockedIpv4(mapped)
      if (reason) return `IPv4-mapped ${reason}`
    }
    return null
  }
  return 'unparseable IP address'
}

export type LookupAllFn = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>

const defaultLookupAll: LookupAllFn = async (hostname) => {
  const res = await dnsLookup(hostname, { all: true, verbatim: true })
  return res.map((r) => ({ address: r.address, family: r.family }))
}

export interface ValidatedFetchTarget {
  readonly url: URL
  readonly pinnedAddress: string
  readonly pinnedFamily: 4 | 6
  readonly resolvedAddresses: ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>
}

async function lookupWithDeadline(
  lookupFn: LookupAllFn,
  hostname: string,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_WEB_FETCH_TIMEOUT_MS,
): Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>> {
  if (signal?.aborted) {
    throw new WebDigestError('CANCELLED', 'Web fetch cancelled during DNS lookup')
  }
  if (timeoutMs <= 0) {
    throw new WebDigestError('FETCH_TIMEOUT', `DNS lookup timed out for ${JSON.stringify(hostname)}`)
  }

  return await new Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const doneResolve = (val: ReadonlyArray<{ readonly address: string; readonly family?: number }>): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const doneReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = (): void => {
      doneReject(new WebDigestError('CANCELLED', 'Web fetch cancelled during DNS lookup'))
    }
    const timer = setTimeout(() => {
      doneReject(new WebDigestError('FETCH_TIMEOUT', `DNS lookup timed out after ${timeoutMs}ms for ${JSON.stringify(hostname)}`))
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })

    Promise.resolve()
      .then(() => lookupFn(hostname))
      .then(doneResolve, (err) => {
        doneReject(
          err instanceof WebDigestError
            ? err
            : new WebDigestError(
                'DNS_FAILED',
                `Failed to resolve hostname ${JSON.stringify(hostname)}: ${err instanceof Error ? err.message : String(err)}`,
              ),
        )
      })
  })
}

export interface ResolveTargetOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/**
 * Strictly validate a target URL against SSRF rules (scheme, host, literal IP,
 * and DNS-resolved IP addresses) and return the pinned target IP to bind the
 * actual TCP socket without a second DNS resolution (B01, R2-I01).
 *
 * Always fails closed on DNS lookup failures, timeouts, or cancellations.
 */
export async function resolveValidatedFetchTarget(
  rawUrl: string,
  allowedCidrsRaw: string = '',
  lookupFn: LookupAllFn = defaultLookupAll,
  preParsedRules?: readonly AllowRule[],
  opts?: ResolveTargetOptions,
): Promise<ValidatedFetchTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new WebDigestError('INVALID_URL', `Malformed URL: ${rawUrl}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebDigestError(
      'SSRF_BLOCKED',
      `Disallowed URL protocol ${JSON.stringify(parsed.protocol)}; only http: and https: are allowed`,
    )
  }
  if (parsed.username || parsed.password) {
    throw new WebDigestError('SSRF_BLOCKED', 'URLs containing embedded credentials are not allowed')
  }

  const hostRaw = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!hostRaw) {
    throw new WebDigestError('INVALID_URL', 'URL hostname is empty')
  }

  const rules = preParsedRules ?? parseAllowedCidrs(allowedCidrsRaw)
  const ipKind = isIP(hostRaw)

  if (ipKind !== 0) {
    const family: 4 | 6 = ipKind === 6 ? 6 : 4
    if (!isIpExplicitlyAllowed(hostRaw, rules)) {
      const blocked = classifyBlockedIp(hostRaw)
      if (blocked) {
        throw new WebDigestError('SSRF_BLOCKED', `Blocked target IP ${hostRaw}: ${blocked}`)
      }
    }
    return {
      url: parsed,
      pinnedAddress: hostRaw,
      pinnedFamily: family,
      resolvedAddresses: [{ address: hostRaw, family }],
    }
  }

  const domainAllowed = isDomainExplicitlyAllowed(hostRaw, rules)
  if (!domainAllowed) {
    if (
      hostRaw === 'localhost' ||
      hostRaw.endsWith('.localhost') ||
      hostRaw.endsWith('.local') ||
      hostRaw.endsWith('.internal') ||
      hostRaw.endsWith('.home.arpa') ||
      !hostRaw.includes('.')
    ) {
      throw new WebDigestError('SSRF_BLOCKED', `Blocked local/internal hostname ${JSON.stringify(hostRaw)}`)
    }
  }

  const addresses = await lookupWithDeadline(
    lookupFn,
    hostRaw,
    opts?.signal,
    opts?.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS,
  )

  if (!addresses || addresses.length === 0) {
    throw new WebDigestError('DNS_FAILED', `No DNS records returned for ${JSON.stringify(hostRaw)}`)
  }

  const validated: Array<{ readonly address: string; readonly family: 4 | 6 }> = []
  for (const rec of addresses) {
    const addr = typeof rec?.address === 'string' ? rec.address.trim() : ''
    // Reject any IPv6 zone suffix `%` returned by DNS lookup fail-closed (I13 residual).
    if (!addr || addr.includes('%')) {
      throw new WebDigestError('SSRF_BLOCKED', `Hostname ${JSON.stringify(hostRaw)} resolved to invalid or zoned IP ${JSON.stringify(addr)}`)
    }
    const kind = isIP(addr)
    if (kind !== 4 && kind !== 6) {
      throw new WebDigestError('SSRF_BLOCKED', `Hostname ${JSON.stringify(hostRaw)} resolved to invalid IP ${JSON.stringify(addr)}`)
    }
    const family: 4 | 6 = kind === 6 ? 6 : 4

    if (!isIpExplicitlyAllowed(addr, rules)) {
      if (domainAllowed) {
        const dangerous = classifyAlwaysDangerousIp(addr)
        if (dangerous) {
          throw new WebDigestError(
            'SSRF_BLOCKED',
            `Hostname ${JSON.stringify(hostRaw)} resolved to blocked IP ${addr}: ${dangerous}`,
          )
        }
      } else {
        const blocked = classifyBlockedIp(addr)
        if (blocked) {
          throw new WebDigestError(
            'SSRF_BLOCKED',
            `Hostname ${JSON.stringify(hostRaw)} resolved to blocked IP ${addr}: ${blocked}`,
          )
        }
      }
    }

    validated.push({ address: addr, family })
  }

  return {
    url: parsed,
    pinnedAddress: validated[0]!.address,
    pinnedFamily: validated[0]!.family,
    resolvedAddresses: validated,
  }
}

/**
 * Convenience wrapper returning the validated `URL` after full SSRF + DNS checks.
 */
export async function validateFetchTargetUrl(
  rawUrl: string,
  allowedCidrsRaw: string = '',
  lookupFn: LookupAllFn = defaultLookupAll,
): Promise<URL> {
  const target = await resolveValidatedFetchTarget(rawUrl, allowedCidrsRaw, lookupFn)
  return target.url
}

// ── Linear O(N) Zero-Dependency HTML -> Markdown + Heading Outline (I07) ────

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
}

function isSafeUnicodeCodePoint(cp: number): boolean {
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
}

function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,16});/gi, (full, body: string) => {
    const low = body.toLowerCase()
    if (Object.hasOwn(HTML_ENTITIES, low)) return HTML_ENTITIES[low]!
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16)
      return isSafeUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : full
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10)
      return isSafeUnicodeCodePoint(cp) ? String.fromCodePoint(cp) : full
    }
    return full
  })
}

export interface WebHeadingEntry {
  readonly line: number
  readonly level: number
  readonly text: string
}

export interface DigestedWebPage {
  readonly url: string
  readonly finalUrl: string
  readonly redirectChain: readonly string[]
  readonly title: string
  readonly contentType: string
  readonly fetchedAt: number
  readonly markdown: string
  readonly lines: readonly string[]
  readonly headings: readonly WebHeadingEntry[]
  readonly byteLength: number
  /** Unique 16-hex version binding memory entry and disk cache file identity (I05). */
  readonly version?: string
}

type HtmlToken =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'open'; readonly tag: string; readonly attrs: string; readonly selfClosing: boolean }
  | { readonly kind: 'close'; readonly tag: string }

const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'textarea'])
const SKIP_SUBTREE_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe'])
const BOILERPLATE_CHROME_TAGS = new Set(['nav', 'footer', 'aside'])
const BLOCK_CLOSE_TAGS = new Set([
  'p',
  'div',
  'section',
  'header',
  'table',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'article',
  'main',
])

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 58 || // ':'
    code === 95    // '_'
  )
}

function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function indexOfAsciiIgnoreCase(haystack: string, needleLower: string, fromIndex: number): number {
  const hLen = haystack.length
  const nLen = needleLower.length
  if (nLen === 0) return fromIndex
  const limit = hLen - nLen
  const firstCode = needleLower.charCodeAt(0)
  for (let i = fromIndex; i <= limit; i++) {
    let ch = haystack.charCodeAt(i)
    if (ch >= 65 && ch <= 90) ch += 32
    if (ch !== firstCode) continue
    let matched = true
    for (let j = 1; j < nLen; j++) {
      let hc = haystack.charCodeAt(i + j)
      if (hc >= 65 && hc <= 90) hc += 32
      if (hc !== needleLower.charCodeAt(j)) {
        matched = false
        break
      }
    }
    if (matched) return i
  }
  return -1
}

/**
 * Linear O(N) HTML tokenizer bounded by `MAX_HTML_TAGS`.
 * Zero backtracking regexes; raw-text elements (`<script>`, `<style>`, etc.)
 * jump directly to their closing tag using zero-allocation ASCII matching.
 */
function scanHtmlTokens(html: string, maxTags: number = MAX_HTML_TAGS): HtmlToken[] {
  const tokens: HtmlToken[] = []
  const len = html.length
  let i = 0
  let tagCount = 0

  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      if (i < len) tokens.push({ kind: 'text', text: html.slice(i) })
      break
    }
    if (lt > i) {
      tokens.push({ kind: 'text', text: html.slice(i, lt) })
    }

    if (lt + 1 >= len) {
      tokens.push({ kind: 'text', text: '<' })
      break
    }

    // Comment <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      if (end === -1) break
      i = end + 3
      continue
    }

    // Declaration / processing instruction (<!DOCTYPE ...>, <?...?>)
    const nextCode = html.charCodeAt(lt + 1)
    if (nextCode === 33 || nextCode === 63) {
      const end = html.indexOf('>', lt + 2)
      if (end === -1) break
      i = end + 1
      continue
    }

    // Closing tag </name ...>
    if (nextCode === 47) {
      let p = lt + 2
      while (p < len && isAsciiWs(html.charCodeAt(p))) p += 1
      const nameStart = p
      while (p < len && isTagNameChar(html.charCodeAt(p))) p += 1
      const tag = html.slice(nameStart, p).toLowerCase()
      const end = html.indexOf('>', p)
      if (end === -1) break
      if (tag) {
        tagCount += 1
        if (tagCount > maxTags) break
        tokens.push({ kind: 'close', tag })
      }
      i = end + 1
      continue
    }

    // Opening tag must start with ASCII letter; otherwise treat '<' as literal text
    if (!isAsciiLetter(nextCode)) {
      tokens.push({ kind: 'text', text: '<' })
      i = lt + 1
      continue
    }

    let p = lt + 1
    while (p < len && isTagNameChar(html.charCodeAt(p))) p += 1
    const tag = html.slice(lt + 1, p).toLowerCase()

    // Scan attributes respecting single/double quotes linearly
    const attrStart = p
    let quote = 0
    while (p < len) {
      const ch = html.charCodeAt(p)
      if (quote !== 0) {
        if (ch === quote) quote = 0
      } else if (ch === 34 || ch === 39) {
        quote = ch
      } else if (ch === 62) {
        break
      }
      p += 1
    }
    if (p >= len) {
      // Unterminated tag at EOF
      break
    }

    let attrEnd = p
    let selfClosing = false
    let trimEnd = attrEnd
    while (trimEnd > attrStart && isAsciiWs(html.charCodeAt(trimEnd - 1))) trimEnd -= 1
    if (trimEnd > attrStart && html.charCodeAt(trimEnd - 1) === 47) {
      // Only treat trailing '/' as self-closing if not glued onto an unquoted attribute value
      // (e.g. `<a href=https://example.com/>`) and never self-close raw-text tags (I07 residual).
      const slashIdx = trimEnd - 1
      const prevCode = slashIdx > attrStart ? html.charCodeAt(slashIdx - 1) : 0
      const cleanSlashBoundary =
        slashIdx === attrStart || isAsciiWs(prevCode) || prevCode === 34 || prevCode === 39
      if (cleanSlashBoundary && !RAW_TEXT_TAGS.has(tag)) {
        selfClosing = true
        attrEnd = slashIdx
      } else {
        attrEnd = trimEnd
      }
    } else {
      attrEnd = trimEnd
    }

    const attrs = html.slice(attrStart, attrEnd)
    tagCount += 1
    if (tagCount > maxTags) break
    tokens.push({ kind: 'open', tag, attrs, selfClosing })
    i = p + 1

    // Raw text tags: skip directly to matching </tag> with strict tag-boundary check (R2-I07: reject </scriptx>).
    if (!selfClosing && RAW_TEXT_TAGS.has(tag)) {
      const closeNeedle = `</${tag}`
      let searchFrom = i
      let matchedCloseGt = -1
      while (searchFrom < len) {
        const closeStart = indexOfAsciiIgnoreCase(html, closeNeedle, searchFrom)
        if (closeStart === -1) break
        const afterIdx = closeStart + closeNeedle.length
        if (afterIdx >= len) break
        const boundaryCode = html.charCodeAt(afterIdx)
        // Must be followed by ASCII whitespace, '>', or '/' to be a genuine closing tag!
        if (boundaryCode === 62 || boundaryCode === 47 || isAsciiWs(boundaryCode)) {
          const closeGt = html.indexOf('>', afterIdx)
          if (closeGt !== -1) {
            matchedCloseGt = closeGt
          }
          break
        }
        searchFrom = afterIdx
      }
      if (matchedCloseGt === -1) {
        break
      }
      tokens.push({ kind: 'close', tag })
      i = matchedCloseGt + 1
    }
  }

  return tokens
}

/** Linear attribute extractor (handles double-quoted, single-quoted, and unquoted attrs). */
function extractHtmlAttr(attrs: string, targetName: string): string | null {
  const len = attrs.length
  let i = 0
  while (i < len) {
    while (i < len && isAsciiWs(attrs.charCodeAt(i))) i += 1
    if (i >= len) break
    const nameStart = i
    while (i < len) {
      const c = attrs.charCodeAt(i)
      if (isAsciiWs(c) || c === 61) break
      i += 1
    }
    const name = attrs.slice(nameStart, i).toLowerCase()
    while (i < len && isAsciiWs(attrs.charCodeAt(i))) i += 1
    let value = ''
    if (i < len && attrs.charCodeAt(i) === 61) {
      i += 1
      while (i < len && isAsciiWs(attrs.charCodeAt(i))) i += 1
      if (i < len && (attrs.charCodeAt(i) === 34 || attrs.charCodeAt(i) === 39)) {
        const q = attrs.charCodeAt(i)
        i += 1
        const valStart = i
        while (i < len && attrs.charCodeAt(i) !== q) i += 1
        value = attrs.slice(valStart, i)
        if (i < len) i += 1
      } else {
        const valStart = i
        while (i < len && !isAsciiWs(attrs.charCodeAt(i))) i += 1
        value = attrs.slice(valStart, i)
      }
    }
    if (name === targetName) return value
  }
  return null
}

function looksLikeHtmlBody(rawBody: string): boolean {
  const sample = rawBody.slice(0, 4096).toLowerCase()
  return (
    sample.includes('<!doctype html') ||
    sample.includes('<html') ||
    sample.includes('<body') ||
    sample.includes('<h1') ||
    sample.includes('<h2') ||
    sample.includes('<h3') ||
    sample.includes('<p>') ||
    sample.includes('<p ') ||
    sample.includes('<article') ||
    sample.includes('<main')
  )
}

interface SubtreeSlice {
  readonly start: number
  readonly end: number
  readonly textChars: number
}

/** Single-pass strict O(T) stack-based locator using O(1) open-tag count map (R2-I07). */
function findBestSubtree(tokens: readonly HtmlToken[], tags: ReadonlySet<string>): SubtreeSlice | null {
  let best: SubtreeSlice | null = null
  const stack: Array<{ readonly tag: string; readonly start: number; textChars: number }> = []
  const openCountByTag = new Map<string, number>()
  let skipDepth = 0

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind === 'open' && !tok.selfClosing) {
      if (SKIP_SUBTREE_TAGS.has(tok.tag)) {
        skipDepth += 1
      }
      if (tags.has(tok.tag)) {
        stack.push({ tag: tok.tag, start: i + 1, textChars: 0 })
        openCountByTag.set(tok.tag, (openCountByTag.get(tok.tag) ?? 0) + 1)
      }
    } else if (tok.kind === 'close') {
      if (SKIP_SUBTREE_TAGS.has(tok.tag) && skipDepth > 0) {
        skipDepth -= 1
      }
      if (tags.has(tok.tag) && (openCountByTag.get(tok.tag) ?? 0) > 0) {
        // Guaranteed matching open tag exists; pop frames strictly once (amortized O(1)).
        while (stack.length > 0) {
          const frame = stack.pop()!
          const prevCount = openCountByTag.get(frame.tag) ?? 1
          if (prevCount <= 1) openCountByTag.delete(frame.tag)
          else openCountByTag.set(frame.tag, prevCount - 1)
          if (stack.length > 0) {
            stack[stack.length - 1]!.textChars += frame.textChars
          }
          if (frame.tag === tok.tag) {
            if (!best || frame.textChars > best.textChars) {
              best = { start: frame.start, end: i, textChars: frame.textChars }
            }
            break
          }
        }
      }
    } else if (tok.kind === 'text' && skipDepth === 0 && stack.length > 0) {
      stack[stack.length - 1]!.textChars += tok.text.trim().length
    }
  }

  // Handle unclosed matching tags gracefully
  while (stack.length > 0) {
    const frame = stack.pop()!
    if (stack.length > 0) {
      stack[stack.length - 1]!.textChars += frame.textChars
    }
    if (!best || frame.textChars > best.textChars) {
      best = { start: frame.start, end: tokens.length, textChars: frame.textChars }
    }
  }

  return best
}

function collapseTextLineWhitespace(segment: string): string {
  const rawLines = segment.split('\n')
  for (let i = 0; i < rawLines.length; i++) {
    rawLines[i] = rawLines[i]!.replace(/[ \t]+/g, ' ').trimEnd()
  }
  return rawLines.join('\n')
}

export function htmlToStructuredMarkdown(
  rawBody: string,
  contentType: string,
): { readonly title: string; readonly markdown: string; readonly lines: readonly string[]; readonly headings: readonly WebHeadingEntry[] } {
  const lowCt = contentType.toLowerCase()
  const isHtml = lowCt.includes('text/html') || lowCt.includes('application/xhtml') || (!lowCt && looksLikeHtmlBody(rawBody))

  if (!isHtml) {
    const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
    const rawLines = normalized ? normalized.split('\n') : []
    const lines = rawLines.length > MAX_MD_LINES ? rawLines.slice(0, MAX_MD_LINES) : rawLines
    const finalMd = lines.join('\n')
    const headings = extractMarkdownHeadings(lines)
    return {
      title: headings[0]?.text ?? '',
      markdown: finalMd,
      lines,
      headings,
    }
  }

  const tokens = scanHtmlTokens(rawBody, MAX_HTML_TAGS)

  // Extract <title> linearly
  let title = ''
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok.kind === 'open' && !tok.selfClosing && tok.tag === 'title') {
      const parts: string[] = []
      for (let j = i + 1; j < tokens.length; j++) {
        const inner = tokens[j]!
        if (inner.kind === 'close' && inner.tag === 'title') break
        if (inner.kind === 'text') parts.push(inner.text)
      }
      title = decodeHtmlEntities(parts.join('')).replace(/\s+/g, ' ').trim()
      break
    }
  }

  // Prefer substantial <main> or <article> to strip sidebar/footer boilerplate; else <body>
  const mainSlice = findBestSubtree(tokens, new Set(['main', 'article']))
  let sliceStart = 0
  let sliceEnd = tokens.length
  let stripBoilerplateChrome = true

  if (mainSlice && mainSlice.textChars >= 160) {
    sliceStart = mainSlice.start
    sliceEnd = mainSlice.end
    stripBoilerplateChrome = false
  } else {
    const bodySlice = findBestSubtree(tokens, new Set(['body']))
    if (bodySlice) {
      sliceStart = bodySlice.start
      sliceEnd = bodySlice.end
    }
  }

  // Output segments keep fenced code blocks isolated from whitespace collapsing
  // and completely avoid `String.prototype.replace` `$&`/`$1` replacement hazards (I07).
  const segments: Array<{ readonly kind: 'text' | 'code'; readonly content: string }> = []
  let textBuf: string[] = []
  const flushTextBuf = (): void => {
    if (textBuf.length > 0) {
      segments.push({ kind: 'text', content: textBuf.join('') })
      textBuf = []
    }
  }

  let skipDepth = 0
  let chromeSkipDepth = 0
  let preDepth = 0
  let preBuf: string[] = []
  let codeBlockCount = 0

  let headingLevel = 0
  let headingBuf: string[] = []

  let inlineCodeDepth = 0
  let inlineCodeBuf: string[] = []

  let linkHref: string | null = null
  let linkActive = false
  let linkBuf: string[] = []

  const emitInline = (s: string): void => {
    if (headingLevel > 0) {
      headingBuf.push(s)
    } else if (linkActive) {
      linkBuf.push(s)
    } else {
      textBuf.push(s)
    }
  }

  for (let i = sliceStart; i < sliceEnd; i++) {
    const tok = tokens[i]!

    if (tok.kind === 'open') {
      if (SKIP_SUBTREE_TAGS.has(tok.tag)) {
        if (!tok.selfClosing) skipDepth += 1
        continue
      }
      if (stripBoilerplateChrome && BOILERPLATE_CHROME_TAGS.has(tok.tag)) {
        if (!tok.selfClosing) chromeSkipDepth += 1
        continue
      }
      if (skipDepth > 0 || chromeSkipDepth > 0) continue

      if (preDepth > 0) {
        if (tok.tag === 'pre' && !tok.selfClosing) preDepth += 1
        if (tok.tag === 'br') preBuf.push('\n')
        continue
      }

      if (tok.tag === 'pre' && !tok.selfClosing) {
        preDepth = 1
        preBuf = []
        continue
      }

      if (tok.tag.length === 2 && tok.tag[0] === 'h' && tok.tag[1]! >= '1' && tok.tag[1]! <= '6' && !tok.selfClosing) {
        if (headingLevel === 0) {
          headingLevel = Number(tok.tag[1]!)
          headingBuf = []
        }
        continue
      }

      if (tok.tag === 'code' && !tok.selfClosing) {
        if (inlineCodeDepth === 0) inlineCodeBuf = []
        inlineCodeDepth += 1
        continue
      }

      if (tok.tag === 'a' && !tok.selfClosing && !linkActive) {
        const hrefRaw = extractHtmlAttr(tok.attrs, 'href')
        linkHref = hrefRaw !== null ? decodeHtmlEntities(hrefRaw.trim()) : null
        linkActive = true
        linkBuf = []
        continue
      }

      if (tok.tag === 'li') {
        textBuf.push('\n- ')
      } else if (tok.tag === 'blockquote') {
        textBuf.push('\n> ')
      } else if (tok.tag === 'tr') {
        textBuf.push('\n| ')
      } else if (tok.tag === 'hr') {
        textBuf.push('\n---\n')
      } else if (tok.tag === 'br') {
        emitInline('\n')
      }
      continue
    }

    if (tok.kind === 'close') {
      if (SKIP_SUBTREE_TAGS.has(tok.tag)) {
        if (skipDepth > 0) skipDepth -= 1
        continue
      }
      if (stripBoilerplateChrome && BOILERPLATE_CHROME_TAGS.has(tok.tag)) {
        if (chromeSkipDepth > 0) chromeSkipDepth -= 1
        continue
      }
      if (skipDepth > 0 || chromeSkipDepth > 0) continue

      if (preDepth > 0) {
        if (tok.tag === 'pre') {
          preDepth -= 1
          if (preDepth === 0) {
            if (codeBlockCount < MAX_CODE_BLOCKS) {
              codeBlockCount += 1
              const cleaned = decodeHtmlEntities(preBuf.join('')).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
              flushTextBuf()
              segments.push({ kind: 'code', content: `\n\`\`\`\n${cleaned}\n\`\`\`\n` })
            }
            preBuf = []
          }
        }
        continue
      }

      if (tok.tag === 'code' && inlineCodeDepth > 0) {
        inlineCodeDepth -= 1
        if (inlineCodeDepth === 0) {
          const codeText = decodeHtmlEntities(inlineCodeBuf.join('')).replace(/\s+/g, ' ').trim()
          inlineCodeBuf = []
          if (codeText) emitInline(`\`${codeText}\``)
        }
        continue
      }

      if (tok.tag === 'a' && linkActive) {
        const label = decodeHtmlEntities(linkBuf.join('')).replace(/\s+/g, ' ').trim()
        const href = linkHref ?? ''
        linkActive = false
        linkHref = null
        linkBuf = []
        if (label) {
          if (/^(?:https?:\/\/|\/|#)/i.test(href)) {
            emitInline(`[${label}](${href})`)
          } else {
            emitInline(label)
          }
        }
        continue
      }

      if (headingLevel > 0 && tok.tag === `h${headingLevel}`) {
        const hText = decodeHtmlEntities(headingBuf.join('')).replace(/\s+/g, ' ').trim()
        const lvl = headingLevel
        headingLevel = 0
        headingBuf = []
        if (hText) {
          textBuf.push(`\n\n${'#'.repeat(lvl)} ${hText}\n\n`)
        } else {
          textBuf.push('\n')
        }
        continue
      }

      if (tok.tag === 'li') {
        textBuf.push('\n')
      } else if (tok.tag === 'blockquote') {
        textBuf.push('\n\n')
      } else if (tok.tag === 'td' || tok.tag === 'th') {
        textBuf.push(' | ')
      } else if (tok.tag === 'tr') {
        textBuf.push('\n')
      } else if (BLOCK_CLOSE_TAGS.has(tok.tag)) {
        textBuf.push('\n\n')
      }
      continue
    }

    // Text token
    if (skipDepth > 0 || chromeSkipDepth > 0) continue

    if (preDepth > 0) {
      preBuf.push(tok.text)
    } else if (inlineCodeDepth > 0) {
      inlineCodeBuf.push(tok.text)
    } else if (headingLevel > 0) {
      headingBuf.push(tok.text)
    } else if (linkActive) {
      linkBuf.push(tok.text)
    } else {
      textBuf.push(decodeHtmlEntities(tok.text))
    }
  }

  // Flush any unclosed buffers gracefully
  if (headingLevel > 0 && headingBuf.length > 0) {
    const hText = decodeHtmlEntities(headingBuf.join('')).replace(/\s+/g, ' ').trim()
    if (hText) textBuf.push(`\n\n${'#'.repeat(headingLevel)} ${hText}\n\n`)
  }
  if (linkActive && linkBuf.length > 0) {
    const label = decodeHtmlEntities(linkBuf.join('')).replace(/\s+/g, ' ').trim()
    if (label) textBuf.push(label)
  }
  if (preDepth > 0 && preBuf.length > 0 && codeBlockCount < MAX_CODE_BLOCKS) {
    const cleaned = decodeHtmlEntities(preBuf.join('')).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
    flushTextBuf()
    segments.push({ kind: 'code', content: `\n\`\`\`\n${cleaned}\n\`\`\`\n` })
  }
  flushTextBuf()

  // Assemble final markdown: collapse whitespace AND excessive blank lines ONLY
  // in non-code segments so code blocks preserve internal blank lines verbatim (I07, R2-I07)!
  const assembled: string[] = []
  for (const seg of segments) {
    if (seg.kind === 'code') {
      // Ensure clean separation without disturbing internal code newlines.
      if (assembled.length > 0) {
        const prev = assembled[assembled.length - 1]!
        if (prev.endsWith('\n\n')) {
          assembled.push(seg.content.replace(/^\n+/, ''))
        } else if (prev.endsWith('\n')) {
          assembled.push(seg.content)
        } else {
          assembled.push(`\n${seg.content}`)
        }
      } else {
        assembled.push(seg.content)
      }
    } else {
      const collapsed = collapseTextLineWhitespace(seg.content).replace(/\n{3,}/g, '\n\n')
      if (assembled.length > 0 && assembled[assembled.length - 1]!.endsWith('\n')) {
        assembled.push(collapsed.replace(/^\n{2,}/, '\n'))
      } else {
        assembled.push(collapsed)
      }
    }
  }

  let text = assembled.join('').trim()
  if (title && !text.startsWith('# ')) {
    text = text ? `# ${title}\n\n${text}` : `# ${title}`
  }

  const rawLines = text ? text.split('\n') : []
  const lines = rawLines.length > MAX_MD_LINES ? rawLines.slice(0, MAX_MD_LINES) : rawLines
  const finalMd = lines.length === rawLines.length ? text : lines.join('\n')
  const headings = extractMarkdownHeadings(lines)
  return { title, markdown: finalMd, lines, headings }
}

function extractMarkdownHeadings(lines: readonly string[]): WebHeadingEntry[] {
  const headings: WebHeadingEntry[] = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (m) {
      headings.push({
        line: i + 1,
        level: m[1]!.length,
        text: m[2]!.trim(),
      })
      if (headings.length >= MAX_HEADINGS) break
    }
  }
  return headings
}

// ── Pinned Streaming HTTP/HTTPS Transport (B01) ─────────────────────────────

export interface PinnedTransportRequest {
  readonly target: ValidatedFetchTarget
  readonly headers: Record<string, string>
  readonly maxBytes: number
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export interface PinnedTransportResponse {
  readonly status: number
  readonly statusText: string
  readonly headers: Record<string, string>
  /** Bounded streaming body (either Node Readable or Web ReadableStream). */
  readonly body: Readable | ReadableStream<Uint8Array> | null
  readonly cancel?: () => void
}

export type PinnedTransportFn = (req: PinnedTransportRequest) => Promise<PinnedTransportResponse>

function normalizeHeaderMap(rawHeaders: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v
    } else if (Array.isArray(v)) {
      out[k.toLowerCase()] = v.join(', ')
    }
  }
  return out
}

/**
 * Default pinned HTTP/HTTPS transport using `node:http` / `node:https`.
 *
 * Supplies a custom `lookup` callback that returns ONLY `target.pinnedAddress`
 * and `target.pinnedFamily`, completely preventing a second DNS lookup (no DNS
 * rebinding TOCTOU window), while preserving original `Host` header, TLS SNI
 * `servername`, and strict `rejectUnauthorized: true` certificate verification.
 */
export function defaultPinnedTransport(reqSpec: PinnedTransportRequest): Promise<PinnedTransportResponse> {
  return new Promise<PinnedTransportResponse>((resolve, reject) => {
    const { target, headers, timeoutMs, signal } = reqSpec
    if (signal?.aborted) {
      reject(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
      return
    }

    const isHttps = target.url.protocol === 'https:'
    const rawHost = target.url.hostname.replace(/^\[|\]$/g, '')
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80
    const path = `${target.url.pathname || '/'}${target.url.search}`

    let settled = false
    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const pinnedLookup = (
      _hostname: string,
      opts: unknown,
      cb?: (...args: unknown[]) => void,
    ): void => {
      const callback = typeof opts === 'function' ? opts : cb
      if (typeof callback !== 'function') return
      const wantAll =
        typeof opts === 'object' && opts !== null && (opts as { readonly all?: boolean }).all === true
      if (wantAll) {
        callback(null, [{ address: target.pinnedAddress, family: target.pinnedFamily }])
      } else {
        callback(null, target.pinnedAddress, target.pinnedFamily)
      }
    }

    const options: HttpsRequestOptions = {
      protocol: target.url.protocol,
      hostname: rawHost,
      port,
      path,
      method: 'GET',
      agent: false,
      headers: {
        ...headers,
        host: target.url.host,
      },
      lookup: pinnedLookup as unknown as HttpsRequestOptions['lookup'],
      ...(isHttps
        ? {
            servername: isIP(rawHost) === 0 ? rawHost : undefined,
            rejectUnauthorized: true,
          }
        : {}),
    }

    const req = isHttps ? httpsRequest(options) : httpRequest(options)

    const timer = setTimeout(() => {
      req.destroy(new WebDigestError('FETCH_TIMEOUT', `Fetch timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    const onAbort = (): void => {
      req.destroy(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    req.once('error', (err) => {
      if (err instanceof WebDigestError) {
        finishError(err)
        return
      }
      if (signal?.aborted) {
        finishError(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        return
      }
      finishError(
        new WebDigestError('FETCH_FAILED', `HTTP fetch failed for ${target.url.toString()}: ${err.message}`),
      )
    })

    // Reject HTTP 101 protocol upgrades cleanly without leaking sockets (R2-I01).
    req.once('upgrade', (_res, socket) => {
      try { socket.destroy() } catch { /* ignore */ }
      try { req.destroy() } catch { /* ignore */ }
      finishError(new WebDigestError('HTTP_ERROR', `Unexpected HTTP protocol upgrade rejected for ${target.url.toString()}`))
    })

    // Ensure requests closed prematurely before a response header never hang forever (R2-I01).
    req.once('close', () => {
      if (!settled) {
        if (signal?.aborted) {
          finishError(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        } else {
          finishError(new WebDigestError('FETCH_FAILED', `HTTP connection closed before response for ${target.url.toString()}`))
        }
      }
    })

    req.once('response', (res: IncomingMessage) => {
      if (settled) {
        res.destroy()
        return
      }
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        // Settle via finishError BEFORE marking settled so concurrent abort never hangs the Promise (I01 residual).
        res.destroy(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        req.destroy()
        finishError(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        return
      }

      // Keep timer and abort listener alive until body finishes or is cancelled,
      // and detach `onBodyAbort` cleanly to prevent AbortSignal listener leaks (R2-I01)!
      let bodyLifecycleStopped = false
      const onBodyAbort = (): void => {
        stopBodyLifecycle()
        res.destroy(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        req.destroy()
      }
      const stopBodyLifecycle = (): void => {
        if (bodyLifecycleStopped) return
        bodyLifecycleStopped = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onBodyAbort)
      }
      signal?.addEventListener('abort', onBodyAbort, { once: true })

      res.once('end', stopBodyLifecycle)
      res.once('close', stopBodyLifecycle)
      res.once('error', stopBodyLifecycle)

      settled = true
      resolve({
        status: res.statusCode ?? 0,
        statusText: res.statusMessage ?? '',
        headers: normalizeHeaderMap(res.headers),
        body: res,
        cancel: () => {
          stopBodyLifecycle()
          res.destroy()
          req.destroy()
        },
      })
    })

    req.end()
  })
}

function isWebReadableStream(body: unknown): body is ReadableStream<Uint8Array> {
  return typeof body === 'object' && body !== null && typeof (body as ReadableStream<Uint8Array>).getReader === 'function'
}

function isNodeReadable(body: unknown): body is Readable {
  return typeof body === 'object' && body !== null && typeof (body as Readable).on === 'function'
}

/**
 * Strictly stream response body with pre-allocation hard byte limit.
 * Zero `arrayBuffer()` fallback; rejects if stream is unavailable or overflows (B01).
 */
async function readBoundedTransportBody(
  resp: PinnedTransportResponse,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const body = resp.body
  if (!body) {
    throw new WebDigestError('FETCH_FAILED', 'Response stream unavailable')
  }

  if (isWebReadableStream(body)) {
    const reader = body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        if (signal?.aborted) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw new WebDigestError('CANCELLED', 'Web fetch cancelled')
        }
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* ignore */ }
          resp.cancel?.()
          throw new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${maxBytes} byte limit`)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total)
  }

  if (isNodeReadable(body)) {
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      let finished = false

      const doneErr = (err: Error): void => {
        if (finished) return
        finished = true
        cleanup()
        resp.cancel?.()
        reject(err)
      }
      const doneOk = (): void => {
        if (finished) return
        finished = true
        cleanup()
        resolve(Buffer.concat(chunks, total))
      }

      const onData = (chunk: Buffer | string): void => {
        if (finished) return
        if (signal?.aborted) {
          doneErr(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
          return
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.byteLength
        if (total > maxBytes) {
          doneErr(new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${maxBytes} byte limit`))
          return
        }
        chunks.push(buf)
      }
      const onEnd = (): void => doneOk()
      const onError = (err: Error): void => {
        if (err instanceof WebDigestError) {
          doneErr(err)
        } else if (signal?.aborted) {
          doneErr(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        } else {
          doneErr(new WebDigestError('FETCH_FAILED', `Response stream error: ${err.message}`))
        }
      }
      const onClose = (): void => {
        if (!finished) {
          if (signal?.aborted) {
            doneErr(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
          } else {
            doneErr(new WebDigestError('FETCH_FAILED', 'Response stream closed prematurely'))
          }
        }
      }
      const onAbort = (): void => {
        doneErr(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
      }

      const cleanup = (): void => {
        body.off('data', onData)
        body.off('end', onEnd)
        body.off('error', onError)
        body.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
      }

      if (signal?.aborted) {
        doneErr(new WebDigestError('CANCELLED', 'Web fetch cancelled'))
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      body.on('data', onData)
      body.once('end', onEnd)
      body.once('error', onError)
      body.once('close', onClose)
    })
  }

  throw new WebDigestError('FETCH_FAILED', 'Response body is not a supported readable stream')
}

// ── Accurate Page Byte Cost & Disk Payload Validation (B06, I15) ────────────

export function computeDigestedPageByteCost(page: {
  readonly url: string
  readonly finalUrl: string
  readonly redirectChain: readonly string[]
  readonly title: string
  readonly contentType: string
  readonly markdown: string
  readonly lines: readonly string[]
  readonly headings: readonly WebHeadingEntry[]
}): number {
  let bytes =
    512 +
    Buffer.byteLength(page.url, 'utf8') +
    Buffer.byteLength(page.finalUrl, 'utf8') +
    Buffer.byteLength(page.title, 'utf8') +
    Buffer.byteLength(page.contentType, 'utf8') +
    Buffer.byteLength(page.markdown, 'utf8')
  for (const line of page.lines) {
    bytes += Buffer.byteLength(line, 'utf8') + 16
  }
  for (const h of page.headings) {
    bytes += Buffer.byteLength(h.text, 'utf8') + 48
  }
  for (const hop of page.redirectChain) {
    bytes += Buffer.byteLength(hop, 'utf8') + 16
  }
  return bytes
}

function validateDiskCachedPage(raw: unknown, expectedUrl: string): DigestedWebPage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.url !== 'string' || obj.url !== expectedUrl) return null
  if (typeof obj.finalUrl !== 'string' || obj.finalUrl.length === 0) return null
  if (typeof obj.title !== 'string') return null
  if (typeof obj.contentType !== 'string') return null
  if (typeof obj.fetchedAt !== 'number' || !Number.isFinite(obj.fetchedAt) || obj.fetchedAt <= 0) return null
  if (typeof obj.markdown !== 'string' || Buffer.byteLength(obj.markdown, 'utf8') > MAX_WEB_FETCH_BYTES) return null

  if (!Array.isArray(obj.lines) || obj.lines.length > MAX_MD_LINES) return null
  for (const l of obj.lines) {
    if (typeof l !== 'string') return null
  }
  const lines = obj.lines as string[]

  if (!Array.isArray(obj.headings) || obj.headings.length > MAX_HEADINGS) return null
  const headings: WebHeadingEntry[] = []
  for (const h of obj.headings) {
    if (!h || typeof h !== 'object' || Array.isArray(h)) return null
    const ho = h as Record<string, unknown>
    if (
      typeof ho.line !== 'number' ||
      !Number.isInteger(ho.line) ||
      ho.line < 1 ||
      ho.line > Math.max(1, lines.length) ||
      typeof ho.level !== 'number' ||
      !Number.isInteger(ho.level) ||
      ho.level < 1 ||
      ho.level > 6 ||
      typeof ho.text !== 'string'
    ) {
      return null
    }
    headings.push({ line: ho.line, level: ho.level, text: ho.text })
  }

  if (!Array.isArray(obj.redirectChain) || obj.redirectChain.length === 0 || obj.redirectChain.length > MAX_WEB_REDIRECTS + 1) {
    return null
  }
  for (const hop of obj.redirectChain) {
    if (typeof hop !== 'string' || hop.length === 0) return null
  }
  const redirectChain = obj.redirectChain as string[]

  const base = {
    url: obj.url,
    finalUrl: obj.finalUrl,
    redirectChain,
    title: obj.title,
    contentType: obj.contentType,
    fetchedAt: obj.fetchedAt,
    markdown: obj.markdown,
    lines,
    headings,
  }
  return {
    ...base,
    byteLength: computeDigestedPageByteCost(base),
  }
}

interface WebCacheDirIdentity {
  readonly dev: bigint
  readonly ino: bigint
}

async function assertOwnedNonSymlinkDir(
  dirPath: string,
  expected?: WebCacheDirIdentity | null,
): Promise<WebCacheDirIdentity> {
  const st = await lstat(dirPath, { bigint: true })
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory cache path: ${dirPath}`)
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && Number(st.uid) !== process.getuid()) {
      throw new Error(`Refusing cache directory owned by unexpected uid ${String(st.uid)}: ${dirPath}`)
    }
    if ((Number(st.mode) & 0o077) !== 0) {
      throw new Error(`Refusing cache directory with group/other permissions (${(Number(st.mode) & 0o777).toString(8)}): ${dirPath}`)
    }
  }
  if (expected && (st.dev !== expected.dev || st.ino !== expected.ino)) {
    throw new Error(`Cache directory identity changed unexpectedly: ${dirPath}`)
  }
  return { dev: st.dev, ino: st.ino }
}

// ── Fetch + Dual-layer Policy-Bound 1-hour Cache + Query Modes ──────────────

export interface WebDigestServiceOptions {
  readonly cacheDir?: string
  readonly ttlMs?: number
  readonly maxEntries?: number
  readonly maxBytes?: number
  readonly transportImpl?: PinnedTransportFn
  readonly lookupImpl?: LookupAllFn
  /** Optional unlink hook for deterministic disk-quota failure tests (Important-02). */
  readonly unlinkImpl?: typeof unlink
  /** Optional lstat hook for deterministic quota lstat-failure tests (I06). */
  readonly lstatImpl?: typeof lstat
}

export interface WebFetchArgs {
  readonly url: string
  readonly query?: string
  readonly section?: string
  readonly lines?: string
  readonly refresh?: boolean
  readonly allowedCidrs?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface WebFetchResult {
  readonly url: string
  readonly finalUrl: string
  readonly title: string
  readonly cacheHit: boolean
  readonly mode: 'outline' | 'query' | 'section' | 'lines'
  readonly totalLines: number
  readonly headingCount: number
  readonly content: string
}

export class WebDigestService {
  readonly ttlMs: number
  readonly maxEntries: number
  readonly maxBytes: number
  private readonly explicitCacheDir: string | null
  private ownedCacheDir: string | null = null
  private pinnedDirId: WebCacheDirIdentity | null = null
  private dirInitPromise: Promise<string> | null = null
  private diskChain: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly transportImpl: PinnedTransportFn
  private readonly lookupImpl: LookupAllFn
  private readonly unlinkImpl: typeof unlink
  private readonly lstatImpl: typeof lstat
  private readonly keyToDiskFile = new Map<string, string>()
  private readonly memCache = new Map<string, DigestedWebPage>()
  private memBytes = 0

  constructor(options: WebDigestServiceOptions = {}) {
    this.explicitCacheDir =
      typeof options.cacheDir === 'string' && options.cacheDir.trim().length > 0 ? options.cacheDir : null
    this.ttlMs = options.ttlMs ?? WEB_CACHE_TTL_MS
    this.maxEntries = options.maxEntries ?? WEB_CACHE_MAX_ENTRIES
    this.maxBytes = options.maxBytes ?? WEB_CACHE_MAX_BYTES
    this.transportImpl = options.transportImpl ?? defaultPinnedTransport
    this.lookupImpl = options.lookupImpl ?? defaultLookupAll
    this.unlinkImpl = options.unlinkImpl ?? unlink
    this.lstatImpl = options.lstatImpl ?? lstat
  }

  private runDiskSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.diskChain.then(fn, fn)
    this.diskChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Active private or configured disk cache directory (null until created or after dispose). */
  get activeCacheDir(): string | null {
    return this.explicitCacheDir ?? this.ownedCacheDir
  }

  /** Current tracked in-memory byte usage (including lines/headings overhead, I15). */
  get memoryBytes(): number {
    return this.memBytes
  }

  /** Number of tracked key -> disk-file entries in `keyToDiskFile` (I06). */
  get trackedDiskIndexSize(): number {
    return this.keyToDiskFile.size
  }

  /** Dispose in-memory cache and remove owned private `mkdtemp` cache directory (B06, R2-I05, I06). */
  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.diskChain
      return
    }
    this.disposed = true
    this.memCache.clear()
    this.memBytes = 0
    this.keyToDiskFile.clear()

    const pendingInit = this.dirInitPromise
    await this.runDiskSerialized(async () => {
      this.keyToDiskFile.clear()
      let dirToRemove = this.ownedCacheDir
      if (!dirToRemove && pendingInit) {
        dirToRemove = await pendingInit.catch(() => null)
      }
      const id = this.pinnedDirId
      this.ownedCacheDir = null
      this.dirInitPromise = null
      this.pinnedDirId = null

      if (dirToRemove) {
        try {
          await assertOwnedNonSymlinkDir(dirToRemove, id)
          await rm(dirToRemove, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup
        }
      }
    })
  }

  private async resolveVerifiedCacheDir(createIfMissing: boolean): Promise<string | null> {
    if (this.disposed) return null
    if (this.explicitCacheDir) {
      try {
        if (createIfMissing) {
          await mkdir(this.explicitCacheDir, { recursive: true, mode: 0o700 })
        }
        this.pinnedDirId = await assertOwnedNonSymlinkDir(this.explicitCacheDir, this.pinnedDirId)
        return this.explicitCacheDir
      } catch {
        return null
      }
    }

    if (this.ownedCacheDir) {
      try {
        this.pinnedDirId = await assertOwnedNonSymlinkDir(this.ownedCacheDir, this.pinnedDirId)
        return this.ownedCacheDir
      } catch {
        return null
      }
    }

    if (!createIfMissing) return null

    if (!this.dirInitPromise) {
      this.dirInitPromise = (async () => {
        const created = await mkdtemp(join(tmpdir(), WEB_CACHE_DIR_PREFIX))
        const id = await assertOwnedNonSymlinkDir(created)
        if (this.disposed) {
          await rm(created, { recursive: true, force: true }).catch(() => {})
          throw new Error('WebDigestService disposed')
        }
        this.ownedCacheDir = created
        this.pinnedDirId = id
        return created
      })()
    }
    try {
      return await this.dirInitPromise
    } catch {
      this.dirInitPromise = null
      return null
    }
  }

  private cacheKey(policyDigest: string, cleanUrl: string): string {
    return createHash('sha256').update(`${policyDigest}\0${cleanUrl}`).digest('hex')
  }

  private getMemCached(key: string, now: number): DigestedWebPage | null {
    const entry = this.memCache.get(key)
    if (!entry) return null
    if (now - entry.fetchedAt >= this.ttlMs) {
      this.memCache.delete(key)
      this.memBytes = Math.max(0, this.memBytes - entry.byteLength)
      return null
    }
    // LRU touch
    this.memCache.delete(key)
    this.memCache.set(key, entry)
    return entry
  }

  private deleteMemCached(key: string, expectedVersion?: string): void {
    const existing = this.memCache.get(key)
    if (!existing) return
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      return
    }
    this.memCache.delete(key)
    this.memBytes = Math.max(0, this.memBytes - existing.byteLength)
  }

  private deleteMemCachedIfSame(key: string, expected: DigestedWebPage): void {
    if (this.memCache.get(key) !== expected) return
    this.deleteMemCached(key, expected.version)
  }

  private putMemCached(key: string, entry: DigestedWebPage): void {
    if (this.disposed) return
    const existing = this.memCache.get(key)
    if (existing) {
      this.memCache.delete(key)
      this.memBytes = Math.max(0, this.memBytes - existing.byteLength)
    }
    if (entry.byteLength > this.maxBytes) return
    this.memCache.set(key, entry)
    this.memBytes += entry.byteLength
    while (this.memCache.size > this.maxEntries || this.memBytes > this.maxBytes) {
      const oldestKey = this.memCache.keys().next().value as string | undefined
      if (!oldestKey) break
      const oldest = this.memCache.get(oldestKey)
      this.memCache.delete(oldestKey)
      if (oldest) this.memBytes = Math.max(0, this.memBytes - oldest.byteLength)
    }
  }

  private extractVersionFromFileName(fileName: string, key: string): string {
    const prefix = `web-${key}-`
    if (fileName.startsWith(prefix) && fileName.endsWith('.json')) {
      return fileName.slice(prefix.length, -'.json'.length)
    }
    return ''
  }

  private removeKeyIndexByFileName(fileName: string): void {
    for (const [k, tracked] of this.keyToDiskFile.entries()) {
      if (tracked === fileName) {
        this.keyToDiskFile.delete(k)
      }
    }
  }
  private isFileForKey(name: string, key: string): boolean {
    return name === `web-${key}.json` || (name.startsWith(`web-${key}-`) && STRICT_WEB_CACHE_FILE_RE.test(name))
  }

  private async resolveDiskFileNameForKey(dir: string, key: string): Promise<string | null> {
    const tracked = this.keyToDiskFile.get(key)
    if (tracked && STRICT_WEB_CACHE_FILE_RE.test(tracked)) {
      const st = await lstat(join(dir, tracked)).catch(() => null)
      if (st && !st.isSymbolicLink() && st.isFile()) {
        return tracked
      }
      this.keyToDiskFile.delete(key)
    }
    const names = await readdir(dir).catch(() => [] as string[])
    let newestName: string | null = null
    let newestMtime = -1
    for (const name of names) {
      if (!this.isFileForKey(name, key)) continue
      const st = await lstat(join(dir, name)).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      if (st.mtimeMs >= newestMtime) {
        newestMtime = st.mtimeMs
        newestName = name
      }
    }
    if (newestName) {
      this.keyToDiskFile.set(key, newestName)
    }
    return newestName
  }

  /**
   * Read disk cache entry strictly via fd + `fstat` regular-file & 4 MiB hard
   * size verification BEFORE reading, serialized under `diskChain` with version-
   * & inode-verified eviction (B06, R2-I05, Important-02).
   */
  private getDiskCached(key: string, expectedUrl: string, now: number): Promise<DigestedWebPage | null> {
    return this.runDiskSerialized(async () => {
      const dir = await this.resolveVerifiedCacheDir(false)
      if (!dir) return null
      const fileName = await this.resolveDiskFileNameForKey(dir, key)
      if (!fileName || !STRICT_WEB_CACHE_FILE_RE.test(fileName)) return null
      const filePath = join(dir, fileName)

      const flags =
        fsConstants.O_RDONLY |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0)

      let fh: Awaited<ReturnType<typeof open>> | null = null
      try {
        fh = await open(filePath, flags)
        const st = await fh.stat({ bigint: true })
        if (!st.isFile()) {
          return null
        }
        const safeUnlinkIfSame = async (): Promise<void> => {
          // Verify both tracked version and exact inode match before removing (Important-02).
          const curTracked = this.keyToDiskFile.get(key)
          if (curTracked && curTracked !== fileName) return
          const cur = await lstat(filePath, { bigint: true }).catch(() => null)
          if (cur && !cur.isSymbolicLink() && cur.isFile() && cur.dev === st.dev && cur.ino === st.ino) {
            try {
              await this.unlinkImpl(filePath)
              if (this.keyToDiskFile.get(key) === fileName) {
                this.keyToDiskFile.delete(key)
              }
            } catch {
              // Skip if unlink fails
            }
          }
        }
        const sizeNum = Number(st.size)
        if (sizeNum <= 0 || sizeNum > MAX_WEB_DISK_CACHE_ENTRY_BYTES) {
          await safeUnlinkIfSame()
          return null
        }
        if (now - Number(st.mtimeMs) >= this.ttlMs) {
          await safeUnlinkIfSame()
          return null
        }

        // Read bounded chunks from the already-opened fd
        const chunks: Buffer[] = []
        let total = 0
        const buf = Buffer.allocUnsafe(64 * 1024)
        while (true) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, null)
          if (bytesRead <= 0) break
          total += bytesRead
          if (total > MAX_WEB_DISK_CACHE_ENTRY_BYTES) {
            await safeUnlinkIfSame()
            return null
          }
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
        }

        const rawText = Buffer.concat(chunks, total).toString('utf8')
        const parsedJson = JSON.parse(rawText) as unknown
        const validated = validateDiskCachedPage(parsedJson, expectedUrl)
        if (!validated) {
          await safeUnlinkIfSame()
          return null
        }
        if (now - validated.fetchedAt >= this.ttlMs) {
          await safeUnlinkIfSame()
          return null
        }
        const version = this.extractVersionFromFileName(fileName, key)
        return version ? { ...validated, version } : validated
      } catch {
        return null
      } finally {
        if (fh) await fh.close().catch(() => {})
      }
    })
  }

  /**
   * Atomically write versioned disk cache entry via serialized pre-write quota
   * reservation + exclusive `O_CREAT|O_EXCL` temp file (`0600`) + `rename`.
   * If quota pruning cannot free enough slots/bytes (e.g. unlink or lstat fails),
   * refuses to write the new cache file so quotas are NEVER exceeded (B06, Important-02, I06).
   */
  private putDiskCached(key: string, entry: DigestedWebPage): Promise<void> {
    return this.runDiskSerialized(async () => {
      if (this.disposed) return
      const dir = await this.resolveVerifiedCacheDir(true)
      if (!dir) return

      const versionSuffix = entry.version && /^[0-9a-f]{16}$/.test(entry.version)
        ? entry.version
        : randomBytes(8).toString('hex')
      const fileName = `web-${key}-${versionSuffix}.json`
      if (!STRICT_WEB_CACHE_FILE_RE.test(fileName)) return
      const serialized = JSON.stringify(entry)
      const incomingBytes = Buffer.byteLength(serialized, 'utf8')
      if (incomingBytes > MAX_WEB_DISK_CACHE_ENTRY_BYTES || incomingBytes > this.maxBytes || this.maxEntries <= 0) {
        return
      }

      const tmpName = `.tmp-web-${key}-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`
      const tmpPath = join(dir, tmpName)
      const finalPath = join(dir, fileName)
      const flags =
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0)

      // Reserve exact count + byte headroom BEFORE committing new file; refuse write if quota cannot be met (Important-02, I06).
      const hasHeadroom = await this.pruneDiskCache(dir, Date.now(), key, incomingBytes)
      if (!hasHeadroom || this.disposed) return

      let fh: Awaited<ReturnType<typeof open>> | null = null
      try {
        fh = await open(tmpPath, flags, 0o600)
        await fh.writeFile(serialized, 'utf8')
        await fh.close()
        fh = null
        await rename(tmpPath, finalPath)
        this.keyToDiskFile.set(key, fileName)
      } catch {
        if (fh) await fh.close().catch(() => {})
        await this.unlinkImpl(tmpPath).catch(() => {})
      }
    })
  }

  /**
   * Remove ONLY the specific versioned disk cache file matching `expectedVersion`
   * so an older concurrent request failing revalidation NEVER deletes a freshly
   * refreshed newer version for the same key (I05).
   */
  private removeDiskCached(key: string, expectedVersion?: string): Promise<void> {
    return this.runDiskSerialized(async () => {
      const dir = await this.resolveVerifiedCacheDir(false)
      if (!dir) return
      const targetFileName =
        expectedVersion && /^[0-9a-f]{16}$/.test(expectedVersion)
          ? `web-${key}-${expectedVersion}.json`
          : `web-${key}.json`
      if (!STRICT_WEB_CACHE_FILE_RE.test(targetFileName)) return
      const full = join(dir, targetFileName)
      const st = await this.lstatImpl(full).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isFile()) return
      try {
        await this.unlinkImpl(full)
        if (this.keyToDiskFile.get(key) === targetFileName) {
          this.keyToDiskFile.delete(key)
        }
      } catch {
        // Leave untouched if unlink fails
      }
    })
  }

  /**
   * Prune expired, superseded, and over-quota entries in the verified private cache dir:
   * - Fail-closed if `lstat` fails on any matching cache file (never underestimate disk usage, I06).
   * - Fail-closed if removing an older version of `replacingKey` fails (I06).
   * - Sync-cleans `keyToDiskFile` whenever any expired or evicted file is deleted (I06).
   */
  private async pruneDiskCache(
    dir: string,
    now: number,
    replacingKey: string = '',
    incomingBytes: number = 0,
  ): Promise<boolean> {
    try {
      await assertOwnedNonSymlinkDir(dir, this.pinnedDirId)
      const names = await readdir(dir)
      const liveEntries: Array<{ readonly path: string; readonly name: string; readonly mtimeMs: number; readonly size: number }> = []
      let totalBytes = 0

      for (const name of names) {
        const full = join(dir, name)
        if (STRICT_WEB_TMP_FILE_RE.test(name)) {
          const st = await this.lstatImpl(full).catch(() => null)
          if (st && !st.isSymbolicLink() && st.isFile() && now - st.mtimeMs >= STALE_TMP_TTL_MS) {
            await this.unlinkImpl(full).catch(() => {})
          }
          continue
        }
        if (!STRICT_WEB_CACHE_FILE_RE.test(name)) continue

        // Fail closed on lstat failure for any matching cache file so quota is never bypassed (I06).
        let st: Awaited<ReturnType<typeof lstat>>
        try {
          st = await this.lstatImpl(full)
        } catch {
          return false
        }
        if (st.isSymbolicLink() || !st.isFile()) continue

        const isOldSameKey = replacingKey !== '' && this.isFileForKey(name, replacingKey)
        const isExpired = now - st.mtimeMs >= this.ttlMs
        if (isOldSameKey || isExpired) {
          let removed = false
          try {
            await this.unlinkImpl(full)
            removed = true
          } catch {
            removed = false
          }
          if (removed) {
            this.removeKeyIndexByFileName(name)
            continue
          }
          // If removing an older version of the same key failed, refuse writing a duplicate new version (I06).
          if (isOldSameKey) {
            return false
          }
          // Expired file could not be unlinked: keep counting it toward quota!
        }
        liveEntries.push({ path: full, name, mtimeMs: st.mtimeMs, size: st.size })
        totalBytes += st.size
      }

      const maxOtherEntries = incomingBytes > 0 ? Math.max(0, this.maxEntries - 1) : this.maxEntries
      const maxOtherBytes = incomingBytes > 0 ? Math.max(0, this.maxBytes - incomingBytes) : this.maxBytes
      let remaining = liveEntries.length
      if (remaining > maxOtherEntries || totalBytes > maxOtherBytes) {
        liveEntries.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const ent of liveEntries) {
          if (remaining <= maxOtherEntries && totalBytes <= maxOtherBytes) break
          try {
            await this.unlinkImpl(ent.path)
            remaining -= 1
            totalBytes = Math.max(0, totalBytes - ent.size)
            this.removeKeyIndexByFileName(ent.name)
          } catch {
            // Unlink failed: do NOT decrement remaining or totalBytes!
          }
        }
      }
      return remaining <= maxOtherEntries && totalBytes <= maxOtherBytes
    } catch {
      return false
    }
  }

  /**
   * Re-verify `finalUrl` and every hop in `redirectChain` of a cached page
   * against the current allowlist policy under request deadline/signal (I14, R2-I01).
   */
  private async revalidateCachedPageChain(
    page: DigestedWebPage,
    cleanUrl: string,
    allowedCidrs: string,
    rules: readonly AllowRule[],
    deadlineAt: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const urlsToCheck = new Set<string>([page.finalUrl, ...page.redirectChain])
    urlsToCheck.delete(cleanUrl)
    for (const hopUrl of urlsToCheck) {
      const remainMs = deadlineAt - Date.now()
      if (signal?.aborted) {
        throw new WebDigestError('CANCELLED', 'Web fetch cancelled')
      }
      if (remainMs <= 0) {
        throw new WebDigestError('FETCH_TIMEOUT', 'Web fetch timed out during cache revalidation')
      }
      try {
        await resolveValidatedFetchTarget(hopUrl, allowedCidrs, this.lookupImpl, rules, {
          signal,
          timeoutMs: remainMs,
        })
      } catch (err) {
        if (err instanceof WebDigestError && (err.code === 'CANCELLED' || err.code === 'FETCH_TIMEOUT')) {
          throw err
        }
        return false
      }
    }
    return true
  }

  private async fetchAndDigest(
    args: WebFetchArgs,
    initialTarget: ValidatedFetchTarget,
    allowedCidrs: string,
    rules: readonly AllowRule[],
    deadlineAt: number,
  ): Promise<DigestedWebPage> {
    let currentTarget = initialTarget
    const redirectChain: string[] = [initialTarget.url.toString()]
    let redirects = 0

    while (true) {
      if (args.signal?.aborted) {
        throw new WebDigestError('CANCELLED', 'Web fetch cancelled')
      }
      const remainMs = deadlineAt - Date.now()
      if (remainMs <= 0) {
        throw new WebDigestError('FETCH_TIMEOUT', 'Web fetch timed out')
      }

      const resp = await this.transportImpl({
        target: currentTarget,
        headers: {
          accept: 'text/html, text/markdown, text/plain;q=0.9, application/json;q=0.8, */*;q=0.1',
          'accept-encoding': 'identity',
          'user-agent': 'DSH-Sora-TurboDigest/0.2',
        },
        maxBytes: MAX_WEB_FETCH_BYTES,
        timeoutMs: remainMs,
        signal: args.signal,
      })

      // Handle HTTP 3xx redirects manually with strict per-hop SSRF validation + IP pinning!
      if (resp.status >= 300 && resp.status < 400) {
        resp.cancel?.()
        const loc = resp.headers['location']
        if (!loc) {
          throw new WebDigestError('FETCH_FAILED', `Redirect ${resp.status} missing Location header`)
        }
        redirects += 1
        if (redirects > MAX_WEB_REDIRECTS) {
          throw new WebDigestError('TOO_MANY_REDIRECTS', `Exceeded maximum of ${MAX_WEB_REDIRECTS} HTTP redirects`)
        }
        const nextAbs = new URL(loc, currentTarget.url).toString()
        const hopRemainMs = deadlineAt - Date.now()
        currentTarget = await resolveValidatedFetchTarget(nextAbs, allowedCidrs, this.lookupImpl, rules, {
          signal: args.signal,
          timeoutMs: hopRemainMs,
        })
        redirectChain.push(currentTarget.url.toString())
        continue
      }

      if (resp.status < 200 || resp.status >= 300) {
        resp.cancel?.()
        throw new WebDigestError('HTTP_ERROR', `HTTP ${resp.status} ${resp.statusText} for ${currentTarget.url.toString()}`)
      }

      const declaredLen = resp.headers['content-length']
      if (declaredLen !== undefined) {
        const n = Number(declaredLen)
        if (Number.isFinite(n) && n > MAX_WEB_FETCH_BYTES) {
          resp.cancel?.()
          throw new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${MAX_WEB_FETCH_BYTES} byte limit`)
        }
      }

      const buf = await readBoundedTransportBody(resp, MAX_WEB_FETCH_BYTES, args.signal)
      const contentType = resp.headers['content-type'] ?? 'text/plain'
      const rawText = buf.toString('utf8')
      const parsed = htmlToStructuredMarkdown(rawText, contentType)
      const base = {
        url: args.url.trim(),
        finalUrl: currentTarget.url.toString(),
        redirectChain,
        title: parsed.title,
        contentType,
        fetchedAt: Date.now(),
        markdown: parsed.markdown,
        lines: parsed.lines,
        headings: parsed.headings,
      }
      return {
        ...base,
        byteLength: computeDigestedPageByteCost(base),
        version: randomBytes(8).toString('hex'),
      }
    }
  }

  async fetchOrQuery(args: WebFetchArgs): Promise<WebFetchResult> {
    if (this.disposed) {
      throw new WebDigestError('DISPOSED', 'WebDigestService has been disposed')
    }
    const cleanUrl = args.url.trim()
    const allowedCidrs = args.allowedCidrs ?? ''
    const totalTimeoutMs = Math.max(50, Math.min(60_000, args.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS))
    const deadlineAt = Date.now() + totalTimeoutMs

    // Parse allowlist strictly upfront (rejects malformed CIDRs even before cache/network, I13).
    const rules = parseAllowedCidrs(allowedCidrs)
    const policyDigest = computePolicyDigest(rules)
    const key = this.cacheKey(policyDigest, cleanUrl)

    // Always resolve & validate initial URL ONCE under deadline/signal (B01, R2-I01).
    const initialTarget = await resolveValidatedFetchTarget(cleanUrl, allowedCidrs, this.lookupImpl, rules, {
      signal: args.signal,
      timeoutMs: Math.max(1, deadlineAt - Date.now()),
    })

    const now = Date.now()
    let page: DigestedWebPage | null = null
    let cacheHit = false

    if (!args.refresh) {
      const memHit = this.getMemCached(key, now)
      if (memHit) {
        const stillValid = await this.revalidateCachedPageChain(
          memHit,
          cleanUrl,
          allowedCidrs,
          rules,
          deadlineAt,
          args.signal,
        )
        if (stillValid) {
          page = memHit
          cacheHit = true
        } else {
          this.deleteMemCachedIfSame(key, memHit)
          await this.removeDiskCached(key, memHit.version)
        }
      } else {
        const diskHit = await this.getDiskCached(key, cleanUrl, now)
        if (diskHit) {
          const stillValid = await this.revalidateCachedPageChain(
            diskHit,
            cleanUrl,
            allowedCidrs,
            rules,
            deadlineAt,
            args.signal,
          )
          if (stillValid) {
            const newerMemHit = this.getMemCached(key, Date.now())
            page = newerMemHit ?? diskHit
            if (!newerMemHit) this.putMemCached(key, diskHit)
            cacheHit = true
          } else {
            await this.removeDiskCached(key, diskHit.version)
          }
        }
      }
    }

    if (!page) {
      page = await this.fetchAndDigest(args, initialTarget, allowedCidrs, rules, deadlineAt)
      this.putMemCached(key, page)
      await this.putDiskCached(key, page)
    }

    if (typeof args.lines === 'string' && args.lines.trim()) {
      return {
        url: page.url,
        finalUrl: page.finalUrl,
        title: page.title,
        cacheHit,
        mode: 'lines',
        totalLines: page.lines.length,
        headingCount: page.headings.length,
        content: renderLineRange(page, args.lines.trim()),
      }
    }

    if (typeof args.section === 'string' && args.section.trim()) {
      return {
        url: page.url,
        finalUrl: page.finalUrl,
        title: page.title,
        cacheHit,
        mode: 'section',
        totalLines: page.lines.length,
        headingCount: page.headings.length,
        content: renderSection(page, args.section.trim()),
      }
    }

    if (typeof args.query === 'string' && args.query.trim()) {
      return {
        url: page.url,
        finalUrl: page.finalUrl,
        title: page.title,
        cacheHit,
        mode: 'query',
        totalLines: page.lines.length,
        headingCount: page.headings.length,
        content: renderQueryHits(page, args.query.trim()),
      }
    }

    return {
      url: page.url,
      finalUrl: page.finalUrl,
      title: page.title,
      cacheHit,
      mode: 'outline',
      totalLines: page.lines.length,
      headingCount: page.headings.length,
      content: renderOutlineDigest(page),
    }
  }
}

function renderOutlineDigest(page: DigestedWebPage): string {
  const parts: string[] = [
    `Title: ${page.title || '(untitled)'}`,
    `URL: ${page.finalUrl}`,
    `Lines: ${page.lines.length}`,
  ]
  if (page.headings.length > 0) {
    parts.push('', '## Outline')
    for (const h of page.headings.slice(0, 80)) {
      parts.push(`L${h.line}: ${'#'.repeat(h.level)} ${h.text}`)
    }
  }
  parts.push('', '## Preview')
  const previewEnd = Math.min(page.lines.length, 60)
  for (let i = 0; i < previewEnd; i++) {
    parts.push(`L${i + 1}: ${page.lines[i]}`)
  }
  if (page.lines.length > previewEnd) {
    parts.push(
      `\n... (${page.lines.length - previewEnd} more lines cached; call sora_turbo_fetch with query, section, or lines="A-B" for instant slices)`,
    )
  }
  return parts.join('\n')
}

function renderLineRange(page: DigestedWebPage, rangeStr: string): string {
  const m = /^L?(\d+)\s*(?:[-:]\s*L?(\d+))?$/i.exec(rangeStr)
  if (!m) {
    throw new WebDigestError('INVALID_ARGS', `Invalid lines range ${JSON.stringify(rangeStr)}; expected "start-end" e.g. "10-60"`)
  }
  const total = page.lines.length
  const start = Math.max(1, Math.min(total || 1, Number(m[1])))
  const rawEnd = m[2] ? Number(m[2]) : Math.min(total, start + 100)
  const end = Math.max(start, Math.min(total, rawEnd, start + 400))
  const out: string[] = [`Lines L${start}-L${end} of ${total} (${page.finalUrl}):`]
  for (let ln = start; ln <= end; ln++) {
    out.push(`L${ln}: ${page.lines[ln - 1] ?? ''}`)
  }
  return out.join('\n')
}

function renderSection(page: DigestedWebPage, sectionQuery: string): string {
  const needle = sectionQuery.toLowerCase()
  const idx = page.headings.findIndex((h) => h.text.toLowerCase().includes(needle))
  if (idx === -1) {
    const available = page.headings.slice(0, 20).map((h) => `L${h.line}: ${h.text}`).join('\n')
    return `Section ${JSON.stringify(sectionQuery)} not found.\nAvailable headings:\n${available || '(none)'}`
  }
  const target = page.headings[idx]!
  let endLine = page.lines.length
  for (let j = idx + 1; j < page.headings.length; j++) {
    if (page.headings[j]!.level <= target.level) {
      endLine = page.headings[j]!.line - 1
      break
    }
  }
  const cappedEnd = Math.min(endLine, target.line + 300)
  const out: string[] = [`Section "${target.text}" (L${target.line}-L${cappedEnd} of ${page.lines.length}):`]
  for (let ln = target.line; ln <= cappedEnd; ln++) {
    out.push(`L${ln}: ${page.lines[ln - 1] ?? ''}`)
  }
  return out.join('\n')
}

function renderQueryHits(page: DigestedWebPage, query: string): string {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
  const effectiveTokens = tokens.length > 0 ? tokens : [query.toLowerCase()]

  const hitLines: number[] = []
  for (let i = 0; i < page.lines.length; i++) {
    const low = page.lines[i]!.toLowerCase()
    if (effectiveTokens.some((tok) => low.includes(tok))) {
      hitLines.push(i + 1)
    }
  }

  if (hitLines.length === 0) {
    return `No matches for ${JSON.stringify(query)} in ${page.finalUrl} (${page.lines.length} lines).`
  }

  // Merge nearby hits into contiguous context windows (+/- 2 lines).
  const windows: Array<{ start: number; end: number }> = []
  for (const ln of hitLines) {
    const start = Math.max(1, ln - 2)
    const end = Math.min(page.lines.length, ln + 2)
    const prev = windows[windows.length - 1]
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      windows.push({ start, end })
    }
    if (windows.length >= 25) break
  }

  const out: string[] = [`Query ${JSON.stringify(query)} matched ${hitLines.length} line(s) in ${page.finalUrl}:`]
  for (const w of windows) {
    out.push(`\n--- L${w.start}-L${w.end} ---`)
    for (let ln = w.start; ln <= w.end; ln++) {
      out.push(`L${ln}: ${page.lines[ln - 1] ?? ''}`)
    }
  }
  return out.join('\n')
}

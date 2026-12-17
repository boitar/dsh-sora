/**
 * SSRF-hardened web page digesting (`sora_turbo_fetch`) for
 * `@dsh-sora/dsh-turbo-mode`.
 *
 * Security & performance guarantees:
 * - Strictly allows only `http:` / `https:` schemes and rejects embedded credentials.
 * - Blocks `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`,
 *   single-label hosts, cloud IMDS (`169.254.169.254`), loopback, RFC1918,
 *   CGNAT (`100.64.0.0/10`), link-local, multicast/reserved IPv4 & IPv6, and
 *   IPv4-mapped IPv6 addresses unless explicitly matched by `webAllowedCidrs`.
 * - Resolves DNS and validates EVERY returned IP before connecting, and re-runs
 *   full SSRF checks on every manual redirect hop (max 5 redirects).
 * - Caps downloads to 2 MiB and caches normalized Markdown + `L...` heading
 *   outlines in memory (max 32 entries / 16 MiB) + local tmpdir for 1 hour so
 *   follow-up `query` / `section` / `lines` lookups return in milliseconds.
 *
 * @module @dsh-sora/dsh-turbo-mode/web-digest
 */

import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const MAX_WEB_FETCH_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_WEB_REDIRECTS = 5
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000
export const WEB_CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour
export const WEB_CACHE_MAX_ENTRIES = 32
export const WEB_CACHE_MAX_BYTES = 16 * 1024 * 1024 // 16 MiB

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

type AllowRule = ParsedCidrV4 | ParsedCidrV6 | ParsedDomainRule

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

function parseIpv6ToBigInt(raw: string): bigint | null {
  let ip = raw.trim().toLowerCase()
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx)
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

export function parseAllowedCidrs(raw: string): readonly AllowRule[] {
  if (!raw || !raw.trim()) return []
  const rules: AllowRule[] = []
  for (const token of raw.split(/[\s,;]+/)) {
    const item = token.trim().toLowerCase()
    if (!item) continue
    if (item.includes('/')) {
      const [addr, prefixStr] = item.split('/', 2)
      const prefix = Number(prefixStr)
      if (!addr || !Number.isInteger(prefix)) continue
      const v4 = parseIpv4ToUint32(addr)
      if (v4 !== null && prefix >= 0 && prefix <= 32) {
        const mask = ipv4Mask(prefix)
        rules.push({ kind: 'ipv4', base: (v4 & mask) >>> 0, mask })
        continue
      }
      const v6 = parseIpv6ToBigInt(addr)
      if (v6 !== null && prefix >= 0 && prefix <= 128) {
        const mask = ipv6Mask(prefix)
        rules.push({ kind: 'ipv6', base: v6 & mask, mask })
        continue
      }
      continue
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
    // Domain suffix rule (e.g. ".example.org", "*.example.org", or "docs.example.org")
    const cleaned = item.startsWith('*.') ? item.slice(1) : item
    if (cleaned.startsWith('.')) {
      rules.push({ kind: 'domain', suffix: cleaned, exact: false })
    } else {
      rules.push({ kind: 'domain', suffix: cleaned, exact: true })
    }
  }
  return rules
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
  const v6 = parseIpv6ToBigInt(ip)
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
  const v6 = parseIpv6ToBigInt(ip)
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

function hasActiveProxyFor(targetUrl: URL): boolean {
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim()
  if (noProxy === '*') return false
  const envProxy = targetUrl.protocol === 'https:'
    ? (process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '')
    : (process.env.HTTP_PROXY ?? process.env.http_proxy ?? '')
  return envProxy.trim().length > 0
}

/**
 * Strictly validate a target URL against SSRF rules (scheme, host, literal IP,
 * and DNS-resolved IP addresses) while respecting explicit `webAllowedCidrs`.
 */
export async function validateFetchTargetUrl(
  rawUrl: string,
  allowedCidrsRaw: string = '',
  lookupFn: LookupAllFn = defaultLookupAll,
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new WebDigestError('INVALID_URL', `Malformed URL: ${rawUrl}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebDigestError('SSRF_BLOCKED', `Disallowed URL protocol ${JSON.stringify(parsed.protocol)}; only http: and https: are allowed`)
  }
  if (parsed.username || parsed.password) {
    throw new WebDigestError('SSRF_BLOCKED', 'URLs containing embedded credentials are not allowed')
  }

  const hostRaw = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!hostRaw) {
    throw new WebDigestError('INVALID_URL', 'URL hostname is empty')
  }

  const rules = parseAllowedCidrs(allowedCidrsRaw)
  const ipKind = isIP(hostRaw)

  if (ipKind !== 0) {
    if (isIpExplicitlyAllowed(hostRaw, rules)) {
      return parsed
    }
    const blocked = classifyBlockedIp(hostRaw)
    if (blocked) {
      throw new WebDigestError('SSRF_BLOCKED', `Blocked target IP ${hostRaw}: ${blocked}`)
    }
    return parsed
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

  let addresses: ReadonlyArray<{ readonly address: string }>
  try {
    addresses = await lookupFn(hostRaw)
  } catch (err) {
    if (hasActiveProxyFor(parsed)) {
      // Proxy resolves external FQDNs on the proxy host; local/blocked hosts were already rejected above.
      return parsed
    }
    throw new WebDigestError('DNS_FAILED', `Failed to resolve hostname ${JSON.stringify(hostRaw)}: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (!addresses || addresses.length === 0) {
    throw new WebDigestError('DNS_FAILED', `No DNS records returned for ${JSON.stringify(hostRaw)}`)
  }

  for (const rec of addresses) {
    if (isIpExplicitlyAllowed(rec.address, rules)) continue
    if (domainAllowed) continue
    const blocked = classifyBlockedIp(rec.address)
    if (blocked) {
      throw new WebDigestError(
        'SSRF_BLOCKED',
        `Hostname ${JSON.stringify(hostRaw)} resolved to blocked IP ${rec.address}: ${blocked}`,
      )
    }
  }

  return parsed
}

// ── Lightweight zero-dependency HTML -> Markdown + Heading Outline ──────────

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

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    const low = body.toLowerCase()
    if (low in HTML_ENTITIES) return HTML_ENTITIES[low]!
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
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
  readonly title: string
  readonly contentType: string
  readonly fetchedAt: number
  readonly markdown: string
  readonly lines: readonly string[]
  readonly headings: readonly WebHeadingEntry[]
  readonly byteLength: number
}

export function htmlToStructuredMarkdown(
  rawBody: string,
  contentType: string,
): { readonly title: string; readonly markdown: string; readonly lines: readonly string[]; readonly headings: readonly WebHeadingEntry[] } {
  const lowCt = contentType.toLowerCase()
  const isHtml = lowCt.includes('text/html') || lowCt.includes('application/xhtml') || (!lowCt && /<html|<body|<h[1-6]|<p\b/i.test(rawBody))

  if (!isHtml) {
    const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
    const lines = normalized ? normalized.split('\n') : []
    const headings = extractMarkdownHeadings(lines)
    return {
      title: headings[0]?.text ?? '',
      markdown: normalized,
      lines,
      headings,
    }
  }

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawBody)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, ' ').trim()) : ''

  let html = rawBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  // Prefer <main> or <article> when substantial to cut sidebar/footer boilerplate.
  const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html)
  if (mainMatch && mainMatch[1]!.replace(/<[^>]+>/g, '').trim().length >= 160) {
    html = mainMatch[1]!
  } else {
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
    if (bodyMatch) html = bodyMatch[1]!
    html = html.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  }

  // Preserve <pre><code> blocks before collapsing whitespace.
  const codeBlocks: string[] = []
  html = html.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const cleaned = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\r\n/g, '\n').trimEnd()
    const idx = codeBlocks.length
    codeBlocks.push(`\n\`\`\`\n${cleaned}\n\`\`\`\n`)
    return `\n__DSH_CODE_BLOCK_${idx}__\n`
  })

  // Headings h1..h6
  html = html.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    if (!text) return '\n'
    return `\n\n${'#'.repeat(Number(lvl))} ${text}\n\n`
  })

  // Links
  html = html.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    const cleanHref = decodeHtmlEntities(href.trim())
    if (!label) return ''
    if (/^(?:https?:\/\/|\/|#)/i.test(cleanHref)) {
      return `[${label}](${cleanHref})`
    }
    return label
  })

  // Inline code
  html = html.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const t = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
    return t ? `\`${t}\`` : ''
  })

  // Lists, blockquotes, tables, paragraphs, breaks
  html = html
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<blockquote\b[^>]*>/gi, '\n> ')
    .replace(/<\/blockquote>/gi, '\n\n')
    .replace(/<tr\b[^>]*>/gi, '\n| ')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<hr\b[^>]*\/?>/gi, '\n---\n')
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|header|table|ul|ol|dl|dt|dd)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')

  let text = decodeHtmlEntities(html)
  // Normalize horizontal whitespace on non-code lines while preserving structure.
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')

  // Restore preserved code blocks.
  for (let i = 0; i < codeBlocks.length; i++) {
    text = text.replace(`__DSH_CODE_BLOCK_${i}__`, codeBlocks[i]!)
  }

  text = text.replace(/\n{3,}/g, '\n\n').trim()
  if (title && !text.startsWith('# ')) {
    text = `# ${title}\n\n${text}`
  }

  const lines = text ? text.split('\n') : []
  const headings = extractMarkdownHeadings(lines)
  return { title, markdown: text, lines, headings }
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
    }
  }
  return headings
}

// ── Fetch + Dual-layer 1-hour Cache + Query Modes ───────────────────────────

export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface WebDigestServiceOptions {
  readonly cacheDir?: string
  readonly ttlMs?: number
  readonly maxEntries?: number
  readonly maxBytes?: number
  readonly fetchImpl?: FetchFn
  readonly lookupImpl?: LookupAllFn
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
  readonly cacheDir: string
  readonly ttlMs: number
  readonly maxEntries: number
  readonly maxBytes: number
  private readonly fetchImpl: FetchFn
  private readonly lookupImpl: LookupAllFn
  private readonly memCache = new Map<string, DigestedWebPage>()
  private memBytes = 0

  constructor(options: WebDigestServiceOptions = {}) {
    this.cacheDir = options.cacheDir ?? join(tmpdir(), 'dsh-sora-turbo', 'web-cache')
    this.ttlMs = options.ttlMs ?? WEB_CACHE_TTL_MS
    this.maxEntries = options.maxEntries ?? WEB_CACHE_MAX_ENTRIES
    this.maxBytes = options.maxBytes ?? WEB_CACHE_MAX_BYTES
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.lookupImpl = options.lookupImpl ?? defaultLookupAll
  }

  private cacheKey(url: string): string {
    return createHash('sha256').update(url).digest('hex')
  }

  private getMemCached(url: string, now: number): DigestedWebPage | null {
    const entry = this.memCache.get(url)
    if (!entry) return null
    if (now - entry.fetchedAt >= this.ttlMs) {
      this.memCache.delete(url)
      this.memBytes = Math.max(0, this.memBytes - entry.byteLength)
      return null
    }
    // LRU touch
    this.memCache.delete(url)
    this.memCache.set(url, entry)
    return entry
  }

  private putMemCached(entry: DigestedWebPage): void {
    const existing = this.memCache.get(entry.url)
    if (existing) {
      this.memCache.delete(entry.url)
      this.memBytes = Math.max(0, this.memBytes - existing.byteLength)
    }
    if (entry.byteLength > this.maxBytes) return
    this.memCache.set(entry.url, entry)
    this.memBytes += entry.byteLength
    while (this.memCache.size > this.maxEntries || this.memBytes > this.maxBytes) {
      const oldestKey = this.memCache.keys().next().value as string | undefined
      if (!oldestKey) break
      const oldest = this.memCache.get(oldestKey)
      this.memCache.delete(oldestKey)
      if (oldest) this.memBytes = Math.max(0, this.memBytes - oldest.byteLength)
    }
  }

  private async getDiskCached(url: string, now: number): Promise<DigestedWebPage | null> {
    const file = join(this.cacheDir, `${this.cacheKey(url)}.json`)
    try {
      const st = await stat(file)
      if (now - st.mtimeMs >= this.ttlMs) {
        await unlink(file).catch(() => {})
        return null
      }
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw) as DigestedWebPage
      if (!parsed || typeof parsed.markdown !== 'string' || !Array.isArray(parsed.lines)) return null
      if (now - parsed.fetchedAt >= this.ttlMs) {
        await unlink(file).catch(() => {})
        return null
      }
      this.putMemCached(parsed)
      return parsed
    } catch {
      return null
    }
  }

  private async putDiskCached(entry: DigestedWebPage): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 })
      const file = join(this.cacheDir, `${this.cacheKey(entry.url)}.json`)
      await writeFile(file, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 })
      void this.pruneDiskCache(Date.now())
    } catch {
      // Best-effort local disk cache; never fatal.
    }
  }

  private async pruneDiskCache(now: number): Promise<void> {
    try {
      const names = await readdir(this.cacheDir)
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const full = join(this.cacheDir, name)
        const st = await stat(full).catch(() => null)
        if (st && now - st.mtimeMs >= this.ttlMs) {
          await unlink(full).catch(() => {})
        }
      }
    } catch {
      // Ignore
    }
  }

  private async fetchAndDigest(args: WebFetchArgs): Promise<DigestedWebPage> {
    const timeoutMs = Math.max(1000, Math.min(60_000, args.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS))
    const allowedCidrs = args.allowedCidrs ?? ''

    let currentUrl = await validateFetchTargetUrl(args.url, allowedCidrs, this.lookupImpl)
    let redirects = 0

    while (true) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error(`Fetch timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref?.()
      const onParentAbort = (): void => controller.abort(args.signal?.reason)
      if (args.signal) {
        if (args.signal.aborted) {
          clearTimeout(timer)
          throw new WebDigestError('CANCELLED', 'Web fetch cancelled')
        }
        args.signal.addEventListener('abort', onParentAbort, { once: true })
      }

      let resp: Response
      try {
        resp = await this.fetchImpl(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            accept: 'text/html, text/markdown, text/plain;q=0.9, application/json;q=0.8, */*;q=0.1',
            'user-agent': 'DSH-Sora-TurboDigest/0.2',
          },
        })
      } catch (err) {
        clearTimeout(timer)
        args.signal?.removeEventListener('abort', onParentAbort)
        if (args.signal?.aborted) throw new WebDigestError('CANCELLED', 'Web fetch cancelled')
        throw new WebDigestError('FETCH_FAILED', `HTTP fetch failed for ${currentUrl.toString()}: ${err instanceof Error ? err.message : String(err)}`)
      }

      try {
        // Handle HTTP 3xx redirects manually with strict per-hop SSRF validation!
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location')
          if (!loc) {
            throw new WebDigestError('FETCH_FAILED', `Redirect ${resp.status} missing Location header`)
          }
          redirects += 1
          if (redirects > MAX_WEB_REDIRECTS) {
            throw new WebDigestError('TOO_MANY_REDIRECTS', `Exceeded maximum of ${MAX_WEB_REDIRECTS} HTTP redirects`)
          }
          try { await resp.body?.cancel() } catch { /* ignore */ }
          const nextAbs = new URL(loc, currentUrl).toString()
          currentUrl = await validateFetchTargetUrl(nextAbs, allowedCidrs, this.lookupImpl)
          continue
        }

        if (!resp.ok) {
          try { await resp.body?.cancel() } catch { /* ignore */ }
          throw new WebDigestError('HTTP_ERROR', `HTTP ${resp.status} ${resp.statusText} for ${currentUrl.toString()}`)
        }

        const declaredLen = resp.headers.get('content-length')
        if (declaredLen !== null) {
          const n = Number(declaredLen)
          if (Number.isFinite(n) && n > MAX_WEB_FETCH_BYTES) {
            try { await resp.body?.cancel() } catch { /* ignore */ }
            throw new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${MAX_WEB_FETCH_BYTES} byte limit`)
          }
        }

        const buf = await readBoundedResponseBody(resp, MAX_WEB_FETCH_BYTES)
        const contentType = resp.headers.get('content-type') ?? 'text/plain'
        const rawText = buf.toString('utf8')
        const parsed = htmlToStructuredMarkdown(rawText, contentType)
        const page: DigestedWebPage = {
          url: args.url.trim(),
          finalUrl: currentUrl.toString(),
          title: parsed.title,
          contentType,
          fetchedAt: Date.now(),
          markdown: parsed.markdown,
          lines: parsed.lines,
          headings: parsed.headings,
          byteLength: Buffer.byteLength(parsed.markdown, 'utf8'),
        }
        return page
      } finally {
        clearTimeout(timer)
        args.signal?.removeEventListener('abort', onParentAbort)
      }
    }
  }

  async fetchOrQuery(args: WebFetchArgs): Promise<WebFetchResult> {
    const cleanUrl = args.url.trim()
    // Always run URL validation even on cached entries so disallowed URLs can never slip through.
    await validateFetchTargetUrl(cleanUrl, args.allowedCidrs ?? '', this.lookupImpl)

    const now = Date.now()
    let page: DigestedWebPage | null = null
    let cacheHit = false

    if (!args.refresh) {
      page = this.getMemCached(cleanUrl, now) ?? (await this.getDiskCached(cleanUrl, now))
      if (page) cacheHit = true
    }

    if (!page) {
      page = await this.fetchAndDigest(args)
      this.putMemCached(page)
      await this.putDiskCached(page)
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

async function readBoundedResponseBody(resp: Response, maxBytes: number): Promise<Buffer> {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const arr = new Uint8Array(await resp.arrayBuffer())
    if (arr.byteLength > maxBytes) {
      throw new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${maxBytes} byte limit`)
    }
    return Buffer.from(arr)
  }

  const reader = resp.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw new WebDigestError('RESPONSE_TOO_LARGE', `Response exceeds ${maxBytes} byte limit`)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total)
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
    parts.push(`\n... (${page.lines.length - previewEnd} more lines cached; call sora_turbo_fetch with query, section, or lines="A-B" for instant slices)`)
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

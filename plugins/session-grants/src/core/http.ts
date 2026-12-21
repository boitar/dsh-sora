/**
 * Three Owner-authenticated exact HTTP routes for `@dsh-sora/dsh-session-grants`:
 *   - `GET  /api/dsh-sora/session-grants?sessionId=...`
 *   - `POST /api/dsh-sora/session-grants/revoke`
 *   - `POST /api/dsh-sora/session-grants/clear`
 *
 * Security invariants (RFC §7):
 * - Fail-closed `connection.admit(req)`: missing/unready/throwing -> 503;
 *   rejection -> 401/403; non-owner -> 403; disposed Peer -> 401/403.
 * - All 3 routes enforce `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
 *   `X-DSH-Sora-Grants: 1`, valid Host, and same-origin / Fetch Metadata checks.
 * - Independent pure-in-memory CSRF token bound to the admitted live Peer + service
 *   generation (minted/returned on GET, validated via `timingSafeEqual` on POST).
 * - Strict validation:
 *     - Duplicate query keys or unknown query params -> 400
 *     - Duplicate JSON object keys or unknown/malformed fields -> 400
 *     - Unsupported HTTP method -> 405
 *     - Non-`application/json` POST -> 415
 *     - POST body > 4 KiB -> 413
 *     - Missing / non-live / archived session -> 404 (NEVER loads/creates a session!)
 *     - CAS mismatch (`instanceId`, `epoch`, `revision`) -> 409
 * - NO creation API exists on HTTP.
 *
 * @module @dsh-sora/dsh-session-grants/http
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionGrantEngine } from './state.ts'

export const API_GRANTS_PATH = '/api/dsh-sora/session-grants'
export const API_REVOKE_PATH = '/api/dsh-sora/session-grants/revoke'
export const API_CLEAR_PATH = '/api/dsh-sora/session-grants/clear'

export const GRANTS_CUSTOM_HEADER = 'x-dsh-sora-grants'
export const GRANTS_CSRF_HEADER = 'x-dsh-sora-grants-csrf'
export const HARD_MAX_POST_BYTES = 4096 // Hard 4 KiB ceiling — cannot be raised by config (I3)
export const MAX_GRANTS_POST_BYTES = HARD_MAX_POST_BYTES
export const DEFAULT_GRANTS_BODY_TIMEOUT_MS = 10_000

export function clampMaxPostBytes(configured?: number): number {
  if (typeof configured !== 'number' || !Number.isFinite(configured)) {
    return HARD_MAX_POST_BYTES
  }
  const floored = Math.floor(configured)
  if (floored < 1) return 1
  return Math.min(HARD_MAX_POST_BYTES, floored)
}

export interface AdmittedPeerLike {
  readonly id?: string
  readonly principal?: {
    readonly kind?: string
  }
  readonly signal?: AbortSignal
}

export interface ConnectionAdmissionResult {
  readonly rejection?: number
  readonly peer?: AdmittedPeerLike
}

export interface ConnectionServiceLike {
  admit?(req: IncomingMessage): ConnectionAdmissionResult
}

export interface GrantsHttpHandlerOptions {
  readonly maxPostBytes?: number
  readonly bodyTimeoutMs?: number
  readonly protocol?: 'http:' | 'https:'
}

/**
 * Pure in-memory CSRF token manager bound to live Peer instances and the current
 * service generation. Disposing the Peer or service invalidates all tokens immediately.
 */
export class PeerCsrfStore {
  private readonly serviceGeneration = randomUUID()
  private readonly secret = randomBytes(32)
  private readonly tokensByPeer = new WeakMap<object, string>()
  private disposed = false

  tokenForPeer(peer: AdmittedPeerLike): string | null {
    if (this.disposed || !peer || typeof peer !== 'object') return null
    if (peer.signal?.aborted) {
      this.tokensByPeer.delete(peer)
      return null
    }
    let token = this.tokensByPeer.get(peer)
    if (token === undefined) {
      const peerNonce = randomBytes(16).toString('hex')
      const peerId = typeof peer.id === 'string' && peer.id.length > 0 ? peer.id : 'owner-peer'
      token = createHmac('sha256', this.secret)
        .update(`${this.serviceGeneration}:${peerId}:${peerNonce}`)
        .digest('base64url')
      this.tokensByPeer.set(peer, token)
      if (peer.signal) {
        peer.signal.addEventListener('abort', () => {
          this.tokensByPeer.delete(peer)
        }, { once: true })
      }
    }
    return token
  }

  verifyForPeer(peer: AdmittedPeerLike, candidate: string | undefined): boolean {
    if (this.disposed || !peer || typeof peer !== 'object') return false
    if (peer.signal?.aborted) {
      this.tokensByPeer.delete(peer)
      return false
    }
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const expected = this.tokensByPeer.get(peer)
    if (expected === undefined) return false
    const a = Buffer.from(expected, 'utf8')
    const b = Buffer.from(candidate, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  dispose(): void {
    this.disposed = true
  }
}

function singleHeaderValue(raw: string | string[] | undefined): string | null | undefined {
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) {
    return raw.length === 1 ? raw[0] : null
  }
  return raw
}

const VALID_HOST_HEADER_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/

function validateSameOriginAndHeaders(
  req: IncomingMessage,
  requireOrigin: boolean,
  expectedProtocol: 'http:' | 'https:',
): { readonly ok: true } | { readonly ok: false; readonly status: 403; readonly error: string } {
  const host = singleHeaderValue(req.headers.host)
  if (!host || !VALID_HOST_HEADER_RE.test(host)) {
    return { ok: false, status: 403, error: 'invalid_host' }
  }

  const grantsHdr = singleHeaderValue(req.headers[GRANTS_CUSTOM_HEADER])
  if (grantsHdr !== '1') {
    return { ok: false, status: 403, error: 'missing_grants_header' }
  }

  const fetchSite = singleHeaderValue(req.headers['sec-fetch-site'])
  if (fetchSite === null) {
    return { ok: false, status: 403, error: 'invalid_fetch_site' }
  }
  if (fetchSite !== undefined) {
    const low = fetchSite.trim().toLowerCase()
    if (low !== 'same-origin' && low !== 'none') {
      return { ok: false, status: 403, error: 'cross_site_forbidden' }
    }
  }

  const origin = singleHeaderValue(req.headers.origin)
  if (origin === null) {
    return { ok: false, status: 403, error: 'invalid_origin' }
  }
  if (origin !== undefined) {
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== expectedProtocol) {
        return { ok: false, status: 403, error: 'origin_protocol_mismatch' }
      }
      if (parsed.host.toLowerCase() !== host.toLowerCase()) {
        return { ok: false, status: 403, error: 'origin_host_mismatch' }
      }
    } catch {
      return { ok: false, status: 403, error: 'invalid_origin' }
    }
  } else if (requireOrigin) {
    return { ok: false, status: 403, error: 'origin_required' }
  }

  if (origin === undefined) {
    const referer = singleHeaderValue(req.headers.referer)
    if (referer === null) {
      return { ok: false, status: 403, error: 'invalid_referer' }
    }
    if (referer !== undefined) {
      try {
        const parsed = new URL(referer)
        if (parsed.protocol !== expectedProtocol || parsed.host.toLowerCase() !== host.toLowerCase()) {
          return { ok: false, status: 403, error: 'referer_mismatch' }
        }
      } catch {
        return { ok: false, status: 403, error: 'invalid_referer' }
      }
    }
  }

  return { ok: true }
}

function admitOwnerPeer(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
):
  | { readonly ok: true; readonly peer: AdmittedPeerLike }
  | { readonly ok: false; readonly status: number; readonly error: string } {
  if (!conn || typeof conn.admit !== 'function') {
    return { ok: false, status: 503, error: 'auth_service_unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { ok: false, status: 503, error: 'auth_service_unavailable' }
  }
  if (!admission || typeof admission !== 'object') {
    return { ok: false, status: 403, error: 'forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      ok: false,
      status: admission.rejection,
      error: admission.rejection === 401 ? 'unauthorized' : 'forbidden',
    }
  }
  if (!admission.peer || admission.peer.principal?.kind !== 'owner') {
    return { ok: false, status: 403, error: 'owner_required' }
  }
  if (admission.peer.signal?.aborted) {
    return { ok: false, status: 401, error: 'peer_disposed' }
  }
  return { ok: true, peer: admission.peer }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(payload))
}

function sendJsonAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  const terminate = (): void => {
    try { req.destroy() } catch { /* ignore */ }
    try { req.socket?.destroy() } catch { /* ignore */ }
  }
  if (res.writableEnded) {
    terminate()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  res.end(JSON.stringify(payload), () => {
    terminate()
  })
}

/**
 * Parse raw URL query string strictly: rejects duplicate parameter names,
 * malformed percent-encoding, and unexpected keys.
 */
export function parseStrictSessionIdQuery(rawUrl: string): string | null {
  const qIdx = rawUrl.indexOf('?')
  if (qIdx < 0) return null
  const hashIdx = rawUrl.indexOf('#', qIdx)
  const rawQuery = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1)
  if (!rawQuery) return null

  const parts = rawQuery.split('&')
  let sessionId: string | null = null
  const seenKeys = new Set<string>()

  for (const part of parts) {
    if (part.length === 0) return null
    const eq = part.indexOf('=')
    if (eq <= 0) return null
    let key: string
    let val: string
    try {
      key = decodeURIComponent(part.slice(0, eq).replaceAll('+', ' '))
      val = decodeURIComponent(part.slice(eq + 1).replaceAll('+', ' '))
    } catch {
      return null
    }
    if (seenKeys.has(key)) return null
    seenKeys.add(key)
    if (key !== 'sessionId') return null
    sessionId = val
  }

  if (sessionId === null || !isValidIdString(sessionId)) return null
  return sessionId
}

function isValidIdString(value: unknown, maxLen: number = 256): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > maxLen) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/**
 * Parse a JSON string while strictly rejecting duplicate keys in ANY JSON object.
 * Bounds recursion depth to 16 so malformed nested inputs cannot stack-overflow.
 */
export function parseStrictJsonNoDuplicateKeys(text: string): unknown {
  let pos = 0
  const n = text.length

  const skipWs = (): void => {
    while (pos < n) {
      const c = text.charCodeAt(pos)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos += 1
      else break
    }
  }

  const parseString = (): string => {
    if (text[pos] !== '"') throw new SyntaxError('Expected string')
    const start = pos
    pos += 1
    while (pos < n) {
      const ch = text[pos]
      if (ch === '\\') {
        pos += 2
        if (pos > n) throw new SyntaxError('Unterminated escape')
        continue
      }
      if (ch === '"') {
        pos += 1
        return JSON.parse(text.slice(start, pos)) as string
      }
      if (text.charCodeAt(pos) < 0x20) throw new SyntaxError('Control character in string')
      pos += 1
    }
    throw new SyntaxError('Unterminated string')
  }

  const parseValue = (depth: number): unknown => {
    if (depth > 16) throw new SyntaxError('JSON nesting too deep')
    skipWs()
    if (pos >= n) throw new SyntaxError('Unexpected end of JSON')
    const ch = text[pos]
    if (ch === '{') {
      pos += 1
      skipWs()
      const obj: Record<string, unknown> = Object.create(null)
      const seen = new Set<string>()
      if (pos < n && text[pos] === '}') {
        pos += 1
        return obj
      }
      while (true) {
        skipWs()
        const key = parseString()
        if (seen.has(key)) throw new SyntaxError(`Duplicate JSON key: ${key}`)
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new SyntaxError(`Forbidden JSON key: ${key}`)
        }
        seen.add(key)
        skipWs()
        if (text[pos] !== ':') throw new SyntaxError('Expected ":"')
        pos += 1
        obj[key] = parseValue(depth + 1)
        skipWs()
        if (text[pos] === ',') {
          pos += 1
          continue
        }
        if (text[pos] === '}') {
          pos += 1
          return obj
        }
        throw new SyntaxError('Expected "," or "}"')
      }
    }
    if (ch === '[') {
      pos += 1
      skipWs()
      const arr: unknown[] = []
      if (pos < n && text[pos] === ']') {
        pos += 1
        return arr
      }
      while (true) {
        arr.push(parseValue(depth + 1))
        skipWs()
        if (text[pos] === ',') {
          pos += 1
          continue
        }
        if (text[pos] === ']') {
          pos += 1
          return arr
        }
        throw new SyntaxError('Expected "," or "]"')
      }
    }
    if (ch === '"') return parseString()
    if (text.startsWith('true', pos)) { pos += 4; return true }
    if (text.startsWith('false', pos)) { pos += 5; return false }
    if (text.startsWith('null', pos)) { pos += 4; return null }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos))
    if (numMatch) {
      pos += numMatch[0].length
      const num = Number(numMatch[0])
      if (!Number.isFinite(num)) throw new SyntaxError('Invalid number')
      return num
    }
    throw new SyntaxError('Unexpected token in JSON')
  }

  const value = parseValue(0)
  skipWs()
  if (pos !== n) throw new SyntaxError('Trailing content after JSON')
  return value
}

function isJsonContentType(raw: string | string[] | undefined): boolean {
  const val = singleHeaderValue(raw)
  if (!val) return false
  const mediaType = val.split(';', 1)[0].trim().toLowerCase()
  return mediaType === 'application/json'
}

async function readBoundedPostJson(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string; readonly closeConnection?: boolean }
> {
  const declaredLen = singleHeaderValue(req.headers['content-length'])
  if (declaredLen === null) {
    return { ok: false, status: 400, error: 'invalid_content_length', closeConnection: true }
  }
  if (declaredLen !== undefined) {
    const parsed = Number(declaredLen)
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, status: 400, error: 'invalid_content_length', closeConnection: true }
    }
    if (parsed > maxBytes) {
      req.pause()
      return { ok: false, status: 413, error: 'payload_too_large', closeConnection: true }
    }
  }

  const bufResult = await new Promise<
    | { readonly ok: true; readonly buf: Buffer }
    | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string; readonly closeConnection?: boolean }
  >((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }

    const finish = (
      res:
        | { readonly ok: true; readonly buf: Buffer }
        | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string; readonly closeConnection?: boolean },
    ): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(res)
    }

    const onData = (chunk: Buffer | string): void => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += b.length
      if (total > maxBytes) {
        chunks.length = 0
        req.pause()
        finish({ ok: false, status: 413, error: 'payload_too_large', closeConnection: true })
        return
      }
      chunks.push(b)
    }

    const onEnd = (): void => {
      finish({ ok: true, buf: Buffer.concat(chunks, total) })
    }

    const onError = (): void => {
      finish({ ok: false, status: 400, error: 'body_read_error', closeConnection: true })
    }

    const onAborted = (): void => {
      finish({ ok: false, status: 400, error: 'request_aborted', closeConnection: true })
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        chunks.length = 0
        req.pause()
        finish({ ok: false, status: 408, error: 'body_timeout', closeConnection: true })
      }, timeoutMs)
      timer.unref?.()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })

  if (!bufResult.ok) return bufResult
  const text = bufResult.buf.toString('utf8').trim()
  if (!text) return { ok: false, status: 400, error: 'empty_body' }

  let parsed: unknown
  try {
    parsed = parseStrictJsonNoDuplicateKeys(text)
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'body_must_be_object' }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj)
  if (keys.length !== expected.length) return false
  for (const k of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false
  }
  return true
}

export interface GrantsRouteHandlers {
  readonly handleList: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly handleRevoke: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly handleClear: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export function createSessionGrantsHttpHandlers(
  engine: SessionGrantEngine,
  csrf: PeerCsrfStore,
  getConnection: () => ConnectionServiceLike | undefined,
  options: GrantsHttpHandlerOptions = {},
): GrantsRouteHandlers {
  const maxPostBytes = clampMaxPostBytes(options.maxPostBytes)
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_GRANTS_BODY_TIMEOUT_MS
  const expectedProtocol = options.protocol ?? 'http:'

  const handleList = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET' })
        return
      }

      const admitted = admitOwnerPeer(getConnection(), req)
      if (!admitted.ok) {
        sendJson(res, admitted.status, { ok: false, error: admitted.error })
        return
      }

      const originCheck = validateSameOriginAndHeaders(req, false, expectedProtocol)
      if (!originCheck.ok) {
        sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
        return
      }

      const sessionId = parseStrictSessionIdQuery(req.url ?? '')
      if (!sessionId) {
        sendJson(res, 400, { ok: false, error: 'invalid_session_id' })
        return
      }

      const snap = engine.getSessionSnapshot(sessionId)
      if (!snap.ok) {
        sendJson(res, snap.status, { ok: false, error: snap.error })
        return
      }

      const csrfToken = csrf.tokenForPeer(admitted.peer)
      if (!csrfToken) {
        sendJson(res, 503, { ok: false, error: 'csrf_unavailable' })
        return
      }

      sendJson(res, 200, {
        ok: true,
        ...snap.snapshot,
        csrfToken,
      })
    } catch {
      sendJson(res, 500, { ok: false, error: 'internal_error' })
    }
  }

  const handlePostMutation = async (
    req: IncomingMessage,
    res: ServerResponse,
    mode: 'revoke' | 'clear',
  ): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' })
        return
      }

      const admitted = admitOwnerPeer(getConnection(), req)
      if (!admitted.ok) {
        sendJson(res, admitted.status, { ok: false, error: admitted.error })
        return
      }

      const originCheck = validateSameOriginAndHeaders(req, true, expectedProtocol)
      if (!originCheck.ok) {
        sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
        return
      }

      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
        return
      }

      const csrfHeader = singleHeaderValue(req.headers[GRANTS_CSRF_HEADER])
      if (csrfHeader === null || !csrf.verifyForPeer(admitted.peer, csrfHeader)) {
        sendJson(res, 403, { ok: false, error: 'invalid_csrf_token' })
        return
      }

      const parsed = await readBoundedPostJson(req, maxPostBytes, bodyTimeoutMs)
      if (!parsed.ok) {
        if (parsed.closeConnection) {
          sendJsonAndClose(req, res, parsed.status, { ok: false, error: parsed.error })
        } else {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
        }
        return
      }

      const body = parsed.body
      if (mode === 'revoke') {
        if (
          !hasExactKeys(body, ['sessionId', 'instanceId', 'epoch', 'revision', 'grantId'])
          || !isValidIdString(body.sessionId)
          || !isValidIdString(body.instanceId)
          || !isValidIdString(body.grantId)
          || !isNonNegativeSafeInt(body.epoch)
          || !isNonNegativeSafeInt(body.revision)
        ) {
          sendJson(res, 400, { ok: false, error: 'invalid_request_body' })
          return
        }
        const result = engine.revokeGrantCas({
          sessionId: body.sessionId,
          instanceId: body.instanceId,
          epoch: body.epoch,
          revision: body.revision,
          grantId: body.grantId,
        })
        if (!result.ok) {
          sendJson(res, result.status, {
            ok: false,
            error: result.error,
            ...(result.instanceId !== undefined ? { instanceId: result.instanceId } : {}),
            ...(result.epoch !== undefined ? { epoch: result.epoch } : {}),
            ...(result.revision !== undefined ? { revision: result.revision } : {}),
          })
          return
        }
        const csrfToken = csrf.tokenForPeer(admitted.peer)
        sendJson(res, 200, {
          ok: true,
          ...result.snapshot,
          ...(csrfToken ? { csrfToken } : {}),
        })
        return
      }

      // mode === 'clear'
      if (
        !hasExactKeys(body, ['sessionId', 'instanceId', 'epoch', 'revision'])
        || !isValidIdString(body.sessionId)
        || !isValidIdString(body.instanceId)
        || !isNonNegativeSafeInt(body.epoch)
        || !isNonNegativeSafeInt(body.revision)
      ) {
        sendJson(res, 400, { ok: false, error: 'invalid_request_body' })
        return
      }
      const result = engine.clearGrantsCas({
        sessionId: body.sessionId,
        instanceId: body.instanceId,
        epoch: body.epoch,
        revision: body.revision,
      })
      if (!result.ok) {
        sendJson(res, result.status, {
          ok: false,
          error: result.error,
          ...(result.instanceId !== undefined ? { instanceId: result.instanceId } : {}),
          ...(result.epoch !== undefined ? { epoch: result.epoch } : {}),
          ...(result.revision !== undefined ? { revision: result.revision } : {}),
        })
        return
      }
      const csrfToken = csrf.tokenForPeer(admitted.peer)
      sendJson(res, 200, {
        ok: true,
        ...result.snapshot,
        clearedCount: result.clearedCount ?? 0,
        ...(csrfToken ? { csrfToken } : {}),
      })
    } catch {
      sendJson(res, 500, { ok: false, error: 'internal_error' })
    }
  }

  return {
    handleList,
    handleRevoke: (req, res) => handlePostMutation(req, res, 'revoke'),
    handleClear: (req, res) => handlePostMutation(req, res, 'clear'),
  }
}

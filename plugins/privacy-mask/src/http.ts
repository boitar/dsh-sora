/**
 * Fail-closed Owner-authenticated HTTP API for `@dsh-sora/dsh-privacy-mask`.
 *
 * Route prefix: `/api/dsh-sora/privacy-mask`
 * - `GET    /api/dsh-sora/privacy-mask/config`
 * - `PUT    /api/dsh-sora/privacy-mask/config`
 * - `POST   /api/dsh-sora/privacy-mask/config/import`
 * - `POST   /api/dsh-sora/privacy-mask/onboard-dismiss`
 * - `POST   /api/dsh-sora/privacy-mask/preview`
 * - `GET    /api/dsh-sora/privacy-mask/summary?days=7|30&sessionId=`
 * - `GET    /api/dsh-sora/privacy-mask/records?sessionId=&mode=req|val&q=&limit=`
 * - `GET    /api/dsh-sora/privacy-mask/record/:id`
 * - `POST   /api/dsh-sora/privacy-mask/reveal`
 * - `POST   /api/dsh-sora/privacy-mask/allow`
 * - `PUT    /api/dsh-sora/privacy-mask/session-override`
 * - `DELETE /api/dsh-sora/privacy-mask/records`
 *
 * Security invariants:
 * - Real-time `connection.admit(req)` on every request (missing/unready/throwing -> 503,
 *   rejection -> 401/403, non-owner -> 403, disposed peer -> 401).
 * - Every response carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 * - Every request enforces valid `Host`, custom header `X-DSH-Sora-Privacy-Mask: 1`,
 *   and Same-Origin / Fetch Metadata validation (`Origin` required on writes).
 * - All write operations (`POST`/`PUT`/`DELETE`) require a Peer-bound in-memory
 *   CSRF token (`X-DSH-Sora-Privacy-Mask-CSRF`) verified with `timingSafeEqual`.
 * - Config updates enforce optimistic locking CAS (`revision` mismatch -> `409 { current }`).
 *
 * @module @dsh-sora/dsh-privacy-mask/http
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CURRENT_ONBOARD_VERSION,
  MAX_MODEL_DIR_LENGTH,
  validateAndNormalizeConfig,
  validateHttpUrlOrEmpty,
  type PrivacyMaskConfigStore,
} from './config.ts'
import { RedactHelperError, type RedactHelperClient } from './helper-client.ts'
import { previewTextAsync } from './interceptor.ts'
import { buildSafeHeadPreview, type SessionOverrideMode, type SessionVault } from './vault.ts'

export const API_PREFIX_PATH = '/api/dsh-sora/privacy-mask'
export const PRIVACY_MASK_CUSTOM_HEADER = 'x-dsh-sora-privacy-mask'
export const PRIVACY_MASK_CSRF_HEADER = 'x-dsh-sora-privacy-mask-csrf'

export const MAX_JSON_BODY_BYTES = 256 * 1024 // 256 KiB
export const DEFAULT_BODY_TIMEOUT_MS = 10_000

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

export interface ProviderSummaryLike {
  readonly id: string
  readonly name: string
}

export interface PrivacyMaskHttpOptions {
  readonly configStore: PrivacyMaskConfigStore
  readonly vault: SessionVault
  readonly csrf: PrivacyMaskCsrfStore
  readonly helperClient?: RedactHelperClient
  readonly getConnection: () => ConnectionServiceLike | undefined
  readonly listProviders?: () => readonly ProviderSummaryLike[]
  readonly onStateChanged?: (sessionId?: string) => void
  readonly onConfigSynced?: () => void
  readonly protocol?: 'http:' | 'https:'
  readonly maxBodyBytes?: number
  readonly bodyTimeoutMs?: number
}

/**
 * Pure in-memory CSRF token store bound to live admitted Peer instances
 * and the current service generation.
 */
export class PrivacyMaskCsrfStore {
  private readonly generation = randomUUID()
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
      const nonce = randomBytes(16).toString('hex')
      const peerId = typeof peer.id === 'string' && peer.id.length > 0 ? peer.id : 'owner-peer'
      token = createHmac('sha256', this.secret)
        .update(`${this.generation}:${peerId}:${nonce}`)
        .digest('base64url')
      this.tokensByPeer.set(peer, token)
      if (peer.signal) {
        peer.signal.addEventListener(
          'abort',
          () => {
            this.tokensByPeer.delete(peer)
          },
          { once: true },
        )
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

  const customHdr = singleHeaderValue(req.headers[PRIVACY_MASK_CUSTOM_HEADER])
  if (customHdr !== '1') {
    return { ok: false, status: 403, error: 'missing_privacy_mask_header' }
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

function isJsonContentType(raw: string | string[] | undefined): boolean {
  const val = singleHeaderValue(raw)
  if (!val) return false
  return val.split(';', 1)[0]!.trim().toLowerCase() === 'application/json'
}

async function readBoundedJsonObject(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
  allowEmpty: boolean = false,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string }
> {
  const declared = singleHeaderValue(req.headers['content-length'])
  if (declared === null) {
    return { ok: false, status: 400, error: 'invalid_content_length' }
  }
  if (declared !== undefined) {
    const parsed = Number(declared)
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, status: 400, error: 'invalid_content_length' }
    }
    if (parsed > maxBytes) {
      req.pause()
      return { ok: false, status: 413, error: 'payload_too_large' }
    }
  }

  const rawBuf = await new Promise<
    | { readonly ok: true; readonly buf: Buffer }
    | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string }
  >((resolvePromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (
      result:
        | { readonly ok: true; readonly buf: Buffer }
        | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string },
    ): void => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      resolvePromise(result)
    }

    const onData = (chunk: Buffer | string): void => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += b.length
      if (total > maxBytes) {
        chunks.length = 0
        req.pause()
        finish({ ok: false, status: 413, error: 'payload_too_large' })
        return
      }
      chunks.push(b)
    }
    const onEnd = (): void => finish({ ok: true, buf: Buffer.concat(chunks, total) })
    const onError = (): void => finish({ ok: false, status: 400, error: 'body_read_error' })
    const onAborted = (): void => finish({ ok: false, status: 400, error: 'request_aborted' })

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        chunks.length = 0
        req.pause()
        finish({ ok: false, status: 408, error: 'body_timeout' })
      }, timeoutMs)
      timer.unref?.()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })

  if (!rawBuf.ok) return rawBuf
  const text = rawBuf.buf.toString('utf8').trim()
  if (!text) {
    if (allowEmpty) return { ok: true, body: {} }
    return { ok: false, status: 400, error: 'empty_body' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'body_must_be_object' }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

function parseUrlParts(rawUrl: string): { readonly pathname: string; readonly searchParams: URLSearchParams } {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1')
    return { pathname: parsed.pathname, searchParams: parsed.searchParams }
  } catch {
    return { pathname: rawUrl.split('?', 1)[0] ?? '', searchParams: new URLSearchParams() }
  }
}

export function createPrivacyMaskHttpHandler(
  opts: PrivacyMaskHttpOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const expectedProtocol = opts.protocol ?? 'http:'
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_JSON_BODY_BYTES
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE'
      if (method !== 'GET' && !isWrite) {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
        return
      }

      // 1. Real-time Fail-Closed Owner Admission
      const admitted = admitOwnerPeer(opts.getConnection(), req)
      if (!admitted.ok) {
        sendJson(res, admitted.status, { ok: false, error: admitted.error })
        return
      }

      // 2. Host + Custom Header + Same-Origin / Fetch Metadata
      const originCheck = validateSameOriginAndHeaders(req, isWrite, expectedProtocol)
      if (!originCheck.ok) {
        sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
        return
      }

      // 3. Peer-bound CSRF verification on all writes
      if (isWrite) {
        const csrfHeader = singleHeaderValue(req.headers[PRIVACY_MASK_CSRF_HEADER])
        if (csrfHeader === null || !opts.csrf.verifyForPeer(admitted.peer, csrfHeader)) {
          sendJson(res, 403, { ok: false, error: 'invalid_csrf_token' })
          return
        }
      }

      const csrfToken = opts.csrf.tokenForPeer(admitted.peer)
      if (!csrfToken) {
        sendJson(res, 503, { ok: false, error: 'csrf_unavailable' })
        return
      }

      const { pathname, searchParams } = parseUrlParts(req.url ?? '')
      if (pathname !== API_PREFIX_PATH && !pathname.startsWith(`${API_PREFIX_PATH}/`)) {
        sendJson(res, 404, { ok: false, error: 'not_found' })
        return
      }
      const subPath = pathname.slice(API_PREFIX_PATH.length)

      // ── GET /config ───────────────────────────────────────────────────────
      if (subPath === '/config' && method === 'GET') {
        const providers = opts.listProviders ? [...opts.listProviders()] : []
        sendJson(res, 200, {
          ok: true,
          config: opts.configStore.getConfig(),
          fingerprint: opts.configStore.getFingerprint(),
          defaultEnabled: opts.configStore.getDefaultEnabled(),
          persisted: opts.configStore.isPersisted(),
          resolvedModelDir: opts.configStore.getResolvedModelDir(),
          helperAvailable: Boolean(opts.helperClient?.isConfigured && !opts.helperClient?.isClosed),
          providers,
          csrfToken,
        })
        return
      }

      // ── PUT /config ───────────────────────────────────────────────────────
      if (subPath === '/config' && method === 'PUT') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const body = parsed.body
        const expectedRevision =
          typeof body.expectedRevision === 'number' && Number.isSafeInteger(body.expectedRevision)
            ? body.expectedRevision
            : (typeof body.revision === 'number' && Number.isSafeInteger(body.revision) ? body.revision : undefined)
        const candidate =
          body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? body.config
            : body
        const updated = opts.configStore.updateCas(candidate, expectedRevision)
        if (!updated.ok) {
          sendJson(res, updated.status, {
            ok: false,
            code: updated.code,
            error: updated.error,
            ...(updated.current ? { current: updated.current } : {}),
          })
          return
        }
        opts.onConfigSynced?.()
        opts.onStateChanged?.(undefined)
        sendJson(res, 200, {
          ok: true,
          config: updated.config,
          fingerprint: updated.fingerprint,
          resolvedModelDir: opts.configStore.getResolvedModelDir(),
          csrfToken,
        })
        return
      }

      // ── POST /config/import ───────────────────────────────────────────────
      if (subPath === '/config/import' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const body = parsed.body
        const expectedRevision =
          typeof body.expectedRevision === 'number' && Number.isSafeInteger(body.expectedRevision)
            ? body.expectedRevision
            : undefined
        const importPayload =
          body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? body.config
            : body
        const imported = opts.configStore.importConfig(importPayload, expectedRevision)
        if (!imported.ok) {
          sendJson(res, imported.status, {
            ok: false,
            code: imported.code,
            error: imported.error,
            ...(imported.current ? { current: imported.current } : {}),
          })
          return
        }
        opts.onConfigSynced?.()
        opts.onStateChanged?.(undefined)
        sendJson(res, 200, {
          ok: true,
          config: imported.config,
          fingerprint: imported.fingerprint,
          resolvedModelDir: opts.configStore.getResolvedModelDir(),
          csrfToken,
        })
        return
      }

      // ── POST /onboard-dismiss ─────────────────────────────────────────────
      if (subPath === '/onboard-dismiss' && method === 'POST') {
        let version = CURRENT_ONBOARD_VERSION
        if (isJsonContentType(req.headers['content-type'])) {
          const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs, true)
          if (!parsed.ok) {
            sendJson(res, parsed.status, { ok: false, error: parsed.error })
            return
          }
          if (typeof parsed.body.version === 'string' && parsed.body.version.trim().length > 0) {
            version = parsed.body.version.trim().slice(0, 32)
          }
        }
        const config = opts.configStore.dismissOnboard(version)
        opts.onStateChanged?.(undefined)
        sendJson(res, 200, {
          ok: true,
          config,
          fingerprint: opts.configStore.getFingerprint(),
          csrfToken,
        })
        return
      }

      // ── POST /preview ─────────────────────────────────────────────────────
      if (subPath === '/preview' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const text = typeof parsed.body.text === 'string' ? parsed.body.text : ''
        if (text.length > 64 * 1024) {
          sendJson(res, 400, { ok: false, error: 'preview_text_too_large' })
          return
        }
        let effectiveConfig = opts.configStore.getConfig()
        if (parsed.body.config !== undefined) {
          const checked = validateAndNormalizeConfig(
            { ...effectiveConfig, ...(parsed.body.config as Record<string, unknown>) },
            { defaultEnabled: opts.configStore.getDefaultEnabled(), strict: true },
          )
          if (!checked.ok) {
            sendJson(res, 400, { ok: false, code: checked.code, error: checked.error })
            return
          }
          effectiveConfig = checked.config
        }
        const preview = await previewTextAsync(text, effectiveConfig, {
          configStore: opts.configStore,
          helperClient: opts.helperClient,
        })
        sendJson(res, 200, { ok: true, preview, csrfToken })
        return
      }

      // ── GET /summary ──────────────────────────────────────────────────────
      if (subPath === '/summary' && method === 'GET') {
        const rawDays = Number(searchParams.get('days') ?? '7')
        const days = rawDays === 30 ? 30 : 7
        const sessionId = searchParams.get('sessionId') || undefined
        const cfg = opts.configStore.getConfig()
        const summary = opts.vault.getSummary(days, sessionId)
        sendJson(res, 200, {
          ok: true,
          summary,
          enabled: cfg.enabled,
          defaultEnabled: opts.configStore.getDefaultEnabled(),
          onboardDismissedVersion: cfg.onboardDismissedVersion,
          revision: cfg.revision,
          fingerprint: opts.configStore.getFingerprint(),
          unmaskedProviders: cfg.unmaskedProviders,
          csrfToken,
        })
        return
      }

      // ── GET /records ──────────────────────────────────────────────────────
      if (subPath === '/records' && method === 'GET') {
        const mode = searchParams.get('mode') === 'val' ? 'val' : 'req'
        const sessionId = searchParams.get('sessionId') || undefined
        const q = searchParams.get('q') || undefined
        const rawLimit = Number(searchParams.get('limit') ?? '50')
        const limit = Number.isFinite(rawLimit) ? rawLimit : 50
        const data = opts.vault.listRecords({ sessionId, mode, q, limit })
        sendJson(res, 200, {
          ok: true,
          ...data,
          csrfToken,
        })
        return
      }

      // ── DELETE /records ───────────────────────────────────────────────────
      if (subPath === '/records' && method === 'DELETE') {
        const cleared = opts.vault.clearAllRecords()
        opts.onStateChanged?.(undefined)
        sendJson(res, 200, {
          ok: true,
          ...cleared,
          csrfToken,
        })
        return
      }

      // ── GET /record/:id ───────────────────────────────────────────────────
      if (subPath.startsWith('/record/') && method === 'GET') {
        const rawId = subPath.slice('/record/'.length)
        let recordId: string
        try {
          recordId = decodeURIComponent(rawId)
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_record_id' })
          return
        }
        if (!recordId || recordId.includes('/')) {
          sendJson(res, 400, { ok: false, error: 'invalid_record_id' })
          return
        }
        const detail = opts.vault.getRecordDetail(recordId)
        if (!detail) {
          sendJson(res, 404, { ok: false, error: 'record_not_found' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          record: detail,
          csrfToken,
        })
        return
      }

      // ── POST /reveal ──────────────────────────────────────────────────────
      if (subPath === '/reveal' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const placeholder = typeof parsed.body.placeholder === 'string' ? parsed.body.placeholder.trim() : ''
        const sessionId = typeof parsed.body.sessionId === 'string' ? parsed.body.sessionId.trim() : undefined
        if (!placeholder) {
          sendJson(res, 400, { ok: false, error: 'invalid_placeholder' })
          return
        }
        const raw = opts.vault.revealPlaceholder(placeholder, sessionId)
        if (raw === undefined) {
          sendJson(res, 200, { ok: true, inMemory: false, csrfToken })
          return
        }
        sendJson(res, 200, { ok: true, inMemory: true, raw, csrfToken })
        return
      }

      // ── POST /allow ───────────────────────────────────────────────────────
      if (subPath === '/allow' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        let valueToAllow = typeof parsed.body.value === 'string' ? parsed.body.value.trim() : ''
        let kindHint = typeof parsed.body.kind === 'string' ? parsed.body.kind.trim() : undefined
        if (!valueToAllow && typeof parsed.body.placeholder === 'string') {
          const ph = parsed.body.placeholder.trim()
          const sid = typeof parsed.body.sessionId === 'string' ? parsed.body.sessionId.trim() : undefined
          const resolved = opts.vault.revealPlaceholder(ph, sid)
          if (resolved === undefined) {
            sendJson(res, 404, { ok: false, code: 'NOT_IN_MEMORY', error: 'Value no longer in memory' })
            return
          }
          valueToAllow = resolved
          if (!kindHint) {
            const m = /^\{\{([A-Z][A-Z0-9_]*)_[0-9a-z]{8}\}\}$/.exec(ph)
            if (m) kindHint = m[1]
          }
        }
        if (!valueToAllow) {
          sendJson(res, 400, { ok: false, error: 'invalid_allow_value' })
          return
        }
        // Never write raw sensitive values into plaintext allowList; store one-way HMAC hash + safe preview only.
        const safePreview = buildSafeHeadPreview(valueToAllow)
        const added = opts.configStore.addAllowHash(valueToAllow, safePreview, kindHint)
        if (!added.ok) {
          sendJson(res, 400, { ok: false, code: added.code, error: added.error })
          return
        }
        opts.onConfigSynced?.()
        opts.onStateChanged?.(undefined)
        sendJson(res, 200, {
          ok: true,
          added: added.added,
          entry: added.entry,
          config: added.config,
          fingerprint: added.fingerprint,
          csrfToken,
        })
        return
      }

      // ── PUT /session-override ─────────────────────────────────────────────
      if (subPath === '/session-override' && method === 'PUT') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const sessionId = typeof parsed.body.sessionId === 'string' ? parsed.body.sessionId.trim() : ''
        const mode = parsed.body.mode
        if (!sessionId || (mode !== 'inherit' && mode !== 'on' && mode !== 'off')) {
          sendJson(res, 400, { ok: false, error: 'invalid_session_override' })
          return
        }
        const applied = opts.vault.setSessionOverride(sessionId, mode as SessionOverrideMode)
        opts.onStateChanged?.(sessionId)
        sendJson(res, 200, {
          ok: true,
          sessionId,
          mode: applied,
          csrfToken,
        })
        return
      }

      // ── GET /model/status ─────────────────────────────────────────────────
      if (subPath === '/model/status' && method === 'GET') {
        const helper = opts.helperClient
        if (!helper || !helper.isConfigured || helper.isClosed) {
          sendJson(res, 503, {
            ok: false,
            code: 'HELPER_UNAVAILABLE',
            error: 'Local model helper is not available in this runtime',
          })
          return
        }
        const rawDir = searchParams.get('modelDir') ?? undefined
        if (rawDir !== undefined && (rawDir.length > MAX_MODEL_DIR_LENGTH || /[\x00-\x1f\x7f]/.test(rawDir))) {
          sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_DIR', error: 'Invalid modelDir' })
          return
        }
        const resolvedDir = opts.configStore.getResolvedModelDir(rawDir)
        try {
          const status = await helper.modelStatus(resolvedDir)
          sendJson(res, 200, { ok: true, status, csrfToken })
        } catch (err) {
          const code = err instanceof RedactHelperError ? err.code : 'MODEL_STATUS_FAILED'
          const httpStatus =
            code === 'INVALID_REQUEST'
              ? 400
              : code === 'REDACT_HELPER_UNAVAILABLE' || code === 'REDACT_HELPER_CLOSED'
                ? 503
                : 500
          sendJson(res, httpStatus, {
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Failed to inspect model status',
          })
        }
        return
      }

      // ── POST /model/download ──────────────────────────────────────────────
      if (subPath === '/model/download' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const helper = opts.helperClient
        if (!helper || !helper.isConfigured || helper.isClosed) {
          sendJson(res, 503, {
            ok: false,
            code: 'HELPER_UNAVAILABLE',
            error: 'Local model helper is not available in this runtime',
          })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs, true)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const cfg = opts.configStore.getConfig()
        const rawSourceMode = parsed.body.sourceMode !== undefined ? parsed.body.sourceMode : cfg.localModel.sourceMode
        if (rawSourceMode !== 'huggingface' && rawSourceMode !== 'custom_url') {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SOURCE_MODE',
            error: 'sourceMode must be "huggingface" or "custom_url"',
          })
          return
        }
        const rawCustomUrl =
          parsed.body.customBaseUrl !== undefined
            ? (typeof parsed.body.customBaseUrl === 'string' ? parsed.body.customBaseUrl.trim() : null)
            : cfg.localModel.customBaseUrl
        if (rawCustomUrl === null || !validateHttpUrlOrEmpty(rawCustomUrl)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_CUSTOM_URL',
            error: 'customBaseUrl must be a valid http:// or https:// URL',
          })
          return
        }
        if (rawSourceMode === 'custom_url' && rawCustomUrl.length === 0) {
          sendJson(res, 400, {
            ok: false,
            code: 'CUSTOM_URL_REQUIRED',
            error: 'customBaseUrl is required when sourceMode is "custom_url"',
          })
          return
        }
        const rawDir =
          parsed.body.modelDir !== undefined
            ? (typeof parsed.body.modelDir === 'string' ? parsed.body.modelDir.trim() : null)
            : undefined
        if (rawDir === null || (rawDir !== undefined && (rawDir.length > MAX_MODEL_DIR_LENGTH || /[\x00-\x1f\x7f]/.test(rawDir)))) {
          sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_DIR', error: 'Invalid modelDir' })
          return
        }
        const resolvedDir = opts.configStore.getResolvedModelDir(rawDir)
        const asyncFlag = parsed.body.async !== false
        try {
          const result = await helper.modelDownload({
            modelDir: resolvedDir,
            sourceMode: rawSourceMode,
            customBaseUrl: rawCustomUrl,
            async: asyncFlag,
          })
          opts.onStateChanged?.(undefined)
          if ('started' in result) {
            sendJson(res, 200, { ok: true, started: result.started, status: result.status, csrfToken })
          } else {
            sendJson(res, 200, { ok: true, started: false, status: result, csrfToken })
          }
        } catch (err) {
          const code = err instanceof RedactHelperError ? err.code : 'MODEL_DOWNLOAD_FAILED'
          const httpStatus =
            code === 'INVALID_REQUEST' ? 400 : code === 'BUSY' ? 409 : code === 'MODEL_ERROR' ? 422 : 500
          sendJson(res, httpStatus, {
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Model download failed',
          })
        }
        return
      }

      // ── POST /model/cancel ────────────────────────────────────────────────
      if (subPath === '/model/cancel' && method === 'POST') {
        const helper = opts.helperClient
        if (!helper || !helper.isConfigured || helper.isClosed) {
          sendJson(res, 503, {
            ok: false,
            code: 'HELPER_UNAVAILABLE',
            error: 'Local model helper is not available in this runtime',
          })
          return
        }
        try {
          const resCancel = await helper.modelCancel()
          opts.onStateChanged?.(undefined)
          sendJson(res, 200, {
            ok: true,
            cancelled: resCancel.cancelled,
            status: resCancel.status,
            csrfToken,
          })
        } catch (err) {
          const code = err instanceof RedactHelperError ? err.code : 'MODEL_CANCEL_FAILED'
          sendJson(res, 500, {
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Failed to cancel model download',
          })
        }
        return
      }

      // ── POST /model/import ────────────────────────────────────────────────
      if (subPath === '/model/import' && method === 'POST') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
          return
        }
        const helper = opts.helperClient
        if (!helper || !helper.isConfigured || helper.isClosed) {
          sendJson(res, 503, {
            ok: false,
            code: 'HELPER_UNAVAILABLE',
            error: 'Local model helper is not available in this runtime',
          })
          return
        }
        const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error })
          return
        }
        const sourcePath = typeof parsed.body.sourcePath === 'string' ? parsed.body.sourcePath.trim() : ''
        if (!sourcePath || sourcePath.length > 1024 || /[\x00-\x1f\x7f]/.test(sourcePath)) {
          sendJson(res, 400, { ok: false, code: 'INVALID_SOURCE_PATH', error: 'Invalid sourcePath' })
          return
        }
        const rawDir =
          parsed.body.modelDir !== undefined
            ? (typeof parsed.body.modelDir === 'string' ? parsed.body.modelDir.trim() : null)
            : undefined
        if (rawDir === null || (rawDir !== undefined && (rawDir.length > MAX_MODEL_DIR_LENGTH || /[\x00-\x1f\x7f]/.test(rawDir)))) {
          sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_DIR', error: 'Invalid modelDir' })
          return
        }
        const resolvedDir = opts.configStore.getResolvedModelDir(rawDir)
        try {
          const status = await helper.modelImport({ sourcePath, modelDir: resolvedDir })
          opts.onStateChanged?.(undefined)
          sendJson(res, 200, { ok: true, status, csrfToken })
        } catch (err) {
          const code = err instanceof RedactHelperError ? err.code : 'MODEL_IMPORT_FAILED'
          const httpStatus = code === 'INVALID_REQUEST' ? 400 : code === 'MODEL_ERROR' ? 422 : 500
          sendJson(res, httpStatus, {
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Model import failed',
          })
        }
        return
      }

      // ── POST /model/delete ────────────────────────────────────────────────
      if (subPath === '/model/delete' && method === 'POST') {
        const helper = opts.helperClient
        if (!helper || !helper.isConfigured || helper.isClosed) {
          sendJson(res, 503, {
            ok: false,
            code: 'HELPER_UNAVAILABLE',
            error: 'Local model helper is not available in this runtime',
          })
          return
        }
        let rawDir: string | undefined
        if (isJsonContentType(req.headers['content-type'])) {
          const parsed = await readBoundedJsonObject(req, maxBodyBytes, bodyTimeoutMs, true)
          if (!parsed.ok) {
            sendJson(res, parsed.status, { ok: false, error: parsed.error })
            return
          }
          if (parsed.body.modelDir !== undefined) {
            if (typeof parsed.body.modelDir !== 'string') {
              sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_DIR', error: 'Invalid modelDir' })
              return
            }
            const trimmed = parsed.body.modelDir.trim()
            if (trimmed.length > MAX_MODEL_DIR_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
              sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_DIR', error: 'Invalid modelDir' })
              return
            }
            rawDir = trimmed
          }
        }
        const resolvedDir = opts.configStore.getResolvedModelDir(rawDir)
        try {
          const status = await helper.modelDelete(resolvedDir)
          opts.onStateChanged?.(undefined)
          sendJson(res, 200, { ok: true, status, csrfToken })
        } catch (err) {
          const code = err instanceof RedactHelperError ? err.code : 'MODEL_DELETE_FAILED'
          const httpStatus = code === 'INVALID_REQUEST' ? 400 : 500
          sendJson(res, httpStatus, {
            ok: false,
            code,
            error: err instanceof Error ? err.message : 'Model delete failed',
          })
        }
        return
      }

      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch {
      sendJson(res, 500, { ok: false, error: 'internal_error' })
    }
  }
}

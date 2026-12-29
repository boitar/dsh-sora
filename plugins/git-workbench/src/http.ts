/**
 * Fail-closed Owner-authenticated HTTP API for `@dsh-sora/dsh-git-workbench`.
 *
 * Route prefix: `/api/dsh-sora/git-workbench`
 * Security invariants (aligned with `@dsh-sora/dsh-privacy-mask`):
 * - Synchronous real-time `connection.admit(req)` on every request:
 *   missing/unready/throwing -> 503, rejection -> 401/403, non-owner -> 403,
 *   aborted peer -> 401.
 * - Custom header `X-DSH-Sora-Git-Workbench: 1` required on every request.
 * - Same-origin `Host`, `Sec-Fetch-Site`, and `Origin` (mandatory on writes).
 * - Peer-bound in-memory CSRF token (`X-DSH-Sora-Git-Workbench-CSRF`) verified
 *   with `timingSafeEqual` on all mutating (`POST`) routes.
 * - Every response sets `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 *
 * @module @dsh-sora/dsh-git-workbench/http
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GitWorkbenchService, MergeStrategy } from './git-service.ts'
import { GitValidationError } from './validation.ts'

export const API_PREFIX_PATH = '/api/dsh-sora/git-workbench'
export const GIT_WORKBENCH_CUSTOM_HEADER = 'x-dsh-sora-git-workbench'
export const GIT_WORKBENCH_CSRF_HEADER = 'x-dsh-sora-git-workbench-csrf'
export const MAX_JSON_BODY_BYTES = 256 * 1024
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

export interface GitWorkbenchHttpOptions {
  readonly service: GitWorkbenchService
  readonly csrf: GitWorkbenchCsrfStore
  readonly getConnection: () => ConnectionServiceLike | undefined
  readonly getTrustedRoots?: () => readonly string[]
  readonly protocol?: 'http:' | 'https:'
  readonly maxBodyBytes?: number
  readonly bodyTimeoutMs?: number
}

export class GitWorkbenchCsrfStore {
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

  const customHdr = singleHeaderValue(req.headers[GIT_WORKBENCH_CUSTOM_HEADER])
  if (customHdr !== '1') {
    return { ok: false, status: 403, error: 'missing_git_workbench_header' }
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
  const body = JSON.stringify(payload)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  }
  res.writeHead(status, headers)
  res.end(body)
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const ct = singleHeaderValue(req.headers['content-type'])
  if (!ct || !ct.toLowerCase().startsWith('application/json')) {
    throw new GitValidationError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json', 415)
  }
  return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const timer = setTimeout(() => {
      if (!done) {
        done = true
        rejectPromise(new GitValidationError('BODY_TIMEOUT', 'request body read timed out', 408))
      }
    }, timeoutMs)

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        done = true
        clearTimeout(timer)
        rejectPromise(new GitValidationError('PAYLOAD_TOO_LARGE', 'request body exceeds maximum size', 413))
        return
      }
      chunks.push(buf)
    })
    req.on('error', () => {
      if (!done) {
        done = true
        clearTimeout(timer)
        rejectPromise(new GitValidationError('BODY_ERROR', 'failed to read request body', 400))
      }
    })
    req.on('end', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        rejectPromise(new GitValidationError('EMPTY_BODY', 'JSON request body is required', 400))
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new GitValidationError('INVALID_JSON', 'JSON body must be an object', 400))
          return
        }
        resolvePromise(parsed as Record<string, unknown>)
      } catch {
        rejectPromise(new GitValidationError('INVALID_JSON', 'invalid JSON payload', 400))
      }
    })
  })
}

export function createGitWorkbenchHttpHandler(
  options: GitWorkbenchHttpOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const expectedProtocol = options.protocol ?? 'http:'
  const maxBodyBytes = options.maxBodyBytes ?? MAX_JSON_BODY_BYTES
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH'

    // 1. Synchronous fail-closed Owner admission BEFORE any async I/O
    const admitted = admitOwnerPeer(options.getConnection(), req)
    if (!admitted.ok) {
      sendJson(res, admitted.status, { ok: false, error: admitted.error })
      return
    }

    // 2. Strict Host, custom header, Fetch Metadata, and Same-Origin checks
    const originCheck = validateSameOriginAndHeaders(req, isWrite, expectedProtocol)
    if (!originCheck.ok) {
      sendJson(res, originCheck.status, { ok: false, error: originCheck.error })
      return
    }

    // 3. Peer-bound CSRF verification for all mutating endpoints
    if (isWrite) {
      const providedCsrf = singleHeaderValue(req.headers[GIT_WORKBENCH_CSRF_HEADER]) ?? undefined
      if (!options.csrf.verifyForPeer(admitted.peer, providedCsrf)) {
        sendJson(res, 403, { ok: false, error: 'invalid_csrf_token' })
        return
      }
    }

    const csrfToken = options.csrf.tokenForPeer(admitted.peer)
    if (!csrfToken) {
      sendJson(res, 401, { ok: false, error: 'peer_disposed' })
      return
    }
    const csrfHeaders = { [GIT_WORKBENCH_CSRF_HEADER]: csrfToken }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_url' })
      return
    }

    const pathname = parsedUrl.pathname
    if (!pathname.startsWith(API_PREFIX_PATH)) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }
    const subPath = pathname.slice(API_PREFIX_PATH.length) || '/'

    try {
      if (method === 'GET') {
        if (subPath === '/csrf') {
          sendJson(res, 200, { ok: true, csrfToken }, csrfHeaders)
          return
        }
        const rawCwd = parsedUrl.searchParams.get('cwd') ?? ''
        const trustedRoots = options.getTrustedRoots ? options.getTrustedRoots() : []
        const cwd = await options.service.assertTrustedCwd(rawCwd, trustedRoots)
        switch (subPath) {
          case '/inspect-fast': {
            const data = options.service.inspectHeadFast(cwd, trustedRoots)
            sendJson(res, 200, { ok: true, csrfToken, ...data }, csrfHeaders)
            return
          }
          case '/inspect': {
            const force = parsedUrl.searchParams.get('force') === '1' || parsedUrl.searchParams.get('force') === 'true'
            const data = await options.service.inspect(cwd, force ? { force: true } : undefined)
            sendJson(res, 200, { ok: true, csrfToken, ...data }, csrfHeaders)
            return
          }
          case '/status': {
            const data = await options.service.status(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/diff': {
            const file = parsedUrl.searchParams.get('file') ?? ''
            const staged = parsedUrl.searchParams.get('staged') === '1' || parsedUrl.searchParams.get('staged') === 'true'
            const data = await options.service.diff(cwd, file, { staged })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/branches': {
            const data = await options.service.listBranches(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/commits': {
            const baseBranch = parsedUrl.searchParams.get('base') || undefined
            const limitRaw = parsedUrl.searchParams.get('limit')
            const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
            const data = await options.service.listCommits(cwd, {
              ...(baseBranch ? { baseBranch } : {}),
              ...(limit && Number.isFinite(limit) ? { limit } : {}),
            })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/worktrees': {
            const data = await options.service.listWorktrees(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/pr': {
            const data = await options.service.getPrStatus(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          default:
            sendJson(res, 404, { ok: false, error: 'not_found' })
            return
        }
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes, bodyTimeoutMs)
        const trustedRoots = options.getTrustedRoots ? options.getTrustedRoots() : []

        if (subPath === '/resolve-heads') {
          if (!Array.isArray(body.cwds)) {
            throw new GitValidationError('INVALID_CWDS', 'cwds must be an array of directory paths', 400)
          }
          if (body.cwds.length > 100) {
            throw new GitValidationError('TOO_MANY_CWDS', 'cwds exceeds maximum batch size of 100', 400)
          }
          const uniqueCwds: string[] = []
          const seen = new Set<string>()
          for (const item of body.cwds) {
            if (typeof item !== 'string') continue
            const trimmed = item.trim()
            if (!trimmed || seen.has(trimmed)) continue
            seen.add(trimmed)
            uniqueCwds.push(trimmed)
          }
          const heads: Record<string, ReturnType<GitWorkbenchService['inspectHeadFast']>> = {}
          await Promise.all(
            uniqueCwds.map(async (candidate) => {
              try {
                const trustedCwd = await options.service.assertTrustedCwd(candidate, trustedRoots)
                heads[candidate] = options.service.inspectHeadFast(trustedCwd, trustedRoots)
              } catch {
                // Fail-closed: silently omit untrusted or inaccessible paths without leaking existence or Git metadata.
              }
            }),
          )
          sendJson(res, 200, { ok: true, csrfToken, heads }, csrfHeaders)
          return
        }

        const rawCwd = typeof body.cwd === 'string' ? body.cwd : ''
        const cwd = await options.service.assertTrustedCwd(rawCwd, trustedRoots)

        switch (subPath) {
          case '/stage': {
            const files = body.files === 'all'
              ? 'all'
              : (Array.isArray(body.files) ? (body.files as string[]) : [])
            const data = await options.service.stage(cwd, files)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/unstage': {
            const files = body.files === 'all'
              ? 'all'
              : (Array.isArray(body.files) ? (body.files as string[]) : [])
            const data = await options.service.unstage(cwd, files)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/discard': {
            const files = Array.isArray(body.files) ? (body.files as string[]) : []
            const data = await options.service.discard(cwd, files)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/commit': {
            const data = await options.service.commit(cwd, {
              message: typeof body.message === 'string' ? body.message : '',
              amend: Boolean(body.amend),
            })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/generate-commit-message': {
            const data = await options.service.generateCommitMessage(cwd, {
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            })
            sendJson(res, 200, data, csrfHeaders)
            return
          }
          case '/switch-branch': {
            const data = await options.service.switchBranch(cwd, typeof body.branch === 'string' ? body.branch : '')
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/create-worktree': {
            const data = await options.service.createWorktree(cwd, {
              branch: typeof body.branch === 'string' ? body.branch : '',
              baseBranch: typeof body.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch : undefined,
              ownerRef: typeof body.ownerRef === 'string' ? body.ownerRef : undefined,
            })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/merge-local': {
            const data = await options.service.mergeLocal(cwd, {
              sourceBranch: typeof body.sourceBranch === 'string' ? body.sourceBranch : '',
              targetBranch: typeof body.targetBranch === 'string' ? body.targetBranch : '',
              strategy: (typeof body.strategy === 'string' ? body.strategy : 'squash') as MergeStrategy,
              gateCmd: typeof body.gateCmd === 'string' ? body.gateCmd : undefined,
              cleanupAfterMerge: Boolean(body.cleanupAfterMerge),
              commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
            })
            sendJson(res, 200, data, csrfHeaders)
            return
          }
          case '/abort': {
            const data = await options.service.abortOperation(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/worktrees/prune': {
            const data = await options.service.pruneSafeWorktrees(cwd)
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/worktrees/remove': {
            const data = await options.service.removeWorktree(cwd, {
              worktreePath: typeof body.worktreePath === 'string' ? body.worktreePath : '',
              force: Boolean(body.force),
              deleteBranch: Boolean(body.deleteBranch),
            })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          case '/pr/create': {
            const data = await options.service.createPr(cwd, {
              title: typeof body.title === 'string' ? body.title : '',
              body: typeof body.body === 'string' ? body.body : '',
              baseBranch: typeof body.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch : undefined,
              draft: Boolean(body.draft),
            })
            sendJson(res, 200, { ok: true, ...data }, csrfHeaders)
            return
          }
          default:
            sendJson(res, 404, { ok: false, error: 'not_found' })
            return
        }
      }

      sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
    } catch (err) {
      if (err instanceof GitValidationError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message }, csrfHeaders)
        return
      }
      sendJson(
        res,
        500,
        { ok: false, code: 'INTERNAL_ERROR', error: err instanceof Error ? err.message : 'internal error' },
        csrfHeaders,
      )
    }
  }
}

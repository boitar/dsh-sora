/**
 * Fail-closed Owner-authenticated HTTP API for `@dsh-sora/dsh-workflow`.
 *
 * Route prefix: `/api/dsh-sora/workflow` (no trailing slash).
 * Security invariants (100% aligned with `@dsh-sora/dsh-git-workbench` &
 * `@dsh-sora/dsh-privacy-mask`):
 * - Synchronous real-time `connection.admit(req)` on every request:
 *   missing/unready/throwing -> 503, numeric rejection -> 401/403,
 *   non-owner -> 403, aborted peer -> 401.
 * - Custom header `X-DSH-Sora-Workflow: 1` required on every request.
 * - Strict `Host`, `Sec-Fetch-Site`, `Origin` (mandatory on writes) & `Referer`.
 * - Peer-bound in-memory CSRF token (`X-DSH-Sora-Workflow-CSRF`) verified with
 *   `timingSafeEqual` on all mutating (`POST`) routes.
 * - `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on all replies.
 * - Strict server-side `trustedRoots` realpath containment on every route that
 *   accepts `cwd` (external untrusted path -> `403 UNTRUSTED_CWD`).
 *
 * @module @dsh-sora/dsh-workflow/http
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, relative, resolve } from 'node:path'
import type { WorkflowEngine } from './engine.ts'
import {
  authorWorkflowWithLlm,
  type AgentDefaultModelLike,
  type ModelResolverContextLike,
  type WorkflowLlmServiceLike,
} from './nl-authoring.ts'
import {
  WORKFLOW_DSL_FORMAT,
  WorkflowError,
  type WorkflowDefinition,
  type WorkflowModelSelection,
} from './schema.ts'
import type { WorkflowStore } from './store.ts'
import { buildWorkflowSuggestionRecord } from './tools.ts'
import { validateWorkflowDefinition } from './validator.ts'
import { parseWorkflowFromYaml, serializeWorkflowToYaml } from './yaml.ts'

export const API_PREFIX_PATH = '/api/dsh-sora/workflow'
export const WORKFLOW_CUSTOM_HEADER = 'x-dsh-sora-workflow'
export const WORKFLOW_CSRF_HEADER = 'x-dsh-sora-workflow-csrf'
export const MAX_JSON_BODY_BYTES = 512 * 1024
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

export interface WorkflowHttpOptions {
  readonly store: WorkflowStore
  readonly engine: WorkflowEngine
  readonly csrf: WorkflowCsrfStore
  readonly getConnection: () => ConnectionServiceLike | undefined
  readonly getLlm?: () => WorkflowLlmServiceLike | undefined
  readonly getAgentDefaultModel?: () => AgentDefaultModelLike | undefined
  readonly getSessionModel?: ModelResolverContextLike['getSessionModel']
  readonly getTrustedRoots?: () => readonly string[]
  readonly onStateChange?: () => void
  readonly protocol?: 'http:' | 'https:'
  readonly maxBodyBytes?: number
  readonly bodyTimeoutMs?: number
}

export class WorkflowCsrfStore {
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

function isPathInsideRoot(targetReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, targetReal)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) return false
  return true
}

/**
 * Strictly verify that `rawCwd` is an existing directory inside at least one
 * server-declared trusted workspace root. Fail-closed `403 UNTRUSTED_CWD`
 * when `trustedRoots` is empty or `rawCwd` lies outside all roots.
 */
export function assertTrustedWorkflowCwd(rawCwd: string, trustedRoots: readonly string[]): string {
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0 || rawCwd.includes('\0')) {
    throw new WorkflowError('INVALID_CWD', '工作区路径 cwd 不能为空或包含非法字符。', 400)
  }
  const resolvedCandidate = resolve(rawCwd.trim())
  if (!existsSync(resolvedCandidate)) {
    throw new WorkflowError('UNTRUSTED_CWD', `工作区路径不存在或未授权：${rawCwd}`, 403)
  }
  let realCandidate: string
  try {
    realCandidate = realpathSync(resolvedCandidate)
    if (!statSync(realCandidate).isDirectory()) {
      throw new WorkflowError('INVALID_CWD', '工作区路径必须为有效目录。', 400)
    }
  } catch (err) {
    if (err instanceof WorkflowError) throw err
    throw new WorkflowError('UNTRUSTED_CWD', `无法校验工作区路径：${rawCwd}`, 403)
  }

  const realRoots: string[] = []
  for (const r of trustedRoots) {
    if (typeof r !== 'string' || !r.trim()) continue
    try {
      const abs = resolve(r.trim())
      if (existsSync(abs)) realRoots.push(realpathSync(abs))
    } catch { /* ignore invalid root */ }
  }

  if (realRoots.length === 0 || !realRoots.some((root) => isPathInsideRoot(realCandidate, root))) {
    throw new WorkflowError(
      'UNTRUSTED_CWD',
      `工作区目录未在受信任根路径授权范围内：${rawCwd}`,
      403,
    )
  }

  return realCandidate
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

  const customHdr = singleHeaderValue(req.headers[WORKFLOW_CUSTOM_HEADER])
  if (customHdr !== '1') {
    return { ok: false, status: 403, error: 'missing_workflow_header' }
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
    throw new WorkflowError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json', 415)
  }
  return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const timer = setTimeout(() => {
      if (!done) {
        done = true
        rejectPromise(new WorkflowError('BODY_TIMEOUT', 'request body read timed out', 408))
      }
    }, timeoutMs)

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        done = true
        clearTimeout(timer)
        rejectPromise(new WorkflowError('PAYLOAD_TOO_LARGE', 'request body exceeds maximum size', 413))
        return
      }
      chunks.push(buf)
    })
    req.on('error', () => {
      if (!done) {
        done = true
        clearTimeout(timer)
        rejectPromise(new WorkflowError('BODY_ERROR', 'failed to read request body', 400))
      }
    })
    req.on('end', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        rejectPromise(new WorkflowError('EMPTY_BODY', 'JSON request body is required', 400))
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new WorkflowError('INVALID_JSON', 'JSON body must be an object', 400))
          return
        }
        resolvePromise(parsed as Record<string, unknown>)
      } catch {
        rejectPromise(new WorkflowError('INVALID_JSON', 'invalid JSON payload', 400))
      }
    })
  })
}

function extractModelHint(body: Record<string, unknown>): Partial<WorkflowModelSelection> | undefined {
  const src =
    body.modelHint && typeof body.modelHint === 'object' && !Array.isArray(body.modelHint)
      ? (body.modelHint as Record<string, unknown>)
      : body
  const provider = typeof src.provider === 'string' && src.provider.trim() ? src.provider.trim() : undefined
  const model = typeof src.model === 'string' && src.model.trim() ? src.model.trim() : undefined
  const reasoningEffort =
    typeof src.reasoningEffort === 'string' && src.reasoningEffort.trim()
      ? src.reasoningEffort.trim()
      : undefined
  if (!provider || !model) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}

export function createWorkflowHttpHandler(
  options: WorkflowHttpOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const expectedProtocol = options.protocol ?? 'http:'
  const maxBodyBytes = options.maxBodyBytes ?? MAX_JSON_BODY_BYTES
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS
  const startingSuggestions = new Set<string>()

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

    // 3. Peer-bound CSRF verification on all writes
    if (isWrite) {
      const providedCsrf = singleHeaderValue(req.headers[WORKFLOW_CSRF_HEADER]) ?? undefined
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
    const csrfHeaders = { [WORKFLOW_CSRF_HEADER]: csrfToken }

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
    const getRoots = (): readonly string[] => (options.getTrustedRoots ? options.getTrustedRoots() : [])

    try {
      if (method === 'GET') {
        if (subPath === '/csrf') {
          sendJson(res, 200, { ok: true, csrfToken }, csrfHeaders)
          return
        }
        if (subPath === '/state') {
          const sessionId = parsedUrl.searchParams.get('sessionId') || undefined
          sendJson(
            res,
            200,
            {
              ok: true,
              csrfToken,
              templates: options.store.listTemplates(),
              runs: options.store.listRuns(),
              suggestions: options.store.listSuggestions(sessionId ? { sessionId } : undefined),
              settings: options.store.getSettings(),
              trayMetrics: options.engine.getTrayMetrics(),
            },
            csrfHeaders,
          )
          return
        }
        if (subPath === '/templates') {
          sendJson(res, 200, { ok: true, templates: options.store.listTemplates() }, csrfHeaders)
          return
        }
        if (subPath === '/runs') {
          const sourceSessionId = parsedUrl.searchParams.get('sessionId') || undefined
          sendJson(
            res,
            200,
            {
              ok: true,
              runs: options.store.listRuns(sourceSessionId ? { sourceSessionId } : undefined),
              trayMetrics: options.engine.getTrayMetrics(),
            },
            csrfHeaders,
          )
          return
        }
        if (subPath.startsWith('/runs/')) {
          const runId = decodeURIComponent(subPath.slice('/runs/'.length))
          const run = options.store.getRun(runId)
          if (!run) {
            sendJson(res, 404, { ok: false, code: 'RUN_NOT_FOUND', error: 'run not found' }, csrfHeaders)
            return
          }
          sendJson(res, 200, { ok: true, run }, csrfHeaders)
          return
        }
        if (subPath === '/suggestions') {
          const sessionId = parsedUrl.searchParams.get('sessionId') || undefined
          sendJson(
            res,
            200,
            { ok: true, suggestions: options.store.listSuggestions(sessionId ? { sessionId } : undefined) },
            csrfHeaders,
          )
          return
        }
        if (subPath === '/settings') {
          sendJson(res, 200, { ok: true, settings: options.store.getSettings() }, csrfHeaders)
          return
        }
        sendJson(res, 404, { ok: false, error: 'not_found' }, csrfHeaders)
        return
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes, bodyTimeoutMs)

        switch (subPath) {
          case '/templates/validate': {
            const validation = validateWorkflowDefinition(body.workflow ?? body)
            sendJson(
              res,
              200,
              {
                ok: validation.ok,
                issues: validation.issues,
                topoOrder: validation.topoOrder,
                ...(validation.normalized
                  ? { workflow: validation.normalized, yaml: serializeWorkflowToYaml(validation.normalized) }
                  : {}),
              },
              csrfHeaders,
            )
            return
          }
          case '/templates/save': {
            const rawDef = body.workflow ?? body
            const validation = validateWorkflowDefinition(rawDef)
            if (!validation.ok || !validation.normalized) {
              sendJson(
                res,
                400,
                { ok: false, code: 'INVALID_WORKFLOW', error: '工作流未通过 5 重校验', issues: validation.issues },
                csrfHeaders,
              )
              return
            }
            const saved = options.store.saveTemplate({ ...validation.normalized, builtin: false })
            options.onStateChange?.()
            sendJson(
              res,
              200,
              { ok: true, template: saved, yaml: serializeWorkflowToYaml(saved) },
              csrfHeaders,
            )
            return
          }
          case '/templates/delete': {
            const id = typeof body.id === 'string' ? body.id.trim() : ''
            if (!id) throw new WorkflowError('INVALID_ID', 'id 不能为空', 400)
            const deleted = options.store.deleteTemplate(id)
            if (deleted) options.onStateChange?.()
            sendJson(res, 200, { ok: true, deleted }, csrfHeaders)
            return
          }
          case '/templates/yaml-export': {
            const validation = validateWorkflowDefinition(body.workflow ?? body)
            if (!validation.ok || !validation.normalized) {
              sendJson(
                res,
                400,
                { ok: false, code: 'INVALID_WORKFLOW', error: '工作流未通过 5 重校验', issues: validation.issues },
                csrfHeaders,
              )
              return
            }
            sendJson(
              res,
              200,
              { ok: true, yaml: serializeWorkflowToYaml(validation.normalized), workflow: validation.normalized },
              csrfHeaders,
            )
            return
          }
          case '/templates/yaml-import': {
            const text = typeof body.yaml === 'string' ? body.yaml : ''
            const { validation } = parseWorkflowFromYaml(text)
            if (!validation.ok || !validation.normalized) {
              sendJson(
                res,
                400,
                { ok: false, code: 'INVALID_WORKFLOW', error: 'YAML 未通过 5 重校验', issues: validation.issues },
                csrfHeaders,
              )
              return
            }
            sendJson(
              res,
              200,
              { ok: true, workflow: validation.normalized, yaml: serializeWorkflowToYaml(validation.normalized) },
              csrfHeaders,
            )
            return
          }
          case '/ai-author': {
            const mode = body.mode === 'patch' ? 'patch' : 'generate'
            const instruction = typeof body.instruction === 'string' ? body.instruction : ''
            const currentDefinition =
              body.currentDefinition && typeof body.currentDefinition === 'object'
                ? (body.currentDefinition as WorkflowDefinition)
                : undefined
            const result = await authorWorkflowWithLlm(options.getLlm?.(), {
              mode,
              instruction,
              currentDefinition,
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
              provider: typeof body.provider === 'string' ? body.provider : undefined,
              model: typeof body.model === 'string' ? body.model : undefined,
              modelContext: {
                getAgentDefaultModel: options.getAgentDefaultModel,
                getSessionModel: options.getSessionModel,
              },
            })
            sendJson(res, result.ok ? 200 : 422, result, csrfHeaders)
            return
          }
          case '/runs/start': {
            const rawCwd = typeof body.cwd === 'string' ? body.cwd : ''
            const trustedCwd = assertTrustedWorkflowCwd(rawCwd, getRoots())
            const modelHint = extractModelHint(body)
            const run = await options.engine.startRun({
              workflowId: typeof body.workflowId === 'string' ? body.workflowId : undefined,
              definition:
                body.definition && typeof body.definition === 'object'
                  ? (body.definition as WorkflowDefinition)
                  : undefined,
              task: typeof body.task === 'string' ? body.task : '',
              cwd: trustedCwd,
              baseBranch: typeof body.baseBranch === 'string' && body.baseBranch.trim() ? body.baseBranch.trim() : undefined,
              sourceSessionId: typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined,
              ...(modelHint ? { modelHint } : {}),
            })
            sendJson(res, 200, { ok: true, run, trayMetrics: options.engine.getTrayMetrics() }, csrfHeaders)
            return
          }
          case '/runs/resume': {
            const runId = typeof body.runId === 'string' ? body.runId.trim() : ''
            const existing = options.store.getRun(runId)
            if (!existing) throw new WorkflowError('RUN_NOT_FOUND', `Workflow run '${runId}' not found.`, 404)
            // Re-verify persisted cwd against current trustedRoots before resuming!
            assertTrustedWorkflowCwd(existing.cwd, getRoots())
            const run = await options.engine.resumeRun(runId)
            sendJson(res, 200, { ok: true, run, trayMetrics: options.engine.getTrayMetrics() }, csrfHeaders)
            return
          }
          case '/runs/abort': {
            const runId = typeof body.runId === 'string' ? body.runId.trim() : ''
            const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
            const run = await options.engine.abortRun(runId, reason)
            sendJson(res, 200, { ok: true, run, trayMetrics: options.engine.getTrayMetrics() }, csrfHeaders)
            return
          }
          case '/runs/approve': {
            const runId = typeof body.runId === 'string' ? body.runId.trim() : ''
            const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
            const decision =
              body.decision === 'approve' || body.decision === 'send_back' || body.decision === 'abort'
                ? body.decision
                : null
            if (!decision) {
              throw new WorkflowError('INVALID_DECISION', 'decision must be approve, send_back, or abort.', 400)
            }
            const run = await options.engine.resolveApproval(runId, approvalId, {
              decision,
              feedback: typeof body.feedback === 'string' ? body.feedback : undefined,
              targetStepId: typeof body.targetStepId === 'string' ? body.targetStepId : undefined,
            })
            sendJson(res, 200, { ok: true, run, trayMetrics: options.engine.getTrayMetrics() }, csrfHeaders)
            return
          }
          case '/runs/send-back': {
            const runId = typeof body.runId === 'string' ? body.runId.trim() : ''
            const fromStepId = typeof body.fromStepId === 'string' ? body.fromStepId.trim() : ''
            const toStepId = typeof body.toStepId === 'string' ? body.toStepId.trim() : ''
            const feedback = typeof body.feedback === 'string' ? body.feedback : ''
            const run = await options.engine.triggerSendBack(runId, fromStepId, toStepId, feedback)
            sendJson(res, 200, { ok: true, run, trayMetrics: options.engine.getTrayMetrics() }, csrfHeaders)
            return
          }
          case '/suggestions/create': {
            const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default'
            const rawDef = body.workflow
              ? { ...(body.workflow as Record<string, unknown>), format: (body.workflow as Record<string, unknown>).format ?? WORKFLOW_DSL_FORMAT }
              : typeof body.workflowId === 'string'
                ? options.store.getTemplate(body.workflowId.trim())
                : undefined
            const validation = validateWorkflowDefinition(rawDef)
            if (!validation.ok || !validation.normalized) {
              sendJson(
                res,
                400,
                { ok: false, code: 'INVALID_WORKFLOW', error: '建议工作流未通过 5 重校验', issues: validation.issues },
                csrfHeaders,
              )
              return
            }
            options.store.revokePendingSuggestionsForSession(sessionId)
            const sug = buildWorkflowSuggestionRecord({
              sessionId,
              title: typeof body.title === 'string' ? body.title : validation.normalized.name,
              rationale: typeof body.rationale === 'string' ? body.rationale : '',
              task: typeof body.task === 'string' ? body.task : '',
              definition: validation.normalized,
              keep: Boolean(body.keep),
            })
            options.store.saveSuggestion(sug)
            options.onStateChange?.()
            sendJson(res, 200, { ok: true, suggestion: sug }, csrfHeaders)
            return
          }
          case '/suggestions/start': {
            const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId.trim() : ''
            const sug = options.store.getSuggestion(suggestionId)
            if (!sug) throw new WorkflowError('SUGGESTION_NOT_FOUND', `Suggestion '${suggestionId}' not found.`, 404)
            // Preserve terminal states (`revoked`, `started`, `saved`) untouched and reject with 409 immediately
            if (sug.status !== 'pending' && sug.status !== 'starting') {
              throw new WorkflowError('SUGGESTION_NOT_PENDING', '该建议卡已处于终态，不能重复启动。', 409)
            }
            // Idempotent dedup guard ONLY for non-terminal (`pending` / `starting`) suggestions:
            // if a run linked to this suggestionId was already persisted before a crash, converge to 'started' + 409.
            const existingLinkedRun = options.store.listRuns().find((r) => r.suggestionId === suggestionId)
            if (existingLinkedRun) {
              options.store.saveSuggestion({
                ...sug,
                status: 'started',
                runId: existingLinkedRun.id,
                updatedAt: new Date().toISOString(),
              })
              throw new WorkflowError('SUGGESTION_NOT_PENDING', '该建议卡已启动运行，不能重复发起。', 409)
            }
            if (startingSuggestions.has(suggestionId) || sug.status !== 'pending') {
              throw new WorkflowError('SUGGESTION_NOT_PENDING', '该建议卡正在启动或已处理。', 409)
            }
            // Synchronous atomic claim BEFORE any await to prevent concurrent duplicate launches (TOCTOU)
            startingSuggestions.add(suggestionId)
            options.store.saveSuggestion({
              ...sug,
              status: 'starting',
              updatedAt: new Date().toISOString(),
            })
            try {
              const rawCwd = typeof body.cwd === 'string' ? body.cwd : ''
              const trustedCwd = assertTrustedWorkflowCwd(rawCwd, getRoots())
              const modelHint = extractModelHint(body)
              const run = await options.engine.startRun({
                definition: sug.definition,
                task: typeof body.task === 'string' && body.task.trim() ? body.task.trim() : sug.task,
                cwd: trustedCwd,
                sourceSessionId: sug.sessionId,
                suggestionId: sug.id,
                ...(modelHint ? { modelHint } : {}),
              })
              const updatedSug = options.store.saveSuggestion({
                ...sug,
                status: 'started',
                runId: run.id,
                updatedAt: new Date().toISOString(),
              })
              sendJson(
                res,
                200,
                { ok: true, suggestion: updatedSug, run, trayMetrics: options.engine.getTrayMetrics() },
                csrfHeaders,
              )
              return
            } catch (err) {
              // Only roll back to 'pending' when no run with this suggestionId was persisted;
              // otherwise converge to 'started' + runId so retries never duplicate the run.
              const latest = options.store.getSuggestion(suggestionId)
              if (latest && latest.status === 'starting') {
                const persistedRun = options.store.listRuns().find((r) => r.suggestionId === suggestionId)
                if (persistedRun) {
                  options.store.saveSuggestion({
                    ...latest,
                    status: 'started',
                    runId: persistedRun.id,
                    updatedAt: new Date().toISOString(),
                  })
                } else {
                  options.store.saveSuggestion({
                    ...latest,
                    status: 'pending',
                    updatedAt: new Date().toISOString(),
                  })
                }
              }
              throw err
            } finally {
              startingSuggestions.delete(suggestionId)
            }
          }
          case '/suggestions/save': {
            const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId.trim() : ''
            const sug = options.store.getSuggestion(suggestionId)
            if (!sug) throw new WorkflowError('SUGGESTION_NOT_FOUND', `Suggestion '${suggestionId}' not found.`, 404)
            const template = options.store.saveTemplate({ ...sug.definition, builtin: false })
            options.onStateChange?.()
            sendJson(res, 200, { ok: true, template, suggestion: sug }, csrfHeaders)
            return
          }
          case '/suggestions/revoke': {
            const suggestionId = typeof body.suggestionId === 'string' ? body.suggestionId.trim() : ''
            const sug = options.store.getSuggestion(suggestionId)
            if (!sug) throw new WorkflowError('SUGGESTION_NOT_FOUND', `Suggestion '${suggestionId}' not found.`, 404)
            // Strictly allow revoking ONLY `pending` suggestions that are not concurrently starting;
            // reject `starting` and all terminal states (`started` / `revoked` / `saved`) with 409 Conflict!
            if (sug.status !== 'pending' || startingSuggestions.has(suggestionId)) {
              throw new WorkflowError(
                'SUGGESTION_NOT_PENDING',
                '该工作流建议卡正在启动或已处于终态，不能撤回。',
                409,
              )
            }
            const updated = options.store.saveSuggestion({
              ...sug,
              status: 'revoked',
              updatedAt: new Date().toISOString(),
            })
            options.onStateChange?.()
            sendJson(res, 200, { ok: true, suggestion: updated }, csrfHeaders)
            return
          }
          case '/settings': {
            const settings = options.store.updateSettings({
              ...(typeof body.autoSuggestInChat === 'boolean'
                ? { autoSuggestInChat: body.autoSuggestInChat }
                : {}),
            })
            options.onStateChange?.()
            sendJson(res, 200, { ok: true, settings }, csrfHeaders)
            return
          }
          default: {
            // Also support RESTful `POST /suggestions/:id/revoke` with identical 409 state guard
            const revokeMatch = /^\/suggestions\/([^/]+)\/revoke$/.exec(subPath)
            if (revokeMatch) {
              const suggestionId = decodeURIComponent(revokeMatch[1]!).trim()
              const sug = options.store.getSuggestion(suggestionId)
              if (!sug) throw new WorkflowError('SUGGESTION_NOT_FOUND', `Suggestion '${suggestionId}' not found.`, 404)
              if (sug.status !== 'pending' || startingSuggestions.has(suggestionId)) {
                throw new WorkflowError(
                  'SUGGESTION_NOT_PENDING',
                  '该工作流建议卡正在启动或已处于终态，不能撤回。',
                  409,
                )
              }
              const updated = options.store.saveSuggestion({
                ...sug,
                status: 'revoked',
                updatedAt: new Date().toISOString(),
              })
              options.onStateChange?.()
              sendJson(res, 200, { ok: true, suggestion: updated }, csrfHeaders)
              return
            }
            sendJson(res, 404, { ok: false, error: 'not_found' }, csrfHeaders)
            return
          }
        }
      }

      if (method === 'PATCH') {
        const body = await readJsonBody(req, maxBodyBytes, bodyTimeoutMs)
        if (subPath.startsWith('/suggestions/')) {
          const suggestionId = decodeURIComponent(subPath.slice('/suggestions/'.length)).trim()
          if (!suggestionId) {
            throw new WorkflowError('SUGGESTION_NOT_FOUND', 'suggestion id is required.', 400)
          }
          const existing = options.store.getSuggestion(suggestionId)
          if (!existing) {
            throw new WorkflowError('SUGGESTION_NOT_FOUND', `Suggestion '${suggestionId}' not found.`, 404)
          }
          // Strictly forbid mutating terminal or in-flight suggestions (`started` / `revoked` / `saved` / `starting`)
          if (existing.status !== 'pending' || startingSuggestions.has(suggestionId)) {
            throw new WorkflowError(
              'SUGGESTION_NOT_PENDING',
              '该工作流建议卡已启动或已作废，禁止回写修改。',
              409,
            )
          }
          // Optimistic concurrency guard: require matching `expectedUpdatedAt` (or `version`)
          const expectedUpdatedAt =
            typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt.trim()
              ? body.expectedUpdatedAt.trim()
              : typeof body.version === 'string' && body.version.trim()
                ? body.version.trim()
                : ''
          if (!expectedUpdatedAt) {
            throw new WorkflowError(
              'MISSING_EXPECTED_VERSION',
              '缺少乐观并发版本字段 expectedUpdatedAt，请刷新建议卡后重试。',
              400,
            )
          }
          if (expectedUpdatedAt !== existing.updatedAt) {
            throw new WorkflowError(
              'SUGGESTION_VERSION_CONFLICT',
              '该工作流建议卡已被更新，请刷新最新内容后再保存，避免覆盖较新修改。',
              409,
              { currentUpdatedAt: existing.updatedAt },
            )
          }

          const rawCandidate =
            body.definition && typeof body.definition === 'object'
              ? (body.definition as Record<string, unknown>)
              : body.workflow && typeof body.workflow === 'object'
                ? (body.workflow as Record<string, unknown>)
                : existing.definition
          const validation = validateWorkflowDefinition({
            ...(rawCandidate as Record<string, unknown>),
            format: (rawCandidate as Record<string, unknown>).format ?? WORKFLOW_DSL_FORMAT,
          })
          if (!validation.ok || !validation.normalized) {
            sendJson(
              res,
              400,
              {
                ok: false,
                code: 'INVALID_WORKFLOW',
                error: '修改后的工作流未通过 5 重确定性校验',
                issues: validation.issues,
              },
              csrfHeaders,
            )
            return
          }

          const def = validation.normalized
          const now = new Date().toISOString()
          const sendBackLimits = def.edges
            .filter((e) => e.kind === 'send-back' && typeof e.limit === 'number')
            .map((e) => e.limit as number)
          const nextTitle =
            typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : def.name || existing.title
          const nextRationale =
            typeof body.rationale === 'string' ? body.rationale.trim() : existing.rationale
          const nextTask = typeof body.task === 'string' ? body.task.trim() : existing.task

          const updated = options.store.saveSuggestion({
            ...existing,
            title: nextTitle,
            rationale: nextRationale || existing.rationale,
            task: nextTask,
            definition: def,
            yaml: serializeWorkflowToYaml(def),
            guardrails: {
              parallel: def.limits.parallel,
              maxSendBack: sendBackLimits.length > 0 ? Math.max(...sendBackLimits) : def.limits.sendBack,
              maxRounds: def.limits.maxRounds,
              worktreeNodes: def.nodes.filter((n) => n.worktree === true).map((n) => n.label),
              gateNodes: def.nodes.filter((n) => n.kind === 'gate').map((n) => n.label),
            },
            trace: [
              ...existing.trace.slice(-9),
              {
                step: '画布微调回写',
                ok: true,
                detail: `已更新（${def.nodes.length} 节点 / ${def.edges.length} 连线，5 重校验通过）`,
              },
            ],
            updatedAt: now,
          })
          options.onStateChange?.()
          sendJson(res, 200, { ok: true, suggestion: updated }, csrfHeaders)
          return
        }
        sendJson(res, 404, { ok: false, error: 'not_found' }, csrfHeaders)
        return
      }

      sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, csrfHeaders)
    } catch (err) {
      if (err instanceof WorkflowError) {
        sendJson(
          res,
          err.status,
          { ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) },
          csrfHeaders,
        )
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

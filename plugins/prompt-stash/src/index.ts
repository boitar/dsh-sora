/**
 * Cordis Host plugin entrypoint for `@dsh-sora/dsh-prompt-stash`.
 *
 * Exposes strictly fail-closed, owner-authenticated HTTP routes under
 * `/api/dsh-sora/prompt-stash` using DSH v0.2.2-rc.5 single-argument
 * `webServer.register({ kind: 'prefix', path, handler })`:
 * - `GET    /api/dsh-sora/prompt-stash/items`
 * - `POST   /api/dsh-sora/prompt-stash/items`
 * - `PATCH  /api/dsh-sora/prompt-stash/items/:id`
 * - `DELETE /api/dsh-sora/prompt-stash/items/:id`
 * - `PUT    /api/dsh-sora/prompt-stash/blobs`
 * - `GET    /api/dsh-sora/prompt-stash/blobs/:sha256`
 *
 * @module @dsh-sora/dsh-prompt-stash
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  isValidSha256,
  MAX_BLOB_BYTES,
  PromptStashError,
  PromptStashStore,
  resolveBlobResponsePolicy,
} from './store.ts'

export * from './store.ts'
export * from './rootfs-client.ts'

export const name = 'dsh-sora-prompt-stash'
export const API_PREFIX_PATH = '/api/dsh-sora/prompt-stash'
export const API_ITEMS_PATH = `${API_PREFIX_PATH}/items`
export const API_BLOBS_PATH = `${API_PREFIX_PATH}/blobs`

export const MAX_JSON_BODY_BYTES = 1024 * 1024 // 1 MiB
export const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000

export interface PromptStashPluginConfig {
  readonly dshHome?: string
  readonly bodyReadTimeoutMs?: number
  readonly rootfsHelperBin?: string
  readonly requireRootfsHelper?: boolean
}

export interface ConnectionAdmissionResult {
  readonly rejection?: 401 | 403 | number
  readonly peer?: {
    readonly principal?: {
      readonly kind?: string
    }
  }
}

export interface ConnectionServiceLike {
  admit?(req: IncomingMessage): ConnectionAdmissionResult
}

export type HostHttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

export interface WebServerLike {
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    readonly handler: HostHttpHandler
  }): () => void
}

export interface PromptStashHostContext {
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly reflect?: {
    get?(serviceName: string): unknown
  }
  readonly inject?: (deps: readonly string[], callback: (child: PromptStashHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: () => void) => unknown
}

function resolveDshHome(config: PromptStashPluginConfig): string {
  if (typeof config.dshHome === 'string' && config.dshHome.trim()) {
    return resolve(config.dshHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

function resolveConnection(
  wsCtx: PromptStashHostContext,
  rootCtx: PromptStashHostContext,
): ConnectionServiceLike | undefined {
  try {
    if (typeof wsCtx.reflect?.get === 'function') {
      const fromChild = wsCtx.reflect.get('connection') as ConnectionServiceLike | undefined
      if (fromChild) return fromChild
    }
    if (typeof rootCtx.reflect?.get === 'function') {
      const fromRoot = rootCtx.reflect.get('connection') as ConnectionServiceLike | undefined
      if (fromRoot) return fromRoot
    }
    if (!wsCtx.reflect && !rootCtx.reflect) {
      return wsCtx.connection ?? rootCtx.connection
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Strictly fail-closed owner authentication guard aligned with DSH v0.2.2-rc.5:
 * - Missing `connection`, missing `admit()`, or thrown error -> `503`
 * - `{ rejection: 401 | 403 }` -> `401` / `403`
 * - Non-owner principal -> `403`
 */
export function enforcePromptStashOwnerAdmission(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { status: 503, error: 'Authentication service unavailable' }
  }
  if (!admission || typeof admission !== 'object') {
    return { status: 403, error: 'Forbidden' }
  }
  if ('rejection' in admission && typeof admission.rejection === 'number') {
    return {
      status: admission.rejection,
      error: admission.rejection === 401 ? 'Unauthorized' : 'Forbidden',
    }
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return { status: 403, error: 'Owner privilege required' }
  }
  return null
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

type ReadBoundedBufferResult =
  | { readonly ok: true; readonly buffer: Buffer }
  | {
      readonly ok: false
      readonly status: 400 | 408 | 413
      readonly error: string
      readonly closeConnection?: boolean
    }

export async function readBoundedBuffer(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<ReadBoundedBufferResult> {
  const declaredLen = req.headers['content-length']
  if (declaredLen !== undefined) {
    const rawLen = Array.isArray(declaredLen) ? declaredLen[0] : declaredLen
    const parsed = Number(rawLen)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      req.pause()
      return {
        ok: false,
        status: 413,
        error: `Payload exceeds maximum of ${maxBytes} bytes`,
        closeConnection: true,
      }
    }
  }

  return new Promise((resolvePromise) => {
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

    const finish = (result: ReadBoundedBufferResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(result)
    }

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        chunks.length = 0
        req.pause()
        finish({
          ok: false,
          status: 413,
          error: `Payload exceeds maximum of ${maxBytes} bytes`,
          closeConnection: true,
        })
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      finish({ ok: true, buffer: Buffer.concat(chunks, total) })
    }

    const onError = (): void => {
      finish({ ok: false, status: 400, error: 'Failed to read request body', closeConnection: true })
    }

    const onAborted = (): void => {
      finish({ ok: false, status: 400, error: 'Request aborted', closeConnection: true })
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        chunks.length = 0
        req.pause()
        finish({
          ok: false,
          status: 408,
          error: `Request body timed out after ${timeoutMs}ms`,
          closeConnection: true,
        })
      }, timeoutMs)
      timer.unref?.()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

async function readBoundedJson(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 408 | 413; readonly error: string; readonly closeConnection?: boolean }
> {
  const res = await readBoundedBuffer(req, maxBytes, timeoutMs)
  if (!res.ok) return res
  const text = res.buffer.toString('utf8').trim()
  if (!text) return { ok: false, status: 400, error: 'Empty JSON body' }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'JSON body must be an object' }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' }
  }
}

export interface PromptStashHandlerOptions {
  readonly maxJsonBodyBytes?: number
  readonly maxBlobBytes?: number
  readonly bodyReadTimeoutMs?: number
}

export function createPromptStashHandler(
  store: PromptStashStore,
  getConnection: () => ConnectionServiceLike | undefined,
  options: PromptStashHandlerOptions = {},
): HostHttpHandler {
  const maxJsonBytes = options.maxJsonBodyBytes ?? MAX_JSON_BODY_BYTES
  const maxBlobBytes = options.maxBlobBytes ?? MAX_BLOB_BYTES
  const timeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denied = enforcePromptStashOwnerAdmission(getConnection(), req)
      if (denied) {
        sendJson(res, denied.status, { ok: false, error: denied.error })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname

      // GET /api/dsh-sora/prompt-stash/items
      if (pathname === API_ITEMS_PATH) {
        if (method === 'GET') {
          const items = await store.listItems()
          sendJson(res, 200, { ok: true, items })
          return
        }
        if (method === 'POST') {
          const parsed = await readBoundedJson(req, maxJsonBytes, timeoutMs)
          if (!parsed.ok) {
            if (parsed.closeConnection) sendJsonAndClose(req, res, parsed.status, { ok: false, error: parsed.error })
            else sendJson(res, parsed.status, { ok: false, error: parsed.error })
            return
          }
          const item = await store.createItem({
            title: typeof parsed.value.title === 'string' ? parsed.value.title : undefined,
            text: typeof parsed.value.text === 'string' ? parsed.value.text : undefined,
            draftSnapshot: parsed.value.draftSnapshot,
            attachments: parsed.value.attachments,
          })
          sendJson(res, 201, { ok: true, item })
          return
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'GET, POST' })
        return
      }

      // PATCH / DELETE /api/dsh-sora/prompt-stash/items/:id
      if (pathname.startsWith(`${API_ITEMS_PATH}/`)) {
        const rawId = pathname.slice(API_ITEMS_PATH.length + 1)
        if (!rawId || rawId.includes('/')) {
          sendJson(res, 400, { ok: false, error: 'Invalid item id' })
          return
        }
        let itemId: string
        try {
          itemId = decodeURIComponent(rawId)
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed item id' })
          return
        }

        if (method === 'PATCH') {
          const parsed = await readBoundedJson(req, maxJsonBytes, timeoutMs)
          if (!parsed.ok) {
            if (parsed.closeConnection) sendJsonAndClose(req, res, parsed.status, { ok: false, error: parsed.error })
            else sendJson(res, parsed.status, { ok: false, error: parsed.error })
            return
          }
          const item = await store.updateItem(itemId, {
            title: typeof parsed.value.title === 'string' ? parsed.value.title : undefined,
            text: typeof parsed.value.text === 'string' ? parsed.value.text : undefined,
            draftSnapshot: 'draftSnapshot' in parsed.value ? parsed.value.draftSnapshot : undefined,
            attachments: 'attachments' in parsed.value ? parsed.value.attachments : undefined,
          })
          sendJson(res, 200, { ok: true, item })
          return
        }

        if (method === 'DELETE') {
          const deleted = await store.deleteItem(itemId)
          sendJson(res, 200, { ok: true, ...deleted })
          return
        }

        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'PATCH, DELETE' })
        return
      }

      // PUT /api/dsh-sora/prompt-stash/blobs
      if (pathname === API_BLOBS_PATH) {
        if (method !== 'PUT') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'PUT' })
          return
        }
        const readRes = await readBoundedBuffer(req, maxBlobBytes, timeoutMs)
        if (!readRes.ok) {
          if (readRes.closeConnection) sendJsonAndClose(req, res, readRes.status, { ok: false, error: readRes.error })
          else sendJson(res, readRes.status, { ok: false, error: readRes.error })
          return
        }
        const stored = await store.putBlob(readRes.buffer)
        sendJson(res, 200, { ok: true, sha256: stored.sha256, size: stored.size })
        return
      }

      // GET /api/dsh-sora/prompt-stash/blobs/:sha256
      if (pathname.startsWith(`${API_BLOBS_PATH}/`)) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { allow: 'GET, HEAD' })
          return
        }
        const sha256 = pathname.slice(API_BLOBS_PATH.length + 1)
        if (!isValidSha256(sha256)) {
          sendJson(res, 400, { ok: false, error: 'Invalid blob sha256' })
          return
        }
        const blob = await store.getBlob(sha256)
        if (!blob) {
          sendJson(res, 404, { ok: false, error: 'Blob not found' })
          return
        }
        const policy = resolveBlobResponsePolicy(blob.mimeType)
        const headers: Record<string, string> = {
          'content-type': policy.contentType,
          'content-length': String(blob.data.byteLength),
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'cache-control': 'private, max-age=31536000, immutable',
        }
        if (policy.attachment) {
          headers['content-disposition'] = 'attachment'
        }
        res.writeHead(200, headers)
        if (method === 'HEAD') {
          res.end()
        } else {
          res.end(blob.data)
        }
        return
      }

      sendJson(res, 404, { ok: false, error: `Unknown prompt-stash endpoint: ${pathname}` })
    } catch (err) {
      if (err instanceof PromptStashError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message })
        return
      }
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export function apply(
  ctx: PromptStashHostContext,
  config: PromptStashPluginConfig = {},
): { readonly store: PromptStashStore } {
  const dshHome = resolveDshHome(config)
  const store = new PromptStashStore(dshHome, {
    rootfsHelperBin: config.rootfsHelperBin,
    requireRootfsHelper: config.requireRootfsHelper,
  })

  const disposeStore = (): void => {
    void store.close()
  }
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', disposeStore)
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeStore, 'dsh-sora-prompt-stash:rootfs-helper-cleanup')
  }

  const mountWebServer = (wsCtx: PromptStashHostContext): void => {
    const webServer =
      (typeof wsCtx.reflect?.get === 'function'
        ? (wsCtx.reflect.get('webServer') as WebServerLike | undefined)
        : undefined) ?? wsCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return

    const handler = createPromptStashHandler(
      store,
      () => resolveConnection(wsCtx, ctx),
      { bodyReadTimeoutMs: config.bodyReadTimeoutMs },
    )
    const registerRoute = () =>
      webServer.register({
        kind: 'prefix',
        path: API_PREFIX_PATH,
        handler,
      })

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoute, 'dsh-sora-prompt-stash:http-routes')
    } else {
      registerRoute()
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (child) => {
      mountWebServer(child)
    })
  } else {
    mountWebServer(ctx)
  }

  return { store }
}

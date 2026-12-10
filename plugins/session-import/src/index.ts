/**
 * Cordis host plugin entrypoint for `@dsh-mygo/dsh-session-import`.
 *
 * Exposes loopback HTTP endpoints for the settings panel UI and integrates with
 * DSH's `ctx.sessionPersistence` / `attachSession` when mounted inside a live host.
 * @module @dsh-mygo/dsh-session-import
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionImportEngine } from './core/engine.ts'
import { DEFAULT_MAX_FILE_BYTES } from './core/security.ts'
import type { HostSessionPersistence, ImportSourceId } from './core/types.ts'

export * from './core/types.ts'
export * from './core/security.ts'
export * from './core/dedup.ts'
export * from './core/v4-writer.ts'
export * from './core/engine.ts'
export * from './providers/index.ts'

export const name = 'dsh-mygo-session-import'

export interface SessionImportPluginConfig {
  readonly compression?: 'zstd' | 'none'
  readonly maxFileBytes?: number
  readonly dshHome?: string
}

export interface CordisHostContext {
  readonly sessionPersistence?: HostSessionPersistence
  readonly sessions?: {
    attachSession?: (sessionId: string, metadata?: Readonly<Record<string, unknown>>) => Promise<void>
  }
  readonly web?: {
    registerRoute?: (
      method: string,
      path: string,
      handler: (req: { body?: unknown; query?: Record<string, string> }) => Promise<{ status?: number; body: unknown }>,
    ) => (() => void) | void
  }
  readonly on?: (event: string, listener: () => void) => void
}

export const API_SCAN_PATH = '/api/dsh-mygo/session-import/scan'
export const API_IMPORT_PATH = '/api/dsh-mygo/session-import/import'

export function apply(ctx: CordisHostContext, config: SessionImportPluginConfig = {}): () => void {
  const engine = new SessionImportEngine()
  const dshHome = config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const compression = config.compression ?? 'zstd'
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES

  const hostPersistence: HostSessionPersistence | undefined =
    ctx.sessionPersistence || ctx.sessions?.attachSession
      ? {
          createSession: ctx.sessionPersistence?.createSession?.bind(ctx.sessionPersistence),
          appendEvents: ctx.sessionPersistence?.appendEvents?.bind(ctx.sessionPersistence),
          hasSession: ctx.sessionPersistence?.hasSession?.bind(ctx.sessionPersistence),
          attachSession:
            ctx.sessionPersistence?.attachSession?.bind(ctx.sessionPersistence)
            ?? ctx.sessions?.attachSession?.bind(ctx.sessions),
        }
      : undefined

  const disposers: Array<() => void> = []

  if (ctx.web?.registerRoute) {
    const d1 = ctx.web.registerRoute('POST', API_SCAN_PATH, async (req) => {
      const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {}
      const sources = Array.isArray(body.sources)
        ? body.sources.filter((s): s is ImportSourceId => typeof s === 'string')
        : undefined
      const customDir = typeof body.customDir === 'string' && body.customDir.trim().length > 0
        ? body.customDir.trim()
        : undefined
      const result = await engine.scan({
        dshHome,
        maxFileBytes,
        ...(sources ? { sources } : {}),
        ...(customDir ? { customDir } : {}),
      })
      return { status: 200, body: { ok: true, ...result } }
    })
    if (typeof d1 === 'function') disposers.push(d1)

    const d2 = ctx.web.registerRoute('POST', API_IMPORT_PATH, async (req) => {
      const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {}
      const keys = Array.isArray(body.keys)
        ? body.keys.filter((k): k is string => typeof k === 'string')
        : undefined
      const result = await engine.importSessions({
        dshHome,
        compression,
        ...(keys ? { keys } : {}),
        ...(hostPersistence ? { hostPersistence } : {}),
      })
      return { status: 200, body: { ok: true, ...result } }
    })
    if (typeof d2 === 'function') disposers.push(d2)
  }

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}

/**
 * Persistent multiplexed stdio JSON-lines client for `dsh-sora --internal-turbo-helper`.
 *
 * Features:
 * - Concurrent in-flight request multiplexing by request `id`
 * - O(N) `Buffer[]` bounded frame reader (16 MiB cap)
 * - `AbortSignal` forwarding via out-of-band `{ op: 'cancel', payload: { targetId } }`
 * - Bounded auto-restart with cooldown to prevent crash-loop storms
 * - Deterministic `close()` tearing down helper child cleanly on `ctx.on('dispose')`
 *
 * @module @dsh-sora/dsh-turbo-mode/engine/client
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

export const MAX_TURBO_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_TURBO_REQUEST_TIMEOUT_MS = 60_000
const MAX_RESTARTS_IN_WINDOW = 3
const RESTART_WINDOW_MS = 30_000
const CRASH_COOLDOWN_MS = 15_000

export interface TurboCacheStats {
  readonly enabled: boolean
  readonly maxBytes: number
  readonly bytes: number
  readonly entries: number
  readonly hits: number
  readonly misses: number
}

export interface TurboPingData {
  readonly pong: boolean
  readonly version: string
  readonly platform: string
  readonly arch: string
  readonly numCpu: number
  readonly defaultWorkers: number
  readonly maxWorkers: number
  readonly cache: TurboCacheStats
}

export interface TurboHelperStatusSnapshot {
  readonly configured: boolean
  readonly helperBin: string | null
  readonly online: boolean
  readonly pid: number | null
  readonly latencyMs: number | null
  readonly version: string | null
  readonly platform: string | null
  readonly arch: string | null
  readonly numCpu: number | null
  readonly defaultWorkers: number | null
  readonly cache: TurboCacheStats | null
  readonly lastError: string | null
  readonly restartsInWindow: number
}

interface HelperResponseFrame {
  readonly id?: string
  readonly ok: boolean
  readonly data?: unknown
  readonly error?: {
    readonly code?: string
    readonly message?: string
  }
}

export class TurboHelperError extends Error {
  readonly code: string
  readonly transportFailure: boolean

  constructor(code: string, message: string, transportFailure = false) {
    super(message)
    this.name = 'TurboHelperError'
    this.code = code
    this.transportFailure = transportFailure
  }
}

interface PendingEntry {
  readonly id: string
  readonly op: string
  readonly proc: ChildProcess
  readonly generation: number
  readonly resolve: (data: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort: () => void
}

export interface TurboHelperClientOptions {
  readonly helperBin?: string
  readonly cacheMaxMb?: number
  readonly maxParallel?: number
  readonly requestTimeoutMs?: number
  readonly maxFrameBytes?: number
}

export class TurboHelperClient {
  readonly helperBin: string
  readonly requestTimeoutMs: number
  readonly maxFrameBytes: number

  private cacheMaxMb: number
  private maxParallel: number
  private child: ChildProcess | null = null
  private generation = 0
  private seq = 0
  private frameChunks: Buffer[] = []
  private frameBytes = 0
  private stderrTail = ''
  private pending = new Map<string, PendingEntry>()
  private lifecycle: 'open' | 'closing' | 'closed' = 'open'
  private closePromise: Promise<void> | null = null
  private restartTimestamps: number[] = []
  private cooldownUntil = 0
  private lastError: string | null = null
  private lastPid: number | null = null

  constructor(options: TurboHelperClientOptions = {}) {
    const rawBin = options.helperBin ?? process.env.DSH_SORA_TURBO_HELPER ?? ''
    this.helperBin = typeof rawBin === 'string' ? rawBin.trim() : ''
    this.cacheMaxMb = options.cacheMaxMb ?? 16
    this.maxParallel = options.maxParallel ?? 4
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TURBO_REQUEST_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_TURBO_FRAME_BYTES
  }

  get isConfigured(): boolean {
    return this.helperBin.length > 0
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get lastSpawnedPid(): number | null {
    return this.lastPid
  }

  updateDefaults(cacheMaxMb: number, maxParallel: number): void {
    this.cacheMaxMb = cacheMaxMb
    this.maxParallel = maxParallel
  }

  private resetFrameBuffer(): void {
    this.frameChunks = []
    this.frameBytes = 0
  }

  private pruneRestarts(now: number): void {
    this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts < RESTART_WINDOW_MS)
  }

  private ensureChild(): ChildProcess {
    if (this.lifecycle !== 'open') {
      throw new TurboHelperError('TURBO_HELPER_UNAVAILABLE', 'Turbo helper client is closed', true)
    }
    if (!this.helperBin) {
      throw new TurboHelperError('TURBO_HELPER_UNAVAILABLE', 'DSH_SORA_TURBO_HELPER is not configured', true)
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }

    const now = Date.now()
    if (now < this.cooldownUntil) {
      throw new TurboHelperError(
        'TURBO_HELPER_UNAVAILABLE',
        `Turbo helper is in crash-recovery cooldown (${this.lastError ?? 'recent crashes'})`,
        true,
      )
    }
    this.pruneRestarts(now)
    if (this.restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
      this.cooldownUntil = now + CRASH_COOLDOWN_MS
      throw new TurboHelperError(
        'TURBO_HELPER_UNAVAILABLE',
        `Turbo helper exceeded ${MAX_RESTARTS_IN_WINDOW} restarts within ${RESTART_WINDOW_MS}ms`,
        true,
      )
    }
    this.restartTimestamps.push(now)

    this.resetFrameBuffer()
    this.stderrTail = ''

    const args = [
      '--internal-turbo-helper',
      '--cache-mb',
      String(this.cacheMaxMb),
      '--max-parallel',
      String(this.maxParallel),
    ]

    let proc: ChildProcess
    try {
      proc = spawn(this.helperBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      const msg = `Failed to spawn turbo helper (${this.helperBin}): ${err instanceof Error ? err.message : String(err)}`
      this.lastError = msg
      throw new TurboHelperError('TURBO_HELPER_UNAVAILABLE', msg, true)
    }

    this.child = proc
    const gen = ++this.generation
    if (typeof proc.pid === 'number') {
      this.lastPid = proc.pid
    }

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== proc || this.generation !== gen) return
      this.onStdoutChunk(proc, gen, chunk)
    })

    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      if (this.child !== proc || this.generation !== gen) return
      this.stderrTail = (this.stderrTail + chunk).slice(-2048)
    })

    proc.stdin?.on('error', () => {
      // Handled via close/error events so EPIPE never crashes the host process.
    })

    proc.on('error', (err) => {
      if (this.child !== proc || this.generation !== gen) return
      this.resetFrameBuffer()
      this.child = null
      const msg = `Turbo helper process error: ${err.message}`
      this.lastError = msg
      this.rejectAllFor(proc, gen, new TurboHelperError('TURBO_HELPER_UNAVAILABLE', msg, true))
    })

    proc.on('close', (code, signal) => {
      const isCurrent = this.child === proc && this.generation === gen
      if (isCurrent) {
        const trailingChunks = this.frameChunks
        const trailingBytes = this.frameBytes
        this.resetFrameBuffer()
        this.child = null

        if (trailingBytes > 0 && trailingBytes <= this.maxFrameBytes) {
          const buf = trailingChunks.length === 1 ? trailingChunks[0]! : Buffer.concat(trailingChunks, trailingBytes)
          const trimmed = buf.toString('utf8').trim()
          if (trimmed) {
            this.handleResponseLine(proc, gen, trimmed)
          }
        }
      }

      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''
      const msg = `Turbo helper exited (code=${String(code)}, signal=${String(signal)})${detail}`
      if (isCurrent && this.lifecycle === 'open') {
        this.lastError = msg
      }
      this.rejectAllFor(proc, gen, new TurboHelperError('TURBO_HELPER_UNAVAILABLE', msg, true))
    })

    return proc
  }

  private onStdoutChunk(proc: ChildProcess, gen: number, raw: Buffer | string): void {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    let offset = 0

    while (offset < chunk.length) {
      if (this.child !== proc || this.generation !== gen) return
      const nl = chunk.indexOf(0x0a, offset)
      if (nl === -1) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset)
        const nextBytes = this.frameBytes + tail.length
        if (nextBytes > this.maxFrameBytes) {
          this.failFrameTooLarge(proc, gen, nextBytes)
          return
        }
        this.frameChunks.push(tail)
        this.frameBytes = nextBytes
        return
      }

      const pieceLen = nl - offset
      const totalBytes = this.frameBytes + pieceLen
      if (totalBytes > this.maxFrameBytes) {
        this.failFrameTooLarge(proc, gen, totalBytes)
        return
      }

      if (pieceLen > 0) {
        this.frameChunks.push(
          offset === 0 && nl === chunk.length ? chunk : chunk.subarray(offset, nl),
        )
      }

      const chunks = this.frameChunks
      this.resetFrameBuffer()
      offset = nl + 1

      if (totalBytes === 0) continue

      let frameBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes)
      if (frameBuf.length > 0 && frameBuf[frameBuf.length - 1] === 0x0d) {
        frameBuf = frameBuf.subarray(0, frameBuf.length - 1)
      }
      const line = frameBuf.toString('utf8')
      if (!line.trim()) continue
      this.handleResponseLine(proc, gen, line)
    }
  }

  private failFrameTooLarge(proc: ChildProcess, gen: number, observedBytes: number): void {
    this.resetFrameBuffer()
    if (this.child === proc && this.generation === gen) {
      this.child = null
    }
    const err = new TurboHelperError(
      'FRAME_TOO_LARGE',
      `Turbo helper response frame exceeds ${this.maxFrameBytes} bytes (observed ${observedBytes})`,
      true,
    )
    this.lastError = err.message
    try { proc.stdout?.destroy() } catch { /* ignore */ }
    try { proc.stderr?.destroy() } catch { /* ignore */ }
    try { proc.stdin?.destroy() } catch { /* ignore */ }
    try { proc.kill('SIGKILL') } catch { /* ignore */ }
    this.rejectAllFor(proc, gen, err)
  }

  private handleResponseLine(proc: ChildProcess, gen: number, line: string): void {
    let resp: HelperResponseFrame
    try {
      resp = JSON.parse(line) as HelperResponseFrame
    } catch {
      return
    }
    if (!resp.id) return
    const entry = this.pending.get(resp.id)
    if (!entry || entry.proc !== proc || entry.generation !== gen) return

    this.pending.delete(resp.id)
    clearTimeout(entry.timer)
    entry.cleanupAbort()

    if (resp.ok) {
      this.lastError = null
      entry.resolve(resp.data)
    } else {
      entry.reject(
        new TurboHelperError(
          resp.error?.code || 'IO_ERROR',
          resp.error?.message || 'Turbo helper operation failed',
          false,
        ),
      )
    }
  }

  private rejectAllFor(proc: ChildProcess, gen: number, err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.proc === proc && entry.generation === gen) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanupAbort()
        entry.reject(err)
      }
    }
  }

  private sendCancelFrame(proc: ChildProcess, targetId: string): void {
    const stdin = proc.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return
    this.seq += 1
    const cancelFrame = `${JSON.stringify({ id: `c${this.seq}`, op: 'cancel', payload: { targetId } })}\n`
    try {
      stdin.write(cancelFrame, 'utf8')
    } catch {
      // Ignore cancel write errors if helper already exited.
    }
  }

  /**
   * Dispatch one multiplexed operation to the persistent Go helper.
   */
  call<T = unknown>(
    op: string,
    workspaceRoot: string,
    payload: unknown,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(new TurboHelperError('CANCELLED', `Turbo helper op "${op}" cancelled before dispatch`, false))
    }

    let proc: ChildProcess
    try {
      proc = this.ensureChild()
    } catch (err) {
      return Promise.reject(err)
    }
    const gen = this.generation
    const stdin = proc.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new TurboHelperError('TURBO_HELPER_UNAVAILABLE', 'Turbo helper stdin is not writable', true))
    }

    this.seq += 1
    const id = `r${this.seq}`
    const frame = `${JSON.stringify({ id, op, workspaceRoot, payload })}\n`
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = this.pending.get(id)
        if (!active || active.proc !== proc || active.generation !== gen) return
        this.pending.delete(id)
        active.cleanupAbort()
        this.sendCancelFrame(proc, id)
        reject(new TurboHelperError('TIMEOUT', `Turbo helper op "${op}" timed out after ${timeoutMs}ms`, false))
      }, timeoutMs)
      timer.unref?.()

      let cleanupAbort = (): void => {}
      const sig = options?.signal
      if (sig) {
        const onAbort = (): void => {
          const active = this.pending.get(id)
          if (!active || active.proc !== proc || active.generation !== gen) return
          this.pending.delete(id)
          clearTimeout(active.timer)
          this.sendCancelFrame(proc, id)
          reject(new TurboHelperError('CANCELLED', `Turbo helper op "${op}" cancelled`, false))
        }
        sig.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => sig.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        id,
        op,
        proc,
        generation: gen,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
        cleanupAbort,
      })

      stdin.write(frame, 'utf8', (writeErr) => {
        if (!writeErr) return
        const active = this.pending.get(id)
        if (!active || active.proc !== proc || active.generation !== gen) return
        this.pending.delete(id)
        clearTimeout(active.timer)
        active.cleanupAbort()
        reject(new TurboHelperError('TURBO_HELPER_UNAVAILABLE', `Write to turbo helper stdin failed: ${writeErr.message}`, true))
      })
    })
  }

  async ping(options?: { readonly cacheMaxMb?: number; readonly signal?: AbortSignal }): Promise<TurboPingData> {
    const payload = typeof options?.cacheMaxMb === 'number' ? { cacheMaxMb: options.cacheMaxMb } : {}
    return this.call<TurboPingData>('ping', '', payload, {
      timeoutMs: 5000,
      signal: options?.signal,
    })
  }

  async getStatus(options?: { readonly cacheMaxMb?: number; readonly signal?: AbortSignal }): Promise<TurboHelperStatusSnapshot> {
    const now = Date.now()
    this.pruneRestarts(now)
    if (!this.isConfigured) {
      return {
        configured: false,
        helperBin: null,
        online: false,
        pid: null,
        latencyMs: null,
        version: null,
        platform: null,
        arch: null,
        numCpu: null,
        defaultWorkers: null,
        cache: null,
        lastError: 'DSH_SORA_TURBO_HELPER not set (using Phase-1 Node 24 concurrent engine)',
        restartsInWindow: this.restartTimestamps.length,
      }
    }

    const start = Date.now()
    try {
      const data = await this.ping(options)
      return {
        configured: true,
        helperBin: this.helperBin,
        online: Boolean(data?.pong),
        pid: this.pid,
        latencyMs: Date.now() - start,
        version: data.version ?? null,
        platform: data.platform ?? null,
        arch: data.arch ?? null,
        numCpu: typeof data.numCpu === 'number' ? data.numCpu : null,
        defaultWorkers: typeof data.defaultWorkers === 'number' ? data.defaultWorkers : null,
        cache: data.cache ?? null,
        lastError: null,
        restartsInWindow: this.restartTimestamps.length,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        configured: true,
        helperBin: this.helperBin,
        online: false,
        pid: this.pid,
        latencyMs: Date.now() - start,
        version: null,
        platform: null,
        arch: null,
        numCpu: null,
        defaultWorkers: null,
        cache: null,
        lastError: msg,
        restartsInWindow: this.restartTimestamps.length,
      }
    }
  }

  /**
   * Gracefully close stdin so the Go helper cancels all in-flight tasks and
   * exits 0 immediately; force-kills after a short deadline if needed.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.lifecycle = 'closing'
    this.closePromise = this.shutdown().finally(() => {
      this.lifecycle = 'closed'
    })
    return this.closePromise
  }

  private async shutdown(): Promise<void> {
    const proc = this.child
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanupAbort()
      entry.reject(new TurboHelperError('CANCELLED', 'Turbo helper shutting down', true))
    }
    if (!proc) return

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        if (this.child === proc) {
          this.resetFrameBuffer()
          this.child = null
        }
        resolve()
      }

      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* ignore */ }
      }, 1500)
      killTimer.unref?.()

      if (proc.exitCode !== null || proc.signalCode !== null) {
        finish()
        return
      }

      proc.once('close', finish)
      proc.once('exit', finish)

      try {
        proc.stdin?.end()
      } catch {
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
      }
    })
  }
}

/**
 * Persistent multiplexed stdio JSON-lines client for `dsh-sora --internal-turbo-helper`.
 *
 * Hardening (B02, I08, I12):
 * - Explicit error phase (`NOT_DISPATCHED` | `DISPATCHED_UNKNOWN` | `CANCELLED` | `CLOSED` | `APPLICATION`)
 *   so non-idempotent `exec` is NEVER replayed after dispatch or shutdown.
 * - Pre-send frame byte ceiling (`MAX_TURBO_FRAME_BYTES`) + backpressure-aware
 *   `stdin.write` queue with high-priority cancel lane.
 * - Serialized, monotonic generation-tracked live config synchronization (`syncConfig`)
 *   so hot updates to `cacheMaxMb` / `maxParallel` apply deterministically to an
 *   already-running helper without stale-write races.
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

export type TurboErrorPhase =
  | 'NOT_DISPATCHED'
  | 'DISPATCHED_UNKNOWN'
  | 'CANCELLED'
  | 'CLOSED'
  | 'APPLICATION'

export interface TurboCacheStats {
  readonly enabled: boolean
  readonly maxBytes: number
  readonly maxEntries?: number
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
  readonly configGeneration?: number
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
  readonly phase: TurboErrorPhase
  readonly transportFailure: boolean

  constructor(
    code: string,
    message: string,
    phase: TurboErrorPhase = 'APPLICATION',
  ) {
    super(message)
    this.name = 'TurboHelperError'
    this.code = code
    this.phase = phase
    this.transportFailure = phase === 'NOT_DISPATCHED' || phase === 'DISPATCHED_UNKNOWN'
  }
}

interface PendingEntry {
  readonly id: string
  readonly op: string
  readonly proc: ChildProcess
  readonly generation: number
  dispatchedToHelper: boolean
  readonly resolve: (data: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort: () => void
}

interface QueuedStdinWrite {
  readonly proc: ChildProcess
  readonly gen: number
  readonly frame: string
  readonly onBeforeWrite?: () => void
  readonly onWriteError?: (err: Error) => void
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
  private configGeneration = 0
  private syncedConfigGeneration = 0
  private configSyncChain: Promise<void> = Promise.resolve()

  private child: ChildProcess | null = null
  private childSpawned = false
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

  private priorityWriteQueue: QueuedStdinWrite[] = []
  private normalWriteQueue: QueuedStdinWrite[] = []
  private flushingWrites = false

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

  get isClosed(): boolean {
    return this.lifecycle !== 'open'
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get lastSpawnedPid(): number | null {
    return this.lastPid
  }

  /**
   * Update desired live configuration and synchronize it deterministically to
   * any already-running helper via serialized generation-fenced `configure` (I08).
   */
  syncConfig(cacheMaxMb: number, maxParallel: number, signal?: AbortSignal): Promise<void> {
    const changed = cacheMaxMb !== this.cacheMaxMb || maxParallel !== this.maxParallel
    if (changed) {
      this.cacheMaxMb = cacheMaxMb
      this.maxParallel = maxParallel
      this.configGeneration += 1
    }
    const targetGen = this.configGeneration
    const targetCache = this.cacheMaxMb
    const targetParallel = this.maxParallel

    // If helper is not running yet, next spawn will receive the updated CLI flags.
    if (!this.child || this.child.exitCode !== null || this.child.killed || this.lifecycle !== 'open') {
      this.syncedConfigGeneration = targetGen
      return Promise.resolve()
    }
    if (this.syncedConfigGeneration >= targetGen) {
      return this.configSyncChain
    }

    const task = this.configSyncChain.then(async () => {
      if (this.lifecycle !== 'open' || signal?.aborted) return
      if (!this.child || this.child.exitCode !== null || this.child.killed) {
        this.syncedConfigGeneration = Math.max(this.syncedConfigGeneration, targetGen)
        return
      }
      if (this.syncedConfigGeneration >= targetGen) return
      await this.call(
        'configure',
        '',
        {
          generation: targetGen,
          cacheMaxMb: targetCache,
          maxParallel: targetParallel,
        },
        { timeoutMs: 5000, signal },
      )
      this.syncedConfigGeneration = Math.max(this.syncedConfigGeneration, targetGen)
    })

    this.configSyncChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  updateDefaults(cacheMaxMb: number, maxParallel: number): void {
    if (cacheMaxMb !== this.cacheMaxMb || maxParallel !== this.maxParallel) {
      this.cacheMaxMb = cacheMaxMb
      this.maxParallel = maxParallel
      this.configGeneration += 1
    }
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
      throw new TurboHelperError('TURBO_HELPER_CLOSED', 'Turbo helper client is closed', 'CLOSED')
    }
    if (!this.helperBin) {
      throw new TurboHelperError('TURBO_HELPER_UNAVAILABLE', 'DSH_SORA_TURBO_HELPER is not configured', 'NOT_DISPATCHED')
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }

    const now = Date.now()
    if (now < this.cooldownUntil) {
      throw new TurboHelperError(
        'TURBO_HELPER_UNAVAILABLE',
        `Turbo helper is in crash-recovery cooldown (${this.lastError ?? 'recent crashes'})`,
        'NOT_DISPATCHED',
      )
    }
    this.pruneRestarts(now)
    if (this.restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
      this.cooldownUntil = now + CRASH_COOLDOWN_MS
      throw new TurboHelperError(
        'TURBO_HELPER_UNAVAILABLE',
        `Turbo helper exceeded ${MAX_RESTARTS_IN_WINDOW} restarts within ${RESTART_WINDOW_MS}ms`,
        'NOT_DISPATCHED',
      )
    }
    this.restartTimestamps.push(now)

    this.resetFrameBuffer()
    this.stderrTail = ''
    this.priorityWriteQueue = []
    this.normalWriteQueue = []
    this.flushingWrites = false

    const spawnConfigGen = this.configGeneration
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
      throw new TurboHelperError('TURBO_HELPER_UNAVAILABLE', msg, 'NOT_DISPATCHED')
    }

    this.child = proc
    this.childSpawned = false
    const gen = ++this.generation
    this.syncedConfigGeneration = spawnConfigGen
    if (typeof proc.pid === 'number') {
      this.lastPid = proc.pid
    }

    proc.on('spawn', () => {
      if (this.child === proc && this.generation === gen) {
        this.childSpawned = true
      }
    })

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== proc || this.generation !== gen) return
      this.onStdoutChunk(proc, gen, chunk)
    })

    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      if (this.child !== proc || this.generation !== gen) return
      let tail = this.stderrTail + chunk
      if (tail.length > 2048) {
        let start = tail.length - 2048
        const code = tail.charCodeAt(start)
        if (code >= 0xdc00 && code <= 0xdfff) start += 1
        tail = tail.slice(start)
      }
      this.stderrTail = tail
    })

    proc.stdin?.on('error', () => {
      // Handled via close/error events so EPIPE never crashes the host process.
    })

    proc.on('error', (err) => {
      if (this.child !== proc || this.generation !== gen) return
      const wasSpawned = this.childSpawned
      this.resetFrameBuffer()
      this.child = null
      this.childSpawned = false
      const msg = `Turbo helper process error: ${err.message}`
      this.lastError = msg
      this.rejectAllFor(proc, gen, msg, wasSpawned)
    })

    proc.on('close', (code, signal) => {
      const isCurrent = this.child === proc && this.generation === gen
      const wasSpawned = isCurrent ? this.childSpawned : true
      if (isCurrent) {
        const trailingChunks = this.frameChunks
        const trailingBytes = this.frameBytes
        this.resetFrameBuffer()
        this.child = null
        this.childSpawned = false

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
      this.rejectAllFor(proc, gen, msg, wasSpawned)
    })

    return proc
  }

  private enqueueWrite(job: QueuedStdinWrite, highPriority: boolean): void {
    if (highPriority) this.priorityWriteQueue.push(job)
    else this.normalWriteQueue.push(job)
    if (!this.flushingWrites) {
      this.drainWriteQueue()
    }
  }

  private drainWriteQueue(): void {
    this.flushingWrites = true
    while (this.priorityWriteQueue.length > 0 || this.normalWriteQueue.length > 0) {
      const next = this.priorityWriteQueue.shift() ?? this.normalWriteQueue.shift()!
      if (this.child !== next.proc || this.generation !== next.gen || this.lifecycle !== 'open') {
        next.onWriteError?.(new Error('Turbo helper stdin closed before write'))
        continue
      }
      const stdin = next.proc.stdin
      if (!stdin || stdin.destroyed || !stdin.writable) {
        next.onWriteError?.(new Error('Turbo helper stdin is not writable'))
        continue
      }
      next.onBeforeWrite?.()
      let ok = true
      try {
        ok = stdin.write(next.frame, 'utf8', (writeErr) => {
          if (writeErr) next.onWriteError?.(writeErr)
        })
      } catch (err) {
        next.onWriteError?.(err instanceof Error ? err : new Error(String(err)))
        continue
      }
      if (!ok) {
        // Respect Node stream backpressure before flushing further frames (I12).
        stdin.once('drain', () => {
          this.drainWriteQueue()
        })
        return
      }
    }
    this.flushingWrites = false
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
      this.childSpawned = false
    }
    const msg = `Turbo helper response frame exceeds ${this.maxFrameBytes} bytes (observed ${observedBytes})`
    this.lastError = msg
    try { proc.stdout?.destroy() } catch { /* ignore */ }
    try { proc.stderr?.destroy() } catch { /* ignore */ }
    try { proc.stdin?.destroy() } catch { /* ignore */ }
    try { proc.kill('SIGKILL') } catch { /* ignore */ }
    for (const [id, entry] of this.pending.entries()) {
      if (entry.proc === proc && entry.generation === gen) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanupAbort()
        entry.reject(new TurboHelperError('FRAME_TOO_LARGE', msg, entry.dispatchedToHelper ? 'DISPATCHED_UNKNOWN' : 'NOT_DISPATCHED'))
      }
    }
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
          'APPLICATION',
        ),
      )
    }
  }

  private rejectAllFor(proc: ChildProcess, gen: number, msg: string, procHadSpawned: boolean): void {
    const closing = this.lifecycle !== 'open'
    for (const [id, entry] of this.pending.entries()) {
      if (entry.proc === proc && entry.generation === gen) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanupAbort()
        const phase: TurboErrorPhase = closing
          ? 'CLOSED'
          : procHadSpawned && entry.dispatchedToHelper
            ? 'DISPATCHED_UNKNOWN'
            : 'NOT_DISPATCHED'
        const code = closing ? 'TURBO_HELPER_CLOSED' : 'TURBO_HELPER_UNAVAILABLE'
        entry.reject(new TurboHelperError(code, msg, phase))
      }
    }
  }

  private sendCancelFrame(proc: ChildProcess, gen: number, targetId: string): void {
    this.seq += 1
    const cancelFrame = `${JSON.stringify({ id: `c${this.seq}`, op: 'cancel', payload: { targetId } })}\n`
    this.enqueueWrite({ proc, gen, frame: cancelFrame }, true)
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
    if (this.lifecycle !== 'open') {
      return Promise.reject(new TurboHelperError('TURBO_HELPER_CLOSED', 'Turbo helper client is closed', 'CLOSED'))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new TurboHelperError('CANCELLED', `Turbo helper op "${op}" cancelled before dispatch`, 'CANCELLED'))
    }

    this.seq += 1
    const id = `r${this.seq}`
    const frame = `${JSON.stringify({ id, op, workspaceRoot, payload })}\n`
    // Enforce outbound frame ceiling BEFORE queuing/writing (I12).
    const frameBytes = Buffer.byteLength(frame, 'utf8')
    if (frameBytes > this.maxFrameBytes) {
      return Promise.reject(
        new TurboHelperError(
          'FRAME_TOO_LARGE',
          `Turbo helper request frame exceeds ${this.maxFrameBytes} bytes (${frameBytes} bytes)`,
          'APPLICATION',
        ),
      )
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
      return Promise.reject(new TurboHelperError('TURBO_HELPER_UNAVAILABLE', 'Turbo helper stdin is not writable', 'NOT_DISPATCHED'))
    }

    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = this.pending.get(id)
        if (!active || active.proc !== proc || active.generation !== gen) return
        this.pending.delete(id)
        active.cleanupAbort()
        this.sendCancelFrame(proc, gen, id)
        reject(
          new TurboHelperError(
            'TIMEOUT',
            `Turbo helper op "${op}" timed out after ${timeoutMs}ms`,
            active.dispatchedToHelper ? 'DISPATCHED_UNKNOWN' : 'NOT_DISPATCHED',
          ),
        )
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
          this.sendCancelFrame(proc, gen, id)
          reject(new TurboHelperError('CANCELLED', `Turbo helper op "${op}" cancelled`, 'CANCELLED'))
        }
        sig.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => sig.removeEventListener('abort', onAbort)
      }

      const entry: PendingEntry = {
        id,
        op,
        proc,
        generation: gen,
        dispatchedToHelper: false,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
        cleanupAbort,
      }
      this.pending.set(id, entry)

      this.enqueueWrite(
        {
          proc,
          gen,
          frame,
          onBeforeWrite: () => {
            entry.dispatchedToHelper = true
          },
          onWriteError: (writeErr) => {
            const active = this.pending.get(id)
            if (!active || active.proc !== proc || active.generation !== gen) return
            this.pending.delete(id)
            clearTimeout(active.timer)
            active.cleanupAbort()
            const phase: TurboErrorPhase = this.lifecycle !== 'open'
              ? 'CLOSED'
              : this.childSpawned && active.dispatchedToHelper
                ? 'DISPATCHED_UNKNOWN'
                : 'NOT_DISPATCHED'
            reject(
              new TurboHelperError(
                phase === 'CLOSED' ? 'TURBO_HELPER_CLOSED' : 'TURBO_HELPER_UNAVAILABLE',
                `Write to turbo helper stdin failed: ${writeErr.message}`,
                phase,
              ),
            )
          },
        },
        false,
      )
    })
  }

  async ping(options?: { readonly cacheMaxMb?: number; readonly maxParallel?: number; readonly signal?: AbortSignal }): Promise<TurboPingData> {
    if (typeof options?.cacheMaxMb === 'number' || typeof options?.maxParallel === 'number') {
      await this.syncConfig(
        typeof options.cacheMaxMb === 'number' ? options.cacheMaxMb : this.cacheMaxMb,
        typeof options.maxParallel === 'number' ? options.maxParallel : this.maxParallel,
        options.signal,
      )
    }
    return this.call<TurboPingData>('ping', '', {}, {
      timeoutMs: 5000,
      signal: options?.signal,
    })
  }

  async getStatus(options?: { readonly cacheMaxMb?: number; readonly maxParallel?: number; readonly signal?: AbortSignal }): Promise<TurboHelperStatusSnapshot> {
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
        lastError: 'DSH_SORA_TURBO_HELPER not set (using Phase-1 Node 24 concurrent read-only engine)',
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
   * Rejects pending calls with phase='CLOSED' (never triggers Node fallback!).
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
    this.priorityWriteQueue = []
    this.normalWriteQueue = []
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanupAbort()
      entry.reject(new TurboHelperError('TURBO_HELPER_CLOSED', 'Turbo helper shutting down', 'CLOSED'))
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
          this.childSpawned = false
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

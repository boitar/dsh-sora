/**
 * Persistent stdio JSON-lines client for Go's `dsh-sora --internal-rootfs-helper`
 * (`os.OpenRoot` kernel-pinned directory descriptor engine).
 *
 * Eliminates Node.js parent-directory replacement TOCTOU on both macOS and Windows
 * with zero CGO and zero extra binaries.
 *
 * @module @dsh-sora/dsh-prompt-stash/rootfs-client
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

export const DEFAULT_ROOTFS_REQUEST_TIMEOUT_MS = 30_000
/** Maximum single JSON-lines response frame size (48 MiB, matching Go helper). */
export const MAX_ROOTFS_FRAME_BYTES = 48 * 1024 * 1024

export interface RootFSStatResult {
  readonly exists: boolean
  readonly isRegular: boolean
  readonly isDir: boolean
  readonly isSymlink: boolean
  readonly size: number
}

export interface RootFSDirEntry {
  readonly name: string
  readonly isDir: boolean
  readonly isSymlink: boolean
  readonly isRegular: boolean
}

export interface RootFSListDirResult {
  readonly exists: boolean
  readonly entries: readonly RootFSDirEntry[]
}

interface HelperRequest {
  readonly id: string
  readonly op: 'ping' | 'stat' | 'read' | 'write_atomic' | 'remove' | 'list_dir'
  readonly relPath?: string
  readonly relDir?: string
  readonly relName?: string
  readonly dataBase64?: string
  readonly maxBytes?: number
  readonly mode?: number
  readonly createDirs?: boolean
}

interface HelperResponse {
  readonly id?: string
  readonly ok: boolean
  readonly code?: string
  readonly error?: string
  readonly pong?: boolean
  readonly exists?: boolean
  readonly isRegular?: boolean
  readonly isDir?: boolean
  readonly isSymlink?: boolean
  readonly size?: number
  readonly dataBase64?: string
  readonly removed?: boolean
  readonly entries?: readonly RootFSDirEntry[]
}

export class RootFSProtocolError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'RootFSProtocolError'
    this.code = code
  }
}

interface PendingCall {
  readonly id: string
  readonly proc: ChildProcess
  readonly generation: number
  readonly resolve: (resp: HelperResponse) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export interface RootFSHelperClientOptions {
  readonly requestTimeoutMs?: number
  readonly maxFrameBytes?: number
}

interface QueueBatchState {
  fatalError: RootFSProtocolError | null
}

export class RootFSHelperClient {
  readonly helperBin: string
  readonly rootDir: string
  readonly subdir: string
  readonly requestTimeoutMs: number
  readonly maxFrameBytes: number

  private child: ChildProcess | null = null
  private generation = 0
  private frameChunks: Buffer[] = []
  private frameBytes = 0
  private stderrTail = ''
  private pending: PendingCall | null = null
  private fatalError: RootFSProtocolError | null = null
  private seq = 0
  private lifecycle: 'open' | 'closing' | 'closed' = 'open'
  private queue: Promise<void> = Promise.resolve()
  private activeBatch: QueueBatchState = { fatalError: null }
  private closePromise: Promise<void> | null = null
  private lastPid: number | null = null

  constructor(
    helperBin: string,
    rootDir: string,
    subdir: string,
    options: RootFSHelperClientOptions = {},
  ) {
    this.helperBin = helperBin
    this.rootDir = rootDir
    this.subdir = subdir
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_ROOTFS_REQUEST_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_ROOTFS_FRAME_BYTES
  }

  /** Current running helper PID, or null if not running. */
  get pid(): number | null {
    return this.child?.pid ?? null
  }

  /** Last spawned helper PID (for lifecycle assertions after close). */
  get lastSpawnedPid(): number | null {
    return this.lastPid
  }

  /** Current number of buffered bytes awaiting a newline delimiter (for diagnostics/tests). */
  get bufferedFrameBytes(): number {
    return this.frameBytes
  }

  /** Current number of buffered Buffer chunks awaiting a newline delimiter (for diagnostics/tests). */
  get bufferedChunkCount(): number {
    return this.frameChunks.length
  }

  private resetFrameBuffer(): void {
    this.frameChunks = []
    this.frameBytes = 0
  }

  private ensureChild(): ChildProcess {
    if (this.lifecycle !== 'open') throw new RootFSProtocolError('ROOTFS_HELPER_UNAVAILABLE', 'RootFS helper closed')
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }
    this.resetFrameBuffer()
    this.stderrTail = ''
    this.fatalError = null

    let proc: ChildProcess
    try {
      proc = spawn(
        this.helperBin,
        ['--internal-rootfs-helper', '--root', this.rootDir, '--subdir', this.subdir],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
    } catch (err) {
      throw new RootFSProtocolError(
        'ROOTFS_HELPER_UNAVAILABLE',
        `Failed to spawn rootfs helper (${this.helperBin}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    this.child = proc
    const gen = ++this.generation
    if (typeof proc.pid === 'number') {
      this.lastPid = proc.pid
    }

    // Keep stdout in raw Buffer mode so large base64 frames are collected in O(N)
    // via Buffer[] and scanned incrementally with chunk.indexOf(0x0a) instead of
    // O(N^2) string concatenation and full-buffer scanning.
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
      // Handled via child close/error lifecycle below so EPIPE never crashes the host.
    })

    proc.on('error', (err) => {
      const isCurrent = this.child === proc && this.generation === gen
      if (!isCurrent) {
        // Stale child process error must NEVER pollute or reject a newer replacement child.
        return
      }
      this.resetFrameBuffer()
      this.child = null
      const protoErr = new RootFSProtocolError(
        'ROOTFS_HELPER_UNAVAILABLE',
        `RootFS helper spawn/process error (${this.helperBin}): ${err.message}`,
      )
      this.fatalError = protoErr
      this.rejectPendingFor(proc, gen, protoErr)
    })

    proc.on('close', (code, signal) => {
      const isCurrent = this.child === proc && this.generation === gen
      if (!isCurrent) {
        // Old child exited asynchronously after already being detached/replaced (e.g. SIGKILL
        // after FRAME_TOO_LARGE): only reject if a pending call is still bound to THIS exact
        // old instance, never touching the new child's state or pending request.
        if (this.pending && this.pending.proc === proc && this.pending.generation === gen) {
          const err = new RootFSProtocolError(
            'ROOTFS_HELPER_UNAVAILABLE',
            `RootFS helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          )
          this.rejectPendingFor(proc, gen, err)
        }
        return
      }

      const trailingChunks = this.frameChunks
      const trailingBytes = this.frameBytes
      this.resetFrameBuffer()
      this.child = null

      if (trailingBytes > 0) {
        if (trailingBytes > this.maxFrameBytes) {
          const err = new RootFSProtocolError(
            'FRAME_TOO_LARGE',
            `RootFS helper response frame exceeds ${this.maxFrameBytes} byte limit (observed ${trailingBytes} bytes)`,
          )
          this.fatalError = err
          this.rejectPendingFor(proc, gen, err)
        } else {
          const buf = trailingChunks.length === 1 ? trailingChunks[0]! : Buffer.concat(trailingChunks, trailingBytes)
          const trimmed = buf.toString('utf8').trim()
          if (trimmed.length > 0) {
            this.handleResponseLine(proc, gen, trimmed)
          }
        }
      }

      if (this.pending && this.pending.proc === proc && this.pending.generation === gen) {
        const err =
          this.fatalError
          ?? new RootFSProtocolError(
            'ROOTFS_HELPER_UNAVAILABLE',
            `RootFS helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})${this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''}`,
          )
        this.rejectPendingFor(proc, gen, err)
      }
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
    const err = new RootFSProtocolError(
      'FRAME_TOO_LARGE',
      `RootFS helper response frame exceeds ${this.maxFrameBytes} byte limit (observed ${observedBytes} bytes)`,
    )
    this.fatalError = err
    this.activeBatch.fatalError = err
    this.activeBatch = { fatalError: null }
    try { proc.stdout?.destroy() } catch { /* ignore */ }
    try { proc.stderr?.destroy() } catch { /* ignore */ }
    try { proc.stdin?.destroy() } catch { /* ignore */ }
    try { proc.kill('SIGKILL') } catch { /* ignore */ }
    this.rejectPendingFor(proc, gen, err)
  }

  private handleResponseLine(proc: ChildProcess, gen: number, line: string): void {
    let resp: HelperResponse
    try {
      resp = JSON.parse(line) as HelperResponse
    } catch {
      const err = new RootFSProtocolError(
        'ROOTFS_HELPER_UNAVAILABLE',
        `RootFS helper emitted malformed JSON: ${line.slice(0, 200)}`,
      )
      this.fatalError = err
      this.rejectPendingFor(proc, gen, err)
      return
    }

    // Unsolicited startup error emitted by RunHelper before entering ServeLoop (e.g. SYMLINK_REJECTED).
    if (!resp.id && !resp.ok) {
      const err = new RootFSProtocolError(
        resp.code || 'IO_ERROR',
        resp.error || 'RootFS helper rejected target root',
      )
      this.fatalError = err
      this.rejectPendingFor(proc, gen, err)
      return
    }

    const active = this.pending
    if (!active || active.proc !== proc || active.generation !== gen) return
    if (resp.id && resp.id !== active.id) return

    clearTimeout(active.timer)
    this.pending = null
    if (resp.ok) {
      active.resolve(resp)
    } else {
      active.reject(
        new RootFSProtocolError(
          resp.code || 'IO_ERROR',
          resp.error || 'RootFS helper operation failed',
        ),
      )
    }
  }

  private rejectPendingFor(proc: ChildProcess, gen: number, err: Error): void {
    const active = this.pending
    if (!active || active.proc !== proc || active.generation !== gen) return
    clearTimeout(active.timer)
    this.pending = null
    active.reject(err)
  }

  private rejectPending(err: Error): void {
    const active = this.pending
    if (!active) return
    clearTimeout(active.timer)
    this.pending = null
    active.reject(err)
  }

  private async send(reqBody: Omit<HelperRequest, 'id'>): Promise<HelperResponse> {
    if (this.lifecycle !== 'open') throw new RootFSProtocolError('ROOTFS_HELPER_UNAVAILABLE', 'RootFS helper closed')
    const batch = this.activeBatch
    const prev = this.queue
    let release!: () => void
    const next = new Promise<void>((res) => {
      release = res
    })
    this.queue = prev.then(() => next, () => next)
    await prev

    try {
      if (this.lifecycle !== 'open') {
        throw new RootFSProtocolError('ROOTFS_HELPER_UNAVAILABLE', 'RootFS helper closed')
      }
      if (batch.fatalError) {
        throw batch.fatalError
      }
      return await this.sendUnlocked(reqBody)
    } finally {
      release()
    }
  }

  private sendUnlocked(reqBody: Omit<HelperRequest, 'id'>): Promise<HelperResponse> {
    const proc = this.ensureChild()
    const gen = this.generation
    if (this.fatalError) {
      return Promise.reject(this.fatalError)
    }
    const stdin = proc.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(
        new RootFSProtocolError('ROOTFS_HELPER_UNAVAILABLE', 'RootFS helper stdin is not writable'),
      )
    }

    this.seq += 1
    const id = String(this.seq)
    const payload = `${JSON.stringify({ id, ...reqBody })}\n`

    return new Promise<HelperResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id === id && this.pending.proc === proc && this.pending.generation === gen) {
          this.pending = null
          if (this.child === proc && this.generation === gen) {
            this.resetFrameBuffer()
            this.child = null
          }
          try { proc.kill('SIGKILL') } catch { /* ignore */ }
          reject(
            new RootFSProtocolError(
              'ROOTFS_HELPER_UNAVAILABLE',
              `RootFS helper timed out after ${this.requestTimeoutMs}ms on op=${reqBody.op}`,
            ),
          )
        }
      }, this.requestTimeoutMs)
      timer.unref?.()

      this.pending = { id, proc, generation: gen, resolve, reject, timer }

      stdin.write(payload, 'utf8', (writeErr) => {
        if (writeErr && this.pending?.id === id && this.pending.proc === proc && this.pending.generation === gen) {
          // Wait briefly for close/stdout fatal error if helper already wrote a structured error before exiting.
          setImmediate(() => {
            if (this.pending?.id === id && this.pending.proc === proc && this.pending.generation === gen) {
              const err =
                this.fatalError
                ?? new RootFSProtocolError(
                  'ROOTFS_HELPER_UNAVAILABLE',
                  `Failed writing to RootFS helper stdin: ${writeErr.message}`,
                )
              this.rejectPendingFor(proc, gen, err)
            }
          })
        }
      })
    })
  }

  async ping(): Promise<void> {
    const resp = await this.send({ op: 'ping' })
    if (!resp.pong) {
      throw new RootFSProtocolError('ROOTFS_HELPER_UNAVAILABLE', 'RootFS helper ping did not return pong')
    }
  }

  async stat(relPath: string): Promise<RootFSStatResult> {
    const resp = await this.send({ op: 'stat', relPath })
    return {
      exists: Boolean(resp.exists),
      isRegular: Boolean(resp.isRegular),
      isDir: Boolean(resp.isDir),
      isSymlink: Boolean(resp.isSymlink),
      size: typeof resp.size === 'number' ? resp.size : 0,
    }
  }

  async read(relPath: string, maxBytes: number): Promise<Buffer | null> {
    const resp = await this.send({ op: 'read', relPath, maxBytes })
    if (!resp.exists) return null
    return Buffer.from(resp.dataBase64 ?? '', 'base64')
  }

  async writeAtomic(
    relDir: string,
    relName: string,
    data: Buffer,
    mode: number = 0o600,
    createDirs: boolean = true,
  ): Promise<void> {
    await this.send({
      op: 'write_atomic',
      relDir,
      relName,
      dataBase64: data.toString('base64'),
      mode,
      createDirs,
    })
  }

  async remove(relPath: string): Promise<boolean> {
    const resp = await this.send({ op: 'remove', relPath })
    return Boolean(resp.removed)
  }

  async listDir(relDir: string = ''): Promise<RootFSListDirResult> {
    const resp = await this.send({ op: 'list_dir', relDir })
    return {
      exists: Boolean(resp.exists),
      entries: Array.isArray(resp.entries) ? resp.entries : [],
    }
  }

  /**
   * Gracefully shuts down the helper by closing stdin (triggering clean EOF exit 0)
   * and waiting for process exit so zero helper processes linger.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.lifecycle = 'closing'
    this.closePromise = this.queue.then(() => this.shutdown()).finally(() => { this.lifecycle = 'closed' })
    return this.closePromise
  }

  private async shutdown(): Promise<void> {
    const proc = this.child
    if (!proc) {
      return
    }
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
      }, 2000)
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

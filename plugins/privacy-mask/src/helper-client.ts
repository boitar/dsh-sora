/**
 * Persistent multiplexed stdio JSON-lines IPC client for
 * `dsh-sora --internal-redact-helper`.
 *
 * Responsibilities:
 * - Launches `<helperBin> --internal-redact-helper [--model-dir <dir>]` lazily
 *   on demand when `DSH_SORA_REDACT_HELPER` (or explicit `helperBin`) is set.
 * - Multiplexes concurrent JSON-lines requests with bounded backpressure-aware
 *   write queues, pre-send frame limits (16 MiB), timeout, and `AbortSignal`.
 * - Synchronizes `hmacKeyHex` + full masking policy + `localModel` settings via
 *   `configure` (automatically replayed on child restart so Go & Node never drift).
 * - Exposes strongly-typed helpers for `ping`, `configure`, `scanMask`,
 *   `sessionReset`, `modelStatus`, `modelDownload`, `modelCancel`,
 *   `modelImport`, `modelDelete`, and clean shutdown (`close`).
 *
 * @module @dsh-sora/dsh-privacy-mask/helper-client
 */

import { spawn, type ChildProcess } from 'node:child_process'
import type { PrivacyMaskConfig } from './config.ts'
import type { DetectionSource } from './detector.ts'

export const MAX_REDACT_FRAME_BYTES = 16 * 1024 * 1024 // 16 MiB
export const MAX_REDACT_WRITE_QUEUE_ENTRIES = 64
export const MAX_REDACT_WRITE_QUEUE_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DEFAULT_REDACT_REQUEST_TIMEOUT_MS = 15_000
const MAX_RESTARTS_IN_WINDOW = 3
const RESTART_WINDOW_MS = 30_000
const CRASH_COOLDOWN_MS = 10_000

export type RedactHelperErrorPhase =
  | 'NOT_DISPATCHED'
  | 'DISPATCHED_UNKNOWN'
  | 'CANCELLED'
  | 'CLOSED'
  | 'APPLICATION'

export class RedactHelperError extends Error {
  readonly code: string
  readonly phase: RedactHelperErrorPhase
  readonly transportFailure: boolean

  constructor(
    code: string,
    message: string,
    phase: RedactHelperErrorPhase = 'APPLICATION',
  ) {
    super(message)
    this.name = 'RedactHelperError'
    this.code = code
    this.phase = phase
    this.transportFailure = phase === 'NOT_DISPATCHED' || phase === 'DISPATCHED_UNKNOWN'
  }
}

export interface RedactHelperCustomRule {
  readonly kind: string
  readonly mode: 'prefix' | 'regex'
  readonly pattern: string
}

export interface RedactHelperLocalModelConfig {
  readonly enabled: boolean
  readonly modelDir: string
  readonly sourceMode: 'huggingface' | 'custom_url'
  readonly customBaseUrl: string
  readonly minScore: number
  readonly timeoutMs: number
}

export interface RedactHelperConfigurePayload {
  readonly enabled?: boolean
  readonly maskSecrets?: boolean
  readonly maskPersonal?: boolean
  readonly keepKeyForm?: boolean
  readonly kinds?: Readonly<Record<string, boolean>>
  readonly words?: readonly string[]
  readonly wordsAnyCase?: boolean
  readonly wordsWhole?: boolean
  readonly rules?: readonly RedactHelperCustomRule[]
  readonly actions?: Readonly<Record<string, string>>
  readonly allowList?: readonly string[]
  readonly allowHashes?: readonly string[]
  readonly hmacKeyHex?: string
  readonly localModel?: RedactHelperLocalModelConfig
}

export interface RedactHelperPingResult {
  readonly pong: boolean
  readonly version: string
  readonly platform: string
  readonly arch: string
  readonly modelLoaded: boolean
  readonly modelDir: string
}

export interface RedactHelperScanItem {
  readonly id: string
  readonly text: string
  readonly skipModel?: boolean
}

export interface RedactHelperScanMaskPayload {
  readonly sessionId: string
  readonly items: readonly RedactHelperScanItem[]
  readonly preview?: boolean
  readonly override?: 'inherit' | 'on' | 'off'
  readonly configOverride?: RedactHelperConfigurePayload
}

export interface RedactHelperScanHit {
  readonly itemId: string
  readonly kind: string
  readonly placeholder: string
  readonly shape: boolean
  readonly by: DetectionSource
  readonly action: 'mask' | 'warn' | 'block'
  readonly head: string
  readonly len: number
}

export interface RedactHelperScanMaskResult {
  readonly items: readonly RedactHelperScanItem[]
  readonly hits: readonly RedactHelperScanHit[]
  readonly blockedKinds: readonly string[]
  readonly rulesOnly: boolean
  readonly phToRaw: Readonly<Record<string, string>>
}

export interface LocalModelFileStatus {
  readonly name: string
  readonly exists: boolean
  readonly size: number
  readonly expectedSize: number
  readonly sha256Ok: boolean
}

export interface LocalModelDownloadProgress {
  readonly doneBytes: number
  readonly totalBytes: number
  readonly currentFile: string
}

export interface LocalModelStatus {
  readonly modelDir: string
  readonly installed: boolean
  readonly verified: boolean
  readonly loaded: boolean
  readonly backend: string
  readonly totalBytes: number
  readonly expectedBytes: number
  readonly files: readonly LocalModelFileStatus[]
  readonly downloading: boolean
  readonly progress: LocalModelDownloadProgress
  readonly error?: string
}

export interface LocalModelDownloadRequest {
  readonly modelDir?: string
  readonly sourceMode?: 'huggingface' | 'custom_url'
  readonly customBaseUrl?: string
  readonly async?: boolean
}

export interface LocalModelDownloadAsyncResult {
  readonly started: boolean
  readonly status: LocalModelStatus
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

interface PendingEntry {
  readonly id: string
  readonly op: string
  readonly proc: ChildProcess
  readonly generation: number
  readonly signal?: AbortSignal
  aborted: boolean
  dispatched: boolean
  queueItem?: QueuedWrite
  readonly resolve: (data: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort: () => void
}

interface QueuedWrite {
  readonly proc: ChildProcess
  readonly gen: number
  readonly frame: string
  readonly frameBytes: number
  readonly highPriority: boolean
  readonly entry?: PendingEntry
  invalidated: boolean
  readonly onBeforeWrite?: () => void
  readonly onWriteError?: (err: Error) => void
}

export interface RedactHelperCallOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly highPriority?: boolean
}

export interface RedactHelperClientOptions {
  readonly helperBin?: string
  readonly defaultModelDir?: string
  readonly requestTimeoutMs?: number
  readonly maxFrameBytes?: number
  readonly maxWriteQueueEntries?: number
  readonly maxWriteQueueBytes?: number
  readonly spawnImpl?: typeof spawn
}

/**
 * Convert Node's `PrivacyMaskConfig` + derived HMAC subkey into the Go helper's
 * `ConfigurePayload` contract.
 */
export function buildHelperConfigurePayload(
  config: PrivacyMaskConfig,
  hmacKeyHex: string,
  resolvedModelDir: string,
): RedactHelperConfigurePayload {
  const kinds: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(config.kinds)) {
    kinds[k.toLowerCase()] = Boolean(v)
  }
  const actions: Record<string, string> = {}
  for (const [k, v] of Object.entries(config.actions)) {
    if (v === 'warn' || v === 'block' || v === 'mask') {
      const upper = k.toUpperCase()
      actions[upper] = v
      if (upper === 'CUSTOM_WORD') {
        actions.TERM = v
      } else if (upper === 'TERM') {
        actions.CUSTOM_WORD = v
      }
    }
  }
  return {
    enabled: config.enabled,
    maskSecrets: config.maskSecrets,
    maskPersonal: config.maskPersonal,
    keepKeyForm: config.keepKeyForm,
    kinds,
    words: [...config.words],
    wordsAnyCase: config.wordsAnyCase,
    wordsWhole: config.wordsWhole,
    rules: config.rules.map((r) => ({ kind: r.kind, mode: r.mode, pattern: r.pattern })),
    actions,
    allowList: [...config.allowList],
    allowHashes: config.allowHashes.map((h) => h.hash),
    hmacKeyHex,
    localModel: {
      enabled: config.localModel.enabled,
      modelDir: resolvedModelDir,
      sourceMode: config.localModel.sourceMode,
      customBaseUrl: config.localModel.customBaseUrl,
      minScore: config.localModel.minScore,
      timeoutMs: config.localModel.timeoutMs,
    },
  }
}

export class RedactHelperClient {
  readonly helperBin: string
  readonly defaultModelDir: string
  readonly requestTimeoutMs: number
  readonly maxFrameBytes: number
  readonly maxWriteQueueEntries: number
  readonly maxWriteQueueBytes: number
  private readonly spawnImpl: typeof spawn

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

  private desiredConfig: RedactHelperConfigurePayload | null = null
  private desiredConfigGeneration = 0
  private appliedConfigGeneration = 0
  private appliedChildGen = 0
  private inflightSync: { readonly childGen: number; readonly configGen: number; readonly promise: Promise<void> } | null = null

  private priorityWriteQueue: QueuedWrite[] = []
  private normalWriteQueue: QueuedWrite[] = []
  private priorityQueueBytes = 0
  private normalQueueBytes = 0
  private flushingWrites = false

  constructor(options: RedactHelperClientOptions = {}) {
    const rawBin = options.helperBin !== undefined ? options.helperBin : (process.env.DSH_SORA_REDACT_HELPER ?? '')
    this.helperBin = typeof rawBin === 'string' && rawBin.trim().length > 0 ? rawBin.trim() : ''
    this.defaultModelDir = typeof options.defaultModelDir === 'string' ? options.defaultModelDir.trim() : ''
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REDACT_REQUEST_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_REDACT_FRAME_BYTES
    this.maxWriteQueueEntries = options.maxWriteQueueEntries ?? MAX_REDACT_WRITE_QUEUE_ENTRIES
    this.maxWriteQueueBytes = options.maxWriteQueueBytes ?? MAX_REDACT_WRITE_QUEUE_BYTES
    this.spawnImpl = options.spawnImpl ?? spawn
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

  get lastErrorMessage(): string | null {
    return this.lastError
  }

  /**
   * Record the latest policy snapshot and hot-sync it to the helper if running
   * (or lazily upon the next call if not yet spawned).
   */
  setDesiredConfig(payload: RedactHelperConfigurePayload): void {
    this.desiredConfig = payload
    this.desiredConfigGeneration += 1
  }

  async syncConfig(payload?: RedactHelperConfigurePayload, opts?: RedactHelperCallOptions): Promise<void> {
    if (payload) {
      this.setDesiredConfig(payload)
    }
    if (!this.isConfigured || this.lifecycle !== 'open' || !this.desiredConfig) {
      return
    }
    const proc = this.ensureChild()
    const childGen = this.generation
    const targetConfigGen = this.desiredConfigGeneration

    if (this.appliedChildGen === childGen && this.appliedConfigGeneration === targetConfigGen) {
      return
    }
    if (
      this.inflightSync &&
      this.inflightSync.childGen === childGen &&
      this.inflightSync.configGen === targetConfigGen
    ) {
      return this.inflightSync.promise
    }

    const snapshot = this.desiredConfig
    const prevPromise = this.inflightSync?.promise ?? Promise.resolve()
    const syncPromise = prevPromise
      .catch(() => undefined)
      .then(async () => {
        if (this.lifecycle !== 'open') return
        const liveProc = this.ensureChild()
        const liveChildGen = this.generation
        if (this.appliedChildGen === liveChildGen && this.appliedConfigGeneration >= targetConfigGen) {
          return
        }
        const latestSnapshot = this.desiredConfig ?? snapshot
        const latestConfigGen = this.desiredConfigGeneration
        await this.rawCall<RedactHelperPingResult>('configure', latestSnapshot, {
          timeoutMs: opts?.timeoutMs ?? 8_000,
          signal: opts?.signal,
          highPriority: true,
        })
        if (this.child === liveProc && this.generation === liveChildGen) {
          this.appliedChildGen = liveChildGen
          this.appliedConfigGeneration = Math.max(this.appliedConfigGeneration, latestConfigGen)
        }
      })
      .finally(() => {
        if (this.inflightSync?.promise === syncPromise) {
          this.inflightSync = null
        }
      })

    this.inflightSync = { childGen, configGen: targetConfigGen, promise: syncPromise }
    return syncPromise
  }

  private async ensureConfigSynced(opts?: RedactHelperCallOptions): Promise<void> {
    if (!this.desiredConfig) return
    const proc = this.ensureChild()
    const childGen = this.generation
    if (
      this.child === proc &&
      this.appliedChildGen === childGen &&
      this.appliedConfigGeneration === this.desiredConfigGeneration
    ) {
      return
    }
    await this.syncConfig(undefined, opts)
    // Guard against a crash-restart race right as sync finished: verify active child has applied generation.
    if (
      this.lifecycle === 'open' &&
      this.desiredConfig &&
      (this.appliedChildGen !== this.generation || this.appliedConfigGeneration !== this.desiredConfigGeneration)
    ) {
      await this.syncConfig(undefined, opts)
    }
  }

  async ping(opts?: RedactHelperCallOptions): Promise<RedactHelperPingResult> {
    return this.rawCall<RedactHelperPingResult>('ping', undefined, {
      timeoutMs: opts?.timeoutMs ?? 5_000,
      signal: opts?.signal,
    })
  }

  async configure(
    payload: RedactHelperConfigurePayload,
    opts?: RedactHelperCallOptions,
  ): Promise<RedactHelperPingResult> {
    this.setDesiredConfig(payload)
    const targetConfigGen = this.desiredConfigGeneration
    const proc = this.ensureChild()
    const childGen = this.generation
    const res = await this.rawCall<RedactHelperPingResult>('configure', payload, {
      timeoutMs: opts?.timeoutMs ?? 8_000,
      signal: opts?.signal,
      highPriority: true,
    })
    if (this.child === proc && this.generation === childGen) {
      this.appliedChildGen = childGen
      this.appliedConfigGeneration = Math.max(this.appliedConfigGeneration, targetConfigGen)
    }
    return res
  }

  async scanMask(
    payload: RedactHelperScanMaskPayload,
    opts?: RedactHelperCallOptions,
  ): Promise<RedactHelperScanMaskResult> {
    await this.ensureConfigSynced(opts)
    return this.rawCall<RedactHelperScanMaskResult>('scan_mask', payload, opts)
  }

  async sessionReset(sessionId?: string, opts?: RedactHelperCallOptions): Promise<void> {
    if (!this.child || this.child.exitCode !== null || this.child.killed) return
    await this.rawCall('session_reset', sessionId ? { sessionId } : {}, {
      timeoutMs: opts?.timeoutMs ?? 5_000,
      signal: opts?.signal,
    })
  }

  async modelStatus(modelDir?: string, opts?: RedactHelperCallOptions): Promise<LocalModelStatus> {
    await this.ensureConfigSynced(opts)
    return this.rawCall<LocalModelStatus>(
      'model_status',
      modelDir ? { modelDir } : {},
      {
        timeoutMs: opts?.timeoutMs ?? 10_000,
        signal: opts?.signal,
        highPriority: true,
      },
    )
  }

  async modelDownload(
    payload: LocalModelDownloadRequest,
    opts?: RedactHelperCallOptions,
  ): Promise<LocalModelDownloadAsyncResult | LocalModelStatus> {
    await this.ensureConfigSynced(opts)
    const isAsync = payload.async !== false
    return this.rawCall<LocalModelDownloadAsyncResult | LocalModelStatus>(
      'model_download',
      {
        ...(payload.modelDir ? { modelDir: payload.modelDir } : {}),
        ...(payload.sourceMode ? { sourceMode: payload.sourceMode } : {}),
        ...(payload.customBaseUrl !== undefined ? { customBaseUrl: payload.customBaseUrl } : {}),
        async: isAsync,
      },
      {
        timeoutMs: opts?.timeoutMs ?? (isAsync ? 10_000 : 120_000),
        signal: opts?.signal,
      },
    )
  }

  async modelCancel(
    opts?: RedactHelperCallOptions,
  ): Promise<{ readonly cancelled: boolean; readonly status: LocalModelStatus }> {
    if (!this.child || this.child.exitCode !== null || this.child.killed) {
      const status = await this.modelStatus(undefined, opts)
      return { cancelled: false, status }
    }
    return this.rawCall<{ readonly cancelled: boolean; readonly status: LocalModelStatus }>(
      'model_cancel',
      {},
      {
        timeoutMs: opts?.timeoutMs ?? 5_000,
        signal: opts?.signal,
        highPriority: true,
      },
    )
  }

  async modelImport(
    payload: { readonly sourcePath: string; readonly modelDir?: string },
    opts?: RedactHelperCallOptions,
  ): Promise<LocalModelStatus> {
    await this.ensureConfigSynced(opts)
    return this.rawCall<LocalModelStatus>('model_import', payload, {
      timeoutMs: opts?.timeoutMs ?? 60_000,
      signal: opts?.signal,
    })
  }

  async modelDelete(modelDir?: string, opts?: RedactHelperCallOptions): Promise<LocalModelStatus> {
    await this.ensureConfigSynced(opts)
    return this.rawCall<LocalModelStatus>('model_delete', modelDir ? { modelDir } : {}, {
      timeoutMs: opts?.timeoutMs ?? 10_000,
      signal: opts?.signal,
    })
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.lifecycle = 'closing'
    const proc = this.child
    const gen = this.generation

    this.closePromise = (async () => {
      this.clearWriteQueues()
      this.resetFrameBuffer()
      this.child = null
      this.childSpawned = false
      this.appliedChildGen = 0
      this.appliedConfigGeneration = 0
      this.inflightSync = null
      this.desiredConfig = null
      this.rejectAllFor(proc, gen, 'Redact helper client closed', false, 'CLOSED')

      if (proc && proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolveDone) => {
          let settled = false
          const finish = (): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolveDone()
          }
          const timer = setTimeout(() => {
            try { proc.stdout?.destroy() } catch { /* ignore */ }
            try { proc.stderr?.destroy() } catch { /* ignore */ }
            try { proc.stdin?.destroy() } catch { /* ignore */ }
            try { proc.kill('SIGKILL') } catch { /* ignore */ }
            finish()
          }, 1500)
          timer.unref?.()
          proc.once('close', finish)
          proc.once('exit', finish)
          try {
            proc.stdin?.end()
          } catch {
            try { proc.kill('SIGKILL') } catch { /* ignore */ }
            finish()
          }
        })
      }
      this.lifecycle = 'closed'
    })()

    return this.closePromise
  }

  private resetFrameBuffer(): void {
    this.frameChunks = []
    this.frameBytes = 0
  }

  private clearWriteQueues(): void {
    for (const item of this.priorityWriteQueue) item.invalidated = true
    for (const item of this.normalWriteQueue) item.invalidated = true
    this.priorityWriteQueue = []
    this.normalWriteQueue = []
    this.priorityQueueBytes = 0
    this.normalQueueBytes = 0
    this.flushingWrites = false
  }

  private invalidateQueueItem(item: QueuedWrite | undefined): void {
    if (!item || item.invalidated) return
    item.invalidated = true
    const queue = item.highPriority ? this.priorityWriteQueue : this.normalWriteQueue
    const idx = queue.indexOf(item)
    if (idx !== -1) {
      queue.splice(idx, 1)
      if (item.highPriority) {
        this.priorityQueueBytes = Math.max(0, this.priorityQueueBytes - item.frameBytes)
      } else {
        this.normalQueueBytes = Math.max(0, this.normalQueueBytes - item.frameBytes)
      }
    }
  }

  private ensureChild(): ChildProcess {
    if (this.lifecycle !== 'open') {
      throw new RedactHelperError('REDACT_HELPER_CLOSED', 'Redact helper client is closed', 'CLOSED')
    }
    if (!this.helperBin) {
      throw new RedactHelperError('REDACT_HELPER_UNAVAILABLE', 'DSH_SORA_REDACT_HELPER is not configured', 'NOT_DISPATCHED')
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }

    const now = Date.now()
    if (now < this.cooldownUntil) {
      throw new RedactHelperError(
        'REDACT_HELPER_UNAVAILABLE',
        `Redact helper is in cooldown (${this.lastError ?? 'recent crashes'})`,
        'NOT_DISPATCHED',
      )
    }
    this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts < RESTART_WINDOW_MS)
    if (this.restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
      this.cooldownUntil = now + CRASH_COOLDOWN_MS
      throw new RedactHelperError(
        'REDACT_HELPER_UNAVAILABLE',
        `Redact helper exceeded ${MAX_RESTARTS_IN_WINDOW} restarts in ${RESTART_WINDOW_MS}ms`,
        'NOT_DISPATCHED',
      )
    }
    this.restartTimestamps.push(now)

    this.resetFrameBuffer()
    this.stderrTail = ''
    this.clearWriteQueues()

    const args = ['--internal-redact-helper']
    if (this.defaultModelDir) {
      args.push('--model-dir', this.defaultModelDir)
    }

    let proc: ChildProcess
    try {
      proc = this.spawnImpl(this.helperBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      const msg = `Failed to spawn redact helper (${this.helperBin}): ${err instanceof Error ? err.message : String(err)}`
      this.lastError = msg
      throw new RedactHelperError('REDACT_HELPER_UNAVAILABLE', msg, 'NOT_DISPATCHED')
    }

    this.child = proc
    this.childSpawned = false
    const gen = ++this.generation
    this.appliedChildGen = 0
    this.appliedConfigGeneration = 0
    this.inflightSync = null

    const onProcessEnded = (reason: string, flushTrailing: boolean): void => {
      const isCurrent = this.child === proc && this.generation === gen
      const wasSpawned = isCurrent ? this.childSpawned : true
      if (isCurrent) {
        if (flushTrailing && this.frameBytes > 0 && this.frameBytes <= this.maxFrameBytes) {
          const buf =
            this.frameChunks.length === 1
              ? this.frameChunks[0]!
              : Buffer.concat(this.frameChunks, this.frameBytes)
          const trimmed = buf.toString('utf8').trim()
          if (trimmed) this.handleResponseLine(proc, gen, trimmed)
        }
        this.resetFrameBuffer()
        this.clearWriteQueues()
        this.child = null
        this.childSpawned = false
        this.appliedChildGen = 0
        this.appliedConfigGeneration = 0
        if (this.inflightSync?.childGen === gen) {
          this.inflightSync = null
        }
        if (this.lifecycle === 'open') {
          this.lastError = reason
        }
      }
      this.rejectAllFor(proc, gen, reason, wasSpawned)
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
      const next = this.stderrTail + chunk
      this.stderrTail = next.length > 2048 ? next.slice(next.length - 2048) : next
    })

    proc.stdin?.on('error', () => {
      // Handled by process error/exit/close events so EPIPE never crashes host.
    })

    proc.on('error', (err) => {
      onProcessEnded(`Redact helper process error: ${err.message}`, false)
    })

    proc.on('exit', (code, signal) => {
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''
      onProcessEnded(`Redact helper exited (code=${String(code)}, signal=${String(signal)})${detail}`, true)
    })

    proc.on('close', (code, signal) => {
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ''
      onProcessEnded(`Redact helper closed (code=${String(code)}, signal=${String(signal)})${detail}`, true)
    })

    return proc
  }

  private onStdoutChunk(proc: ChildProcess, gen: number, chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    let offset = 0
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl === -1) {
        const rest = buf.subarray(offset)
        this.frameBytes += rest.length
        if (this.frameBytes > this.maxFrameBytes) {
          this.resetFrameBuffer()
          try { proc.kill('SIGKILL') } catch { /* ignore */ }
          return
        }
        this.frameChunks.push(rest)
        return
      }
      const part = buf.subarray(offset, nl)
      this.frameBytes += part.length
      if (this.frameBytes <= this.maxFrameBytes) {
        this.frameChunks.push(part)
        const lineBuf =
          this.frameChunks.length === 1
            ? this.frameChunks[0]!
            : Buffer.concat(this.frameChunks, this.frameBytes)
        const line = lineBuf.toString('utf8').trim()
        this.resetFrameBuffer()
        if (line) {
          this.handleResponseLine(proc, gen, line)
        }
      } else {
        this.resetFrameBuffer()
      }
      offset = nl + 1
    }
  }

  private handleResponseLine(proc: ChildProcess, gen: number, line: string): void {
    let frame: HelperResponseFrame
    try {
      frame = JSON.parse(line) as HelperResponseFrame
    } catch {
      return
    }
    const id = typeof frame.id === 'string' ? frame.id : ''
    if (!id) return
    const entry = this.pending.get(id)
    if (!entry || entry.proc !== proc || entry.generation !== gen) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    entry.cleanupAbort()

    if (frame.ok) {
      entry.resolve(frame.data)
    } else {
      const code = frame.error?.code || 'REDACT_HELPER_ERROR'
      const message = frame.error?.message || 'Redact helper returned an error'
      entry.reject(new RedactHelperError(code, message, 'APPLICATION'))
    }
  }

  private rejectAllFor(
    proc: ChildProcess | null,
    gen: number,
    message: string,
    wasSpawned: boolean,
    forcedPhase?: RedactHelperErrorPhase,
  ): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (proc !== null && (entry.proc !== proc || entry.generation !== gen)) continue
      this.pending.delete(id)
      entry.aborted = true
      this.invalidateQueueItem(entry.queueItem)
      entry.queueItem = undefined
      clearTimeout(entry.timer)
      entry.cleanupAbort()
      const phase: RedactHelperErrorPhase =
        forcedPhase ?? (entry.dispatched && wasSpawned ? 'DISPATCHED_UNKNOWN' : 'NOT_DISPATCHED')
      const code = phase === 'CLOSED' ? 'REDACT_HELPER_CLOSED' : 'REDACT_HELPER_TRANSPORT'
      entry.reject(new RedactHelperError(code, message, phase))
    }
  }

  private canEnqueueWrite(frameBytes: number, highPriority: boolean): boolean {
    if (highPriority) {
      return (
        this.priorityWriteQueue.length < this.maxWriteQueueEntries &&
        this.priorityQueueBytes + frameBytes <= this.maxWriteQueueBytes
      )
    }
    return (
      this.normalWriteQueue.length < this.maxWriteQueueEntries &&
      this.normalQueueBytes + frameBytes <= this.maxWriteQueueBytes
    )
  }

  private enqueueWrite(job: QueuedWrite): void {
    if (job.highPriority) {
      this.priorityWriteQueue.push(job)
      this.priorityQueueBytes += job.frameBytes
    } else {
      this.normalWriteQueue.push(job)
      this.normalQueueBytes += job.frameBytes
    }
    if (!this.flushingWrites) {
      this.drainWriteQueue()
    }
  }

  private shiftNextWrite(): QueuedWrite | undefined {
    if (this.priorityWriteQueue.length > 0) {
      const item = this.priorityWriteQueue.shift()!
      this.priorityQueueBytes = Math.max(0, this.priorityQueueBytes - item.frameBytes)
      return item
    }
    if (this.normalWriteQueue.length > 0) {
      const item = this.normalWriteQueue.shift()!
      this.normalQueueBytes = Math.max(0, this.normalQueueBytes - item.frameBytes)
      return item
    }
    return undefined
  }

  private drainWriteQueue(): void {
    this.flushingWrites = true
    let waitingForDrain = false
    try {
      while (this.priorityWriteQueue.length > 0 || this.normalWriteQueue.length > 0) {
        const next = this.shiftNextWrite()
        if (!next || next.invalidated) continue

        if (next.entry && next.entry.aborted) {
          next.invalidated = true
          next.entry.queueItem = undefined
          continue
        }
        if (this.child !== next.proc || this.generation !== next.gen || this.lifecycle !== 'open') {
          next.invalidated = true
          if (next.entry) next.entry.queueItem = undefined
          next.onWriteError?.(new Error('Redact helper closed before write'))
          continue
        }
        const stdin = next.proc.stdin
        if (!stdin || stdin.destroyed || !stdin.writable) {
          next.invalidated = true
          if (next.entry) next.entry.queueItem = undefined
          next.onWriteError?.(new Error('Redact helper stdin is not writable'))
          continue
        }

        if (next.entry) next.entry.queueItem = undefined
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
          waitingForDrain = true
          stdin.once('drain', () => {
            this.flushingWrites = false
            this.drainWriteQueue()
          })
          break
        }
      }
    } finally {
      if (!waitingForDrain) {
        this.flushingWrites = false
      }
    }
  }

  private rawCall<T>(
    op: string,
    payload: unknown,
    opts: RedactHelperCallOptions = {},
  ): Promise<T> {
    if (this.lifecycle !== 'open') {
      return Promise.reject(new RedactHelperError('REDACT_HELPER_CLOSED', 'Redact helper client is closed', 'CLOSED'))
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new RedactHelperError('CANCELLED', `Redact helper op "${op}" aborted`, 'CANCELLED'))
    }

    let proc: ChildProcess
    try {
      proc = this.ensureChild()
    } catch (err) {
      return Promise.reject(err)
    }
    const gen = this.generation
    const id = `pm-${gen}-${++this.seq}`
    const frameObj: Record<string, unknown> = { id, op }
    if (payload !== undefined) frameObj.payload = payload
    const frame = `${JSON.stringify(frameObj)}\n`
    const frameBytes = Buffer.byteLength(frame, 'utf8')
    if (frameBytes > this.maxFrameBytes) {
      return Promise.reject(
        new RedactHelperError('FRAME_TOO_LARGE', `Request frame (${frameBytes} bytes) exceeds limit`, 'NOT_DISPATCHED'),
      )
    }
    const highPriority = opts.highPriority === true
    if (!this.canEnqueueWrite(frameBytes, highPriority)) {
      return Promise.reject(
        new RedactHelperError('BUSY', 'Redact helper write queue is full', 'NOT_DISPATCHED'),
      )
    }

    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanupAbort = (): void => {
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort)
        }
      }

      const timer = setTimeout(() => {
        const active = this.pending.get(id)
        if (!active) return
        this.pending.delete(id)
        active.aborted = true
        this.invalidateQueueItem(active.queueItem)
        active.queueItem = undefined
        cleanupAbort()
        rejectPromise(
          new RedactHelperError(
            'TIMEOUT',
            `Redact helper op "${op}" timed out after ${timeoutMs}ms`,
            active.dispatched ? 'DISPATCHED_UNKNOWN' : 'NOT_DISPATCHED',
          ),
        )
      }, timeoutMs)
      timer.unref?.()

      const entry: PendingEntry = {
        id,
        op,
        proc,
        generation: gen,
        signal: opts.signal,
        aborted: false,
        dispatched: false,
        resolve: (data) => resolvePromise(data as T),
        reject: rejectPromise,
        timer,
        cleanupAbort,
      }

      const onAbort = (): void => {
        const active = this.pending.get(id)
        if (!active) return
        this.pending.delete(id)
        active.aborted = true
        this.invalidateQueueItem(active.queueItem)
        active.queueItem = undefined
        clearTimeout(active.timer)
        cleanupAbort()
        rejectPromise(new RedactHelperError('CANCELLED', `Redact helper op "${op}" aborted`, 'CANCELLED'))
      }
      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }

      const job: QueuedWrite = {
        proc,
        gen,
        frame,
        frameBytes,
        highPriority,
        entry,
        invalidated: false,
        onBeforeWrite: () => {
          entry.dispatched = true
        },
        onWriteError: (err) => {
          const active = this.pending.get(id)
          if (!active) return
          this.pending.delete(id)
          active.aborted = true
          clearTimeout(active.timer)
          cleanupAbort()
          rejectPromise(new RedactHelperError('REDACT_HELPER_TRANSPORT', err.message, 'NOT_DISPATCHED'))
        },
      }
      entry.queueItem = job
      this.pending.set(id, entry)
      this.enqueueWrite(job)
    })
  }
}

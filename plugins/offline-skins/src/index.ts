/**
 * `@dsh-sora/dsh-offline-skins` — DSH v0.2.2-rc.5 Host plugin.
 *
 * Exposes four strict fail-closed owner-authenticated endpoints via the upstream
 * single-argument `webServer.register({ kind, path, handler })` Node HTTP
 * (`IncomingMessage`, `ServerResponse`) contract:
 * - `GET/HEAD /api/dsh-sora/offline-skins/catalog`: 10 WCAG builtin themes +
 *   validated pure-JSON `$DSH_HOME/skins/*.json` extensions + `skippedFiles`.
 * - `GET/HEAD/PUT /api/dsh-sora/offline-skins/state`: persisted active theme,
 *   custom 4-color OKLab palette, and custom background display parameters
 *   stored atomically (`0600`) at `$DSH_HOME/offline-skins-state.json`.
 * - `PUT/DELETE /api/dsh-sora/offline-skins/background`: upload/clear local
 *   custom background image (`$DSH_HOME/skins/backgrounds/custom-bg.<ext>`),
 *   magic-byte verified (PNG/JPEG/WebP/GIF) and bounded to 16 MiB.
 * - `GET/HEAD /api/dsh-sora/offline-skins/background/current`: serve the active
 *   custom background with `ETag`, `304`, sandbox CSP, and revision-gated cache.
 *
 * @module @dsh-sora/dsh-offline-skins
 */

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  CUSTOM_BG_FILENAME_RE,
  DEFAULT_BACKGROUND_SETTINGS,
  MAX_BACKGROUND_IMAGE_BYTES,
  backgroundFileIdentityMatches,
  cleanupBackgroundFiles,
  detectImageMagic,
  etagMatches,
  isWithinRealRoot,
  readBoundedBinaryBody,
  readBoundedBinaryFile,
  readBoundedBinaryFileWithMeta,
  statBoundedBinaryFile,
  validateBackgroundSettingsUpdate,
  validatePersistedBackgroundState,
  verifyBackgroundDirChain,
  verifyDirectoryChainNoSymlinks,
  writeBackgroundImageAtomic,
  type CustomBackgroundState,
  type VerifiedBackgroundFileMeta,
} from './background-store.ts'
import {
  derivePaletteTokens,
  normalizeReadingWidthPx,
  validateCorePalette,
  validatePaletteContrast,
  type CorePalette,
  type MotionPreference,
  type ReadingWidthPreference,
} from './color-engine.ts'
import {
  scanLocalJsonThemes,
  type LocalJsonTheme,
  type SkippedSkinFile,
} from './skin-loader.ts'
import {
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  DEFAULT_DARK_THEME_ID,
  MINIMAL_SHELL_CSS,
  getBuiltinThemeById,
  renderAllBuiltinThemesCss,
  resolveMigratedThemeId,
  type BuiltinThemeDefinition,
} from './themes.ts'

export * from './background-store.ts'
export * from './color-engine.ts'
export * from './skin-loader.ts'
export * from './themes.ts'

export const name = 'dsh-sora-offline-skins'
export const API_CATALOG_PATH = '/api/dsh-sora/offline-skins/catalog'
export const API_STATE_PATH = '/api/dsh-sora/offline-skins/state'
export const API_BACKGROUND_PATH = '/api/dsh-sora/offline-skins/background'
export const API_BACKGROUND_CURRENT_PATH = '/api/dsh-sora/offline-skins/background/current'
export const STATE_FILENAME = 'offline-skins-state.json'
export const MAX_STATE_BODY_BYTES = 64 * 1024 // 64 KiB
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

export interface PersistedAppearanceState {
  readonly version: 2
  readonly activeThemeId: string
  readonly customPalette: CorePalette | null
  readonly background: CustomBackgroundState | null
  readonly motion?: MotionPreference
  readonly readingWidth?: ReadingWidthPreference
  readonly readingWidthPx?: number | null
  readonly updatedAt: string
}

export interface OfflineSkinsPluginConfig {
  readonly dshHome?: string
  readonly offlineOnly?: boolean
  readonly defaultTheme?: string
  readonly bodyReadTimeoutMs?: number
  readonly maxBackgroundBytes?: number
}

export type HostHttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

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

export interface WebServerRouteSpec {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: HostHttpHandler
}

export interface WebServerLike {
  register(route: WebServerRouteSpec): () => void
}

export interface OfflineSkinsHostContext {
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (child: OfflineSkinsHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

export interface OfflineSkinsCatalogPayload {
  readonly offlineOnly: true
  readonly defaultTheme: string
  readonly themes: readonly BuiltinThemeDefinition[]
  readonly localThemes: readonly LocalJsonTheme[]
  readonly skippedFiles: readonly SkippedSkinFile[]
  readonly truncated: boolean
  readonly truncatedCount?: number
  readonly minimalShellCss: string
  readonly themesCss: string
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(body))
}

function sendJsonAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const terminate = (): void => {
    try {
      req.destroy()
    } catch {
      // ignore
    }
    try {
      req.socket?.destroy()
    } catch {
      // ignore
    }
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
  res.end(JSON.stringify(body), () => {
    terminate()
  })
}

function sendHeadOk(res: ServerResponse): void {
  if (res.writableEnded) return
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end()
}

function resolveDshHome(config: OfflineSkinsPluginConfig): string {
  if (typeof config.dshHome === 'string' && config.dshHome.trim()) {
    return resolve(config.dshHome.trim())
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return resolve(process.env.DSH_HOME.trim())
  }
  return join(homedir(), '.dsh')
}

function resolveConnection(
  wsCtx: OfflineSkinsHostContext,
  rootCtx: OfflineSkinsHostContext,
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
 * Strict fail-closed owner admission check aligned with upstream
 * `@deepseek-ai/dsh-client-connection`:
 * - Missing `connection`, missing `admit()`, or thrown error -> 503
 * - `{ rejection: 401 | 403 }` -> 401 / 403
 * - Missing or non-'owner' principal -> 403
 */
export function enforceSkinsOwnerAdmission(
  conn: ConnectionServiceLike | undefined,
  req: IncomingMessage,
): { readonly status: number; readonly error: string } | null {
  if (!conn || typeof conn.admit !== 'function') {
    return { status: 503, error: 'Connection admission service unavailable' }
  }
  let admission: ConnectionAdmissionResult
  try {
    admission = conn.admit(req)
  } catch {
    return { status: 503, error: 'Connection admission service unavailable' }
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

export interface AtomicWriteJsonHandleLike {
  stat(opts: { bigint: true }): Promise<{ isFile(): boolean; dev: bigint; ino: bigint }>
  writeFile(data: string, encoding: BufferEncoding): Promise<void>
  sync(): Promise<void>
  close(): Promise<void>
}

export interface AtomicWriteJsonDeps {
  readonly open?: (path: string, flags: number, mode: number) => Promise<AtomicWriteJsonHandleLike>
  readonly lstat?: (path: string, opts: { bigint: true }) => Promise<{ isSymbolicLink(): boolean; isFile(): boolean; dev: bigint; ino: bigint }>
  readonly realpath?: (path: string) => Promise<string>
  readonly chmod?: (path: string, mode: number) => Promise<void>
  readonly rename?: (oldPath: string, newPath: string) => Promise<void>
  readonly unlink?: (path: string) => Promise<void>
  readonly noFollowFlag?: number
}

/**
 * Atomically write JSON state with full-chain symlink rejection, `realpath`
 * containment verification, `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` `0o600`
 * temp file creation, `bigint (dev, ino)` handle identity verification (including
 * platforms without `O_NOFOLLOW`), `fsync`, and atomic `rename`.
 */
export async function atomicWriteJsonFile(
  targetPath: string,
  payload: unknown,
  options?: { readonly rootDir?: string; readonly deps?: AtomicWriteJsonDeps },
): Promise<void> {
  const resolvedTarget = resolve(targetPath)
  const dir = dirname(resolvedTarget)
  const fileName = basename(resolvedTarget)
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new Error(`Invalid state target filename: ${targetPath}`)
  }

  const verified = await verifyDirectoryChainNoSymlinks(dir, {
    create: true,
    label: 'state',
    ...(options?.rootDir ? { rootBoundary: options.rootDir } : {}),
  })
  if (!verified) {
    throw new Error(`Unable to verify state directory: ${dir}`)
  }
  const { realDir, realBoundary } = verified
  const safeTargetPath = join(realDir, fileName)

  const deps = options?.deps
  const openFn = deps?.open ?? ((p: string, flags: number, mode: number) => open(p, flags, mode))
  const lstatFn = deps?.lstat ?? ((p: string, opts: { bigint: true }) => lstat(p, opts))
  const realpathFn = deps?.realpath ?? realpath
  const chmodFn = deps?.chmod ?? chmod
  const renameFn = deps?.rename ?? rename
  const unlinkFn = deps?.unlink ?? unlink
  const defaultNoFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const noFollowFlag = deps?.noFollowFlag ?? defaultNoFollow

  const assertTargetNotSymlink = async (): Promise<void> => {
    try {
      const targetLst = await lstatFn(safeTargetPath, { bigint: true })
      if (targetLst.isSymbolicLink()) {
        throw new Error(`Symbolic links are not permitted as state target: ${safeTargetPath}`)
      }
      if (!targetLst.isFile()) {
        throw new Error(`State target is not a regular file: ${safeTargetPath}`)
      }
      if (noFollowFlag === 0) {
        const realTarget = await realpathFn(safeTargetPath)
        if (!isWithinRealRoot(realBoundary, realTarget)) {
          throw new Error('State target escapes root boundary')
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
  }

  await assertTargetNotSymlink()

  const tmpPath = join(realDir, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag

  let fd: AtomicWriteJsonHandleLike | null = null
  let createdTmpSafely = false
  try {
    try {
      fd = await openFn(tmpPath, flags, 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw new Error('Symbolic links are not permitted for state temp file')
      }
      throw err
    }

    // Cross-check opened handle identity against lstat(tmpPath) using bigint (dev, ino)
    // and verify realpath containment (essential on Windows where O_NOFOLLOW is 0).
    const fhStat = await fd.stat({ bigint: true })
    const tmpLst = await lstatFn(tmpPath, { bigint: true })
    if (!fhStat.isFile() || tmpLst.isSymbolicLink() || !tmpLst.isFile()) {
      throw new Error('State temp file is not a regular non-symlink file')
    }
    if (fhStat.dev !== tmpLst.dev || fhStat.ino !== tmpLst.ino) {
      throw new Error('State temp file identity changed during open')
    }
    const postTmpReal = await realpathFn(tmpPath)
    if (!isWithinRealRoot(realBoundary, postTmpReal)) {
      throw new Error('State temp file escapes root boundary')
    }
    createdTmpSafely = true

    await fd.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await fd.sync()
    await fd.close()
    fd = null
    if (process.platform !== 'win32') {
      await chmodFn(tmpPath, 0o600)
    }

    // Re-verify parent directory containment and target file non-symlink right before rename.
    const liveParentReal = await realpathFn(dir)
    if (liveParentReal !== realDir || !isWithinRealRoot(realBoundary, liveParentReal)) {
      throw new Error('State directory changed or escaped root boundary before rename')
    }
    await assertTargetNotSymlink()

    await renameFn(tmpPath, safeTargetPath)
  } catch (err) {
    if (fd) {
      try {
        await fd.close()
      } catch {
        // ignore
      }
    }
    if (createdTmpSafely) {
      try {
        await unlinkFn(tmpPath)
      } catch {
        // ignore
      }
    }
    throw err
  }
}

type ReadBoundedJsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false
      readonly status: 400 | 408 | 413
      readonly error: string
      readonly closeConnection?: boolean
    }

export async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<ReadBoundedJsonBodyResult> {
  const contentLen = req.headers['content-length']
  if (contentLen !== undefined) {
    const rawLen = Array.isArray(contentLen) ? contentLen[0] : contentLen
    const n = Number(rawLen)
    if (Number.isFinite(n) && n > maxBytes) {
      req.pause()
      return {
        ok: false,
        status: 413,
        error: `Payload exceeds ${maxBytes} bytes`,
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

    const finish = (result: ReadBoundedJsonBodyResult): void => {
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
          error: `Payload exceeds ${maxBytes} bytes`,
          closeConnection: true,
        })
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      const text = Buffer.concat(chunks, total).toString('utf8')
      if (!text.trim()) {
        finish({ ok: false, status: 400, error: 'Empty body' })
        return
      }
      try {
        finish({ ok: true, value: JSON.parse(text) as unknown })
      } catch {
        finish({ ok: false, status: 400, error: 'Invalid JSON body' })
      }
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

export interface ValidateAppearanceStateOptions {
  /** Existing persisted state used when applying partial incremental patches (e.g. `{ motion }` or `{ background }`). */
  readonly existingState?: PersistedAppearanceState | null
  /** Allow reading historical persisted files whose custom palette predates strict contrast gates. */
  readonly allowLegacyUnreadable?: boolean
}

function sameOptionalCorePalette(a: CorePalette | null | undefined, b: CorePalette | null | undefined): boolean {
  if (!a || !b) return a === b
  return (
    a.appearance === b.appearance &&
    a.bg.toLowerCase() === b.bg.toLowerCase() &&
    a.bgElevated.toLowerCase() === b.bgElevated.toLowerCase() &&
    a.fg.toLowerCase() === b.fg.toLowerCase() &&
    a.accent.toLowerCase() === b.accent.toLowerCase()
  )
}

export function validateAppearanceStateUpdate(
  raw: unknown,
  serverBackground: CustomBackgroundState | null = null,
  fallbackMotion: MotionPreference = 'standard',
  options?: ValidateAppearanceStateOptions,
): { ok: true; state: PersistedAppearanceState } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'State payload must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  const existing = options?.existingState ?? null
  const allowLegacyUnreadable = Boolean(options?.allowLegacyUnreadable)

  const hasActiveThemeId = obj.activeThemeId !== undefined
  const hasCustomPalette = obj.customPalette !== undefined
  const hasMotion = obj.motion !== undefined
  const hasBackground = obj.background !== undefined
  const hasReadingWidth = obj.readingWidth !== undefined
  const hasReadingWidthPx = obj.readingWidthPx !== undefined

  // Support true partial incremental updates (e.g. `{ motion: "off" }`, `{ readingWidth: "wide" }`,
  // `{ readingWidthPx: 920 }`, or `{ background: { ... } }`) without overwriting existing persisted
  // `activeThemeId`, `customPalette`, or legacy background opacity.
  const isPartialPatch =
    !hasActiveThemeId &&
    !hasCustomPalette &&
    existing !== null &&
    (hasMotion || hasBackground || hasReadingWidth || hasReadingWidthPx)

  let activeThemeId: string
  let customPalette: CorePalette | null
  if (isPartialPatch) {
    activeThemeId = existing.activeThemeId
    customPalette = existing.customPalette
  } else {
    if (typeof obj.activeThemeId !== 'string' || !obj.activeThemeId.trim() || obj.activeThemeId.length > 80) {
      return { ok: false, error: 'activeThemeId must be a non-empty string' }
    }
    activeThemeId = obj.activeThemeId.trim()
    if (obj.customPalette === undefined) {
      if (activeThemeId === CUSTOM_THEME_ID) {
        return { ok: false, error: 'customPalette is required when activeThemeId is "custom"' }
      }
      // Preserve existing persisted customPalette verbatim when caller omits it
      // while switching to a builtin/local theme (never erase legacy disk config).
      customPalette = existing ? existing.customPalette : null
    } else if (obj.customPalette === null) {
      customPalette = null
    } else {
      const validated = validateCorePalette(obj.customPalette)
      if (!validated.ok) return { ok: false, error: validated.error }
      customPalette = validated.palette
    }
    if (activeThemeId === CUSTOM_THEME_ID && !customPalette) {
      return { ok: false, error: 'customPalette is required when activeThemeId is "custom"' }
    }
    const isKnownBuiltin = Boolean(getBuiltinThemeById(activeThemeId))
    const isLocalJson = activeThemeId.startsWith('local-') && /^local-[a-z0-9._-]{1,64}$/i.test(activeThemeId)
    if (!isKnownBuiltin && activeThemeId !== CUSTOM_THEME_ID && !isLocalJson) {
      return { ok: false, error: `Unsupported activeThemeId: ${activeThemeId}` }
    }

    if (!allowLegacyUnreadable && customPalette !== null) {
      const preservingLegacyOnOtherTheme =
        activeThemeId !== CUSTOM_THEME_ID &&
        existing !== null &&
        sameOptionalCorePalette(customPalette, existing.customPalette)
      if (!preservingLegacyOnOtherTheme) {
        const contrastCheck = validatePaletteContrast(derivePaletteTokens(customPalette))
        if (!contrastCheck.ok) {
          return { ok: false, error: contrastCheck.error }
        }
      }
    }
  }

  let motion: MotionPreference = existing?.motion ?? fallbackMotion
  if (obj.motion !== undefined && obj.motion !== null) {
    if (obj.motion !== 'standard' && obj.motion !== 'off') {
      return { ok: false, error: 'motion must be "standard" or "off"' }
    }
    motion = obj.motion
  }

  let readingWidth: ReadingWidthPreference = existing?.readingWidth ?? 'standard'
  if (obj.readingWidth !== undefined && obj.readingWidth !== null) {
    if (obj.readingWidth !== 'standard' && obj.readingWidth !== 'wide' && obj.readingWidth !== 'full') {
      return { ok: false, error: 'readingWidth must be "standard", "wide", or "full"' }
    }
    readingWidth = obj.readingWidth
  }

  let readingWidthPx: number | null = normalizeReadingWidthPx(existing?.readingWidthPx)
  if (obj.readingWidthPx !== undefined) {
    readingWidthPx = normalizeReadingWidthPx(obj.readingWidthPx)
  }

  // Always treat server-side background identity (`fileName`, `mimeType`, `revision`)
  // as authoritative and completely ignore any client-supplied metadata.
  // When `obj.background` is omitted, preserve `serverBackground` intact (including legacy opacity up to 0.45).
  let nextBackground: CustomBackgroundState | null = serverBackground
  if (obj.background !== undefined && obj.background !== null) {
    const checkedBg = validateBackgroundSettingsUpdate(
      obj.background,
      serverBackground ?? DEFAULT_BACKGROUND_SETTINGS,
      { allowLegacyOpacityRange: allowLegacyUnreadable },
    )
    if (!checkedBg.ok) {
      return { ok: false, error: checkedBg.error }
    }
    if (serverBackground) {
      nextBackground = {
        fileName: serverBackground.fileName,
        mimeType: serverBackground.mimeType,
        revision: serverBackground.revision,
        ...(serverBackground.fileIdentity ? { fileIdentity: serverBackground.fileIdentity } : {}),
        ...checkedBg.settings,
      }
    } else {
      nextBackground = null
    }
  }

  return {
    ok: true,
    state: {
      version: 2,
      activeThemeId,
      customPalette,
      background: nextBackground,
      motion,
      readingWidth,
      readingWidthPx,
      updatedAt: new Date().toISOString(),
    },
  }
}

export class OfflineSkinsStateStore {
  readonly dshHome: string
  readonly filePath: string
  readonly defaultThemeId: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(dshHome: string, defaultThemeId = DEFAULT_DARK_THEME_ID) {
    this.dshHome = resolve(dshHome)
    this.filePath = resolve(this.dshHome, STATE_FILENAME)
    this.defaultThemeId = resolveMigratedThemeId(defaultThemeId).themeId
  }

  private defaultState(): PersistedAppearanceState {
    return {
      version: 2,
      activeThemeId: this.defaultThemeId,
      customPalette: null,
      background: null,
      motion: 'standard',
      readingWidth: 'standard',
      readingWidthPx: null,
      updatedAt: new Date(0).toISOString(),
    }
  }

  async getState(): Promise<PersistedAppearanceState> {
    try {
      const verified = await verifyDirectoryChainNoSymlinks(this.dshHome, {
        create: false,
        label: 'state',
        rootBoundary: this.dshHome,
      })
      if (!verified) return this.defaultState()
      const safePath = join(verified.realDir, STATE_FILENAME)
      const st = await lstat(safePath)
      if (st.isSymbolicLink() || !st.isFile()) return this.defaultState()
      const raw = await readFile(safePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const bg =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? validatePersistedBackgroundState((parsed as Record<string, unknown>).background)
          : null
      const checked = validateAppearanceStateUpdate(parsed, bg, 'standard', {
        allowLegacyUnreadable: true,
      })
      if (checked.ok) {
        const updatedAt =
          typeof (parsed as { updatedAt?: unknown }).updatedAt === 'string'
            ? (parsed as { updatedAt: string }).updatedAt
            : checked.state.updatedAt
        return { ...checked.state, background: bg, updatedAt }
      }
    } catch {
      // Missing, symlinked, or corrupted file -> default state
    }
    return this.defaultState()
  }

  async enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeQueue.then(fn)
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  async saveState(next: PersistedAppearanceState): Promise<PersistedAppearanceState> {
    return this.enqueueWrite(async () => {
      await atomicWriteJsonFile(this.filePath, next, { rootDir: this.dshHome })
      return next
    })
  }

  async writeStateDirect(next: PersistedAppearanceState): Promise<PersistedAppearanceState> {
    await atomicWriteJsonFile(this.filePath, next, { rootDir: this.dshHome })
    return next
  }
}

export function apply(
  ctx: OfflineSkinsHostContext,
  config: OfflineSkinsPluginConfig = {},
): { readonly store: OfflineSkinsStateStore; readonly skinsDir: string } {
  const dshHome = resolveDshHome(config)
  const skinsDir = join(dshHome, 'skins')
  const defaultTheme = resolveMigratedThemeId(config.defaultTheme ?? DEFAULT_DARK_THEME_ID).themeId
  const bodyReadTimeoutMs = config.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  const maxBackgroundBytes = config.maxBackgroundBytes ?? MAX_BACKGROUND_IMAGE_BYTES
  const store = new OfflineSkinsStateStore(dshHome, defaultTheme)

  interface VerifiedBackgroundEtagCacheEntry {
    readonly canonicalPath: string
    readonly dev: bigint
    readonly ino: bigint
    readonly size: number
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
    readonly etag: string
    readonly contentType: string
  }
  let verifiedEtagCache: VerifiedBackgroundEtagCacheEntry | null = null
  const clearVerifiedEtagCache = (): void => {
    verifiedEtagCache = null
  }

  const mountWebServer = (wsCtx: OfflineSkinsHostContext): void => {
    const webServer =
      (typeof wsCtx.reflect?.get === 'function'
        ? (wsCtx.reflect.get('webServer') as WebServerLike | undefined)
        : undefined) ?? wsCtx.webServer
    if (!webServer || typeof webServer.register !== 'function') return

    const getConn = () => resolveConnection(wsCtx, ctx)

    const catalogHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD' })
          return
        }
        const scanned = await scanLocalJsonThemes(skinsDir)
        if (method === 'HEAD') {
          sendHeadOk(res)
          return
        }
        const payload: OfflineSkinsCatalogPayload = {
          offlineOnly: true,
          defaultTheme,
          themes: BUILTIN_THEMES,
          localThemes: scanned.themes,
          skippedFiles: scanned.skippedFiles,
          truncated: scanned.truncated,
          ...(typeof scanned.truncatedCount === 'number' ? { truncatedCount: scanned.truncatedCount } : {}),
          minimalShellCss: MINIMAL_SHELL_CSS,
          themesCss: renderAllBuiltinThemesCss(),
        }
        sendJson(res, 200, payload)
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    }

    const stateHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method === 'GET' || method === 'HEAD') {
          const state = await store.getState()
          if (method === 'HEAD') {
            sendHeadOk(res)
            return
          }
          sendJson(res, 200, state)
          return
        }
        if (method === 'PUT' || method === 'PATCH') {
          const parsed = await readBoundedJsonBody(req, MAX_STATE_BODY_BYTES, bodyReadTimeoutMs)
          if (!parsed.ok) {
            if (parsed.closeConnection) {
              sendJsonAndClose(req, res, parsed.status, { error: parsed.error })
            } else {
              sendJson(res, parsed.status, { error: parsed.error })
            }
            return
          }
          const outcome = await store.enqueueWrite(async () => {
            const existing = await store.getState()
            const validated = validateAppearanceStateUpdate(
              parsed.value,
              existing.background,
              existing.motion ?? 'standard',
              { existingState: existing },
            )
            if (!validated.ok) {
              return { ok: false as const, error: validated.error }
            }
            const saved = await store.writeStateDirect(validated.state)
            if (saved.background === null) {
              clearVerifiedEtagCache()
            }
            return { ok: true as const, state: saved }
          })
          if (!outcome.ok) {
            sendJson(res, 400, { error: outcome.error })
            return
          }
          sendJson(res, 200, outcome.state)
          return
        }
        sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD, PUT, PATCH' })
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    }

    const backgroundHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method === 'PUT') {
          const bodyRes = await readBoundedBinaryBody(req, maxBackgroundBytes, bodyReadTimeoutMs)
          if (!bodyRes.ok) {
            if (bodyRes.closeConnection) {
              sendJsonAndClose(req, res, bodyRes.status, { error: bodyRes.error })
            } else {
              sendJson(res, bodyRes.status, { error: bodyRes.error })
            }
            return
          }
          const detected = detectImageMagic(bodyRes.buffer)
          if (!detected) {
            sendJson(res, 415, { error: 'Unsupported media type: expected PNG, JPEG, WebP, or GIF image' })
            return
          }
          const saved = await store.enqueueWrite(async () => {
            clearVerifiedEtagCache()
            const written = await writeBackgroundImageAtomic(dshHome, bodyRes.buffer, detected)
            const existing = await store.getState()
            const prevSettings = existing.background
              ? {
                  opacity: existing.background.opacity,
                  blurPx: existing.background.blurPx,
                  surfaceOpacity: existing.background.surfaceOpacity,
                }
              : DEFAULT_BACKGROUND_SETTINGS
            const nextState: PersistedAppearanceState = {
              version: 2,
              activeThemeId: existing.activeThemeId,
              customPalette: existing.customPalette,
              background: {
                fileName: written.fileName,
                mimeType: written.mimeType,
                revision: written.revision,
                fileIdentity: written.fileIdentity,
                ...prevSettings,
              },
              motion: existing.motion ?? 'standard',
              readingWidth: existing.readingWidth ?? 'standard',
              readingWidthPx: normalizeReadingWidthPx(existing.readingWidthPx),
              updatedAt: new Date().toISOString(),
            }
            const committed = await store.writeStateDirect(nextState)
            clearVerifiedEtagCache()
            await cleanupBackgroundFiles(dshHome, committed.background?.fileName).catch(() => {})
            return committed
          })
          sendJson(res, 200, saved)
          return
        }

        if (method === 'DELETE') {
          const saved = await store.enqueueWrite(async () => {
            clearVerifiedEtagCache()
            const existing = await store.getState()
            const nextState: PersistedAppearanceState = {
              version: 2,
              activeThemeId: existing.activeThemeId,
              customPalette: existing.customPalette,
              background: null,
              motion: existing.motion ?? 'standard',
              readingWidth: existing.readingWidth ?? 'standard',
              readingWidthPx: normalizeReadingWidthPx(existing.readingWidthPx),
              updatedAt: new Date().toISOString(),
            }
            const committed = await store.writeStateDirect(nextState)
            clearVerifiedEtagCache()
            await cleanupBackgroundFiles(dshHome, committed.background?.fileName).catch(() => {})
            return committed
          })
          sendJson(res, 200, saved)
          return
        }

        sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'PUT, DELETE' })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const status = /Symbolic links are not permitted|escapes/i.test(msg) ? 403 : 500
        sendJson(res, status, { error: msg })
      }
    }

    const backgroundCurrentHandler: HostHttpHandler = async (req, res) => {
      try {
        const denied = enforceSkinsOwnerAdmission(getConn(), req)
        if (denied) {
          sendJson(res, denied.status, { error: denied.error })
          return
        }
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: `Method ${method} not allowed` }, { allow: 'GET, HEAD' })
          return
        }

        const state = await store.getState()
        const bg = state.background
        if (!bg || !CUSTOM_BG_FILENAME_RE.test(bg.fileName)) {
          clearVerifiedEtagCache()
          sendJson(res, 404, { error: 'No custom background configured' })
          return
        }

        const verifiedDir = await verifyBackgroundDirChain(dshHome, false)
        if (!verifiedDir) {
          clearVerifiedEtagCache()
          sendJson(res, 404, { error: 'Custom background file missing' })
          return
        }

        const fullPath = join(verifiedDir.realBgDir, bg.fileName)
        const parsedUrl = new URL(req.url ?? API_BACKGROUND_CURRENT_PATH, 'http://127.0.0.1')
        const versionQuery = parsedUrl.searchParams.get('v')

        // Always verify `(dev, ino, size, mtimeNs, ctimeNs)` via zero-body stat first (I6).
        let meta: VerifiedBackgroundFileMeta
        try {
          meta = await statBoundedBinaryFile(fullPath, maxBackgroundBytes, verifiedDir.realBgDir)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code === 'ENOENT') {
            clearVerifiedEtagCache()
            sendJson(res, 404, { error: 'Custom background file missing' })
            return
          }
          throw err
        }

        const identityIntact = backgroundFileIdentityMatches(bg.fileIdentity, meta)
        const cachedEntry =
          !identityIntact
          && verifiedEtagCache !== null
          && verifiedEtagCache.canonicalPath === fullPath
          && verifiedEtagCache.dev === meta.dev
          && verifiedEtagCache.ino === meta.ino
          && verifiedEtagCache.size === meta.size
          && verifiedEtagCache.mtimeNs === meta.mtimeNs
          && verifiedEtagCache.ctimeNs === meta.ctimeNs
          && verifiedEtagCache.contentType === bg.mimeType
            ? verifiedEtagCache
            : null

        if (identityIntact || cachedEntry !== null) {
          const etagToken = identityIntact ? bg.revision : cachedEntry!.etag
          const contentType = identityIntact ? bg.mimeType : cachedEntry!.contentType
          const cacheControl =
            identityIntact && versionQuery === bg.revision
              ? 'private, max-age=31536000, immutable'
              : 'no-store'
          const headers: Record<string, string> = {
            'content-type': contentType,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            etag: `"${etagToken}"`,
            'cache-control': cacheControl,
          }

          if (etagMatches(req.headers['if-none-match'], etagToken)) {
            res.writeHead(304, headers)
            res.end()
            return
          }
          if (method === 'HEAD') {
            res.writeHead(200, {
              ...headers,
              'content-length': String(meta.size),
            })
            res.end()
            return
          }

          let buf: Buffer
          try {
            buf = await readBoundedBinaryFile(fullPath, maxBackgroundBytes, verifiedDir.realBgDir)
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code
            if (code === 'ENOENT') {
              clearVerifiedEtagCache()
              sendJson(res, 404, { error: 'Custom background file missing' })
              return
            }
            throw err
          }

          res.writeHead(200, {
            ...headers,
            'content-length': String(buf.length),
          })
          res.end(buf)
          return
        }

        // File identity changed on disk (e.g. same-length in-place mutation modifying
        // mtimeNs/ctimeNs) or legacy state lacks stored fileIdentity: safely read the
        // live file, derive a fresh strong ETag from its actual SHA-256 content, and
        // cache the verified `(canonicalPath, dev, ino, size, mtimeNs, ctimeNs) -> etag`
        // mapping so subsequent steady-state `304` and `HEAD` requests perform 0 body reads (R2-I3).
        let buf: Buffer
        let readMeta: VerifiedBackgroundFileMeta
        try {
          const readRes = await readBoundedBinaryFileWithMeta(fullPath, maxBackgroundBytes, verifiedDir.realBgDir)
          buf = readRes.buffer
          readMeta = readRes.meta
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code === 'ENOENT') {
            clearVerifiedEtagCache()
            sendJson(res, 404, { error: 'Custom background file missing' })
            return
          }
          throw err
        }

        const actualSha256 = createHash('sha256').update(buf).digest('hex')
        const contentUnchanged = Boolean(bg.fileIdentity && actualSha256 === bg.fileIdentity.sha256)
        const liveEtagToken = contentUnchanged ? bg.revision : `sha256-${actualSha256.slice(0, 32)}`
        verifiedEtagCache = {
          canonicalPath: fullPath,
          dev: readMeta.dev,
          ino: readMeta.ino,
          size: readMeta.size,
          mtimeNs: readMeta.mtimeNs,
          ctimeNs: readMeta.ctimeNs,
          etag: liveEtagToken,
          contentType: bg.mimeType,
        }
        const headers: Record<string, string> = {
          'content-type': bg.mimeType,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          etag: `"${liveEtagToken}"`,
          'cache-control': 'no-store',
        }

        if (etagMatches(req.headers['if-none-match'], liveEtagToken)) {
          res.writeHead(304, headers)
          res.end()
          return
        }
        if (method === 'HEAD') {
          res.writeHead(200, {
            ...headers,
            'content-length': String(buf.length),
          })
          res.end()
          return
        }

        res.writeHead(200, {
          ...headers,
          'content-length': String(buf.length),
        })
        res.end(buf)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const status = /Symbolic links are not permitted|escapes/i.test(msg) ? 403 : 500
        sendJson(res, status, { error: msg })
      }
    }

    const registerRoutes = () => {
      const u1 = webServer.register({
        kind: 'exact',
        path: API_CATALOG_PATH,
        handler: catalogHandler,
      })
      const u2 = webServer.register({
        kind: 'exact',
        path: API_STATE_PATH,
        handler: stateHandler,
      })
      const u3 = webServer.register({
        kind: 'exact',
        path: API_BACKGROUND_PATH,
        handler: backgroundHandler,
      })
      const u4 = webServer.register({
        kind: 'exact',
        path: API_BACKGROUND_CURRENT_PATH,
        handler: backgroundCurrentHandler,
      })
      return () => {
        u1()
        u2()
        u3()
        u4()
      }
    }

    if (typeof wsCtx.effect === 'function') {
      wsCtx.effect(registerRoutes, 'dsh-sora-offline-skins:routes')
    } else {
      registerRoutes()
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer', 'connection'], (child) => {
      mountWebServer(child)
    })
  } else {
    mountWebServer(ctx)
  }

  return { store, skinsDir }
}

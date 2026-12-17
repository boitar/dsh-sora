/**
 * Secure offline custom background image storage and magic-byte validation
 * for `@dsh-sora/dsh-offline-skins`.
 *
 * Security invariants:
 * - Single active file under `$DSH_HOME/skins/backgrounds/custom-bg.<ext>`,
 *   leaving `$DSH_HOME/skins/*.json` untouched.
 * - Every parent directory segment (`$DSH_HOME`, `skins`, `skins/backgrounds`)
 *   is verified with `lstat()` to strictly reject symlinks before read/write.
 * - Image format is determined exclusively by binary magic-byte inspection
 *   (PNG / JPEG / WebP / GIF); client filename and Content-Type are ignored.
 * - Atomic writes use `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + `0o600` +
 *   `fsync` + `rename`, followed by cleanup of other fixed-allowlist extensions.
 * - Reads reuse `O_RDONLY | O_NOFOLLOW` + `realpath` containment + `bigint`
 *   `(dev, ino)` identity verification + 16 MiB bounded chunked reading.
 *
 * @module @dsh-sora/dsh-offline-skins/background-store
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import {
  readBoundedHandle,
  type ReadBoundedSkinFileDeps,
  type SkinFileHandleLike,
} from './skin-loader.ts'

export const MAX_BACKGROUND_IMAGE_BYTES = 16 * 1024 * 1024 // 16 MiB
export const CUSTOM_BG_FILENAME_RE = /^custom-bg(?:-[a-f0-9]{16})?\.(png|jpg|webp|gif)$/
export const ALLOWED_BG_FILENAMES = [
  'custom-bg.png',
  'custom-bg.jpg',
  'custom-bg.webp',
  'custom-bg.gif',
] as const

export const BG_OPACITY_MIN = 0.04
export const BG_OPACITY_MAX = 0.4
export const BG_LEGACY_OPACITY_MIN = 0.04
export const BG_LEGACY_OPACITY_MAX = 0.45
export const BG_OPACITY_DEFAULT = 0.18

export const BG_BLUR_MIN = 0
export const BG_BLUR_MAX = 24
export const BG_BLUR_DEFAULT = 0

export const BG_SURFACE_OPACITY_MIN = 0.78
export const BG_SURFACE_OPACITY_MAX = 0.98
export const BG_SURFACE_OPACITY_DEFAULT = 0.88

export type AllowedBackgroundMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface CustomBackgroundSettings {
  readonly opacity: number
  readonly blurPx: number
  readonly surfaceOpacity: number
}

export interface BackgroundFileIdentity {
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeNs: string
  readonly ctimeNs: string
  readonly sha256: string
}

export interface CustomBackgroundState extends CustomBackgroundSettings {
  readonly fileName: string
  readonly mimeType: AllowedBackgroundMimeType
  readonly revision: string
  readonly fileIdentity?: BackgroundFileIdentity
}

export interface DetectedImageType {
  readonly ext: 'png' | 'jpg' | 'webp' | 'gif'
  readonly fileName: (typeof ALLOWED_BG_FILENAMES)[number]
  readonly mimeType: AllowedBackgroundMimeType
}

export const DEFAULT_BACKGROUND_SETTINGS: CustomBackgroundSettings = {
  opacity: BG_OPACITY_DEFAULT,
  blurPx: BG_BLUR_DEFAULT,
  surfaceOpacity: BG_SURFACE_OPACITY_DEFAULT,
}

export function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * Inspect leading magic bytes exclusively to classify supported raster images.
 * Rejects empty files, SVG/HTML/XML, and any unknown binary format.
 */
export function detectImageMagic(buf: Buffer): DetectedImageType | null {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', fileName: 'custom-bg.png', mimeType: 'image/png' }
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', fileName: 'custom-bg.jpg', mimeType: 'image/jpeg' }
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', fileName: 'custom-bg.webp', mimeType: 'image/webp' }
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { ext: 'gif', fileName: 'custom-bg.gif', mimeType: 'image/gif' }
  }

  return null
}

/**
 * Validate and clamp optional slider settings from a client `PUT /state` body.
 * Rejects NaN, Infinity, -Infinity, and non-numeric values; ignores any
 * client-supplied `fileName`, `mimeType`, or `revision`.
 */
export function validateBackgroundSettingsUpdate(
  raw: unknown,
  fallback: CustomBackgroundSettings,
  options?: { readonly allowLegacyOpacityRange?: boolean },
): { readonly ok: true; readonly settings: CustomBackgroundSettings } | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'background must be an object or null' }
  }
  const obj = raw as Record<string, unknown>

  const readField = (
    key: 'opacity' | 'blurPx' | 'surfaceOpacity',
    min: number,
    max: number,
    cur: number,
  ): { ok: true; value: number } | { ok: false; error: string } => {
    if (obj[key] === undefined) return { ok: true, value: cur }
    const val = obj[key]
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return { ok: false, error: `background.${key} must be a finite number` }
    }
    const clamped = clampNumber(val, min, max)
    return { ok: true, value: key === 'blurPx' ? Math.round(clamped) : Math.round(clamped * 1000) / 1000 }
  }

  const opacityMin = options?.allowLegacyOpacityRange ? BG_LEGACY_OPACITY_MIN : BG_OPACITY_MIN
  const opacityMax = options?.allowLegacyOpacityRange ? BG_LEGACY_OPACITY_MAX : BG_OPACITY_MAX
  const opacityRes = readField('opacity', opacityMin, opacityMax, fallback.opacity)
  if (!opacityRes.ok) return opacityRes
  const blurRes = readField('blurPx', BG_BLUR_MIN, BG_BLUR_MAX, fallback.blurPx)
  if (!blurRes.ok) return blurRes
  const surfaceRes = readField('surfaceOpacity', BG_SURFACE_OPACITY_MIN, BG_SURFACE_OPACITY_MAX, fallback.surfaceOpacity)
  if (!surfaceRes.ok) return surfaceRes

  return {
    ok: true,
    settings: {
      opacity: opacityRes.value,
      blurPx: blurRes.value,
      surfaceOpacity: surfaceRes.value,
    },
  }
}

/**
 * Validate a persisted `CustomBackgroundState` loaded from disk.
 * Preserves historical opacity values up to `BG_LEGACY_OPACITY_MAX` (0.45)
 * so legacy configs are never silently truncated on read or unrelated writes.
 */
export function validatePersistedBackgroundState(raw: unknown): CustomBackgroundState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.fileName !== 'string' || !CUSTOM_BG_FILENAME_RE.test(obj.fileName)) {
    return null
  }
  const expectedMimeByFile: Record<string, AllowedBackgroundMimeType> = {
    'custom-bg.png': 'image/png',
    'custom-bg.jpg': 'image/jpeg',
    'custom-bg.webp': 'image/webp',
    'custom-bg.gif': 'image/gif',
  }
  const expectedMime = expectedMimeByFile[obj.fileName.replace(/-[a-f0-9]{16}\./, '.')]
  if (!expectedMime || obj.mimeType !== expectedMime) {
    return null
  }
  if (typeof obj.revision !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(obj.revision)) {
    return null
  }
  const checked = validateBackgroundSettingsUpdate(obj, DEFAULT_BACKGROUND_SETTINGS, {
    allowLegacyOpacityRange: true,
  })
  if (!checked.ok) return null

  let fileIdentity: BackgroundFileIdentity | undefined
  if (obj.fileIdentity && typeof obj.fileIdentity === 'object' && !Array.isArray(obj.fileIdentity)) {
    const id = obj.fileIdentity as Record<string, unknown>
    if (
      typeof id.dev === 'string' && /^\d+$/.test(id.dev)
      && typeof id.ino === 'string' && /^\d+$/.test(id.ino)
      && typeof id.size === 'number' && Number.isSafeInteger(id.size) && id.size >= 0
      && typeof id.mtimeNs === 'string' && /^-?\d+$/.test(id.mtimeNs)
      && typeof id.ctimeNs === 'string' && /^-?\d+$/.test(id.ctimeNs)
      && typeof id.sha256 === 'string' && /^[a-f0-9]{64}$/.test(id.sha256)
    ) {
      fileIdentity = {
        dev: id.dev,
        ino: id.ino,
        size: id.size,
        mtimeNs: id.mtimeNs,
        ctimeNs: id.ctimeNs,
        sha256: id.sha256,
      }
    }
  }

  return {
    fileName: obj.fileName as CustomBackgroundState['fileName'],
    mimeType: expectedMime,
    revision: obj.revision,
    ...(fileIdentity ? { fileIdentity } : {}),
    ...checked.settings,
  }
}

export type ReadBoundedBinaryBodyResult =
  | { readonly ok: true; readonly buffer: Buffer }
  | {
      readonly ok: false
      readonly status: 400 | 408 | 413
      readonly error: string
      readonly closeConnection?: boolean
    }

/**
 * Stream-read a raw binary HTTP request body with strict byte cap & timeout.
 * Immediately pauses and signals connection close on overflow (413) or timeout (408).
 */
export async function readBoundedBinaryBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BACKGROUND_IMAGE_BYTES,
  timeoutMs: number = 15_000,
): Promise<ReadBoundedBinaryBodyResult> {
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

    const finish = (result: ReadBoundedBinaryBodyResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(result)
    }

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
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

export function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function isAllowedOsRootSymlink(segmentPath: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  if (segmentPath !== '/var' && segmentPath !== '/tmp' && segmentPath !== '/etc') {
    return false
  }
  try {
    return (await realpath(segmentPath)) === `/private${segmentPath}`
  } catch {
    return false
  }
}

/**
 * Verify EVERY directory segment from filesystem root down to `targetDir` via
 * `lstat()` so neither `targetDir`, `rootBoundary`, nor any parent directory
 * along the chain can be a symlink (allowing only macOS's immutable OS root
 * aliases `/var`, `/tmp`, `/etc` -> `/private/*`).
 *
 * When `create` is true, creates missing directories step-by-step (`0o700`),
 * re-verifies each with `lstat()`, and asserts `realpath` containment within
 * `rootBoundary`.
 */
export async function verifyDirectoryChainNoSymlinks(
  targetDir: string,
  options: {
    readonly create: boolean
    readonly label: string
    readonly rootBoundary?: string
  },
): Promise<{ readonly dir: string; readonly realDir: string; readonly realBoundary: string } | null> {
  const resolvedDir = resolve(targetDir)
  const resolvedBoundary = options.rootBoundary ? resolve(options.rootBoundary) : resolvedDir
  if (!isWithinRealRoot(resolvedBoundary, resolvedDir)) {
    throw new Error(`${options.label} directory escapes root boundary: ${resolvedDir}`)
  }

  const parsed = parse(resolvedDir)
  const rootPrefix = parsed.root
  const remainder = resolvedDir.slice(rootPrefix.length)
  const parts = remainder.split(/[\\/]+/).filter(Boolean)

  let cursor = rootPrefix
  for (const part of parts) {
    cursor = join(cursor, part)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(cursor)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        if (!options.create) return null
        await mkdir(cursor, { mode: 0o700 })
        st = await lstat(cursor)
      } else {
        throw err
      }
    }
    if (st.isSymbolicLink()) {
      if (await isAllowedOsRootSymlink(cursor)) {
        continue
      }
      throw new Error(`Symbolic links are not permitted in ${options.label} path: ${cursor}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`Expected directory in ${options.label} path: ${cursor}`)
    }
  }

  const realBoundary = await realpath(resolvedBoundary)
  const realDir = await realpath(resolvedDir)
  if (!isWithinRealRoot(realBoundary, realDir)) {
    throw new Error(`${options.label} directory escapes root boundary`)
  }
  return { dir: resolvedDir, realDir, realBoundary }
}

/**
 * Verify every directory step (`$DSH_HOME` + ancestors, `skins`, `skins/backgrounds`)
 * via `lstat()` so no symlink directory exists along the chain. When `create` is
 * true, creates missing directories and re-verifies every segment + realpath containment.
 */
export async function verifyBackgroundDirChain(
  dshHome: string,
  create: boolean,
): Promise<{ readonly bgDir: string; readonly realBgDir: string } | null> {
  const rootHome = resolve(dshHome)
  const bgDir = join(rootHome, 'skins', 'backgrounds')
  const verified = await verifyDirectoryChainNoSymlinks(bgDir, {
    create,
    label: 'background',
    rootBoundary: rootHome,
  })
  if (!verified) return null
  return { bgDir: verified.dir, realBgDir: verified.realDir }
}

export interface VerifiedBackgroundFileMeta {
  readonly size: number
  readonly dev: bigint
  readonly ino: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

async function withVerifiedBinaryFile<T>(
  filePath: string,
  maxBytes: number,
  realBgDir: string,
  deps: ReadBoundedSkinFileDeps | undefined,
  fn: (
    fh: SkinFileHandleLike,
    fhStat: Awaited<ReturnType<SkinFileHandleLike['stat']>>,
  ) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes limit: ${String(maxBytes)}`)
  }

  const openFn = deps?.open ?? ((p: string, flags: number) => open(p, flags))
  const lstatFn = deps?.lstat ?? ((p: string, opts: { bigint: true }) => lstat(p, opts))
  const realpathFn = deps?.realpath ?? realpath
  const defaultNoFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const noFollowFlag = deps?.noFollowFlag ?? defaultNoFollow

  const parentReal = await realpathFn(dirname(filePath))
  if (!isWithinRealRoot(realBgDir, parentReal)) {
    throw new Error('Path escapes backgrounds directory')
  }

  if (noFollowFlag === 0) {
    const preLst = await lstatFn(filePath, { bigint: true })
    if (preLst.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted')
    }
    if (!preLst.isFile()) {
      throw new Error('Not a regular file')
    }
    const realFile = await realpathFn(filePath)
    if (!isWithinRealRoot(realBgDir, realFile)) {
      throw new Error('Path escapes backgrounds directory')
    }
  }

  let fh: SkinFileHandleLike
  try {
    fh = await openFn(filePath, fsConstants.O_RDONLY | noFollowFlag)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP') {
      throw new Error('Symbolic links are not permitted')
    }
    throw err
  }

  try {
    const postParentReal = await realpathFn(dirname(filePath))
    if (!isWithinRealRoot(realBgDir, postParentReal)) {
      throw new Error('Path escapes backgrounds directory')
    }

    const fhStat = await fh.stat({ bigint: true })
    const postLst = await lstatFn(filePath, { bigint: true })
    if (!fhStat.isFile()) {
      throw new Error('Not a regular file')
    }
    if (postLst.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted')
    }
    if (!postLst.isFile()) {
      throw new Error('Not a regular file')
    }
    if (fhStat.dev !== postLst.dev || fhStat.ino !== postLst.ino) {
      throw new Error('File identity changed during open')
    }
    if (noFollowFlag === 0) {
      const postRealFile = await realpathFn(filePath)
      if (!isWithinRealRoot(realBgDir, postRealFile)) {
        throw new Error('Path escapes backgrounds directory')
      }
    }
    if (fhStat.size > BigInt(maxBytes)) {
      throw new Error(`File exceeds ${maxBytes} bytes limit`)
    }

    return await fn(fh, fhStat)
  } finally {
    await fh.close()
  }
}

/**
 * Safely verify and stat a binary file inside `realBgDir` using `O_RDONLY | O_NOFOLLOW`,
 * `realpath` containment, and `bigint (dev, ino)` TOCTOU cross-check without reading any
 * file content bytes (for `HEAD` and `If-None-Match` / `304` fast paths).
 */
export async function statBoundedBinaryFile(
  filePath: string,
  maxBytes: number,
  realBgDir: string,
  deps?: ReadBoundedSkinFileDeps,
): Promise<VerifiedBackgroundFileMeta> {
  return await withVerifiedBinaryFile(filePath, maxBytes, realBgDir, deps, async (_fh, fhStat) => ({
    size: Number(fhStat.size),
    dev: fhStat.dev,
    ino: fhStat.ino,
    mtimeNs: fhStat.mtimeNs ?? 0n,
    ctimeNs: fhStat.ctimeNs ?? 0n,
  }))
}

export function backgroundFileIdentityMatches(
  expected: BackgroundFileIdentity | undefined,
  actual: VerifiedBackgroundFileMeta,
): boolean {
  if (!expected) return false
  return (
    expected.size === actual.size
    && expected.dev === actual.dev.toString()
    && expected.ino === actual.ino.toString()
    && expected.mtimeNs === actual.mtimeNs.toString()
    && expected.ctimeNs === actual.ctimeNs.toString()
  )
}

/**
 * Safely open and read a binary file inside `realBgDir` using `O_RDONLY | O_NOFOLLOW`,
 * `realpath` containment, `bigint (dev, ino)` TOCTOU cross-check, and bounded chunked reading,
 * returning both the buffer and the verified file handle metadata from the same open.
 */
export async function readBoundedBinaryFileWithMeta(
  filePath: string,
  maxBytes: number,
  realBgDir: string,
  deps?: ReadBoundedSkinFileDeps,
): Promise<{ readonly buffer: Buffer; readonly meta: VerifiedBackgroundFileMeta }> {
  return await withVerifiedBinaryFile(filePath, maxBytes, realBgDir, deps, async (fh, fhStat) => ({
    buffer: await readBoundedHandle(fh, maxBytes, fhStat),
    meta: {
      size: Number(fhStat.size),
      dev: fhStat.dev,
      ino: fhStat.ino,
      mtimeNs: fhStat.mtimeNs ?? 0n,
      ctimeNs: fhStat.ctimeNs ?? 0n,
    },
  }))
}

/**
 * Safely open and read a binary file inside `realBgDir` using `O_RDONLY | O_NOFOLLOW`,
 * `realpath` containment, `bigint (dev, ino)` TOCTOU cross-check, and bounded chunked reading.
 */
export async function readBoundedBinaryFile(
  filePath: string,
  maxBytes: number,
  realBgDir: string,
  deps?: ReadBoundedSkinFileDeps,
): Promise<Buffer> {
  return await withVerifiedBinaryFile(filePath, maxBytes, realBgDir, deps, async (fh, fhStat) =>
    readBoundedHandle(fh, maxBytes, fhStat),
  )
}

/**
 * Atomically write the validated custom background binary file using
 * `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + `0o600` + `fsync` + `rename`,
 * then remove any other stale allowlisted extensions.
 */
export async function writeBackgroundImageAtomic(
  dshHome: string,
  buffer: Buffer,
  detected: DetectedImageType,
): Promise<{
  readonly fileName: string
  readonly mimeType: DetectedImageType['mimeType']
  readonly revision: string
  readonly fileIdentity: BackgroundFileIdentity
}> {
  const verified = await verifyBackgroundDirChain(dshHome, true)
  if (!verified) {
    throw new Error('Unable to prepare backgrounds directory')
  }
  const { bgDir, realBgDir } = verified
  const revision = randomBytes(8).toString('hex')
  const fileName = 'custom-bg-' + revision + '.' + detected.ext
  const targetPath = join(bgDir, fileName)
  const sha256 = createHash('sha256').update(buffer).digest('hex')

  // Refuse if an existing target leaf is a symlink
  try {
    const existingTarget = await lstat(targetPath)
    if (existingTarget.isSymbolicLink()) {
      throw new Error('Symbolic links are not permitted as background target')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  const tmpPath = join(bgDir, `.tmp-bg-${randomUUID()}`)
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag

  let fd: Awaited<ReturnType<typeof open>> | null = null
  try {
    fd = await open(tmpPath, flags, 0o600)
    await fd.writeFile(buffer)
    await fd.sync()
    await fd.close()
    fd = null
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600)
    }
    await rename(tmpPath, targetPath)
  } catch (err) {
    if (fd) {
      try {
        await fd.close()
      } catch {
        // ignore
      }
    }
    try {
      await unlink(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }

  const finalMeta = await statBoundedBinaryFile(
    join(realBgDir, fileName),
    Math.max(MAX_BACKGROUND_IMAGE_BYTES, buffer.length),
    realBgDir,
  )

  return {
    fileName,
    mimeType: detected.mimeType,
    revision,
    fileIdentity: {
      dev: finalMeta.dev.toString(),
      ino: finalMeta.ino.toString(),
      size: finalMeta.size,
      mtimeNs: finalMeta.mtimeNs.toString(),
      ctimeNs: finalMeta.ctimeNs.toString(),
      sha256,
    },
  }
}

/**
 * Remove fixed-allowlist background files under `$DSH_HOME/skins/backgrounds/`,
 * optionally keeping `keepFileName`. Rejects symlinked parent directories.
 */
export async function cleanupBackgroundFiles(
  dshHome: string,
  keepFileName?: string,
): Promise<void> {
  const verified = await verifyBackgroundDirChain(dshHome, false)
  if (!verified) return

  for (const name of await readdir(verified.bgDir)) {
    if (!CUSTOM_BG_FILENAME_RE.test(name)) continue
    if (name === keepFileName) continue
    const full = join(verified.bgDir, name)
    try {
      const st = await lstat(full)
      if (st.isSymbolicLink() || st.isFile()) {
        await unlink(full)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
    }
  }
}

/**
 * Check whether an `If-None-Match` HTTP header matches `revision`.
 */
export function etagMatches(ifNoneMatchHeader: string | string[] | undefined, revision: string): boolean {
  if (!ifNoneMatchHeader) return false
  const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(',') : ifNoneMatchHeader
  const target = `"${revision}"`
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (trimmed === '*') return true
    if (trimmed === target || trimmed === `W/${target}`) return true
  }
  return false
}

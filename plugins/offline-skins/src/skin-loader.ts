/**
 * Strict JSON-only local color-extension scanner for `$DSH_HOME/skins/`.
 *
 * Image-heavy third-party skin packs have been removed; `$DSH_HOME/skins/` now
 * loads only pure JSON color palettes with per-field hex validation. Any invalid
 * JSON or invalid hex entry is skipped safely and reported in `skippedFiles`.
 *
 * @module @dsh-mygo/dsh-offline-skins/skin-loader
 */

import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import {
  derivePaletteTokens,
  validateCorePalette,
  type CorePalette,
  type DerivedPaletteTokens,
} from './color-engine.ts'

export const MAX_LOCAL_JSON_SKIN_BYTES = 128 * 1024 // 128 KiB
export const MAX_LOCAL_JSON_SKINS = 100

const SKIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export interface LocalJsonTheme {
  readonly id: string
  readonly name: string
  readonly fileName: string
  readonly appearance: CorePalette['appearance']
  readonly bg: string
  readonly bgElevated: string
  readonly fg: string
  readonly accent: string
  readonly tokens: DerivedPaletteTokens
}

export interface SkippedSkinFile {
  readonly fileName: string
  readonly reason: string
}

export interface LocalJsonSkinsScanResult {
  readonly themes: readonly LocalJsonTheme[]
  readonly skippedFiles: readonly SkippedSkinFile[]
}

function sanitizeIdFromFileName(fileName: string): string {
  const stem = basename(fileName, extname(fileName))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return stem ? `local-${stem.slice(0, 56)}` : 'local-theme'
}

async function readBoundedTextFile(filePath: string, maxBytes: number): Promise<string> {
  const st = await lstat(filePath)
  if (st.isSymbolicLink()) {
    throw new Error('Symbolic links are not permitted')
  }
  if (!st.isFile()) {
    throw new Error('Not a regular file')
  }
  if (st.size > maxBytes) {
    throw new Error(`File exceeds ${maxBytes} bytes limit`)
  }
  // Open & verify again to avoid TOCTOU growth
  const fd = await open(filePath, 'r')
  try {
    const buf = await readFile(fd)
    if (buf.byteLength > maxBytes) {
      throw new Error(`File exceeds ${maxBytes} bytes limit`)
    }
    return buf.toString('utf8')
  } finally {
    await fd.close()
  }
}

/**
 * Scan `$DSH_HOME/skins/` (non-recursively for `*.json` files) and validate each
 * color palette strictly field-by-field. Invalid files are never thrown; they
 * are recorded in `skippedFiles` for UI disclosure.
 */
export async function scanLocalJsonThemes(skinsDir: string): Promise<LocalJsonSkinsScanResult> {
  const root = resolve(skinsDir)
  let entries: string[]
  try {
    const dirSt = await lstat(root)
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { themes: [], skippedFiles: [] }
    }
    entries = (await readdir(root)).sort((a, b) => a.localeCompare(b))
  } catch {
    return { themes: [], skippedFiles: [] }
  }

  const themes: LocalJsonTheme[] = []
  const skippedFiles: SkippedSkinFile[] = []
  const seenIds = new Set<string>()

  for (const name of entries) {
    if (themes.length >= MAX_LOCAL_JSON_SKINS) break
    if (name.startsWith('.')) continue
    if (extname(name).toLowerCase() !== '.json') continue

    const fullPath = join(root, name)
    let rawText: string
    try {
      rawText = await readBoundedTextFile(fullPath, MAX_LOCAL_JSON_SKIN_BYTES)
    } catch (err) {
      skippedFiles.push({
        fileName: name,
        reason: err instanceof Error ? err.message : 'Unable to read file',
      })
      continue
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText) as unknown
    } catch {
      skippedFiles.push({ fileName: name, reason: 'Invalid JSON syntax' })
      continue
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      skippedFiles.push({ fileName: name, reason: 'Root JSON value must be an object' })
      continue
    }

    const obj = parsed as Record<string, unknown>
    // Support either flat `{ bg, bgElevated, fg, accent }` or nested `{ colors: { ... } }`
    const colorSource =
      obj.colors && typeof obj.colors === 'object' && !Array.isArray(obj.colors)
        ? { appearance: obj.appearance, ...(obj.colors as Record<string, unknown>) }
        : obj

    const validated = validateCorePalette(colorSource)
    if (!validated.ok) {
      skippedFiles.push({ fileName: name, reason: validated.error })
      continue
    }

    const candidateId =
      typeof obj.id === 'string' && SKIN_ID_RE.test(obj.id.trim())
        ? obj.id.trim().toLowerCase()
        : sanitizeIdFromFileName(name)
    const id = candidateId.startsWith('local-') ? candidateId : `local-${candidateId}`

    if (seenIds.has(id)) {
      skippedFiles.push({ fileName: name, reason: `Duplicate theme id: ${id}` })
      continue
    }
    seenIds.add(id)

    const displayName =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim().slice(0, 64)
        : basename(name, extname(name))

    const tokens = derivePaletteTokens(validated.palette)
    themes.push({
      id,
      name: displayName,
      fileName: name,
      appearance: validated.palette.appearance,
      bg: validated.palette.bg,
      bgElevated: validated.palette.bgElevated,
      fg: validated.palette.fg,
      accent: validated.palette.accent,
      tokens,
    })
  }

  return { themes, skippedFiles }
}

/**
 * Client-side preference store & real-time sync helpers for the Conversation
 * Reading Width setting (`standard` | `wide` | `full`) and optional custom
 * dragged pixel width (`readingWidthPx: 640..1600 | null`).
 *
 * Synchronously sets `html[data-reading-width="standard" | "wide" | "full"]`,
 * optional `html[data-reading-width-custom="true"]`, and `--dsh-reading-axis-px`
 * on first frame, persists to `localStorage`, broadcasts same-tab live updates
 * via CustomEvent, and syncs across tabs via `storage`.
 *
 * @module @dsh-sora/dsh-offline-skins/client/reading-width-pref
 */

import {
  READING_WIDTH_MAX_PX,
  READING_WIDTH_MIN_PX,
  READING_WIDTH_PRESET_PX,
  normalizeReadingWidthPx,
  type ReadingWidthPreference,
} from '../color-engine.ts'

export {
  READING_WIDTH_MAX_PX,
  READING_WIDTH_MIN_PX,
  READING_WIDTH_PRESET_PX,
  normalizeReadingWidthPx,
}

export const READING_WIDTH_STORAGE_KEY = 'dsh-sora:reading-width:v1'
export const READING_WIDTH_PX_STORAGE_KEY = 'dsh-sora:reading-width-px:v1'
export const READING_WIDTH_EVENT_NAME = 'dsh-sora:reading-width'
export const READING_WIDTH_STATE_EVENT_NAME = 'dsh-sora:reading-width-state'
export const READING_WIDTH_AXIS_CSS_VAR = '--dsh-reading-axis-px'
export const DEFAULT_READING_WIDTH: ReadingWidthPreference = 'standard'

export interface ReadingWidthState {
  readonly readingWidth: ReadingWidthPreference
  readonly readingWidthPx: number | null
}

export interface ReadingWidthStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface ReadingWidthWindowLike {
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  dispatchEvent(event: Event): boolean
}

export interface ReadingWidthDocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    readonly style?: {
      setProperty?(name: string, value: string): void
      removeProperty?(name: string): string
    }
  }
}

function getDefaultStorage(): ReadingWidthStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function getDefaultWindow(): ReadingWidthWindowLike | null {
  try {
    return typeof window !== 'undefined' ? (window as unknown as ReadingWidthWindowLike) : null
  } catch {
    return null
  }
}

export function normalizeReadingWidth(raw: unknown): ReadingWidthPreference {
  if (raw === 'wide' || raw === 'full') return raw
  return 'standard'
}

export function applyLiveReadingWidthAxisPx(
  doc: ReadingWidthDocumentLike | undefined,
  px: number | null,
): void {
  if (!doc) return
  const normalizedPx = normalizeReadingWidthPx(px)
  if (normalizedPx !== null) {
    doc.documentElement.setAttribute('data-reading-width-custom', 'true')
    doc.documentElement.style?.setProperty?.(READING_WIDTH_AXIS_CSS_VAR, `${normalizedPx}px`)
  } else {
    doc.documentElement.removeAttribute('data-reading-width-custom')
    doc.documentElement.style?.removeProperty?.(READING_WIDTH_AXIS_CSS_VAR)
  }
}

export function applyReadingWidthToDocument(
  doc: ReadingWidthDocumentLike | undefined,
  mode: ReadingWidthPreference,
  customPx: number | null = null,
): void {
  if (!doc) return
  doc.documentElement.setAttribute('data-reading-width', normalizeReadingWidth(mode))
  applyLiveReadingWidthAxisPx(doc, customPx)
}

export function readReadingWidthPreference(
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
  fallbackStateKey?: string,
): ReadingWidthPreference {
  if (!storage) return DEFAULT_READING_WIDTH
  try {
    const direct = storage.getItem(READING_WIDTH_STORAGE_KEY)
    if (direct === 'standard' || direct === 'wide' || direct === 'full') {
      return direct
    }
    if (fallbackStateKey) {
      const rawState = storage.getItem(fallbackStateKey)
      if (rawState) {
        const parsed = JSON.parse(rawState) as { readingWidth?: unknown }
        if (
          parsed &&
          typeof parsed === 'object' &&
          (parsed.readingWidth === 'standard' ||
            parsed.readingWidth === 'wide' ||
            parsed.readingWidth === 'full')
        ) {
          return parsed.readingWidth
        }
      }
    }
  } catch {
    return DEFAULT_READING_WIDTH
  }
  return DEFAULT_READING_WIDTH
}

export function readReadingWidthPxPreference(
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
  fallbackStateKey?: string,
): number | null {
  if (!storage) return null
  try {
    const direct = storage.getItem(READING_WIDTH_PX_STORAGE_KEY)
    if (direct !== null) {
      if (direct === '' || direct === 'null') return null
      const parsedNum = Number(direct)
      return normalizeReadingWidthPx(parsedNum)
    }
    if (fallbackStateKey) {
      const rawState = storage.getItem(fallbackStateKey)
      if (rawState) {
        const parsed = JSON.parse(rawState) as { readingWidthPx?: unknown }
        if (parsed && typeof parsed === 'object' && parsed.readingWidthPx !== undefined) {
          return normalizeReadingWidthPx(parsed.readingWidthPx)
        }
      }
    }
  } catch {
    return null
  }
  return null
}

export function readReadingWidthState(
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
  fallbackStateKey?: string,
): ReadingWidthState {
  return {
    readingWidth: readReadingWidthPreference(storage, fallbackStateKey),
    readingWidthPx: readReadingWidthPxPreference(storage, fallbackStateKey),
  }
}

export function writeReadingWidthPreference(
  mode: ReadingWidthPreference,
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
  win: ReadingWidthWindowLike | null = getDefaultWindow(),
): ReadingWidthPreference {
  const normalized = normalizeReadingWidth(mode)
  if (storage) {
    try {
      storage.setItem(READING_WIDTH_STORAGE_KEY, normalized)
    } catch {
      // Ignore private-mode / quota errors; still notify same-tab listeners.
    }
  }
  if (win && typeof win.dispatchEvent === 'function') {
    try {
      if (typeof CustomEvent === 'function') {
        win.dispatchEvent(new CustomEvent(READING_WIDTH_EVENT_NAME, { detail: normalized }))
        win.dispatchEvent(
          new CustomEvent(READING_WIDTH_STATE_EVENT_NAME, {
            detail: {
              readingWidth: normalized,
              readingWidthPx: readReadingWidthPxPreference(storage),
            } satisfies ReadingWidthState,
          }),
        )
      }
    } catch {
      // Non-fatal in minimal test environments.
    }
  }
  return normalized
}

export function writeReadingWidthState(
  state: ReadingWidthState,
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
  win: ReadingWidthWindowLike | null = getDefaultWindow(),
): ReadingWidthState {
  const readingWidth = normalizeReadingWidth(state.readingWidth)
  const readingWidthPx = normalizeReadingWidthPx(state.readingWidthPx)
  const committed: ReadingWidthState = { readingWidth, readingWidthPx }
  if (storage) {
    try {
      storage.setItem(READING_WIDTH_STORAGE_KEY, readingWidth)
      storage.setItem(READING_WIDTH_PX_STORAGE_KEY, readingWidthPx === null ? '' : String(readingWidthPx))
    } catch {
      // Ignore private-mode / quota errors; still notify same-tab listeners.
    }
  }
  if (win && typeof win.dispatchEvent === 'function') {
    try {
      if (typeof CustomEvent === 'function') {
        win.dispatchEvent(new CustomEvent(READING_WIDTH_STATE_EVENT_NAME, { detail: committed }))
        win.dispatchEvent(new CustomEvent(READING_WIDTH_EVENT_NAME, { detail: readingWidth }))
      }
    } catch {
      // Non-fatal in minimal test environments.
    }
  }
  return committed
}

export function subscribeReadingWidthPreference(
  listener: (mode: ReadingWidthPreference) => void,
  win: ReadingWidthWindowLike | null = getDefaultWindow(),
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
): () => void {
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {}
  }

  const onCustom = (ev: unknown) => {
    const detail = ev && typeof ev === 'object' ? (ev as { detail?: unknown }).detail : undefined
    listener(detail !== undefined ? normalizeReadingWidth(detail) : readReadingWidthPreference(storage))
  }

  const onStorage = (ev: unknown) => {
    const storageEv =
      ev && typeof ev === 'object' ? (ev as { key?: string | null; newValue?: string | null }) : null
    if (!storageEv || storageEv.key === null || storageEv.key === READING_WIDTH_STORAGE_KEY) {
      const next =
        storageEv && storageEv.key === READING_WIDTH_STORAGE_KEY
          ? normalizeReadingWidth(storageEv.newValue)
          : readReadingWidthPreference(storage)
      listener(next)
    }
  }

  win.addEventListener(READING_WIDTH_EVENT_NAME, onCustom)
  win.addEventListener('storage', onStorage)

  return () => {
    win.removeEventListener(READING_WIDTH_EVENT_NAME, onCustom)
    win.removeEventListener('storage', onStorage)
  }
}

export function subscribeReadingWidthState(
  listener: (state: ReadingWidthState) => void,
  win: ReadingWidthWindowLike | null = getDefaultWindow(),
  storage: ReadingWidthStorageLike | null = getDefaultStorage(),
): () => void {
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {}
  }

  const onCustomState = (ev: unknown) => {
    const detail = ev && typeof ev === 'object' ? (ev as { detail?: unknown }).detail : undefined
    if (detail && typeof detail === 'object') {
      const obj = detail as { readingWidth?: unknown; readingWidthPx?: unknown }
      listener({
        readingWidth: normalizeReadingWidth(obj.readingWidth),
        readingWidthPx: normalizeReadingWidthPx(obj.readingWidthPx),
      })
      return
    }
    listener(readReadingWidthState(storage))
  }

  const onStorage = (ev: unknown) => {
    const storageEv =
      ev && typeof ev === 'object' ? (ev as { key?: string | null; newValue?: string | null }) : null
    if (
      !storageEv ||
      storageEv.key === null ||
      storageEv.key === READING_WIDTH_STORAGE_KEY ||
      storageEv.key === READING_WIDTH_PX_STORAGE_KEY
    ) {
      const current = readReadingWidthState(storage)
      if (storageEv?.key === READING_WIDTH_STORAGE_KEY) {
        listener({
          readingWidth: normalizeReadingWidth(storageEv.newValue),
          readingWidthPx: current.readingWidthPx,
        })
      } else if (storageEv?.key === READING_WIDTH_PX_STORAGE_KEY) {
        const rawPx = storageEv.newValue
        listener({
          readingWidth: current.readingWidth,
          readingWidthPx: rawPx === null || rawPx === '' || rawPx === 'null' ? null : normalizeReadingWidthPx(Number(rawPx)),
        })
      } else {
        listener(current)
      }
    }
  }

  win.addEventListener(READING_WIDTH_STATE_EVENT_NAME, onCustomState)
  win.addEventListener('storage', onStorage)

  return () => {
    win.removeEventListener(READING_WIDTH_STATE_EVENT_NAME, onCustomState)
    win.removeEventListener('storage', onStorage)
  }
}

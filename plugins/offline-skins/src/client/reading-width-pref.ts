/**
 * Client-side preference store & real-time sync helpers for the Conversation
 * Reading Width setting (`standard` | `wide` | `full`).
 *
 * Synchronously sets `html[data-reading-width="standard" | "wide" | "full"]`
 * on first frame, persists to `localStorage` under `dsh-sora:reading-width:v1`,
 * broadcasts same-tab live updates via CustomEvent, and syncs across tabs via
 * `storage`.
 *
 * @module @dsh-sora/dsh-offline-skins/client/reading-width-pref
 */

import type { ReadingWidthPreference } from '../color-engine.ts'

export const READING_WIDTH_STORAGE_KEY = 'dsh-sora:reading-width:v1'
export const READING_WIDTH_EVENT_NAME = 'dsh-sora:reading-width'
export const DEFAULT_READING_WIDTH: ReadingWidthPreference = 'standard'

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

export function applyReadingWidthToDocument(
  doc: ReadingWidthDocumentLike | undefined,
  mode: ReadingWidthPreference,
): void {
  if (!doc) return
  doc.documentElement.setAttribute('data-reading-width', normalizeReadingWidth(mode))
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
      }
    } catch {
      // Non-fatal in minimal test environments.
    }
  }
  return normalized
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

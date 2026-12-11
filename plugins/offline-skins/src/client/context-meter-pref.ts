/**
 * Client-side preference store & real-time sync helpers for the footer
 * ContextMeter display mode (`used` vs `remaining`).
 *
 * Persisted to `localStorage` under `dsh-sora:context-meter-mode:v1` with
 * fail-safe `try/catch` handling, custom event broadcast for same-tab live
 * switching, and `storage` event sync across tabs/windows.
 *
 * @module @dsh-sora/dsh-offline-skins/client/context-meter-pref
 */

export const CONTEXT_METER_STORAGE_KEY = 'dsh-sora:context-meter-mode:v1'
export const CONTEXT_METER_EVENT_NAME = 'dsh-sora:context-meter-mode'
export const CONTEXT_METER_SETTING_ID = 'dsh-sora-context-meter-mode'
export const CONTEXT_METER_SETTING_ORDER = 25

export type ContextMeterDisplayMode = 'used' | 'remaining'

export interface ContextMeterStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface ContextMeterWindowLike {
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  dispatchEvent(event: Event): boolean
}

function getDefaultStorage(): ContextMeterStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function getDefaultWindow(): ContextMeterWindowLike | null {
  try {
    return typeof window !== 'undefined' ? (window as unknown as ContextMeterWindowLike) : null
  } catch {
    return null
  }
}

export function normalizeContextMeterMode(raw: unknown): ContextMeterDisplayMode {
  return raw === 'remaining' ? 'remaining' : 'used'
}

export function readContextMeterMode(
  storage: ContextMeterStorageLike | null = getDefaultStorage(),
): ContextMeterDisplayMode {
  if (!storage) return 'used'
  try {
    return normalizeContextMeterMode(storage.getItem(CONTEXT_METER_STORAGE_KEY))
  } catch {
    return 'used'
  }
}

export function writeContextMeterMode(
  mode: ContextMeterDisplayMode,
  storage: ContextMeterStorageLike | null = getDefaultStorage(),
  win: ContextMeterWindowLike | null = getDefaultWindow(),
): ContextMeterDisplayMode {
  const normalized = normalizeContextMeterMode(mode)
  if (storage) {
    try {
      storage.setItem(CONTEXT_METER_STORAGE_KEY, normalized)
    } catch {
      // Ignore private-mode / quota errors; still notify same-tab listeners.
    }
  }
  if (win && typeof win.dispatchEvent === 'function') {
    try {
      if (typeof CustomEvent === 'function') {
        win.dispatchEvent(new CustomEvent(CONTEXT_METER_EVENT_NAME, { detail: normalized }))
      }
    } catch {
      // Non-fatal in minimal test environments.
    }
  }
  return normalized
}

export function subscribeContextMeterMode(
  listener: (mode: ContextMeterDisplayMode) => void,
  win: ContextMeterWindowLike | null = getDefaultWindow(),
  storage: ContextMeterStorageLike | null = getDefaultStorage(),
): () => void {
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {}
  }

  const onCustom = (ev: unknown) => {
    const detail = ev && typeof ev === 'object' ? (ev as { detail?: unknown }).detail : undefined
    listener(detail !== undefined ? normalizeContextMeterMode(detail) : readContextMeterMode(storage))
  }

  const onStorage = (ev: unknown) => {
    const storageEv = ev && typeof ev === 'object' ? (ev as { key?: string | null; newValue?: string | null }) : null
    if (!storageEv || storageEv.key === null || storageEv.key === CONTEXT_METER_STORAGE_KEY) {
      const next =
        storageEv && storageEv.key === CONTEXT_METER_STORAGE_KEY
          ? normalizeContextMeterMode(storageEv.newValue)
          : readContextMeterMode(storage)
      listener(next)
    }
  }

  win.addEventListener(CONTEXT_METER_EVENT_NAME, onCustom)
  win.addEventListener('storage', onStorage)

  return () => {
    win.removeEventListener(CONTEXT_METER_EVENT_NAME, onCustom)
    win.removeEventListener('storage', onStorage)
  }
}

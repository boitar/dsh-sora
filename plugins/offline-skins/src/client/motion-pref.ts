/**
 * Client-side preference store & real-time sync helpers for the VDI-safe
 * Interface Motion setting (`standard` vs `off`).
 *
 * Synchronously sets or removes `html[data-motion="off"]` on first frame,
 * persists to `localStorage` under `dsh-sora:motion-pref:v1`, broadcasts
 * same-tab live updates via CustomEvent, and syncs across tabs via `storage`.
 *
 * @module @dsh-sora/dsh-offline-skins/client/motion-pref
 */

import type { MotionPreference } from '../color-engine.ts'

export const MOTION_STORAGE_KEY = 'dsh-sora:motion-pref:v1'
export const MOTION_EVENT_NAME = 'dsh-sora:motion-pref'
export const MOTION_SETTING_ID = 'dsh-sora-interface-motion'
export const MOTION_SETTING_ORDER = 26

export interface MotionStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface MotionWindowLike {
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  dispatchEvent(event: Event): boolean
}

export interface MotionDocumentLike {
  readonly documentElement: {
    setAttribute(name: string, value: string): void
    removeAttribute(name: string): void
    getAttribute(name: string): string | null
    dataset?: Record<string, string | undefined>
  }
}

function getDefaultStorage(): MotionStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function getDefaultWindow(): MotionWindowLike | null {
  try {
    return typeof window !== 'undefined' ? (window as unknown as MotionWindowLike) : null
  } catch {
    return null
  }
}

export function normalizeMotionPreference(raw: unknown): MotionPreference {
  return raw === 'off' ? 'off' : 'standard'
}

export function applyMotionPreferenceToDocument(
  doc: MotionDocumentLike | undefined,
  mode: MotionPreference,
): void {
  if (!doc) return
  if (mode === 'off') {
    doc.documentElement.setAttribute('data-motion', 'off')
  } else {
    doc.documentElement.removeAttribute('data-motion')
  }
}

export function readMotionPreference(
  storage: MotionStorageLike | null = getDefaultStorage(),
  fallbackStateKey?: string,
): MotionPreference {
  if (!storage) return 'standard'
  try {
    const direct = storage.getItem(MOTION_STORAGE_KEY)
    if (direct === 'off' || direct === 'standard') {
      return direct
    }
    if (fallbackStateKey) {
      const rawState = storage.getItem(fallbackStateKey)
      if (rawState) {
        const parsed = JSON.parse(rawState) as { motion?: unknown }
        if (parsed && typeof parsed === 'object' && parsed.motion === 'off') {
          return 'off'
        }
      }
    }
  } catch {
    return 'standard'
  }
  return 'standard'
}

export function writeMotionPreference(
  mode: MotionPreference,
  storage: MotionStorageLike | null = getDefaultStorage(),
  win: MotionWindowLike | null = getDefaultWindow(),
): MotionPreference {
  const normalized = normalizeMotionPreference(mode)
  if (storage) {
    try {
      storage.setItem(MOTION_STORAGE_KEY, normalized)
    } catch {
      // Ignore private-mode / quota errors; still notify same-tab listeners.
    }
  }
  if (win && typeof win.dispatchEvent === 'function') {
    try {
      if (typeof CustomEvent === 'function') {
        win.dispatchEvent(new CustomEvent(MOTION_EVENT_NAME, { detail: normalized }))
      }
    } catch {
      // Non-fatal in minimal test environments.
    }
  }
  return normalized
}

export function subscribeMotionPreference(
  listener: (mode: MotionPreference) => void,
  win: MotionWindowLike | null = getDefaultWindow(),
  storage: MotionStorageLike | null = getDefaultStorage(),
): () => void {
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {}
  }

  const onCustom = (ev: unknown) => {
    const detail = ev && typeof ev === 'object' ? (ev as { detail?: unknown }).detail : undefined
    listener(detail !== undefined ? normalizeMotionPreference(detail) : readMotionPreference(storage))
  }

  const onStorage = (ev: unknown) => {
    const storageEv = ev && typeof ev === 'object' ? (ev as { key?: string | null; newValue?: string | null }) : null
    if (!storageEv || storageEv.key === null || storageEv.key === MOTION_STORAGE_KEY) {
      const next =
        storageEv && storageEv.key === MOTION_STORAGE_KEY
          ? normalizeMotionPreference(storageEv.newValue)
          : readMotionPreference(storage)
      listener(next)
    }
  }

  win.addEventListener(MOTION_EVENT_NAME, onCustom)
  win.addEventListener('storage', onStorage)

  return () => {
    win.removeEventListener(MOTION_EVENT_NAME, onCustom)
    win.removeEventListener('storage', onStorage)
  }
}

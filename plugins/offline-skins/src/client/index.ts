/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-offline-skins`.
 *
 * - Removed from left sidebar (`sidebar.footer.action` removed completely).
 * - Registered in `settings.section` (`id: 'dsh-sora-offline-skins'`, `order: 220`)
 *   together with `settings.section.icon` (`id: 'dsh-sora-offline-skins'`).
 * - Registers two `settings.general.item` controls:
 *   1. Context meter display (`order: 25`)
 *   2. Interface motion (`standard` / `off`, `order: 26`) with first-frame
 *      synchronous `html[data-motion="off"]` enforcement.
 * - Appearance page: 2 flagship hand-tuned cards (120px mini workbench previews)
 *   + collapsible Classic 8 preset row (dot preview when collapsed; light/dark
 *   grouped max-5-column responsive grid when expanded) + 5 polarity-adaptive
 *   quick accents & Reset Default + focus-preserving 4-color OKLab live palette
 *   editor (5-pair WCAG check, red-border invalid hex hint, hold-to-preview,
 *   auto-revert unsaved draft + toast) + offline background image (4–40% opacity)
 *   + local JSON skin extensions.
 *
 * @module @dsh-sora/dsh-offline-skins/client
 */

import {
  QUICK_ACCENT_PRESETS,
  contrastRatio,
  derivePaletteTokens,
  hexToHsl,
  hslToHex,
  normalizeHex,
  resolveQuickAccent,
  validateCorePalette,
  validatePaletteContrast,
  wcagGrade,
  type CorePalette,
  type DerivedPaletteTokens,
  type MotionPreference,
  type ReadingWidthPreference,
  type ThemeAppearance,
} from '../color-engine.ts'
import {
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  FLAGSHIP_THEME_IDS,
  getBuiltinThemeById,
  resolveMigratedThemeId,
  type BuiltinThemeDefinition,
} from '../themes.ts'
import {
  OFFLINE_SKINS_MESSAGES,
  resolveLocale,
  t,
  type OfflineSkinsLocaleKey,
  type SupportedLocale,
} from './locales.ts'
import {
  CONTEXT_METER_SETTING_ID,
  CONTEXT_METER_SETTING_ORDER,
  readContextMeterMode,
  subscribeContextMeterMode,
  writeContextMeterMode,
  type ContextMeterDisplayMode,
} from './context-meter-pref.ts'
import {
  MOTION_SETTING_ID,
  MOTION_SETTING_ORDER,
  applyMotionPreferenceToDocument,
  normalizeMotionPreference,
  readMotionPreference,
  subscribeMotionPreference,
  writeMotionPreference,
  type MotionDocumentLike,
} from './motion-pref.ts'
import {
  READING_WIDTH_MAX_PX,
  READING_WIDTH_MIN_PX,
  applyLiveReadingWidthAxisPx,
  applyReadingWidthToDocument,
  normalizeReadingWidth,
  normalizeReadingWidthPx,
  readReadingWidthPreference,
  readReadingWidthPxPreference,
  readReadingWidthState,
  subscribeReadingWidthState,
  writeReadingWidthState,
  type ReadingWidthDocumentLike,
  type ReadingWidthState,
} from './reading-width-pref.ts'
import { mountReadingWidthRailObserver } from './reading-width-rail.ts'
import { mountTableExpandObserver } from './table-expand.ts'
import {
  API_BACKGROUND_CURRENT_URL,
  applyBuiltinTheme,
  applyCustomBackgroundToDocument,
  applyCustomPalette,
  applyPaletteTheme,
  buildBackgroundImageUrl,
  setPeekShellMode,
  type ClientCustomBackground,
  type DocumentLike,
} from './theme-color.ts'

export { OFFLINE_SKINS_MESSAGES, resolveLocale, t } from './locales.ts'
export * from '../color-engine.ts'
export * from '../themes.ts'
export * from './context-meter-pref.ts'
export * from './motion-pref.ts'
export * from './reading-width-pref.ts'
export * from './reading-width-rail.ts'
export * from './table-expand.ts'
export * from './theme-color.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const LOCALE_NAMESPACE = 'dshSoraOfflineSkins'
export const SETTINGS_SECTION_ID = 'dsh-sora-offline-skins'
export const STORAGE_KEY_V2 = 'dsh-sora:offline-skins:state:v2'
export const LEGACY_STORAGE_KEY_V1 = 'dsh-sora:offline-skins:selection:v1'
export const API_CATALOG_URL = './api/dsh-sora/offline-skins/catalog'
export const API_STATE_URL = './api/dsh-sora/offline-skins/state'
export const API_BACKGROUND_URL = './api/dsh-sora/offline-skins/background'
export const MAX_CLIENT_BACKGROUND_BYTES = 16 * 1024 * 1024
export const UI_STYLE_ELEMENT_ID = 'dsh-sora-offline-skins-ui-styles'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(init: T): { current: T }
  memo?<T>(component: T): T
}

function memoizeComponent<T>(React: ReactLike, component: T): T {
  return typeof React.memo === 'function' ? React.memo(component) : component
}

// Shared per-domain monotonic mutation generations, in-flight counters, and offline-pending
// flags across boot reconciliation, settings mount GET, theme/background saves, and incremental
// motion toggles. Prevents cross-section stale GETs, out-of-order PUT responses, and offline
// staging races from overwriting newer user actions.
let sharedThemeMutationGen = 0
let sharedThemeRequestSeq = 0
let sharedThemeInFlight = 0
let sharedThemeOfflinePending = false
const themeSavingListeners = new Set<(saving: boolean) => void>()

let sharedCatalogReqGen = 0

let sharedMotionMutationGen = 0
let sharedMotionInFlight = 0
let sharedMotionOfflinePending = false
let sharedMotionRequestSeq = 0
let sharedMotionSyncQueue: Promise<void> = Promise.resolve()

let sharedBgMutationGen = 0
let sharedBgRequestSeq = 0
let sharedBgInFlight = 0
let sharedBgOfflinePending = false

let sharedReadingWidthMutationGen = 0
let sharedReadingWidthInFlight = 0
let sharedReadingWidthOfflinePending = false
let sharedReadingWidthRequestSeq = 0
let sharedReadingWidthSyncQueue: Promise<void> = Promise.resolve()

function notifyThemeSavingListeners(): void {
  const isSaving = sharedThemeInFlight > 0
  for (const listener of [...themeSavingListeners]) {
    try {
      listener(isSaving)
    } catch {
      // Ignore detached listener errors
    }
  }
}

function adjustSharedThemeInFlight(delta: number): void {
  sharedThemeInFlight = Math.max(0, sharedThemeInFlight + delta)
  notifyThemeSavingListeners()
}

function subscribeThemeSaving(listener: (saving: boolean) => void): () => void {
  themeSavingListeners.add(listener)
  return () => {
    themeSavingListeners.delete(listener)
  }
}

type SyncFetchResult =
  | { readonly ok: true; readonly promise: Promise<Response> }
  | { readonly ok: false; readonly error: unknown }

function invokeFetchSafely(input: string, init: RequestInit): SyncFetchResult {
  try {
    const res = fetch(input, init) as unknown
    if (!res || typeof (res as PromiseLike<Response>).then !== 'function') {
      return { ok: false, error: new TypeError('fetch did not return a Promise') }
    }
    return { ok: true, promise: res as Promise<Response> }
  } catch (err) {
    return { ok: false, error: err }
  }
}

export function __resetOfflineSkinsSyncStateForTest(): void {
  sharedThemeMutationGen = 0
  sharedThemeRequestSeq = 0
  sharedThemeInFlight = 0
  sharedThemeOfflinePending = false
  themeSavingListeners.clear()
  sharedCatalogReqGen = 0
  sharedMotionMutationGen = 0
  sharedMotionInFlight = 0
  sharedMotionOfflinePending = false
  sharedMotionRequestSeq = 0
  sharedMotionSyncQueue = Promise.resolve()
  sharedBgMutationGen = 0
  sharedBgRequestSeq = 0
  sharedBgInFlight = 0
  sharedBgOfflinePending = false
  sharedReadingWidthMutationGen = 0
  sharedReadingWidthInFlight = 0
  sharedReadingWidthOfflinePending = false
  sharedReadingWidthRequestSeq = 0
  sharedReadingWidthSyncQueue = Promise.resolve()
}

export function getOfflineSkinsSyncGenerations(): {
  readonly themeGen: number
  readonly motionGen: number
  readonly bgGen: number
  readonly readingWidthGen: number
} {
  return {
    themeGen: sharedThemeMutationGen,
    motionGen: sharedMotionMutationGen,
    bgGen: sharedBgMutationGen,
    readingWidthGen: sharedReadingWidthMutationGen,
  }
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

interface LocaleServiceLike {
  register?(ns: string, lang: string, dict: Record<string, string>): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

export interface OfflineSkinsClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

export interface LocalPaletteSnapshot {
  readonly id: string
  readonly palette: CorePalette
}

export interface StoredClientAppearance {
  readonly version: 2
  readonly activeThemeId: string
  readonly customPalette: CorePalette | null
  readonly localPaletteSnapshot?: LocalPaletteSnapshot | null
  readonly background?: ClientCustomBackground | null
  readonly motion?: MotionPreference
  readonly readingWidth?: ReadingWidthPreference
  readonly readingWidthPx?: number | null
  readonly migrationNotice?: {
    readonly fromId: string
    readonly toId: string
  } | null
}

function parseLocalPaletteSnapshot(raw: unknown): LocalPaletteSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !obj.id.startsWith('local-')) return null
  const checked = validateCorePalette(obj.palette)
  if (!checked.ok) return null
  if (!validatePaletteContrast(derivePaletteTokens(checked.palette)).ok) return null
  return { id: obj.id, palette: checked.palette }
}

export function readActiveBrandName(): string {
  const g = globalThis as { __DSH_SORA_BRAND__?: { readonly name?: string } }
  const raw = g.__DSH_SORA_BRAND__?.name
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'DSH Sora'
}

function parseClientBackground(raw: unknown): ClientCustomBackground | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.fileName !== 'string' ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.revision !== 'string' ||
    !/^[a-zA-Z0-9_-]{4,64}$/.test(obj.revision)
  ) {
    return null
  }
  const opacity = typeof obj.opacity === 'number' && Number.isFinite(obj.opacity) ? obj.opacity : 0.18
  const blurPx = typeof obj.blurPx === 'number' && Number.isFinite(obj.blurPx) ? obj.blurPx : 0
  const surfaceOpacity =
    typeof obj.surfaceOpacity === 'number' && Number.isFinite(obj.surfaceOpacity) ? obj.surfaceOpacity : 0.88
  return {
    fileName: obj.fileName,
    mimeType: obj.mimeType,
    revision: obj.revision,
    opacity,
    blurPx,
    surfaceOpacity,
  }
}

interface LocalJsonThemeView {
  readonly id: string
  readonly name: string
  readonly fileName: string
  readonly appearance: ThemeAppearance
  readonly bg: string
  readonly bgElevated: string
  readonly fg: string
  readonly accent: string
}

interface SkippedSkinFileView {
  readonly fileName: string
  readonly reason: string
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function getLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function detectActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    if (typeof localeSvc?.getSnapshot === 'function') {
      const snap = localeSvc.getSnapshot()
      if (typeof snap === 'string') return resolveLocale(snap)
      if (snap && typeof snap.active === 'string') return resolveLocale(snap.active)
      if (snap && typeof snap.locale === 'string') return resolveLocale(snap.locale)
    }
    if (typeof localeSvc?.current === 'function') return resolveLocale(localeSvc.current())
    if (typeof localeSvc?.current === 'string') return resolveLocale(localeSvc.current)
    if (typeof localeSvc?.locale === 'string') return resolveLocale(localeSvc.locale)
  } catch {
    // fallback
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
}

export function readStoredAppearance(storage: StorageLike | null = getLocalStorage()): StoredClientAppearance {
  if (!storage) {
    return {
      version: 2,
      activeThemeId: DEFAULT_DARK_THEME_ID,
      customPalette: null,
      motion: 'standard',
      readingWidth: 'standard',
      readingWidthPx: null,
    }
  }
  const storedMotion = readMotionPreference(storage, STORAGE_KEY_V2)
  const storedReadingWidth = readReadingWidthPreference(storage, STORAGE_KEY_V2)
  const storedReadingWidthPx = readReadingWidthPxPreference(storage, STORAGE_KEY_V2)
  // 1. Check v2 storage first
  try {
    const rawV2 = storage.getItem(STORAGE_KEY_V2)
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Record<string, unknown>
      const id = typeof parsed.activeThemeId === 'string' ? parsed.activeThemeId : DEFAULT_DARK_THEME_ID
      let customPalette: CorePalette | null = null
      if (parsed.customPalette) {
        const checked = validateCorePalette(parsed.customPalette)
        if (checked.ok) customPalette = checked.palette
      }
      const background = parseClientBackground(parsed.background)
      const localPaletteSnapshot = parseLocalPaletteSnapshot(parsed.localPaletteSnapshot)
      const motion = parsed.motion === 'off' || parsed.motion === 'standard' ? parsed.motion : storedMotion
      const readingWidth =
        parsed.readingWidth === 'standard' ||
        parsed.readingWidth === 'wide' ||
        parsed.readingWidth === 'full'
          ? parsed.readingWidth
          : storedReadingWidth
      const readingWidthPx =
        parsed.readingWidthPx !== undefined
          ? normalizeReadingWidthPx(parsed.readingWidthPx)
          : storedReadingWidthPx
      if (id === CUSTOM_THEME_ID && customPalette) {
        return {
          version: 2,
          activeThemeId: CUSTOM_THEME_ID,
          customPalette,
          localPaletteSnapshot,
          background,
          motion,
          readingWidth,
          readingWidthPx,
        }
      }
      if (id.startsWith('local-')) {
        return {
          version: 2,
          activeThemeId: id,
          customPalette,
          localPaletteSnapshot,
          background,
          motion,
          readingWidth,
          readingWidthPx,
        }
      }
      const migrated = resolveMigratedThemeId(id)
      const notice = migrated.migratedFromRemovedSkin && migrated.originalId
        ? { fromId: migrated.originalId, toId: migrated.themeId }
        : null
      return {
        version: 2,
        activeThemeId: migrated.themeId,
        customPalette,
        localPaletteSnapshot,
        background,
        motion,
        readingWidth,
        readingWidthPx,
        ...(notice ? { migrationNotice: notice } : {}),
      }
    }
  } catch {
    // fall through to v1 check
  }

  // 2. Migrate legacy v1 storage (including removed image skins!)
  try {
    const rawV1 = storage.getItem(LEGACY_STORAGE_KEY_V1)
    if (rawV1) {
      const parsed = JSON.parse(rawV1) as { kind?: string; id?: string; appearance?: ThemeAppearance }
      const polarity: ThemeAppearance | undefined =
        parsed.appearance === 'light' || parsed.appearance === 'dark' ? parsed.appearance : undefined
      const migrated = resolveMigratedThemeId(parsed.id, polarity)
      const next: StoredClientAppearance = {
        version: 2,
        activeThemeId: migrated.themeId,
        customPalette: null,
        motion: storedMotion,
        readingWidth: storedReadingWidth,
        readingWidthPx: storedReadingWidthPx,
        migrationNotice:
          parsed.kind === 'skin' || migrated.migratedFromRemovedSkin
            ? { fromId: parsed.id ?? 'legacy-skin', toId: migrated.themeId }
            : null,
      }
      writeStoredAppearance(next, storage)
      return next
    }
  } catch {
    // ignore corrupt v1
  }

  return {
    version: 2,
    activeThemeId: DEFAULT_DARK_THEME_ID,
    customPalette: null,
    motion: storedMotion,
    readingWidth: storedReadingWidth,
    readingWidthPx: storedReadingWidthPx,
  }
}

export function writeStoredAppearance(
  state: StoredClientAppearance,
  storage: StorageLike | null = getLocalStorage(),
): void {
  if (!storage) return
  try {
    const motion = normalizeMotionPreference(state.motion ?? readMotionPreference(storage))
    const readingWidth = normalizeReadingWidth(
      state.readingWidth ?? readReadingWidthPreference(storage),
    )
    const readingWidthPx =
      state.readingWidthPx !== undefined
        ? normalizeReadingWidthPx(state.readingWidthPx)
        : readReadingWidthPxPreference(storage)
    const localPaletteSnapshot = parseLocalPaletteSnapshot(state.localPaletteSnapshot)
    storage.setItem(
      STORAGE_KEY_V2,
      JSON.stringify({
        version: 2,
        activeThemeId: state.activeThemeId,
        customPalette: state.customPalette,
        ...(localPaletteSnapshot ? { localPaletteSnapshot } : {}),
        background: state.background ?? null,
        motion,
        readingWidth,
        readingWidthPx,
        ...(state.migrationNotice ? { migrationNotice: state.migrationNotice } : {}),
      }),
    )
  } catch {
    // storage quota / private mode
  }
}

function patchStoredMotionIfPresent(
  mode: MotionPreference,
  storage: StorageLike | null = getLocalStorage(),
): void {
  if (!storage) return
  try {
    const rawV2 = storage.getItem(STORAGE_KEY_V2)
    if (!rawV2) return
    const parsed = JSON.parse(rawV2) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    storage.setItem(STORAGE_KEY_V2, JSON.stringify({ ...parsed, motion: mode }))
  } catch {
    // Ignore storage errors
  }
}

function patchStoredReadingWidthIfPresent(
  mode: ReadingWidthPreference,
  px: number | null,
  storage: StorageLike | null = getLocalStorage(),
): void {
  if (!storage) return
  try {
    const rawV2 = storage.getItem(STORAGE_KEY_V2)
    if (!rawV2) return
    const parsed = JSON.parse(rawV2) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    storage.setItem(
      STORAGE_KEY_V2,
      JSON.stringify({ ...parsed, readingWidth: mode, readingWidthPx: normalizeReadingWidthPx(px) }),
    )
  } catch {
    // Ignore storage errors
  }
}

function commitReadingWidthState(next: ReadingWidthState): ReadingWidthState {
  sharedReadingWidthMutationGen += 1
  const reqSeq = ++sharedReadingWidthRequestSeq
  const capturedThemeGen = sharedThemeMutationGen
  const themeInFlightAtStart = sharedThemeInFlight > 0
  const capturedBgGen = sharedBgMutationGen
  const bgInFlightAtStart = sharedBgInFlight > 0
  const capturedMotionGen = sharedMotionMutationGen
  const motionInFlightAtStart = sharedMotionInFlight > 0
  const committed = writeReadingWidthState(next)
  if (typeof document !== 'undefined') {
    applyReadingWidthToDocument(
      document as unknown as ReadingWidthDocumentLike,
      committed.readingWidth,
      committed.readingWidthPx,
    )
  }
  patchStoredReadingWidthIfPresent(committed.readingWidth, committed.readingWidthPx)

  if (typeof fetch !== 'function') {
    sharedReadingWidthOfflinePending = true
    return committed
  }

  sharedReadingWidthInFlight += 1
  sharedReadingWidthSyncQueue = sharedReadingWidthSyncQueue
    .then(async () => {
      try {
        const invoked = invokeFetchSafely(API_STATE_URL, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            readingWidth: committed.readingWidth,
            readingWidthPx: committed.readingWidthPx,
          }),
        })
        if (!invoked.ok) {
          // Synchronous fetch invocation error: do NOT permanently latch sharedReadingWidthOfflinePending.
          return
        }
        const resp = await invoked.promise
        if (!resp.ok) {
          if (reqSeq === sharedReadingWidthRequestSeq) sharedReadingWidthOfflinePending = true
          return
        }
        const confirmed = (await resp.json()) as {
          activeThemeId?: string
          customPalette?: CorePalette | null
          background?: unknown
          motion?: unknown
          readingWidth?: unknown
          readingWidthPx?: unknown
        }
        if (reqSeq !== sharedReadingWidthRequestSeq) return
        sharedReadingWidthOfflinePending = false
        const canMergeTheme =
          !themeInFlightAtStart &&
          capturedThemeGen === sharedThemeMutationGen &&
          sharedThemeInFlight === 0 &&
          !sharedThemeOfflinePending
        const canMergeBg =
          !bgInFlightAtStart &&
          capturedBgGen === sharedBgMutationGen &&
          sharedBgInFlight === 0 &&
          !sharedBgOfflinePending
        const canMergeMotion =
          !motionInFlightAtStart &&
          capturedMotionGen === sharedMotionMutationGen &&
          sharedMotionInFlight === 0 &&
          !sharedMotionOfflinePending
        if (canMergeTheme && confirmed && typeof confirmed.activeThemeId === 'string') {
          const prev = readStoredAppearance()
          const merged: StoredClientAppearance = {
            version: 2,
            activeThemeId: confirmed.activeThemeId,
            customPalette: confirmed.customPalette ?? null,
            localPaletteSnapshot: prev.localPaletteSnapshot ?? null,
            background: canMergeBg ? parseClientBackground(confirmed.background) : (prev.background ?? null),
            motion: canMergeMotion
              ? confirmed.motion === 'off' || confirmed.motion === 'standard'
                ? confirmed.motion
                : (prev.motion ?? readMotionPreference(getLocalStorage(), STORAGE_KEY_V2))
              : readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: committed.readingWidth,
            readingWidthPx: committed.readingWidthPx,
            migrationNotice: prev.migrationNotice ?? null,
          }
          writeStoredAppearance(merged)
        }
      } catch {
        if (reqSeq === sharedReadingWidthRequestSeq) sharedReadingWidthOfflinePending = true
      } finally {
        sharedReadingWidthMutationGen += 1
        sharedReadingWidthInFlight = Math.max(0, sharedReadingWidthInFlight - 1)
      }
    })
    .catch(() => {})

  return committed
}

function applyStoredToDocument(
  doc: DocumentLike | undefined,
  state: StoredClientAppearance,
  localThemes: readonly LocalJsonThemeView[] = [],
  options?: { readonly syncMotion?: boolean; readonly syncReadingWidth?: boolean },
): void {
  if (!doc) return
  if (state.activeThemeId === CUSTOM_THEME_ID && state.customPalette) {
    applyCustomPalette(doc, state.customPalette, { enforceReadableFallback: true })
  } else if (state.activeThemeId.startsWith('local-')) {
    const found = localThemes.find((lt) => lt.id === state.activeThemeId)
    if (found) {
      applyPaletteTheme(doc, found.id, found, { enforceReadableFallback: true })
    } else if (state.localPaletteSnapshot && state.localPaletteSnapshot.id === state.activeThemeId) {
      applyPaletteTheme(doc, state.activeThemeId, state.localPaletteSnapshot.palette, {
        enforceReadableFallback: true,
      })
    } else {
      applyBuiltinTheme(doc, state.activeThemeId)
    }
  } else {
    applyBuiltinTheme(doc, state.activeThemeId)
  }
  applyCustomBackgroundToDocument(doc, state.background ?? null)
  if (options?.syncMotion !== false && state.motion) {
    applyMotionPreferenceToDocument(doc as unknown as MotionDocumentLike, state.motion)
  }
  if (options?.syncReadingWidth !== false && state.readingWidth) {
    applyReadingWidthToDocument(
      doc as unknown as ReadingWidthDocumentLike,
      state.readingWidth,
      state.readingWidthPx ?? null,
    )
  }
}

function showFloatingToast(doc: Document | undefined, message: string): void {
  if (!doc || !doc.body) return
  const toast = doc.createElement('div')
  toast.textContent = message
  toast.setAttribute('role', 'status')
  toast.style.position = 'fixed'
  toast.style.left = '50%'
  toast.style.bottom = '20px'
  toast.style.transform = 'translateX(-50%)'
  toast.style.zIndex = '10200'
  toast.style.padding = '8px 14px'
  toast.style.borderRadius = '8px'
  toast.style.fontSize = '12px'
  toast.style.background = 'var(--dsw-alias-toast-bg, #1c1b19)'
  toast.style.color = 'var(--dsw-alias-label-primary-inverted, #ffffff)'
  toast.style.boxShadow = 'var(--dsh-shadow-popover, 0 6px 16px rgba(24, 24, 20, 0.22))'
  doc.body.appendChild(toast)
  setTimeout(() => {
    try {
      toast.remove()
    } catch {
      // ignore
    }
  }, 3200)
}

export function sameCorePalette(a: CorePalette, b: CorePalette): boolean {
  return (
    a.appearance === b.appearance &&
    a.bg.toLowerCase() === b.bg.toLowerCase() &&
    a.bgElevated.toLowerCase() === b.bgElevated.toLowerCase() &&
    a.fg.toLowerCase() === b.fg.toLowerCase() &&
    a.accent.toLowerCase() === b.accent.toLowerCase()
  )
}

export function findMatchingBuiltinTheme(palette: CorePalette): BuiltinThemeDefinition | null {
  return BUILTIN_THEMES.find((bt) => sameCorePalette(bt, palette)) ?? null
}

export function isActivePaletteResolved(
  state: Pick<StoredClientAppearance, 'activeThemeId' | 'customPalette' | 'localPaletteSnapshot'>,
  localThemes: readonly LocalJsonThemeView[] = [],
): boolean {
  if (!state.activeThemeId.startsWith('local-')) return true
  if (localThemes.some((lt) => lt.id === state.activeThemeId)) return true
  return Boolean(state.localPaletteSnapshot && state.localPaletteSnapshot.id === state.activeThemeId)
}

export function resolveActiveCorePalette(
  state: Pick<StoredClientAppearance, 'activeThemeId' | 'customPalette' | 'localPaletteSnapshot'>,
  localThemes: readonly LocalJsonThemeView[] = [],
): CorePalette {
  if (state.activeThemeId === CUSTOM_THEME_ID && state.customPalette) {
    return state.customPalette
  }
  if (state.activeThemeId.startsWith('local-')) {
    const foundLocal = localThemes.find((lt) => lt.id === state.activeThemeId)
    if (foundLocal) {
      return {
        appearance: foundLocal.appearance,
        bg: foundLocal.bg,
        bgElevated: foundLocal.bgElevated,
        fg: foundLocal.fg,
        accent: foundLocal.accent,
      }
    }
    if (state.localPaletteSnapshot && state.localPaletteSnapshot.id === state.activeThemeId) {
      return state.localPaletteSnapshot.palette
    }
  }
  const activeBuiltin =
    getBuiltinThemeById(state.activeThemeId) ?? getBuiltinThemeById(DEFAULT_DARK_THEME_ID)!
  return {
    appearance: activeBuiltin.appearance,
    bg: activeBuiltin.bg,
    bgElevated: activeBuiltin.bgElevated,
    fg: activeBuiltin.fg,
    accent: activeBuiltin.accent,
  }
}

function buildLocalSnapshot(
  activeThemeId: string,
  localThemes: readonly LocalJsonThemeView[],
  fallbackSnapshot?: LocalPaletteSnapshot | null,
): LocalPaletteSnapshot | null {
  if (!activeThemeId.startsWith('local-')) return fallbackSnapshot ?? null
  const found = localThemes.find((lt) => lt.id === activeThemeId)
  if (found) {
    return {
      id: found.id,
      palette: {
        appearance: found.appearance,
        bg: found.bg,
        bgElevated: found.bgElevated,
        fg: found.fg,
        accent: found.accent,
      },
    }
  }
  if (fallbackSnapshot && fallbackSnapshot.id === activeThemeId) {
    return fallbackSnapshot
  }
  return null
}

function resolveTokensForPalette(palette: CorePalette): DerivedPaletteTokens {
  const matched = findMatchingBuiltinTheme(palette)
  if (matched) return matched.tokens
  return derivePaletteTokens(palette)
}

export const UI_CSS = `
.dsh-os-wrap {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
}
.dsh-os-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-os-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.dsh-os-group-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  margin: 0 0 8px 0;
}
.dsh-os-flagship-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 480px) {
  .dsh-os-flagship-grid {
    grid-template-columns: 1fr;
  }
}
.dsh-os-flagship-card {
  appearance: none;
  text-align: left;
  padding: 0;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  color: inherit;
  cursor: pointer;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.dsh-os-flagship-card:hover {
  border-color: var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
}
.dsh-os-flagship-card[data-active="true"] {
  border-color: var(--dsh-accent, #2f5bd8);
  box-shadow: 0 0 0 2px var(--dsh-accent-soft, #e9eefb);
}
.dsh-os-mini-preview {
  height: 120px;
  display: grid;
  grid-template-columns: 32% minmax(0, 1fr);
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  overflow: hidden;
  user-select: none;
}
.dsh-os-mini-side {
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-os-mini-brand {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 4px;
}
.dsh-os-mini-logo {
  width: 12px;
  height: 12px;
  border-radius: 4px;
  flex: none;
}
.dsh-os-mini-bar {
  height: 5px;
  border-radius: 4px;
}
.dsh-os-mini-main {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
}
.dsh-os-mini-flow {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-os-mini-bubble {
  align-self: flex-end;
  width: 58%;
  height: 16px;
  border-radius: 6px 6px 4px 6px;
  padding: 4px 6px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
}
.dsh-os-mini-reply {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-os-mini-code {
  height: 18px;
  border-radius: 4px;
  padding: 0 6px;
  display: flex;
  align-items: center;
  gap: 5px;
}
.dsh-os-mini-composer {
  height: 22px;
  border-radius: 6px;
  padding: 0 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.dsh-os-mini-send {
  width: 20px;
  height: 12px;
  border-radius: 4px;
}
.dsh-os-flagship-foot {
  padding: 8px 14px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-os-flagship-desc {
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-os-classic-box {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  overflow: hidden;
}
.dsh-os-classic-toggle {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  padding: 12px 16px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 13px;
  font-weight: 500;
}
.dsh-os-classic-toggle:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-os-classic-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dsh-os-dot-strip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh-os-dot {
  width: 11px;
  height: 11px;
  border-radius: 999px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  box-sizing: border-box;
  flex: none;
}
.dsh-os-classic-body {
  padding: 10px 16px 14px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  display: flex;
  flex-direction: column;
  gap: 12px;
  container-type: inline-size;
}
.dsh-os-classic-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}
@container (max-width: 560px) {
  .dsh-os-classic-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@container (max-width: 360px) {
  .dsh-os-classic-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.dsh-os-accent-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
}
.dsh-os-accent-group {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-os-accent-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}
.dsh-os-accent-pills {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.dsh-os-accent-dot {
  appearance: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 8px;
  border: 2px solid transparent;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}
.dsh-os-accent-dot[data-active="true"] {
  box-shadow: 0 0 0 2px var(--dsh-raised, #ffffff), 0 0 0 4px var(--dsh-accent, #2f5bd8);
}
.dsh-os-accent-dot:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.dsh-os-width-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
}
.dsh-os-width-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-os-width-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 200px;
}
.dsh-os-width-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}
.dsh-os-width-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-os-width-custom-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-os-width-custom-pill {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--dsh-accent-soft, #e9eefb);
  color: var(--dsh-accent-text, var(--dsh-accent, #2f5bd8));
  white-space: nowrap;
}
.dsh-os-width-slider {
  flex: 1 1 140px;
  min-width: 110px;
  accent-color: var(--dsh-accent, #2f5bd8);
  cursor: pointer;
}
.dsh-os-width-reset {
  padding: 0 10px;
  font-size: 12px;
}
.dsh-os-bg-card {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-os-bg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh-os-bg-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-os-bg-hint {
  margin: 0;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-os-bg-active {
  display: grid;
  grid-template-columns: 116px minmax(0, 1fr);
  gap: 14px;
  align-items: center;
}
@media (max-width: 560px) {
  .dsh-os-bg-active {
    grid-template-columns: 1fr;
  }
}
.dsh-os-bg-thumb {
  width: 116px;
  height: 74px;
  border-radius: 8px;
  object-fit: cover;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-base, transparent));
  display: block;
}
.dsh-os-bg-controls {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dsh-os-bg-slider-row {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr) 44px;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-variant-numeric: tabular-nums;
}
.dsh-os-bg-slider-row input[type="range"] {
  min-width: 0;
  width: 100%;
  max-width: 100%;
  margin: 0;
  box-sizing: border-box;
}
.dsh-os-bg-val {
  text-align: right;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}
.dsh-os-bg-error {
  margin: 0;
  font-size: 12px;
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12px;
  background: var(--dsh-accent-soft, #e9eefb);
  border: 1px solid var(--dsh-accent, #2f5bd8);
}
.dsh-os-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 8px;
}
.dsh-os-card {
  appearance: none;
  text-align: left;
  padding: 8px 9px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  color: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-os-card:hover {
  border-color: var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
}
.dsh-os-card[data-active="true"] {
  border-color: var(--dsh-accent, #2f5bd8);
  box-shadow: 0 0 0 1px var(--dsh-accent, #2f5bd8);
}
.dsh-os-swatches {
  display: flex;
  gap: 3px;
  height: 16px;
  border-radius: 4px;
  overflow: hidden;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-os-swatches span {
  flex: 1 1 0;
}
.dsh-os-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  min-width: 0;
}
.dsh-os-card-head > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-os-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsh-accent, #2f5bd8);
  color: var(--dsh-accent-fg, #ffffff);
  font-weight: 600;
  flex: none;
}
.dsh-os-editor {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dsh-os-editor-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-os-editor-body {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(220px, 1fr);
  gap: 14px;
}
@media (max-width: 680px) {
  .dsh-os-editor-body {
    grid-template-columns: 1fr;
  }
}
.dsh-os-color-rows {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.dsh-os-color-row {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-base, transparent));
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.dsh-os-color-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.dsh-os-color-row-head > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-os-color-inputs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.dsh-os-color-picker {
  width: 26px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}
.dsh-os-hex-input {
  width: 78px;
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, transparent));
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.dsh-os-hex-input[data-invalid="true"] {
  border-color: var(--dsh-danger, #c0392f);
  outline: 1px solid var(--dsh-danger, #c0392f);
}
.dsh-os-hex-err {
  font-size: 11px;
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-sliders {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-os-slider-field {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 11px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-os-slider-field > span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-os-slider-field input[type="range"] {
  min-width: 0;
  width: 100%;
  max-width: 100%;
  margin: 0;
  box-sizing: border-box;
}
.dsh-os-preview-card {
  border-radius: 12px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  border: 1px solid transparent;
}
.dsh-os-derived-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
  min-width: 0;
}
.dsh-os-derived-chip {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dsh-os-derived-label {
  min-width: 0;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-os-derived-swatch {
  height: 18px;
  border-radius: 4px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-os-wcag-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dsh-os-wcag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh-os-grade {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
}
.dsh-os-grade[data-grade="AAA"],
.dsh-os-grade[data-grade="AA"] {
  background: var(--dsh-ok-soft, #e4efe8);
  color: var(--dsh-ok, #2f7d4f);
}
.dsh-os-grade[data-grade="LOW"] {
  background: var(--dsh-danger-soft, #f3dfda);
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-btn {
  appearance: none;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l2, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, transparent));
  color: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dsh-os-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-os-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.dsh-os-btn-primary {
  background: var(--dsh-accent, #2f5bd8);
  color: var(--dsh-accent-fg, #ffffff);
  border-color: transparent;
}
.dsh-os-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsh-accent, #2f5bd8);
}
.dsh-os-save-status {
  font-size: 12px;
  margin-right: auto;
}
.dsh-os-save-status[data-kind="error"] {
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-save-status[data-kind="local-only"] {
  color: var(--dsh-warn, #9a5b07);
}
.dsh-os-save-status[data-kind="saved"] {
  color: var(--dsh-ok, #2f7d4f);
}
.dsh-os-seg {
  display: inline-flex;
  border-radius: 8px;
  padding: 3px;
  gap: 2px;
  border: 0;
  background: var(--dsh-seg-track, var(--dsh-sunken, #edece8));
}
.dsh-os-seg button {
  appearance: none;
  border: 0;
  height: 24px;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
  font-weight: 500;
  padding: 0 10px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-os-seg button[data-active="true"] {
  background: var(--dsh-seg-thumb, var(--dsh-raised, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-weight: 600;
  box-shadow: var(--dsh-shadow-control, 0 1px 2px rgba(24, 24, 20, 0.08));
}
.dsh-os-select {
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l2, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-base, transparent));
  color: inherit;
  font-size: 13px;
}
.dsh-os-details {
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, transparent));
  padding: 12px 16px;
}
.dsh-os-details summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
}
.dsh-os-skipped-list {
  margin: 8px 0 0 0;
  padding-left: 16px;
  font-size: 12px;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-os-general-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 12px 0;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-os-general-row-text {
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-os-general-row-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, inherit));
}
.dsh-os-general-row-desc {
  margin-top: 2px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
}
.dsh-os-general-row .dsh-os-seg {
  flex-shrink: 0;
}
`

function ensureUiStyles(doc: Document | undefined): void {
  if (!doc || !doc.head) return
  let el = doc.getElementById(UI_STYLE_ELEMENT_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = UI_STYLE_ELEMENT_ID
    doc.head.appendChild(el)
  }
  if (el.textContent !== UI_CSS) el.textContent = UI_CSS
}

function PaletteSectionIcon(props: { readonly size?: number; readonly active?: boolean }): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' ? props.size : 16
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('path', {
      d: 'M8 2.25A5.75 5.75 0 1 0 13.75 8c0-.9-.65-1.5-1.45-1.5H10.6a1.1 1.1 0 0 1-1.1-1.1c0-.32.14-.62.35-.86.44-.5.2-1.29-.47-1.66A5.7 5.7 0 0 0 8 2.25Z',
    }),
    React.createElement('circle', { cx: 5.5, cy: 7.2, r: 0.7, fill: 'currentColor', stroke: 'none' }),
    React.createElement('circle', { cx: 7.5, cy: 5.2, r: 0.7, fill: 'currentColor', stroke: 'none' }),
    React.createElement('circle', { cx: 5.8, cy: 10.2, r: 0.7, fill: 'currentColor', stroke: 'none' }),
  )
}

type SaveStatusState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'saved' }
  | { readonly kind: 'local-only'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string }

interface FlagshipCardsProps {
  readonly locale: SupportedLocale
  readonly themes: readonly BuiltinThemeDefinition[]
  readonly activeThemeId: string
  readonly dirty: boolean
  readonly onSelect: (id: string, palette: CorePalette) => void
}

interface ClassicPresetsProps {
  readonly locale: SupportedLocale
  readonly classicThemes: readonly BuiltinThemeDefinition[]
  readonly classicLightPresets: readonly BuiltinThemeDefinition[]
  readonly classicDarkPresets: readonly BuiltinThemeDefinition[]
  readonly activeThemeId: string
  readonly dirty: boolean
  readonly onSelect: (id: string, palette: CorePalette) => void
}

interface QuickAccentBarProps {
  readonly locale: SupportedLocale
  readonly baseAppearance: ThemeAppearance
  readonly baseBg: string
  readonly activeAccent: string
  readonly disabled: boolean
  readonly onSelectQuickAccent: (baseLightHex: string) => void
  readonly onResetDefault: () => void
}

interface ReadingWidthCardProps {
  readonly locale: SupportedLocale
  readonly readingWidth: ReadingWidthPreference
  readonly readingWidthPx: number | null
  readonly onSelectReadingWidth: (mode: ReadingWidthPreference) => void
  readonly onChangeReadingWidthPx: (px: number) => void
  readonly onResetReadingWidth: () => void
}

interface BackgroundImageCardProps {
  readonly locale: SupportedLocale
  readonly bgDraft: ClientCustomBackground | null
  readonly bgUploading: boolean
  readonly bgError: string | null
  readonly onFileSelected: (file: File | null | undefined) => void
  readonly onClear: () => void
  readonly onSliderChange: (patch: Partial<Pick<ClientCustomBackground, 'opacity' | 'blurPx' | 'surfaceOpacity'>>) => void
  readonly onSliderCommit: () => void
  readonly onMissingFallback: () => void
}

interface LocalThemesSectionProps {
  readonly locale: SupportedLocale
  readonly localThemes: readonly LocalJsonThemeView[]
  readonly skippedFiles: readonly SkippedSkinFileView[]
  readonly localTruncated: boolean
  readonly activeThemeId: string
  readonly dirty: boolean
  readonly onSelect: (id: string, palette: CorePalette) => void
}

interface PaletteEditorProps {
  readonly locale: SupportedLocale
  readonly baselinePalette: CorePalette
  readonly syncToken: number
  readonly saving: boolean
  readonly needsHostRetry: boolean
  readonly saveStatus: SaveStatusState
  readonly liveDraftRef: { current: CorePalette }
  readonly onDirtyChange: (dirty: boolean) => void
  readonly onDraftEdit: (palette: CorePalette, hasInvalidHex: boolean) => void
  readonly onPreviewPalette: (palette: CorePalette) => void
  readonly onSavePalette: (palette: CorePalette) => void
  readonly onResetDefault: () => void
  readonly onClearSaveStatus: () => void
}

interface SectionSubcomponents {
  readonly React: ReactLike
  readonly FlagshipCards: (props: FlagshipCardsProps) => unknown
  readonly ClassicPresetsCollapsible: (props: ClassicPresetsProps) => unknown
  readonly QuickAccentBar: (props: QuickAccentBarProps) => unknown
  readonly ReadingWidthCard: (props: ReadingWidthCardProps) => unknown
  readonly BackgroundImageCard: (props: BackgroundImageCardProps) => unknown
  readonly LocalThemesSection: (props: LocalThemesSectionProps) => unknown
  readonly PaletteEditor: (props: PaletteEditorProps) => unknown
}

const COLOR_FIELD_DEFS: ReadonlyArray<readonly ['bg' | 'bgElevated' | 'fg' | 'accent', OfflineSkinsLocaleKey]> = [
  ['bg', 'editor.colorBg'],
  ['bgElevated', 'editor.colorBgElevated'],
  ['fg', 'editor.colorFg'],
  ['accent', 'editor.colorAccent'],
]

function buildSectionSubcomponents(React: ReactLike): SectionSubcomponents {
  const FlagshipCards = memoizeComponent(React, function FlagshipCards(props: FlagshipCardsProps): unknown {
    const { locale, themes, activeThemeId, dirty, onSelect } = props
    return React.createElement(
      'div',
      null,
      React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.flagshipGroup')),
      React.createElement(
        'div',
        { className: 'dsh-os-flagship-grid' },
        ...themes.map((theme) => {
          const active = !dirty && activeThemeId === theme.id
          const tk = theme.tokens
          const bubbleBg = theme.appearance === 'light' ? tk.sunken : tk.raised
          return React.createElement(
            'button',
            {
              key: theme.id,
              type: 'button',
              className: 'dsh-os-flagship-card',
              'data-flagship-card': theme.id,
              'data-active': active ? 'true' : undefined,
              onClick: () =>
                onSelect(theme.id, {
                  appearance: theme.appearance,
                  bg: theme.bg,
                  bgElevated: theme.bgElevated,
                  fg: theme.fg,
                  accent: theme.accent,
                }),
            },
            React.createElement(
              'div',
              {
                className: 'dsh-os-mini-preview',
                style: { background: tk.bg, borderBottomColor: tk.line },
              },
              React.createElement(
                'div',
                {
                  className: 'dsh-os-mini-side',
                  style: { background: tk.side, borderRight: `1px solid ${tk.line}` },
                },
                React.createElement(
                  'div',
                  { className: 'dsh-os-mini-brand' },
                  React.createElement('span', { className: 'dsh-os-mini-logo', style: { background: tk.fg } }),
                  React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '52%', background: tk.fg2 } }),
                ),
                React.createElement('span', {
                  className: 'dsh-os-mini-bar',
                  style: { width: '84%', height: '14px', borderRadius: '4px', background: tk.active },
                }),
                React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '70%', background: tk.line2 } }),
                React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '60%', background: tk.line } }),
              ),
              React.createElement(
                'div',
                { className: 'dsh-os-mini-main', style: { background: tk.bg } },
                React.createElement(
                  'div',
                  { className: 'dsh-os-mini-flow' },
                  React.createElement(
                    'div',
                    {
                      className: 'dsh-os-mini-bubble',
                      style: { background: bubbleBg, border: `1px solid ${tk.line}` },
                    },
                    React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '78%', background: tk.fg2 } }),
                  ),
                  React.createElement(
                    'div',
                    { className: 'dsh-os-mini-reply' },
                    React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '88%', background: tk.fg } }),
                    React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '66%', background: tk.fg2 } }),
                  ),
                  React.createElement(
                    'div',
                    {
                      className: 'dsh-os-mini-code',
                      style: { background: tk.sunken, border: `1px solid ${tk.line}` },
                    },
                    React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '16%', background: tk.fg3 } }),
                    React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '48%', background: tk.accentText } }),
                  ),
                ),
                React.createElement(
                  'div',
                  {
                    className: 'dsh-os-mini-composer',
                    style: { background: tk.raised, border: `1px solid ${tk.line2}` },
                  },
                  React.createElement('span', { className: 'dsh-os-mini-bar', style: { width: '42%', background: tk.fg3 } }),
                  React.createElement('span', { className: 'dsh-os-mini-send', style: { background: tk.accent } }),
                ),
              ),
            ),
            React.createElement(
              'div',
              { className: 'dsh-os-flagship-foot' },
              React.createElement(
                'div',
                { className: 'dsh-os-card-head' },
                React.createElement('span', null, locale === 'zh' ? theme.nameZh : theme.name),
                active
                  ? React.createElement('span', { className: 'dsh-os-badge' }, t(locale, 'panel.activeBadge'))
                  : null,
              ),
              React.createElement(
                'div',
                { className: 'dsh-os-flagship-desc' },
                locale === 'zh' ? theme.descriptionZh : theme.description,
              ),
            ),
          )
        }),
      ),
    )
  })

  const ClassicPresetsCollapsible = memoizeComponent(
    React,
    function ClassicPresetsCollapsible(props: ClassicPresetsProps): unknown {
      const { locale, classicThemes, classicLightPresets, classicDarkPresets, activeThemeId, dirty, onSelect } = props
      const [classicOpen, setClassicOpen] = React.useState(false)
      const activeClassicTheme = !dirty
        ? classicThemes.find((x) => x.id === activeThemeId) ?? null
        : null

      const renderPresetCard = (theme: BuiltinThemeDefinition) => {
        const active = !dirty && activeThemeId === theme.id
        return React.createElement(
          'button',
          {
            key: theme.id,
            type: 'button',
            className: 'dsh-os-card',
            'data-classic-card': theme.id,
            'data-active': active ? 'true' : undefined,
            onClick: () =>
              onSelect(theme.id, {
                appearance: theme.appearance,
                bg: theme.bg,
                bgElevated: theme.bgElevated,
                fg: theme.fg,
                accent: theme.accent,
              }),
          },
          React.createElement(
            'div',
            { className: 'dsh-os-swatches' },
            React.createElement('span', { style: { background: theme.bg } }),
            React.createElement('span', { style: { background: theme.bgElevated } }),
            React.createElement('span', { style: { background: theme.fg } }),
            React.createElement('span', { style: { background: theme.accent } }),
          ),
          React.createElement(
            'div',
            { className: 'dsh-os-card-head' },
            React.createElement('span', null, locale === 'zh' ? theme.nameZh : theme.name),
            active
              ? React.createElement('span', { className: 'dsh-os-badge' }, t(locale, 'panel.activeBadge'))
              : null,
          ),
        )
      }

      return React.createElement(
        'div',
        { className: 'dsh-os-classic-box', 'data-classic-presets': 'true' },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-os-classic-toggle',
            'data-classic-toggle': 'true',
            'aria-expanded': classicOpen ? 'true' : 'false',
            onClick: () => setClassicOpen((v) => !v),
          },
          React.createElement('span', null, t(locale, 'panel.classicSummary')),
          React.createElement(
            'span',
            { className: 'dsh-os-classic-right' },
            activeClassicTheme
              ? React.createElement(
                  'span',
                  { className: 'dsh-os-badge' },
                  locale === 'zh' ? activeClassicTheme.nameZh : activeClassicTheme.name,
                )
              : null,
            !classicOpen
              ? React.createElement(
                  'span',
                  { className: 'dsh-os-dot-strip', 'aria-hidden': 'true' },
                  ...classicThemes.map((ct) =>
                    React.createElement('span', {
                      key: ct.id,
                      className: 'dsh-os-dot',
                      style: {
                        background: `linear-gradient(135deg, ${ct.bg} 55%, ${ct.accent} 55%)`,
                      },
                    }),
                  ),
                )
              : null,
            React.createElement('span', { 'aria-hidden': 'true' }, classicOpen ? '▾' : '▸'),
          ),
        ),
        classicOpen
          ? React.createElement(
              'div',
              { className: 'dsh-os-classic-body' },
              React.createElement(
                'div',
                null,
                React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.classicLightGroup')),
                React.createElement('div', { className: 'dsh-os-classic-grid' }, ...classicLightPresets.map(renderPresetCard)),
              ),
              React.createElement(
                'div',
                null,
                React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.classicDarkGroup')),
                React.createElement('div', { className: 'dsh-os-classic-grid' }, ...classicDarkPresets.map(renderPresetCard)),
              ),
            )
          : null,
      )
    },
  )

  const QuickAccentBar = memoizeComponent(React, function QuickAccentBar(props: QuickAccentBarProps): unknown {
    const { locale, baseAppearance, baseBg, activeAccent, disabled, onSelectQuickAccent, onResetDefault } = props
    return React.createElement(
      'div',
      { className: 'dsh-os-accent-bar', 'data-quick-accents': 'true' },
      React.createElement(
        'div',
        { className: 'dsh-os-accent-group' },
        React.createElement('span', { className: 'dsh-os-accent-label' }, t(locale, 'panel.accentLabel')),
        React.createElement(
          'div',
          { className: 'dsh-os-accent-pills', role: 'group', 'aria-label': t(locale, 'panel.accentLabel') },
          ...QUICK_ACCENT_PRESETS.map((preset) => {
            const displayHex = resolveQuickAccent(preset.lightHex, baseAppearance, baseBg)
            const active = !disabled && activeAccent.toLowerCase() === displayHex.toLowerCase()
            const labelKey = `accent.${preset.id}` as OfflineSkinsLocaleKey
            const label = t(locale, labelKey)
            return React.createElement('button', {
              key: preset.id,
              type: 'button',
              className: 'dsh-os-accent-dot',
              'data-quick-accent': preset.id,
              'data-active': active ? 'true' : undefined,
              disabled,
              'aria-label': label,
              'aria-pressed': active ? 'true' : 'false',
              title: `${label} (${displayHex})`,
              style: { background: displayHex },
              onClick: () => {
                if (!disabled) onSelectQuickAccent(preset.lightHex)
              },
            })
          }),
        ),
      ),
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-os-btn',
          'data-reset-default': 'true',
          onClick: onResetDefault,
        },
        t(locale, 'panel.resetDefault'),
      ),
    )
  })

  const READING_WIDTH_CHOICES: ReadonlyArray<readonly [ReadingWidthPreference, OfflineSkinsLocaleKey]> = [
    ['standard', 'readingWidth.standard'],
    ['wide', 'readingWidth.wide'],
    ['full', 'readingWidth.full'],
  ]

  const ReadingWidthCard = memoizeComponent(React, function ReadingWidthCard(props: ReadingWidthCardProps): unknown {
    const {
      locale,
      readingWidth,
      readingWidthPx,
      onSelectReadingWidth,
      onChangeReadingWidthPx,
      onResetReadingWidth,
    } = props
    const isCustom = readingWidthPx !== null
    return React.createElement(
      'div',
      {
        className: 'dsh-os-width-card',
        'data-reading-width-setting': 'true',
      },
      React.createElement(
        'div',
        { className: 'dsh-os-width-top' },
        React.createElement(
          'div',
          { className: 'dsh-os-width-text' },
          React.createElement('div', { className: 'dsh-os-width-title' }, t(locale, 'readingWidth.title')),
          React.createElement('div', { className: 'dsh-os-width-desc' }, t(locale, 'readingWidth.description')),
        ),
        React.createElement(
          'div',
          {
            className: 'dsh-os-seg',
            role: 'radiogroup',
            'aria-label': t(locale, 'readingWidth.title'),
          },
          ...READING_WIDTH_CHOICES.map(([optMode, labelKey]) => {
            const active = !isCustom && readingWidth === optMode
            return React.createElement(
              'button',
              {
                key: optMode,
                type: 'button',
                role: 'radio',
                'aria-checked': active ? 'true' : 'false',
                'data-active': active ? 'true' : undefined,
                'data-reading-width-option': optMode,
                onClick: () => onSelectReadingWidth(optMode),
              },
              t(locale, labelKey),
            )
          }),
        ),
      ),
      isCustom
        ? React.createElement(
            'div',
            { className: 'dsh-os-width-custom-row', 'data-reading-width-custom-row': 'true' },
            React.createElement(
              'span',
              { className: 'dsh-os-width-custom-pill', 'data-reading-width-custom-badge': 'true' },
              t(locale, 'readingWidth.customLabel', { px: readingWidthPx }),
            ),
            React.createElement('input', {
              type: 'range',
              className: 'dsh-os-width-slider',
              min: READING_WIDTH_MIN_PX,
              max: READING_WIDTH_MAX_PX,
              step: 10,
              value: readingWidthPx,
              'aria-label': t(locale, 'readingWidth.sliderLabel'),
              'data-reading-width-slider': 'true',
              onChange: (ev: { target: { value: string } }) => {
                const parsed = normalizeReadingWidthPx(Number(ev.target.value))
                if (parsed !== null) {
                  if (typeof document !== 'undefined') {
                    applyLiveReadingWidthAxisPx(document as unknown as ReadingWidthDocumentLike, parsed)
                  }
                  onChangeReadingWidthPx(parsed)
                }
              },
            }),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-os-btn dsh-os-width-reset',
                'data-reading-width-reset': 'true',
                onClick: onResetReadingWidth,
              },
              t(locale, 'readingWidth.resetDefault'),
            ),
          )
        : null,
    )
  })

  const BackgroundImageCard = memoizeComponent(
    React,
    function BackgroundImageCard(props: BackgroundImageCardProps): unknown {
      const {
        locale,
        bgDraft,
        bgUploading,
        bgError,
        onFileSelected,
        onClear,
        onSliderChange,
        onSliderCommit,
        onMissingFallback,
      } = props
      const fileInputRef = React.useRef<HTMLInputElement | null>(null)
      const opacityPct = bgDraft ? Math.round(bgDraft.opacity * 100) : 18
      const sliderOpacityVal = Math.min(40, Math.max(4, opacityPct))

      return React.createElement(
        'div',
        { className: 'dsh-os-bg-card', 'data-offline-bg-card': 'true' },
        React.createElement('input', {
          ref: fileInputRef,
          type: 'file',
          accept: 'image/png,image/jpeg,image/webp,image/gif',
          style: { display: 'none' },
          onChange: (e: Event) => {
            const input = e.target as HTMLInputElement
            const file = input.files?.[0]
            input.value = ''
            onFileSelected(file)
          },
        }),
        React.createElement(
          'div',
          { className: 'dsh-os-bg-head' },
          React.createElement('strong', { style: { fontSize: '13px' } }, t(locale, 'bg.title')),
          bgDraft
            ? React.createElement(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-os-btn',
                    disabled: bgUploading,
                    onClick: () => fileInputRef.current?.click(),
                  },
                  bgUploading ? t(locale, 'bg.uploading') : t(locale, 'bg.change'),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-os-btn',
                    'data-bg-clear': 'true',
                    disabled: bgUploading,
                    onClick: onClear,
                  },
                  t(locale, 'bg.clear'),
                ),
              )
            : null,
        ),
        !bgDraft
          ? React.createElement(
              'div',
              { className: 'dsh-os-bg-empty' },
              React.createElement('p', { className: 'dsh-os-bg-hint' }, t(locale, 'bg.formatsHint')),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dsh-os-btn',
                  disabled: bgUploading,
                  onClick: () => fileInputRef.current?.click(),
                },
                bgUploading ? t(locale, 'bg.uploading') : t(locale, 'bg.choose'),
              ),
            )
          : React.createElement(
              'div',
              { className: 'dsh-os-bg-active' },
              React.createElement('img', {
                className: 'dsh-os-bg-thumb',
                src: buildBackgroundImageUrl(bgDraft.revision),
                alt: t(locale, 'bg.title'),
                onError: onMissingFallback,
              }),
              React.createElement(
                'div',
                { className: 'dsh-os-bg-controls' },
                React.createElement(
                  'label',
                  { className: 'dsh-os-bg-slider-row' },
                  React.createElement('span', null, t(locale, 'bg.opacity')),
                  React.createElement('input', {
                    type: 'range',
                    'data-bg-opacity-slider': 'true',
                    min: 4,
                    max: 40,
                    step: 1,
                    value: sliderOpacityVal,
                    onChange: (e: Event) => {
                      const pct = Number((e.target as HTMLInputElement).value)
                      onSliderChange({ opacity: Math.round(pct) / 100 })
                    },
                    onPointerUp: onSliderCommit,
                  }),
                  React.createElement('span', { className: 'dsh-os-bg-val' }, `${opacityPct}%`),
                ),
                React.createElement(
                  'label',
                  { className: 'dsh-os-bg-slider-row' },
                  React.createElement('span', null, t(locale, 'bg.blur')),
                  React.createElement('input', {
                    type: 'range',
                    min: 0,
                    max: 24,
                    step: 1,
                    value: Math.round(bgDraft.blurPx),
                    onChange: (e: Event) => {
                      const px = Number((e.target as HTMLInputElement).value)
                      onSliderChange({ blurPx: Math.round(px) })
                    },
                    onPointerUp: onSliderCommit,
                  }),
                  React.createElement('span', { className: 'dsh-os-bg-val' }, `${Math.round(bgDraft.blurPx)}px`),
                ),
                React.createElement(
                  'label',
                  { className: 'dsh-os-bg-slider-row' },
                  React.createElement('span', null, t(locale, 'bg.surfaceOpacity')),
                  React.createElement('input', {
                    type: 'range',
                    min: 78,
                    max: 98,
                    step: 1,
                    value: Math.round(bgDraft.surfaceOpacity * 100),
                    onChange: (e: Event) => {
                      const pct = Number((e.target as HTMLInputElement).value)
                      onSliderChange({ surfaceOpacity: Math.round(pct) / 100 })
                    },
                    onPointerUp: onSliderCommit,
                  }),
                  React.createElement(
                    'span',
                    { className: 'dsh-os-bg-val' },
                    `${Math.round(bgDraft.surfaceOpacity * 100)}%`,
                  ),
                ),
              ),
            ),
        bgError
          ? React.createElement('p', { className: 'dsh-os-bg-error', role: 'alert' }, bgError)
          : null,
      )
    },
  )

  const LocalThemesSection = memoizeComponent(
    React,
    function LocalThemesSection(props: LocalThemesSectionProps): unknown {
      const { locale, localThemes, skippedFiles, localTruncated, activeThemeId, dirty, onSelect } = props
      return React.createElement(
        'details',
        { className: 'dsh-os-details' },
        React.createElement(
          'summary',
          null,
          `${t(locale, 'local.summary')} · ${t(locale, 'local.loadedCount', { count: localThemes.length })}` +
            (skippedFiles.length > 0
              ? ` · ${t(locale, 'local.skippedCount', { count: skippedFiles.length })}`
              : '') +
            (localTruncated ? ` · ${t(locale, 'local.truncatedBadge')}` : ''),
        ),
        localTruncated
          ? React.createElement(
              'p',
              {
                role: 'status',
                'data-local-skins-truncated': 'true',
                style: { margin: '8px 0 0 0', fontSize: '12px', color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))' },
              },
              t(locale, 'local.truncatedNotice', { maxCandidates: 64, maxSkipped: 32 }),
            )
          : null,
        localThemes.length === 0 && skippedFiles.length === 0
          ? React.createElement(
              'p',
              { style: { margin: '8px 0 0 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
              t(locale, 'local.empty'),
            )
          : null,
        localThemes.length > 0
          ? React.createElement(
              'div',
              { className: 'dsh-os-grid', style: { marginTop: '10px' } },
              ...localThemes.map((lt) => {
                const active = !dirty && activeThemeId === lt.id
                return React.createElement(
                  'button',
                  {
                    key: lt.id,
                    type: 'button',
                    className: 'dsh-os-card',
                    'data-local-theme': lt.id,
                    'data-active': active ? 'true' : undefined,
                    onClick: () =>
                      onSelect(lt.id, {
                        appearance: lt.appearance,
                        bg: lt.bg,
                        bgElevated: lt.bgElevated,
                        fg: lt.fg,
                        accent: lt.accent,
                      }),
                  },
                  React.createElement(
                    'div',
                    { className: 'dsh-os-swatches' },
                    React.createElement('span', { style: { background: lt.bg } }),
                    React.createElement('span', { style: { background: lt.bgElevated } }),
                    React.createElement('span', { style: { background: lt.fg } }),
                    React.createElement('span', { style: { background: lt.accent } }),
                  ),
                  React.createElement(
                    'div',
                    { className: 'dsh-os-card-head' },
                    React.createElement('span', { title: lt.fileName }, lt.name),
                    active
                      ? React.createElement('span', { className: 'dsh-os-badge' }, t(locale, 'panel.activeBadge'))
                      : null,
                  ),
                )
              }),
            )
          : null,
        skippedFiles.length > 0
          ? React.createElement(
              'div',
              { style: { marginTop: '10px' } },
              React.createElement('div', { style: { fontSize: '12px', fontWeight: 500 } }, t(locale, 'local.skippedTitle')),
              React.createElement(
                'ul',
                { className: 'dsh-os-skipped-list' },
                ...skippedFiles.map((sf) =>
                  React.createElement('li', { key: sf.fileName }, `${sf.fileName} — ${sf.reason}`),
                ),
              ),
            )
          : null,
      )
    },
  )

  // High-frequency 4-color live draft state is isolated inside PaletteEditor so
  // continuous picker / slider dragging never re-renders sibling cards or parent section.
  const PaletteEditor = memoizeComponent(React, function PaletteEditor(props: PaletteEditorProps): unknown {
    const {
      locale,
      baselinePalette,
      syncToken,
      saving,
      needsHostRetry,
      saveStatus,
      liveDraftRef,
      onDirtyChange,
      onDraftEdit,
      onPreviewPalette,
      onSavePalette,
      onResetDefault,
      onClearSaveStatus,
    } = props

    const [draftPalette, setDraftPalette] = React.useState<CorePalette>(baselinePalette)
    const [hexInputs, setHexInputs] = React.useState<Record<'bg' | 'bgElevated' | 'fg' | 'accent', string>>({
      bg: baselinePalette.bg,
      bgElevated: baselinePalette.bgElevated,
      fg: baselinePalette.fg,
      accent: baselinePalette.accent,
    })
    const [dirtyLocal, setDirtyLocal] = React.useState(false)

    const draftRef = React.useRef<CorePalette>(draftPalette)
    draftRef.current = draftPalette
    const hexInputsRef = React.useRef(hexInputs)
    hexInputsRef.current = hexInputs
    const dirtyLocalRef = React.useRef(dirtyLocal)
    dirtyLocalRef.current = dirtyLocal
    const baselineRef = React.useRef(baselinePalette)
    baselineRef.current = baselinePalette
    const lastSyncTokenRef = React.useRef(syncToken)

    React.useEffect(() => {
      if (lastSyncTokenRef.current !== syncToken) {
        lastSyncTokenRef.current = syncToken
        draftRef.current = baselinePalette
        liveDraftRef.current = baselinePalette
        const nextHex = {
          bg: baselinePalette.bg,
          bgElevated: baselinePalette.bgElevated,
          fg: baselinePalette.fg,
          accent: baselinePalette.accent,
        }
        hexInputsRef.current = nextHex
        dirtyLocalRef.current = false
        setDraftPalette(baselinePalette)
        setHexInputs(nextHex)
        setDirtyLocal(false)
        return
      }
      // Baseline changed while preserving in-flight user edits (B2-D):
      // recompute dirty state against the new baseline without touching draft/hex inputs.
      const anyInvalid = COLOR_FIELD_DEFS.some(([k]) => normalizeHex(hexInputsRef.current[k]) === null)
      const nextDirty = anyInvalid || !sameCorePalette(draftRef.current, baselinePalette)
      if (dirtyLocalRef.current !== nextDirty) {
        dirtyLocalRef.current = nextDirty
        setDirtyLocal(nextDirty)
        onDirtyChange(nextDirty)
      }
    }, [syncToken, baselinePalette, liveDraftRef, onDirtyChange])

    const updateDirtyState = React.useCallback(
      (nextDirty: boolean) => {
        if (dirtyLocalRef.current !== nextDirty) {
          dirtyLocalRef.current = nextDirty
          setDirtyLocal(nextDirty)
          onDirtyChange(nextDirty)
        }
      },
      [onDirtyChange],
    )

    const updateDraftColor = React.useCallback(
      (key: 'bg' | 'bgElevated' | 'fg' | 'accent', hex: string) => {
        onClearSaveStatus()
        const nextHexInputs = { ...hexInputsRef.current, [key]: hex }
        hexInputsRef.current = nextHexInputs
        setHexInputs(nextHexInputs)
        const anyInvalid = COLOR_FIELD_DEFS.some(([k]) => normalizeHex(nextHexInputs[k]) === null)
        const norm = normalizeHex(hex)
        if (!norm) {
          onDraftEdit(draftRef.current, true)
          updateDirtyState(true)
          return
        }
        const nextPalette: CorePalette = { ...draftRef.current, [key]: norm }
        draftRef.current = nextPalette
        liveDraftRef.current = nextPalette
        setDraftPalette(nextPalette)
        const nextDirty = anyInvalid || !sameCorePalette(nextPalette, baselineRef.current)
        onDraftEdit(nextPalette, anyInvalid)
        updateDirtyState(nextDirty)
        onPreviewPalette(nextPalette)
      },
      [liveDraftRef, onClearSaveStatus, onDraftEdit, onPreviewPalette, updateDirtyState],
    )

    const updateDraftPolarity = React.useCallback(
      (appearance: ThemeAppearance) => {
        onClearSaveStatus()
        const nextPalette: CorePalette = { ...draftRef.current, appearance }
        draftRef.current = nextPalette
        liveDraftRef.current = nextPalette
        setDraftPalette(nextPalette)
        const anyInvalid = COLOR_FIELD_DEFS.some(([k]) => normalizeHex(hexInputsRef.current[k]) === null)
        const nextDirty = anyInvalid || !sameCorePalette(nextPalette, baselineRef.current)
        onDraftEdit(nextPalette, anyInvalid)
        updateDirtyState(nextDirty)
        onPreviewPalette(nextPalette)
      },
      [liveDraftRef, onClearSaveStatus, onDraftEdit, onPreviewPalette, updateDirtyState],
    )

    const importPresetIntoDraft = React.useCallback(
      (presetId: string) => {
        const preset = getBuiltinThemeById(presetId)
        if (!preset) return
        onClearSaveStatus()
        const next: CorePalette = {
          appearance: preset.appearance,
          bg: preset.bg,
          bgElevated: preset.bgElevated,
          fg: preset.fg,
          accent: preset.accent,
        }
        const nextHex = {
          bg: next.bg,
          bgElevated: next.bgElevated,
          fg: next.fg,
          accent: next.accent,
        }
        draftRef.current = next
        liveDraftRef.current = next
        hexInputsRef.current = nextHex
        setDraftPalette(next)
        setHexInputs(nextHex)
        const nextDirty = !sameCorePalette(next, baselineRef.current)
        onDraftEdit(next, false)
        updateDirtyState(nextDirty)
        onPreviewPalette(next)
      },
      [liveDraftRef, onClearSaveStatus, onDraftEdit, onPreviewPalette, updateDirtyState],
    )

    const derived: DerivedPaletteTokens = React.useMemo(
      () => resolveTokensForPalette(draftPalette),
      [draftPalette],
    )

    const contrastValidation = React.useMemo(
      () => validatePaletteContrast(derived),
      [derived],
    )

    const hasInvalidHex = COLOR_FIELD_DEFS.some(([k]) => normalizeHex(hexInputs[k]) === null)
    const canSave = !saving && (dirtyLocal || needsHostRetry) && !hasInvalidHex && contrastValidation.ok

    const wcagChecks = React.useMemo(
      (): ReadonlyArray<readonly [OfflineSkinsLocaleKey, number, 3 | 4.5]> => [
        ['editor.contrastFgBg', contrastRatio(derived.fg, derived.bg), 4.5],
        ['editor.contrastMutedBg', contrastRatio(derived.fg2, derived.bg), 4.5],
        ['editor.contrastFg3Bg', contrastRatio(derived.fg3, derived.bg), 3],
        ['editor.contrastAccent', contrastRatio(derived.accentFg, derived.accent), 4.5],
        ['editor.contrastAccentBg', contrastRatio(derived.accent, derived.bg), 3],
      ],
      [derived],
    )
    const allPassWcag = wcagChecks.every(([, ratio, minAa]) => ratio >= minAa)

    const handleSaveClick = React.useCallback(() => {
      const invalidNow = COLOR_FIELD_DEFS.some(([k]) => normalizeHex(hexInputsRef.current[k]) === null)
      if (invalidNow || (!dirtyLocalRef.current && !needsHostRetry)) return
      const tokensNow = resolveTokensForPalette(draftRef.current)
      if (!validatePaletteContrast(tokensNow).ok) return
      onSavePalette(draftRef.current)
    }, [needsHostRetry, onSavePalette])

    const derivedChips: ReadonlyArray<readonly [string, string]> = [
      ['raised', derived.raised],
      ['sunken', derived.sunken],
      ['line', derived.line],
      ['fg2', derived.fg2],
      ['accentSoft', derived.accentSoft],
    ]

    const blockedReason = hasInvalidHex
      ? t(locale, 'editor.saveBlockedInvalidHex')
      : !contrastValidation.ok
        ? t(locale, 'editor.saveBlockedContrast')
        : null

    return React.createElement(
      'div',
      { className: 'dsh-os-editor', 'data-palette-editor': 'true' },
      React.createElement(
        'div',
        { className: 'dsh-os-editor-top' },
        React.createElement('strong', { style: { fontSize: '13px' } }, t(locale, 'editor.title')),
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          React.createElement(
            'div',
            { className: 'dsh-os-seg', role: 'radiogroup', 'aria-label': t(locale, 'editor.basePolarity') },
            React.createElement(
              'button',
              {
                type: 'button',
                'data-active': draftPalette.appearance === 'light' ? 'true' : undefined,
                onClick: () => updateDraftPolarity('light'),
              },
              t(locale, 'editor.light'),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                'data-active': draftPalette.appearance === 'dark' ? 'true' : undefined,
                onClick: () => updateDraftPolarity('dark'),
              },
              t(locale, 'editor.dark'),
            ),
          ),
          React.createElement(
            'select',
            {
              className: 'dsh-os-select',
              value: '',
              onChange: (e: Event) => {
                const val = (e.target as HTMLSelectElement).value
                if (val) importPresetIntoDraft(val)
              },
            },
            React.createElement('option', { value: '' }, t(locale, 'editor.importPreset')),
            ...BUILTIN_THEMES.map((theme) =>
              React.createElement(
                'option',
                { key: theme.id, value: theme.id },
                locale === 'zh' ? theme.nameZh : theme.name,
              ),
            ),
          ),
        ),
      ),

      React.createElement(
        'div',
        { className: 'dsh-os-editor-body' },
        React.createElement(
          'div',
          { className: 'dsh-os-color-rows' },
          ...COLOR_FIELD_DEFS.map(([key, labelKey]) => {
            const hsl = hexToHsl(draftPalette[key])
            const invalidHex = normalizeHex(hexInputs[key]) === null
            return React.createElement(
              'div',
              { key, className: 'dsh-os-color-row' },
              React.createElement(
                'div',
                { className: 'dsh-os-color-row-head' },
                React.createElement('span', { style: { fontSize: '12px', fontWeight: 500 } }, t(locale, labelKey)),
                React.createElement(
                  'div',
                  { className: 'dsh-os-color-inputs' },
                  React.createElement('input', {
                    type: 'color',
                    className: 'dsh-os-color-picker',
                    'data-color-picker': key,
                    value: draftPalette[key],
                    onChange: (e: Event) => updateDraftColor(key, (e.target as HTMLInputElement).value),
                  }),
                  React.createElement('input', {
                    type: 'text',
                    className: 'dsh-os-hex-input',
                    'data-hex-input': key,
                    'data-invalid': invalidHex ? 'true' : undefined,
                    'aria-invalid': invalidHex ? 'true' : undefined,
                    value: hexInputs[key],
                    maxLength: 7,
                    onChange: (e: Event) => updateDraftColor(key, (e.target as HTMLInputElement).value),
                  }),
                ),
              ),
              invalidHex
                ? React.createElement('div', { className: 'dsh-os-hex-err', role: 'alert' }, t(locale, 'editor.invalidHex'))
                : null,
              React.createElement(
                'div',
                { className: 'dsh-os-sliders' },
                React.createElement(
                  'label',
                  { className: 'dsh-os-slider-field' },
                  React.createElement('span', null, t(locale, 'editor.hue')),
                  React.createElement('input', {
                    type: 'range',
                    min: 0,
                    max: 359,
                    value: hsl.h,
                    onChange: (e: Event) => {
                      const nextH = Number((e.target as HTMLInputElement).value)
                      updateDraftColor(key, hslToHex({ h: nextH, s: Math.max(hsl.s, 12), l: hsl.l }))
                    },
                  }),
                ),
                React.createElement(
                  'label',
                  { className: 'dsh-os-slider-field' },
                  React.createElement('span', null, t(locale, 'editor.lightness')),
                  React.createElement('input', {
                    type: 'range',
                    min: 0,
                    max: 100,
                    value: hsl.l,
                    onChange: (e: Event) => {
                      const nextL = Number((e.target as HTMLInputElement).value)
                      updateDraftColor(key, hslToHex({ h: hsl.h, s: hsl.s, l: nextL }))
                    },
                  }),
                ),
              ),
            )
          }),
        ),

        React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 } },
          React.createElement(
            'div',
            {
              className: 'dsh-os-preview-card',
              style: {
                background: derived.bg,
                color: derived.fg,
                borderColor: derived.line,
              },
            },
            React.createElement(
              'div',
              { style: { fontSize: '11px', color: derived.fg2, fontWeight: 500 } },
              t(locale, 'editor.previewTitle'),
            ),
            React.createElement(
              'div',
              {
                style: {
                  alignSelf: 'flex-end',
                  background: derived.appearance === 'light' ? derived.sunken : derived.raised,
                  border: `1px solid ${derived.line}`,
                  padding: '6px 9px',
                  borderRadius: '12px 12px 4px 12px',
                  fontSize: '12px',
                },
              },
              t(locale, 'editor.previewUserMsg'),
            ),
            React.createElement(
              'div',
              { style: { fontSize: '12px', lineHeight: 1.4 } },
              t(locale, 'editor.previewBotMsg'),
            ),
            React.createElement(
              'pre',
              {
                style: {
                  margin: 0,
                  padding: '6px 8px',
                  borderRadius: '7px',
                  background: derived.sunken,
                  border: `1px solid ${derived.line}`,
                  fontSize: '11px',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  overflowX: 'auto',
                  maxWidth: '100%',
                  boxSizing: 'border-box',
                },
              },
              t(locale, 'editor.previewCode'),
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '2px' } },
              React.createElement('span', { style: { fontSize: '11px', color: derived.fg2 } }, readActiveBrandName()),
              React.createElement(
                'span',
                {
                  style: {
                    background: derived.accent,
                    color: derived.accentFg,
                    padding: '3px 9px',
                    borderRadius: '6px',
                    fontSize: '11px',
                    fontWeight: 600,
                  },
                },
                t(locale, 'editor.previewAction'),
              ),
            ),
          ),

          React.createElement(
            'div',
            { style: { minWidth: 0 } },
            React.createElement(
              'div',
              { style: { fontSize: '11px', fontWeight: 500, marginBottom: '5px', color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))' } },
              t(locale, 'editor.derivedTitle'),
            ),
            React.createElement(
              'div',
              { className: 'dsh-os-derived-grid' },
              ...derivedChips.map(([label, hex]) =>
                React.createElement(
                  'div',
                  { key: label, className: 'dsh-os-derived-chip', title: `${label}: ${hex}` },
                  React.createElement('span', { className: 'dsh-os-derived-swatch', style: { background: hex } }),
                  React.createElement('span', { className: 'dsh-os-derived-label' }, label),
                ),
              ),
            ),
          ),

          React.createElement(
            'div',
            { className: 'dsh-os-wcag-list', 'data-wcag-panel': 'true' },
            React.createElement(
              'div',
              { style: { fontSize: '11px', fontWeight: 500, marginBottom: '2px', color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary))' } },
              t(locale, 'editor.contrastTitle'),
            ),
            ...wcagChecks.map(([labelKey, ratio, minAa]) => {
              const grade = wcagGrade(ratio, minAa)
              return React.createElement(
                'div',
                { key: labelKey, className: 'dsh-os-wcag-row', 'data-wcag-row': labelKey },
                React.createElement('span', null, t(locale, labelKey)),
                React.createElement(
                  'span',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                  React.createElement('span', null, `${ratio.toFixed(2)}:1`),
                  React.createElement('span', { className: 'dsh-os-grade', 'data-grade': grade }, grade),
                ),
              )
            }),
            React.createElement(
              'div',
              {
                style: {
                  fontSize: '11px',
                  marginTop: '2px',
                  color: allPassWcag && contrastValidation.ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsh-danger, #c0392f)',
                },
              },
              blockedReason ?? t(locale, allPassWcag ? 'editor.contrastOk' : 'editor.contrastWarning'),
            ),
          ),
        ),
      ),

      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' } },
        saveStatus.kind === 'error'
          ? React.createElement(
              'span',
              { className: 'dsh-os-save-status', 'data-save-status': 'error', 'data-kind': 'error', role: 'alert' },
              saveStatus.message,
            )
          : saveStatus.kind === 'local-only'
            ? React.createElement(
                'span',
                { className: 'dsh-os-save-status', 'data-save-status': 'local-only', 'data-kind': 'local-only', role: 'status' },
                saveStatus.message,
              )
            : saveStatus.kind === 'saved'
              ? React.createElement(
                  'span',
                  { className: 'dsh-os-save-status', 'data-save-status': 'saved', 'data-kind': 'saved', role: 'status' },
                  t(locale, 'panel.saved'),
                )
              : null,
        React.createElement(
          'button',
          { type: 'button', className: 'dsh-os-btn', onClick: onResetDefault },
          t(locale, 'panel.resetDefault'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-os-btn dsh-os-btn-primary',
            'data-save-palette': 'true',
            disabled: !canSave,
            title: blockedReason ?? undefined,
            onClick: handleSaveClick,
          },
          saveStatus.kind === 'saved' ? t(locale, 'panel.saved') : t(locale, 'panel.save'),
        ),
      ),
    )
  })

  return {
    React,
    FlagshipCards,
    ClassicPresetsCollapsible,
    QuickAccentBar,
    ReadingWidthCard,
    BackgroundImageCard,
    LocalThemesSection,
    PaletteEditor,
  }
}

function createAppearanceSettingsSection(ctx: OfflineSkinsClientContext) {
  let cachedSubs: SectionSubcomponents | null = null
  const getSubs = (React: ReactLike): SectionSubcomponents => {
    if (!cachedSubs || cachedSubs.React !== React) {
      cachedSubs = buildSectionSubcomponents(React)
    }
    return cachedSubs
  }

  return function AppearanceSettingsSection(): unknown {
    const React = getReact()
    const subs = getSubs(React)
    const locale = detectActiveLocale(ctx.locale)

    const [savedState, setSavedState] = React.useState<StoredClientAppearance>(() =>
      readStoredAppearance(),
    )
    const [localThemes, setLocalThemes] = React.useState<readonly LocalJsonThemeView[]>([])
    const [skippedFiles, setSkippedFiles] = React.useState<readonly SkippedSkinFileView[]>([])
    const [localTruncated, setLocalTruncated] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)
    const [saving, setSaving] = React.useState(() => sharedThemeInFlight > 0)
    const [needsHostRetry, setNeedsHostRetry] = React.useState(() => sharedThemeOfflinePending)
    const [saveStatus, setSaveStatus] = React.useState<SaveStatusState>({ kind: 'idle' })
    const [editorSyncToken, setEditorSyncToken] = React.useState(0)
    const [editorHasInvalidHex, setEditorHasInvalidHex] = React.useState(false)
    const [bgUploading, setBgUploading] = React.useState(false)
    const [bgError, setBgError] = React.useState<string | null>(null)
    const [bgDraft, setBgDraft] = React.useState<ClientCustomBackground | null>(() => savedState.background ?? null)
    const [readingWidth, setReadingWidth] = React.useState<ReadingWidthPreference>(() =>
      readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
    )
    const [readingWidthPx, setReadingWidthPx] = React.useState<number | null>(() =>
      readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
    )

    const baselinePalette = React.useMemo(
      () => resolveActiveCorePalette(savedState, localThemes),
      [savedState, localThemes],
    )
    const activePaletteResolved = React.useMemo(
      () => isActivePaletteResolved(savedState, localThemes),
      [savedState, localThemes],
    )

    const [quickAccentBase, setQuickAccentBase] = React.useState<{
      readonly appearance: ThemeAppearance
      readonly bg: string
    }>(() => ({ appearance: baselinePalette.appearance, bg: baselinePalette.bg }))

    const dirtyRef = React.useRef(dirty)
    dirtyRef.current = dirty
    const savedStateRef = React.useRef(savedState)
    savedStateRef.current = savedState
    const localThemesRef = React.useRef(localThemes)
    localThemesRef.current = localThemes
    const activePaletteResolvedRef = React.useRef(activePaletteResolved)
    activePaletteResolvedRef.current = activePaletteResolved
    const editorHasInvalidHexRef = React.useRef(editorHasInvalidHex)
    editorHasInvalidHexRef.current = editorHasInvalidHex
    const draftEditGenRef = React.useRef(0)
    const liveDraftRef = React.useRef<CorePalette>(baselinePalette)
    if (!dirty) {
      liveDraftRef.current = baselinePalette
    }

    const rafRef = React.useRef<number | null>(null)
    const previewSeqRef = React.useRef(0)
    const bgRafRef = React.useRef<number | null>(null)
    const bgPreviewSeqRef = React.useRef(0)
    const bgRevisionRef = React.useRef<string | null>(bgDraft?.revision ?? null)
    const bgDebounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const pendingBgPatchRef = React.useRef<Partial<Pick<ClientCustomBackground, 'opacity' | 'blurPx' | 'surfaceOpacity'>>>({})
    const bgDraftRef = React.useRef<ClientCustomBackground | null>(bgDraft)
    bgDraftRef.current = bgDraft
    const savedTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const peekCleanupRef = React.useRef<(() => void) | null>(null)
    const isMountedRef = React.useRef(true)

    React.useEffect(() => {
      isMountedRef.current = true
      return () => {
        isMountedRef.current = false
      }
    }, [])

    const cancelPendingPreview = React.useCallback(() => {
      previewSeqRef.current += 1
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
      }
      rafRef.current = null
    }, [])

    const cancelPendingBgPreview = React.useCallback(() => {
      bgPreviewSeqRef.current += 1
      if (bgRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(bgRafRef.current)
      }
      bgRafRef.current = null
    }, [])

    const clearSaveStatus = React.useCallback(() => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current)
        savedTimerRef.current = null
      }
      setSaveStatus((prev) => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
    }, [])

    const stopPeek = React.useCallback(() => {
      const cleanup = peekCleanupRef.current
      if (cleanup) {
        peekCleanupRef.current = null
        cleanup()
      } else if (typeof document !== 'undefined') {
        setPeekShellMode(document as unknown as DocumentLike, false)
      }
    }, [])

    const syncQuickAccentBase = React.useCallback((appearance: ThemeAppearance, bg: string) => {
      setQuickAccentBase((prev) =>
        prev.appearance === appearance && prev.bg.toLowerCase() === bg.toLowerCase()
          ? prev
          : { appearance, bg },
      )
    }, [])

    const handleDraftEdit = React.useCallback(
      (nextPalette: CorePalette, hasInvalidHex: boolean) => {
        draftEditGenRef.current += 1
        if (editorHasInvalidHexRef.current !== hasInvalidHex) {
          editorHasInvalidHexRef.current = hasInvalidHex
          setEditorHasInvalidHex(hasInvalidHex)
        }
        syncQuickAccentBase(nextPalette.appearance, nextPalette.bg)
      },
      [syncQuickAccentBase],
    )

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
    }, [])

    // B2-03: Subscribe every mounted AppearanceSection instance to module-level theme saving state
    // so cross-remount out-of-order PUT settlements never leave a new instance stuck in saving=true.
    React.useEffect(() => {
      const unsub = subscribeThemeSaving(setSaving)
      setSaving(sharedThemeInFlight > 0)
      return unsub
    }, [])

    React.useEffect(() => {
      return subscribeReadingWidthState((next) => {
        setReadingWidth(next.readingWidth)
        setReadingWidthPx(next.readingWidthPx)
        if (typeof document !== 'undefined') {
          applyReadingWidthToDocument(
            document as unknown as ReadingWidthDocumentLike,
            next.readingWidth,
            next.readingWidthPx,
          )
        }
      })
    }, [])

    // Load catalog (local JSON themes + skipped files) & reconcile with Host persisted state
    // independently in parallel using per-domain mutation generations, in-flight-at-start flags,
    // live in-flight counters, and offline-pending flags so:
    // 1) A pending /catalog never delays /state from revealing an unresolved `local-*` theme
    //    (so quick accents immediately guard against falling back to dark-default — R2-I1a).
    // 2) A delayed GET spanning a write lifecycle (B2-01) or stale /catalog (R2-I1b) never
    //    overwrites newer user actions or resurrects cleared backgrounds.
    React.useEffect(() => {
      if (typeof fetch !== 'function') return
      let cancelled = false
      const capturedThemeGen = sharedThemeMutationGen
      const themeInFlightAtStart = sharedThemeInFlight > 0
      const capturedMotionGen = sharedMotionMutationGen
      const motionInFlightAtStart = sharedMotionInFlight > 0
      const capturedBgGen = sharedBgMutationGen
      const bgInFlightAtStart = sharedBgInFlight > 0
      const capturedReadingWidthGen = sharedReadingWidthMutationGen
      const readingWidthInFlightAtStart = sharedReadingWidthInFlight > 0
      const myCatalogReqGen = ++sharedCatalogReqGen

      const loadCatalog = async () => {
        try {
          const catRes = await fetch(API_CATALOG_URL, { credentials: 'same-origin' })
          if (cancelled || !catRes.ok) return
          const cat = (await catRes.json()) as {
            localThemes?: LocalJsonThemeView[]
            skippedFiles?: SkippedSkinFileView[]
            truncated?: boolean
          }
          if (cancelled || myCatalogReqGen !== sharedCatalogReqGen) return
          const loadedLocals = Array.isArray(cat.localThemes) ? cat.localThemes : []
          setLocalThemes(loadedLocals)
          localThemesRef.current = loadedLocals
          setSkippedFiles(Array.isArray(cat.skippedFiles) ? cat.skippedFiles : [])
          setLocalTruncated(Boolean(cat.truncated))

          if (loadedLocals.length > 0 && savedStateRef.current.activeThemeId.startsWith('local-')) {
            const snap = buildLocalSnapshot(
              savedStateRef.current.activeThemeId,
              loadedLocals,
              savedStateRef.current.localPaletteSnapshot,
            )
            if (snap) {
              const updated: StoredClientAppearance = {
                ...savedStateRef.current,
                localPaletteSnapshot: snap,
                motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
                readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
                readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
              }
              setSavedState(updated)
              savedStateRef.current = updated
              writeStoredAppearance(updated)
            }
            if (!dirtyRef.current) {
              cancelPendingPreview()
              const resolvedCore = resolveActiveCorePalette(savedStateRef.current, loadedLocals)
              liveDraftRef.current = resolvedCore
              syncQuickAccentBase(resolvedCore.appearance, resolvedCore.bg)
              setEditorSyncToken((v) => v + 1)
              if (typeof document !== 'undefined') {
                applyStoredToDocument(document as unknown as DocumentLike, savedStateRef.current, loadedLocals, {
                  syncMotion: false,
                  syncReadingWidth: false,
                })
              }
            }
          }
        } catch {
          // Offline / test fallback
        }
      }

      const loadState = async () => {
        try {
          const stateRes = await fetch(API_STATE_URL, { credentials: 'same-origin' })
          if (cancelled || !stateRes.ok) return
          const hostState = (await stateRes.json()) as {
            activeThemeId?: string
            customPalette?: CorePalette | null
            background?: unknown
            motion?: unknown
            readingWidth?: unknown
            readingWidthPx?: unknown
          }
          if (cancelled || !hostState || typeof hostState.activeThemeId !== 'string') return

          let nextBg = parseClientBackground(hostState.background)
          let missingBgRevision: string | null = null
          if (nextBg) {
            try {
              const headRes = await fetch(buildBackgroundImageUrl(nextBg.revision), {
                method: 'HEAD',
                credentials: 'same-origin',
              })
              if (headRes.status === 404) {
                missingBgRevision = nextBg.revision
                nextBg = null
              }
            } catch {
              // Ignore transient network errors
            }
          }
          if (cancelled) return

          const canMergeTheme =
            !themeInFlightAtStart &&
            capturedThemeGen === sharedThemeMutationGen &&
            sharedThemeInFlight === 0 &&
            !sharedThemeOfflinePending
          const canMergeMotion =
            !motionInFlightAtStart &&
            capturedMotionGen === sharedMotionMutationGen &&
            sharedMotionInFlight === 0 &&
            !sharedMotionOfflinePending
          const canMergeReadingWidth =
            !readingWidthInFlightAtStart &&
            capturedReadingWidthGen === sharedReadingWidthMutationGen &&
            sharedReadingWidthInFlight === 0 &&
            !sharedReadingWidthOfflinePending
          const forceClearMissingBg =
            missingBgRevision !== null &&
            bgRevisionRef.current === missingBgRevision &&
            sharedBgInFlight === 0
          const canMergeBg =
            forceClearMissingBg ||
            (!bgInFlightAtStart &&
              capturedBgGen === sharedBgMutationGen &&
              sharedBgInFlight === 0 &&
              !sharedBgOfflinePending)
          if (!canMergeTheme && !canMergeMotion && !canMergeBg && !canMergeReadingWidth) return

          const liveMotion = readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
          const nextMotion: MotionPreference = canMergeMotion
            ? hostState.motion === 'off' || hostState.motion === 'standard'
              ? hostState.motion
              : (savedStateRef.current.motion ?? liveMotion)
            : liveMotion

          if (canMergeMotion) {
            writeMotionPreference(nextMotion)
            if (typeof document !== 'undefined') {
              applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, nextMotion)
            }
          }

          const liveReadingWidth = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
          const liveReadingWidthPx = readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2)
          const nextReadingWidth: ReadingWidthPreference = canMergeReadingWidth
            ? hostState.readingWidth === 'standard' ||
              hostState.readingWidth === 'wide' ||
              hostState.readingWidth === 'full'
              ? hostState.readingWidth
              : (savedStateRef.current.readingWidth ?? liveReadingWidth)
            : liveReadingWidth
          const nextReadingWidthPx: number | null = canMergeReadingWidth
            ? hostState.readingWidthPx !== undefined
              ? normalizeReadingWidthPx(hostState.readingWidthPx)
              : (savedStateRef.current.readingWidthPx ?? null)
            : liveReadingWidthPx

          if (canMergeReadingWidth) {
            writeReadingWidthState({ readingWidth: nextReadingWidth, readingWidthPx: nextReadingWidthPx })
            setReadingWidth(nextReadingWidth)
            setReadingWidthPx(nextReadingWidthPx)
            if (typeof document !== 'undefined') {
              applyReadingWidthToDocument(
                document as unknown as ReadingWidthDocumentLike,
                nextReadingWidth,
                nextReadingWidthPx,
              )
            }
          }

          const currentLocals = localThemesRef.current
          const nextActiveId = canMergeTheme ? hostState.activeThemeId : savedStateRef.current.activeThemeId
          const nextCustomPalette = canMergeTheme
            ? (hostState.customPalette ?? null)
            : savedStateRef.current.customPalette
          const resolvedBg = canMergeBg ? nextBg : (savedStateRef.current.background ?? null)
          const nextLocalSnapshot = buildLocalSnapshot(
            nextActiveId,
            currentLocals,
            savedStateRef.current.localPaletteSnapshot,
          )

          const merged: StoredClientAppearance = {
            version: 2,
            activeThemeId: nextActiveId,
            customPalette: nextCustomPalette,
            localPaletteSnapshot: nextLocalSnapshot,
            background: resolvedBg,
            motion: nextMotion,
            readingWidth: nextReadingWidth,
            readingWidthPx: nextReadingWidthPx,
            migrationNotice: savedStateRef.current.migrationNotice ?? null,
          }

          setSavedState(merged)
          savedStateRef.current = merged
          if (canMergeBg) {
            const prevRev = bgRevisionRef.current
            const nextRev = resolvedBg?.revision ?? null
            bgRevisionRef.current = nextRev
            if (missingBgRevision !== null || resolvedBg === null || prevRev !== nextRev) {
              cancelPendingBgPreview()
              pendingBgPatchRef.current = {}
              if (bgDebounceRef.current !== null) {
                clearTimeout(bgDebounceRef.current)
                bgDebounceRef.current = null
              }
            }
            setBgDraft(resolvedBg)
            bgDraftRef.current = resolvedBg
          }
          writeStoredAppearance(merged)

          if (!dirtyRef.current && (canMergeTheme || canMergeBg)) {
            cancelPendingPreview()
            const resolvedCore = resolveActiveCorePalette(merged, currentLocals)
            const paletteChanged = !sameCorePalette(resolvedCore, liveDraftRef.current)
            liveDraftRef.current = resolvedCore
            syncQuickAccentBase(resolvedCore.appearance, resolvedCore.bg)
            if (paletteChanged) {
              setEditorSyncToken((v) => v + 1)
            }
            if (typeof document !== 'undefined') {
              applyStoredToDocument(document as unknown as DocumentLike, merged, currentLocals, {
                syncMotion: canMergeMotion,
                syncReadingWidth: canMergeReadingWidth,
              })
            }
          } else if (canMergeBg && typeof document !== 'undefined') {
            applyCustomBackgroundToDocument(document as unknown as DocumentLike, resolvedBg)
          }
        } catch {
          // Offline / test fallback
        }
      }

      void loadCatalog()
      void loadState()

      return () => {
        cancelled = true
      }
    }, [cancelPendingBgPreview, cancelPendingPreview, syncQuickAccentBase])

    // Revert unsaved draft & release peek mode/listeners automatically on unmount / modal close
    React.useEffect(() => {
      return () => {
        cancelPendingPreview()
        cancelPendingBgPreview()
        stopPeek()
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
          bgDebounceRef.current = null
        }
        if (savedTimerRef.current !== null) {
          clearTimeout(savedTimerRef.current)
          savedTimerRef.current = null
        }
        if (typeof document !== 'undefined' && dirtyRef.current) {
          applyStoredToDocument(
            document as unknown as DocumentLike,
            savedStateRef.current,
            localThemesRef.current,
            { syncMotion: false, syncReadingWidth: false },
          )
          showFloatingToast(document, t(locale, 'panel.draftRevertedToast'))
        }
      }
    }, [cancelPendingBgPreview, cancelPendingPreview, locale, stopPeek])

    // Live rAF-throttled in-place CSS variable update (cancelled on preset/save/reset/unmount)
    const scheduleLivePreview = React.useCallback((nextPalette: CorePalette) => {
      if (typeof document === 'undefined') return
      const seq = ++previewSeqRef.current
      const run = () => {
        rafRef.current = null
        if (seq !== previewSeqRef.current) return
        const matched = findMatchingBuiltinTheme(nextPalette)
        if (matched) {
          applyBuiltinTheme(document as unknown as DocumentLike, matched.id)
        } else {
          applyCustomPalette(document as unknown as DocumentLike, nextPalette)
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafRef.current)
        }
        rafRef.current = requestAnimationFrame(run)
      } else {
        run()
      }
    }, [])

    const persistState = React.useCallback(
      async (
        next: StoredClientAppearance,
        options?: {
          readonly preserveDraftOnFailure?: boolean
          readonly expectedDraftEditGen?: number
          readonly includeCustomPaletteInPayload?: boolean
        },
      ): Promise<boolean> => {
        cancelPendingPreview()
        clearSaveStatus()

        // Hard client-side WCAG gate for all custom palette persistence paths (online AND offline).
        if (next.activeThemeId === CUSTOM_THEME_ID) {
          if (!next.customPalette || !validatePaletteContrast(resolveTokensForPalette(next.customPalette)).ok) {
            setSaveStatus({ kind: 'error', message: t(locale, 'editor.saveBlockedContrast') })
            return false
          }
        }

        const reqThemeSeq = ++sharedThemeRequestSeq
        sharedThemeMutationGen += 1
        const expectedDraftEditGen = options?.expectedDraftEditGen ?? draftEditGenRef.current
        const capturedBgGen = sharedBgMutationGen
        const bgInFlightAtStart = sharedBgInFlight > 0
        const liveMotion = readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
        const liveReadingWidth = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
        const localSnapshot = buildLocalSnapshot(
          next.activeThemeId,
          localThemesRef.current,
          next.localPaletteSnapshot ?? savedStateRef.current.localPaletteSnapshot,
        )
        const staged: StoredClientAppearance = {
          ...next,
          localPaletteSnapshot: localSnapshot,
          motion: liveMotion,
          readingWidth: liveReadingWidth,
        }

        // No `fetch` available (pure offline/static host): stage locally without falsely claiming Host sync.
        if (typeof fetch !== 'function') {
          sharedThemeOfflinePending = true
          setNeedsHostRetry(true)
          setSavedState(staged)
          savedStateRef.current = staged
          writeStoredAppearance(staged)
          const editedDuringFlight =
            options?.expectedDraftEditGen !== undefined &&
            options.expectedDraftEditGen !== draftEditGenRef.current
          if (!editedDuringFlight) {
            setDirty(false)
            dirtyRef.current = false
            editorHasInvalidHexRef.current = false
            setEditorHasInvalidHex(false)
            const resolvedCore = resolveActiveCorePalette(staged, localThemesRef.current)
            liveDraftRef.current = resolvedCore
            syncQuickAccentBase(resolvedCore.appearance, resolvedCore.bg)
            setEditorSyncToken((v) => v + 1)
            if (typeof document !== 'undefined') {
              applyStoredToDocument(document as unknown as DocumentLike, staged, localThemesRef.current, {
                syncMotion: false,
              })
            }
          }
          setSaveStatus({ kind: 'local-only', message: t(locale, 'panel.saveLocalOnly') })
          return false
        }

        adjustSharedThemeInFlight(1)
        try {
          // Theme writes OMIT `motion` and `background` so Host atomically preserves active
          // motion preference and legacy background opacity (e.g. 0.45). Switching to a
          // builtin/local theme also OMITS `customPalette` so legacy disk customPalette stays intact.
          const includeCustom =
            options?.includeCustomPaletteInPayload ?? staged.activeThemeId === CUSTOM_THEME_ID
          const requestBody: Record<string, unknown> = {
            activeThemeId: staged.activeThemeId,
          }
          if (includeCustom) {
            requestBody.customPalette = staged.customPalette
          }

          const invoked = invokeFetchSafely(API_STATE_URL, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(requestBody),
          })
          if (!invoked.ok) {
            // Synchronous fetch invocation error (e.g. broken mock/runtime or non-thenable):
            // report failure cleanly without latching sharedThemeOfflinePending, and skip
            // stale UI/DOM rollback if a newer theme request started or this panel unmounted.
            if (reqThemeSeq !== sharedThemeRequestSeq || !isMountedRef.current) {
              return false
            }
            setSaveStatus({ kind: 'error', message: t(locale, 'panel.saveFailed') })
            if (
              !options?.preserveDraftOnFailure &&
              expectedDraftEditGen === draftEditGenRef.current
            ) {
              const revertedCore = resolveActiveCorePalette(savedStateRef.current, localThemesRef.current)
              liveDraftRef.current = revertedCore
              syncQuickAccentBase(revertedCore.appearance, revertedCore.bg)
              if (typeof document !== 'undefined') {
                applyStoredToDocument(document as unknown as DocumentLike, savedStateRef.current, localThemesRef.current, {
                  syncMotion: false,
                })
              }
            }
            return false
          }

          const resp = await invoked.promise

          // Drop stale out-of-order responses whenever a newer theme mutation started.
          if (reqThemeSeq !== sharedThemeRequestSeq) {
            return false
          }

          if (!resp.ok) {
            if (!isMountedRef.current) {
              return false
            }
            const msg =
              resp.status === 401 || resp.status === 403
                ? t(locale, 'panel.saveForbidden')
                : resp.status === 400
                  ? t(locale, 'panel.saveRejected')
                  : t(locale, 'panel.saveFailed')
            setSaveStatus({ kind: 'error', message: msg })
            if (
              !options?.preserveDraftOnFailure &&
              expectedDraftEditGen === draftEditGenRef.current
            ) {
              const revertedCore = resolveActiveCorePalette(savedStateRef.current, localThemesRef.current)
              liveDraftRef.current = revertedCore
              syncQuickAccentBase(revertedCore.appearance, revertedCore.bg)
              if (typeof document !== 'undefined') {
                applyStoredToDocument(document as unknown as DocumentLike, savedStateRef.current, localThemesRef.current, {
                  syncMotion: false,
                })
              }
            }
            return false
          }

          let confirmed: {
            activeThemeId?: unknown
            customPalette?: CorePalette | null
            background?: unknown
            motion?: unknown
          }
          try {
            confirmed = (await resp.json()) as {
              activeThemeId?: unknown
              customPalette?: CorePalette | null
              background?: unknown
              motion?: unknown
            }
          } catch {
            if (reqThemeSeq !== sharedThemeRequestSeq) return false
            setSaveStatus({ kind: 'error', message: t(locale, 'panel.saveFailed') })
            return false
          }

          if (reqThemeSeq !== sharedThemeRequestSeq) {
            return false
          }

          if (!confirmed || typeof confirmed.activeThemeId !== 'string') {
            setSaveStatus({ kind: 'error', message: t(locale, 'panel.saveFailed') })
            return false
          }

          sharedThemeOfflinePending = false
          setNeedsHostRetry(false)

          const canMergeBg =
            !bgInFlightAtStart &&
            capturedBgGen === sharedBgMutationGen &&
            sharedBgInFlight === 0 &&
            !sharedBgOfflinePending
          const confirmedBg = canMergeBg
            ? parseClientBackground(confirmed.background)
            : (savedStateRef.current.background ?? null)
          // Never let a theme PUT response revert a newer motion or readingWidth preference.
          const currentMotion = readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
          const currentReadingWidth = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
          const confirmedSnapshot = buildLocalSnapshot(
            confirmed.activeThemeId,
            localThemesRef.current,
            staged.localPaletteSnapshot,
          )
          const reconciled: StoredClientAppearance = {
            ...staged,
            activeThemeId: confirmed.activeThemeId,
            customPalette:
              confirmed.customPalette !== undefined ? confirmed.customPalette : savedStateRef.current.customPalette,
            localPaletteSnapshot: confirmedSnapshot,
            background: confirmedBg,
            motion: currentMotion,
            readingWidth: currentReadingWidth,
          }
          setSavedState(reconciled)
          savedStateRef.current = reconciled
          if (canMergeBg) {
            const prevRev = bgRevisionRef.current
            const nextRev = confirmedBg?.revision ?? null
            bgRevisionRef.current = nextRev
            if (prevRev !== nextRev) {
              cancelPendingBgPreview()
            }
            setBgDraft(confirmedBg)
            bgDraftRef.current = confirmedBg
          }
          writeStoredAppearance(reconciled)

          // If the user kept editing in PaletteEditor while this PUT was in flight (B2-D / B2-02),
          // update the saved baseline without resetting their newer draft/hex inputs or dirty state.
          const editedDuringFlight =
            options?.expectedDraftEditGen !== undefined &&
            options.expectedDraftEditGen !== draftEditGenRef.current
          if (!editedDuringFlight) {
            setDirty(false)
            dirtyRef.current = false
            editorHasInvalidHexRef.current = false
            setEditorHasInvalidHex(false)
            const resolvedCore = resolveActiveCorePalette(reconciled, localThemesRef.current)
            liveDraftRef.current = resolvedCore
            syncQuickAccentBase(resolvedCore.appearance, resolvedCore.bg)
            setEditorSyncToken((v) => v + 1)
            if (typeof document !== 'undefined') {
              applyStoredToDocument(document as unknown as DocumentLike, reconciled, localThemesRef.current, {
                syncMotion: false,
                syncReadingWidth: false,
              })
            }
          }

          setSaveStatus({ kind: 'saved' })
          savedTimerRef.current = setTimeout(() => setSaveStatus({ kind: 'idle' }), 1600)
          return true
        } catch {
          if (reqThemeSeq !== sharedThemeRequestSeq) {
            return false
          }
          // Network/offline failure: commit locally so DOM & localStorage remain strictly consistent
          // across panel close/reopen, while marking `needsHostRetry` so Save remains retryable.
          sharedThemeOfflinePending = true
          setNeedsHostRetry(true)
          const currentMotion = readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
          const currentReadingWidth = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
          const offlineStaged: StoredClientAppearance = {
            ...staged,
            motion: currentMotion,
            readingWidth: currentReadingWidth,
          }
          setSavedState(offlineStaged)
          savedStateRef.current = offlineStaged
          writeStoredAppearance(offlineStaged)

          const editedDuringFlight =
            options?.expectedDraftEditGen !== undefined &&
            options.expectedDraftEditGen !== draftEditGenRef.current
          if (!editedDuringFlight) {
            setDirty(false)
            dirtyRef.current = false
            editorHasInvalidHexRef.current = false
            setEditorHasInvalidHex(false)
            const resolvedCore = resolveActiveCorePalette(offlineStaged, localThemesRef.current)
            liveDraftRef.current = resolvedCore
            syncQuickAccentBase(resolvedCore.appearance, resolvedCore.bg)
            setEditorSyncToken((v) => v + 1)
            if (typeof document !== 'undefined') {
              applyStoredToDocument(document as unknown as DocumentLike, offlineStaged, localThemesRef.current, {
                syncMotion: false,
                syncReadingWidth: false,
              })
            }
          }
          setSaveStatus({ kind: 'local-only', message: t(locale, 'panel.saveLocalOnly') })
          return false
        } finally {
          // Bump theme mutation gen on settlement too (B2-01) so any GET started during
          // this write cannot overwrite the settled theme state after inFlight drops to 0.
          sharedThemeMutationGen += 1
          adjustSharedThemeInFlight(-1)
        }
      },
      [cancelPendingBgPreview, cancelPendingPreview, clearSaveStatus, locale, syncQuickAccentBase],
    )

    const selectPresetOrLocal = React.useCallback(
      (id: string, palette: CorePalette) => {
        cancelPendingPreview()
        const expectedDraftEditGen = draftEditGenRef.current
        liveDraftRef.current = palette
        syncQuickAccentBase(palette.appearance, palette.bg)
        if (typeof document !== 'undefined') {
          if (id.startsWith('local-')) {
            applyPaletteTheme(document as unknown as DocumentLike, id, palette, { enforceReadableFallback: true })
          } else {
            applyBuiltinTheme(document as unknown as DocumentLike, id)
          }
        }
        const localSnapshot = id.startsWith('local-') ? { id, palette } : savedStateRef.current.localPaletteSnapshot
        void persistState(
          {
            version: 2,
            activeThemeId: id,
            customPalette: savedStateRef.current.customPalette,
            localPaletteSnapshot: localSnapshot ?? null,
            background: savedStateRef.current.background ?? null,
            motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
            migrationNotice: null,
          },
          { expectedDraftEditGen, includeCustomPaletteInPayload: false },
        )
      },
      [cancelPendingPreview, persistState, syncQuickAccentBase],
    )

    const selectQuickAccent = React.useCallback(
      (baseLightHex: string) => {
        // R2-I3: Block quick accent while editor has invalid hex input
        if (editorHasInvalidHexRef.current) {
          setSaveStatus({ kind: 'error', message: t(locale, 'editor.saveBlockedInvalidHex') })
          return
        }
        // R2-I1a: Never fall back to dark-default when active local-* base has not resolved yet,
        // even if the user edited a field in the editor before /catalog arrived.
        if (!activePaletteResolvedRef.current) {
          return
        }

        cancelPendingPreview()
        const expectedDraftEditGen = draftEditGenRef.current
        const basePalette: CorePalette = dirtyRef.current
          ? liveDraftRef.current
          : resolveActiveCorePalette(savedStateRef.current, localThemesRef.current)

        const resolvedAccent = resolveQuickAccent(baseLightHex, basePalette.appearance, basePalette.bg)
        const nextPalette: CorePalette = { ...basePalette, accent: resolvedAccent }

        // B1: Validate final 4-color contrast BEFORE applying to DOM, persisting, or touching localStorage
        const contrastCheck = validatePaletteContrast(resolveTokensForPalette(nextPalette))
        if (!contrastCheck.ok) {
          setSaveStatus({ kind: 'error', message: t(locale, 'editor.saveBlockedContrast') })
          return
        }

        liveDraftRef.current = nextPalette
        syncQuickAccentBase(nextPalette.appearance, nextPalette.bg)

        const matchingBuiltin = findMatchingBuiltinTheme(nextPalette)
        if (matchingBuiltin) {
          if (typeof document !== 'undefined') {
            applyBuiltinTheme(document as unknown as DocumentLike, matchingBuiltin.id)
          }
          void persistState(
            {
              version: 2,
              activeThemeId: matchingBuiltin.id,
              customPalette: savedStateRef.current.customPalette,
              localPaletteSnapshot: savedStateRef.current.localPaletteSnapshot ?? null,
              background: savedStateRef.current.background ?? null,
              motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
              readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
              readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
              migrationNotice: null,
            },
            { expectedDraftEditGen, includeCustomPaletteInPayload: false },
          )
          return
        }

        if (typeof document !== 'undefined') {
          applyCustomPalette(document as unknown as DocumentLike, nextPalette)
        }
        void persistState(
          {
            version: 2,
            activeThemeId: CUSTOM_THEME_ID,
            customPalette: nextPalette,
            localPaletteSnapshot: savedStateRef.current.localPaletteSnapshot ?? null,
            background: savedStateRef.current.background ?? null,
            motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
            migrationNotice: null,
          },
          { expectedDraftEditGen, includeCustomPaletteInPayload: true },
        )
      },
      [cancelPendingPreview, locale, persistState, syncQuickAccentBase],
    )

    const handleSavePalette = React.useCallback(
      (palette: CorePalette) => {
        cancelPendingPreview()
        if (editorHasInvalidHexRef.current) {
          setSaveStatus({ kind: 'error', message: t(locale, 'editor.saveBlockedInvalidHex') })
          return
        }
        const tokens = resolveTokensForPalette(palette)
        if (!validatePaletteContrast(tokens).ok) {
          setSaveStatus({ kind: 'error', message: t(locale, 'editor.saveBlockedContrast') })
          return
        }

        const expectedDraftEditGen = draftEditGenRef.current
        const matchingBuiltin = findMatchingBuiltinTheme(palette)
        if (matchingBuiltin) {
          void persistState(
            {
              version: 2,
              activeThemeId: matchingBuiltin.id,
              customPalette: savedStateRef.current.customPalette,
              localPaletteSnapshot: savedStateRef.current.localPaletteSnapshot ?? null,
              background: savedStateRef.current.background ?? null,
              motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
              readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
              readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
              migrationNotice: null,
            },
            {
              preserveDraftOnFailure: true,
              expectedDraftEditGen,
              includeCustomPaletteInPayload: false,
            },
          )
          return
        }

        // R2-I3: When retrying an offline-staged `local-*` theme without editing its palette,
        // preserve `activeThemeId: "local-*"` instead of downgrading to `activeThemeId: "custom"`.
        const activeThemeId = savedStateRef.current.activeThemeId
        if (
          activeThemeId.startsWith('local-') &&
          isActivePaletteResolved(savedStateRef.current, localThemesRef.current)
        ) {
          const activeLocalPalette = resolveActiveCorePalette(savedStateRef.current, localThemesRef.current)
          if (sameCorePalette(palette, activeLocalPalette)) {
            void persistState(
              {
                version: 2,
                activeThemeId,
                customPalette: savedStateRef.current.customPalette,
                localPaletteSnapshot: savedStateRef.current.localPaletteSnapshot ?? null,
                background: savedStateRef.current.background ?? null,
                motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
                readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
                readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
                migrationNotice: null,
              },
              {
                preserveDraftOnFailure: true,
                expectedDraftEditGen,
                includeCustomPaletteInPayload: false,
              },
            )
            return
          }
        }

        void persistState(
          {
            version: 2,
            activeThemeId: CUSTOM_THEME_ID,
            customPalette: palette,
            localPaletteSnapshot: savedStateRef.current.localPaletteSnapshot ?? null,
            background: savedStateRef.current.background ?? null,
            motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
            migrationNotice: null,
          },
          {
            preserveDraftOnFailure: true,
            expectedDraftEditGen,
            includeCustomPaletteInPayload: true,
          },
        )
      },
      [cancelPendingPreview, locale, persistState],
    )

    const scheduleBgPreview = React.useCallback((nextBg: ClientCustomBackground | null) => {
      if (typeof document === 'undefined') return
      const seq = ++bgPreviewSeqRef.current
      const expectedRevision = nextBg ? nextBg.revision : null
      const run = () => {
        bgRafRef.current = null
        if (seq !== bgPreviewSeqRef.current || bgRevisionRef.current !== expectedRevision) return
        applyCustomBackgroundToDocument(document as unknown as DocumentLike, nextBg)
      }
      if (typeof requestAnimationFrame === 'function') {
        if (bgRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(bgRafRef.current)
        }
        bgRafRef.current = requestAnimationFrame(run)
      } else {
        run()
      }
    }, [])

    const flushBgSettingsSave = React.useCallback(() => {
      if (bgDebounceRef.current !== null) {
        clearTimeout(bgDebounceRef.current)
        bgDebounceRef.current = null
      }
      const targetBg = bgDraftRef.current
      const patch = pendingBgPatchRef.current
      if (!targetBg || Object.keys(patch).length === 0) return
      pendingBgPatchRef.current = {}

      const reqBgSeq = ++sharedBgRequestSeq
      sharedBgMutationGen += 1
      const cur = savedStateRef.current
      const prevBg = cur.background ?? null
      const next: StoredClientAppearance = {
        ...cur,
        background: targetBg,
        motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
      }
      if (typeof fetch !== 'function') {
        setSavedState(next)
        savedStateRef.current = next
        writeStoredAppearance(next)
        sharedBgOfflinePending = true
        return
      }
      sharedBgInFlight += 1
      const invoked = invokeFetchSafely(API_STATE_URL, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          background: patch,
        }),
      })
      if (!invoked.ok) {
        // Synchronous fetch invocation error (e.g. TypeError or non-thenable return):
        // do NOT latch sharedBgOfflinePending so subsequent GET 200 reconciles authoritative server state.
        // Also guard against reentrant background writes (e.g. Clear/Upload) or unmount during fetch(...).
        sharedBgMutationGen += 1
        sharedBgInFlight = Math.max(0, sharedBgInFlight - 1)
        if (reqBgSeq !== sharedBgRequestSeq || !isMountedRef.current) {
          return
        }
        setBgError(t(locale, 'bg.errorUploadFailed'))
        cancelPendingBgPreview()
        bgRevisionRef.current = prevBg?.revision ?? null
        setBgDraft(prevBg)
        bgDraftRef.current = prevBg
        if (typeof document !== 'undefined') {
          applyCustomBackgroundToDocument(document as unknown as DocumentLike, prevBg)
        }
        return
      }
      if (reqBgSeq === sharedBgRequestSeq && isMountedRef.current) {
        setBgError(null)
        setSavedState(next)
        savedStateRef.current = next
        writeStoredAppearance(next)
      }
      void (async () => {
        try {
          const resp = await invoked.promise
          if (reqBgSeq !== sharedBgRequestSeq) return
          if (resp.ok) {
            sharedBgOfflinePending = false
          } else if (isMountedRef.current) {
            setBgError(t(locale, 'bg.errorUploadFailed'))
          }
        } catch {
          if (reqBgSeq === sharedBgRequestSeq) {
            sharedBgOfflinePending = true
          }
        } finally {
          sharedBgMutationGen += 1
          sharedBgInFlight = Math.max(0, sharedBgInFlight - 1)
        }
      })()
    }, [cancelPendingBgPreview, locale])

    const updateBgSlider = React.useCallback(
      (patch: Partial<Pick<ClientCustomBackground, 'opacity' | 'blurPx' | 'surfaceOpacity'>>) => {
        const cur = bgDraftRef.current
        if (!cur) return
        const nextBg: ClientCustomBackground = { ...cur, ...patch }
        pendingBgPatchRef.current = { ...pendingBgPatchRef.current, ...patch }
        bgRevisionRef.current = nextBg.revision
        setBgDraft(nextBg)
        bgDraftRef.current = nextBg
        scheduleBgPreview(nextBg)
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
        }
        bgDebounceRef.current = setTimeout(() => {
          bgDebounceRef.current = null
          flushBgSettingsSave()
        }, 250)
      },
      [flushBgSettingsSave, scheduleBgPreview],
    )

    const handleBackgroundFileSelected = React.useCallback(
      async (file: File | null | undefined) => {
        if (!file || typeof fetch !== 'function') return
        cancelPendingBgPreview()
        pendingBgPatchRef.current = {}
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
          bgDebounceRef.current = null
        }
        setBgError(null)
        if (file.size > MAX_CLIENT_BACKGROUND_BYTES) {
          setBgError(t(locale, 'bg.errorTooLarge'))
          return
        }
        const reqBgSeq = ++sharedBgRequestSeq
        sharedBgMutationGen += 1
        sharedBgInFlight += 1
        setBgUploading(true)
        try {
          const invoked = invokeFetchSafely(API_BACKGROUND_URL, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
          })
          if (!invoked.ok) {
            if (reqBgSeq === sharedBgRequestSeq && isMountedRef.current) {
              setBgError(t(locale, 'bg.errorUploadFailed'))
            }
            return
          }
          const resp = await invoked.promise
          if (reqBgSeq !== sharedBgRequestSeq) return
          if (resp.status === 413) {
            if (isMountedRef.current) setBgError(t(locale, 'bg.errorTooLarge'))
            return
          }
          if (resp.status === 415) {
            if (isMountedRef.current) setBgError(t(locale, 'bg.errorUnsupported'))
            return
          }
          if (!resp.ok) {
            if (isMountedRef.current) setBgError(t(locale, 'bg.errorUploadFailed'))
            return
          }
          const updated = (await resp.json()) as {
            background?: unknown
          }
          if (reqBgSeq !== sharedBgRequestSeq) return
          // Cancel any slider rAF / debounced PATCH queued on the previous revision while upload was in flight (R2-I2).
          cancelPendingBgPreview()
          pendingBgPatchRef.current = {}
          if (bgDebounceRef.current !== null) {
            clearTimeout(bgDebounceRef.current)
            bgDebounceRef.current = null
          }
          sharedBgOfflinePending = false
          const nextBg = parseClientBackground(updated.background)
          bgRevisionRef.current = nextBg?.revision ?? null
          const merged: StoredClientAppearance = {
            ...savedStateRef.current,
            background: nextBg,
            motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
          }
          savedStateRef.current = merged
          bgDraftRef.current = nextBg
          if (isMountedRef.current) {
            setSavedState(merged)
            setBgDraft(nextBg)
          }
          writeStoredAppearance(merged)
          if (typeof document !== 'undefined') {
            applyCustomBackgroundToDocument(document as unknown as DocumentLike, nextBg)
          }
        } catch {
          if (reqBgSeq === sharedBgRequestSeq && isMountedRef.current) {
            setBgError(t(locale, 'bg.errorUploadFailed'))
          }
        } finally {
          sharedBgMutationGen += 1
          sharedBgInFlight = Math.max(0, sharedBgInFlight - 1)
          if (isMountedRef.current) {
            setBgUploading(false)
          }
        }
      },
      [cancelPendingBgPreview, locale],
    )

    const handleClearBackground = React.useCallback(async () => {
      const prevBg = bgDraftRef.current
      bgRevisionRef.current = null
      cancelPendingBgPreview()
      setBgError(null)
      const reqBgSeq = ++sharedBgRequestSeq
      sharedBgMutationGen += 1
      pendingBgPatchRef.current = {}
      if (bgDebounceRef.current !== null) {
        clearTimeout(bgDebounceRef.current)
        bgDebounceRef.current = null
      }
      const cleared: StoredClientAppearance = {
        ...savedStateRef.current,
        background: null,
        motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
      }
      setSavedState(cleared)
      savedStateRef.current = cleared
      setBgDraft(null)
      bgDraftRef.current = null
      writeStoredAppearance(cleared)
      if (typeof document !== 'undefined') {
        applyCustomBackgroundToDocument(document as unknown as DocumentLike, null)
      }
      if (typeof fetch !== 'function') {
        sharedBgOfflinePending = true
        return
      }
      sharedBgInFlight += 1
      try {
        const restoreClearedBg = () => {
          cancelPendingBgPreview()
          bgRevisionRef.current = prevBg?.revision ?? null
          const restored: StoredClientAppearance = {
            ...savedStateRef.current,
            background: prevBg,
            motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
            readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
          }
          savedStateRef.current = restored
          bgDraftRef.current = prevBg
          if (isMountedRef.current) {
            setBgError(t(locale, 'bg.errorClearFailed'))
            setSavedState(restored)
            setBgDraft(prevBg)
          }
          writeStoredAppearance(restored)
          if (typeof document !== 'undefined') {
            applyCustomBackgroundToDocument(document as unknown as DocumentLike, prevBg)
          }
        }
        const invoked = invokeFetchSafely(API_BACKGROUND_URL, {
          method: 'DELETE',
          credentials: 'same-origin',
        })
        if (!invoked.ok) {
          if (reqBgSeq !== sharedBgRequestSeq) return
          sharedBgOfflinePending = false
          restoreClearedBg()
          return
        }
        const resp = await invoked.promise
        if (reqBgSeq !== sharedBgRequestSeq) return
        if (resp.ok) {
          sharedBgOfflinePending = false
        } else {
          // Server explicitly rejected DELETE (e.g. HTTP 403/5xx): do NOT lock offlinePending so
          // subsequent panel reopen GET 200 reconciles authoritative server background cleanly.
          sharedBgOfflinePending = false
          restoreClearedBg()
        }
      } catch {
        if (reqBgSeq === sharedBgRequestSeq) {
          sharedBgOfflinePending = true
        }
      } finally {
        sharedBgMutationGen += 1
        sharedBgInFlight = Math.max(0, sharedBgInFlight - 1)
      }
    }, [cancelPendingBgPreview, locale])

    const onBgFileSelected = React.useCallback(
      (file: File | null | undefined) => {
        void handleBackgroundFileSelected(file)
      },
      [handleBackgroundFileSelected],
    )

    const onBgClear = React.useCallback(() => {
      void handleClearBackground()
    }, [handleClearBackground])

    const handleMissingBackgroundFallback = React.useCallback(() => {
      bgRevisionRef.current = null
      cancelPendingBgPreview()
      const cleared: StoredClientAppearance = {
        ...savedStateRef.current,
        background: null,
        motion: readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
        readingWidthPx: readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2),
      }
      setSavedState(cleared)
      savedStateRef.current = cleared
      setBgDraft(null)
      bgDraftRef.current = null
      writeStoredAppearance(cleared)
      if (typeof document !== 'undefined') {
        applyCustomBackgroundToDocument(document as unknown as DocumentLike, null)
      }
    }, [cancelPendingBgPreview])

    const selectReadingWidth = React.useCallback((nextMode: ReadingWidthPreference) => {
      const committed = commitReadingWidthState({
        readingWidth: nextMode,
        readingWidthPx: null,
      })
      setReadingWidth(committed.readingWidth)
      setReadingWidthPx(committed.readingWidthPx)
    }, [])

    const changeReadingWidthPx = React.useCallback((nextPx: number) => {
      const normalizedPx = normalizeReadingWidthPx(nextPx)
      if (normalizedPx === null) return
      const currentMode = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
      const committed = commitReadingWidthState({
        readingWidth: currentMode === 'full' ? 'standard' : currentMode,
        readingWidthPx: normalizedPx,
      })
      setReadingWidth(committed.readingWidth)
      setReadingWidthPx(committed.readingWidthPx)
    }, [])

    const resetReadingWidth = React.useCallback(() => {
      const committed = commitReadingWidthState({
        readingWidth: 'standard',
        readingWidthPx: null,
      })
      setReadingWidth(committed.readingWidth)
      setReadingWidthPx(committed.readingWidthPx)
    }, [])

    const handleResetDefault = React.useCallback(() => {
      cancelPendingPreview()
      const targetAppearance = liveDraftRef.current.appearance
      const targetId =
        targetAppearance === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID
      const def = getBuiltinThemeById(targetId) ?? getBuiltinThemeById(DEFAULT_DARK_THEME_ID)!
      selectPresetOrLocal(def.id, {
        appearance: def.appearance,
        bg: def.bg,
        bgElevated: def.bgElevated,
        fg: def.fg,
        accent: def.accent,
      })
    }, [cancelPendingPreview, selectPresetOrLocal])

    // Hold to peek entire UI with Pointer Capture + unified cleanup across unmount, Escape,
    // blur, visibilitychange, pointerup, pointercancel, and lostpointercapture (zero leaked listeners).
    const startPeek = React.useCallback(
      (ev?: unknown) => {
        stopPeek()
        if (typeof document !== 'undefined') {
          setPeekShellMode(document as unknown as DocumentLike, true)
        }
        const pointerEv =
          ev && typeof ev === 'object'
            ? (ev as {
                pointerId?: number
                currentTarget?: {
                  setPointerCapture?: (id: number) => void
                  releasePointerCapture?: (id: number) => void
                  addEventListener?: (type: string, listener: EventListener) => void
                  removeEventListener?: (type: string, listener: EventListener) => void
                } | null
              })
            : null
        const pointerId = typeof pointerEv?.pointerId === 'number' ? pointerEv.pointerId : null
        const target = pointerEv?.currentTarget ?? null
        if (pointerId !== null && target && typeof target.setPointerCapture === 'function') {
          try {
            target.setPointerCapture(pointerId)
          } catch {
            // Synthetic or unsupported pointerId
          }
        }

        let active = true
        const cleanup = () => {
          if (!active) return
          active = false
          if (peekCleanupRef.current === cleanup) {
            peekCleanupRef.current = null
          }
          if (typeof document !== 'undefined') {
            setPeekShellMode(document as unknown as DocumentLike, false)
            if (typeof document.removeEventListener === 'function') {
              document.removeEventListener('visibilitychange', onVisibilityChange)
            }
          }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('pointerup', onPointerDone)
            window.removeEventListener('pointercancel', onPointerDone)
            window.removeEventListener('blur', onBlur)
            window.removeEventListener('keydown', onKeyDown)
          }
          if (target && typeof target.removeEventListener === 'function') {
            target.removeEventListener('lostpointercapture', onLostCapture)
          }
          if (pointerId !== null && target && typeof target.releasePointerCapture === 'function') {
            try {
              target.releasePointerCapture(pointerId)
            } catch {
              // Capture already released
            }
          }
        }

        const onPointerDone = (e: Event) => {
          const pe = e as PointerEvent
          if (pointerId !== null && typeof pe.pointerId === 'number' && pe.pointerId !== pointerId) {
            return
          }
          cleanup()
        }
        const onBlur = () => cleanup()
        const onVisibilityChange = () => cleanup()
        const onLostCapture = () => cleanup()
        const onKeyDown = (e: Event) => {
          if ((e as KeyboardEvent).key === 'Escape') {
            cleanup()
          }
        }

        peekCleanupRef.current = cleanup
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('pointerup', onPointerDone)
          window.addEventListener('pointercancel', onPointerDone)
          window.addEventListener('blur', onBlur)
          window.addEventListener('keydown', onKeyDown)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
        if (target && typeof target.addEventListener === 'function') {
          target.addEventListener('lostpointercapture', onLostCapture)
        }
      },
      [stopPeek],
    )

    const flagshipThemes = React.useMemo(
      () => FLAGSHIP_THEME_IDS.map((id) => getBuiltinThemeById(id)!).filter(Boolean),
      [],
    )
    const classicThemes = React.useMemo(() => BUILTIN_THEMES.filter((x) => !x.flagship), [])
    const classicLightPresets = React.useMemo(
      () => classicThemes.filter((x) => x.appearance === 'light'),
      [classicThemes],
    )
    const classicDarkPresets = React.useMemo(
      () => classicThemes.filter((x) => x.appearance === 'dark'),
      [classicThemes],
    )

    return React.createElement(
      'div',
      { className: 'dsh-os-wrap', 'data-offline-skins-settings': 'true' },
      // Top header
      React.createElement(
        'div',
        { className: 'dsh-os-header' },
        React.createElement(
          'div',
          null,
          React.createElement('h3', { className: 'dsh-os-title' }, t(locale, 'panel.title')),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-os-btn',
            'data-peek-hold': 'true',
            onPointerDown: startPeek,
          },
          t(locale, 'panel.peekHold'),
        ),
      ),

      // One-time legacy removed-skin migration notice
      savedState.migrationNotice
        ? React.createElement(
            'div',
            { className: 'dsh-os-notice', role: 'status' },
            React.createElement(
              'span',
              null,
              t(locale, 'panel.legacyMigratedNotice', {
                id: savedState.migrationNotice.fromId,
                target: savedState.migrationNotice.toId,
              }),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-os-btn',
                onClick: () => {
                  const next = { ...savedState, migrationNotice: null }
                  setSavedState(next)
                  savedStateRef.current = next
                  writeStoredAppearance(next)
                },
              },
              t(locale, 'panel.dismiss'),
            ),
          )
        : null,

      // Flagship Dual Cards (memoized)
      React.createElement(subs.FlagshipCards, {
        locale,
        themes: flagshipThemes,
        activeThemeId: savedState.activeThemeId,
        dirty,
        onSelect: selectPresetOrLocal,
      }),

      // Classic 8 Presets Collapsible Row (memoized)
      React.createElement(subs.ClassicPresetsCollapsible, {
        locale,
        classicThemes,
        classicLightPresets,
        classicDarkPresets,
        activeThemeId: savedState.activeThemeId,
        dirty,
        onSelect: selectPresetOrLocal,
      }),

      // 5 Quick Accents & Reset Default (memoized; reflects live draft base & disables when unresolved/invalid hex)
      React.createElement(subs.QuickAccentBar, {
        locale,
        baseAppearance: dirty ? quickAccentBase.appearance : baselinePalette.appearance,
        baseBg: dirty ? quickAccentBase.bg : baselinePalette.bg,
        activeAccent: dirty ? liveDraftRef.current.accent : baselinePalette.accent,
        disabled: editorHasInvalidHex || !activePaletteResolved,
        onSelectQuickAccent: selectQuickAccent,
        onResetDefault: handleResetDefault,
      }),

      // Conversation reading width 3-tier selector + custom drag sync (memoized)
      React.createElement(subs.ReadingWidthCard, {
        locale,
        readingWidth,
        readingWidthPx,
        onSelectReadingWidth: selectReadingWidth,
        onChangeReadingWidthPx: changeReadingWidthPx,
        onResetReadingWidth: resetReadingWidth,
      }),

      // Compact offline Custom Background Image card (memoized)
      React.createElement(subs.BackgroundImageCard, {
        locale,
        bgDraft,
        bgUploading,
        bgError,
        onFileSelected: onBgFileSelected,
        onClear: onBgClear,
        onSliderChange: updateBgSlider,
        onSliderCommit: flushBgSettingsSave,
        onMissingFallback: handleMissingBackgroundFallback,
      }),

      // 4-Color OKLab Live Palette Editor (memoized, isolates high-frequency draft updates)
      React.createElement(subs.PaletteEditor, {
        locale,
        baselinePalette,
        syncToken: editorSyncToken,
        saving,
        needsHostRetry,
        saveStatus,
        liveDraftRef,
        onDirtyChange: setDirty,
        onDraftEdit: handleDraftEdit,
        onPreviewPalette: scheduleLivePreview,
        onSavePalette: handleSavePalette,
        onResetDefault: handleResetDefault,
        onClearSaveStatus: clearSaveStatus,
      }),

      // Collapsible local JSON extensions & skipped invalid files disclosure (memoized)
      React.createElement(subs.LocalThemesSection, {
        locale,
        localThemes,
        skippedFiles,
        localTruncated,
        activeThemeId: savedState.activeThemeId,
        dirty,
        onSelect: selectPresetOrLocal,
      }),
    )
  }
}

function createContextMeterDisplayRow(ctx: OfflineSkinsClientContext) {
  return function ContextMeterDisplayRow(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const [mode, setMode] = React.useState<ContextMeterDisplayMode>(() => readContextMeterMode())

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
      return subscribeContextMeterMode((next) => {
        setMode(next)
      })
    }, [])

    const selectMode = React.useCallback((nextMode: ContextMeterDisplayMode) => {
      const committed = writeContextMeterMode(nextMode)
      setMode(committed)
    }, [])

    const options: ReadonlyArray<readonly [ContextMeterDisplayMode, OfflineSkinsLocaleKey]> = [
      ['used', 'general.contextMeter.used'],
      ['remaining', 'general.contextMeter.remaining'],
    ]

    return React.createElement(
      'div',
      {
        className: 'dsh-os-general-row',
        'data-context-meter-setting': 'true',
      },
      React.createElement(
        'div',
        { className: 'dsh-os-general-row-text' },
        React.createElement('div', { className: 'dsh-os-general-row-title' }, t(locale, 'general.contextMeter.title')),
        React.createElement(
          'div',
          { className: 'dsh-os-general-row-desc' },
          t(locale, 'general.contextMeter.description'),
        ),
      ),
      React.createElement(
        'div',
        {
          className: 'dsh-os-seg',
          role: 'radiogroup',
          'aria-label': t(locale, 'general.contextMeter.title'),
        },
        ...options.map(([optMode, labelKey]) => {
          const active = mode === optMode
          return React.createElement(
            'button',
            {
              key: optMode,
              type: 'button',
              role: 'radio',
              'aria-checked': active ? 'true' : 'false',
              'data-active': active ? 'true' : undefined,
              'data-context-meter-option': optMode,
              onClick: () => selectMode(optMode),
            },
            t(locale, labelKey),
          )
        }),
      ),
    )
  }
}

function createMotionPreferenceRow(ctx: OfflineSkinsClientContext) {
  return function MotionPreferenceRow(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const [mode, setMode] = React.useState<MotionPreference>(() =>
      readMotionPreference(getLocalStorage(), STORAGE_KEY_V2),
    )

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
      return subscribeMotionPreference((next) => {
        setMode(next)
        if (typeof document !== 'undefined') {
          applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, next)
        }
      })
    }, [])

    const selectMode = React.useCallback((nextMode: MotionPreference) => {
      sharedMotionMutationGen += 1
      const reqSeq = ++sharedMotionRequestSeq
      const capturedThemeGen = sharedThemeMutationGen
      const themeInFlightAtStart = sharedThemeInFlight > 0
      const capturedBgGen = sharedBgMutationGen
      const bgInFlightAtStart = sharedBgInFlight > 0
      const committed = writeMotionPreference(nextMode)
      setMode(committed)
      if (typeof document !== 'undefined') {
        applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, committed)
      }
      // Patch existing v2 state entry if present; never fabricate a default dark-default
      // entry into empty localStorage before Host reconciliation completes.
      patchStoredMotionIfPresent(committed)

      if (typeof fetch !== 'function') {
        sharedMotionOfflinePending = true
        return
      }

      sharedMotionInFlight += 1
      sharedMotionSyncQueue = sharedMotionSyncQueue
        .then(async () => {
          try {
            const invoked = invokeFetchSafely(API_STATE_URL, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ motion: committed }),
            })
            if (!invoked.ok) {
              // Synchronous fetch invocation error: do NOT permanently latch sharedMotionOfflinePending.
              return
            }
            const resp = await invoked.promise
            if (!resp.ok) {
              if (reqSeq === sharedMotionRequestSeq) sharedMotionOfflinePending = true
              return
            }
            const confirmed = (await resp.json()) as {
              activeThemeId?: string
              customPalette?: CorePalette | null
              background?: unknown
              motion?: unknown
            }
            if (reqSeq !== sharedMotionRequestSeq) return
            sharedMotionOfflinePending = false
            const canMergeTheme =
              !themeInFlightAtStart &&
              capturedThemeGen === sharedThemeMutationGen &&
              sharedThemeInFlight === 0 &&
              !sharedThemeOfflinePending
            const canMergeBg =
              !bgInFlightAtStart &&
              capturedBgGen === sharedBgMutationGen &&
              sharedBgInFlight === 0 &&
              !sharedBgOfflinePending
            if (
              canMergeTheme &&
              confirmed &&
              typeof confirmed.activeThemeId === 'string'
            ) {
              const prev = readStoredAppearance()
              const merged: StoredClientAppearance = {
                version: 2,
                activeThemeId: confirmed.activeThemeId,
                customPalette: confirmed.customPalette ?? null,
                localPaletteSnapshot: prev.localPaletteSnapshot ?? null,
                background: canMergeBg ? parseClientBackground(confirmed.background) : (prev.background ?? null),
                motion: committed,
                readingWidth: readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
                migrationNotice: prev.migrationNotice ?? null,
              }
              writeStoredAppearance(merged)
            }
          } catch {
            if (reqSeq === sharedMotionRequestSeq) sharedMotionOfflinePending = true
          } finally {
            // Bump motion gen on settlement too (B2-01) so any GET started while this
            // PUT was in flight cannot roll back the settled motion preference.
            sharedMotionMutationGen += 1
            sharedMotionInFlight = Math.max(0, sharedMotionInFlight - 1)
          }
        })
        .catch(() => {})
    }, [])

    const options: ReadonlyArray<readonly [MotionPreference, OfflineSkinsLocaleKey]> = [
      ['standard', 'general.motion.standard'],
      ['off', 'general.motion.off'],
    ]

    return React.createElement(
      'div',
      {
        className: 'dsh-os-general-row',
        'data-motion-setting': 'true',
      },
      React.createElement(
        'div',
        { className: 'dsh-os-general-row-text' },
        React.createElement('div', { className: 'dsh-os-general-row-title' }, t(locale, 'general.motion.title')),
        React.createElement(
          'div',
          { className: 'dsh-os-general-row-desc' },
          t(locale, 'general.motion.description'),
        ),
      ),
      React.createElement(
        'div',
        {
          className: 'dsh-os-seg',
          role: 'radiogroup',
          'aria-label': t(locale, 'general.motion.title'),
        },
        ...options.map(([optMode, labelKey]) => {
          const active = mode === optMode
          return React.createElement(
            'button',
            {
              key: optMode,
              type: 'button',
              role: 'radio',
              'aria-checked': active ? 'true' : 'false',
              'data-active': active ? 'true' : undefined,
              'data-motion-option': optMode,
              onClick: () => selectMode(optMode),
            },
            t(locale, labelKey),
          )
        }),
      ),
    )
  }
}

export function apply(ctx: OfflineSkinsClientContext): void {
  // First-frame synchronous restore from localStorage to prevent flash of white,
  // apply data-motion="off", and apply data-reading-width immediately.
  if (typeof document !== 'undefined') {
    const initial = readStoredAppearance()
    const initialMotion = normalizeMotionPreference(initial.motion ?? readMotionPreference(getLocalStorage(), STORAGE_KEY_V2))
    const initialReadingWidth = normalizeReadingWidth(
      initial.readingWidth ?? readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2),
    )
    const initialReadingWidthPx =
      initial.readingWidthPx !== undefined
        ? normalizeReadingWidthPx(initial.readingWidthPx)
        : readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2)
    applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, initialMotion)
    applyReadingWidthToDocument(
      document as unknown as ReadingWidthDocumentLike,
      initialReadingWidth,
      initialReadingWidthPx,
    )
    applyStoredToDocument(document as unknown as DocumentLike, {
      ...initial,
      motion: initialMotion,
      readingWidth: initialReadingWidth,
      readingWidthPx: initialReadingWidthPx,
    })
  }

  // Reconcile asynchronously with Host persisted state (if available), guarded by per-domain
  // mutation generations, in-flight-at-start flags, live in-flight counters, catalog request
  // generation, and offline-pending flags so delayed GET/catalog responses never overwrite
  // newer user changes or resurrect cleared backgrounds (B2-01, R2-I1b).
  if (typeof document !== 'undefined' && typeof fetch === 'function') {
    const capturedThemeGen = sharedThemeMutationGen
    const themeInFlightAtStart = sharedThemeInFlight > 0
    const capturedMotionGen = sharedMotionMutationGen
    const motionInFlightAtStart = sharedMotionInFlight > 0
    const capturedBgGen = sharedBgMutationGen
    const bgInFlightAtStart = sharedBgInFlight > 0
    const capturedReadingWidthGen = sharedReadingWidthMutationGen
    const readingWidthInFlightAtStart = sharedReadingWidthInFlight > 0
    void (async () => {
      try {
        const resp = await fetch(API_STATE_URL, { credentials: 'same-origin' })
        if (!resp.ok) return
        const hostState = (await resp.json()) as {
          activeThemeId?: string
          customPalette?: CorePalette | null
          background?: unknown
          motion?: unknown
          readingWidth?: unknown
          readingWidthPx?: unknown
        }
        if (hostState && typeof hostState.activeThemeId === 'string') {
          let nextBg = parseClientBackground(hostState.background)
          if (nextBg) {
            try {
              const checkRes = await fetch(buildBackgroundImageUrl(nextBg.revision), {
                method: 'HEAD',
                credentials: 'same-origin',
              })
              if (checkRes.status === 404) {
                nextBg = null
              }
            } catch {
              // Keep cached state on transient fetch error
            }
          }
          const canMergeTheme =
            !themeInFlightAtStart &&
            capturedThemeGen === sharedThemeMutationGen &&
            sharedThemeInFlight === 0 &&
            !sharedThemeOfflinePending
          const canMergeMotion =
            !motionInFlightAtStart &&
            capturedMotionGen === sharedMotionMutationGen &&
            sharedMotionInFlight === 0 &&
            !sharedMotionOfflinePending
          const canMergeBg =
            !bgInFlightAtStart &&
            capturedBgGen === sharedBgMutationGen &&
            sharedBgInFlight === 0 &&
            !sharedBgOfflinePending
          const canMergeReadingWidth =
            !readingWidthInFlightAtStart &&
            capturedReadingWidthGen === sharedReadingWidthMutationGen &&
            sharedReadingWidthInFlight === 0 &&
            !sharedReadingWidthOfflinePending
          if (!canMergeTheme && !canMergeMotion && !canMergeBg && !canMergeReadingWidth) return

          const prev = readStoredAppearance()
          const liveMotion = readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
          const nextMotion: MotionPreference = canMergeMotion
            ? hostState.motion === 'off' || hostState.motion === 'standard'
              ? hostState.motion
              : normalizeMotionPreference(prev.motion)
            : liveMotion

          if (canMergeMotion) {
            writeMotionPreference(nextMotion)
            applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, nextMotion)
          }

          const liveReadingWidth = readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
          const liveReadingWidthPx = readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2)
          const nextReadingWidth: ReadingWidthPreference = canMergeReadingWidth
            ? hostState.readingWidth === 'standard' ||
              hostState.readingWidth === 'wide' ||
              hostState.readingWidth === 'full'
              ? hostState.readingWidth
              : normalizeReadingWidth(prev.readingWidth)
            : liveReadingWidth
          const nextReadingWidthPx: number | null = canMergeReadingWidth
            ? hostState.readingWidthPx !== undefined
              ? normalizeReadingWidthPx(hostState.readingWidthPx)
              : (prev.readingWidthPx ?? null)
            : liveReadingWidthPx

          if (canMergeReadingWidth) {
            writeReadingWidthState({ readingWidth: nextReadingWidth, readingWidthPx: nextReadingWidthPx })
            applyReadingWidthToDocument(
              document as unknown as ReadingWidthDocumentLike,
              nextReadingWidth,
              nextReadingWidthPx,
            )
          }

          if (!canMergeTheme && !canMergeBg) {
            if (canMergeMotion) patchStoredMotionIfPresent(nextMotion)
            if (canMergeReadingWidth) patchStoredReadingWidthIfPresent(nextReadingWidth, nextReadingWidthPx)
            return
          }

          const next: StoredClientAppearance = {
            version: 2,
            activeThemeId: canMergeTheme ? hostState.activeThemeId : prev.activeThemeId,
            customPalette: canMergeTheme ? (hostState.customPalette ?? null) : prev.customPalette,
            localPaletteSnapshot: prev.localPaletteSnapshot ?? null,
            background: canMergeBg ? nextBg : (prev.background ?? null),
            motion: nextMotion,
            readingWidth: nextReadingWidth,
            readingWidthPx: nextReadingWidthPx,
            migrationNotice: prev.migrationNotice ?? null,
          }
          writeStoredAppearance(next)
          if (canMergeTheme && hostState.activeThemeId.startsWith('local-')) {
            const myCatalogReqGen = ++sharedCatalogReqGen
            const catRes = await fetch(API_CATALOG_URL, { credentials: 'same-origin' })
            const cat = catRes.ok ? ((await catRes.json()) as { localThemes?: LocalJsonThemeView[] }) : {}
            const stillCanMergeTheme =
              !themeInFlightAtStart &&
              capturedThemeGen === sharedThemeMutationGen &&
              sharedThemeInFlight === 0 &&
              !sharedThemeOfflinePending &&
              myCatalogReqGen === sharedCatalogReqGen
            if (!stillCanMergeTheme) {
              return
            }
            const loadedLocals = Array.isArray(cat.localThemes) ? cat.localThemes : []
            const latestStored = readStoredAppearance()
            if (latestStored.activeThemeId !== hostState.activeThemeId) {
              return
            }
            const stillCanMergeBg =
              !bgInFlightAtStart &&
              capturedBgGen === sharedBgMutationGen &&
              sharedBgInFlight === 0 &&
              !sharedBgOfflinePending
            const stillCanMergeMotion =
              !motionInFlightAtStart &&
              capturedMotionGen === sharedMotionMutationGen &&
              sharedMotionInFlight === 0 &&
              !sharedMotionOfflinePending
            const stillCanMergeReadingWidth =
              !readingWidthInFlightAtStart &&
              capturedReadingWidthGen === sharedReadingWidthMutationGen &&
              sharedReadingWidthInFlight === 0 &&
              !sharedReadingWidthOfflinePending
            const localSnap = buildLocalSnapshot(
              latestStored.activeThemeId,
              loadedLocals,
              latestStored.localPaletteSnapshot,
            )
            const liveMotionNow = stillCanMergeMotion
              ? nextMotion
              : readMotionPreference(getLocalStorage(), STORAGE_KEY_V2)
            const liveReadingWidthNow = stillCanMergeReadingWidth
              ? nextReadingWidth
              : readReadingWidthPreference(getLocalStorage(), STORAGE_KEY_V2)
            const liveReadingWidthPxNow = stillCanMergeReadingWidth
              ? nextReadingWidthPx
              : readReadingWidthPxPreference(getLocalStorage(), STORAGE_KEY_V2)
            const withSnap: StoredClientAppearance = {
              ...latestStored,
              localPaletteSnapshot: localSnap,
              background: stillCanMergeBg ? nextBg : (latestStored.background ?? null),
              motion: liveMotionNow,
              readingWidth: liveReadingWidthNow,
              readingWidthPx: liveReadingWidthPxNow,
            }
            writeStoredAppearance(withSnap)
            applyStoredToDocument(document as unknown as DocumentLike, withSnap, loadedLocals, {
              syncMotion: stillCanMergeMotion,
              syncReadingWidth: stillCanMergeReadingWidth,
            })
          } else {
            applyStoredToDocument(document as unknown as DocumentLike, next, [], {
              syncMotion: canMergeMotion,
              syncReadingWidth: canMergeReadingWidth,
            })
          }
        }
      } catch {
        // Keep localStorage state
      }
    })()
  }

  const mountReadingWidthRail = () => {
    if (typeof document === 'undefined') return undefined
    const controller = mountReadingWidthRailObserver(document, {
      getLocale: () => detectActiveLocale(ctx.locale),
      getState: () => readReadingWidthState(getLocalStorage(), STORAGE_KEY_V2),
      subscribeState: (listener) => subscribeReadingWidthState(listener),
      onCommit: (next) => {
        commitReadingWidthState(next)
      },
    })
    return () => {
      controller.dispose()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(mountReadingWidthRail, 'dsh-sora-offline-skins:reading-width-rail')
  } else {
    mountReadingWidthRail()
  }

  const mountTableExpand = () => {
    if (typeof document === 'undefined') return undefined
    const controller = mountTableExpandObserver(document, {
      getLocale: () => detectActiveLocale(ctx.locale),
    })
    return () => {
      controller.dispose()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(mountTableExpand, 'dsh-sora-offline-skins:table-expand')
  } else {
    mountTableExpand()
  }

  const registerLocales = () => {
    const cleanups: Array<() => void> = []
    if (ctx.locale && typeof ctx.locale.register === 'function') {
      const cZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...OFFLINE_SKINS_MESSAGES.zh })
      const cEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...OFFLINE_SKINS_MESSAGES.en })
      if (typeof cZh === 'function') cleanups.push(cZh)
      if (typeof cEn === 'function') cleanups.push(cEn)
    }
    return () => {
      for (const fn of cleanups) fn()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-offline-skins:locales')
  } else {
    registerLocales()
  }

  const AppearanceSection = createAppearanceSettingsSection(ctx)
  const ContextMeterDisplayRow = createContextMeterDisplayRow(ctx)
  const MotionPreferenceRow = createMotionPreferenceRow(ctx)

  // Only register settings.section + settings.section.icon + settings.general.item (NO sidebar.footer.action)
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: 220,
        label: () => t(detectActiveLocale(ctx.locale), 'panel.title'),
      },
      AppearanceSection,
    ),
  )

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: SETTINGS_SECTION_ID,
      },
      PaletteSectionIcon,
    ),
  )

  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register(
      {
        name: 'settings.general.item',
        id: CONTEXT_METER_SETTING_ID,
        order: CONTEXT_METER_SETTING_ORDER,
        locale: LOCALE_NAMESPACE,
      },
      ContextMeterDisplayRow,
    ),
  )

  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register(
      {
        name: 'settings.general.item',
        id: MOTION_SETTING_ID,
        order: MOTION_SETTING_ORDER,
        locale: LOCALE_NAMESPACE,
      },
      MotionPreferenceRow,
    ),
  )
}

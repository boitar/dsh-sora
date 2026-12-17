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
  wcagGrade,
  type CorePalette,
  type DerivedPaletteTokens,
  type MotionPreference,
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

export interface StoredClientAppearance {
  readonly version: 2
  readonly activeThemeId: string
  readonly customPalette: CorePalette | null
  readonly background?: ClientCustomBackground | null
  readonly motion?: MotionPreference
  readonly migrationNotice?: {
    readonly fromId: string
    readonly toId: string
  } | null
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
    return { version: 2, activeThemeId: DEFAULT_DARK_THEME_ID, customPalette: null, motion: 'standard' }
  }
  const storedMotion = readMotionPreference(storage, STORAGE_KEY_V2)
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
      const motion = parsed.motion === 'off' || parsed.motion === 'standard' ? parsed.motion : storedMotion
      if (id === CUSTOM_THEME_ID && customPalette) {
        return { version: 2, activeThemeId: CUSTOM_THEME_ID, customPalette, background, motion }
      }
      if (id.startsWith('local-')) {
        return { version: 2, activeThemeId: id, customPalette, background, motion }
      }
      const migrated = resolveMigratedThemeId(id)
      const notice = migrated.migratedFromRemovedSkin && migrated.originalId
        ? { fromId: migrated.originalId, toId: migrated.themeId }
        : null
      return {
        version: 2,
        activeThemeId: migrated.themeId,
        customPalette,
        background,
        motion,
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

  return { version: 2, activeThemeId: DEFAULT_DARK_THEME_ID, customPalette: null, motion: storedMotion }
}

export function writeStoredAppearance(
  state: StoredClientAppearance,
  storage: StorageLike | null = getLocalStorage(),
): void {
  if (!storage) return
  try {
    const motion = normalizeMotionPreference(state.motion ?? readMotionPreference(storage))
    storage.setItem(
      STORAGE_KEY_V2,
      JSON.stringify({
        version: 2,
        activeThemeId: state.activeThemeId,
        customPalette: state.customPalette,
        background: state.background ?? null,
        motion,
        ...(state.migrationNotice ? { migrationNotice: state.migrationNotice } : {}),
      }),
    )
  } catch {
    // storage quota / private mode
  }
}

function applyStoredToDocument(
  doc: DocumentLike | undefined,
  state: StoredClientAppearance,
  localThemes: readonly LocalJsonThemeView[] = [],
): void {
  if (!doc) return
  if (state.activeThemeId === CUSTOM_THEME_ID && state.customPalette) {
    applyCustomPalette(doc, state.customPalette)
  } else if (state.activeThemeId.startsWith('local-')) {
    const found = localThemes.find((lt) => lt.id === state.activeThemeId)
    if (found) {
      applyPaletteTheme(doc, found.id, found)
    } else {
      applyBuiltinTheme(doc, state.activeThemeId)
    }
  } else {
    applyBuiltinTheme(doc, state.activeThemeId)
  }
  applyCustomBackgroundToDocument(doc, state.background ?? null)
  if (state.motion) {
    applyMotionPreferenceToDocument(doc as unknown as MotionDocumentLike, state.motion)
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
  toast.style.borderRadius = '10px'
  toast.style.fontSize = '12px'
  toast.style.background = 'var(--dsw-alias-toast-bg, #1c1b19)'
  toast.style.color = 'var(--dsw-alias-label-primary-inverted, #ffffff)'
  toast.style.boxShadow = '0 6px 16px rgba(0,0,0,0.22)'
  doc.body.appendChild(toast)
  setTimeout(() => {
    try {
      toast.remove()
    } catch {
      // ignore
    }
  }, 3200)
}

function sameCorePalette(a: CorePalette, b: CorePalette): boolean {
  return (
    a.appearance === b.appearance &&
    a.bg.toLowerCase() === b.bg.toLowerCase() &&
    a.bgElevated.toLowerCase() === b.bgElevated.toLowerCase() &&
    a.fg.toLowerCase() === b.fg.toLowerCase() &&
    a.accent.toLowerCase() === b.accent.toLowerCase()
  )
}

export const UI_CSS = `
.dsh-os-wrap {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary, #1c1b19);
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
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary, #71717a);
  margin: 0 0 8px 0;
  letter-spacing: 0.02em;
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
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: inherit;
  cursor: pointer;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.dsh-os-flagship-card:hover {
  border-color: var(--dsh-line-2, rgba(128,128,128,0.4));
}
.dsh-os-flagship-card[data-active="true"] {
  border-color: var(--dsh-accent, #2f5bd8);
  box-shadow: 0 0 0 2px var(--dsh-accent-soft, rgba(47,91,216,0.2));
}
.dsh-os-mini-preview {
  height: 120px;
  display: grid;
  grid-template-columns: 32% minmax(0, 1fr);
  border-bottom: 1px solid var(--dsh-line, rgba(128,128,128,0.18));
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
  border-radius: 3px;
  flex: none;
}
.dsh-os-mini-bar {
  height: 5px;
  border-radius: 3px;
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
  border-radius: 7px 7px 2px 7px;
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
  border-radius: 7px;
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
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-os-flagship-desc {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #71717a);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-os-classic-box {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-1, transparent);
  overflow: hidden;
}
.dsh-os-classic-toggle {
  appearance: none;
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  padding: 10px 12px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  font-weight: 550;
}
.dsh-os-classic-toggle:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08));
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
  border: 1px solid rgba(128,128,128,0.35);
  box-sizing: border-box;
  flex: none;
}
.dsh-os-classic-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--dsh-line, rgba(128,128,128,0.18));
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
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-1, transparent);
}
.dsh-os-accent-group {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.dsh-os-accent-label {
  font-size: 12.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-os-accent-pills {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.dsh-os-accent-dot {
  appearance: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: 999px;
  border: 2px solid transparent;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}
.dsh-os-accent-dot[data-active="true"] {
  box-shadow: 0 0 0 2px var(--dsh-bg, #ffffff), 0 0 0 4px var(--dsh-accent, #2f5bd8);
}
.dsh-os-bg-card {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-1, transparent);
  padding: 12px 14px;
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
  color: var(--dsw-alias-label-secondary, #71717a);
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
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-base, transparent);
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
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #71717a);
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
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-os-bg-error {
  margin: 0;
  font-size: 11.5px;
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12.5px;
  background: var(--dsh-accent-soft, rgba(47,91,216,0.1));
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
  border-radius: 9px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-os-card:hover {
  border-color: var(--dsh-line-2, rgba(128,128,128,0.36));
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
  border: 1px solid rgba(128,128,128,0.22);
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
  font-weight: 550;
  min-width: 0;
}
.dsh-os-card-head > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-os-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dsh-accent, #2f5bd8);
  color: var(--dsh-accent-fg, #ffffff);
  font-weight: 600;
  flex: none;
}
.dsh-os-editor {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-1, transparent);
  padding: 14px;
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
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.18));
  background: var(--dsw-alias-bg-base, transparent);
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
  border: 1px solid rgba(128,128,128,0.3);
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
}
.dsh-os-hex-input {
  width: 78px;
  height: 24px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--dsh-line-2, rgba(128,128,128,0.3));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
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
  color: var(--dsw-alias-label-secondary, #71717a);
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
  border-radius: 10px;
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
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.dsh-os-derived-label {
  min-width: 0;
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-os-derived-swatch {
  height: 18px;
  border-radius: 4px;
  border: 1px solid rgba(128,128,128,0.25);
}
.dsh-os-wcag-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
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
  font-size: 10.5px;
  font-weight: 600;
}
.dsh-os-grade[data-grade="AAA"],
.dsh-os-grade[data-grade="AA"] {
  background: var(--dsh-ok-soft, rgba(47, 125, 79, 0.14));
  color: var(--dsh-ok, #2f7d4f);
}
.dsh-os-grade[data-grade="LOW"] {
  background: var(--dsh-danger-soft, rgba(192, 57, 47, 0.14));
  color: var(--dsh-danger, #c0392f);
}
.dsh-os-btn {
  appearance: none;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--dsh-line-2, rgba(128,128,128,0.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dsh-os-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
}
.dsh-os-btn-primary {
  background: var(--dsh-accent, #2f5bd8);
  color: var(--dsh-accent-fg, #ffffff);
  border-color: transparent;
}
.dsh-os-btn-primary:hover {
  opacity: 0.92;
  background: var(--dsh-accent, #2f5bd8);
}
.dsh-os-seg {
  display: inline-flex;
  border-radius: 7px;
  padding: 2px;
  border: 1px solid var(--dsh-line-2, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-base, transparent);
}
.dsh-os-seg button {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 5px;
  cursor: pointer;
}
.dsh-os-seg button[data-active="true"] {
  background: var(--dsh-accent, #2f5bd8);
  color: var(--dsh-accent-fg, #ffffff);
}
.dsh-os-select {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsh-line-2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
}
.dsh-os-details {
  border-radius: 10px;
  border: 1px solid var(--dsh-line, rgba(128,128,128,0.2));
  padding: 10px 12px;
}
.dsh-os-details summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 550;
}
.dsh-os-skipped-list {
  margin: 8px 0 0 0;
  padding-left: 16px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #71717a);
}
.dsh-os-general-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 16px 0;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l2, rgba(128,128,128,0.2)));
}
.dsh-os-general-row-text {
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-os-general-row-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-os-general-row-desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #71717a);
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

function createAppearanceSettingsSection(ctx: OfflineSkinsClientContext) {
  return function AppearanceSettingsSection(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)

    const [savedState, setSavedState] = React.useState<StoredClientAppearance>(() =>
      readStoredAppearance(),
    )
    const initialDraftPalette = React.useMemo((): CorePalette => {
      if (savedState.customPalette) return savedState.customPalette
      const activePreset = getBuiltinThemeById(savedState.activeThemeId) ?? getBuiltinThemeById(DEFAULT_DARK_THEME_ID)!
      return {
        appearance: activePreset.appearance,
        bg: activePreset.bg,
        bgElevated: activePreset.bgElevated,
        fg: activePreset.fg,
        accent: activePreset.accent,
      }
    }, [])

    const [draftPalette, setDraftPalette] = React.useState<CorePalette>(initialDraftPalette)
    const [hexInputs, setHexInputs] = React.useState<Record<'bg' | 'bgElevated' | 'fg' | 'accent', string>>({
      bg: initialDraftPalette.bg,
      bgElevated: initialDraftPalette.bgElevated,
      fg: initialDraftPalette.fg,
      accent: initialDraftPalette.accent,
    })
    const [classicOpen, setClassicOpen] = React.useState(false)
    const [dirty, setDirty] = React.useState(false)
    const [saving, setSaving] = React.useState(false)
    const [savedFlash, setSavedFlash] = React.useState(false)
    const [bgUploading, setBgUploading] = React.useState(false)
    const [bgError, setBgError] = React.useState<string | null>(null)
    const [bgDraft, setBgDraft] = React.useState<ClientCustomBackground | null>(() => savedState.background ?? null)
    const [localThemes, setLocalThemes] = React.useState<readonly LocalJsonThemeView[]>([])
    const [skippedFiles, setSkippedFiles] = React.useState<readonly SkippedSkinFileView[]>([])
    const [localTruncated, setLocalTruncated] = React.useState(false)

    const dirtyRef = React.useRef(dirty)
    dirtyRef.current = dirty
    const savedStateRef = React.useRef(savedState)
    savedStateRef.current = savedState
    const localThemesRef = React.useRef(localThemes)
    localThemesRef.current = localThemes
    const rafRef = React.useRef<number | null>(null)
    const bgRafRef = React.useRef<number | null>(null)
    const bgDebounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const bgDraftRef = React.useRef<ClientCustomBackground | null>(bgDraft)
    bgDraftRef.current = bgDraft
    const fileInputRef = React.useRef<HTMLInputElement | null>(null)

    React.useEffect(() => {
      ensureUiStyles(typeof document !== 'undefined' ? document : undefined)
    }, [])

    // Load catalog (local JSON themes + skipped files) & reconcile with Host persisted state
    React.useEffect(() => {
      if (typeof fetch !== 'function') return
      let cancelled = false
      ;(async () => {
        try {
          const [catRes, stateRes] = await Promise.all([
            fetch(API_CATALOG_URL, { credentials: 'same-origin' }),
            fetch(API_STATE_URL, { credentials: 'same-origin' }),
          ])
          let loadedLocals: readonly LocalJsonThemeView[] = []
          if (catRes.ok) {
            const cat = (await catRes.json()) as {
              localThemes?: LocalJsonThemeView[]
              skippedFiles?: SkippedSkinFileView[]
              truncated?: boolean
            }
            loadedLocals = Array.isArray(cat.localThemes) ? cat.localThemes : []
            if (!cancelled) {
              setLocalThemes(loadedLocals)
              setSkippedFiles(Array.isArray(cat.skippedFiles) ? cat.skippedFiles : [])
              setLocalTruncated(Boolean(cat.truncated))
            }
          }
          if (stateRes.ok && !cancelled) {
            const hostState = (await stateRes.json()) as {
              activeThemeId?: string
              customPalette?: CorePalette | null
              background?: unknown
              motion?: unknown
            }
            if (hostState && typeof hostState.activeThemeId === 'string') {
              let nextBg = parseClientBackground(hostState.background)
              if (nextBg) {
                try {
                  const headRes = await fetch(buildBackgroundImageUrl(nextBg.revision), {
                    method: 'HEAD',
                    credentials: 'same-origin',
                  })
                  if (headRes.status === 404) {
                    nextBg = null
                  }
                } catch {
                  // Ignore transient network errors
                }
              }
              if (cancelled) return
              const nextMotion: MotionPreference =
                hostState.motion === 'off' || hostState.motion === 'standard'
                  ? hostState.motion
                  : (savedStateRef.current.motion ?? readMotionPreference())
              const merged: StoredClientAppearance = {
                version: 2,
                activeThemeId: hostState.activeThemeId,
                customPalette: hostState.customPalette ?? null,
                background: nextBg,
                motion: nextMotion,
                migrationNotice: savedStateRef.current.migrationNotice ?? null,
              }
              setSavedState(merged)
              setBgDraft(nextBg)
              bgDraftRef.current = nextBg
              writeStoredAppearance(merged)
              if (!dirtyRef.current && typeof document !== 'undefined') {
                applyStoredToDocument(document as unknown as DocumentLike, merged, loadedLocals)
              }
            }
          }
        } catch {
          // Offline / test fallback
        }
      })()
      return () => {
        cancelled = true
      }
    }, [])

    // Revert unsaved draft & release peek mode automatically on unmount / modal close
    React.useEffect(() => {
      return () => {
        if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafRef.current)
        }
        if (bgRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(bgRafRef.current)
        }
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
        }
        if (typeof document !== 'undefined') {
          setPeekShellMode(document as unknown as DocumentLike, false)
          if (dirtyRef.current) {
            applyStoredToDocument(
              document as unknown as DocumentLike,
              savedStateRef.current,
              localThemesRef.current,
            )
            showFloatingToast(document, t(locale, 'panel.draftRevertedToast'))
          }
        }
      }
    }, [locale])

    // Live rAF-throttled in-place CSS variable update (never unmounts pickers or loses focus)
    const scheduleLivePreview = React.useCallback((nextPalette: CorePalette) => {
      if (typeof document === 'undefined') return
      const run = () => {
        rafRef.current = null
        applyCustomPalette(document as unknown as DocumentLike, nextPalette)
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

    const persistState = React.useCallback(async (next: StoredClientAppearance) => {
      const motion = normalizeMotionPreference(next.motion ?? readMotionPreference())
      const withMotion: StoredClientAppearance = { ...next, motion }
      setSavedState(withMotion)
      savedStateRef.current = withMotion
      writeStoredAppearance(withMotion)
      if (typeof document !== 'undefined') {
        applyStoredToDocument(document as unknown as DocumentLike, withMotion, localThemesRef.current)
      }
      if (typeof fetch !== 'function') return
      setSaving(true)
      try {
        const resp = await fetch(API_STATE_URL, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            activeThemeId: withMotion.activeThemeId,
            customPalette: withMotion.customPalette,
            motion,
            ...(withMotion.background
              ? {
                  background: {
                    opacity: withMotion.background.opacity,
                    blurPx: withMotion.background.blurPx,
                    surfaceOpacity: withMotion.background.surfaceOpacity,
                  },
                }
              : {}),
          }),
        })
        if (resp.ok) {
          const confirmed = (await resp.json()) as { background?: unknown; motion?: unknown }
          const confirmedBg = parseClientBackground(confirmed.background)
          const confirmedMotion =
            confirmed.motion === 'off' || confirmed.motion === 'standard' ? confirmed.motion : motion
          const reconciled: StoredClientAppearance = {
            ...withMotion,
            background: confirmedBg,
            motion: confirmedMotion,
          }
          setSavedState(reconciled)
          savedStateRef.current = reconciled
          setBgDraft(confirmedBg)
          bgDraftRef.current = confirmedBg
          writeStoredAppearance(reconciled)
        }
        setSavedFlash(true)
        setTimeout(() => setSavedFlash(false), 1600)
      } catch {
        // localStorage already updated
      } finally {
        setSaving(false)
      }
    }, [])

    const selectPresetOrLocal = React.useCallback(
      (id: string, palette: CorePalette) => {
        setDirty(false)
        dirtyRef.current = false
        setDraftPalette(palette)
        setHexInputs({
          bg: palette.bg,
          bgElevated: palette.bgElevated,
          fg: palette.fg,
          accent: palette.accent,
        })
        void persistState({
          version: 2,
          activeThemeId: id,
          customPalette: savedStateRef.current.customPalette,
          background: savedStateRef.current.background ?? null,
          motion: savedStateRef.current.motion ?? readMotionPreference(),
          migrationNotice: null,
        })
      },
      [persistState],
    )

    const selectQuickAccent = React.useCallback(
      (baseLightHex: string) => {
        const activeBuiltin = getBuiltinThemeById(savedStateRef.current.activeThemeId)
        const basePalette: CorePalette = dirtyRef.current
          ? draftPalette
          : savedStateRef.current.activeThemeId === CUSTOM_THEME_ID && savedStateRef.current.customPalette
            ? savedStateRef.current.customPalette
            : activeBuiltin
              ? {
                  appearance: activeBuiltin.appearance,
                  bg: activeBuiltin.bg,
                  bgElevated: activeBuiltin.bgElevated,
                  fg: activeBuiltin.fg,
                  accent: activeBuiltin.accent,
                }
              : draftPalette

        const resolvedAccent = resolveQuickAccent(baseLightHex, basePalette.appearance, basePalette.bg)
        const nextPalette: CorePalette = { ...basePalette, accent: resolvedAccent }

        setDirty(false)
        dirtyRef.current = false
        setDraftPalette(nextPalette)
        setHexInputs({
          bg: nextPalette.bg,
          bgElevated: nextPalette.bgElevated,
          fg: nextPalette.fg,
          accent: nextPalette.accent,
        })

        // If the resulting 4-color palette matches a builtin preset (e.g. flagship ink-blue),
        // activate that builtin directly so hand-tuned tokens remain active.
        const matchingBuiltin = BUILTIN_THEMES.find((bt) => sameCorePalette(bt, nextPalette))
        if (matchingBuiltin) {
          void persistState({
            version: 2,
            activeThemeId: matchingBuiltin.id,
            customPalette: savedStateRef.current.customPalette,
            background: savedStateRef.current.background ?? null,
            motion: savedStateRef.current.motion ?? readMotionPreference(),
            migrationNotice: null,
          })
          return
        }

        void persistState({
          version: 2,
          activeThemeId: CUSTOM_THEME_ID,
          customPalette: nextPalette,
          background: savedStateRef.current.background ?? null,
          motion: savedStateRef.current.motion ?? readMotionPreference(),
          migrationNotice: null,
        })
      },
      [draftPalette, persistState],
    )

    const updateDraftColor = React.useCallback(
      (key: 'bg' | 'bgElevated' | 'fg' | 'accent', hex: string) => {
        const norm = normalizeHex(hex)
        setHexInputs((prev) => ({ ...prev, [key]: hex }))
        if (!norm) return
        setDraftPalette((prev) => {
          const next: CorePalette = { ...prev, [key]: norm }
          setDirty(true)
          dirtyRef.current = true
          scheduleLivePreview(next)
          return next
        })
      },
      [scheduleLivePreview],
    )

    const updateDraftPolarity = React.useCallback(
      (appearance: ThemeAppearance) => {
        setDraftPalette((prev) => {
          const next: CorePalette = { ...prev, appearance }
          setDirty(true)
          dirtyRef.current = true
          scheduleLivePreview(next)
          return next
        })
      },
      [scheduleLivePreview],
    )

    const importPresetIntoDraft = React.useCallback(
      (presetId: string) => {
        const preset = getBuiltinThemeById(presetId)
        if (!preset) return
        const next: CorePalette = {
          appearance: preset.appearance,
          bg: preset.bg,
          bgElevated: preset.bgElevated,
          fg: preset.fg,
          accent: preset.accent,
        }
        setDraftPalette(next)
        setHexInputs({
          bg: next.bg,
          bgElevated: next.bgElevated,
          fg: next.fg,
          accent: next.accent,
        })
        setDirty(true)
        dirtyRef.current = true
        scheduleLivePreview(next)
      },
      [scheduleLivePreview],
    )

    const handleSaveCustom = React.useCallback(() => {
      setDirty(false)
      dirtyRef.current = false
      void persistState({
        version: 2,
        activeThemeId: CUSTOM_THEME_ID,
        customPalette: draftPalette,
        background: savedStateRef.current.background ?? null,
        motion: savedStateRef.current.motion ?? readMotionPreference(),
        migrationNotice: null,
      })
    }, [draftPalette, persistState])

    const scheduleBgPreview = React.useCallback((nextBg: ClientCustomBackground | null) => {
      if (typeof document === 'undefined') return
      const run = () => {
        bgRafRef.current = null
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

    const flushBgSettingsSave = React.useCallback(
      (targetBg: ClientCustomBackground | null) => {
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
          bgDebounceRef.current = null
        }
        if (!targetBg) return
        const cur = savedStateRef.current
        const next: StoredClientAppearance = {
          ...cur,
          background: targetBg,
        }
        setSavedState(next)
        savedStateRef.current = next
        writeStoredAppearance(next)
        if (typeof fetch !== 'function') return
        void fetch(API_STATE_URL, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            activeThemeId: next.activeThemeId,
            customPalette: next.customPalette,
            motion: next.motion ?? readMotionPreference(),
            background: {
              opacity: targetBg.opacity,
              blurPx: targetBg.blurPx,
              surfaceOpacity: targetBg.surfaceOpacity,
            },
          }),
        }).catch(() => {
          // ignore offline error
        })
      },
      [],
    )

    const updateBgSlider = React.useCallback(
      (patch: Partial<Pick<ClientCustomBackground, 'opacity' | 'blurPx' | 'surfaceOpacity'>>) => {
        const cur = bgDraftRef.current
        if (!cur) return
        const nextBg: ClientCustomBackground = { ...cur, ...patch }
        setBgDraft(nextBg)
        bgDraftRef.current = nextBg
        scheduleBgPreview(nextBg)
        if (bgDebounceRef.current !== null) {
          clearTimeout(bgDebounceRef.current)
        }
        bgDebounceRef.current = setTimeout(() => {
          bgDebounceRef.current = null
          flushBgSettingsSave(bgDraftRef.current)
        }, 250)
      },
      [flushBgSettingsSave, scheduleBgPreview],
    )

    const handleBackgroundFileSelected = React.useCallback(
      async (file: File | null | undefined) => {
        if (!file || typeof fetch !== 'function') return
        setBgError(null)
        if (file.size > MAX_CLIENT_BACKGROUND_BYTES) {
          setBgError(t(locale, 'bg.errorTooLarge'))
          return
        }
        setBgUploading(true)
        try {
          const resp = await fetch(API_BACKGROUND_URL, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
          })
          if (resp.status === 413) {
            setBgError(t(locale, 'bg.errorTooLarge'))
            return
          }
          if (resp.status === 415) {
            setBgError(t(locale, 'bg.errorUnsupported'))
            return
          }
          if (!resp.ok) {
            setBgError(t(locale, 'bg.errorUploadFailed'))
            return
          }
          const updated = (await resp.json()) as {
            activeThemeId?: string
            customPalette?: CorePalette | null
            background?: unknown
            motion?: unknown
          }
          const nextBg = parseClientBackground(updated.background)
          const merged: StoredClientAppearance = {
            version: 2,
            activeThemeId:
              typeof updated.activeThemeId === 'string'
                ? updated.activeThemeId
                : savedStateRef.current.activeThemeId,
            customPalette:
              updated.customPalette !== undefined
                ? updated.customPalette
                : savedStateRef.current.customPalette,
            background: nextBg,
            motion:
              updated.motion === 'off' || updated.motion === 'standard'
                ? updated.motion
                : savedStateRef.current.motion,
            migrationNotice: savedStateRef.current.migrationNotice ?? null,
          }
          setSavedState(merged)
          savedStateRef.current = merged
          setBgDraft(nextBg)
          bgDraftRef.current = nextBg
          writeStoredAppearance(merged)
          if (typeof document !== 'undefined') {
            applyCustomBackgroundToDocument(document as unknown as DocumentLike, nextBg)
          }
        } catch {
          setBgError(t(locale, 'bg.errorUploadFailed'))
        } finally {
          setBgUploading(false)
        }
      },
      [locale],
    )

    const handleClearBackground = React.useCallback(async () => {
      setBgError(null)
      if (bgDebounceRef.current !== null) {
        clearTimeout(bgDebounceRef.current)
        bgDebounceRef.current = null
      }
      const cleared: StoredClientAppearance = {
        ...savedStateRef.current,
        background: null,
      }
      setSavedState(cleared)
      savedStateRef.current = cleared
      setBgDraft(null)
      bgDraftRef.current = null
      writeStoredAppearance(cleared)
      if (typeof document !== 'undefined') {
        applyCustomBackgroundToDocument(document as unknown as DocumentLike, null)
      }
      if (typeof fetch !== 'function') return
      try {
        await fetch(API_BACKGROUND_URL, {
          method: 'DELETE',
          credentials: 'same-origin',
        })
      } catch {
        // local state already cleared
      }
    }, [])

    const handleMissingBackgroundFallback = React.useCallback(() => {
      const cleared: StoredClientAppearance = {
        ...savedStateRef.current,
        background: null,
      }
      setSavedState(cleared)
      savedStateRef.current = cleared
      setBgDraft(null)
      bgDraftRef.current = null
      writeStoredAppearance(cleared)
      if (typeof document !== 'undefined') {
        applyCustomBackgroundToDocument(document as unknown as DocumentLike, null)
      }
    }, [])

    const handleResetDefault = React.useCallback(() => {
      const targetId =
        draftPalette.appearance === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID
      const def = getBuiltinThemeById(targetId) ?? getBuiltinThemeById(DEFAULT_DARK_THEME_ID)!
      selectPresetOrLocal(def.id, {
        appearance: def.appearance,
        bg: def.bg,
        bgElevated: def.bgElevated,
        fg: def.fg,
        accent: def.accent,
      })
    }, [draftPalette.appearance, selectPresetOrLocal])

    // Hold to peek entire UI (sets html[data-dsh-peek-shell="true"] while pointer held)
    const startPeek = React.useCallback(() => {
      if (typeof document !== 'undefined') {
        setPeekShellMode(document as unknown as DocumentLike, true)
      }
      if (typeof window !== 'undefined') {
        const stop = () => {
          if (typeof document !== 'undefined') {
            setPeekShellMode(document as unknown as DocumentLike, false)
          }
          window.removeEventListener('pointerup', stop)
          window.removeEventListener('pointercancel', stop)
          window.removeEventListener('blur', stop)
        }
        window.addEventListener('pointerup', stop)
        window.addEventListener('pointercancel', stop)
        window.addEventListener('blur', stop)
      }
    }, [])

    const derived: DerivedPaletteTokens = React.useMemo(
      () => derivePaletteTokens(draftPalette),
      [draftPalette],
    )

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

    const flagshipThemes = FLAGSHIP_THEME_IDS.map((id) => getBuiltinThemeById(id)!).filter(Boolean)
    const classicThemes = BUILTIN_THEMES.filter((x) => !x.flagship)
    const classicLightPresets = classicThemes.filter((x) => x.appearance === 'light')
    const classicDarkPresets = classicThemes.filter((x) => x.appearance === 'dark')
    const activeClassicTheme = !dirty
      ? classicThemes.find((x) => x.id === savedState.activeThemeId) ?? null
      : null

    const renderFlagshipCard = (theme: BuiltinThemeDefinition) => {
      const active = !dirty && savedState.activeThemeId === theme.id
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
            selectPresetOrLocal(theme.id, {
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
          // Mini sidebar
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
          // Mini main conversation pane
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
    }

    const renderPresetCard = (theme: BuiltinThemeDefinition) => {
      const active = !dirty && savedState.activeThemeId === theme.id
      return React.createElement(
        'button',
        {
          key: theme.id,
          type: 'button',
          className: 'dsh-os-card',
          'data-classic-card': theme.id,
          'data-active': active ? 'true' : undefined,
          onClick: () =>
            selectPresetOrLocal(theme.id, {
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

    const colorFields: ReadonlyArray<readonly ['bg' | 'bgElevated' | 'fg' | 'accent', OfflineSkinsLocaleKey]> = [
      ['bg', 'editor.colorBg'],
      ['bgElevated', 'editor.colorBgElevated'],
      ['fg', 'editor.colorFg'],
      ['accent', 'editor.colorAccent'],
    ]

    const derivedChips: ReadonlyArray<readonly [string, string]> = [
      ['raised', derived.raised],
      ['sunken', derived.sunken],
      ['line', derived.line],
      ['fg2', derived.fg2],
      ['accentSoft', derived.accentSoft],
    ]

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
                  writeStoredAppearance(next)
                },
              },
              t(locale, 'panel.dismiss'),
            ),
          )
        : null,

      // Flagship Dual Cards (120px mini previews)
      React.createElement(
        'div',
        null,
        React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.flagshipGroup')),
        React.createElement('div', { className: 'dsh-os-flagship-grid' }, ...flagshipThemes.map(renderFlagshipCard)),
      ),

      // Classic 8 Presets Collapsible Row
      React.createElement(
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
      ),

      // 5 Quick Accents & Reset Default
      React.createElement(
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
              const displayHex = resolveQuickAccent(preset.lightHex, draftPalette.appearance, draftPalette.bg)
              const active = draftPalette.accent.toLowerCase() === displayHex.toLowerCase()
              const labelKey = `accent.${preset.id}` as OfflineSkinsLocaleKey
              const label = t(locale, labelKey)
              return React.createElement('button', {
                key: preset.id,
                type: 'button',
                className: 'dsh-os-accent-dot',
                'data-quick-accent': preset.id,
                'data-active': active ? 'true' : undefined,
                'aria-label': label,
                'aria-pressed': active ? 'true' : 'false',
                title: `${label} (${displayHex})`,
                style: { background: displayHex },
                onClick: () => selectQuickAccent(preset.lightHex),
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
            onClick: handleResetDefault,
          },
          t(locale, 'panel.resetDefault'),
        ),
      ),

      // Compact offline Custom Background Image card (4%–40% opacity)
      React.createElement(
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
            void handleBackgroundFileSelected(file)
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
                    disabled: bgUploading,
                    onClick: () => void handleClearBackground(),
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
                onError: handleMissingBackgroundFallback,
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
                    min: 4,
                    max: 40,
                    step: 1,
                    value: Math.round(bgDraft.opacity * 100),
                    onChange: (e: Event) => {
                      const pct = Number((e.target as HTMLInputElement).value)
                      updateBgSlider({ opacity: Math.round(pct) / 100 })
                    },
                    onPointerUp: () => flushBgSettingsSave(bgDraftRef.current),
                  }),
                  React.createElement('span', { className: 'dsh-os-bg-val' }, `${Math.round(bgDraft.opacity * 100)}%`),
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
                      updateBgSlider({ blurPx: Math.round(px) })
                    },
                    onPointerUp: () => flushBgSettingsSave(bgDraftRef.current),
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
                      updateBgSlider({ surfaceOpacity: Math.round(pct) / 100 })
                    },
                    onPointerUp: () => flushBgSettingsSave(bgDraftRef.current),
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
      ),

      // 4-Color OKLab Live Palette Editor (stable keys & in-place style updates prevent picker focus loss)
      React.createElement(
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
          // Left: 4 core color rows with color picker + validated hex input + Hue/Lightness sliders
          React.createElement(
            'div',
            { className: 'dsh-os-color-rows' },
            ...colorFields.map(([key, labelKey]) => {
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

          // Right: Live mini preview + 5 derived OKLab swatches + 5-pair WCAG contrast readout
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
                    borderRadius: '10px 10px 3px 10px',
                    fontSize: '11.5px',
                  },
                },
                t(locale, 'editor.previewUserMsg'),
              ),
              React.createElement(
                'div',
                { style: { fontSize: '11.5px', lineHeight: 1.4 } },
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
                React.createElement('span', { style: { fontSize: '10.5px', color: derived.fg2 } }, readActiveBrandName()),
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

            // 5 derived OKLab swatches
            React.createElement(
              'div',
              { style: { minWidth: 0 } },
              React.createElement(
                'div',
                { style: { fontSize: '11px', fontWeight: 550, marginBottom: '5px', color: 'var(--dsw-alias-label-secondary)' } },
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

            // 5-pair WCAG contrast checks
            React.createElement(
              'div',
              { className: 'dsh-os-wcag-list', 'data-wcag-panel': 'true' },
              React.createElement(
                'div',
                { style: { fontSize: '11px', fontWeight: 550, marginBottom: '2px', color: 'var(--dsw-alias-label-secondary)' } },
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
                    color: allPassWcag ? 'var(--dsw-alias-label-secondary)' : 'var(--dsh-danger, #c0392f)',
                  },
                },
                t(locale, allPassWcag ? 'editor.contrastOk' : 'editor.contrastWarning'),
              ),
            ),
          ),
        ),

        // Footer actions: Save / Reset
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px' } },
          React.createElement(
            'button',
            { type: 'button', className: 'dsh-os-btn', onClick: handleResetDefault },
            t(locale, 'panel.resetDefault'),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-os-btn dsh-os-btn-primary',
              disabled: saving,
              onClick: handleSaveCustom,
            },
            savedFlash ? t(locale, 'panel.saved') : t(locale, 'panel.save'),
          ),
        ),
      ),

      // Collapsible local JSON extensions & skipped invalid files disclosure
      React.createElement(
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
                style: { margin: '8px 0 0 0', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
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
                const active = !dirty && savedState.activeThemeId === lt.id
                return React.createElement(
                  'button',
                  {
                    key: lt.id,
                    type: 'button',
                    className: 'dsh-os-card',
                    'data-active': active ? 'true' : undefined,
                    onClick: () =>
                      selectPresetOrLocal(lt.id, {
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
              React.createElement('div', { style: { fontSize: '12px', fontWeight: 550 } }, t(locale, 'local.skippedTitle')),
              React.createElement(
                'ul',
                { className: 'dsh-os-skipped-list' },
                ...skippedFiles.map((sf) =>
                  React.createElement('li', { key: sf.fileName }, `${sf.fileName} — ${sf.reason}`),
                ),
              ),
            )
          : null,
      ),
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
      const committed = writeMotionPreference(nextMode)
      setMode(committed)
      if (typeof document !== 'undefined') {
        applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, committed)
      }
      const cur = readStoredAppearance()
      const nextStored: StoredClientAppearance = { ...cur, motion: committed }
      writeStoredAppearance(nextStored)
      if (typeof fetch === 'function') {
        void fetch(API_STATE_URL, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            activeThemeId: nextStored.activeThemeId,
            customPalette: nextStored.customPalette,
            motion: committed,
            ...(nextStored.background
              ? {
                  background: {
                    opacity: nextStored.background.opacity,
                    blurPx: nextStored.background.blurPx,
                    surfaceOpacity: nextStored.background.surfaceOpacity,
                  },
                }
              : {}),
          }),
        }).catch(() => {
          // localStorage already persisted
        })
      }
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
  // First-frame synchronous restore from localStorage to prevent flash of white & apply data-motion="off"
  if (typeof document !== 'undefined') {
    const initial = readStoredAppearance()
    const initialMotion = normalizeMotionPreference(initial.motion ?? readMotionPreference(getLocalStorage(), STORAGE_KEY_V2))
    applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, initialMotion)
    applyStoredToDocument(document as unknown as DocumentLike, { ...initial, motion: initialMotion })
  }

  // Reconcile asynchronously with Host persisted state (if available)
  if (typeof document !== 'undefined' && typeof fetch === 'function') {
    void (async () => {
      try {
        const resp = await fetch(API_STATE_URL, { credentials: 'same-origin' })
        if (!resp.ok) return
        const hostState = (await resp.json()) as {
          activeThemeId?: string
          customPalette?: CorePalette | null
          background?: unknown
          motion?: unknown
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
          const prev = readStoredAppearance()
          const nextMotion: MotionPreference =
            hostState.motion === 'off' || hostState.motion === 'standard'
              ? hostState.motion
              : normalizeMotionPreference(prev.motion)
          writeMotionPreference(nextMotion)
          applyMotionPreferenceToDocument(document as unknown as MotionDocumentLike, nextMotion)

          const next: StoredClientAppearance = {
            version: 2,
            activeThemeId: hostState.activeThemeId,
            customPalette: hostState.customPalette ?? null,
            background: nextBg,
            motion: nextMotion,
            migrationNotice: prev.migrationNotice ?? null,
          }
          writeStoredAppearance(next)
          if (hostState.activeThemeId.startsWith('local-')) {
            const catRes = await fetch(API_CATALOG_URL, { credentials: 'same-origin' })
            const cat = catRes.ok ? ((await catRes.json()) as { localThemes?: LocalJsonThemeView[] }) : {}
            applyStoredToDocument(
              document as unknown as DocumentLike,
              next,
              Array.isArray(cat.localThemes) ? cat.localThemes : [],
            )
          } else {
            applyStoredToDocument(document as unknown as DocumentLike, next)
          }
        }
      } catch {
        // Keep localStorage state
      }
    })()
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

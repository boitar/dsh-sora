/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-offline-skins`.
 *
 * - Removed from left sidebar (`sidebar.footer.action` removed completely).
 * - Registered in `settings.section` (`id: 'dsh-sora-offline-skins'`, `order: 220`)
 *   together with `settings.section.icon` (`id: 'dsh-sora-offline-skins'`).
 * - First-frame synchronous restore from `localStorage` prevents flash-of-white.
 * - Legacy removed image skins migrate smoothly to `light-default` / `dark-default`
 *   with a one-time notice.
 * - Live OKLab 4-color palette editor with rAF-throttled in-place CSS updates,
 *   WCAG contrast readout, "Hold to peek entire UI", Save/Reset, and automatic
 *   unsaved-draft rollback + toast on close.
 *
 * @module @dsh-sora/dsh-offline-skins/client
 */

import {
  contrastRatio,
  derivePaletteTokens,
  hexToHsl,
  hslToHex,
  normalizeHex,
  validateCorePalette,
  wcagGrade,
  type CorePalette,
  type DerivedPaletteTokens,
  type ThemeAppearance,
} from '../color-engine.ts'
import {
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  DEFAULT_DARK_THEME_ID,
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
    return { version: 2, activeThemeId: DEFAULT_DARK_THEME_ID, customPalette: null }
  }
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
      if (id === CUSTOM_THEME_ID && customPalette) {
        return { version: 2, activeThemeId: CUSTOM_THEME_ID, customPalette, background }
      }
      if (id.startsWith('local-')) {
        return { version: 2, activeThemeId: id, customPalette, background }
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

  return { version: 2, activeThemeId: DEFAULT_DARK_THEME_ID, customPalette: null }
}

export function writeStoredAppearance(
  state: StoredClientAppearance,
  storage: StorageLike | null = getLocalStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(
      STORAGE_KEY_V2,
      JSON.stringify({
        version: 2,
        activeThemeId: state.activeThemeId,
        customPalette: state.customPalette,
        background: state.background ?? null,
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
  toast.style.fontSize = '12.5px'
  toast.style.background = 'var(--dsw-alias-toast-bg, #18181b)'
  toast.style.color = 'var(--dsw-alias-label-primary-inverted, #ffffff)'
  toast.style.boxShadow = '0 8px 24px rgba(0,0,0,0.24)'
  doc.body.appendChild(toast)
  setTimeout(() => {
    try {
      toast.remove()
    } catch {
      // ignore
    }
  }, 3200)
}

export const UI_CSS = `
.dsh-os-wrap {
  display: flex;
  flex-direction: column;
  gap: 18px;
  color: var(--dsw-alias-label-primary, #18181b);
  font-size: 13px;
}
.dsh-os-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-os-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.dsh-os-bg-card {
  border-radius: 12px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-1, transparent);
  padding: 13px 14px;
  display: flex;
  flex-direction: column;
  gap: 11px;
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
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.24));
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
  color: #dc2626;
}
.dsh-os-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12.5px;
  background: color-mix(in srgb, var(--dsh-accent, #2b5ce6) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsh-accent, #2b5ce6) 28%, transparent);
}
.dsh-os-group-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary, #71717a);
  margin: 0 0 8px 0;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.dsh-os-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 8px;
}
.dsh-os-card {
  appearance: none;
  text-align: left;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.2));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 7px;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.dsh-os-card:hover {
  border-color: color-mix(in srgb, var(--dsh-fg, #888) 32%, transparent);
}
.dsh-os-card[data-active="true"] {
  border-color: var(--dsh-accent, #2b5ce6);
  box-shadow: 0 0 0 1px var(--dsh-accent, #2b5ce6);
}
.dsh-os-swatches {
  display: flex;
  gap: 4px;
  height: 18px;
  border-radius: 5px;
  overflow: hidden;
  border: 1px solid rgba(128,128,128,0.2);
}
.dsh-os-swatches span {
  flex: 1 1 0;
}
.dsh-os-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 12.5px;
  font-weight: 550;
}
.dsh-os-badge {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--dsh-accent, #2b5ce6);
  color: var(--dsh-accent-fg, #ffffff);
  font-weight: 600;
}
.dsh-os-editor {
  border-radius: 12px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.2));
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
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.18));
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
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.28));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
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
  background: rgba(22, 163, 74, 0.16);
  color: #16a34a;
}
.dsh-os-grade[data-grade="LOW"] {
  background: rgba(220, 38, 38, 0.16);
  color: #dc2626;
}
.dsh-os-btn {
  appearance: none;
  height: 30px;
  padding: 0 11px;
  border-radius: 7px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.28));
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
  background: var(--dsh-accent, #2b5ce6);
  color: var(--dsh-accent-fg, #ffffff);
  border-color: transparent;
}
.dsh-os-btn-primary:hover {
  opacity: 0.92;
  background: var(--dsh-accent, #2b5ce6);
}
.dsh-os-seg {
  display: inline-flex;
  border-radius: 7px;
  padding: 2px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.24));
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
  background: var(--dsh-accent, #2b5ce6);
  color: var(--dsh-accent-fg, #ffffff);
}
.dsh-os-select {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 12px;
}
.dsh-os-details {
  border-radius: 10px;
  border: 1px solid var(--dsh-border, rgba(128,128,128,0.2));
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
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, var(--dsh-border, rgba(128,128,128,0.2)));
}
.dsh-os-general-row-text {
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-os-general-row-title {
  font-size: 14px;
  line-height: 20px;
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
      const activePreset = getBuiltinThemeById(savedState.activeThemeId) ?? BUILTIN_THEMES[4]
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
              const merged: StoredClientAppearance = {
                version: 2,
                activeThemeId: hostState.activeThemeId,
                customPalette: hostState.customPalette ?? null,
                background: nextBg,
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

    // Live rAF-throttled in-place CSS preview during palette editing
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
      setSavedState(next)
      savedStateRef.current = next
      writeStoredAppearance(next)
      if (typeof document !== 'undefined') {
        applyStoredToDocument(document as unknown as DocumentLike, next, localThemesRef.current)
      }
      if (typeof fetch !== 'function') return
      setSaving(true)
      try {
        const resp = await fetch(API_STATE_URL, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            activeThemeId: next.activeThemeId,
            customPalette: next.customPalette,
            ...(next.background
              ? {
                  background: {
                    opacity: next.background.opacity,
                    blurPx: next.background.blurPx,
                    surfaceOpacity: next.background.surfaceOpacity,
                  },
                }
              : {}),
          }),
        })
        if (resp.ok) {
          const confirmed = (await resp.json()) as { background?: unknown }
          const confirmedBg = parseClientBackground(confirmed.background)
          const reconciled: StoredClientAppearance = { ...next, background: confirmedBg }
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
          migrationNotice: null,
        })
      },
      [persistState],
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
      const def = getBuiltinThemeById(DEFAULT_DARK_THEME_ID)!
      selectPresetOrLocal(def.id, {
        appearance: def.appearance,
        bg: def.bg,
        bgElevated: def.bgElevated,
        fg: def.fg,
        accent: def.accent,
      })
    }, [selectPresetOrLocal])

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

    const ratios = React.useMemo(
      () => ({
        fgBg: contrastRatio(derived.fg, derived.bg),
        mutedBg: contrastRatio(derived.fgMuted, derived.bg),
        accentBtn: contrastRatio(derived.accentFg, derived.accent),
      }),
      [derived],
    )
    const allPassAa = ratios.fgBg >= 4.5 && ratios.mutedBg >= 4.5 && ratios.accentBtn >= 4.5

    const lightPresets = BUILTIN_THEMES.filter((x) => x.appearance === 'light')
    const darkPresets = BUILTIN_THEMES.filter((x) => x.appearance === 'dark')

    const renderPresetCard = (theme: BuiltinThemeDefinition) => {
      const active = !dirty && savedState.activeThemeId === theme.id
      return React.createElement(
        'button',
        {
          key: theme.id,
          type: 'button',
          className: 'dsh-os-card',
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
      ['surface', derived.surface],
      ['fgMuted', derived.fgMuted],
      ['border', derived.border],
      ['codeBg', derived.codeBg],
      ['accentFg', derived.accentFg],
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

      // Light presets (4)
      React.createElement(
        'div',
        null,
        React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.lightGroup')),
        React.createElement('div', { className: 'dsh-os-grid' }, ...lightPresets.map(renderPresetCard)),
      ),

      // Dark presets (6)
      React.createElement(
        'div',
        null,
        React.createElement('div', { className: 'dsh-os-group-label' }, t(locale, 'panel.darkGroup')),
        React.createElement('div', { className: 'dsh-os-grid' }, ...darkPresets.map(renderPresetCard)),
      ),

      // Compact offline Custom Background Image card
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
          React.createElement('strong', { style: { fontSize: '13.5px' } }, t(locale, 'bg.title')),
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
                    min: 5,
                    max: 45,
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

      // 4-Color OKLab Live Palette Editor
      React.createElement(
        'div',
        { className: 'dsh-os-editor' },
        React.createElement(
          'div',
          { className: 'dsh-os-editor-top' },
          React.createElement('strong', { style: { fontSize: '13.5px' } }, t(locale, 'editor.title')),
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
          // Left: 4 core color rows with color input + hex input + Hue/Lightness sliders
          React.createElement(
            'div',
            { className: 'dsh-os-color-rows' },
            ...colorFields.map(([key, labelKey]) => {
              const hsl = hexToHsl(draftPalette[key])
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
                      value: draftPalette[key],
                      onChange: (e: Event) => updateDraftColor(key, (e.target as HTMLInputElement).value),
                    }),
                    React.createElement('input', {
                      type: 'text',
                      className: 'dsh-os-hex-input',
                      value: hexInputs[key],
                      maxLength: 7,
                      onChange: (e: Event) => updateDraftColor(key, (e.target as HTMLInputElement).value),
                    }),
                  ),
                ),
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

          // Right: Live mini preview + 5 derived OKLab swatches + WCAG contrast readout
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
                  borderColor: derived.border,
                },
              },
              React.createElement(
                'div',
                { style: { fontSize: '11px', color: derived.fgMuted, fontWeight: 500 } },
                t(locale, 'editor.previewTitle'),
              ),
              React.createElement(
                'div',
                {
                  style: {
                    alignSelf: 'flex-end',
                    background: derived.surface,
                    padding: '6px 9px',
                    borderRadius: '10px',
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
                    background: derived.codeBg,
                    border: `1px solid ${derived.border}`,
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
                React.createElement('span', { style: { fontSize: '10.5px', color: derived.fgMuted } }, readActiveBrandName()),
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

            // WCAG contrast checks
            React.createElement(
              'div',
              { className: 'dsh-os-wcag-list' },
              ...(
                [
                  ['editor.contrastFgBg', ratios.fgBg],
                  ['editor.contrastMutedBg', ratios.mutedBg],
                  ['editor.contrastAccent', ratios.accentBtn],
                ] as ReadonlyArray<readonly [OfflineSkinsLocaleKey, number]>
              ).map(([labelKey, ratio]) => {
                const grade = wcagGrade(ratio)
                return React.createElement(
                  'div',
                  { key: labelKey, className: 'dsh-os-wcag-row' },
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
                { style: { fontSize: '11px', marginTop: '2px', color: allPassAa ? 'var(--dsw-alias-label-secondary)' : '#dc2626' } },
                t(locale, allPassAa ? 'editor.contrastOk' : 'editor.contrastWarning'),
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

export function apply(ctx: OfflineSkinsClientContext): void {
  // First-frame synchronous restore from localStorage to prevent flash of white
  if (typeof document !== 'undefined') {
    const initial = readStoredAppearance()
    applyStoredToDocument(document as unknown as DocumentLike, initial)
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
          const next: StoredClientAppearance = {
            version: 2,
            activeThemeId: hostState.activeThemeId,
            customPalette: hostState.customPalette ?? null,
            background: nextBg,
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
}

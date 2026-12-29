/**
 * Native client plugin for `@dsh-sora/dsh-turbo-mode`.
 *
 * Mounts:
 * - Native Settings section (`settings.section`, `id: 'dsh-sora-turbo-mode'`, `order: 230`)
 *   and its icon (`settings.section.icon`).
 * - Unified Model · Precision Ruler Reasoning Effort · Turbo Mode Popover ("Plan A+")
 *   on `conversation.input.model` (`priority: -10`), sharing `ctx.modelDirectories` and
 *   `createTurboModeSyncHub` for real-time bidirectional sync with Settings › Turbo Mode,
 *   while leaving `conversation.input.right` exclusively for Prompt Stash.
 *
 * @module @dsh-sora/dsh-turbo-mode/client
 */

import {
  TURBO_MODE_MESSAGES,
  resolveLocale,
  t,
  type SupportedLocale,
  type TurboModeLocaleKey,
} from './locales.ts'
import {
  ensureModelPopoverStylesInjected,
  markGuideDismissed,
  readGuideDismissed,
  registerUnifiedModelPopover,
} from './model-popover.ts'

export { TURBO_MODE_MESSAGES, resolveLocale, t } from './locales.ts'
export type { SupportedLocale, TurboModeLocaleKey } from './locales.ts'
export {
  MODEL_GUIDE_DISMISS_EVENT,
  MODEL_GUIDE_STORAGE_KEY,
  MODEL_POPOVER_CSS,
  MODEL_POPOVER_STYLE_TAG_ID,
  MODEL_SLOT_NAME,
  MODEL_SLOT_PRIORITY,
  buildEffortChoices,
  computeFloatingAnchorPos,
  computeRulerDragPosition,
  createUnifiedModelPopover,
  ensureModelPopoverStylesInjected,
  formatEffortLabel,
  markGuideDismissed,
  openModelsSettings,
  orderModelProviders,
  readGuideDismissed,
  registerUnifiedModelPopover,
} from './model-popover.ts'
export type {
  EffortChoiceItem,
  FloatingAnchorPosition,
  FloatingAnchorRect,
  ModelCatalogBadgeLike,
  ModelCatalogFailureLike,
  ModelCatalogModelLike,
  ModelDirectoriesServiceLike,
  ModelDirectoryLike,
  ModelDirectoryStateLike,
  ModelDirectoryStoreLike,
  ModelProviderGroupLike,
  ModelReasoningEffortLike,
  ModelReasoningLike,
  ModelSelectResultLike,
  ModelSelectionLike,
  SessionsServiceLike,
  UnifiedModelInjectedProps,
  UnifiedModelSlotProps,
} from './model-popover.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale', 'configForms'] as const
export const LOCALE_NAMESPACE = 'dshSoraTurboMode'
export const CONFIG_NAMESPACE = 'dsh-sora-turbo-mode'
export const SETTINGS_SECTION_ID = 'dsh-sora-turbo-mode'
export const SETTINGS_SECTION_ORDER = 230
export const COMPOSER_RIGHT_SLOT = 'conversation.input.right'
export const COMPOSER_TOGGLE_SLOT_ID = 'dsh-sora-turbo-mode-toggle'
export const COMPOSER_TOGGLE_SLOT_ORDER = 100
export const TURBO_STATE_EVENT = 'dsh-sora:turbo-mode-state'
export const API_STATUS_URL = './api/dsh-sora/turbo-mode/status'
export const API_ONBOARDING_DISMISS_URL = './api/dsh-sora/turbo-mode/onboarding/dismiss'
export const TURBO_CLIENT_CUSTOM_HEADER = 'X-DSH-Sora-Turbo-Mode'
export const TURBO_CLIENT_CSRF_HEADER = 'X-DSH-Sora-Turbo-Mode-CSRF'
export const COMPOSER_STYLE_TAG_ID = '@dsh-sora/dsh-turbo-mode/composer-toggle'

export interface TurboModeSettingsValues {
  readonly enabled?: boolean
  readonly maxParallel?: number
  readonly cacheMaxMb?: number
  readonly maxOutputBytes?: number
  readonly allowDirectExec?: boolean
  readonly allowWebDigest?: boolean
  readonly webAllowedCidrs?: string
  readonly guardReadonlyShell?: boolean
}

export interface ConfigFormSnapshotLike<T> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly writable: boolean
}

export interface ConfigFormLike<T> {
  getSnapshot(): ConfigFormSnapshotLike<T>
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
}

export interface ConfigFormsServiceLike {
  get<T>(entryId: string): ConfigFormLike<T>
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

export interface TurboModeClientContext {
  readonly slots: SlotRegistryLike
  readonly configForms: ConfigFormsServiceLike
  readonly locale?: LocaleServiceLike
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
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
    // fallback below
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
}

export interface HelperStatusResponse {
  readonly ok?: boolean
  readonly onboardingDismissed?: boolean
  readonly csrfToken?: string
  readonly config?: {
    readonly enabled?: boolean
    readonly maxParallel?: number
  }
  readonly helper?: {
    readonly configured?: boolean
    readonly online?: boolean
    readonly version?: string | null
    readonly platform?: string | null
    readonly arch?: string | null
    readonly numCpu?: number | null
    readonly defaultWorkers?: number | null
    readonly latencyMs?: number | null
    readonly lastError?: string | null
    readonly cache?: {
      readonly enabled?: boolean
      readonly maxBytes?: number
      readonly bytes?: number
      readonly entries?: number
      readonly hits?: number
      readonly misses?: number
    } | null
  }
}

export interface TurboHelperState {
  readonly loading: boolean
  readonly checked: boolean
  readonly data: HelperStatusResponse['helper'] | null
  readonly error: string | null
}

export type TurboOnboardingState = 'loading' | 'show' | 'dismissed'

export interface TurboSyncStateSnapshot {
  readonly form: ConfigFormSnapshotLike<TurboModeSettingsValues>
  readonly helper: TurboHelperState
  readonly onboardingState: TurboOnboardingState
  readonly toggleInFlight: boolean
  readonly generation: number
}

export interface TurboModeStateEventDetail {
  readonly sourceId: string
  readonly generation: number
  readonly enabled: boolean
  readonly maxParallel: number
  readonly helperOnline: boolean | null
}

export interface TurboModeSyncHub {
  getState(): TurboSyncStateSnapshot
  subscribe(listener: () => void): () => void
  ensureStatusLoaded(): void
  refreshStatus(): Promise<void>
  dismissOnboarding(): Promise<void>
  setField(field: keyof TurboModeSettingsValues, nextValue: unknown): Promise<boolean>
  toggleEnabled(): Promise<boolean>
  dispose(): void
}

function invokeBrowserFetch(input: string, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init)
}

let hubCounter = 0

export function createTurboModeSyncHub(
  form: ConfigFormLike<TurboModeSettingsValues>,
): TurboModeSyncHub {
  const sourceId = `turbo-hub-${++hubCounter}`
  const listeners = new Set<() => void>()
  let disposed = false
  let fetchGen = 0
  let stateGen = 0
  let toggleInFlight = false
  let csrfToken = ''
  let statusInFlight: Promise<string> | null = null
  let onboardingDismissedPersisted = readGuideDismissed()
  let onboardingState: TurboOnboardingState = onboardingDismissedPersisted ? 'dismissed' : 'loading'
  let formSnap: ConfigFormSnapshotLike<TurboModeSettingsValues> = form.getSnapshot()
  let helperState: TurboHelperState = {
    loading: false,
    checked: false,
    data: null,
    error: null,
  }

  const getValues = () => ({
    enabled: Boolean(formSnap.value?.enabled ?? false),
    maxParallel: typeof formSnap.value?.maxParallel === 'number' ? formSnap.value.maxParallel : 4,
  })

  const notifyLocal = (): void => {
    if (disposed) return
    for (const fn of [...listeners]) {
      try {
        fn()
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const dispatchStateEvent = (): void => {
    if (disposed || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
    const { enabled, maxParallel } = getValues()
    const helperOnline =
      typeof helperState.data?.online === 'boolean' ? helperState.data.online : null
    const detail: TurboModeStateEventDetail = {
      sourceId,
      generation: stateGen,
      enabled,
      maxParallel,
      helperOnline,
    }
    try {
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent<TurboModeStateEventDetail>(TURBO_STATE_EVENT, { detail }))
      }
    } catch {
      // ignore in restricted environments
    }
  }

  let unsubForm: (() => void) | null = null
  let windowListening = false

  const syncFromForm = (broadcast: boolean): void => {
    if (disposed) return
    formSnap = form.getSnapshot()
    stateGen += 1
    notifyLocal()
    if (broadcast) dispatchStateEvent()
  }

  const onWindowStateEvent = (ev: Event): void => {
    if (disposed) return
    const detail = (ev as CustomEvent<TurboModeStateEventDetail | undefined>).detail
    if (detail && detail.sourceId === sourceId) return
    syncFromForm(false)
  }

  const attachExternalListeners = (): void => {
    if (disposed) return
    if (!unsubForm) {
      formSnap = form.getSnapshot()
      unsubForm = form.subscribe(() => {
        syncFromForm(true)
      })
    }
    if (!windowListening && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(TURBO_STATE_EVENT, onWindowStateEvent)
      windowListening = true
    }
  }

  const detachExternalListeners = (): void => {
    if (unsubForm) {
      const fn = unsubForm
      unsubForm = null
      try {
        fn()
      } catch {
        // ignore cleanup error
      }
    }
    if (windowListening && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(TURBO_STATE_EVENT, onWindowStateEvent)
      windowListening = false
    }
  }

  const fetchStatusInternal = (forceFresh = false): Promise<string> => {
    if (disposed) return Promise.resolve('')
    if (!forceFresh && statusInFlight) {
      return statusInFlight
    }
    const reqGen = ++fetchGen
    if (typeof globalThis.fetch !== 'function') {
      helperState = { loading: false, checked: true, data: null, error: null }
      if (onboardingState === 'loading') onboardingState = 'dismissed'
      stateGen += 1
      notifyLocal()
      return Promise.resolve('')
    }
    helperState = { ...helperState, loading: true, error: null }
    stateGen += 1
    notifyLocal()

    let task!: Promise<string>
    task = (async () => {
      try {
        const resp = await invokeBrowserFetch(API_STATUS_URL, {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            [TURBO_CLIENT_CUSTOM_HEADER]: '1',
          },
        })
        if (disposed) return ''
        const hdrCsrf =
          resp.headers?.get?.(TURBO_CLIENT_CSRF_HEADER) ??
          resp.headers?.get?.(TURBO_CLIENT_CSRF_HEADER.toLowerCase())
        if (reqGen === fetchGen && typeof hdrCsrf === 'string' && hdrCsrf.length > 0) {
          csrfToken = hdrCsrf
        }
        if (reqGen !== fetchGen) {
          return statusInFlight && statusInFlight !== task ? await statusInFlight : csrfToken
        }
        if (!resp.ok) {
          helperState = {
            loading: false,
            checked: true,
            data: { ...(helperState.data ?? {}), online: false },
            error: `HTTP ${resp.status}`,
          }
          if (onboardingState === 'loading') onboardingState = 'dismissed'
          stateGen += 1
          notifyLocal()
          dispatchStateEvent()
          return csrfToken
        }
        const body = (await resp.json()) as HelperStatusResponse
        if (disposed) return ''
        if (reqGen !== fetchGen) {
          return statusInFlight && statusInFlight !== task ? await statusInFlight : csrfToken
        }
        if (typeof body.csrfToken === 'string' && body.csrfToken.length > 0) {
          csrfToken = body.csrfToken
        }
        if (onboardingDismissedPersisted || body.onboardingDismissed === true || readGuideDismissed()) {
          onboardingState = 'dismissed'
          if (body.onboardingDismissed === true) {
            onboardingDismissedPersisted = true
          }
        } else if (onboardingState !== 'dismissed') {
          onboardingState = body.onboardingDismissed === false ? 'show' : 'dismissed'
        }
        helperState = {
          loading: false,
          checked: true,
          data: body.helper ?? null,
          error: null,
        }
        stateGen += 1
        notifyLocal()
        dispatchStateEvent()
        return csrfToken
      } catch (err) {
        if (disposed) return ''
        if (reqGen !== fetchGen) {
          return statusInFlight && statusInFlight !== task ? await statusInFlight : csrfToken
        }
        helperState = {
          loading: false,
          checked: true,
          data: { ...(helperState.data ?? {}), online: false },
          error: err instanceof Error ? err.message : String(err),
        }
        if (onboardingState === 'loading') onboardingState = 'dismissed'
        stateGen += 1
        notifyLocal()
        dispatchStateEvent()
        return csrfToken
      } finally {
        if (statusInFlight === task) {
          statusInFlight = null
        }
      }
    })()

    statusInFlight = task
    return task
  }

  const refreshStatus = async (): Promise<void> => {
    await fetchStatusInternal(true)
  }

  const ensureCsrfToken = async (forceRefresh: boolean): Promise<string> => {
    if (!forceRefresh && csrfToken) {
      return csrfToken
    }
    if (forceRefresh) {
      csrfToken = ''
      return fetchStatusInternal(true)
    }
    const token = await fetchStatusInternal(false)
    if (token) return token
    if (csrfToken) return csrfToken
    return fetchStatusInternal(true)
  }

  const postOnboardingDismiss = (token: string): Promise<Response> =>
    invokeBrowserFetch(API_ONBOARDING_DISMISS_URL, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        [TURBO_CLIENT_CUSTOM_HEADER]: '1',
        ...(token ? { [TURBO_CLIENT_CSRF_HEADER]: token } : {}),
      },
    })

  const dismissOnboarding = async (): Promise<void> => {
    if (onboardingState !== 'dismissed') {
      onboardingState = 'dismissed'
      stateGen += 1
      notifyLocal()
    }
    if (disposed) return
    if (typeof globalThis.fetch !== 'function') {
      onboardingDismissedPersisted = true
      markGuideDismissed()
      return
    }
    try {
      let token = await ensureCsrfToken(false)
      if (disposed || !token) return
      let resp = await postOnboardingDismiss(token)
      if (disposed) return
      if (resp.status === 403) {
        token = await ensureCsrfToken(true)
        if (disposed || !token) return
        resp = await postOnboardingDismiss(token)
        if (disposed) return
      }
      const nextCsrf =
        resp.headers?.get?.(TURBO_CLIENT_CSRF_HEADER) ??
        resp.headers?.get?.(TURBO_CLIENT_CSRF_HEADER.toLowerCase())
      if (typeof nextCsrf === 'string' && nextCsrf.length > 0) {
        csrfToken = nextCsrf
      }
      if (resp.ok) {
        onboardingDismissedPersisted = true
        markGuideDismissed()
      }
    } catch {
      // Non-fatal: do not persist localStorage flag until backend confirms persistence
    }
  }

  const ensureStatusLoaded = (): void => {
    if (disposed || helperState.checked || helperState.loading) return
    void refreshStatus()
  }

  const setField = async (
    field: keyof TurboModeSettingsValues,
    nextValue: unknown,
  ): Promise<boolean> => {
    if (disposed) return false
    const current = form.getSnapshot()
    if (current.status !== 'ready' || !current.writable) return false
    const isEnabledField = field === 'enabled'
    if (isEnabledField) {
      if (toggleInFlight) return false
      toggleInFlight = true
      stateGen += 1
      notifyLocal()
    }
    try {
      const accepted = await form.set(field, nextValue)
      if (disposed) return accepted
      formSnap = form.getSnapshot()
      if (isEnabledField) toggleInFlight = false
      stateGen += 1
      notifyLocal()
      dispatchStateEvent()
      if (accepted) {
        void refreshStatus()
      }
      return accepted
    } catch (err) {
      if (!disposed) {
        formSnap = form.getSnapshot()
        if (isEnabledField) toggleInFlight = false
        stateGen += 1
        notifyLocal()
        dispatchStateEvent()
      }
      throw err
    }
  }

  const toggleEnabled = async (): Promise<boolean> => {
    if (disposed || toggleInFlight) return false
    const current = form.getSnapshot()
    if (current.status !== 'ready' || !current.writable) return false
    const nextEnabled = !Boolean(current.value?.enabled ?? false)
    try {
      return await setField('enabled', nextEnabled)
    } catch {
      return false
    }
  }

  return {
    getState: () => ({
      form: unsubForm ? formSnap : form.getSnapshot(),
      helper: helperState,
      onboardingState,
      toggleInFlight,
      generation: stateGen,
    }),
    subscribe: (listener) => {
      if (disposed) return () => {}
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) attachExternalListeners()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) detachExternalListeners()
      }
    },
    ensureStatusLoaded,
    refreshStatus,
    dismissOnboarding,
    setField,
    toggleEnabled,
    dispose: () => {
      if (disposed) return
      disposed = true
      fetchGen += 1
      listeners.clear()
      detachExternalListeners()
    },
  }
}

export const COMPOSER_TOGGLE_CSS = `
.dsh-tm-composer-wrap{
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  margin:0;
  padding:0;
}
.dsh-tm-composer-btn{
  appearance:none;
  -webkit-appearance:none;
  box-sizing:border-box;
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:28px;
  height:28px;
  min-width:28px;
  padding:0;
  margin:0;
  flex:0 0 auto;
  border-radius:var(--dsh-radius-md,8px);
  border:1px solid transparent;
  background:transparent;
  box-shadow:none;
  outline:none;
  color:var(--dsh-fg-3,var(--dsw-alias-label-tertiary,#8c8a83));
  cursor:pointer;
  transition:background-color var(--dsh-dur-base,140ms) ease,border-color var(--dsh-dur-base,140ms) ease,color var(--dsh-dur-base,140ms) ease,box-shadow var(--dsh-dur-base,140ms) ease;
}
.dsh-tm-composer-btn[data-turbo-state="off"]:hover:not(:disabled){
  background:var(--dsh-hover,var(--dsw-alias-interactive-bg-hover,#eae9e5));
  color:var(--dsh-fg,var(--dsw-alias-label-primary,#1c1b19));
}
.dsh-tm-composer-btn[data-turbo-state="on"]{
  color:#d97706;
  background:rgba(245,158,11,.12);
  border-color:rgba(245,158,11,.28);
}
.dsh-tm-composer-btn[data-turbo-state="on"]:hover:not(:disabled){
  background:rgba(245,158,11,.18);
  border-color:rgba(245,158,11,.40);
}
body[data-ds-dark-theme] .dsh-tm-composer-btn[data-turbo-state="on"]{
  color:#f59e0b;
  background:rgba(245,158,11,.16);
  border-color:rgba(245,158,11,.34);
}
body[data-ds-dark-theme] .dsh-tm-composer-btn[data-turbo-state="on"]:hover:not(:disabled){
  background:rgba(245,158,11,.24);
  border-color:rgba(245,158,11,.46);
}
.dsh-tm-composer-btn[data-turbo-state="degraded"]{
  color:var(--dsh-warn,#9a5b07);
  background:var(--dsh-warn-soft,#f8efe1);
  border-color:color-mix(in srgb,var(--dsh-warn,#9a5b07) 28%,transparent);
}
.dsh-tm-composer-btn[data-turbo-state="degraded"]:hover:not(:disabled){
  border-color:color-mix(in srgb,var(--dsh-warn,#9a5b07) 44%,transparent);
}
body[data-ds-dark-theme] .dsh-tm-composer-btn[data-turbo-state="degraded"]{
  color:var(--dsh-warn,#e6b05a);
  background:var(--dsh-warn-soft,#2b2316);
  border-color:color-mix(in srgb,var(--dsh-warn,#e6b05a) 32%,transparent);
}
.dsh-tm-composer-btn:focus-visible{
  outline:none;
  box-shadow:0 0 0 2px var(--dsh-accent,var(--dsw-focus-ring-color,#2f5bd8));
}
.dsh-tm-composer-btn:disabled{
  opacity:.55;
  cursor:default;
}
.dsh-tm-offline-dot{
  position:absolute;
  right:3px;
  bottom:3px;
  width:5px;
  height:5px;
  border-radius:999px;
  background:var(--dsh-fg-3,#8c8a83);
  box-shadow:0 0 0 1.5px var(--dsh-raised,var(--dsw-specific-input-major,#ffffff));
  pointer-events:none;
}
.dsh-tm-composer-btn[data-turbo-state="degraded"] .dsh-tm-offline-dot{
  background:var(--dsh-warn,#9a5b07);
}
body[data-ds-dark-theme] .dsh-tm-offline-dot{
  box-shadow:0 0 0 1.5px var(--dsh-raised,var(--dsw-specific-input-major,#1d1d20));
}
.dsh-tm-tooltip{
  position:absolute;
  bottom:calc(100% + 8px);
  right:-12px;
  z-index:1200;
  width:max-content;
  max-width:min(264px,calc(100vw - 24px));
  box-sizing:border-box;
  padding:8px 10px;
  border-radius:8px;
  border:1px solid rgba(255,255,255,.12);
  background:var(--dsw-alias-tooltip-bg,#1c1b19);
  color:var(--dsw-alias-tooltip-label,#ececee);
  box-shadow:var(--dsh-shadow-popover,0 0 0 1px rgba(255,255,255,.12),0 6px 16px -6px rgba(24,24,20,.28));
  text-align:left;
  white-space:normal;
  pointer-events:none;
  opacity:0;
  visibility:hidden;
  transform:translate3d(0,4px,0);
  transition:opacity var(--dsh-dur-fast,100ms) ease 0ms,transform var(--dsh-dur-fast,100ms) ease 0ms,visibility 0ms linear var(--dsh-dur-fast,100ms);
}
.dsh-tm-tooltip::after{
  content:"";
  position:absolute;
  right:22px;
  bottom:-4px;
  width:8px;
  height:8px;
  background:var(--dsw-alias-tooltip-bg,#1c1b19);
  border-right:1px solid rgba(255,255,255,.12);
  border-bottom:1px solid rgba(255,255,255,.12);
  transform:rotate(45deg);
  pointer-events:none;
}
.dsh-tm-composer-wrap:hover .dsh-tm-tooltip,
.dsh-tm-composer-btn:focus-visible + .dsh-tm-tooltip{
  opacity:1;
  visibility:visible;
  transform:translate3d(0,0,0);
  transition:opacity var(--dsh-dur-fast,100ms) ease 80ms,transform var(--dsh-dur-fast,100ms) ease 80ms,visibility 0ms linear 0ms;
}
.dsh-tm-tooltip-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  margin-bottom:4px;
}
.dsh-tm-tooltip-title{
  font-size:12px;
  font-weight:600;
  line-height:16px;
  color:var(--dsw-alias-tooltip-label,#ececee);
  white-space:nowrap;
}
.dsh-tm-tooltip-pill{
  display:inline-flex;
  align-items:center;
  padding:1px 6px;
  border-radius:999px;
  font-size:11px;
  font-weight:600;
  line-height:14px;
  white-space:nowrap;
  background:rgba(255,255,255,.14);
  color:#ececee;
}
.dsh-tm-tooltip[data-turbo-tooltip-state="on"] .dsh-tm-tooltip-pill{
  background:rgba(245,158,11,.24);
  color:#f59e0b;
}
.dsh-tm-tooltip[data-turbo-tooltip-state="degraded"] .dsh-tm-tooltip-pill{
  background:rgba(217,119,6,.26);
  color:#e6b05a;
}
.dsh-tm-tooltip-desc{
  display:block;
  font-size:12px;
  line-height:16px;
  color:rgba(236,236,238,.86);
}
.dsh-tm-tooltip-hint{
  display:block;
  margin-top:5px;
  padding-top:4px;
  border-top:1px solid rgba(255,255,255,.10);
  font-size:11px;
  line-height:15px;
  color:rgba(236,236,238,.66);
}
html[data-motion="off"] .dsh-tm-composer-btn,
html[data-motion="off"] .dsh-tm-tooltip,
html[data-motion="off"] .dsh-tm-switch,
html[data-motion="off"] .dsh-tm-switch-knob{
  transition:none!important;
}
html[data-motion="off"] .dsh-tm-tooltip{
  transform:translate3d(0,0,0)!important;
}
`

export function ensureComposerStylesInjected(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = document.querySelector(
    `style[data-plugin-css=${JSON.stringify(COMPOSER_STYLE_TAG_ID)}]`,
  )
  if (existing !== null) return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = '@dsh-sora/dsh-turbo-mode'
  tag.dataset.pluginCss = COMPOSER_STYLE_TAG_ID
  tag.textContent = COMPOSER_TOGGLE_CSS
  document.head.appendChild(tag)
  return () => {
    try {
      if (tag.parentNode) tag.parentNode.removeChild(tag)
    } catch {
      // ignore cleanup error
    }
  }
}

const STYLES = {
  wrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    color: 'var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19))',
    fontSize: '13px',
  },
  header: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  title: {
    margin: 0,
    fontSize: '16px',
    fontWeight: 600,
  },
  subtitle: {
    margin: 0,
    fontSize: '12px',
    color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54))',
  },
  card: {
    borderRadius: '12px',
    border: '1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df))',
    background: 'var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff))',
    padding: '12px 16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    flexWrap: 'wrap',
  },
  badgeOnline: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '12px',
    fontWeight: 600,
    background: 'var(--dsh-ok-soft, #e6f4ec)',
    color: 'var(--dsh-ok, #2f7d4f)',
  },
  badgeFallback: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '2px 8px',
    borderRadius: '999px',
    fontSize: '12px',
    fontWeight: 600,
    background: 'var(--dsh-warn-soft, #f8efe1)',
    color: 'var(--dsh-warn, #9a5b07)',
  },
  statusGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: '8px',
    fontSize: '12px',
  },
  statCell: {
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid transparent',
    background: 'var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1))',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  statLabel: {
    fontSize: '11px',
    color: 'var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83))',
  },
  statVal: {
    fontSize: '13px',
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
  },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '16px',
    padding: '12px 0',
    borderBottom: '1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df))',
    flexWrap: 'wrap',
  },
  rowLast: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '16px',
    padding: '12px 0 2px 0',
    flexWrap: 'wrap',
  },
  rowText: {
    flex: '1 1 260px',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
  },
  rowTitle: {
    fontSize: '13px',
    fontWeight: 500,
  },
  rowDesc: {
    fontSize: '12px',
    lineHeight: '18px',
    color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54))',
  },
  warningBox: {
    marginTop: '6px',
    padding: '8px 10px',
    borderRadius: '8px',
    fontSize: '12px',
    lineHeight: '18px',
    background: 'var(--dsh-danger-soft, #f9e6e4)',
    border: '1px solid color-mix(in srgb, var(--dsh-danger, #c0392f) 28%, transparent)',
    color: 'var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19))',
  },
  seg: {
    display: 'inline-flex',
    borderRadius: '8px',
    padding: '3px',
    gap: '2px',
    border: 'none',
    background: 'var(--dsh-seg-track, var(--dsh-sunken, #edece8))',
    flexShrink: 0,
  },
  segBtn: {
    appearance: 'none',
    border: 0,
    background: 'transparent',
    color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54))',
    fontSize: '12px',
    fontWeight: 500,
    height: '24px',
    padding: '0 10px',
    borderRadius: '6px',
    cursor: 'pointer',
  },
  segBtnActive: {
    appearance: 'none',
    border: 0,
    background: 'var(--dsh-seg-thumb, var(--dsh-raised, #ffffff))',
    color: 'var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19))',
    boxShadow: 'var(--dsh-shadow-control, 0 1px 2px rgba(24, 24, 20, 0.08))',
    fontSize: '12px',
    fontWeight: 600,
    height: '24px',
    padding: '0 10px',
    borderRadius: '6px',
    cursor: 'pointer',
  },
  switchTrackOff: {
    appearance: 'none',
    position: 'relative',
    width: '36px',
    height: '20px',
    borderRadius: '999px',
    border: 'none',
    padding: '2px',
    cursor: 'pointer',
    background: 'var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc))',
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    transition: 'background-color var(--dsh-dur-base, 140ms) ease',
  },
  switchTrackOn: {
    appearance: 'none',
    position: 'relative',
    width: '36px',
    height: '20px',
    borderRadius: '999px',
    border: 'none',
    padding: '2px',
    cursor: 'pointer',
    background: 'var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8))',
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    transition: 'background-color var(--dsh-dur-base, 140ms) ease',
  },
  switchKnobOff: {
    display: 'block',
    width: '16px',
    height: '16px',
    borderRadius: '999px',
    background: '#ffffff',
    boxShadow: '0 1px 2px rgba(24, 24, 20, 0.22)',
    transform: 'translate3d(0, 0, 0)',
    transition: 'transform var(--dsh-dur-base, 140ms) cubic-bezier(0.2, 0.8, 0.2, 1)',
    pointerEvents: 'none',
  },
  switchKnobOn: {
    display: 'block',
    width: '16px',
    height: '16px',
    borderRadius: '999px',
    background: '#ffffff',
    boxShadow: '0 1px 2px rgba(24, 24, 20, 0.22)',
    transform: 'translate3d(16px, 0, 0)',
    transition: 'transform var(--dsh-dur-base, 140ms) cubic-bezier(0.2, 0.8, 0.2, 1)',
    pointerEvents: 'none',
  },
  btn: {
    appearance: 'none',
    height: '30px',
    padding: '0 12px',
    borderRadius: '8px',
    border: '1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df))',
    background: 'var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff))',
    color: 'inherit',
    fontSize: '13px',
    fontWeight: 500,
    cursor: 'pointer',
  },
  inputRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    marginTop: '6px',
    flexWrap: 'wrap',
  },
  textInput: {
    flex: '1 1 220px',
    minWidth: '180px',
    height: '30px',
    padding: '0 10px',
    borderRadius: '8px',
    border: '1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df))',
    background: 'var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9))',
    color: 'inherit',
    fontSize: '13px',
  },
  notice: {
    fontSize: '12px',
    color: 'var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54))',
  },
} as const

function TurboSectionIcon(props: { readonly size?: number; readonly active?: boolean }): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' ? props.size : 16
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }),
  )
}

function TurboComposerBoltIcon(props: {
  readonly filled: boolean
  readonly size?: number
}): unknown {
  const React = getReact()
  const size = typeof props?.size === 'number' ? props.size : 15
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', pointerEvents: 'none', flexShrink: 0 },
    },
    React.createElement('path', {
      d: 'M9.2 1.75L3.4 8.95h4.25l-.85 5.3 5.8-7.2H8.35l.85-5.3Z',
      fill: props.filled ? 'currentColor' : 'none',
      fillOpacity: props.filled ? 0.24 : 0,
    }),
  )
}

export function formatComposerToggleTooltip(
  locale: SupportedLocale,
  params: {
    readonly status: ConfigFormSnapshotLike<TurboModeSettingsValues>['status']
    readonly writable: boolean
    readonly enabled: boolean
    readonly maxParallel: number
    readonly helperOnline: boolean | null
    readonly inFlight: boolean
  },
): string {
  if (params.inFlight) return t(locale, 'composer.tooltip.saving')
  if (params.status === 'unavailable') return t(locale, 'composer.tooltip.unavailable')
  if (params.status === 'ready' && !params.writable) return t(locale, 'composer.tooltip.readonly')
  if (!params.enabled) {
    return params.helperOnline === false
      ? t(locale, 'composer.tooltip.offOffline')
      : t(locale, 'composer.tooltip.off')
  }
  if (params.helperOnline === false) {
    return t(locale, 'composer.tooltip.onOffline')
  }
  const tpl =
    params.helperOnline === true
      ? t(locale, 'composer.tooltip.onOnline')
      : t(locale, 'composer.tooltip.onChecking')
  return tpl.replace('{n}', String(params.maxParallel))
}

export interface ComposerToggleTooltipModel {
  readonly title: string
  readonly statusPill: string
  readonly description: string
  readonly hint: string
  readonly summary: string
}

export function formatComposerToggleTooltipModel(
  locale: SupportedLocale,
  params: {
    readonly status: ConfigFormSnapshotLike<TurboModeSettingsValues>['status']
    readonly writable: boolean
    readonly enabled: boolean
    readonly maxParallel: number
    readonly helperOnline: boolean | null
    readonly inFlight: boolean
  },
): ComposerToggleTooltipModel {
  const title = t(locale, 'composer.label')
  const description = t(locale, 'composer.tooltip.desc')
  const summary = formatComposerToggleTooltip(locale, params)

  if (params.inFlight) {
    return {
      title,
      statusPill: t(locale, 'composer.tooltip.pill.saving'),
      description,
      hint: t(locale, 'composer.tooltip.hint.saving'),
      summary,
    }
  }
  if (params.status === 'unavailable') {
    return {
      title,
      statusPill: t(locale, 'composer.tooltip.pill.unavailable'),
      description,
      hint: t(locale, 'composer.tooltip.hint.unavailable'),
      summary,
    }
  }
  if (params.status === 'ready' && !params.writable) {
    return {
      title,
      statusPill: t(locale, 'composer.tooltip.pill.readonly'),
      description,
      hint: t(locale, 'composer.tooltip.hint.readonly'),
      summary,
    }
  }
  if (!params.enabled) {
    return {
      title,
      statusPill: t(locale, 'composer.tooltip.pill.off'),
      description,
      hint:
        params.helperOnline === false
          ? t(locale, 'composer.tooltip.hint.offOffline')
          : t(locale, 'composer.tooltip.hint.off'),
      summary,
    }
  }
  if (params.helperOnline === false) {
    return {
      title,
      statusPill: t(locale, 'composer.tooltip.pill.offline'),
      description,
      hint: t(locale, 'composer.tooltip.hint.onOffline'),
      summary,
    }
  }
  return {
    title,
    statusPill: t(locale, 'composer.tooltip.pill.on').replace('{n}', String(params.maxParallel)),
    description,
    hint:
      params.helperOnline === true
        ? t(locale, 'composer.tooltip.hint.onOnline')
        : t(locale, 'composer.tooltip.hint.onChecking'),
    summary,
  }
}

let composerTooltipIdSeq = 0

export function createTurboModeComposerToggle(
  ctx: TurboModeClientContext,
  hub: TurboModeSyncHub,
): () => unknown {
  return function TurboModeComposerToggle(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const [syncSnap, setSyncSnap] = React.useState<TurboSyncStateSnapshot>(() => hub.getState())
    const [tooltipId] = React.useState<string>(() => `dsh-tm-composer-tooltip-${++composerTooltipIdSeq}`)

    React.useEffect(() => {
      ensureComposerStylesInjected()
      const sync = (): void => {
        setSyncSnap(hub.getState())
      }
      const unsub = hub.subscribe(sync)
      sync()
      hub.ensureStatusLoaded()
      return unsub
    }, [])

    const formSnap = syncSnap.form
    const enabled = Boolean(formSnap.value?.enabled ?? false)
    const maxParallel =
      typeof formSnap.value?.maxParallel === 'number' ? formSnap.value.maxParallel : 4
    const helperOnline =
      typeof syncSnap.helper.data?.online === 'boolean' ? syncSnap.helper.data.online : null
    const helperOffline = helperOnline === false
    const disabled = formSnap.status !== 'ready' || !formSnap.writable || syncSnap.toggleInFlight
    const visualState: 'off' | 'on' | 'degraded' = !enabled
      ? 'off'
      : helperOffline
        ? 'degraded'
        : 'on'

    const tooltipModel = formatComposerToggleTooltipModel(locale, {
      status: formSnap.status,
      writable: formSnap.writable,
      enabled,
      maxParallel,
      helperOnline,
      inFlight: syncSnap.toggleInFlight,
    })

    const onClick = React.useCallback(() => {
      if (disabled) return
      void hub.toggleEnabled()
    }, [disabled])

    return React.createElement(
      'span',
      {
        className: 'dsh-tm-composer-wrap',
        'data-turbo-wrap': 'composer',
      },
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-tm-composer-btn',
          'data-turbo-toggle': 'composer',
          'data-turbo-state': visualState,
          'data-turbo-helper-online': helperOnline === null ? 'unknown' : String(helperOnline),
          'data-turbo-inflight': syncSnap.toggleInFlight ? 'true' : 'false',
          'aria-pressed': enabled,
          'aria-label': tooltipModel.summary,
          'aria-describedby': tooltipId,
          disabled,
          onClick,
        },
        React.createElement(TurboComposerBoltIcon, { filled: enabled, size: 15 }),
        helperOffline
          ? React.createElement('span', {
              className: 'dsh-tm-offline-dot',
              'data-turbo-offline-dot': 'true',
              'aria-hidden': 'true',
            })
          : null,
      ),
      React.createElement(
        'span',
        {
          id: tooltipId,
          role: 'tooltip',
          className: 'dsh-tm-tooltip',
          'data-turbo-tooltip': 'composer',
          'data-turbo-tooltip-state': visualState,
        },
        React.createElement(
          'span',
          { className: 'dsh-tm-tooltip-head' },
          React.createElement('span', { className: 'dsh-tm-tooltip-title' }, tooltipModel.title),
          React.createElement(
            'span',
            { className: 'dsh-tm-tooltip-pill', 'data-turbo-tooltip-pill': 'true' },
            tooltipModel.statusPill,
          ),
        ),
        React.createElement('span', { className: 'dsh-tm-tooltip-desc' }, tooltipModel.description),
        React.createElement('span', { className: 'dsh-tm-tooltip-hint' }, tooltipModel.hint),
      ),
    )
  }
}

export function createTurboModeSettingsSection(
  ctx: TurboModeClientContext,
  form: ConfigFormLike<TurboModeSettingsValues>,
  sharedHub?: TurboModeSyncHub,
): () => unknown {
  const ownHub = sharedHub ? null : createTurboModeSyncHub(form)
  const hub = sharedHub ?? ownHub!

  return function TurboModeSettingsSection(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const tr = (k: TurboModeLocaleKey): string => t(locale, k)

    const [syncSnap, setSyncSnap] = React.useState<TurboSyncStateSnapshot>(() => hub.getState())
    const [saveNote, setSaveNote] = React.useState<string>('')
    const [cidrDraft, setCidrDraft] = React.useState<string>(
      () => hub.getState().form.value?.webAllowedCidrs ?? '',
    )

    React.useEffect(() => {
      const sync = (): void => {
        const next = hub.getState()
        setSyncSnap(next)
        if (typeof next.form.value?.webAllowedCidrs === 'string') {
          setCidrDraft(next.form.value.webAllowedCidrs)
        }
      }
      const unsub = hub.subscribe(sync)
      sync()
      return unsub
    }, [])

    const refreshStatus = React.useCallback(() => {
      void hub.refreshStatus()
    }, [])

    React.useEffect(() => {
      refreshStatus()
    }, [refreshStatus])

    const snap = syncSnap.form
    const helperState = syncSnap.helper
    const disabled = snap.status !== 'ready' || !snap.writable
    const values: Required<TurboModeSettingsValues> = {
      enabled: Boolean(snap.value?.enabled ?? false),
      maxParallel: typeof snap.value?.maxParallel === 'number' ? snap.value.maxParallel : 4,
      cacheMaxMb: typeof snap.value?.cacheMaxMb === 'number' ? snap.value.cacheMaxMb : 16,
      maxOutputBytes:
        typeof snap.value?.maxOutputBytes === 'number' ? snap.value.maxOutputBytes : 12288,
      allowDirectExec: Boolean(snap.value?.allowDirectExec ?? false),
      allowWebDigest: Boolean(snap.value?.allowWebDigest ?? false),
      webAllowedCidrs:
        typeof snap.value?.webAllowedCidrs === 'string' ? snap.value.webAllowedCidrs : '',
      guardReadonlyShell: Boolean(snap.value?.guardReadonlyShell ?? false),
    }

    const updateField = (field: keyof TurboModeSettingsValues, nextValue: unknown): void => {
      if (disabled) return
      setSaveNote(tr('form.saving'))
      void hub
        .setField(field, nextValue)
        .then((accepted) => {
          setSaveNote(accepted ? tr('form.saved') : tr('form.saveError'))
        })
        .catch(() => {
          setSaveNote(tr('form.saveError'))
        })
    }

    const renderToggle = (
      field: keyof TurboModeSettingsValues,
      current: boolean,
      ariaLabel: string,
    ): unknown =>
      React.createElement(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: 'dsh-tm-switch',
          'aria-checked': current ? 'true' : 'false',
          'aria-label': ariaLabel,
          'data-turbo-switch': field,
          disabled,
          style: current ? STYLES.switchTrackOn : STYLES.switchTrackOff,
          onClick: () => updateField(field, !current),
        },
        React.createElement('span', {
          className: 'dsh-tm-switch-knob',
          style: current ? STYLES.switchKnobOn : STYLES.switchKnobOff,
          'aria-hidden': 'true',
        }),
      )

    const renderOptions = (
      field: keyof TurboModeSettingsValues,
      current: number,
      options: ReadonlyArray<{ readonly value: number; readonly label: string }>,
    ): unknown =>
      React.createElement(
        'div',
        { style: STYLES.seg, role: 'group' },
        ...options.map((opt) =>
          React.createElement(
            'button',
            {
              key: String(opt.value),
              type: 'button',
              disabled,
              style: current === opt.value ? STYLES.segBtnActive : STYLES.segBtn,
              onClick: () => updateField(field, opt.value),
            },
            opt.label,
          ),
        ),
      )

    const h = helperState.data
    const cacheText = h?.cache
      ? h.cache.enabled
        ? `${h.cache.entries ?? 0} entries / ${Math.round((h.cache.bytes ?? 0) / 1024)} KiB (hits: ${h.cache.hits ?? 0})`
        : tr('status.cacheDisabled')
      : '—'

    return React.createElement(
      'div',
      { style: STYLES.wrap, 'data-turbo-settings': 'root' },
      // Header
      React.createElement(
        'div',
        { style: STYLES.header },
        React.createElement('h2', { style: STYLES.title }, tr('section.title')),
        React.createElement('p', { style: STYLES.subtitle }, tr('section.subtitle')),
      ),

      // Status notice if loading / unavailable / readonly / saved
      snap.status === 'loading'
        ? React.createElement('div', { style: STYLES.notice }, tr('form.loading'))
        : snap.status === 'unavailable'
          ? React.createElement('div', { style: STYLES.notice }, tr('form.unavailable'))
          : !snap.writable
            ? React.createElement('div', { style: STYLES.notice }, tr('form.readonly'))
            : saveNote
              ? React.createElement('div', { style: STYLES.notice }, saveNote)
              : null,

      // Read-only Engine Status Card
      React.createElement(
        'div',
        { style: STYLES.card, 'data-turbo-engine-status': h?.online ? 'online' : 'fallback' },
        React.createElement(
          'div',
          { style: STYLES.cardHead },
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            React.createElement('strong', null, tr('status.cardTitle')),
            React.createElement(
              'span',
              { style: h?.online ? STYLES.badgeOnline : STYLES.badgeFallback },
              helperState.loading
                ? tr('status.checking')
                : h?.online
                  ? tr('status.online')
                  : tr('status.fallback'),
            ),
          ),
          React.createElement(
            'button',
            { type: 'button', style: STYLES.btn, onClick: refreshStatus },
            tr('status.refresh'),
          ),
        ),
        React.createElement(
          'div',
          { style: STYLES.statusGrid },
          React.createElement(
            'div',
            { style: STYLES.statCell },
            React.createElement('span', { style: STYLES.statLabel }, tr('status.version')),
            React.createElement('span', { style: STYLES.statVal }, h?.version ?? '—'),
          ),
          React.createElement(
            'div',
            { style: STYLES.statCell },
            React.createElement('span', { style: STYLES.statLabel }, tr('status.platform')),
            React.createElement(
              'span',
              { style: STYLES.statVal },
              h?.platform ? `${h.platform}/${h.arch ?? ''} (${h.numCpu ?? '?'} CPU)` : '—',
            ),
          ),
          React.createElement(
            'div',
            { style: STYLES.statCell },
            React.createElement('span', { style: STYLES.statLabel }, tr('status.latency')),
            React.createElement(
              'span',
              { style: STYLES.statVal },
              typeof h?.latencyMs === 'number' ? `${h.latencyMs} ms` : '—',
            ),
          ),
          React.createElement(
            'div',
            { style: STYLES.statCell },
            React.createElement('span', { style: STYLES.statLabel }, tr('status.cache')),
            React.createElement('span', { style: STYLES.statVal }, cacheText),
          ),
        ),
        helperState.error || h?.lastError
          ? React.createElement(
              'div',
              { style: STYLES.notice },
              `${tr('status.error')}: ${helperState.error ?? h?.lastError ?? ''}`,
            )
          : null,
      ),

      // Main Settings Card
      React.createElement(
        'div',
        { style: STYLES.card },

        // 1. Master enabled switch
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.enabled.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.enabled.desc')),
          ),
          renderToggle('enabled', values.enabled, tr('field.enabled.title')),
        ),

        // 2. VDI concurrency tiers (2 / 4 / 8)
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.maxParallel.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.maxParallel.desc')),
          ),
          renderOptions('maxParallel', values.maxParallel, [
            { value: 2, label: tr('opt.tier2') },
            { value: 4, label: tr('opt.tier4') },
            { value: 8, label: tr('opt.tier8') },
          ]),
        ),

        // 3. Memory cache cap (0 / 16 / 32 MB)
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.cacheMaxMb.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.cacheMaxMb.desc')),
          ),
          renderOptions('cacheMaxMb', values.cacheMaxMb, [
            { value: 0, label: tr('opt.cache0') },
            { value: 16, label: tr('opt.cache16') },
            { value: 32, label: tr('opt.cache32') },
          ]),
        ),

        // 4. Inline output byte budget
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.maxOutputBytes.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.maxOutputBytes.desc')),
          ),
          renderOptions('maxOutputBytes', values.maxOutputBytes, [
            { value: 8192, label: '8 KB' },
            { value: 12288, label: '12 KB' },
            { value: 20480, label: '20 KB' },
            { value: 32768, label: '32 KB' },
          ]),
        ),

        // 5. High-privilege direct exec secondary confirmation toggle
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.allowDirectExec.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.allowDirectExec.desc')),
            React.createElement('div', { style: STYLES.warningBox }, tr('field.allowDirectExec.warning')),
          ),
          renderToggle('allowDirectExec', values.allowDirectExec, tr('field.allowDirectExec.title')),
        ),

        // 6. Web digest toggle + allowed CIDRs input
        React.createElement(
          'div',
          { style: STYLES.row },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.allowWebDigest.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.allowWebDigest.desc')),
            React.createElement(
              'div',
              { style: { marginTop: '8px' } },
              React.createElement(
                'div',
                { style: { fontSize: '12px', fontWeight: 500 } },
                tr('field.webAllowedCidrs.title'),
              ),
              React.createElement('div', { style: STYLES.rowDesc }, tr('field.webAllowedCidrs.desc')),
              React.createElement(
                'div',
                { style: STYLES.inputRow },
                React.createElement('input', {
                  type: 'text',
                  disabled,
                  value: cidrDraft,
                  placeholder: tr('field.webAllowedCidrs.placeholder'),
                  style: STYLES.textInput,
                  onChange: (ev: { target?: { value?: string } }) => {
                    setCidrDraft(ev?.target?.value ?? '')
                  },
                }),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    disabled,
                    style: STYLES.btn,
                    onClick: () => updateField('webAllowedCidrs', cidrDraft.trim()),
                  },
                  tr('field.webAllowedCidrs.apply'),
                ),
              ),
            ),
          ),
          renderToggle('allowWebDigest', values.allowWebDigest, tr('field.allowWebDigest.title')),
        ),

        // 7. Read-only shell guidance toggle
        React.createElement(
          'div',
          { style: STYLES.rowLast },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement(
              'div',
              { style: STYLES.rowTitle },
              tr('field.guardReadonlyShell.title'),
            ),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.guardReadonlyShell.desc')),
          ),
          renderToggle('guardReadonlyShell', values.guardReadonlyShell, tr('field.guardReadonlyShell.title')),
        ),
      ),
    )
  }
}

export function apply(ctx: TurboModeClientContext): void {
  const registerLocales = (): (() => void) => {
    const cleanups: Array<() => void> = []
    if (ctx.locale && typeof ctx.locale.register === 'function') {
      const cZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...TURBO_MODE_MESSAGES.zh })
      const cEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...TURBO_MODE_MESSAGES.en })
      if (typeof cZh === 'function') cleanups.push(cZh)
      if (typeof cEn === 'function') cleanups.push(cEn)
    }
    return () => {
      for (const fn of cleanups) fn()
    }
  }

  const form = ctx.configForms.get<TurboModeSettingsValues>(CONFIG_NAMESPACE)
  const hub = createTurboModeSyncHub(form)
  const removeModelStyles = ensureModelPopoverStylesInjected()

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-turbo-mode:locales')
    ctx.effect(
      () => () => {
        hub.dispose()
        removeModelStyles()
      },
      'dsh-sora-turbo-mode:sync-hub',
    )
  } else {
    registerLocales()
  }

  const TurboSection = createTurboModeSettingsSection(ctx, form, hub)

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: SETTINGS_SECTION_ORDER,
        label: () => t(detectActiveLocale(ctx.locale), 'section.title'),
      },
      TurboSection,
    ),
  )

  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: SETTINGS_SECTION_ID,
      },
      TurboSectionIcon,
    ),
  )

  const disposeModelSeat = registerUnifiedModelPopover(ctx, hub)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeModelSeat, 'dsh-sora-turbo-mode:unified-model-popover')
  }
}

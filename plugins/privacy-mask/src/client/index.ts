/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-privacy-mask`.
 *
 * Mounts all three synchronized frontend surfaces via `PrivacyMaskSyncHub`:
 * 1. Settings › Privacy Mask (`settings.section` + `settings.section.icon`, `order: 215`)
 * 2. Composer left Shield Pill (`conversation.input.left`, `order: 55`, next to `session-grants`)
 * 3. Right Sidebar Mask Audit Tab (`sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`)
 *
 * Strictly zero `node:*` imports, zero `backdrop-filter`, zero continuous
 * animations, zero emoji, zero `html[data-platform]` mutations, and 100% i18n copy
 * sourced from `./locales.ts`.
 *
 * @module @dsh-sora/dsh-privacy-mask/client
 */

import { createPrivacyMaskSyncHub, type PrivacyMaskSyncHub } from './api.ts'
import { createPrivacyAuditPane, createPrivacyAuditPaneTitle } from './audit-pane.ts'
import { PrivacyMaskComposerPill } from './composer-pill.ts'
import { AuditIcon } from './icons.ts'
import { PRIVACY_MASK_MESSAGES, resolveLocale, t, type SupportedLocale } from './locales.ts'
import {
  createPrivacyMaskSectionIcon,
  createPrivacyMaskSettingsSection,
  type ReactHooksLike,
} from './settings-section.ts'
import { ensurePrivacyMaskStylesInjected } from './styles.ts'

export * from './locales.ts'
export * from './api.ts'
export * from './styles.ts'
export * from './icons.ts'
export * from './settings-section.ts'
export * from './composer-pill.ts'
export * from './audit-pane.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale'] as const
export const LOCALE_NAMESPACE = 'dshSoraPrivacyMask'
export const SETTINGS_SECTION_ID = 'dsh-sora-privacy-mask'
export const SETTINGS_SECTION_ORDER = 215
export const COMPOSER_LEFT_SLOT = 'conversation.input.left'
export const COMPOSER_PILL_SLOT_ID = 'dsh-sora-privacy-mask'
export const COMPOSER_PILL_ORDER = 55
export const RIGHTBAR_TAB_SLOT = 'sidebar.right.pane.tab'
export const RIGHTBAR_TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
export const AUDIT_TAB_ID = 'dsh-sora-privacy-audit'
export const AUDIT_TAB_KIND = 'dsh-sora-privacy-audit'
export const PRIVACY_MASK_CHANGED_EVENT = 'dsh-sora/privacy-mask-changed'

function getReact(): ReactHooksLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactHooksLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactHooksLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function getReactDom(): { createPortal?(children: unknown, container: Element): unknown } | undefined {
  if (typeof __dshRequire === 'function') {
    try {
      const dom = __dshRequire('react-dom') as { createPortal?(children: unknown, container: Element): unknown } | undefined
      if (dom && typeof dom.createPortal === 'function') return dom
    } catch { /* fall through */ }
  }
  const g = globalThis as { __DSH_TEST_REACT_DOM__?: { createPortal?(children: unknown, container: Element): unknown } }
  if (g.__DSH_TEST_REACT_DOM__ && typeof g.__DSH_TEST_REACT_DOM__.createPortal === 'function') {
    return g.__DSH_TEST_REACT_DOM__
  }
  return undefined
}

interface LocaleServiceLike {
  register?(ns: string, langOrDict: string | Record<string, Record<string, string>>, dict?: Record<string, string>): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
  subscribe?: (listener: () => void) => () => void
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
  entriesOfSlot?(name: string): readonly unknown[]
  entries?(name: string): readonly unknown[]
}

interface SidebarRightTabsLike {
  get?(kind: string): unknown
  register?(spec: Record<string, unknown>): (() => void) | void
}

interface SidebarRightControllerLike {
  openTab?(kind: string, options?: Record<string, unknown>): void
}

interface RemoteServiceLike {
  $on?(event: string, listener: (payload: { readonly sessionId?: string }) => void): (() => void) | void
}

interface SettingsShellStoreLike {
  create?(): {
    readonly actions?: {
      openSection?(sectionId: string): void
      open?(): void
    }
  }
}

export interface PrivacyMaskClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly remote?: RemoteServiceLike
  readonly sidebarRightTabs?: SidebarRightTabsLike
  readonly sidebarRight?: SidebarRightControllerLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly inject?: (deps: readonly string[], callback: (scoped: PrivacyMaskClientContext) => unknown) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

function safeGetService<T>(ctx: PrivacyMaskClientContext, serviceName: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch { /* ignore */ }
  // Bare stub contexts in unit tests without Cordis Proxy
  if (!ctx.reflect && typeof ctx.get !== 'function') {
    try {
      return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined
    } catch { /* ignore */ }
  }
  return undefined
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
  } catch { /* ignore */ }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return resolveLocale(navigator.language)
  }
  return 'zh'
}

export function openPrivacyMaskSettings(ctx: PrivacyMaskClientContext): boolean {
  try {
    const entries = ctx.slots?.entriesOfSlot?.('sidebar.settings') ?? ctx.slots?.entries?.('sidebar.settings') ?? []
    for (const entry of entries) {
      const store =
        (entry as { options?: { store?: SettingsShellStoreLike } }).options?.store ??
        (entry as { store?: SettingsShellStoreLike }).store
      const inst = typeof store?.create === 'function' ? store.create() : undefined
      if (typeof inst?.actions?.openSection === 'function') {
        inst.actions.openSection(SETTINGS_SECTION_ID)
        return true
      }
      if (typeof inst?.actions?.open === 'function') {
        inst.actions.open()
        return true
      }
    }
  } catch { /* fallback below */ }
  if (typeof document !== 'undefined') {
    const trigger = document.querySelector<HTMLElement>(
      '[data-settings-trigger], button[aria-label*="Settings"], button[aria-label*="设置"]',
    )
    if (trigger) {
      trigger.click()
      return true
    }
  }
  return false
}

export function apply(ctx: PrivacyMaskClientContext): () => void {
  const disposers: Array<() => void> = []
  const addDisposer = (fn: unknown): void => {
    if (typeof fn === 'function') disposers.push(fn as () => void)
  }

  addDisposer(ensurePrivacyMaskStylesInjected())

  // Register bilingual locale bundles
  if (ctx.locale && typeof ctx.locale.register === 'function') {
    if (ctx.locale.register.length >= 3) {
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...PRIVACY_MASK_MESSAGES.zh }))
      addDisposer(ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...PRIVACY_MASK_MESSAGES.en }))
    } else {
      addDisposer(
        ctx.locale.register(LOCALE_NAMESPACE, {
          zh: { ...PRIVACY_MASK_MESSAGES.zh },
          en: { ...PRIVACY_MASK_MESSAGES.en },
        }),
      )
    }
  }

  const hub: PrivacyMaskSyncHub = createPrivacyMaskSyncHub()
  const readLocale = (): SupportedLocale => detectActiveLocale(ctx.locale)
  const subscribeLocale = (listener: () => void): (() => void) => {
    if (typeof ctx.locale?.subscribe === 'function') {
      return ctx.locale.subscribe(listener)
    }
    return () => {}
  }

  let sidebarRightRef: SidebarRightControllerLike | undefined = safeGetService<SidebarRightControllerLike>(
    ctx,
    'sidebarRight',
  )
  const openAudit = (): void => {
    const sr = sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    sr?.openTab?.(AUDIT_TAB_KIND)
  }
  const openSettings = (): void => {
    openPrivacyMaskSettings(ctx)
  }

  // Subscribe to backend push notifications when remote service is mounted
  const remoteSvc = safeGetService<RemoteServiceLike>(ctx, 'remote')
  if (remoteSvc && typeof remoteSvc.$on === 'function') {
    addDisposer(
      remoteSvc.$on(PRIVACY_MASK_CHANGED_EVENT, (payload) => {
        hub.notify({ kind: 'all', sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined })
      }),
    )
  }

  // 1. Settings › Privacy Mask section & icon (`order: 215`)
  const SettingsSection = createPrivacyMaskSettingsSection({
    getReact,
    readLocale,
    subscribeLocale,
    hub,
    onOpenAudit: openAudit,
  })
  const SectionIcon = createPrivacyMaskSectionIcon(getReact)

  addDisposer(
    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        {
          name: 'settings.section',
          id: SETTINGS_SECTION_ID,
          order: SETTINGS_SECTION_ORDER,
          label: () => t(readLocale(), 'section.title'),
        },
        SettingsSection,
      ),
    ),
  )

  addDisposer(
    ctx.slots.inject('settings.section.icon', () =>
      ctx.slots.register(
        {
          name: 'settings.section.icon',
          id: SETTINGS_SECTION_ID,
        },
        SectionIcon,
      ),
    ),
  )

  // 2. Composer left Shield Pill (`conversation.input.left`, `order: 55`)
  addDisposer(
    ctx.slots.inject(COMPOSER_LEFT_SLOT, () =>
      ctx.slots.register(
        {
          name: COMPOSER_LEFT_SLOT,
          id: COMPOSER_PILL_SLOT_ID,
          order: COMPOSER_PILL_ORDER,
          inject: (sessionId: string | undefined) => ({
            sessionId,
            getReact,
            getReactDom,
            readLocale,
            subscribeLocale,
            hub,
            onOpenAudit: openAudit,
            onOpenSettings: openSettings,
          }),
        },
        PrivacyMaskComposerPill,
      ),
    ),
  )

  // 3. Right Sidebar Mask Audit Tab (`sidebarRightTabs` + `sidebar.right.pane.tab`)
  const AuditPane = createPrivacyAuditPane({ getReact, readLocale, subscribeLocale, hub })
  const AuditPaneTitle = createPrivacyAuditPaneTitle({ getReact, readLocale, subscribeLocale, hub })

  const mountRightbarTab = (
    tabsReg: SidebarRightTabsLike | undefined,
    rightCtrl: SidebarRightControllerLike | undefined,
    registerSlots: SlotRegistryLike,
  ): (() => void) => {
    const tabDisposers: Array<() => void> = []
    sidebarRightRef = rightCtrl ?? sidebarRightRef

    if (tabsReg && typeof tabsReg.register === 'function') {
      try {
        const already = typeof tabsReg.get === 'function' ? tabsReg.get(AUDIT_TAB_KIND) : undefined
        if (!already) {
          const offType = tabsReg.register({
            id: AUDIT_TAB_ID,
            kind: AUDIT_TAB_KIND,
            priority: 'extension',
            title: () => t(readLocale(), 'audit.tabTitle'),
            guide: [
              {
                id: AUDIT_TAB_ID,
                order: 45,
                title: () => t(readLocale(), 'audit.tabTitle'),
                description: () => t(readLocale(), 'audit.tabDesc'),
                icon: (iconProps: { readonly size?: number }) =>
                  AuditIcon(getReact(), typeof iconProps?.size === 'number' ? iconProps.size : 18),
              },
            ],
          })
          if (typeof offType === 'function') tabDisposers.push(offType)
        }
      } catch { /* ignore duplicate registration */ }
    }

    const dBody = registerSlots.inject(RIGHTBAR_TAB_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_SLOT,
          key: AUDIT_TAB_ID,
          locale: LOCALE_NAMESPACE,
        },
        AuditPane,
      ),
    )
    if (typeof dBody === 'function') tabDisposers.push(dBody as () => void)

    const dTitle = registerSlots.inject(RIGHTBAR_TAB_TITLE_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_TITLE_SLOT,
          key: AUDIT_TAB_ID,
          locale: LOCALE_NAMESPACE,
        },
        AuditPaneTitle,
      ),
    )
    if (typeof dTitle === 'function') tabDisposers.push(dTitle as () => void)

    return () => {
      if (sidebarRightRef === rightCtrl) sidebarRightRef = undefined
      for (const d of tabDisposers.reverse()) {
        try { d() } catch { /* ignore */ }
      }
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scoped) => {
      const tabsReg = safeGetService<SidebarRightTabsLike>(scoped, 'sidebarRightTabs')
      const rightCtrl = safeGetService<SidebarRightControllerLike>(scoped, 'sidebarRight')
      return mountRightbarTab(tabsReg, rightCtrl, scoped.slots ?? ctx.slots)
    })
  } else {
    const tabsReg = safeGetService<SidebarRightTabsLike>(ctx, 'sidebarRightTabs')
    const rightCtrl = safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    if (tabsReg || rightCtrl) {
      addDisposer(mountRightbarTab(tabsReg, rightCtrl, ctx.slots))
    }
  }

  const disposeAll = (): void => {
    for (const d of disposers.reverse()) {
      try { d() } catch { /* ignore */ }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'dsh-sora-privacy-mask: client cleanup')
  }
  return disposeAll
}

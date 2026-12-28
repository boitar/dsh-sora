/**
 * Composer left-side Shield Pill (`conversation.input.left`, `order: 55`)
 * positioned adjacent to `session-grants` (`order: 50`) with 6px breathing gap.
 *
 * Floating layers (onboarding bubble, hover quick-glance card, click control
 * popover) are rendered via `createPortal(..., document.body)` with real-time
 * `position: fixed` viewport-clamped coordinates derived from
 * `triggerRef.current.getBoundingClientRect()` (+ `ResizeObserver`, `resize`,
 * `scroll`, and `requestAnimationFrame` guard against pre-layout `rect.width === 0`),
 * guaranteeing zero clipping by composer `overflow: hidden` ancestors and pixel-accurate
 * alignment above the shield trigger.
 *
 * @module @dsh-sora/dsh-privacy-mask/client/composer-pill
 */

import {
  CURRENT_ONBOARD_VERSION,
  type AuditSummaryData,
  type PrivacyMaskSyncHub,
  type SessionOverrideMode,
} from './api.ts'
import { AuditIcon, CloseIcon, ShieldCheckIcon, ShieldIcon, ShieldOffIcon, SlidersIcon } from './icons.ts'
import { t, type PrivacyMaskLocaleKey, type SupportedLocale } from './locales.ts'
import type { ReactHooksLike } from './settings-section.ts'

export interface ReactDomPortalLike {
  createPortal?(children: unknown, container: Element): unknown
}

export type AnchorPlacement = 'top' | 'bottom'

export interface AnchorGeometry {
  readonly placement: AnchorPlacement
  readonly left: number
  readonly top?: number
  readonly bottom?: number
  readonly width: number
  readonly arrowOffset: number
}

export interface AnchorBoxOptions {
  /**
   * When true (used by the first-run onboarding bubble), flip below the anchor
   * whenever sufficient vertical room exists underneath (e.g. centered Hero
   * welcome screen) so the bubble never obscures the composer input or hero title.
   */
  readonly preferBelow?: boolean
  readonly estimatedHeight?: number
}

const FLOATING_GAP_PX = 10
const VIEWPORT_MARGIN_PX = 12
const ONBOARD_WIDTH_PX = 296
const ONBOARD_ESTIMATED_HEIGHT_PX = 164
const POPOVER_WIDTH_PX = 320
const GLANCE_WIDTH_PX = 248

const TURBO_GUIDE_SELECTOR = '.dsh-ump-guide, [data-dsh-onboard-guide="true"]'
const TURBO_GUIDE_DISMISS_EVENT = 'dsh-sora:model-popover-guide-dismissed'
const MODAL_OPEN_SELECTOR = '[role="dialog"][aria-modal="true"], .dsw-modal-mask, .ds-modal-backdrop'

function isOtherOnboardGuideVisible(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const el = document.querySelector<HTMLElement>(TURBO_GUIDE_SELECTOR)
    if (!el) return false
    const style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
    return true
  } catch {
    return false
  }
}

function isBlockingModalOpen(): boolean {
  if (typeof document === 'undefined') return false
  try {
    return Boolean(document.querySelector(MODAL_OPEN_SELECTOR))
  } catch {
    return false
  }
}

export function computeAnchoredBox(
  rect: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
    readonly bottom?: number
  },
  viewport: { readonly width: number; readonly height: number },
  preferredWidth: number,
  options?: AnchorBoxOptions,
): AnchorGeometry | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null
  }
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    return null
  }
  const width = Math.min(preferredWidth, Math.max(180, viewport.width - VIEWPORT_MARGIN_PX * 2))
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewport.width - width - VIEWPORT_MARGIN_PX)
  const left = Math.round(Math.max(VIEWPORT_MARGIN_PX, Math.min(rect.left, maxLeft)))
  const shieldCenterX = rect.left + rect.width / 2
  const arrowOffset = Math.round(Math.max(16, Math.min(width - 16, shieldCenterX - left)))

  const rectBottom =
    typeof rect.bottom === 'number' && Number.isFinite(rect.bottom)
      ? rect.bottom
      : rect.top + rect.height
  const spaceBelow = viewport.height - rectBottom
  const spaceAbove = rect.top
  const minBelowRoom = (options?.estimatedHeight ?? ONBOARD_ESTIMATED_HEIGHT_PX) + 16

  if (options?.preferBelow === true && (spaceBelow >= minBelowRoom || (spaceBelow > spaceAbove && spaceBelow >= 120))) {
    const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewport.height - VIEWPORT_MARGIN_PX - 40)
    const top = Math.round(Math.max(VIEWPORT_MARGIN_PX, Math.min(rectBottom + FLOATING_GAP_PX, maxTop)))
    return { placement: 'bottom', left, top, width: Math.round(width), arrowOffset }
  }

  const bottom = Math.round(Math.max(VIEWPORT_MARGIN_PX, viewport.height - rect.top + FLOATING_GAP_PX))
  return { placement: 'top', left, bottom, width: Math.round(width), arrowOffset }
}

export interface ComposerPillProps {
  readonly sessionId?: string
  readonly getReact: () => ReactHooksLike
  readonly getReactDom?: () => ReactDomPortalLike | undefined
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: PrivacyMaskSyncHub
  readonly onOpenAudit: () => void
  readonly onOpenSettings: () => void
}

export function PrivacyMaskComposerPill(props: ComposerPillProps): unknown {
  const React = props.getReact()
  const h = React.createElement
  const { sessionId, hub } = props

  const [locale, setLocale] = React.useState<SupportedLocale>(() => props.readLocale())
  const [open, setOpen] = React.useState<boolean>(false)
  const [hovering, setHovering] = React.useState<boolean>(false)
  const [otherGuideActive, setOtherGuideActive] = React.useState<boolean>(() => isOtherOnboardGuideVisible())
  const [enabled, setEnabled] = React.useState<boolean>(false)
  const [onboardDismissed, setOnboardDismissed] = React.useState<string>(CURRENT_ONBOARD_VERSION)
  const [summary, setSummary] = React.useState<AuditSummaryData | null>(null)
  const [busy, setBusy] = React.useState<boolean>(false)
  const [triggerRect, setTriggerRect] = React.useState<{
    readonly left: number
    readonly top: number
    readonly bottom: number
    readonly width: number
    readonly height: number
    readonly vpWidth: number
    readonly vpHeight: number
  } | null>(null)

  const wrapRef = React.useRef<HTMLElement | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const popoverRef = React.useRef<HTMLElement | null>(null)
  const prevSessionIdRef = React.useRef<string | undefined>(sessionId)
  const mountedRef = React.useRef<boolean>(true)
  const tr = (key: PrivacyMaskLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
    t(locale, key, params)

  const loadState = React.useCallback(async () => {
    const res = await hub.loadSummary(7, sessionId)
    if (!mountedRef.current || !res.ok) return
    setEnabled(res.enabled)
    setOnboardDismissed(res.onboardDismissedVersion)
    setSummary(res.summary)
  }, [hub, sessionId])

  React.useEffect(() => {
    mountedRef.current = true
    void loadState()
    const unsubLocale = props.subscribeLocale(() => {
      if (mountedRef.current) setLocale(props.readLocale())
    })
    const unsubHub = hub.subscribe(() => {
      if (mountedRef.current) void loadState()
    })

    // When transitioning from Hero (no sessionId) to a brand-new real sessionId,
    // schedule two short one-shot follow-up refreshes so first-turn mask/restore
    // counts appear immediately without showing a stale 0/0/0 flash.
    const prevSid = prevSessionIdRef.current
    prevSessionIdRef.current = sessionId
    const followUps: Array<ReturnType<typeof setTimeout>> = []
    if (sessionId && sessionId !== prevSid) {
      followUps.push(
        setTimeout(() => {
          if (mountedRef.current) void loadState()
        }, 600),
      )
      followUps.push(
        setTimeout(() => {
          if (mountedRef.current) void loadState()
        }, 2000),
      )
    }

    return () => {
      mountedRef.current = false
      for (const timer of followUps) clearTimeout(timer)
      unsubLocale()
      unsubHub()
    }
  }, [loadState, hub, sessionId])

  // Defer privacy-mask onboarding bubble whenever turbo-mode's first-run guide
  // is currently visible so the two coachmarks never overlap horizontally.
  const wantsOnboard = onboardDismissed !== CURRENT_ONBOARD_VERSION && !open
  React.useEffect(() => {
    if (!wantsOnboard || typeof document === 'undefined') {
      setOtherGuideActive(false)
      return
    }
    let delayTimer: ReturnType<typeof setTimeout> | null = null
    const recheck = (): void => {
      if (!mountedRef.current) return
      const visible = isOtherOnboardGuideVisible()
      if (visible) {
        if (delayTimer !== null) {
          clearTimeout(delayTimer)
          delayTimer = null
        }
        setOtherGuideActive(true)
      } else {
        if (delayTimer !== null) clearTimeout(delayTimer)
        delayTimer = setTimeout(() => {
          if (mountedRef.current) setOtherGuideActive(isOtherOnboardGuideVisible())
        }, 200)
      }
    }
    // Check immediately and once after next frame in case turbo-mode mounts right after us
    setOtherGuideActive(isOtherOnboardGuideVisible())
    const mountCheck = setTimeout(recheck, 120)

    const onTurboDismiss = (): void => recheck()
    window.addEventListener(TURBO_GUIDE_DISMISS_EVENT, onTurboDismiss)

    let mo: MutationObserver | null = null
    if (typeof MutationObserver === 'function' && document.body) {
      mo = new MutationObserver(() => recheck())
      mo.observe(document.body, { childList: true, subtree: true })
    }
    return () => {
      clearTimeout(mountCheck)
      if (delayTimer !== null) clearTimeout(delayTimer)
      window.removeEventListener(TURBO_GUIDE_DISMISS_EVENT, onTurboDismiss)
      if (mo) mo.disconnect()
    }
  }, [wantsOnboard])

  // Guarantee hover quick-glance card NEVER lingers when clicking anywhere,
  // opening modals/popovers, pressing Escape/shortcuts, or losing window focus.
  React.useEffect(() => {
    if (!hovering || typeof window === 'undefined' || typeof document === 'undefined') return
    const clearHover = (): void => {
      if (mountedRef.current) setHovering(false)
    }
    window.addEventListener('blur', clearHover)
    document.addEventListener('visibilitychange', clearHover)
    document.addEventListener('pointerdown', clearHover, true)
    document.addEventListener('mousedown', clearHover, true)
    document.addEventListener('keydown', clearHover, true)
    return () => {
      window.removeEventListener('blur', clearHover)
      document.removeEventListener('visibilitychange', clearHover)
      document.removeEventListener('pointerdown', clearHover, true)
      document.removeEventListener('mousedown', clearHover, true)
      document.removeEventListener('keydown', clearHover, true)
    }
  }, [hovering])

  const override: SessionOverrideMode = summary?.session?.override ?? 'inherit'
  const effectiveActive = override === 'on' ? true : override === 'off' ? false : enabled
  const sessionMasked = summary?.session?.maskedCount ?? 0
  const sessionPutBack = summary?.session?.putBackCount ?? 0
  const sessionWarn = summary?.session?.warnCount ?? 0
  const sessionBlocked = summary?.session?.blockedCount ?? 0
  const alertTotal = sessionWarn + sessionBlocked

  const showOnboard = wantsOnboard && !otherGuideActive && !isBlockingModalOpen()
  const showGlance = hovering && !open && !showOnboard && !isBlockingModalOpen()
  const anyFloatingVisible = showOnboard || showGlance || open

  // Measure trigger button rect live whenever any floating surface is active.
  // Defends against initial layout frame where `rect.width === 0` via rAF + ResizeObserver.
  React.useEffect(() => {
    if (!anyFloatingVisible || typeof window === 'undefined') {
      return
    }
    let rafId = 0
    let settleRafId = 0
    let attempts = 0

    const measure = (): void => {
      if (!mountedRef.current) return
      const el = triggerRef.current
      if (!el || typeof el.getBoundingClientRect !== 'function') return
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) {
        setTriggerRect(null)
        if (attempts < 20) {
          attempts += 1
          rafId = window.requestAnimationFrame(measure)
        }
        return
      }
      const vpWidth = window.innerWidth
      const vpHeight = window.innerHeight
      setTriggerRect((prev) => {
        if (
          prev &&
          Math.abs(prev.left - r.left) < 0.5 &&
          Math.abs(prev.top - r.top) < 0.5 &&
          Math.abs(prev.bottom - r.bottom) < 0.5 &&
          Math.abs(prev.width - r.width) < 0.5 &&
          Math.abs(prev.height - r.height) < 0.5 &&
          prev.vpWidth === vpWidth &&
          prev.vpHeight === vpHeight
        ) {
          return prev
        }
        return {
          left: r.left,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          vpWidth,
          vpHeight,
        }
      })
    }

    const scheduleMeasure = (): void => {
      if (rafId) window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(measure)
    }

    measure()
    // Re-measure one frame later after adjacent composer pills finish hydrating
    settleRafId = window.requestAnimationFrame(() => {
      settleRafId = window.requestAnimationFrame(measure)
    })

    window.addEventListener('resize', scheduleMeasure)
    window.addEventListener('scroll', scheduleMeasure, true)

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(scheduleMeasure)
      if (triggerRef.current) ro.observe(triggerRef.current)
      if (wrapRef.current?.parentElement) ro.observe(wrapRef.current.parentElement)
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      if (settleRafId) window.cancelAnimationFrame(settleRafId)
      window.removeEventListener('resize', scheduleMeasure)
      window.removeEventListener('scroll', scheduleMeasure, true)
      if (ro) ro.disconnect()
    }
  }, [anyFloatingVisible, sessionId, enabled, sessionMasked])

  // Escape & outside-click dismissal for portaled popover
  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus?.()
      }
    }
    const onPointerDown = (e: MouseEvent): void => {
      const target = e.target
      if (!(target instanceof Node)) return
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  const stateAttr = override === 'off' ? 'paused' : effectiveActive ? 'active' : 'off'
  const dotTone =
    sessionBlocked > 0
      ? 'block'
      : sessionWarn > 0
        ? 'warn'
        : effectiveActive
          ? 'active'
          : 'muted'

  const pillLabel =
    override === 'off'
      ? tr('pill.labelPaused')
      : effectiveActive
        ? tr('pill.labelOn')
        : tr('pill.labelOff')

  const glanceTitle =
    override === 'on'
      ? tr('pill.glanceForced')
      : override === 'off'
        ? tr('pill.glancePaused')
        : enabled
          ? tr('pill.glanceOn')
          : tr('pill.glanceOff')

  const handleDismissOnboard = async (): Promise<void> => {
    setBusy(true)
    setOnboardDismissed(CURRENT_ONBOARD_VERSION)
    await hub.dismissOnboard(CURRENT_ONBOARD_VERSION)
    if (mountedRef.current) setBusy(false)
  }

  const handleEnableFromOnboard = async (): Promise<void> => {
    setBusy(true)
    setOnboardDismissed(CURRENT_ONBOARD_VERSION)
    await hub.loadConfig()
    await hub.saveConfig({ enabled: true, onboardDismissedVersion: CURRENT_ONBOARD_VERSION })
    if (mountedRef.current) {
      setEnabled(true)
      setBusy(false)
    }
  }

  const handleOverrideChange = async (mode: SessionOverrideMode): Promise<void> => {
    if (!sessionId) return
    setBusy(true)
    await hub.setSessionOverride(sessionId, mode)
    await loadState()
    if (mountedRef.current) setBusy(false)
  }

  const portalToBody = (node: unknown): unknown => {
    const reactDom = props.getReactDom?.()
    if (reactDom?.createPortal && typeof document !== 'undefined' && document.body) {
      return reactDom.createPortal(node, document.body)
    }
    return node
  }

  const viewport =
    typeof window !== 'undefined'
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1280, height: 800 }

  const onboardBox =
    showOnboard && triggerRect
      ? computeAnchoredBox(triggerRect, viewport, ONBOARD_WIDTH_PX, {
          preferBelow: true,
          estimatedHeight: ONBOARD_ESTIMATED_HEIGHT_PX,
        })
      : null
  const glanceBox = showGlance && triggerRect ? computeAnchoredBox(triggerRect, viewport, GLANCE_WIDTH_PX) : null
  const popoverBox = open && triggerRect ? computeAnchoredBox(triggerRect, viewport, POPOVER_WIDTH_PX) : null

  return h(
    'div',
    {
      className: 'dsh-pm-wrap',
      ref: (el: HTMLElement | null) => { wrapRef.current = el },
      onMouseEnter: () => {
        if (!open && !isBlockingModalOpen()) {
          setHovering(true)
          void loadState()
        }
      },
      onMouseLeave: () => setHovering(false),
      onPointerLeave: () => setHovering(false),
      onBlur: () => setHovering(false),
    },
    h(
      'button',
      {
        type: 'button',
        ref: (el: HTMLButtonElement | null) => { triggerRef.current = el },
        className: 'dsh-pm-pill',
        'aria-label': tr('pill.aria'),
        'aria-expanded': open,
        'data-privacy-mask-pill': 'true',
        'data-state': stateAttr,
        'data-has-hits': sessionMasked > 0 ? 'true' : 'false',
        onClick: () => {
          setHovering(false)
          setOpen((v) => {
            const next = !v
            if (next) void loadState()
            return next
          })
        },
      },
      effectiveActive
        ? ShieldCheckIcon(React, 15)
        : override === 'off'
          ? ShieldOffIcon(React, 15)
          : ShieldIcon(React, 15),
      h('span', null, pillLabel),
      sessionMasked > 0
        ? h('span', { className: 'dsh-pm-pill-count' }, tr('pill.count', { count: sessionMasked }))
        : null,
      h('span', { className: 'dsh-pm-pill-dot', 'data-tone': dotTone }),
    ),

    // One-time post-update onboarding bubble (portaled to body; auto-flips below trigger on centered Hero screen)
    onboardBox
      ? portalToBody(
          h(
            'div',
            {
              className: 'dsh-pm-onboard',
              role: 'dialog',
              'data-pm-onboard-bubble': 'true',
              'data-placement': onboardBox.placement,
              style: {
                position: 'fixed',
                left: `${onboardBox.left}px`,
                ...(onboardBox.placement === 'bottom'
                  ? { top: `${onboardBox.top}px` }
                  : { bottom: `${onboardBox.bottom}px` }),
                width: `${onboardBox.width}px`,
              },
            },
            h(
              'div',
              { className: 'dsh-pm-onboard-head' },
              ShieldCheckIcon(React, 16),
              h('span', null, enabled ? tr('onboard.onTitle') : tr('onboard.offTitle')),
            ),
            h(
              'div',
              { className: 'dsh-pm-onboard-desc' },
              enabled ? tr('onboard.onDesc') : tr('onboard.offDesc'),
            ),
            h(
              'div',
              { className: 'dsh-pm-onboard-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-sm',
                  disabled: busy,
                  'data-pm-onboard-dismiss': 'true',
                  onClick: () => { void handleDismissOnboard() },
                },
                enabled ? tr('onboard.onGotIt') : tr('onboard.offLater'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-primary dsh-pm-btn-sm',
                  disabled: busy,
                  'data-pm-onboard-primary': 'true',
                  onClick: () => {
                    setHovering(false)
                    if (enabled) {
                      void handleDismissOnboard()
                      props.onOpenSettings()
                    } else {
                      void handleEnableFromOnboard()
                    }
                  },
                },
                enabled ? tr('onboard.onAdjust') : tr('onboard.offEnable'),
              ),
            ),
            h('span', {
              className: 'dsh-pm-onboard-arrow',
              'data-pm-onboard-arrow': 'true',
              'aria-hidden': 'true',
              style: { left: `${onboardBox.arrowOffset}px` },
            }),
          ),
        )
      : null,

    // Hover quick-glance card (portaled to body, fixed above shield pill)
    glanceBox
      ? portalToBody(
          h(
            'div',
            {
              className: 'dsh-pm-glance',
              'data-pm-glance': 'true',
              style: {
                position: 'fixed',
                left: `${glanceBox.left}px`,
                bottom: `${glanceBox.bottom}px`,
                width: `${glanceBox.width}px`,
              },
            },
            h('div', { className: 'dsh-pm-glance-title' }, glanceTitle),
            h(
              'div',
              { className: 'dsh-pm-glance-sub' },
              tr('pill.glanceStats', { masked: sessionMasked, putBack: sessionPutBack }),
            ),
          ),
        )
      : null,

    // Click control popover (portaled to body, fixed above shield pill with 10px gap)
    popoverBox
      ? portalToBody(
          h(
            'div',
            {
              ref: (el: HTMLElement | null) => { popoverRef.current = el },
              className: 'dsh-pm-popover',
              role: 'dialog',
              'data-pm-popover': 'true',
              style: {
                position: 'fixed',
                left: `${popoverBox.left}px`,
                bottom: `${popoverBox.bottom}px`,
                width: `${popoverBox.width}px`,
              },
            },
            h(
              'div',
              { className: 'dsh-pm-pop-head' },
              h(
                'div',
                { className: 'dsh-pm-pop-title' },
                ShieldCheckIcon(React, 15),
                h('span', null, tr('pill.popoverTitle')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-icon-btn',
                  'aria-label': tr('pill.popoverClose'),
                  onClick: () => setOpen(false),
                },
                CloseIcon(React, 14),
              ),
            ),
            h(
              'div',
              { className: 'dsh-pm-pop-body' },
              h(
                'div',
                null,
                h('div', { className: 'dsh-pm-pop-label' }, tr('pill.overrideLabel')),
                h(
                  'div',
                  { className: 'dsh-pm-seg' },
                  ...(['inherit', 'on', 'off'] as const).map((mode) =>
                    h(
                      'button',
                      {
                        key: mode,
                        type: 'button',
                        className: 'dsh-pm-seg-btn',
                        'data-active': override === mode ? 'true' : 'false',
                        'data-pm-override': mode,
                        disabled: busy || !sessionId,
                        onClick: () => { void handleOverrideChange(mode) },
                      },
                      mode === 'inherit'
                        ? tr('pill.overrideInherit')
                        : mode === 'on'
                          ? tr('pill.overrideOn')
                          : tr('pill.overrideOff'),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dsh-pm-stats-grid' },
                h(
                  'div',
                  { className: 'dsh-pm-stat-card' },
                  h('span', { className: 'dsh-pm-stat-val' }, String(sessionMasked)),
                  h('span', { className: 'dsh-pm-stat-lbl' }, tr('pill.statMasked')),
                ),
                h(
                  'div',
                  { className: 'dsh-pm-stat-card' },
                  h('span', { className: 'dsh-pm-stat-val' }, String(sessionPutBack)),
                  h('span', { className: 'dsh-pm-stat-lbl' }, tr('pill.statPutBack')),
                ),
                h(
                  'div',
                  { className: 'dsh-pm-stat-card' },
                  h('span', { className: 'dsh-pm-stat-val' }, String(alertTotal)),
                  h('span', { className: 'dsh-pm-stat-lbl' }, tr('pill.statAlert')),
                ),
              ),
            ),
            h(
              'div',
              { className: 'dsh-pm-pop-links' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-sm',
                  style: { flex: '1' },
                  'data-pm-popover-audit': 'true',
                  onClick: () => {
                    setHovering(false)
                    setOpen(false)
                    props.onOpenAudit()
                  },
                },
                AuditIcon(React, 13),
                tr('pill.linkAudit'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-sm',
                  style: { flex: '1' },
                  'data-pm-popover-settings': 'true',
                  onClick: () => {
                    setHovering(false)
                    setOpen(false)
                    props.onOpenSettings()
                  },
                },
                SlidersIcon(React, 13),
                tr('pill.linkSettings'),
              ),
            ),
          ),
        )
      : null,
  )
}

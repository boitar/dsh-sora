/**
 * Composer left-side Shield Pill (`conversation.input.left`, `order: 55`)
 * positioned directly adjacent to `session-grants` (`order: 50`).
 *
 * Features:
 * - Linear shield SVG + session hit count / warn-or-block indicator dot
 * - One-time post-update onboarding bubble (`onboardDismissedVersion !== 'v1'`),
 *   adapting copy to whether masking is currently off or enabled by default
 * - Hover quick-glance card (native light white / dark deep gray surface)
 * - Click control popover: per-session override (`inherit`/`on`/`off`),
 *   3-cell live stats, and shortcuts to Mask Audit & Privacy Mask Settings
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

export interface ComposerPillProps {
  readonly sessionId?: string
  readonly getReact: () => ReactHooksLike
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
  const [enabled, setEnabled] = React.useState<boolean>(false)
  const [onboardDismissed, setOnboardDismissed] = React.useState<string>(CURRENT_ONBOARD_VERSION)
  const [summary, setSummary] = React.useState<AuditSummaryData | null>(null)
  const [busy, setBusy] = React.useState<boolean>(false)

  const wrapRef = React.useRef<HTMLElement | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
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
    return () => {
      mountedRef.current = false
      unsubLocale()
      unsubHub()
    }
  }, [loadState, hub])

  // Escape & outside-click dismissal for popover
  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus?.()
      }
    }
    const onPointerDown = (e: MouseEvent): void => {
      const root = wrapRef.current
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  const override: SessionOverrideMode = summary?.session?.override ?? 'inherit'
  const effectiveActive = override === 'on' ? true : override === 'off' ? false : enabled
  const sessionMasked = summary?.session?.maskedCount ?? 0
  const sessionPutBack = summary?.session?.putBackCount ?? 0
  const sessionWarn = summary?.session?.warnCount ?? 0
  const sessionBlocked = summary?.session?.blockedCount ?? 0
  const alertTotal = sessionWarn + sessionBlocked

  const showOnboard = onboardDismissed !== CURRENT_ONBOARD_VERSION && !open
  const showGlance = hovering && !open && !showOnboard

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

  return h(
    'div',
    {
      className: 'dsh-pm-wrap',
      ref: (el: HTMLElement | null) => { wrapRef.current = el },
      onMouseEnter: () => setHovering(true),
      onMouseLeave: () => setHovering(false),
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
        onClick: () => setOpen((v) => !v),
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

    // One-time post-update onboarding bubble
    showOnboard
      ? h(
          'div',
          { className: 'dsh-pm-onboard', role: 'dialog', 'data-pm-onboard-bubble': 'true' },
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
        )
      : null,

    // Hover quick-glance card
    showGlance
      ? h(
          'div',
          { className: 'dsh-pm-glance', 'data-pm-glance': 'true' },
          h('div', { className: 'dsh-pm-glance-title' }, glanceTitle),
          h(
            'div',
            { className: 'dsh-pm-glance-sub' },
            tr('pill.glanceStats', { masked: sessionMasked, putBack: sessionPutBack }),
          ),
        )
      : null,

    // Click control popover
    open
      ? h(
          'div',
          { className: 'dsh-pm-popover', role: 'dialog', 'data-pm-popover': 'true' },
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
                  setOpen(false)
                  props.onOpenSettings()
                },
              },
              SlidersIcon(React, 13),
              tr('pill.linkSettings'),
            ),
          ),
        )
      : null,
  )
}

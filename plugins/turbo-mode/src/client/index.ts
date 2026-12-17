/**
 * Native Settings section client plugin for `@dsh-sora/dsh-turbo-mode`.
 *
 * Strict isolation guarantees:
 * - Uses ONLY `ctx.configForms.get('dsh-sora-turbo-mode')`,
 *   `ctx.slots.inject('settings.section', ...)` (`id: 'dsh-sora-turbo-mode'`, `order: 230`),
 *   `ctx.slots.inject('settings.section.icon', ...)`, and pure `React.createElement`.
 * - ZERO global DOM manipulation, ZERO `MutationObserver`, ZERO injected `<style>` tags,
 *   and ZERO modifications to other plugins' styles.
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

export { TURBO_MODE_MESSAGES, resolveLocale, t } from './locales.ts'
export type { SupportedLocale, TurboModeLocaleKey } from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale', 'configForms'] as const
export const LOCALE_NAMESPACE = 'dshSoraTurboMode'
export const CONFIG_NAMESPACE = 'dsh-sora-turbo-mode'
export const SETTINGS_SECTION_ID = 'dsh-sora-turbo-mode'
export const SETTINGS_SECTION_ORDER = 230
export const API_STATUS_URL = './api/dsh-sora/turbo-mode/status'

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

interface HelperStatusResponse {
  readonly ok?: boolean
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

const STYLES = {
  wrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    color: 'var(--dsw-alias-label-primary, #18181b)',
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
    fontSize: '12.5px',
    color: 'var(--dsw-alias-label-secondary, #71717a)',
  },
  card: {
    borderRadius: '12px',
    border: '1px solid var(--dsh-border, rgba(128,128,128,0.22))',
    background: 'var(--dsw-alias-bg-layer-1, transparent)',
    padding: '13px 14px',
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
    padding: '2px 9px',
    borderRadius: '999px',
    fontSize: '11.5px',
    fontWeight: 600,
    background: 'rgba(22, 163, 74, 0.14)',
    color: '#16a34a',
  },
  badgeFallback: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '2px 9px',
    borderRadius: '999px',
    fontSize: '11.5px',
    fontWeight: 600,
    background: 'rgba(234, 179, 8, 0.16)',
    color: '#ca8a04',
  },
  statusGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
    gap: '8px',
    fontSize: '12px',
  },
  statCell: {
    padding: '7px 9px',
    borderRadius: '8px',
    border: '1px solid var(--dsh-border, rgba(128,128,128,0.16))',
    background: 'var(--dsw-alias-bg-base, transparent)',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  statLabel: {
    fontSize: '11px',
    color: 'var(--dsw-alias-label-secondary, #71717a)',
  },
  statVal: {
    fontSize: '12.5px',
    fontWeight: 550,
    fontVariantNumeric: 'tabular-nums',
  },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '16px',
    padding: '12px 0',
    borderBottom: '1px solid var(--dsh-border, rgba(128,128,128,0.16))',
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
    gap: '4px',
  },
  rowTitle: {
    fontSize: '13.5px',
    fontWeight: 550,
  },
  rowDesc: {
    fontSize: '12px',
    lineHeight: '18px',
    color: 'var(--dsw-alias-label-secondary, #71717a)',
  },
  warningBox: {
    marginTop: '6px',
    padding: '8px 10px',
    borderRadius: '8px',
    fontSize: '11.5px',
    lineHeight: '17px',
    background: 'rgba(220, 38, 38, 0.10)',
    border: '1px solid rgba(220, 38, 38, 0.28)',
    color: 'var(--dsw-alias-label-primary, #18181b)',
  },
  seg: {
    display: 'inline-flex',
    borderRadius: '8px',
    padding: '2px',
    border: '1px solid var(--dsh-border, rgba(128,128,128,0.24))',
    background: 'var(--dsw-alias-bg-base, transparent)',
    flexShrink: 0,
  },
  segBtn: {
    appearance: 'none',
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary, #71717a)',
    fontSize: '12px',
    padding: '4px 10px',
    borderRadius: '6px',
    cursor: 'pointer',
  },
  segBtnActive: {
    appearance: 'none',
    border: 0,
    background: 'var(--dsh-accent, #2b5ce6)',
    color: 'var(--dsh-accent-fg, #ffffff)',
    fontSize: '12px',
    fontWeight: 600,
    padding: '4px 10px',
    borderRadius: '6px',
    cursor: 'pointer',
  },
  btn: {
    appearance: 'none',
    height: '28px',
    padding: '0 10px',
    borderRadius: '7px',
    border: '1px solid var(--dsh-border, rgba(128,128,128,0.28))',
    background: 'var(--dsw-alias-bg-base, transparent)',
    color: 'inherit',
    fontSize: '12px',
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
    height: '28px',
    padding: '0 8px',
    borderRadius: '6px',
    border: '1px solid var(--dsh-border, rgba(128,128,128,0.28))',
    background: 'var(--dsw-alias-bg-base, transparent)',
    color: 'inherit',
    fontSize: '12px',
  },
  notice: {
    fontSize: '12px',
    color: 'var(--dsw-alias-label-secondary, #71717a)',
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

export function createTurboModeSettingsSection(
  ctx: TurboModeClientContext,
  form: ConfigFormLike<TurboModeSettingsValues>,
): () => unknown {
  return function TurboModeSettingsSection(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const tr = (k: TurboModeLocaleKey): string => t(locale, k)

    const [snap, setSnap] = React.useState<ConfigFormSnapshotLike<TurboModeSettingsValues>>(() => form.getSnapshot())
    const [saveNote, setSaveNote] = React.useState<string>('')
    const [cidrDraft, setCidrDraft] = React.useState<string>(() => form.getSnapshot().value?.webAllowedCidrs ?? '')
    const [helperState, setHelperState] = React.useState<{
      readonly loading: boolean
      readonly data: HelperStatusResponse['helper'] | null
      readonly error: string | null
    }>({ loading: true, data: null, error: null })

    React.useEffect(() => {
      const sync = (): void => {
        const next = form.getSnapshot()
        setSnap(next)
        if (typeof next.value?.webAllowedCidrs === 'string') {
          setCidrDraft(next.value.webAllowedCidrs)
        }
      }
      const unsub = form.subscribe(sync)
      sync()
      return unsub
    }, [])

    const refreshStatus = React.useCallback(() => {
      if (typeof fetch !== 'function') {
        setHelperState({ loading: false, data: null, error: null })
        return
      }
      setHelperState((prev) => ({ ...prev, loading: true, error: null }))
      void (async () => {
        try {
          const resp = await fetch(API_STATUS_URL, { credentials: 'same-origin' })
          if (!resp.ok) {
            setHelperState({ loading: false, data: null, error: `HTTP ${resp.status}` })
            return
          }
          const body = (await resp.json()) as HelperStatusResponse
          setHelperState({ loading: false, data: body.helper ?? null, error: null })
        } catch (err) {
          setHelperState({
            loading: false,
            data: null,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })()
    }, [])

    React.useEffect(() => {
      refreshStatus()
    }, [refreshStatus])

    const disabled = snap.status !== 'ready' || !snap.writable
    const values: Required<TurboModeSettingsValues> = {
      enabled: Boolean(snap.value?.enabled ?? false),
      maxParallel: typeof snap.value?.maxParallel === 'number' ? snap.value.maxParallel : 4,
      cacheMaxMb: typeof snap.value?.cacheMaxMb === 'number' ? snap.value.cacheMaxMb : 16,
      maxOutputBytes: typeof snap.value?.maxOutputBytes === 'number' ? snap.value.maxOutputBytes : 12288,
      allowDirectExec: Boolean(snap.value?.allowDirectExec ?? false),
      allowWebDigest: Boolean(snap.value?.allowWebDigest ?? false),
      webAllowedCidrs: typeof snap.value?.webAllowedCidrs === 'string' ? snap.value.webAllowedCidrs : '',
      guardReadonlyShell: Boolean(snap.value?.guardReadonlyShell ?? false),
    }

    const updateField = (field: keyof TurboModeSettingsValues, nextValue: unknown): void => {
      if (disabled) return
      setSaveNote(tr('form.saving'))
      void form
        .set(field, nextValue)
        .then((accepted) => {
          setSaveNote(accepted ? tr('form.saved') : tr('form.saveError'))
          if (accepted) refreshStatus()
        })
        .catch(() => {
          setSaveNote(tr('form.saveError'))
        })
    }

    const renderToggle = (field: keyof TurboModeSettingsValues, current: boolean): unknown =>
      React.createElement(
        'div',
        { style: STYLES.seg, role: 'group' },
        React.createElement(
          'button',
          {
            type: 'button',
            disabled,
            style: !current ? STYLES.segBtnActive : STYLES.segBtn,
            onClick: () => updateField(field, false),
          },
          tr('opt.off'),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            disabled,
            style: current ? STYLES.segBtnActive : STYLES.segBtn,
            onClick: () => updateField(field, true),
          },
          tr('opt.on'),
        ),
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
          renderToggle('enabled', values.enabled),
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
          renderToggle('allowDirectExec', values.allowDirectExec),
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
              React.createElement('div', { style: { fontSize: '12px', fontWeight: 550 } }, tr('field.webAllowedCidrs.title')),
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
          renderToggle('allowWebDigest', values.allowWebDigest),
        ),

        // 7. Read-only shell guidance toggle
        React.createElement(
          'div',
          { style: STYLES.rowLast },
          React.createElement(
            'div',
            { style: STYLES.rowText },
            React.createElement('div', { style: STYLES.rowTitle }, tr('field.guardReadonlyShell.title')),
            React.createElement('div', { style: STYLES.rowDesc }, tr('field.guardReadonlyShell.desc')),
          ),
          renderToggle('guardReadonlyShell', values.guardReadonlyShell),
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

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-turbo-mode:locales')
  } else {
    registerLocales()
  }

  const form = ctx.configForms.get<TurboModeSettingsValues>(CONFIG_NAMESPACE)
  const TurboSection = createTurboModeSettingsSection(ctx, form)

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
}

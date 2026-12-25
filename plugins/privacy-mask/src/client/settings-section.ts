/**
 * Settings › Privacy Mask section (`settings.section`, `order: 215`) and icon
 * (`settings.section.icon`) for `@dsh-sora/dsh-privacy-mask`.
 *
 * Includes:
 * - Top bar: 8-char policy fingerprint, Try-It jump button, Copy / Import JSON config
 * - Global switch (preserves all sub-options when disabled) + Audit shortcut
 * - Masking scope: Secrets switch, Personal & Engineering Env switch (core 4 +
 *   expand remaining 6 + engineering env 6 including Enterprise Ext Private IP)
 * - Custom sensitive words (default veiled via `-webkit-text-security: disc` +
 *   eye toggle + add/remove + batch import/export + case/whole-word toggles)
 * - Custom rules (Prefix / Regex select + save-time ReDoS validation error display)
 * - Per-category actions (`mask` / `warn` / `block` + expand remaining categories)
 * - Never-mask allowlist & Unmasked providers selector
 * - Live Try-It Sandbox (250ms debounce calling `POST /preview`, color-coded
 *   placeholder pills, and per-hit breakdown)
 *
 * @module @dsh-sora/dsh-privacy-mask/client/settings-section
 */

import {
  ACTION_EXTRA_KINDS,
  ACTION_PRIMARY_KINDS,
  CORE_PERSONAL_EXTRA,
  CORE_PERSONAL_PRIMARY,
  ENGINEERING_ENV_KINDS,
  renderHighlightedTokens,
  type ClientPrivacyMaskConfig,
  type CustomRuleMode,
  type MaskAction,
  type PreviewPayload,
  type PrivacyMaskSyncHub,
  type ProviderSummary,
} from './api.ts'
import {
  AuditIcon,
  CloseIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskIcon,
  ShieldCheckIcon,
  UploadIcon,
} from './icons.ts'
import { kindLabel, t, type PrivacyMaskLocaleKey, type SupportedLocale } from './locales.ts'

export interface ReactHooksLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useRef<T>(initial: T): { current: T }
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
}

export interface SettingsSectionDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: PrivacyMaskSyncHub
  readonly onOpenAudit: () => void
}

function buildPortableExportJson(cfg: ClientPrivacyMaskConfig): string {
  return JSON.stringify(
    {
      version: cfg.version,
      enabled: cfg.enabled,
      maskSecrets: cfg.maskSecrets,
      maskPersonal: cfg.maskPersonal,
      kinds: { ...cfg.kinds },
      words: [...cfg.words],
      wordsAnyCase: cfg.wordsAnyCase,
      wordsWhole: cfg.wordsWhole,
      rules: cfg.rules.map((r) => ({ kind: r.kind, mode: r.mode, pattern: r.pattern })),
      actions: { ...cfg.actions },
      allowList: [...cfg.allowList],
      allowHashes: (cfg.allowHashes ?? []).map((h) => (h.kind ? { hash: h.hash, preview: h.preview, kind: h.kind } : { hash: h.hash, preview: h.preview })),
      unmaskedProviders: [...cfg.unmaskedProviders],
    },
    null,
    2,
  )
}

export function createPrivacyMaskSectionIcon(getReact: () => ReactHooksLike): () => unknown {
  return function PrivacyMaskSectionIcon(): unknown {
    return ShieldCheckIcon(getReact(), 16)
  }
}

export function createPrivacyMaskSettingsSection(deps: SettingsSectionDeps): () => unknown {
  return function PrivacyMaskSettingsSection(): unknown {
    const React = deps.getReact()
    const h = React.createElement

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [config, setConfig] = React.useState<ClientPrivacyMaskConfig | null>(
      () => deps.hub.getConfigSnapshot()?.config ?? null,
    )
    const [fingerprint, setFingerprint] = React.useState<string>(
      () => deps.hub.getConfigSnapshot()?.fingerprint ?? '',
    )
    const [providers, setProviders] = React.useState<readonly ProviderSummary[]>(
      () => deps.hub.getConfigSnapshot()?.providers ?? [],
    )
    const [loading, setLoading] = React.useState<boolean>(() => !deps.hub.getConfigSnapshot())
    const [saving, setSaving] = React.useState<boolean>(false)
    const [errorMsg, setErrorMsg] = React.useState<string>('')
    const [noticeMsg, setNoticeMsg] = React.useState<string>('')

    // UI expand & input states
    const [showExtraPersonal, setShowExtraPersonal] = React.useState<boolean>(false)
    const [showExtraActions, setShowExtraActions] = React.useState<boolean>(false)
    const [showWords, setShowWords] = React.useState<boolean>(false)
    const [wordInput, setWordInput] = React.useState<string>('')
    const [batchOpen, setBatchOpen] = React.useState<boolean>(false)
    const [batchText, setBatchText] = React.useState<string>('')

    const [ruleKind, setRuleKind] = React.useState<string>('')
    const [ruleMode, setRuleMode] = React.useState<CustomRuleMode>('prefix')
    const [rulePattern, setRulePattern] = React.useState<string>('')
    const [ruleError, setRuleError] = React.useState<string>('')

    const [allowInput, setAllowInput] = React.useState<string>('')

    const [importOpen, setImportOpen] = React.useState<boolean>(false)
    const [importText, setImportText] = React.useState<string>('')
    const [importError, setImportError] = React.useState<string>('')
    const [copiedFlag, setCopiedFlag] = React.useState<boolean>(false)

    // Live Try-It Sandbox
    const [sandboxInput, setSandboxInput] = React.useState<string>('')
    const [sandboxPreview, setSandboxPreview] = React.useState<PreviewPayload | null>(null)
    const [sandboxError, setSandboxError] = React.useState<string>('')

    const sandboxRef = React.useRef<HTMLElement | null>(null)
    const mountedRef = React.useRef<boolean>(true)
    const tr = (key: PrivacyMaskLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
      t(locale, key, params)

    const refresh = React.useCallback(async () => {
      setLoading(true)
      setErrorMsg('')
      const res = await deps.hub.loadConfig()
      if (!mountedRef.current) return
      setLoading(false)
      if (!res.ok) {
        setErrorMsg(res.error)
        return
      }
      setConfig(res.data.config)
      setFingerprint(res.data.fingerprint)
      setProviders(res.data.providers)
    }, [])

    React.useEffect(() => {
      mountedRef.current = true
      void refresh()
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      const unsubHub = deps.hub.subscribe((ev) => {
        if (!mountedRef.current) return
        if (ev.kind === 'config' || ev.kind === 'all') {
          const snap = deps.hub.getConfigSnapshot()
          if (snap) {
            setConfig(snap.config)
            setFingerprint(snap.fingerprint)
            setProviders(snap.providers)
          }
        }
      })
      return () => {
        mountedRef.current = false
        unsubLocale()
        unsubHub()
      }
    }, [refresh])

    const commitUpdate = async (
      patch: Partial<ClientPrivacyMaskConfig>,
      onRuleErr?: (msg: string) => void,
    ): Promise<boolean> => {
      setSaving(true)
      setErrorMsg('')
      setNoticeMsg('')
      if (onRuleErr) onRuleErr('')
      const res = await deps.hub.saveConfig(patch)
      if (!mountedRef.current) return false
      setSaving(false)
      if (!res.ok) {
        if (res.conflict) {
          setNoticeMsg(tr('section.conflictReloaded'))
          const snap = deps.hub.getConfigSnapshot()
          if (snap) {
            setConfig(snap.config)
            setFingerprint(snap.fingerprint)
          }
        } else if (onRuleErr) {
          onRuleErr(res.error)
        } else {
          setErrorMsg(res.error)
        }
        return false
      }
      setConfig(res.data.config)
      setFingerprint(res.data.fingerprint)
      setNoticeMsg(tr('section.saved'))
      return true
    }

    // 250ms debounced Try-It preview
    React.useEffect(() => {
      if (!config || !sandboxInput.trim()) {
        setSandboxPreview(null)
        setSandboxError('')
        return
      }
      let cancelled = false
      const timer = setTimeout(() => {
        void deps.hub.preview(sandboxInput, config).then((res) => {
          if (cancelled || !mountedRef.current) return
          if (!res.ok) {
            setSandboxError(res.error)
            return
          }
          setSandboxError('')
          setSandboxPreview(res.preview)
        })
      }, 250)
      return () => {
        cancelled = true
        clearTimeout(timer)
      }
    }, [sandboxInput, config])

    const handleCopyConfig = async (): Promise<void> => {
      if (!config) return
      const payload = buildPortableExportJson(config)
      try {
        await globalThis.navigator?.clipboard?.writeText(payload)
        setCopiedFlag(true)
        setTimeout(() => {
          if (mountedRef.current) setCopiedFlag(false)
        }, 1600)
      } catch {
        setNoticeMsg(payload.slice(0, 120))
      }
    }

    const handleImportSubmit = async (): Promise<void> => {
      setImportError('')
      let parsed: unknown
      try {
        parsed = JSON.parse(importText)
      } catch {
        setImportError('Invalid JSON')
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setImportError('JSON root must be an object')
        return
      }
      const res = await deps.hub.importConfig(parsed as Record<string, unknown>)
      if (!mountedRef.current) return
      if (!res.ok) {
        setImportError(res.error)
        return
      }
      setConfig(res.data.config)
      setFingerprint(res.data.fingerprint)
      setImportOpen(false)
      setImportText('')
      setNoticeMsg(tr('section.importSuccess'))
    }

    const handleJumpSandbox = (): void => {
      const el = sandboxRef.current
      if (!el) return
      const motionOff =
        typeof document !== 'undefined' && document.documentElement?.dataset?.motion === 'off'
      el.scrollIntoView?.({ behavior: motionOff ? 'auto' : 'smooth', block: 'start' })
    }

    const renderSwitch = (checked: boolean, ariaLabel: string, onToggle: () => void, testAttr: string): unknown =>
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': ariaLabel,
          className: 'dsh-pm-switch',
          'data-checked': checked ? 'true' : 'false',
          [testAttr]: 'true',
          disabled: saving,
          onClick: onToggle,
        },
        h('span', { className: 'dsh-pm-switch-knob' }),
      )

    if (loading && !config) {
      return h('div', { className: 'dsh-pm-settings', 'data-privacy-mask-settings': 'loading' }, tr('section.saving'))
    }

    if (!config) {
      return h(
        'div',
        { className: 'dsh-pm-settings', 'data-privacy-mask-settings': 'unavailable' },
        h('div', { className: 'dsh-pm-error' }, errorMsg || tr('section.unavailable')),
        h(
          'button',
          { type: 'button', className: 'dsh-pm-btn', onClick: () => { void refresh() } },
          tr('section.retry'),
        ),
      )
    }

    const visibleCoreKinds = showExtraPersonal
      ? [...CORE_PERSONAL_PRIMARY, ...CORE_PERSONAL_EXTRA]
      : [...CORE_PERSONAL_PRIMARY]
    const visibleActionKinds = showExtraActions
      ? [...ACTION_PRIMARY_KINDS, ...ACTION_EXTRA_KINDS]
      : [...ACTION_PRIMARY_KINDS]

    const allProviderIds = new Map<string, string>()
    for (const p of providers) allProviderIds.set(p.id, p.name)
    for (const id of config.unmaskedProviders) {
      if (!allProviderIds.has(id)) allProviderIds.set(id, id)
    }

    const previewActionMap: Record<string, MaskAction> = {}
    if (sandboxPreview) {
      for (const hit of sandboxPreview.hits) {
        previewActionMap[hit.placeholder] = hit.action
      }
    }

    return h(
      'div',
      { className: 'dsh-pm-settings', 'data-privacy-mask-settings': 'ready' },

      // Top bar: fingerprint + Try it + Copy / Import + Audit
      h(
        'div',
        { className: 'dsh-pm-topbar' },
        h(
          'div',
          { className: 'dsh-pm-fp', 'data-pm-fingerprint': fingerprint },
          h('span', null, tr('section.fingerprint')),
          h('code', null, fingerprint || '--------'),
          saving ? h('span', null, tr('section.saving')) : null,
          !saving && noticeMsg ? h('span', null, noticeMsg) : null,
        ),
        h(
          'div',
          { className: 'dsh-pm-toolbar' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              'data-pm-jump-sandbox': 'true',
              onClick: handleJumpSandbox,
            },
            FlaskIcon(React, 13),
            tr('section.tryItJump'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              'data-pm-copy-config': 'true',
              onClick: () => { void handleCopyConfig() },
            },
            CopyIcon(React, 13),
            copiedFlag ? tr('section.copiedConfig') : tr('section.copyConfig'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              'data-pm-open-import': 'true',
              onClick: () => {
                setImportOpen((v) => !v)
                setImportError('')
              },
            },
            UploadIcon(React, 13),
            tr('section.importConfig'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              'data-pm-open-audit': 'true',
              onClick: deps.onOpenAudit,
            },
            AuditIcon(React, 13),
            tr('section.openAudit'),
          ),
        ),
      ),

      errorMsg ? h('div', { className: 'dsh-pm-error' }, errorMsg) : null,

      // Inline import drawer
      importOpen
        ? h(
            'div',
            { className: 'dsh-pm-card', 'data-pm-import-panel': 'true' },
            h('div', { className: 'dsh-pm-card-title' }, tr('section.importTitle')),
            h('textarea', {
              className: 'dsh-pm-textarea',
              value: importText,
              placeholder: tr('section.importPlaceholder'),
              onChange: (e: { target: { value: string } }) => setImportText(e.target.value),
            }),
            importError ? h('div', { className: 'dsh-pm-error' }, importError) : null,
            h(
              'div',
              { className: 'dsh-pm-toolbar' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-primary dsh-pm-btn-sm',
                  onClick: () => { void handleImportSubmit() },
                },
                tr('section.importConfirm'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-pm-btn dsh-pm-btn-sm',
                  onClick: () => { setImportOpen(false); setImportError('') },
                },
                tr('section.importCancel'),
              ),
            ),
          )
        : null,

      // Card 1: Global toggle
      h(
        'div',
        { className: 'dsh-pm-card' },
        h(
          'div',
          { className: 'dsh-pm-card-head' },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h('div', { className: 'dsh-pm-card-title' }, tr('section.globalTitle')),
            h('div', { className: 'dsh-pm-card-desc' }, tr('section.globalDesc')),
          ),
          renderSwitch(
            config.enabled,
            tr('section.globalTitle'),
            () => { void commitUpdate({ enabled: !config.enabled }) },
            'data-pm-global-toggle',
          ),
        ),
      ),

      // Card 2: Masking scope (Secrets + Personal & Engineering Env)
      h(
        'div',
        { className: 'dsh-pm-card' },
        h('div', { className: 'dsh-pm-card-title' }, tr('content.heading')),
        h(
          'div',
          { className: 'dsh-pm-row' },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h('div', { className: 'dsh-pm-card-title' }, tr('content.secretsTitle')),
            h('div', { className: 'dsh-pm-card-desc' }, tr('content.secretsDesc')),
          ),
          renderSwitch(
            config.maskSecrets,
            tr('content.secretsTitle'),
            () => { void commitUpdate({ maskSecrets: !config.maskSecrets }) },
            'data-pm-secrets-toggle',
          ),
        ),
        h(
          'div',
          { className: 'dsh-pm-row' },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h('div', { className: 'dsh-pm-card-title' }, tr('content.personalTitle')),
            h('div', { className: 'dsh-pm-card-desc' }, tr('content.personalDesc')),
          ),
          renderSwitch(
            config.maskPersonal,
            tr('content.personalTitle'),
            () => { void commitUpdate({ maskPersonal: !config.maskPersonal }) },
            'data-pm-personal-toggle',
          ),
        ),

        // Core personal items (4 primary + expand remaining 6)
        h(
          'div',
          null,
          h('div', { className: 'dsh-pm-pop-label' }, tr('content.coreGroup')),
          h(
            'div',
            { className: 'dsh-pm-kind-grid' },
            ...visibleCoreKinds.map((kind) =>
              h(
                'label',
                { key: kind, className: 'dsh-pm-kind-item', 'data-pm-kind': kind },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(config.kinds[kind]),
                  disabled: saving,
                  onChange: () => {
                    void commitUpdate({
                      kinds: { ...config.kinds, [kind]: !config.kinds[kind] },
                    })
                  },
                }),
                h('span', null, kindLabel(locale, kind)),
              ),
            ),
          ),
          h(
            'div',
            { style: { marginTop: '8px' } },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pm-btn dsh-pm-btn-sm',
                'data-pm-expand-personal': 'true',
                onClick: () => setShowExtraPersonal((v) => !v),
              },
              showExtraPersonal
                ? tr('content.collapseMore')
                : tr('content.expandMore', { count: CORE_PERSONAL_EXTRA.length }),
            ),
          ),
        ),

        // Engineering environment (6 items, PRIVATE_IP has Enterprise Ext badge)
        h(
          'div',
          null,
          h('div', { className: 'dsh-pm-pop-label' }, tr('content.envGroup')),
          h(
            'div',
            { className: 'dsh-pm-kind-grid' },
            ...ENGINEERING_ENV_KINDS.map((kind) =>
              h(
                'label',
                { key: kind, className: 'dsh-pm-kind-item', 'data-pm-kind': kind },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(config.kinds[kind]),
                  disabled: saving,
                  onChange: () => {
                    void commitUpdate({
                      kinds: { ...config.kinds, [kind]: !config.kinds[kind] },
                    })
                  },
                }),
                h('span', null, kindLabel(locale, kind)),
                kind === 'PRIVATE_IP'
                  ? h('span', { className: 'dsh-pm-badge-ext' }, tr('content.enterpriseBadge'))
                  : null,
              ),
            ),
          ),
        ),
      ),

      // Card 3: Custom sensitive words (veiled by default via -webkit-text-security: disc)
      h(
        'div',
        { className: 'dsh-pm-card' },
        h(
          'div',
          { className: 'dsh-pm-card-head' },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h('div', { className: 'dsh-pm-card-title' }, tr('words.heading')),
            h('div', { className: 'dsh-pm-card-desc' }, tr('words.desc')),
          ),
          h(
            'div',
            { className: 'dsh-pm-toolbar' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pm-btn dsh-pm-btn-sm',
                'data-pm-toggle-words-visibility': 'true',
                onClick: () => setShowWords((v) => !v),
              },
              showWords ? EyeOffIcon(React, 13) : EyeIcon(React, 13),
              showWords ? tr('words.hide') : tr('words.show'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pm-btn dsh-pm-btn-sm',
                onClick: () => {
                  if (!batchOpen) setBatchText(config.words.join('\n'))
                  setBatchOpen((v) => !v)
                },
              },
              tr('words.batch'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsh-pm-inline-form' },
          h('input', {
            type: 'text',
            className: `dsh-pm-input${showWords ? '' : ' dsh-pm-veiled'}`,
            style: { flex: '1', minWidth: '180px' },
            value: wordInput,
            placeholder: tr('words.placeholder'),
            onChange: (e: { target: { value: string } }) => setWordInput(e.target.value),
            onKeyDown: (e: { key: string }) => {
              if (e.key === 'Enter' && wordInput.trim()) {
                const nextWord = wordInput.trim()
                setWordInput('')
                void commitUpdate({ words: [...config.words, nextWord] })
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              disabled: saving || !wordInput.trim(),
              onClick: () => {
                const nextWord = wordInput.trim()
                if (!nextWord) return
                setWordInput('')
                void commitUpdate({ words: [...config.words, nextWord] })
              },
            },
            tr('words.add'),
          ),
        ),
        batchOpen
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('textarea', {
                className: `dsh-pm-textarea${showWords ? '' : ' dsh-pm-veiled'}`,
                value: batchText,
                placeholder: tr('words.batchPlaceholder'),
                onChange: (e: { target: { value: string } }) => setBatchText(e.target.value),
              }),
              h(
                'div',
                { className: 'dsh-pm-toolbar' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-btn dsh-pm-btn-primary dsh-pm-btn-sm',
                    onClick: () => {
                      const list = batchText
                        .split(/\r?\n/)
                        .map((s) => s.trim())
                        .filter(Boolean)
                      void commitUpdate({ words: list }).then((ok) => {
                        if (ok && mountedRef.current) setBatchOpen(false)
                      })
                    },
                  },
                  tr('words.batchApply'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-btn dsh-pm-btn-sm',
                    onClick: () => setBatchOpen(false),
                  },
                  tr('words.batchClose'),
                ),
              ),
            )
          : null,
        config.words.length === 0
          ? h('div', { className: 'dsh-pm-notice' }, tr('words.empty'))
          : h(
              'div',
              { className: 'dsh-pm-chips' },
              ...config.words.map((w) =>
                h(
                  'span',
                  { key: w, className: 'dsh-pm-chip', 'data-pm-word-chip': 'true' },
                  h('span', { className: showWords ? '' : 'dsh-pm-veiled' }, w),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pm-icon-btn',
                      'aria-label': tr('words.removeAria'),
                      onClick: () => {
                        void commitUpdate({ words: config.words.filter((item) => item !== w) })
                      },
                    },
                    CloseIcon(React, 12),
                  ),
                ),
              ),
            ),
        h(
          'div',
          { className: 'dsh-pm-toolbar', style: { gap: '16px' } },
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: config.wordsAnyCase,
              disabled: saving,
              onChange: () => { void commitUpdate({ wordsAnyCase: !config.wordsAnyCase }) },
            }),
            h('span', null, tr('words.anyCase')),
          ),
          h(
            'label',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: config.wordsWhole,
              disabled: saving,
              onChange: () => { void commitUpdate({ wordsWhole: !config.wordsWhole }) },
            }),
            h('span', null, tr('words.wholeWord')),
          ),
        ),
      ),

      // Card 4: Custom rules (prefix / regex with ReDoS check on save)
      h(
        'div',
        { className: 'dsh-pm-card' },
        h('div', { className: 'dsh-pm-card-title' }, tr('rules.heading')),
        h('div', { className: 'dsh-pm-card-desc' }, tr('rules.desc')),
        h(
          'div',
          { className: 'dsh-pm-inline-form' },
          h('input', {
            type: 'text',
            className: 'dsh-pm-input',
            style: { width: '132px' },
            value: ruleKind,
            placeholder: tr('rules.kindPlaceholder'),
            onChange: (e: { target: { value: string } }) => setRuleKind(e.target.value),
          }),
          h(
            'select',
            {
              className: 'dsh-pm-select',
              value: ruleMode,
              onChange: (e: { target: { value: string } }) =>
                setRuleMode(e.target.value === 'regex' ? 'regex' : 'prefix'),
            },
            h('option', { value: 'prefix' }, tr('rules.modePrefix')),
            h('option', { value: 'regex' }, tr('rules.modeRegex')),
          ),
          h('input', {
            type: 'text',
            className: 'dsh-pm-input',
            style: { flex: '1', minWidth: '160px' },
            value: rulePattern,
            placeholder: tr('rules.patternPlaceholder'),
            onChange: (e: { target: { value: string } }) => setRulePattern(e.target.value),
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              disabled: saving || !rulePattern.trim(),
              onClick: () => {
                const nextRules = [
                  ...config.rules,
                  { kind: ruleKind.trim() || 'CUSTOM', mode: ruleMode, pattern: rulePattern.trim() },
                ]
                void commitUpdate({ rules: nextRules }, setRuleError).then((ok) => {
                  if (ok && mountedRef.current) {
                    setRuleKind('')
                    setRulePattern('')
                  }
                })
              },
            },
            tr('rules.add'),
          ),
        ),
        ruleError ? h('div', { className: 'dsh-pm-error', 'data-pm-rule-error': 'true' }, ruleError) : null,
        config.rules.length === 0
          ? h('div', { className: 'dsh-pm-notice' }, tr('rules.empty'))
          : h(
              'div',
              { className: 'dsh-pm-chips' },
              ...config.rules.map((r, idx) =>
                h(
                  'span',
                  { key: `${r.kind}:${r.mode}:${r.pattern}:${idx}`, className: 'dsh-pm-chip' },
                  h('strong', null, r.kind),
                  h('span', null, r.mode === 'regex' ? tr('rules.modeRegex') : tr('rules.modePrefix')),
                  h('code', null, r.pattern),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pm-icon-btn',
                      'aria-label': tr('rules.removeAria'),
                      onClick: () => {
                        void commitUpdate({ rules: config.rules.filter((_, i) => i !== idx) })
                      },
                    },
                    CloseIcon(React, 12),
                  ),
                ),
              ),
            ),
      ),

      // Card 5: Actions per category
      h(
        'div',
        { className: 'dsh-pm-card' },
        h('div', { className: 'dsh-pm-card-title' }, tr('actions.heading')),
        h('div', { className: 'dsh-pm-card-desc' }, tr('actions.desc')),
        h(
          'div',
          null,
          ...visibleActionKinds.map((kind) => {
            const currentAction: MaskAction = config.actions[kind] ?? 'mask'
            return h(
              'div',
              { key: kind, className: 'dsh-pm-action-row' },
              h('span', { className: 'dsh-pm-action-label' }, kindLabel(locale, kind)),
              h(
                'div',
                { className: 'dsh-pm-seg dsh-pm-action-seg' },
                ...(['mask', 'warn', 'block'] as const).map((act) =>
                  h(
                    'button',
                    {
                      key: act,
                      type: 'button',
                      className: 'dsh-pm-seg-btn',
                      'data-active': currentAction === act ? 'true' : 'false',
                      disabled: saving,
                      onClick: () => {
                        const nextActions: Record<string, MaskAction> = { ...config.actions }
                        if (act === 'mask') delete nextActions[kind]
                        else nextActions[kind] = act
                        void commitUpdate({ actions: nextActions })
                      },
                    },
                    act === 'mask'
                      ? tr('actions.mask')
                      : act === 'warn'
                        ? tr('actions.warn')
                        : tr('actions.block'),
                  ),
                ),
              ),
            )
          }),
        ),
        h(
          'div',
          null,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              onClick: () => setShowExtraActions((v) => !v),
            },
            showExtraActions
              ? tr('actions.collapseMore')
              : tr('actions.expandMore', { count: ACTION_EXTRA_KINDS.length }),
          ),
        ),
      ),

      // Card 6: Allowlist + Unmasked Providers
      h(
        'div',
        { className: 'dsh-pm-card' },
        h('div', { className: 'dsh-pm-card-title' }, tr('allow.heading')),
        h('div', { className: 'dsh-pm-card-desc' }, tr('allow.desc')),
        h(
          'div',
          { className: 'dsh-pm-inline-form' },
          h('input', {
            type: 'text',
            className: 'dsh-pm-input',
            style: { flex: '1', minWidth: '180px' },
            value: allowInput,
            placeholder: tr('allow.placeholder'),
            onChange: (e: { target: { value: string } }) => setAllowInput(e.target.value),
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-pm-btn dsh-pm-btn-sm',
              disabled: saving || !allowInput.trim(),
              onClick: () => {
                const v = allowInput.trim()
                if (!v) return
                setAllowInput('')
                void commitUpdate({ allowList: [...config.allowList, v] })
              },
            },
            tr('allow.add'),
          ),
        ),
        config.allowList.length === 0 && (config.allowHashes ?? []).length === 0
          ? h('div', { className: 'dsh-pm-notice' }, tr('allow.empty'))
          : h(
              'div',
              { className: 'dsh-pm-chips' },
              ...config.allowList.map((val) =>
                h(
                  'span',
                  { key: `raw:${val}`, className: 'dsh-pm-chip' },
                  h('code', null, val),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pm-icon-btn',
                      'aria-label': tr('allow.removeAria'),
                      onClick: () => {
                        void commitUpdate({ allowList: config.allowList.filter((item) => item !== val) })
                      },
                    },
                    CloseIcon(React, 12),
                  ),
                ),
              ),
              ...(config.allowHashes ?? []).map((entry) =>
                h(
                  'span',
                  { key: `hash:${entry.hash}`, className: 'dsh-pm-chip', 'data-pm-allow-hash': entry.hash },
                  h('span', { className: 'dsh-pm-badge-ext', style: { marginLeft: 0 } }, tr('allow.hashedBadge')),
                  entry.kind ? h('span', { className: 'dsh-pm-notice' }, kindLabel(locale, entry.kind)) : null,
                  h('code', null, entry.preview),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pm-icon-btn',
                      'aria-label': tr('allow.removeHashAria'),
                      onClick: () => {
                        void commitUpdate({
                          allowHashes: (config.allowHashes ?? []).filter((item) => item.hash !== entry.hash),
                        })
                      },
                    },
                    CloseIcon(React, 12),
                  ),
                ),
              ),
            ),

        h(
          'div',
          {
            className: 'dsh-pm-providers-block',
            'data-single': allProviderIds.size === 1 ? 'true' : 'false',
          },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h('div', { className: 'dsh-pm-card-title' }, tr('providers.heading')),
            h('div', { className: 'dsh-pm-card-desc' }, tr('providers.desc')),
          ),
          allProviderIds.size === 0
            ? h('div', { className: 'dsh-pm-notice' }, tr('providers.empty'))
            : h(
                'div',
                { className: 'dsh-pm-chips' },
                ...[...allProviderIds.entries()].map(([pid, pname]) => {
                  const isExempt = config.unmaskedProviders.includes(pid)
                  return h(
                    'button',
                    {
                      key: pid,
                      type: 'button',
                      className: 'dsh-pm-chip dsh-pm-provider-chip',
                      'data-exempt': isExempt ? 'true' : 'false',
                      disabled: saving,
                      onClick: () => {
                        const nextList = isExempt
                          ? config.unmaskedProviders.filter((x) => x !== pid)
                          : [...config.unmaskedProviders, pid]
                        void commitUpdate({ unmaskedProviders: nextList })
                      },
                    },
                    h('span', null, pname),
                    h('span', { className: 'dsh-pm-notice' }, isExempt ? tr('providers.exempt') : tr('providers.protected')),
                  )
                }),
              ),
        ),
      ),

      // Card 7: Live Try-It Sandbox
      h(
        'div',
        {
          className: 'dsh-pm-card',
          ref: (el: HTMLElement | null) => { sandboxRef.current = el },
          'data-pm-sandbox': 'true',
        },
        h('div', { className: 'dsh-pm-card-title' }, tr('sandbox.heading')),
        h('div', { className: 'dsh-pm-card-desc' }, tr('sandbox.desc')),
        h('textarea', {
          className: 'dsh-pm-textarea',
          value: sandboxInput,
          placeholder: tr('sandbox.placeholder'),
          'data-pm-sandbox-input': 'true',
          onChange: (e: { target: { value: string } }) => setSandboxInput(e.target.value),
        }),
        sandboxError ? h('div', { className: 'dsh-pm-error' }, sandboxError) : null,
        sandboxPreview
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              sandboxPreview.blocked
                ? h('div', { className: 'dsh-pm-error' }, tr('sandbox.blockedBanner'))
                : null,
              h('div', { className: 'dsh-pm-pop-label' }, tr('sandbox.modelView')),
              h(
                'div',
                { className: 'dsh-pm-preview-box', 'data-pm-sandbox-output': 'true' },
                ...renderHighlightedTokens(sandboxPreview.masked, previewActionMap, (nodeKind, content, act, idx) =>
                  nodeKind === 'text'
                    ? content
                    : h('span', { key: `tok-${idx}`, className: `dsh-pm-tok dsh-pm-tok-${act ?? 'mask'}` }, content),
                ),
              ),
              h(
                'div',
                { className: 'dsh-pm-pop-label' },
                tr('sandbox.hitsTitle', { count: sandboxPreview.hits.length }),
              ),
              sandboxPreview.hits.length === 0
                ? h('div', { className: 'dsh-pm-notice' }, tr('sandbox.emptyResult'))
                : h(
                    'div',
                    { className: 'dsh-pm-audit-list' },
                    ...sandboxPreview.hits.map((hit, i) =>
                      h(
                        'div',
                        { key: `${hit.placeholder}-${i}`, className: 'dsh-pm-hit-card' },
                        h(
                          'div',
                          { className: 'dsh-pm-hit-top' },
                          h('span', { className: `dsh-pm-tok dsh-pm-tok-${hit.action}` }, hit.placeholder),
                          h('span', { className: 'dsh-pm-notice' }, kindLabel(locale, hit.kind)),
                          h('span', { className: 'dsh-pm-notice' }, tr(`sandbox.source.${hit.by}` as PrivacyMaskLocaleKey)),
                          h('code', { style: { fontSize: '11px' } }, hit.headPreview),
                        ),
                      ),
                    ),
                  ),
            )
          : null,
      ),
    )
  }
}

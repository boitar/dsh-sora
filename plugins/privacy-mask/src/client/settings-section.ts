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
  LOCAL_MODEL_SCORE_OPTIONS,
  renderHighlightedTokens,
  type ClientLocalModelStatus,
  type ClientPrivacyMaskConfig,
  type CustomRuleMode,
  type LocalModelSourceMode,
  type MaskAction,
  type PreviewPayload,
  type PrivacyMaskSyncHub,
  type ProviderSummary,
} from './api.ts'
import {
  AuditIcon,
  CloseIcon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FlaskIcon,
  FolderIcon,
  ShieldCheckIcon,
  TrashIcon,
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
      keepKeyForm: Boolean(cfg.keepKeyForm),
      localModel: cfg.localModel
        ? {
            enabled: Boolean(cfg.localModel.enabled),
            modelDir: cfg.localModel.modelDir ?? '',
            sourceMode: cfg.localModel.sourceMode ?? 'huggingface',
            customBaseUrl: cfg.localModel.customBaseUrl ?? '',
            minScore: cfg.localModel.minScore ?? 0.8,
            timeoutMs: cfg.localModel.timeoutMs ?? 2500,
          }
        : undefined,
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

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0'
  return (bytes / (1024 * 1024)).toFixed(1)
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

    // Local Recognition Model (AstrLink Guard) state
    const [resolvedModelDir, setResolvedModelDir] = React.useState<string>(
      () => deps.hub.getConfigSnapshot()?.resolvedModelDir ?? '',
    )
    const [modelDirDraft, setModelDirDraft] = React.useState<string>(
      () => deps.hub.getConfigSnapshot()?.config.localModel?.modelDir ?? '',
    )
    const [customUrlDraft, setCustomUrlDraft] = React.useState<string>(
      () => deps.hub.getConfigSnapshot()?.config.localModel?.customBaseUrl ?? '',
    )
    const [modelStatus, setModelStatus] = React.useState<ClientLocalModelStatus | null>(null)
    const [modelLoading, setModelLoading] = React.useState<boolean>(false)
    const [modelUnavailable, setModelUnavailable] = React.useState<boolean>(false)
    const [modelBusy, setModelBusy] = React.useState<boolean>(false)
    const [modelError, setModelError] = React.useState<string>('')
    const [modelNotice, setModelNotice] = React.useState<string>('')
    const [importPathDraft, setImportPathDraft] = React.useState<string>('')
    const [confirmDeleteModel, setConfirmDeleteModel] = React.useState<boolean>(false)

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
      setResolvedModelDir(res.data.resolvedModelDir)
      setModelDirDraft(res.data.config.localModel?.modelDir ?? '')
      setCustomUrlDraft(res.data.config.localModel?.customBaseUrl ?? '')
    }, [])

    const refreshModelStatus = React.useCallback(async (dirOverride?: string) => {
      setModelLoading(true)
      const res = await deps.hub.getModelStatus(dirOverride)
      if (!mountedRef.current) return
      setModelLoading(false)
      if (!res.ok) {
        setModelUnavailable(Boolean(res.unavailable))
        if (!res.unavailable) setModelError(res.error)
        return
      }
      setModelUnavailable(false)
      setModelStatus(res.status)
      if (res.status.modelDir) setResolvedModelDir(res.status.modelDir)
      if (res.status.error) setModelError(res.status.error)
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
            setResolvedModelDir(snap.resolvedModelDir)
          }
        }
      })
      return () => {
        mountedRef.current = false
        unsubLocale()
        unsubHub()
      }
    }, [refresh])

    // Auto-query /model/status when localModel is enabled (or directory changes)
    const localModelEnabled = Boolean(config?.localModel?.enabled)
    const localModelDir = config?.localModel?.modelDir ?? ''
    React.useEffect(() => {
      if (!localModelEnabled) {
        setConfirmDeleteModel(false)
        return
      }
      void refreshModelStatus(localModelDir || undefined)
    }, [localModelEnabled, localModelDir, refreshModelStatus])

    // Poll /model/status every 1s ONLY while downloading; stop immediately when idle
    const isModelDownloading = Boolean(modelStatus?.downloading)
    React.useEffect(() => {
      if (!localModelEnabled || !isModelDownloading) return
      const timer = setInterval(() => {
        void deps.hub.getModelStatus(localModelDir || undefined).then((res) => {
          if (!mountedRef.current) return
          if (!res.ok) return
          setModelStatus(res.status)
          if (!res.status.downloading) {
            if (res.status.installed && res.status.verified) {
              setModelError('')
              setModelNotice(tr('model.downloadDone'))
            } else if (res.status.error) {
              setModelError(res.status.error)
            }
          }
        })
      }, 1000)
      return () => {
        clearInterval(timer)
      }
    }, [localModelEnabled, isModelDownloading, localModelDir])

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
      setResolvedModelDir(res.data.resolvedModelDir)
      setNoticeMsg(tr('section.saved'))
      return true
    }

    const handlePickModelDir = async (): Promise<void> => {
      if (!config) return
      setModelError('')
      setModelNotice('')
      const res = await deps.hub.pickDesktopDirectory(tr('model.dirPickTitle'))
      if (!mountedRef.current) return
      if (!res.supported) {
        setModelNotice(tr('model.pickerUnsupported'))
        return
      }
      if (res.error) {
        setModelError(res.error)
        return
      }
      if (res.canceled || !res.path) return
      setModelDirDraft(res.path)
      const saved = await commitUpdate({
        localModel: { ...config.localModel, modelDir: res.path },
      })
      if (saved && mountedRef.current && config.localModel.enabled) {
        void refreshModelStatus(res.path)
      }
    }

    const handleSaveModelDir = async (): Promise<void> => {
      if (!config) return
      const trimmed = modelDirDraft.trim()
      const saved = await commitUpdate({
        localModel: { ...config.localModel, modelDir: trimmed },
      })
      if (saved && mountedRef.current && config.localModel.enabled) {
        void refreshModelStatus(trimmed || undefined)
      }
    }

    const handleStartDownload = async (): Promise<void> => {
      if (!config) return
      setModelError('')
      setModelNotice('')
      setModelBusy(true)
      const srcMode: LocalModelSourceMode = config.localModel.sourceMode
      const customUrl = customUrlDraft.trim()
      if (srcMode === 'custom_url' && customUrl !== config.localModel.customBaseUrl) {
        const saved = await commitUpdate({
          localModel: { ...config.localModel, customBaseUrl: customUrl },
        })
        if (!saved) {
          if (mountedRef.current) setModelBusy(false)
          return
        }
      }
      const res = await deps.hub.startModelDownload({
        sourceMode: srcMode,
        customBaseUrl: srcMode === 'custom_url' ? customUrl : '',
        modelDir: config.localModel.modelDir || undefined,
      })
      if (!mountedRef.current) return
      setModelBusy(false)
      if (!res.ok) {
        setModelError(res.error)
        return
      }
      setModelStatus(res.status)
    }

    const handleCancelDownload = async (): Promise<void> => {
      setModelError('')
      const res = await deps.hub.cancelModelDownload()
      if (!mountedRef.current) return
      if (!res.ok) {
        setModelError(res.error)
        return
      }
      setModelStatus(res.status)
    }

    const runImportFromPath = async (sourcePath: string): Promise<void> => {
      if (!config || !sourcePath.trim()) return
      setModelError('')
      setModelNotice('')
      setModelBusy(true)
      const res = await deps.hub.importModel({
        sourcePath: sourcePath.trim(),
        modelDir: config.localModel.modelDir || undefined,
      })
      if (!mountedRef.current) return
      setModelBusy(false)
      if (!res.ok) {
        setModelError(res.error)
        return
      }
      setModelStatus(res.status)
      setImportPathDraft('')
      setModelNotice(tr('model.importDone'))
    }

    const handleImportDir = async (): Promise<void> => {
      setModelError('')
      setModelNotice('')
      const res = await deps.hub.pickDesktopDirectory(tr('model.importDirTitle'))
      if (!mountedRef.current) return
      if (!res.supported) {
        setModelNotice(tr('model.pickerUnsupported'))
        return
      }
      if (res.error) {
        setModelError(res.error)
        return
      }
      if (res.canceled || !res.path) return
      await runImportFromPath(res.path)
    }

    const handleImportZip = async (): Promise<void> => {
      setModelError('')
      setModelNotice('')
      const res = await deps.hub.pickDesktopModelZip()
      if (!mountedRef.current) return
      if (!res.supported) {
        setModelNotice(tr('model.pickerUnsupported'))
        return
      }
      if (res.error) {
        setModelError(res.error)
        return
      }
      if (res.canceled || !res.path) return
      await runImportFromPath(res.path)
    }

    const handleDeleteModel = async (): Promise<void> => {
      if (!config) return
      if (!confirmDeleteModel) {
        setConfirmDeleteModel(true)
        return
      }
      setConfirmDeleteModel(false)
      setModelError('')
      setModelNotice('')
      setModelBusy(true)
      const res = await deps.hub.deleteModel(config.localModel.modelDir || undefined)
      if (!mountedRef.current) return
      setModelBusy(false)
      if (!res.ok) {
        setModelError(res.error)
        return
      }
      setModelStatus(res.status)
      setModelNotice(tr('model.deletedNotice'))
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
        config.maskSecrets
          ? h(
              'div',
              { className: 'dsh-pm-subrow', 'data-pm-keep-key-form-row': 'true' },
              h(
                'div',
                { className: 'dsh-pm-row-text' },
                h('div', { className: 'dsh-pm-card-title' }, tr('content.keepKeyFormTitle')),
                h('div', { className: 'dsh-pm-card-desc' }, tr('content.keepKeyFormDesc')),
              ),
              renderSwitch(
                Boolean(config.keepKeyForm),
                tr('content.keepKeyFormTitle'),
                () => { void commitUpdate({ keepKeyForm: !config.keepKeyForm }) },
                'data-pm-keep-key-form-toggle',
              ),
            )
          : null,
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

      // Card 2.5: Local Recognition Model (AstrLink Guard · Optional, default off)
      h(
        'div',
        { className: 'dsh-pm-card', 'data-pm-local-model-card': 'true' },
        h(
          'div',
          { className: 'dsh-pm-card-head' },
          h(
            'div',
            { className: 'dsh-pm-row-text' },
            h(
              'div',
              { className: 'dsh-pm-card-title', style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
              CpuIcon(React, 15),
              h('span', null, tr('model.heading')),
            ),
            h('div', { className: 'dsh-pm-card-desc' }, tr('model.desc')),
          ),
          renderSwitch(
            Boolean(config.localModel?.enabled),
            tr('model.heading'),
            () => {
              void commitUpdate({
                localModel: { ...config.localModel, enabled: !config.localModel.enabled },
              })
            },
            'data-pm-local-model-toggle',
          ),
        ),

        // Model storage directory row (editable + native folder picker)
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'dsh-pm-pop-label' }, tr('model.dirLabel')),
          h(
            'div',
            { className: 'dsh-pm-inline-form' },
            h('input', {
              type: 'text',
              className: 'dsh-pm-input',
              style: { flex: '1', minWidth: '220px' },
              value: modelDirDraft,
              placeholder: resolvedModelDir || tr('model.dirPlaceholder'),
              'data-pm-model-dir-input': 'true',
              onChange: (e: { target: { value: string } }) => setModelDirDraft(e.target.value),
            }),
            modelDirDraft.trim() !== (config.localModel?.modelDir ?? '').trim()
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pm-btn dsh-pm-btn-primary dsh-pm-btn-sm',
                    disabled: saving,
                    'data-pm-model-dir-save': 'true',
                    onClick: () => { void handleSaveModelDir() },
                  },
                  tr('model.dirSave'),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pm-btn dsh-pm-btn-sm',
                disabled: saving,
                'data-pm-model-pick-dir': 'true',
                onClick: () => { void handlePickModelDir() },
              },
              FolderIcon(React, 13),
              tr('model.dirPick'),
            ),
          ),
        ),

        modelError ? h('div', { className: 'dsh-pm-error', 'data-pm-model-error': 'true' }, modelError) : null,
        modelNotice ? h('div', { className: 'dsh-pm-notice', 'data-pm-model-notice': 'true' }, modelNotice) : null,

        config.localModel?.enabled
          ? modelUnavailable
            ? h('div', { className: 'dsh-pm-notice' }, tr('model.statusHelperUnavailable'))
            : modelLoading && !modelStatus
              ? h('div', { className: 'dsh-pm-notice' }, tr('model.statusLoading'))
              : modelStatus && modelStatus.installed && modelStatus.verified
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-pm-model-ready': 'true' },
                    h(
                      'div',
                      { className: 'dsh-pm-model-ready' },
                      h(
                        'span',
                        { style: { fontSize: '12px', fontWeight: 600 } },
                        tr('model.statusReady', {
                          size: formatMegabytes(modelStatus.totalBytes || modelStatus.expectedBytes),
                        }),
                      ),
                      h(
                        'div',
                        { className: 'dsh-pm-toolbar' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-pm-btn dsh-pm-btn-sm dsh-pm-btn-danger',
                            disabled: modelBusy,
                            'data-pm-model-delete': 'true',
                            onClick: () => { void handleDeleteModel() },
                          },
                          TrashIcon(React, 12),
                          confirmDeleteModel ? tr('model.deleteConfirm') : tr('model.deleteBtn'),
                        ),
                        confirmDeleteModel
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-pm-btn dsh-pm-btn-sm',
                                onClick: () => setConfirmDeleteModel(false),
                              },
                              tr('model.deleteCancel'),
                            )
                          : null,
                      ),
                    ),
                    h(
                      'div',
                      { className: 'dsh-pm-row' },
                      h(
                        'div',
                        { className: 'dsh-pm-row-text' },
                        h('div', { className: 'dsh-pm-card-title' }, tr('model.minScoreLabel')),
                        h('div', { className: 'dsh-pm-card-desc' }, tr('model.minScoreDesc')),
                      ),
                      h(
                        'select',
                        {
                          className: 'dsh-pm-select',
                          value: String(config.localModel.minScore),
                          disabled: saving,
                          'data-pm-model-min-score': 'true',
                          onChange: (e: { target: { value: string } }) => {
                            const nextScore = Number(e.target.value)
                            if (!Number.isFinite(nextScore)) return
                            void commitUpdate({
                              localModel: { ...config.localModel, minScore: nextScore },
                            })
                          },
                        },
                        ...LOCAL_MODEL_SCORE_OPTIONS.map((score) =>
                          h('option', { key: String(score), value: String(score) }, String(score)),
                        ),
                      ),
                    ),
                  )
                : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-pm-model-missing': 'true' },
                    h('div', { className: 'dsh-pm-notice' }, tr('model.statusMissing')),
                    h(
                      'div',
                      { className: 'dsh-pm-model-grid' },
                      // Path 1: Online download
                      h(
                        'div',
                        { className: 'dsh-pm-model-card' },
                        h('div', { className: 'dsh-pm-card-title' }, tr('model.onlineHeading')),
                        h(
                          'div',
                          { className: 'dsh-pm-seg' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-pm-seg-btn',
                              'data-active': config.localModel.sourceMode === 'huggingface' ? 'true' : 'false',
                              disabled: Boolean(modelStatus?.downloading),
                              onClick: () => {
                                void commitUpdate({
                                  localModel: { ...config.localModel, sourceMode: 'huggingface' },
                                })
                              },
                            },
                            tr('model.sourceHf'),
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-pm-seg-btn',
                              'data-active': config.localModel.sourceMode === 'custom_url' ? 'true' : 'false',
                              disabled: Boolean(modelStatus?.downloading),
                              onClick: () => {
                                void commitUpdate({
                                  localModel: { ...config.localModel, sourceMode: 'custom_url' },
                                })
                              },
                            },
                            tr('model.sourceCustom'),
                          ),
                        ),
                        config.localModel.sourceMode === 'custom_url'
                          ? h('input', {
                              type: 'url',
                              className: 'dsh-pm-input',
                              value: customUrlDraft,
                              placeholder: tr('model.customUrlPlaceholder'),
                              disabled: Boolean(modelStatus?.downloading),
                              'data-pm-model-custom-url': 'true',
                              onChange: (e: { target: { value: string } }) => setCustomUrlDraft(e.target.value),
                            })
                          : null,
                        modelStatus?.downloading
                          ? h(
                              'div',
                              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                              h(
                                'div',
                                { className: 'dsh-pm-notice' },
                                tr('model.downloading', {
                                  file: modelStatus.progress.currentFile || 'model',
                                  done: formatMegabytes(modelStatus.progress.doneBytes),
                                  total: formatMegabytes(modelStatus.progress.totalBytes || modelStatus.expectedBytes),
                                }),
                              ),
                              h(
                                'div',
                                { className: 'dsh-pm-progress-track' },
                                h('div', {
                                  className: 'dsh-pm-progress-fill',
                                  style: {
                                    width: `${Math.min(
                                      100,
                                      Math.max(
                                        0,
                                        Math.round(
                                          ((modelStatus.progress.doneBytes || 0) /
                                            Math.max(1, modelStatus.progress.totalBytes || modelStatus.expectedBytes || 1)) *
                                            100,
                                        ),
                                      ),
                                    )}%`,
                                  },
                                }),
                              ),
                              h(
                                'div',
                                { className: 'dsh-pm-toolbar' },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-pm-btn dsh-pm-btn-sm dsh-pm-btn-danger',
                                    'data-pm-model-cancel': 'true',
                                    onClick: () => { void handleCancelDownload() },
                                  },
                                  tr('model.downloadCancel'),
                                ),
                              ),
                            )
                          : h(
                              'div',
                              { className: 'dsh-pm-toolbar' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dsh-pm-btn dsh-pm-btn-primary dsh-pm-btn-sm',
                                  disabled:
                                    modelBusy ||
                                    (config.localModel.sourceMode === 'custom_url' && !customUrlDraft.trim()),
                                  'data-pm-model-download': 'true',
                                  onClick: () => { void handleStartDownload() },
                                },
                                DownloadIcon(React, 13),
                                tr('model.downloadStart'),
                              ),
                            ),
                      ),

                      // Path 2: Offline import (folder or .zip)
                      h(
                        'div',
                        { className: 'dsh-pm-model-card' },
                        h('div', { className: 'dsh-pm-card-title' }, tr('model.offlineHeading')),
                        h('div', { className: 'dsh-pm-card-desc' }, tr('model.offlineHint')),
                        h(
                          'div',
                          { className: 'dsh-pm-toolbar' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-pm-btn dsh-pm-btn-sm',
                              disabled: modelBusy || Boolean(modelStatus?.downloading),
                              'data-pm-model-import-dir': 'true',
                              onClick: () => { void handleImportDir() },
                            },
                            FolderIcon(React, 13),
                            tr('model.importDirBtn'),
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-pm-btn dsh-pm-btn-sm',
                              disabled: modelBusy || Boolean(modelStatus?.downloading),
                              'data-pm-model-import-zip': 'true',
                              onClick: () => { void handleImportZip() },
                            },
                            UploadIcon(React, 13),
                            tr('model.importZipBtn'),
                          ),
                        ),
                        h(
                          'div',
                          { className: 'dsh-pm-inline-form' },
                          h('input', {
                            type: 'text',
                            className: 'dsh-pm-input',
                            style: { flex: '1', minWidth: '140px' },
                            value: importPathDraft,
                            placeholder: tr('model.importPathPlaceholder'),
                            disabled: modelBusy || Boolean(modelStatus?.downloading),
                            'data-pm-model-import-path': 'true',
                            onChange: (e: { target: { value: string } }) => setImportPathDraft(e.target.value),
                          }),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-pm-btn dsh-pm-btn-sm',
                              disabled: modelBusy || !importPathDraft.trim() || Boolean(modelStatus?.downloading),
                              onClick: () => { void runImportFromPath(importPathDraft) },
                            },
                            modelBusy ? tr('model.importing') : tr('model.importPathBtn'),
                          ),
                        ),
                      ),
                    ),
                  )
          : null,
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
              config.localModel?.enabled && sandboxPreview.rulesOnly
                ? h('div', { className: 'dsh-pm-rules-only-badge' }, tr('sandbox.rulesOnlyNotice'))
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

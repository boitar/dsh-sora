/**
 * Browser-safe HTTP API client & shared `PrivacyMaskSyncHub` event bus for
 * synchronizing Settings › Privacy Mask, Composer Shield Pill, and the Right
 * Sidebar Mask Audit pane in real time.
 *
 * Strictly zero `node:*` imports (safe for `NODE_CLIENT_BUNDLE_SCRIPT`).
 *
 * @module @dsh-sora/dsh-privacy-mask/client/api
 */

export const API_BASE = './api/dsh-sora/privacy-mask'
export const CUSTOM_HEADER = 'X-DSH-Sora-Privacy-Mask'
export const CSRF_HEADER = 'X-DSH-Sora-Privacy-Mask-CSRF'
export const CURRENT_ONBOARD_VERSION = 'v1'

export type MaskAction = 'mask' | 'warn' | 'block'
export type CustomRuleMode = 'prefix' | 'regex'
export type SessionOverrideMode = 'inherit' | 'on' | 'off'
export type DetectionSource = 'secret' | 'personal' | 'env' | 'word' | 'rule'

export const CORE_PERSONAL_PRIMARY = ['EMAIL', 'PHONE', 'ID_CARD', 'BANK_CARD'] as const
export const CORE_PERSONAL_EXTRA = ['PASSPORT', 'SSN', 'IBAN', 'BIRTHDAY', 'MAC', 'SERIAL'] as const
export const ENGINEERING_ENV_KINDS = ['PRIVATE_IP', 'IP', 'HOME', 'USERHOST', 'USCC', 'BUCKET'] as const
export const ACTION_PRIMARY_KINDS = ['PRIVATE_KEY', 'API_KEY', 'TOKEN', 'PASSWORD', 'SECRET', 'ID_CARD', 'BANK_CARD'] as const
export const ACTION_EXTRA_KINDS = [
  'EMAIL', 'PHONE', 'PASSPORT', 'SSN', 'IBAN', 'BIRTHDAY', 'MAC', 'SERIAL',
  'PRIVATE_IP', 'IP', 'HOME', 'USERHOST', 'USCC', 'BUCKET', 'CUSTOM_WORD',
] as const

export interface CustomMaskRule {
  readonly kind: string
  readonly mode: CustomRuleMode
  readonly pattern: string
}

export interface AllowHashItem {
  readonly hash: string
  readonly preview: string
  readonly kind?: string
}

export interface ClientPrivacyMaskConfig {
  readonly version: 1
  readonly revision: number
  readonly enabled: boolean
  readonly onboardDismissedVersion: string
  readonly maskSecrets: boolean
  readonly maskPersonal: boolean
  readonly kinds: Readonly<Record<string, boolean>>
  readonly words: readonly string[]
  readonly wordsAnyCase: boolean
  readonly wordsWhole: boolean
  readonly rules: readonly CustomMaskRule[]
  readonly actions: Readonly<Record<string, MaskAction>>
  readonly allowList: readonly string[]
  readonly allowHashes: readonly AllowHashItem[]
  readonly unmaskedProviders: readonly string[]
}

export interface ProviderSummary {
  readonly id: string
  readonly name: string
}

export interface AuditHitMeta {
  readonly kind: string
  readonly placeholder: string
  readonly headPreview: string
  readonly length: number
  readonly count: number
  readonly by: DetectionSource
  readonly action: MaskAction
}

export interface AuditRecordItem {
  readonly id: string
  readonly ts: number
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly purpose: string
  readonly blocked: boolean
  readonly blockReason?: string
  readonly maskedCount: number
  readonly warnCount: number
  readonly putBackCount: number
  readonly unresolvedCount: number
  readonly hits: readonly AuditHitMeta[]
  readonly inMemory: boolean
  readonly originalPreview?: string
  readonly maskedPreview?: string
}

export interface AuditValueItem {
  readonly placeholder: string
  readonly kind: string
  readonly headPreview: string
  readonly length: number
  readonly by: DetectionSource
  readonly action: MaskAction
  readonly totalCount: number
  readonly requestCount: number
  readonly lastSeenTs: number
  readonly sessionId: string
  readonly inMemory: boolean
}

export interface AuditSummaryData {
  readonly days: number
  readonly totalRequests: number
  readonly maskedRequests: number
  readonly blockedRequests: number
  readonly totalMasked: number
  readonly totalWarn: number
  readonly totalPutBack: number
  readonly totalUnresolved: number
  readonly byKind: Readonly<Record<string, number>>
  readonly session?: {
    readonly sessionId: string
    readonly override: SessionOverrideMode
    readonly maskedCount: number
    readonly warnCount: number
    readonly blockedCount: number
    readonly putBackCount: number
    readonly unresolvedCount: number
    readonly activePlaceholders: number
  }
}

export interface PreviewHit {
  readonly start: number
  readonly end: number
  readonly kind: string
  readonly placeholder: string
  readonly headPreview: string
  readonly length: number
  readonly by: DetectionSource
  readonly action: MaskAction
}

export interface PreviewPayload {
  readonly original: string
  readonly masked: string
  readonly blocked: boolean
  readonly maskedCount: number
  readonly warnCount: number
  readonly blockCount: number
  readonly hits: readonly PreviewHit[]
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface ConfigApiSnapshot {
  readonly config: ClientPrivacyMaskConfig
  readonly fingerprint: string
  readonly defaultEnabled: boolean
  readonly persisted: boolean
  readonly providers: readonly ProviderSummary[]
}

export interface SyncHubEvent {
  readonly kind: 'config' | 'audit' | 'session' | 'all'
  readonly sessionId?: string
}

export interface PrivacyMaskSyncHub {
  getCsrfToken(): string
  setCsrfToken(token: string | undefined): void
  getConfigSnapshot(): ConfigApiSnapshot | null
  subscribe(listener: (event: SyncHubEvent) => void): () => void
  notify(event: SyncHubEvent): void
  loadConfig(): Promise<{ readonly ok: true; readonly data: ConfigApiSnapshot } | { readonly ok: false; readonly error: string }>
  saveConfig(next: Partial<ClientPrivacyMaskConfig>): Promise<
    | { readonly ok: true; readonly data: ConfigApiSnapshot }
    | { readonly ok: false; readonly conflict?: boolean; readonly error: string }
  >
  importConfig(rawJson: Record<string, unknown>): Promise<
    | { readonly ok: true; readonly data: ConfigApiSnapshot }
    | { readonly ok: false; readonly error: string }
  >
  dismissOnboard(version?: string): Promise<boolean>
  preview(text: string, draftConfig?: Partial<ClientPrivacyMaskConfig>): Promise<
    | { readonly ok: true; readonly preview: PreviewPayload }
    | { readonly ok: false; readonly error: string }
  >
  loadSummary(days: 7 | 30, sessionId?: string): Promise<
    | {
        readonly ok: true
        readonly summary: AuditSummaryData
        readonly enabled: boolean
        readonly defaultEnabled: boolean
        readonly onboardDismissedVersion: string
        readonly unmaskedProviders: readonly string[]
      }
    | { readonly ok: false; readonly error: string }
  >
  loadRecords(params: {
    readonly sessionId?: string
    readonly mode: 'req' | 'val'
    readonly q?: string
    readonly limit?: number
  }): Promise<
    | { readonly ok: true; readonly mode: 'req' | 'val'; readonly records?: readonly AuditRecordItem[]; readonly values?: readonly AuditValueItem[] }
    | { readonly ok: false; readonly error: string }
  >
  loadRecordDetail(id: string): Promise<
    | { readonly ok: true; readonly record: AuditRecordItem }
    | { readonly ok: false; readonly error: string }
  >
  revealPlaceholder(placeholder: string, sessionId?: string): Promise<
    | { readonly ok: true; readonly inMemory: boolean; readonly raw?: string }
    | { readonly ok: false; readonly error: string }
  >
  allowValue(input: { readonly value?: string; readonly placeholder?: string; readonly sessionId?: string }): Promise<
    | { readonly ok: true; readonly added: boolean }
    | { readonly ok: false; readonly error: string }
  >
  setSessionOverride(sessionId: string, mode: SessionOverrideMode): Promise<boolean>
  clearRecords(): Promise<boolean>
}

export function createPrivacyMaskSyncHub(
  fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
): PrivacyMaskSyncHub {
  let csrfToken = ''
  let configSnap: ConfigApiSnapshot | null = null
  const listeners = new Set<(event: SyncHubEvent) => void>()

  const notify = (event: SyncHubEvent): void => {
    for (const fn of [...listeners]) {
      try { fn(event) } catch { /* ignore */ }
    }
  }

  const readHeaders = (isWrite: boolean, withJsonBody: boolean): Record<string, string> => {
    const h: Record<string, string> = { [CUSTOM_HEADER]: '1' }
    if (withJsonBody) h['Content-Type'] = 'application/json'
    if (isWrite && csrfToken) h[CSRF_HEADER] = csrfToken
    return h
  }

  const ensureCsrf = async (): Promise<void> => {
    if (csrfToken) return
    await loadConfig()
  }

  const loadConfig = async (): Promise<
    { readonly ok: true; readonly data: ConfigApiSnapshot } | { readonly ok: false; readonly error: string }
  > => {
    try {
      const res = await fetchFn(`${API_BASE}/config`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(false, false),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      configSnap = {
        config: json.config as ClientPrivacyMaskConfig,
        fingerprint: String(json.fingerprint ?? ''),
        defaultEnabled: Boolean(json.defaultEnabled),
        persisted: Boolean(json.persisted),
        providers: Array.isArray(json.providers) ? (json.providers as ProviderSummary[]) : [],
      }
      return { ok: true, data: configSnap }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const saveConfig = async (
    next: Partial<ClientPrivacyMaskConfig>,
  ): Promise<
    | { readonly ok: true; readonly data: ConfigApiSnapshot }
    | { readonly ok: false; readonly conflict?: boolean; readonly error: string }
  > => {
    try {
      await ensureCsrf()
      const expectedRevision = configSnap?.config.revision
      const res = await fetchFn(`${API_BASE}/config`, {
        method: 'PUT',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          config: next,
        }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (res.status === 409) {
        await loadConfig()
        notify({ kind: 'config' })
        return { ok: false, conflict: true, error: String(json.error ?? 'Revision conflict') }
      }
      if (!res.ok || json.ok !== true) {
        return { ok: false, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      configSnap = {
        config: json.config as ClientPrivacyMaskConfig,
        fingerprint: String(json.fingerprint ?? ''),
        defaultEnabled: configSnap?.defaultEnabled ?? false,
        persisted: true,
        providers: configSnap?.providers ?? [],
      }
      notify({ kind: 'config' })
      return { ok: true, data: configSnap }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const importConfig = async (
    rawJson: Record<string, unknown>,
  ): Promise<{ readonly ok: true; readonly data: ConfigApiSnapshot } | { readonly ok: false; readonly error: string }> => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/config/import`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({
          ...(configSnap ? { expectedRevision: configSnap.config.revision } : {}),
          config: rawJson,
        }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      configSnap = {
        config: json.config as ClientPrivacyMaskConfig,
        fingerprint: String(json.fingerprint ?? ''),
        defaultEnabled: configSnap?.defaultEnabled ?? false,
        persisted: true,
        providers: configSnap?.providers ?? [],
      }
      notify({ kind: 'config' })
      return { ok: true, data: configSnap }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const dismissOnboard = async (version: string = CURRENT_ONBOARD_VERSION): Promise<boolean> => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/onboard-dismiss`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({ version }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) return false
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      if (configSnap && json.config) {
        configSnap = {
          ...configSnap,
          config: json.config as ClientPrivacyMaskConfig,
          persisted: true,
        }
      }
      notify({ kind: 'config' })
      return true
    } catch {
      return false
    }
  }

  const preview = async (
    text: string,
    draftConfig?: Partial<ClientPrivacyMaskConfig>,
  ): Promise<{ readonly ok: true; readonly preview: PreviewPayload } | { readonly ok: false; readonly error: string }> => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/preview`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({
          text,
          ...(draftConfig ? { config: draftConfig } : {}),
        }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      return { ok: true, preview: json.preview as PreviewPayload }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const loadSummary = async (days: 7 | 30, sessionId?: string) => {
    try {
      const qs = new URLSearchParams({ days: String(days) })
      if (sessionId) qs.set('sessionId', sessionId)
      const res = await fetchFn(`${API_BASE}/summary?${qs.toString()}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(false, false),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false as const, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      return {
        ok: true as const,
        summary: json.summary as AuditSummaryData,
        enabled: Boolean(json.enabled),
        defaultEnabled: Boolean(json.defaultEnabled),
        onboardDismissedVersion: String(json.onboardDismissedVersion ?? ''),
        unmaskedProviders: Array.isArray(json.unmaskedProviders) ? (json.unmaskedProviders as string[]) : [],
      }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const loadRecords = async (params: {
    readonly sessionId?: string
    readonly mode: 'req' | 'val'
    readonly q?: string
    readonly limit?: number
  }) => {
    try {
      const qs = new URLSearchParams({ mode: params.mode })
      if (params.sessionId) qs.set('sessionId', params.sessionId)
      if (params.q) qs.set('q', params.q)
      if (params.limit) qs.set('limit', String(params.limit))
      const res = await fetchFn(`${API_BASE}/records?${qs.toString()}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(false, false),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false as const, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      return {
        ok: true as const,
        mode: (json.mode === 'val' ? 'val' : 'req') as 'req' | 'val',
        records: Array.isArray(json.records) ? (json.records as AuditRecordItem[]) : undefined,
        values: Array.isArray(json.values) ? (json.values as AuditValueItem[]) : undefined,
      }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const loadRecordDetail = async (id: string) => {
    try {
      const res = await fetchFn(`${API_BASE}/record/${encodeURIComponent(id)}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(false, false),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false as const, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      return { ok: true as const, record: json.record as AuditRecordItem }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const revealPlaceholder = async (placeholder: string, sessionId?: string) => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/reveal`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({ placeholder, ...(sessionId ? { sessionId } : {}) }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false as const, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      return {
        ok: true as const,
        inMemory: Boolean(json.inMemory),
        raw: typeof json.raw === 'string' ? json.raw : undefined,
      }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const allowValue = async (input: { readonly value?: string; readonly placeholder?: string; readonly sessionId?: string }) => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/allow`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify(input),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) {
        return { ok: false as const, error: String(json.error ?? `HTTP ${res.status}`) }
      }
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      if (configSnap && json.config) {
        configSnap = {
          ...configSnap,
          config: json.config as ClientPrivacyMaskConfig,
          fingerprint: String(json.fingerprint ?? configSnap.fingerprint),
          persisted: true,
        }
      }
      notify({ kind: 'config' })
      return { ok: true as const, added: Boolean(json.added) }
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Network error' }
    }
  }

  const setSessionOverride = async (sessionId: string, mode: SessionOverrideMode): Promise<boolean> => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/session-override`, {
        method: 'PUT',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, true),
        body: JSON.stringify({ sessionId, mode }),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) return false
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      notify({ kind: 'session', sessionId })
      return true
    } catch {
      return false
    }
  }

  const clearRecords = async (): Promise<boolean> => {
    try {
      await ensureCsrf()
      const res = await fetchFn(`${API_BASE}/records`, {
        method: 'DELETE',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: readHeaders(true, false),
      })
      const json = (await res.json()) as Record<string, unknown>
      if (!res.ok || json.ok !== true) return false
      if (typeof json.csrfToken === 'string') csrfToken = json.csrfToken
      notify({ kind: 'audit' })
      return true
    } catch {
      return false
    }
  }

  return {
    getCsrfToken: () => csrfToken,
    setCsrfToken: (token) => { if (typeof token === 'string') csrfToken = token },
    getConfigSnapshot: () => configSnap,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify,
    loadConfig,
    saveConfig,
    importConfig,
    dismissOnboard,
    preview,
    loadSummary,
    loadRecords,
    loadRecordDetail,
    revealPlaceholder,
    allowValue,
    setSessionOverride,
    clearRecords,
  }
}

export function renderHighlightedTokens<TElement>(
  text: string,
  actionByPlaceholder: Readonly<Record<string, MaskAction>>,
  createNode: (kind: 'text' | 'token', content: string, action?: MaskAction, idx?: number) => TElement,
): TElement[] {
  const re = /\{\{[A-Z][A-Z0-9_]{0,31}_[0-9a-f]{8}\}\}/g
  const out: TElement[] = []
  let last = 0
  let keyIdx = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      out.push(createNode('text', text.slice(last, m.index), undefined, keyIdx++))
    }
    const ph = m[0]
    const act = actionByPlaceholder[ph] ?? 'mask'
    out.push(createNode('token', ph, act, keyIdx++))
    last = m.index + ph.length
  }
  if (last < text.length) {
    out.push(createNode('text', text.slice(last), undefined, keyIdx++))
  }
  return out
}

/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-session-grants`.
 *
 * Mounts into the native `conversation.input.left` session-scoped list slot
 * (ZERO modifications to `dsh-client-ui-conversation`):
 * - Displays compact footer pill「会话授权 n」/「Session grants n」;
 * - Popover lists grant kind, source, canonical directory/command scope, and
 *   target permission mode, with per-row Revoke and footer Clear All;
 * - Pressing Escape closes the popover and restores focus to the trigger pill;
 * - Switching sessions immediately clears displayed grants, aborts any in-flight
 *   GET via `AbortController`, and guards responses with a monotonic `requestGeneration`;
 * - HTTP 409 CAS conflicts trigger an automatic reload;
 * - Service/network/auth errors display an explicit unavailable state (never disguised as 0);
 * - Multi-tab live sync subscribes to `dsh-sora/session-grants-changed`, window focus,
 *   document visibilitychange, and connection reconnects;
 * - Strictly ZERO browser persistence (`localStorage` / `sessionStorage` / `indexedDB` / cookies);
 * - Respects `html[data-motion="off"]`.
 *
 * @module @dsh-sora/dsh-session-grants/client
 */

import {
  resolveLocale,
  SESSION_GRANTS_MESSAGES,
  t,
  type SessionGrantsLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export {
  resolveLocale,
  SESSION_GRANTS_MESSAGES,
  t,
  type SessionGrantsLocaleKey,
  type SupportedLocale,
} from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale', 'remote'] as const
export const NS = 'dsh-sora-session-grants'
export const COMPOSER_LEFT_SLOT = 'conversation.input.left'
export const PILL_SLOT_ID = 'dsh-sora-session-grants'
export const SESSION_GRANTS_CHANGED_EVENT = 'dsh-sora/session-grants-changed'

export const API_GRANTS_URL = './api/dsh-sora/session-grants'
export const API_REVOKE_URL = './api/dsh-sora/session-grants/revoke'
export const API_CLEAR_URL = './api/dsh-sora/session-grants/clear'
export const GRANTS_HEADER = 'X-DSH-Sora-Grants'
export const GRANTS_CSRF_HEADER = 'X-DSH-Sora-Grants-CSRF'

export interface PublicSessionGrantItem {
  readonly grantId: string
  readonly kind: 'edit' | 'exec'
  readonly source: 'pre-execute' | 'sandbox-escalation'
  readonly toolName: 'write' | 'edit' | 'bash' | 'pwsh'
  readonly scopeLabel: string
  readonly effectiveMode: string
  readonly requestedMode: string
  readonly createdAt: number
}

export interface SessionGrantsSnapshotPayload {
  readonly ok: true
  readonly sessionId: string
  readonly instanceId: string
  readonly epoch: number
  readonly revision: number
  readonly preset?: string
  readonly sandboxMode?: string
  readonly csrfToken?: string
  readonly grants: readonly PublicSessionGrantItem[]
}

export interface SessionGrantsChangedWireEvent {
  readonly sessionId?: string
  readonly instanceId?: string
  readonly epoch?: number
  readonly revision?: number
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useRef<T>(initial: T): { current: T }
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

interface LocaleServiceLike {
  register?(ns: string, dict: Record<string, Record<string, string>>): (() => void) | void
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
  subscribe?: (listener: () => void) => () => void
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

interface RemoteServiceLike {
  $on?(event: string, listener: (payload: SessionGrantsChangedWireEvent) => void): (() => void) | void
}

interface ConnectionLike {
  readonly generation?: {
    subscribe?(listener: () => void): () => void
  }
}

export interface SessionGrantsClientContext {
  readonly slots: SlotRegistryLike
  readonly locale?: LocaleServiceLike
  readonly remote?: RemoteServiceLike
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: { get?(serviceName: string): unknown }
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

const STYLE_TAG_ID = '@dsh-sora/dsh-session-grants/styles'

const SESSION_GRANTS_CSS = `
.dsh-sg-wrap{position:relative;display:inline-flex;align-items:center}
.dsh-sg-pill{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-subtle,transparent);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.dsh-sg-pill:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}
.dsh-sg-pill[data-has-grants="true"]{border-color:var(--dsw-alias-state-warn-secondary,rgba(217,119,6,.5));color:var(--dsw-alias-label-primary,inherit)}
.dsh-sg-pill[data-status="unavailable"]{border-color:var(--dsw-alias-state-error-secondary,rgba(220,38,38,.45));color:var(--dsw-alias-state-error-primary,#dc2626)}
.dsh-sg-dot{width:6px;height:6px;border-radius:50%;flex-shrink:0;background:var(--dsw-alias-label-tertiary,#9ca3af)}
.dsh-sg-pill[data-has-grants="true"] .dsh-sg-dot{background:var(--dsw-alias-state-warn-primary,#d97706)}
.dsh-sg-pill[data-status="unavailable"] .dsh-sg-dot{background:var(--dsw-alias-state-error-primary,#dc2626)}
.dsh-sg-popover{position:absolute;left:0;bottom:calc(100% + 8px);z-index:1200;width:360px;max-width:min(360px,calc(100vw - 32px));border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-specific-input-major,var(--dsw-alias-bg-primary,#1e1e22));color:var(--dsw-alias-label-primary,inherit);box-shadow:0 6px 20px rgba(0,0,0,.22);display:flex;flex-direction:column;overflow:hidden}
.dsh-sg-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:12px 14px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dsh-sg-title{font-size:13px;font-weight:600;line-height:18px;margin:0}
.dsh-sg-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#9ca3af);margin:2px 0 0}
.dsh-sg-close{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#9ca3af);cursor:pointer;font-size:14px;line-height:1;padding:2px 6px;border-radius:6px}
.dsh-sg-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit)}
.dsh-sg-list{max-height:240px;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.dsh-sg-empty{padding:14px 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#9ca3af);text-align:center}
.dsh-sg-error{padding:12px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#dc2626);display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center}
.dsh-sg-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-subtle,rgba(128,128,128,.06))}
.dsh-sg-row-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}
.dsh-sg-badges{display:flex;align-items:center;flex-wrap:wrap;gap:4px}
.dsh-sg-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;line-height:15px;background:var(--dsw-alias-bg-secondary,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,inherit)}
.dsh-sg-scope{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:16px;word-break:break-all;color:var(--dsw-alias-label-primary,inherit)}
.dsh-sg-meta{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,#9ca3af)}
.dsh-sg-btn{height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:transparent;color:var(--dsw-alias-label-primary,inherit);font-size:11px;font-weight:500;cursor:pointer;flex-shrink:0}
.dsh-sg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(220,38,38,.12));color:var(--dsw-alias-state-error-primary,#dc2626);border-color:transparent}
.dsh-sg-btn:disabled{opacity:.5;cursor:default}
.dsh-sg-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dsh-sg-notice{font-size:11px;color:var(--dsw-alias-label-secondary,#9ca3af);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
html[data-motion="off"] .dsh-sg-pill,html[data-motion="off"] .dsh-sg-popover,html[data-motion="off"] .dsh-sg-btn{animation:none!important;transition:none!important}
`

function ensureStylesInjected(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = '@dsh-sora/dsh-session-grants'
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = SESSION_GRANTS_CSS
  document.head.appendChild(tag)
}

function readActiveLocale(localeSvc?: LocaleServiceLike): SupportedLocale {
  try {
    const snap = localeSvc?.getSnapshot?.()
    if (typeof snap === 'string') return resolveLocale(snap)
    if (snap && typeof snap === 'object') {
      return resolveLocale(snap.active ?? snap.locale)
    }
  } catch { /* ignore */ }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return resolveLocale(navigator.language)
  }
  return 'en'
}

export async function fetchSessionGrants(
  sessionId: string,
  signal?: AbortSignal,
  fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<
  | { readonly kind: 'ok'; readonly data: SessionGrantsSnapshotPayload }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable'; readonly status: number }
> {
  const url = `${API_GRANTS_URL}?sessionId=${encodeURIComponent(sessionId)}`
  const res = await fetchFn(url, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { [GRANTS_HEADER]: '1' },
    ...(signal ? { signal } : {}),
  })
  if (res.status === 404) {
    return { kind: 'not-found' }
  }
  if (!res.ok) {
    return { kind: 'unavailable', status: res.status }
  }
  const data = await res.json() as SessionGrantsSnapshotPayload
  if (!data || data.ok !== true || !Array.isArray(data.grants)) {
    return { kind: 'unavailable', status: 500 }
  }
  return { kind: 'ok', data }
}

export async function postSessionGrantRevoke(
  payload: {
    readonly sessionId: string
    readonly instanceId: string
    readonly epoch: number
    readonly revision: number
    readonly grantId: string
  },
  csrfToken: string,
  fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<
  | { readonly kind: 'ok'; readonly data: SessionGrantsSnapshotPayload }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable'; readonly status: number }
> {
  const res = await fetchFn(API_REVOKE_URL, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      [GRANTS_HEADER]: '1',
      [GRANTS_CSRF_HEADER]: csrfToken,
    },
    body: JSON.stringify(payload),
  })
  if (res.status === 409) return { kind: 'conflict' }
  if (res.status === 404) return { kind: 'not-found' }
  if (!res.ok) return { kind: 'unavailable', status: res.status }
  const data = await res.json() as SessionGrantsSnapshotPayload
  if (!data || data.ok !== true || !Array.isArray(data.grants)) {
    return { kind: 'unavailable', status: 500 }
  }
  return { kind: 'ok', data }
}

export async function postSessionGrantsClear(
  payload: {
    readonly sessionId: string
    readonly instanceId: string
    readonly epoch: number
    readonly revision: number
  },
  csrfToken: string,
  fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
): Promise<
  | { readonly kind: 'ok'; readonly data: SessionGrantsSnapshotPayload }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable'; readonly status: number }
> {
  const res = await fetchFn(API_CLEAR_URL, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      [GRANTS_HEADER]: '1',
      [GRANTS_CSRF_HEADER]: csrfToken,
    },
    body: JSON.stringify(payload),
  })
  if (res.status === 409) return { kind: 'conflict' }
  if (res.status === 404) return { kind: 'not-found' }
  if (!res.ok) return { kind: 'unavailable', status: res.status }
  const data = await res.json() as SessionGrantsSnapshotPayload
  if (!data || data.ok !== true || !Array.isArray(data.grants)) {
    return { kind: 'unavailable', status: 500 }
  }
  return { kind: 'ok', data }
}

interface SyncHub {
  subscribe(listener: (sessionId?: string) => void): () => void
  notify(sessionId?: string): void
}

function createSyncHub(): SyncHub {
  const listeners = new Set<(sessionId?: string) => void>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify(sessionId) {
      for (const listener of [...listeners]) {
        try { listener(sessionId) } catch { /* ignore */ }
      }
    },
  }
}

export interface SessionGrantsPillProps {
  readonly sessionId?: string
  readonly localeSvc?: LocaleServiceLike
  readonly syncHub?: SyncHub
  readonly fetchFn?: FetchLike
}

export function SessionGrantsPill(props: SessionGrantsPillProps): unknown {
  const React = getReact()
  const { sessionId, localeSvc, syncHub, fetchFn } = props
  const [locale, setLocale] = React.useState<SupportedLocale>(() => readActiveLocale(localeSvc))
  const [open, setOpen] = React.useState<boolean>(false)
  const [status, setStatus] = React.useState<'idle' | 'ready' | 'unavailable'>('idle')
  const [snapshot, setSnapshot] = React.useState<SessionGrantsSnapshotPayload | null>(null)
  const [busyKey, setBusyKey] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string>('')

  const wrapRef = React.useRef<HTMLElement | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const generationRef = React.useRef<number>(0)
  const abortRef = React.useRef<AbortController | null>(null)
  const mountedRef = React.useRef<boolean>(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  React.useEffect(() => {
    setLocale(readActiveLocale(localeSvc))
    if (typeof localeSvc?.subscribe === 'function') {
      return localeSvc.subscribe(() => {
        if (mountedRef.current) setLocale(readActiveLocale(localeSvc))
      })
    }
    return undefined
  }, [localeSvc])

  const loadSnapshot = React.useCallback((targetSessionId: string | undefined) => {
    abortRef.current?.abort()
    abortRef.current = null
    generationRef.current += 1
    const gen = generationRef.current

    if (!targetSessionId) {
      setSnapshot(null)
      setStatus('ready')
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    const doFetch = fetchFn ?? globalThis.fetch.bind(globalThis)

    void fetchSessionGrants(targetSessionId, controller.signal, doFetch).then((result) => {
      if (!mountedRef.current || generationRef.current !== gen) return
      if (result.kind === 'ok') {
        setSnapshot(result.data)
        setStatus('ready')
      } else if (result.kind === 'not-found') {
        setSnapshot(null)
        setStatus('ready')
      } else {
        setSnapshot(null)
        setStatus('unavailable')
      }
    }).catch((err: unknown) => {
      if (!mountedRef.current || generationRef.current !== gen) return
      if ((err as { name?: string } | null)?.name === 'AbortError') return
      setSnapshot(null)
      setStatus('unavailable')
    })
  }, [fetchFn])

  // On session switch: immediately clear displayed list, close popover, abort previous GET, re-fetch
  React.useEffect(() => {
    setOpen(false)
    setSnapshot(null)
    setNotice('')
    setBusyKey(null)
    loadSnapshot(sessionId)
  }, [sessionId, loadSnapshot])

  // Subscribe to multi-tab remote event, reconnect, window focus, and visibilitychange
  React.useEffect(() => {
    if (!sessionId) return undefined
    const onRefresh = (changedSessionId?: string): void => {
      if (changedSessionId === undefined || changedSessionId === sessionId) {
        loadSnapshot(sessionId)
      }
    }
    const offHub = syncHub?.subscribe(onRefresh)
    const onFocus = (): void => { loadSnapshot(sessionId) }
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        loadSnapshot(sessionId)
      }
    }
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      offHub?.()
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [sessionId, syncHub, loadSnapshot])

  // Escape closes popover and restores focus to trigger; outside pointerdown closes popover
  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && wrapRef.current && !wrapRef.current.contains(target)) {
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open])

  if (!sessionId) return null

  const grants = snapshot?.grants ?? []
  const isUnavailable = status === 'unavailable'
  const pillLabel = isUnavailable
    ? t(locale, 'pill.unavailable')
    : t(locale, 'pill.label', { count: grants.length })

  const handleRevoke = (grantId: string): void => {
    if (!snapshot || !snapshot.csrfToken || busyKey !== null) return
    setBusyKey(grantId)
    setNotice('')
    const doFetch = fetchFn ?? globalThis.fetch.bind(globalThis)
    const reqSessionId = sessionId
    void postSessionGrantRevoke(
      {
        sessionId: reqSessionId,
        instanceId: snapshot.instanceId,
        epoch: snapshot.epoch,
        revision: snapshot.revision,
        grantId,
      },
      snapshot.csrfToken,
      doFetch,
    ).then((res) => {
      if (!mountedRef.current || reqSessionId !== sessionId) return
      setBusyKey(null)
      if (res.kind === 'ok') {
        setSnapshot(res.data)
        setStatus('ready')
      } else if (res.kind === 'conflict') {
        setNotice(t(locale, 'popover.conflictReloaded'))
        loadSnapshot(sessionId)
      } else if (res.kind === 'not-found') {
        loadSnapshot(sessionId)
      } else {
        setStatus('unavailable')
      }
    }).catch(() => {
      if (!mountedRef.current) return
      setBusyKey(null)
      setStatus('unavailable')
    })
  }

  const handleClearAll = (): void => {
    if (!snapshot || !snapshot.csrfToken || busyKey !== null) return
    setBusyKey('__clear__')
    setNotice('')
    const doFetch = fetchFn ?? globalThis.fetch.bind(globalThis)
    const reqSessionId = sessionId
    void postSessionGrantsClear(
      {
        sessionId: reqSessionId,
        instanceId: snapshot.instanceId,
        epoch: snapshot.epoch,
        revision: snapshot.revision,
      },
      snapshot.csrfToken,
      doFetch,
    ).then((res) => {
      if (!mountedRef.current || reqSessionId !== sessionId) return
      setBusyKey(null)
      if (res.kind === 'ok') {
        setSnapshot(res.data)
        setStatus('ready')
      } else if (res.kind === 'conflict') {
        setNotice(t(locale, 'popover.conflictReloaded'))
        loadSnapshot(sessionId)
      } else if (res.kind === 'not-found') {
        loadSnapshot(sessionId)
      } else {
        setStatus('unavailable')
      }
    }).catch(() => {
      if (!mountedRef.current) return
      setBusyKey(null)
      setStatus('unavailable')
    })
  }

  const h = React.createElement
  const kindLabel = (kind: 'edit' | 'exec'): string =>
    t(locale, kind === 'edit' ? 'kind.edit' : 'kind.exec')
  const sourceLabel = (src: 'pre-execute' | 'sandbox-escalation'): string =>
    t(locale, src === 'pre-execute' ? 'source.pre-execute' : 'source.sandbox-escalation')

  return h(
    'div',
    {
      ref: wrapRef,
      className: 'dsh-sg-wrap',
      'data-session-grants-root': 'true',
      'data-session-id': sessionId,
    },
    h(
      'button',
      {
        ref: triggerRef,
        type: 'button',
        className: 'dsh-sg-pill',
        'data-session-grants-pill': 'true',
        'data-grant-count': String(grants.length),
        'data-has-grants': grants.length > 0 ? 'true' : 'false',
        'data-status': status,
        'aria-label': t(locale, 'pill.aria'),
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => {
          setOpen((prev) => {
            const next = !prev
            if (next) loadSnapshot(sessionId)
            return next
          })
        },
      },
      h('span', { className: 'dsh-sg-dot', 'aria-hidden': 'true' }),
      h('span', null, pillLabel),
    ),
    open
      ? h(
          'div',
          {
            className: 'dsh-sg-popover',
            role: 'dialog',
            'aria-label': t(locale, 'popover.title'),
            'data-session-grants-popover': 'true',
          },
          h(
            'div',
            { className: 'dsh-sg-head' },
            h(
              'div',
              null,
              h('h4', { className: 'dsh-sg-title' }, t(locale, 'popover.title')),
              h('p', { className: 'dsh-sg-sub' }, t(locale, 'popover.subtitle')),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-sg-close',
                'data-session-grants-close': 'true',
                'aria-label': t(locale, 'popover.close'),
                onClick: () => {
                  setOpen(false)
                  triggerRef.current?.focus()
                },
              },
              '×',
            ),
          ),
          isUnavailable
            ? h(
                'div',
                { className: 'dsh-sg-error', 'data-session-grants-unavailable': 'true' },
                h('div', null, t(locale, 'popover.unavailable')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-sg-btn',
                    'data-session-grants-retry': 'true',
                    onClick: () => { loadSnapshot(sessionId) },
                  },
                  t(locale, 'popover.retry'),
                ),
              )
            : grants.length === 0
              ? h('div', { className: 'dsh-sg-empty', 'data-session-grants-empty': 'true' }, t(locale, 'popover.empty'))
              : h(
                  'div',
                  { className: 'dsh-sg-list', 'data-session-grants-list': 'true' },
                  ...grants.map((g) =>
                    h(
                      'div',
                      {
                        key: g.grantId,
                        className: 'dsh-sg-row',
                        'data-grant-row': g.grantId,
                        'data-grant-kind': g.kind,
                        'data-grant-tool': g.toolName,
                      },
                      h(
                        'div',
                        { className: 'dsh-sg-row-main' },
                        h(
                          'div',
                          { className: 'dsh-sg-badges' },
                          h('span', { className: 'dsh-sg-badge' }, kindLabel(g.kind)),
                          h('span', { className: 'dsh-sg-badge' }, sourceLabel(g.source)),
                          h('span', { className: 'dsh-sg-badge' }, g.toolName),
                        ),
                        h('div', { className: 'dsh-sg-scope', 'data-grant-scope': 'true' }, g.scopeLabel),
                        h(
                          'div',
                          { className: 'dsh-sg-meta' },
                          t(locale, 'mode.target', { mode: g.requestedMode }),
                        ),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-sg-btn',
                          'data-grant-revoke': g.grantId,
                          disabled: busyKey !== null || !snapshot?.csrfToken,
                          onClick: () => { handleRevoke(g.grantId) },
                        },
                        busyKey === g.grantId ? t(locale, 'popover.revoking') : t(locale, 'popover.revoke'),
                      ),
                    ),
                  ),
                ),
          h(
            'div',
            { className: 'dsh-sg-foot' },
            h('span', { className: 'dsh-sg-notice', 'data-session-grants-notice': 'true' }, notice),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-sg-btn',
                'data-session-grants-clear': 'true',
                disabled: isUnavailable || busyKey !== null || !snapshot?.csrfToken,
                onClick: handleClearAll,
              },
              busyKey === '__clear__' ? t(locale, 'popover.clearing') : t(locale, 'popover.clearAll'),
            ),
          ),
        )
      : null,
  )
}

export function apply(ctx: SessionGrantsClientContext): () => void {
  ensureStylesInjected()

  const disposers: Array<() => void> = []
  const addDisposer = (fn: (() => void) | void): void => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  if (ctx.locale && typeof ctx.locale.register === 'function') {
    const reg = ctx.locale.register(NS, {
      zh: { ...SESSION_GRANTS_MESSAGES.zh },
      en: { ...SESSION_GRANTS_MESSAGES.en },
    })
    addDisposer(reg)
  }

  const syncHub = createSyncHub()

  if (ctx.remote && typeof ctx.remote.$on === 'function') {
    addDisposer(ctx.remote.$on(SESSION_GRANTS_CHANGED_EVENT, (payload) => {
      syncHub.notify(typeof payload?.sessionId === 'string' ? payload.sessionId : undefined)
    }))
  }

  try {
    const conn = (ctx.get?.('connection') ?? ctx.reflect?.get?.('connection')) as ConnectionLike | undefined
    if (conn?.generation && typeof conn.generation.subscribe === 'function') {
      addDisposer(conn.generation.subscribe(() => {
        syncHub.notify(undefined)
      }))
    }
  } catch { /* connection optional in standalone unit tests */ }

  ctx.slots.inject(COMPOSER_LEFT_SLOT, () =>
    ctx.slots.register(
      {
        name: COMPOSER_LEFT_SLOT,
        id: PILL_SLOT_ID,
        order: 50,
        inject: (sessionId: string | undefined) => ({
          sessionId,
          localeSvc: ctx.locale,
          syncHub,
        }),
      },
      SessionGrantsPill,
    ),
  )

  const disposeAll = (): void => {
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll, 'dsh-sora-session-grants: client cleanup')
  }
  return disposeAll
}

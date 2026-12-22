/**
 * Accessible "Manage Additional Folders" modal for Mode A workspaces.
 *
 * - Displays the read-only primary workspace directory (`主目录` / `Primary`).
 * - Lists currently mounted additional directories with individual Remove buttons.
 * - Supports BOTH native desktop shell directory picking
 *   (`GET /__dsh_sora/api/bridge-config` -> `POST /__dsh_sora/api/pick-directory`
 *   with `X-DSH-Sora-Bridge: 1` and `X-DSH-Sora-CSRF`) AND manual absolute path
 *   input fallback for pure-Web sessions.
 * - Persists via `POST` / `DELETE ./api/dsh-sora/workspace-additional-dirs`,
 *   adapts to all 10 light/dark themes and `data-motion="off"`, closes on `Esc`
 *   or scrim click, and restores keyboard focus on close.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/additional-dirs-modal
 */

import { t, type SupportedLocale } from './locales.ts'
import { ICONS, IconSvg, getReact, getReactDom } from './react-bridge.ts'
import type { AdditionalDirsModalTarget } from './sidebar-state-bus.ts'

export const API_ADDITIONAL_DIRS_URL = './api/dsh-sora/workspace-additional-dirs'
export const BRIDGE_CONFIG_URL = '/__dsh_sora/api/bridge-config'
export const PICK_DIRECTORY_URL = '/__dsh_sora/api/pick-directory'
export const BRIDGE_HEADER_NAME = 'X-DSH-Sora-Bridge'
export const CSRF_HEADER_NAME = 'X-DSH-Sora-CSRF'
export const MAX_ADDITIONAL_DIRS_UI_CAP = 20

export interface BridgePickProbe {
  readonly supported: boolean
  readonly csrfToken?: string
}

export interface BridgePickResult {
  readonly supported: boolean
  readonly canceled: boolean
  readonly path?: string
  readonly error?: string
}

export type ClientFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<{
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
}>

function resolveFetch(fetchImpl?: ClientFetchLike): ClientFetchLike | undefined {
  if (fetchImpl) return fetchImpl
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis) as unknown as ClientFetchLike
  }
  return undefined
}

export async function probeDesktopDirectoryPicker(
  fetchImpl?: ClientFetchLike,
): Promise<BridgePickProbe> {
  const fn = resolveFetch(fetchImpl)
  if (!fn) return { supported: false }
  try {
    const resp = await fn(BRIDGE_CONFIG_URL, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { [BRIDGE_HEADER_NAME]: '1' },
    })
    if (!resp.ok) return { supported: false }
    const data = (await resp.json().catch(() => null)) as {
      readonly ok?: boolean
      readonly csrfToken?: string
      readonly capabilities?: { readonly pickDirectory?: boolean }
    } | null
    const token = typeof data?.csrfToken === 'string' && data.csrfToken.length > 0
      ? data.csrfToken
      : undefined
    const supported = Boolean(data?.ok && token && data?.capabilities?.pickDirectory)
    return supported ? { supported: true, csrfToken: token } : { supported: false }
  } catch {
    return { supported: false }
  }
}

export async function pickAdditionalDirectoryViaBridge(
  title: string,
  fetchImpl?: ClientFetchLike,
): Promise<BridgePickResult> {
  const fn = resolveFetch(fetchImpl)
  if (!fn) return { supported: false, canceled: false }
  const probed = await probeDesktopDirectoryPicker(fn)
  if (!probed.supported || !probed.csrfToken) {
    return { supported: false, canceled: false }
  }
  try {
    const resp = await fn(PICK_DIRECTORY_URL, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        [BRIDGE_HEADER_NAME]: '1',
        [CSRF_HEADER_NAME]: probed.csrfToken,
      },
      body: JSON.stringify({ title }),
    })
    if (resp.status === 404 || resp.status === 501) {
      return { supported: false, canceled: false }
    }
    const data = (await resp.json().catch(() => null)) as {
      readonly ok?: boolean
      readonly canceled?: boolean
      readonly cancelled?: boolean
      readonly path?: string
      readonly error?: string
    } | null
    if (!resp.ok || !data?.ok) {
      return {
        supported: true,
        canceled: false,
        error: typeof data?.error === 'string' && data.error.trim()
          ? data.error.trim()
          : `HTTP ${resp.status}`,
      }
    }
    const rawPath = typeof data.path === 'string' ? data.path : ''
    if (rawPath.length > 0 && /[\x00-\x1f\x7f]/.test(rawPath)) {
      return {
        supported: true,
        canceled: false,
        error: 'Selected path contains invalid control characters',
      }
    }
    const trimmed = rawPath.trim()
    return {
      supported: true,
      canceled: Boolean(data.canceled || data.cancelled || !trimmed),
      ...(trimmed ? { path: trimmed } : {}),
    }
  } catch (err) {
    return {
      supported: false,
      canceled: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export interface AdditionalDirsModalProps {
  readonly open: boolean
  readonly target: AdditionalDirsModalTarget | null
  readonly dirs: readonly string[]
  readonly locale: SupportedLocale
  readonly fetchImpl?: ClientFetchLike
  readonly fallbackPickDirectory?: () => Promise<string | { path?: string } | null | undefined>
  readonly onDirsUpdated: (workspaceId: string, nextDirs: readonly string[]) => void
  readonly onClose: () => void
}

export function AdditionalDirsModal(props: AdditionalDirsModalProps): unknown {
  const React = getReact()
  const { open, target, dirs, locale, fetchImpl, fallbackPickDirectory, onDirsUpdated, onClose } = props

  const [manualPath, setManualPath] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [picking, setPicking] = React.useState(false)
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
  const [bridgeSupported, setBridgeSupported] = React.useState<boolean | null>(null)
  const inputRef = React.useRef<HTMLInputElement | null>(null)

  React.useEffect(() => {
    if (!open || !target) return
    setManualPath('')
    setErrorMsg(null)
    let cancelled = false
    void probeDesktopDirectoryPicker(fetchImpl).then((res) => {
      if (!cancelled) {
        setBridgeSupported(res.supported || typeof fallbackPickDirectory === 'function')
      }
    })
    return () => {
      cancelled = true
    }
  }, [open, target?.workspaceId, fetchImpl, fallbackPickDirectory])

  React.useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose])

  if (!open || !target) return null

  const submitAddPath = async (rawPath: string): Promise<void> => {
    const trimmed = rawPath.trim()
    if (!trimmed || busy) return
    const fn = resolveFetch(fetchImpl)
    if (!fn) {
      setErrorMsg(t(locale, 'additionalDirs.requestFailed'))
      return
    }
    setBusy(true)
    setErrorMsg(null)
    try {
      const resp = await fn(API_ADDITIONAL_DIRS_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ workspaceId: target.workspaceId, path: trimmed }),
      })
      const data = (await resp.json().catch(() => null)) as {
        readonly dirs?: unknown
        readonly error?: unknown
      } | null
      if (!resp.ok) {
        setErrorMsg(
          typeof data?.error === 'string' && data.error.trim()
            ? data.error.trim()
            : t(locale, 'additionalDirs.requestFailed'),
        )
        return
      }
      if (Array.isArray(data?.dirs)) {
        const nextDirs = data.dirs.filter((d): d is string => typeof d === 'string')
        onDirsUpdated(target.workspaceId, nextDirs)
      }
      setManualPath('')
    } catch (err) {
      setErrorMsg(err instanceof Error && err.message ? err.message : t(locale, 'additionalDirs.requestFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveDir = async (dirPath: string): Promise<void> => {
    if (busy) return
    const fn = resolveFetch(fetchImpl)
    if (!fn) {
      setErrorMsg(t(locale, 'additionalDirs.requestFailed'))
      return
    }
    setBusy(true)
    setErrorMsg(null)
    try {
      const resp = await fn(API_ADDITIONAL_DIRS_URL, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ workspaceId: target.workspaceId, path: dirPath }),
      })
      const data = (await resp.json().catch(() => null)) as {
        readonly dirs?: unknown
        readonly error?: unknown
      } | null
      if (!resp.ok) {
        setErrorMsg(
          typeof data?.error === 'string' && data.error.trim()
            ? data.error.trim()
            : t(locale, 'additionalDirs.requestFailed'),
        )
        return
      }
      if (Array.isArray(data?.dirs)) {
        const nextDirs = data.dirs.filter((d): d is string => typeof d === 'string')
        onDirsUpdated(target.workspaceId, nextDirs)
      }
    } catch (err) {
      setErrorMsg(err instanceof Error && err.message ? err.message : t(locale, 'additionalDirs.requestFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleChooseFolder = async (): Promise<void> => {
    if (busy || picking) return
    setPicking(true)
    setErrorMsg(null)
    try {
      const bridgeRes = await pickAdditionalDirectoryViaBridge(
        t(locale, 'additionalDirs.pickDialogTitle'),
        fetchImpl,
      )
      if (bridgeRes.supported) {
        setBridgeSupported(true)
        if (bridgeRes.error) {
          setErrorMsg(bridgeRes.error)
          return
        }
        if (!bridgeRes.canceled && bridgeRes.path) {
          await submitAddPath(bridgeRes.path)
        }
        return
      }

      if (typeof fallbackPickDirectory === 'function') {
        const picked = await fallbackPickDirectory()
        const resolvedPath =
          typeof picked === 'string'
            ? picked.trim()
            : picked && typeof picked === 'object' && typeof picked.path === 'string'
              ? picked.path.trim()
              : ''
        if (resolvedPath) {
          await submitAddPath(resolvedPath)
        }
        return
      }

      setBridgeSupported(false)
      setErrorMsg(t(locale, 'additionalDirs.pickUnavailable'))
      inputRef.current?.focus()
    } finally {
      setPicking(false)
    }
  }

  const modalNode = React.createElement(
    'div',
    {
      className: 'dsh-ad-scrim',
      'data-additional-dirs-scrim': 'true',
      onMouseDown: (e: MouseEvent) => {
        if (e.target === e.currentTarget) {
          onClose()
        }
      },
    },
    React.createElement(
      'div',
      {
        className: 'dsh-ad-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t(locale, 'additionalDirs.modalTitle'),
        'data-additional-dirs-modal': 'true',
        'data-workspace-id': target.workspaceId,
      },
      React.createElement(
        'div',
        { className: 'dsh-ad-header' },
        React.createElement(
          'div',
          { className: 'dsh-ad-header-titles' },
          React.createElement('h3', { className: 'dsh-ad-title' }, t(locale, 'additionalDirs.modalTitle')),
          React.createElement('div', { className: 'dsh-ad-subtitle', title: target.title }, target.title),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-ad-close-btn',
            'data-additional-dirs-close': 'true',
            'aria-label': t(locale, 'additionalDirs.close'),
            title: t(locale, 'additionalDirs.close'),
            onClick: onClose,
          },
          IconSvg(React, 14, ICONS.close),
        ),
      ),
      React.createElement(
        'div',
        { className: 'dsh-ad-body' },
        React.createElement(
          'div',
          { className: 'dsh-ad-primary-row', 'data-additional-dirs-primary': 'true' },
          React.createElement('span', { className: 'dsh-ad-primary-tag' }, t(locale, 'additionalDirs.primaryLabel')),
          React.createElement('span', { className: 'dsh-ad-path', title: target.path }, target.path),
        ),
        React.createElement(
          'div',
          { className: 'dsh-ad-section-label' },
          t(locale, 'additionalDirs.listLabel', {
            count: dirs.length,
            max: MAX_ADDITIONAL_DIRS_UI_CAP,
          }),
        ),
        dirs.length === 0
          ? React.createElement(
              'div',
              { className: 'dsh-ad-empty', 'data-additional-dirs-empty': 'true' },
              t(locale, 'additionalDirs.empty'),
            )
          : React.createElement(
              'div',
              { className: 'dsh-ad-list', 'data-additional-dirs-list': 'true' },
              ...dirs.map((dir) =>
                React.createElement(
                  'div',
                  {
                    key: dir,
                    className: 'dsh-ad-item',
                    'data-additional-dir-item': dir,
                  },
                  React.createElement('span', { className: 'dsh-ad-path', title: dir }, dir),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ad-remove-btn',
                      'data-additional-dir-remove': dir,
                      disabled: busy || picking,
                      onClick: () => void handleRemoveDir(dir),
                    },
                    t(locale, 'additionalDirs.remove'),
                  ),
                ),
              ),
            ),
        React.createElement(
          'div',
          { className: 'dsh-ad-controls' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-ad-pick-btn',
              'data-additional-dir-pick': 'true',
              'data-pick-supported': bridgeSupported === false ? 'false' : 'true',
              disabled: busy || picking || dirs.length >= MAX_ADDITIONAL_DIRS_UI_CAP,
              onClick: () => void handleChooseFolder(),
            },
            IconSvg(React, 13, ICONS.folderPlus),
            React.createElement(
              'span',
              null,
              picking ? t(locale, 'additionalDirs.choosing') : t(locale, 'additionalDirs.chooseFolder'),
            ),
          ),
          React.createElement(
            'form',
            {
              className: 'dsh-ad-form',
              onSubmit: (e: Event) => {
                e.preventDefault()
                void submitAddPath(manualPath)
              },
            },
            React.createElement('input', {
              ref: inputRef,
              type: 'text',
              className: 'dsh-ad-input',
              'data-additional-dir-input': 'true',
              value: manualPath,
              disabled: busy || picking || dirs.length >= MAX_ADDITIONAL_DIRS_UI_CAP,
              placeholder: t(locale, 'additionalDirs.inputPlaceholder'),
              onChange: (e: Event) => {
                setManualPath((e.target as HTMLInputElement).value)
                if (errorMsg) setErrorMsg(null)
              },
            }),
            React.createElement(
              'button',
              {
                type: 'submit',
                className: 'dsh-ad-add-btn',
                'data-additional-dir-add': 'true',
                disabled: busy || picking || !manualPath.trim() || dirs.length >= MAX_ADDITIONAL_DIRS_UI_CAP,
              },
              busy ? t(locale, 'additionalDirs.adding') : t(locale, 'additionalDirs.add'),
            ),
          ),
        ),
        errorMsg
          ? React.createElement(
              'div',
              {
                className: 'dsh-ad-error',
                role: 'alert',
                'data-additional-dir-error': 'true',
              },
              errorMsg,
            )
          : null,
      ),
      React.createElement(
        'div',
        { className: 'dsh-ad-footer' },
        React.createElement('span', { className: 'dsh-ad-note' }, t(locale, 'additionalDirs.sandboxNote')),
      ),
    ),
  )

  const reactDom = getReactDom()
  if (reactDom?.createPortal && typeof document !== 'undefined' && document.body) {
    return reactDom.createPortal(modalNode, document.body)
  }
  return modalNode
}

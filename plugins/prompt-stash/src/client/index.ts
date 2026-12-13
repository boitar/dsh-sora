/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-prompt-stash`.
 *
 * Kettu-style Prompt Stash Drawer:
 * - Mounted in `conversation.input.overlay` (`scope: 'session'`) and portaled
 *   to `document.body` so docked composers never clip fixed positioning.
 * - Losslessly stashes & restores text, `@file`/`@session` references,
 *   `dsh-auto-paste` chips, quotes, `/` commands, images, and file attachments
 *   (including attachment-only drafts with zero text).
 * - D3 default restore mode: "Insert & Keep" (switchable to "Insert & Remove"
 *   or "Always Append"), appending safely with a blank line if the composer is
 *   already non-empty.
 * - D4 right-sidebar coexistence: ear tab hugs the main conversation column's
 *   right boundary; drawer overlays the 344px right-sidebar slot without
 *   unmounting it or squeezing the main conversation column.
 * - Strict zero-overflow card box model (`scrollWidth <= clientWidth`).
 * - Platform-adaptive shortcuts using `e.code === 'KeyS'` (skipping IME
 *   composition so macOS `⌥⇧S -> Í` works reliably).
 *
 * @module @dsh-sora/dsh-prompt-stash/client
 */

import type {
  PromptStashAttachment,
  PromptStashDraftReference,
  PromptStashDraftSnapshot,
  PromptStashItem,
} from '../store.ts'
import {
  PROMPT_STASH_MESSAGES,
  resolveLocale,
  t,
  type PromptStashLocaleKey,
  type SupportedLocale,
} from './locales.ts'

export {
  PROMPT_STASH_MESSAGES,
  resolveLocale,
  t,
  type PromptStashLocaleKey,
  type SupportedLocale,
} from './locales.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const SLOT_NAME = 'conversation.input.overlay'
export const PLUGIN_SLOT_ID = 'dsh-sora-prompt-stash'
export const LOCALE_NAMESPACE = 'promptStash'
export const API_ITEMS_URL = './api/dsh-sora/prompt-stash/items'
export const API_BLOBS_URL = './api/dsh-sora/prompt-stash/blobs'
export const RESTORE_MODE_STORAGE_KEY = 'dsh-sora.prompt-stash.restoreMode'
export const DRAWER_WIDTH_PX = 344

export type RestoreMode = 'keep' | 'pop' | 'append'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T
}

interface ReactDomLike {
  createPortal(children: unknown, container: Element): unknown
}

function getReact(): ReactLike {
  if (typeof __dshRequire === 'function') {
    return __dshRequire('react') as ReactLike
  }
  const g = globalThis as { __DSH_TEST_REACT__?: ReactLike }
  if (g.__DSH_TEST_REACT__) return g.__DSH_TEST_REACT__
  throw new Error('React runtime unavailable outside DSH client bundle')
}

function getReactDom(): ReactDomLike | null {
  try {
    if (typeof __dshRequire === 'function') {
      const mod = __dshRequire('react-dom') as ReactDomLike | undefined
      if (mod && typeof mod.createPortal === 'function') return mod
    }
  } catch {
    // fallback
  }
  const g = globalThis as { __DSH_TEST_REACT_DOM__?: ReactDomLike }
  return g.__DSH_TEST_REACT_DOM__ ?? null
}

interface LocaleServiceLike {
  register?(
    ns: string,
    langOrMap: string | Record<string, Record<string, string>>,
    dict?: Record<string, string>,
  ): (() => void) | void
  registerNamespace?(ns: string, messages: Record<string, Record<string, string>>): (() => void) | void
  current?: (() => string) | string
  locale?: string
  getSnapshot?: () => { readonly active?: string; readonly locale?: string } | string
}

interface SlotRegistryLike {
  inject(slotName: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

interface ComposerAttachmentLike {
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly file: File
  readonly previewUrl?: string
}

interface SessionInputShellLike {
  readonly draftSnapshot?: PromptStashDraftSnapshot
  setDraft?(draft: string | PromptStashDraftSnapshot): void
  addAttachments?(ids: readonly string[]): boolean
  removeAttachment?(id: string): boolean
  persistCurrentDraft?(): void
}

interface ConversationServiceLike {
  readonly input?: {
    for?(scope: unknown): SessionInputShellLike | undefined
  }
  resolveDraftAttachments?(ids: readonly string[]): readonly ComposerAttachmentLike[]
  createDrafts?(sessionId: string, files: readonly File[], uploadImages: boolean): readonly ComposerAttachmentLike[]
  releaseDraftAttachment?(id: string): void
  releaseDraftAttachments?(attachments: readonly ComposerAttachmentLike[]): void
}

interface SessionsServiceLike {
  scope?(sessionId: string): unknown
  binding?(sessionId: string): {
    readonly session?: {
      getSnapshot?(): { readonly subagent?: unknown }
    }
  } | undefined
}

interface InputStateSnapshotLike {
  readonly draft?: string
  readonly attachmentIds?: readonly string[]
  readonly phase?: string
  readonly occurrences?: readonly PromptStashDraftReference[]
}

interface InputActionsLike {
  setDraft?(draft: string | PromptStashDraftSnapshot): void
  persistDraft?(): void
  addAttachments?(ids: readonly string[]): boolean
  removeAttachment?(id: string): void
}

interface OverlaySlotProps {
  readonly sessionId?: string
  readonly useInput?: <T>(selector: (state: InputStateSnapshotLike | undefined) => T) => T
  readonly inputActions?: InputActionsLike
  readonly resolveDraftAttachments?: (ids: readonly string[]) => readonly ComposerAttachmentLike[]
  readonly removeAttachment?: (id: string) => void
  readonly addFiles?: (files: readonly File[]) => string | null
}

export interface RightbarHostElementsLike {
  readonly host: HTMLElement | null
  readonly target: HTMLElement | null
}

/**
 * Observe the rightbar host/target AND the stable parent layout container via
 * lightweight `childList` observation so when the host element itself is
 * replaced or recreated by its parent container, stale observers detach and
 * rebind cleanly to the newly mounted host (M2).
 */
export function observeRightbarHostLayout(options: {
  readonly findElements: () => RightbarHostElementsLike
  readonly nodeTouchesRightbar: (node: Node) => boolean
  readonly onLayoutChange: () => void
  readonly MutationObserverCtor?: typeof MutationObserver
  readonly ResizeObserverCtor?: typeof ResizeObserver
  readonly fallbackRoot?: Node | null
}): () => void {
  const MOCtor = options.MutationObserverCtor
    ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : undefined)
  const ROCtor = options.ResizeObserverCtor
    ?? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : undefined)

  let observedHost: HTMLElement | null = null
  let observedParent: HTMLElement | null = null
  let observedTarget: HTMLElement | null = null
  const ro = ROCtor ? new ROCtor(options.onLayoutChange) : null

  const attrFilter = ['style', 'data-rightbar-collapsed', 'data-sidebar-right-open', 'class']

  const bindObservers = () => {
    const { host, target } = options.findElements()
    const parent = host?.parentElement ?? null
    if (
      host === observedHost
      && target === observedTarget
      && parent === observedParent
      && observedHost !== null
    ) {
      return
    }
    mo?.disconnect()
    ro?.disconnect()
    observedHost = host
    observedParent = parent
    observedTarget = target
    if (host) {
      mo?.observe(host, {
        attributes: true,
        childList: true,
        subtree: false,
        attributeFilter: attrFilter,
      })
      if (parent && parent !== host) {
        // Lightweight shallow childList observer on the stable parent layout
        // container catches whole-host replacement or unmount/remount.
        mo?.observe(parent, {
          childList: true,
          subtree: false,
        })
      }
      if (target && target !== host) {
        mo?.observe(target, {
          attributes: true,
          subtree: false,
          attributeFilter: attrFilter,
        })
      }
      ro?.observe(host)
      if (target && target !== host) {
        ro?.observe(target)
      }
    } else {
      const rootNode = options.fallbackRoot !== undefined
        ? options.fallbackRoot
        : (typeof document !== 'undefined' ? document.body : null)
      if (rootNode) {
        mo?.observe(rootNode, {
          childList: true,
          subtree: true,
        })
      }
    }
  }

  const mo = MOCtor
    ? new MOCtor((records) => {
        if (!observedHost) {
          const found = records.some((rec) =>
            Array.from(rec.addedNodes).some(options.nodeTouchesRightbar),
          )
          if (!found) return
          bindObservers()
          options.onLayoutChange()
          return
        }
        if (observedHost && !observedHost.isConnected) {
          bindObservers()
          options.onLayoutChange()
          return
        }
        const relevant = records.some((rec) => {
          if (rec.type === 'attributes') return true
          if (observedParent && rec.target === observedParent) {
            for (const n of rec.removedNodes) {
              if (n === observedHost || options.nodeTouchesRightbar(n)) return true
            }
            for (const n of rec.addedNodes) {
              if (options.nodeTouchesRightbar(n)) return true
            }
            return false
          }
          for (const n of rec.addedNodes) {
            if (options.nodeTouchesRightbar(n)) return true
          }
          for (const n of rec.removedNodes) {
            if (options.nodeTouchesRightbar(n)) return true
          }
          return false
        })
        if (!relevant) return
        bindObservers()
        options.onLayoutChange()
      })
    : null

  bindObservers()
  return () => {
    mo?.disconnect()
    ro?.disconnect()
  }
}

export interface PromptStashClientContext {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly reflect?: { get?(name: string): unknown }
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
}

function safeGetService<T>(ctx: PromptStashClientContext, serviceName: string): T | undefined {
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const val = ctx.reflect.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore Cordis reflect error
  }
  if (!ctx.reflect) {
    return (ctx as unknown as Record<string, unknown>)[serviceName] as T | undefined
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
  } catch {
    // fallback
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
}

export function isMacPlatform(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.platform === 'darwin') {
    return true
  }
  if (typeof navigator !== 'undefined') {
    const plat = (navigator.platform || navigator.userAgent || '').toLowerCase()
    return plat.includes('mac') || plat.includes('darwin')
  }
  return false
}

export function canRestoreInPhase(phase: string | undefined): boolean {
  return phase === undefined || phase === 'plain' || phase === 'claimed'
}

/**
 * Keyboard shortcut matcher strictly inspecting `e.code === 'KeyS'` and
 * skipping IME composition (`e.isComposing`), avoiding macOS `⌥⇧S -> Í`.
 */
export function matchPromptStashShortcut(
  event: {
    readonly code?: string
    readonly metaKey?: boolean
    readonly ctrlKey?: boolean
    readonly altKey?: boolean
    readonly shiftKey?: boolean
    readonly isComposing?: boolean
  },
  isMac: boolean,
): 'toggle' | 'stash' | null {
  if (event.isComposing || event.code !== 'KeyS') return null
  if (isMac) {
    if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey) return 'toggle'
    if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey) return 'stash'
    return null
  }
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) return 'toggle'
  if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) return 'stash'
  return null
}

function textStartsWithCommandToken(text: string, token: string): boolean {
  const trimmed = token.trim()
  if (!trimmed) return false
  if (text === trimmed) return true
  return (
    text.startsWith(`${trimmed} `)
    || text.startsWith(`${trimmed}\t`)
    || text.startsWith(`${trimmed}\n`)
    || text.startsWith(`${trimmed}\r`)
  )
}

/**
 * Losslessly merge an incoming `DraftSnapshot` onto a non-empty current
 * `DraftSnapshot`, separating with a blank line (`\n\n`), preserving any
 * incoming slash command token (such as `/review`), and shifting all
 * `@reference` offsets accurately so chips remain intact.
 */
export function mergeDraftSnapshots(
  current: PromptStashDraftSnapshot | undefined,
  incoming: PromptStashDraftSnapshot,
): PromptStashDraftSnapshot {
  const curText = current?.text ?? ''
  const curRefs = current?.references ?? []
  const curQuotes = current?.quotes ?? []
  const curCommandToken = current?.command?.token?.trim() ?? ''
  const curHasAny = curText.length > 0 || curRefs.length > 0 || curQuotes.length > 0 || curCommandToken.length > 0

  if (!curHasAny) {
    return {
      text: incoming.text,
      references: [...incoming.references],
      ...(incoming.command ? { command: incoming.command } : {}),
      ...(incoming.quotes && incoming.quotes.length > 0 ? { quotes: [...incoming.quotes] } : {}),
    }
  }

  const incomingToken = incoming.command?.token?.trim() ?? ''
  const mergedQuotes = [...curQuotes, ...(incoming.quotes ?? [])]

  // If current has no text, no references, and no command (e.g., quotes only),
  // incoming occupies offset 0 so DSH's leading-command claim semantics stay intact.
  if (curText.length === 0 && curRefs.length === 0 && curCommandToken.length === 0) {
    let nextText = incoming.text
    let prefixShift = 0
    if (incomingToken && !textStartsWithCommandToken(incoming.text, incomingToken)) {
      const prefix = incoming.text.length > 0 ? `${incomingToken} ` : incomingToken
      nextText = `${prefix}${incoming.text}`
      prefixShift = prefix.length
    }
    const shiftedRefs = incoming.references.map((r) => ({
      ...r,
      offset: r.offset + prefixShift,
    }))
    return {
      text: nextText,
      references: shiftedRefs,
      ...(incoming.command ? { command: incoming.command } : {}),
      ...(mergedQuotes.length > 0 ? { quotes: mergedQuotes } : {}),
    }
  }

  // Current already has leading content or a leading command; attaching incoming.command
  // at offset 0 would overwrite current's prefix in DSH's restoreCommand(). Preserve
  // incoming's command token explicitly at the head of the appended segment instead.
  let incomingSegment = incoming.text
  let incomingPrefixShift = 0
  if (incomingToken && !textStartsWithCommandToken(incoming.text, incomingToken)) {
    const prefix = incoming.text.length > 0 ? `${incomingToken} ` : incomingToken
    incomingSegment = `${prefix}${incoming.text}`
    incomingPrefixShift = prefix.length
  }

  const sep = curText.length > 0 && incomingSegment.length > 0 ? '\n\n' : ''
  const shift = curText.length + sep.length + incomingPrefixShift
  const shiftedIncomingRefs = incoming.references.map((r) => ({
    ...r,
    offset: r.offset + shift,
  }))

  return {
    text: `${curText}${sep}${incomingSegment}`,
    references: [...curRefs, ...shiftedIncomingRefs],
    ...(current?.command ? { command: current.command } : {}),
    ...(mergedQuotes.length > 0 ? { quotes: mergedQuotes } : {}),
  }
}

export function computeEarRightOffsetPx(
  rightbarRect: { readonly left: number; readonly width: number } | null | undefined,
  viewportWidth: number,
  rightbarCollapsed: boolean = false,
): number {
  if (rightbarCollapsed || !rightbarRect || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return 0
  if (rightbarRect.width > 0 && rightbarRect.left > 0 && rightbarRect.left < viewportWidth) {
    return Math.max(0, Math.round(viewportWidth - rightbarRect.left))
  }
  return 0
}

function loadSavedRestoreMode(): RestoreMode {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(RESTORE_MODE_STORAGE_KEY) : null
    if (raw === 'keep' || raw === 'pop' || raw === 'append') return raw
  } catch {
    // ignore storage error
  }
  return 'keep'
}

function saveRestoreMode(mode: RestoreMode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RESTORE_MODE_STORAGE_KEY, mode)
    }
  } catch {
    // ignore storage error
  }
}

function formatAge(locale: SupportedLocale, iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return t(locale, 'age.justNow')
  const diff = Math.max(0, Date.now() - ms)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return t(locale, 'age.justNow')
  if (mins < 60) return t(locale, 'age.minutes', { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t(locale, 'age.hours', { count: hours })
  return t(locale, 'age.days', { count: Math.floor(hours / 24) })
}

function buildItemMetaSummary(locale: SupportedLocale, item: PromptStashItem): string {
  const parts: string[] = []
  const imgCount = item.attachments.filter((a) => a.kind === 'image').length
  const fileCount = item.attachments.filter((a) => a.kind !== 'image').length
  const refCount = item.draftSnapshot?.references?.length ?? 0
  const quoteCount = item.draftSnapshot?.quotes?.length ?? 0
  if (imgCount > 0) parts.push(t(locale, 'card.summaryImages', { count: imgCount }))
  if (fileCount > 0) parts.push(t(locale, 'card.summaryFiles', { count: fileCount }))
  if (refCount > 0) parts.push(t(locale, 'card.summaryRefs', { count: refCount }))
  if (quoteCount > 0) parts.push(t(locale, 'card.summaryQuotes', { count: quoteCount }))
  return parts.join(t(locale, 'card.summarySep'))
}

function pasteFilesFallback(files: readonly File[]): boolean {
  if (typeof document === 'undefined' || typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') {
    return false
  }
  const editor = document.querySelector<HTMLElement>('[data-composer-card] [contenteditable="true"], [contenteditable="true"]')
  if (!editor) return false
  try {
    const dt = new DataTransfer()
    for (const file of files) dt.items.add(file)
    const ev = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    })
    editor.focus()
    editor.dispatchEvent(ev)
    return true
  } catch {
    return false
  }
}

export interface RestoreTransactionDeps {
  readonly item: PromptStashItem
  readonly restoreMode: RestoreMode
  readonly sessionId?: string
  readonly inputState?: InputStateSnapshotLike
  readonly shell?: SessionInputShellLike
  readonly conversation?: ConversationServiceLike
  readonly sessions?: SessionsServiceLike
  readonly slotProps?: Pick<OverlaySlotProps, 'inputActions' | 'addFiles' | 'removeAttachment'>
  readonly fetchImpl?: typeof fetch
  readonly pasteFallback?: (files: readonly File[]) => boolean
}

/**
 * Two-phase transactional prompt restore:
 * - Stage 1 (read-only): fetch & assemble every attachment blob before mutating the composer.
 *   Any fetch failure aborts cleanly without touching the current draft (preventing duplicate text on retry).
 * - Stage 2 (rollback-safe): register attachments and apply draft snapshot; on any composer rejection
 *   or error, release newly created attachments and restore the original draft snapshot.
 * - Stage 3 (pop-only): delete the stashed item only after Stage 1 and Stage 2 both succeed.
 */
export async function restorePromptStashItemTransactionally(
  deps: RestoreTransactionDeps,
): Promise<{ readonly popped: boolean }> {
  const {
    item,
    restoreMode,
    sessionId,
    inputState,
    shell,
    conversation,
    sessions,
    slotProps,
    fetchImpl = fetch,
    pasteFallback = pasteFilesFallback,
  } = deps

  // Stage 1: Fetch all attachment blobs BEFORE modifying composer draft or attachments.
  const files: File[] = []
  for (const att of item.attachments) {
    const resp = await fetchImpl(`${API_BLOBS_URL}/${encodeURIComponent(att.sha256)}`, {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (!resp.ok) {
      throw new Error(`Blob fetch HTTP ${resp.status}`)
    }
    const buf = await resp.arrayBuffer()
    files.push(new File([buf], att.name, { type: att.mimeType || 'application/octet-stream' }))
  }

  // Stage 2: Capture pre-change composer snapshot and apply attachments + draft with full rollback.
  const targetSnapshot: PromptStashDraftSnapshot = item.draftSnapshot ?? {
    text: item.text,
    references: [],
  }
  const curRawSnapshot: PromptStashDraftSnapshot = shell?.draftSnapshot ?? {
    text: inputState?.draft ?? '',
    references: inputState?.occurrences ?? [],
  }
  const prevDraftSnapshot: PromptStashDraftSnapshot = {
    text: curRawSnapshot.text,
    references: curRawSnapshot.references.map((r) => ({ ...r })),
    ...(curRawSnapshot.command ? { command: { ...curRawSnapshot.command } } : {}),
    ...(curRawSnapshot.quotes && curRawSnapshot.quotes.length > 0
      ? { quotes: curRawSnapshot.quotes.map((q) => ({ ...q })) }
      : {}),
  }

  const curHasContent = prevDraftSnapshot.text.length > 0
    || prevDraftSnapshot.references.length > 0
    || (prevDraftSnapshot.quotes?.length ?? 0) > 0
    || Boolean(prevDraftSnapshot.command?.token?.trim())
  const targetHasContent = targetSnapshot.text.length > 0
    || targetSnapshot.references.length > 0
    || (targetSnapshot.quotes?.length ?? 0) > 0
    || Boolean(targetSnapshot.command?.token?.trim())

  const applyDraft = (draft: PromptStashDraftSnapshot): void => {
    if (shell?.setDraft) {
      shell.setDraft(draft)
    } else {
      slotProps?.inputActions?.setDraft?.(draft)
    }
    slotProps?.inputActions?.persistDraft?.()
  }

  let createdDrafts: readonly ComposerAttachmentLike[] = []
  let attachedDraftIds: readonly string[] = []
  let draftApplied = false

  const rollback = (): void => {
    for (const id of attachedDraftIds) {
      if (shell?.removeAttachment) {
        shell.removeAttachment(id)
      } else if (slotProps?.removeAttachment) {
        slotProps.removeAttachment(id)
      } else {
        slotProps?.inputActions?.removeAttachment?.(id)
      }
    }
    if (createdDrafts.length > 0) {
      if (typeof conversation?.releaseDraftAttachments === 'function') {
        conversation.releaseDraftAttachments(createdDrafts)
      } else {
        for (const d of createdDrafts) {
          conversation?.releaseDraftAttachment?.(d.id)
        }
      }
    }
    if (draftApplied) {
      try {
        applyDraft(prevDraftSnapshot)
      } catch {
        // Best-effort draft rollback
      }
    }
  }

  try {
    if (files.length > 0) {
      if (sessionId && typeof conversation?.createDrafts === 'function') {
        const ordinary = sessions?.binding?.(sessionId)?.session?.getSnapshot?.()?.subagent === null
        const drafts = conversation.createDrafts(sessionId, files, ordinary)
        createdDrafts = drafts
        const draftIds = drafts.map((d) => d.id)
        const added = shell?.addAttachments
          ? shell.addAttachments(draftIds)
          : (slotProps?.inputActions?.addAttachments ? slotProps.inputActions.addAttachments(draftIds) : false)
        if (!added) {
          throw new Error('Composer rejected restored attachments')
        }
        attachedDraftIds = draftIds
      } else if (typeof slotProps?.addFiles === 'function') {
        const err = slotProps.addFiles(files)
        if (err) throw new Error(err)
      } else {
        const pasted = pasteFallback(files)
        if (!pasted) throw new Error('Composer rejected restored attachments')
      }
    }

    if (targetHasContent) {
      const nextDraft = (curHasContent || restoreMode === 'append')
        ? mergeDraftSnapshots(prevDraftSnapshot, targetSnapshot)
        : targetSnapshot
      applyDraft(nextDraft)
      draftApplied = true
    }
  } catch (err) {
    rollback()
    throw err
  }

  // Stage 3: Delete stashed item only when pop mode is active and Stages 1-2 succeeded.
  if (restoreMode === 'pop') {
    const delResp = await fetchImpl(`${API_ITEMS_URL}/${encodeURIComponent(item.id)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    })
    return { popped: delResp.ok }
  }
  return { popped: false }
}

const STYLE_ID = 'dsh-sora-prompt-stash-styles'
const PROMPT_STASH_CSS = `
.dsh-ps-ear {
  position: fixed;
  top: 50%;
  transform: translateY(-50%);
  z-index: 44;
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  width: 28px;
  min-height: 60px;
  padding: 9px 4px;
  border-radius: 10px 0 0 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  border-right: 0;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsw-alias-label-secondary, #71717a);
  box-shadow: -3px 2px 12px rgba(0, 0, 0, 0.08);
  cursor: pointer;
  user-select: none;
  transition: background 0.14s ease, color 0.14s ease, width 0.14s ease, right 0.18s ease;
}
.dsh-ps-ear:hover {
  width: 32px;
  color: var(--dsw-alias-label-primary, #18181b);
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #f4f4f5));
}
.dsh-ps-ear-badge {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: var(--dsw-alias-label-on-color, #ffffff);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.dsh-ps-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: ${DRAWER_WIDTH_PX}px;
  max-width: calc(100vw - 16px);
  z-index: 46;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff));
  color: var(--dsw-alias-label-primary, #18181b);
  border-left: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  box-shadow: -8px 0 28px rgba(0, 0, 0, 0.14);
  font-size: 12.5px;
  user-select: none;
}
[data-windows-titlebar] .dsh-ps-drawer {
  top: var(--dsh-windows-titlebar-height, 0px);
}
.dsh-ps-drawer *,
.dsh-ps-drawer *::before,
.dsh-ps-drawer *::after {
  box-sizing: border-box;
}
.dsh-ps-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 12px 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18));
  flex-shrink: 0;
  min-width: 0;
}
.dsh-ps-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-ps-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-count {
  font-size: 11px;
  font-weight: 550;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.14));
  color: var(--dsw-alias-label-secondary, #71717a);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.dsh-ps-head-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.dsh-ps-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 27px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.dsh-ps-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12));
}
.dsh-ps-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dsh-ps-btn-primary {
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
  color: var(--dsw-alias-label-on-color, #ffffff);
  border-color: transparent;
}
.dsh-ps-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsw-alias-state-business-primary, #2b5ce6);
}
.dsh-ps-btn-icon {
  width: 27px;
  padding: 0;
}
.dsh-ps-subbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
  flex-shrink: 0;
  min-width: 0;
}
.dsh-ps-search {
  flex: 1 1 0;
  min-width: 0;
  height: 27px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 11.5px;
  user-select: text;
}
.dsh-ps-mode-select {
  height: 27px;
  max-width: 132px;
  padding: 0 6px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font-size: 11px;
  flex-shrink: 0;
}
.dsh-ps-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-ps-empty {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 28px 16px;
  gap: 10px;
}
.dsh-ps-empty-icon {
  width: 48px;
  height: 48px;
  border-radius: 13px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
  color: var(--dsw-alias-label-secondary, #71717a);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18));
}
.dsh-ps-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-ps-empty-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #71717a);
  max-width: 260px;
}
.dsh-ps-empty-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
  flex-wrap: wrap;
}
.dsh-ps-empty-actions .dsh-ps-btn {
  border-radius: 999px;
  padding: 0 13px;
  height: 30px;
}
.dsh-ps-composer-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  width: 100%;
  max-width: 100%;
  overflow: hidden;
}
.dsh-ps-input,
.dsh-ps-textarea {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font-size: 12px;
  font-family: inherit;
  user-select: text;
}
.dsh-ps-textarea {
  min-height: 82px;
  resize: vertical;
  line-height: 1.45;
}
.dsh-ps-card {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-base, rgba(128,128,128,0.03));
  transition: border-color 0.14s ease;
}
.dsh-ps-card:hover {
  border-color: var(--dsw-alias-border-l3, rgba(128,128,128,0.38));
}
.dsh-ps-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}
.dsh-ps-card-title {
  flex: 1 1 0;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-card-age {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.dsh-ps-card-preview {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, #52525b);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-width: 100%;
  min-width: 0;
  user-select: text;
}
.dsh-ps-thumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
.dsh-ps-thumb {
  width: 44px;
  height: 44px;
  border-radius: 6px;
  object-fit: cover;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.08));
  flex-shrink: 0;
  display: block;
}
.dsh-ps-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
.dsh-ps-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12));
  color: var(--dsw-alias-label-secondary, #52525b);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16));
}
.dsh-ps-chip-label {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-card-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
  min-width: 0;
}
.dsh-ps-card-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 7px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
  min-width: 0;
  max-width: 100%;
}
.dsh-ps-card-tools {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.dsh-ps-tool-btn {
  appearance: none;
  height: 25px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #71717a);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.dsh-ps-tool-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-ps-tool-btn-danger:hover {
  color: #dc2626;
  background: rgba(220, 38, 38, 0.1);
}
.dsh-ps-footer {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18));
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #71717a);
  flex-shrink: 0;
  min-width: 0;
}
.dsh-ps-toast {
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.14));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-shortcut-row {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`

function ensureStyles(doc: Document | undefined): void {
  if (!doc?.head) return
  let el = doc.getElementById(STYLE_ID)
  if (!el) {
    el = doc.createElement('style')
    el.id = STYLE_ID
    doc.head.appendChild(el)
  }
  if (el.textContent !== PROMPT_STASH_CSS) el.textContent = PROMPT_STASH_CSS
}

function StackedPaperIcon(React: ReactLike, size: number = 16): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 18 18',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('rect', { x: 3, y: 2.5, width: 10, height: 11.5, rx: 2 }),
    React.createElement('path', { d: 'M6 5.75h4.5' }),
    React.createElement('path', { d: 'M6 8.5h4.5' }),
    React.createElement('path', { d: 'M13 5.5h1.25A1.25 1.25 0 0 1 15.5 6.75v8A1.25 1.25 0 0 1 14.25 16h-7.5A1.25 1.25 0 0 1 5.5 14.75V14' }),
  )
}

interface LiveComposer {
  sessionId?: string
  snapshot: PromptStashDraftSnapshot
  ids: readonly string[]
  attachments: readonly ComposerAttachmentLike[]
  clear(ids: readonly string[]): void
}

export async function stashComposer(read: () => LiveComposer, fetchImpl = fetch): Promise<PromptStashItem | null> {
  const start = read()
  const fingerprint = JSON.stringify(start.snapshot)
  const snapshot: PromptStashDraftSnapshot = JSON.parse(fingerprint)
  const ids = [...start.ids]
  const resolvedAttachments = start.attachments.map(({ id, file, kind }) => ({ id, file, kind }))
  if (ids.length !== resolvedAttachments.length || ids.some((id, i) => id !== resolvedAttachments[i]?.id)) {
    throw new Error('Draft attachments are unavailable')
  }
  if (!snapshot.text.trim() && !snapshot.references?.length && !snapshot.quotes?.length && !ids.length) return null

  const uploadedAttachments: PromptStashAttachment[] = []
  for (const att of resolvedAttachments) {
    const bytes = await att.file.arrayBuffer()
    const putResp = await fetchImpl(API_BLOBS_URL, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    const putData = (await putResp.json()) as { ok?: boolean; sha256?: string; size?: number; error?: string }
    if (!putResp.ok || !putData?.ok || !putData.sha256) {
      throw new Error(putData?.error ?? `HTTP ${putResp.status}`)
    }
    uploadedAttachments.push({
      id: att.id,
      sha256: putData.sha256,
      kind: att.kind === 'image' ? 'image' : 'file',
      name: att.file.name || 'attachment',
      mimeType: att.file.type || 'application/octet-stream',
      size: typeof putData.size === 'number' ? putData.size : bytes.byteLength,
    })
  }

  const postResp = await fetchImpl(API_ITEMS_URL, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      text: snapshot.text,
      draftSnapshot: snapshot,
      attachments: uploadedAttachments,
    }),
  })
  const postData = (await postResp.json()) as { ok?: boolean; item?: PromptStashItem; error?: string }
  if (!postResp.ok || !postData?.ok || !postData.item) {
    throw new Error(postData?.error ?? `HTTP ${postResp.status}`)
  }

  const current = read()
  if (current.sessionId === start.sessionId && JSON.stringify(current.snapshot) === fingerprint
      && JSON.stringify(current.ids) === JSON.stringify(ids)
      && resolvedAttachments.every((att, i) => current.attachments[i]?.id === att.id && current.attachments[i]?.file === att.file)) {
    current.clear(uploadedAttachments.map(att => att.id))
  }
  return postData.item
}

function createPromptStashOverlay(ctx: PromptStashClientContext) {
  return function PromptStashOverlay(slotProps: OverlaySlotProps): unknown {
    const React = getReact()
    const ReactDOM = getReactDom()
    const locale = detectActiveLocale(ctx.locale)
    const isMac = isMacPlatform()

    const sessionId = slotProps?.sessionId
    const inputState = typeof slotProps?.useInput === 'function'
      ? slotProps.useInput((s) => s)
      : undefined

    const [open, setOpen] = React.useState(false)
    const [items, setItems] = React.useState<readonly PromptStashItem[]>([])
    const [loading, setLoading] = React.useState(false)
    const [stashing, setStashing] = React.useState(false)
    const [restoringId, setRestoringId] = React.useState<string | null>(null)
    const [restoreMode, setRestoreMode] = React.useState<RestoreMode>(() => loadSavedRestoreMode())
    const [searchQuery, setSearchQuery] = React.useState('')
    const [toast, setToast] = React.useState<string | null>(null)
    const [creatingNew, setCreatingNew] = React.useState(false)
    const [newTitle, setNewTitle] = React.useState('')
    const [newText, setNewText] = React.useState('')
    const [editingId, setEditingId] = React.useState<string | null>(null)
    const [editTitle, setEditTitle] = React.useState('')
    const [editText, setEditText] = React.useState('')
    const [earRightPx, setEarRightPx] = React.useState(0)

    const toastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const showToast = React.useCallback((msg: string) => {
      setToast(msg)
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
      toastTimerRef.current = setTimeout(() => {
        setToast(null)
        toastTimerRef.current = null
      }, 2800)
    }, [])

    const resolveServices = () => {
      const conversation = safeGetService<ConversationServiceLike>(ctx, 'conversation')
      const sessions = safeGetService<SessionsServiceLike>(ctx, 'sessions')
      let shell: SessionInputShellLike | undefined
      if (sessionId && conversation?.input?.for && sessions?.scope) {
        try {
          shell = conversation.input.for(sessions.scope(sessionId))
        } catch {
          shell = undefined
        }
      }
      return { conversation, sessions, shell }
    }

    const fetchItems = React.useCallback(async () => {
      setLoading(true)
      try {
        const resp = await fetch(API_ITEMS_URL, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (!resp.ok) return
        const data = (await resp.json()) as { ok?: boolean; items?: PromptStashItem[] }
        if (data?.ok && Array.isArray(data.items)) {
          setItems(data.items)
        }
      } catch {
        // non-fatal
      } finally {
        setLoading(false)
      }
    }, [])

    React.useEffect(() => {
      ensureStyles(typeof document !== 'undefined' ? document : undefined)
      void fetchItems()
      return () => {
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
      }
    }, [fetchItems])

    // Track main conversation column's right boundary so ear tab stays anchored
    // flush against the right-sidebar divider when right sidebar is open (D4).
    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof document === 'undefined') return
      const RIGHTBAR_SELECTOR =
        '[data-side="rightbar"], [data-rightbar-collapsed], [data-sidebar-right-open], [data-sidebar-right-panel]'

      const findRightbarElements = (): { host: HTMLElement | null; target: HTMLElement | null } => {
        const divider = document.querySelector<HTMLElement>('[data-side="rightbar"]')
        const collapsed = document.querySelector<HTMLElement>('[data-rightbar-collapsed]')
        const panel =
          document.querySelector<HTMLElement>('[data-sidebar-right-open]')
          ?? document.querySelector<HTMLElement>('[data-sidebar-right-panel]')
        const target = divider ?? panel ?? collapsed
        const host = collapsed ?? target?.parentElement ?? target ?? null
        return { host, target }
      }

      const measure = () => {
        const collapsed = document.querySelector('[data-rightbar-collapsed]') !== null
        if (collapsed) {
          setEarRightPx((prev) => (prev === 0 ? prev : 0))
          return
        }
        const divider = document.querySelector<HTMLElement>('[data-side="rightbar"]')
        const candidate =
          divider
          ?? document.querySelector<HTMLElement>('[data-sidebar-right-open]')
          ?? document.querySelector<HTMLElement>('[data-sidebar-right-panel]')
        let rect: { readonly left: number; readonly width: number } | null = null
        if (candidate) {
          const style = window.getComputedStyle(candidate)
          if (style.display !== 'none' && style.visibility !== 'hidden') {
            const r = candidate.getBoundingClientRect()
            if (r.height > 0 && (divider !== null || r.width > 4)) {
              rect = { left: r.left, width: Math.max(r.width, 1) }
            }
          }
        }
        const nextOffset = computeEarRightOffsetPx(rect, window.innerWidth, false)
        setEarRightPx((prev) => (prev === nextOffset ? prev : nextOffset))
      }

      let rafId: number | null = null
      const scheduleMeasure = () => {
        if (rafId !== null) return
        rafId = requestAnimationFrame(() => {
          rafId = null
          measure()
        })
      }

      const nodeTouchesRightbar = (node: Node): boolean => {
        if (node.nodeType !== 1) return false
        const el = node as Element
        return Boolean(el.matches?.(RIGHTBAR_SELECTOR) || el.querySelector?.(RIGHTBAR_SELECTOR))
      }

      const cleanup = observeRightbarHostLayout({
        findElements: findRightbarElements,
        nodeTouchesRightbar,
        onLayoutChange: scheduleMeasure,
      })

      measure()
      window.addEventListener('resize', scheduleMeasure)
      return () => {
        window.removeEventListener('resize', scheduleMeasure)
        cleanup()
        if (rafId !== null) cancelAnimationFrame(rafId)
      }
    }, [])

    const readComposer = (): LiveComposer => {
      const { conversation, shell } = resolveServices()
      const ids = inputState?.attachmentIds ?? []
      const resolve = slotProps?.resolveDraftAttachments ?? conversation?.resolveDraftAttachments?.bind(conversation)
      return {
        sessionId,
        snapshot: shell?.draftSnapshot ?? { text: inputState?.draft ?? '', references: inputState?.occurrences ?? [] },
        ids,
        attachments: ids.length && resolve ? resolve(ids) : [],
        clear(uploaded) {
          if (shell?.setDraft) shell.setDraft('')
          else slotProps?.inputActions?.setDraft?.('')
          for (const id of uploaded) {
            if (shell?.removeAttachment) shell.removeAttachment(id)
            else slotProps?.removeAttachment?.(id)
            conversation?.releaseDraftAttachment?.(id)
          }
          slotProps?.inputActions?.persistDraft?.()
        },
      }
    }
    const composerRef = React.useRef(readComposer)
    composerRef.current = readComposer
    const mounted = React.useRef(true)
    React.useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])

    const handleStashCurrent = React.useCallback(async () => {
      if (stashing) return
      setStashing(true)
      try {
        const item = await stashComposer(() => {
          const live = composerRef.current()
          return mounted.current ? live : { ...live, clear() {} }
        })
        if (!item) {
          showToast(t(locale, 'toast.stashedEmpty'))
          return
        }
        setItems(prev => [item, ...prev.filter(it => it.id !== item.id)])
        setOpen(true)
        showToast(t(locale, 'toast.stashed'))
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setStashing(false)
      }
    }, [stashing, inputState, locale, sessionId, showToast, slotProps])

    const stashCurrentRef = React.useRef(handleStashCurrent)
    stashCurrentRef.current = handleStashCurrent

    // Global keyboard shortcut listener (e.code === 'KeyS', skip IME composing)
    React.useEffect(() => {
      if (typeof window === 'undefined') return
      const onKeyDown = (e: KeyboardEvent) => {
        const action = matchPromptStashShortcut(e, isMac)
        if (!action) return
        e.preventDefault()
        e.stopPropagation()
        if (action === 'toggle') {
          setOpen((prev) => !prev)
        } else if (action === 'stash') {
          void stashCurrentRef.current()
        }
      }
      window.addEventListener('keydown', onKeyDown, true)
      return () => {
        window.removeEventListener('keydown', onKeyDown, true)
      }
    }, [isMac])

    const handleRestoreItem = async (item: PromptStashItem) => {
      if (restoringId !== null) return
      if (!canRestoreInPhase(inputState?.phase)) {
        showToast(t(locale, 'toast.restoreBlocked'))
        return
      }
      setRestoringId(item.id)
      try {
        const { conversation, sessions, shell } = resolveServices()
        const { popped } = await restorePromptStashItemTransactionally({
          item,
          restoreMode,
          sessionId,
          inputState,
          shell,
          conversation,
          sessions,
          slotProps,
        })
        if (restoreMode === 'pop') {
          if (popped) {
            setItems((prev) => prev.filter((it) => it.id !== item.id))
          }
          showToast(t(locale, 'toast.restoredPopped'))
        } else {
          showToast(t(locale, 'toast.restored'))
        }
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setRestoringId(null)
      }
    }

    const handleCreateManual = async () => {
      if (!newText.trim()) return
      try {
        const resp = await fetch(API_ITEMS_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            title: newTitle.trim() || undefined,
            text: newText,
          }),
        })
        const data = (await resp.json()) as { ok?: boolean; item?: PromptStashItem; error?: string }
        if (!resp.ok || !data?.ok || !data.item) {
          throw new Error(data?.error ?? `HTTP ${resp.status}`)
        }
        setItems((prev) => [data.item!, ...prev])
        setNewTitle('')
        setNewText('')
        setCreatingNew(false)
        showToast(t(locale, 'toast.created'))
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleSaveEdit = async (item: PromptStashItem) => {
      try {
        const resp = await fetch(`${API_ITEMS_URL}/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            title: editTitle,
            text: editText,
          }),
        })
        const data = (await resp.json()) as { ok?: boolean; item?: PromptStashItem; error?: string }
        if (!resp.ok || !data?.ok || !data.item) {
          throw new Error(data?.error ?? `HTTP ${resp.status}`)
        }
        setItems((prev) => prev.map((it) => (it.id === item.id ? data.item! : it)))
        setEditingId(null)
        showToast(t(locale, 'toast.saved'))
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleDeleteItem = async (id: string) => {
      try {
        const resp = await fetch(`${API_ITEMS_URL}/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        setItems((prev) => prev.filter((it) => it.id !== id))
        if (editingId === id) setEditingId(null)
        showToast(t(locale, 'toast.deleted'))
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleCopyItem = async (item: PromptStashItem) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(item.text || item.title)
        }
        showToast(t(locale, 'toast.copied'))
      } catch (err) {
        showToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const filteredItems = React.useMemo(() => {
      const q = searchQuery.trim().toLowerCase()
      if (!q) return items
      return items.filter((it) =>
        it.title.toLowerCase().includes(q)
        || it.text.toLowerCase().includes(q)
        || it.attachments.some((a) => a.name.toLowerCase().includes(q)),
      )
    }, [items, searchQuery])

    const portalContent = React.createElement(
      'div',
      { 'data-prompt-stash-root': 'true' },
      // Ear tab (always anchored to main column right edge when drawer is closed)
      !open
        ? React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsh-ps-ear',
              'data-prompt-stash-ear': 'true',
              'aria-label': t(locale, 'drawer.earLabel'),
              title: t(locale, 'drawer.earLabel'),
              style: { right: `${earRightPx}px` },
              onClick: () => setOpen(true),
            },
            StackedPaperIcon(React, 15),
            items.length > 0
              ? React.createElement('span', { className: 'dsh-ps-ear-badge' }, String(items.length))
              : null,
          )
        : null,

      // Slide-out drawer (344px, D4 overlays right sidebar slot without unmounting it)
      open
        ? React.createElement(
            'aside',
            {
              className: 'dsh-ps-drawer',
              'data-prompt-stash-drawer': 'true',
              'aria-label': t(locale, 'drawer.title'),
            },
            // Header
            React.createElement(
              'div',
              { className: 'dsh-ps-header' },
              React.createElement(
                'div',
                { className: 'dsh-ps-title-wrap' },
                StackedPaperIcon(React, 15),
                React.createElement('h3', { className: 'dsh-ps-title' }, t(locale, 'drawer.title')),
                items.length > 0
                  ? React.createElement('span', { className: 'dsh-ps-count' }, String(items.length))
                  : null,
              ),
              React.createElement(
                'div',
                { className: 'dsh-ps-head-actions' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ps-btn dsh-ps-btn-primary',
                    'data-prompt-stash-capture': 'true',
                    disabled: stashing,
                    onClick: () => void handleStashCurrent(),
                  },
                  stashing ? t(locale, 'drawer.stashing') : t(locale, 'drawer.stashCurrent'),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ps-btn dsh-ps-btn-icon',
                    'data-prompt-stash-new': 'true',
                    title: t(locale, 'drawer.newDraftTitle'),
                    'aria-label': t(locale, 'drawer.newDraft'),
                    onClick: () => setCreatingNew((v) => !v),
                  },
                  '+',
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ps-btn dsh-ps-btn-icon',
                    'data-prompt-stash-close': 'true',
                    title: t(locale, 'drawer.closeLabel'),
                    'aria-label': t(locale, 'drawer.closeLabel'),
                    onClick: () => setOpen(false),
                  },
                  '›',
                ),
              ),
            ),

            // Search + D3 Restore mode bar
            items.length > 0
              ? React.createElement(
                  'div',
                  { className: 'dsh-ps-subbar' },
                  React.createElement('input', {
                    type: 'text',
                    className: 'dsh-ps-search',
                    value: searchQuery,
                    placeholder: t(locale, 'drawer.searchPlaceholder'),
                    'aria-label': t(locale, 'drawer.searchPlaceholder'),
                    onChange: (e: Event) => setSearchQuery((e.target as HTMLInputElement).value),
                  }),
                  React.createElement(
                    'select',
                    {
                      className: 'dsh-ps-mode-select',
                      value: restoreMode,
                      'aria-label': t(locale, 'drawer.restoreModeLabel'),
                      'data-prompt-stash-restore-mode': 'true',
                      onChange: (e: Event) => {
                        const next = (e.target as HTMLSelectElement).value as RestoreMode
                        setRestoreMode(next)
                        saveRestoreMode(next)
                      },
                    },
                    React.createElement('option', { value: 'keep' }, t(locale, 'drawer.restoreMode.keep')),
                    React.createElement('option', { value: 'pop' }, t(locale, 'drawer.restoreMode.pop')),
                    React.createElement('option', { value: 'append' }, t(locale, 'drawer.restoreMode.append')),
                  ),
                )
              : null,

            // Drawer body
            React.createElement(
              'div',
              { className: 'dsh-ps-body' },
              // Inline manual new draft form
              creatingNew
                ? React.createElement(
                    'div',
                    { className: 'dsh-ps-composer-form', 'data-prompt-stash-new-form': 'true' },
                    React.createElement('input', {
                      type: 'text',
                      className: 'dsh-ps-input',
                      value: newTitle,
                      placeholder: t(locale, 'card.titlePlaceholder'),
                      onChange: (e: Event) => setNewTitle((e.target as HTMLInputElement).value),
                    }),
                    React.createElement('textarea', {
                      className: 'dsh-ps-textarea',
                      value: newText,
                      placeholder: t(locale, 'card.textPlaceholder'),
                      onChange: (e: Event) => setNewText((e.target as HTMLTextAreaElement).value),
                    }),
                    React.createElement(
                      'div',
                      { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px' } },
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ps-btn',
                          onClick: () => {
                            setCreatingNew(false)
                            setNewTitle('')
                            setNewText('')
                          },
                        },
                        t(locale, 'card.cancel'),
                      ),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ps-btn dsh-ps-btn-primary',
                          disabled: !newText.trim(),
                          onClick: () => void handleCreateManual(),
                        },
                        t(locale, 'card.save'),
                      ),
                    ),
                  )
                : null,

              // Empty state or cards
              items.length === 0 && !loading
                ? React.createElement(
                    'div',
                    { className: 'dsh-ps-empty', 'data-prompt-stash-empty': 'true' },
                    React.createElement(
                      'div',
                      { className: 'dsh-ps-empty-icon' },
                      StackedPaperIcon(React, 22),
                    ),
                    React.createElement('div', { className: 'dsh-ps-empty-title' }, t(locale, 'drawer.emptyTitle')),
                    React.createElement('div', { className: 'dsh-ps-empty-desc' }, t(locale, 'drawer.emptyDesc')),
                    React.createElement(
                      'div',
                      { className: 'dsh-ps-empty-actions' },
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ps-btn dsh-ps-btn-primary',
                          disabled: stashing,
                          onClick: () => void handleStashCurrent(),
                        },
                        t(locale, 'drawer.emptyStashBtn'),
                      ),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ps-btn',
                          onClick: () => setCreatingNew(true),
                        },
                        t(locale, 'drawer.emptyNewBtn'),
                      ),
                    ),
                  )
                : filteredItems.length === 0 && items.length > 0
                  ? React.createElement(
                      'div',
                      { className: 'dsh-ps-empty' },
                      React.createElement('div', { className: 'dsh-ps-empty-desc' }, t(locale, 'drawer.noMatch')),
                    )
                  : filteredItems.map((item) => {
                      const isEditing = editingId === item.id
                      const images = item.attachments.filter((a) => a.kind === 'image')
                      const files = item.attachments.filter((a) => a.kind !== 'image')
                      const refs = item.draftSnapshot?.references ?? []
                      const metaSummary = buildItemMetaSummary(locale, item)

                      if (isEditing) {
                        return React.createElement(
                          'div',
                          { key: item.id, className: 'dsh-ps-composer-form', 'data-prompt-stash-card': item.id },
                          React.createElement('input', {
                            type: 'text',
                            className: 'dsh-ps-input',
                            value: editTitle,
                            placeholder: t(locale, 'card.titlePlaceholder'),
                            onChange: (e: Event) => setEditTitle((e.target as HTMLInputElement).value),
                          }),
                          React.createElement('textarea', {
                            className: 'dsh-ps-textarea',
                            value: editText,
                            placeholder: t(locale, 'card.textPlaceholder'),
                            onChange: (e: Event) => setEditText((e.target as HTMLTextAreaElement).value),
                          }),
                          React.createElement(
                            'div',
                            { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px' } },
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ps-btn',
                                onClick: () => setEditingId(null),
                              },
                              t(locale, 'card.cancel'),
                            ),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ps-btn dsh-ps-btn-primary',
                                onClick: () => void handleSaveEdit(item),
                              },
                              t(locale, 'card.save'),
                            ),
                          ),
                        )
                      }

                      return React.createElement(
                        'article',
                        { key: item.id, className: 'dsh-ps-card', 'data-prompt-stash-card': item.id },
                        // Row 1: Header (Title + relative age)
                        React.createElement(
                          'div',
                          { className: 'dsh-ps-card-head' },
                          React.createElement(
                            'div',
                            { className: 'dsh-ps-card-title', title: item.title },
                            item.title,
                          ),
                          React.createElement(
                            'span',
                            { className: 'dsh-ps-card-age', title: item.updatedAt },
                            formatAge(locale, item.updatedAt),
                          ),
                        ),

                        // Row 2: Body preview (3-line clamp, zero horizontal overflow)
                        item.text.trim().length > 0
                          ? React.createElement('p', { className: 'dsh-ps-card-preview' }, item.text)
                          : null,

                        // Row 3a: Image thumbnails strip
                        images.length > 0
                          ? React.createElement(
                              'div',
                              { className: 'dsh-ps-thumbs' },
                              ...images.map((img) =>
                                React.createElement('img', {
                                  key: `${img.id}-${img.sha256}`,
                                  className: 'dsh-ps-thumb',
                                  src: `${API_BLOBS_URL}/${encodeURIComponent(img.sha256)}`,
                                  alt: img.name,
                                  title: img.name,
                                  loading: 'lazy',
                                }),
                              ),
                            )
                          : null,

                        // Row 3b: File & @reference chips (each strictly bounded max-width: 100%)
                        files.length > 0 || refs.length > 0
                          ? React.createElement(
                              'div',
                              { className: 'dsh-ps-chips' },
                              ...files.map((f) =>
                                React.createElement(
                                  'span',
                                  { key: `${f.id}-${f.sha256}`, className: 'dsh-ps-chip', title: f.name },
                                  React.createElement('span', { className: 'dsh-ps-chip-label' }, f.name),
                                ),
                              ),
                              ...refs.slice(0, 6).map((r, idx) =>
                                React.createElement(
                                  'span',
                                  { key: `${r.ref}-${idx}`, className: 'dsh-ps-chip', title: r.clipboardText },
                                  React.createElement('span', { className: 'dsh-ps-chip-label' }, `@${r.label}`),
                                ),
                              ),
                            )
                          : null,

                        // Row 3c: Dedicated attachment/ref summary line (never shares row with buttons!)
                        metaSummary
                          ? React.createElement('div', { className: 'dsh-ps-card-meta', title: metaSummary }, metaSummary)
                          : null,

                        // Row 4: Dedicated action footer (Insert primary button + compact tools)
                        React.createElement(
                          'div',
                          { className: 'dsh-ps-card-actions' },
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-ps-btn dsh-ps-btn-primary',
                              'data-prompt-stash-insert': item.id,
                              disabled: restoringId === item.id,
                              onClick: () => void handleRestoreItem(item),
                            },
                            restoringId === item.id ? t(locale, 'card.inserting') : t(locale, 'card.insert'),
                          ),
                          React.createElement(
                            'div',
                            { className: 'dsh-ps-card-tools' },
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ps-tool-btn',
                                'data-prompt-stash-edit': item.id,
                                onClick: () => {
                                  setEditingId(item.id)
                                  setEditTitle(item.title)
                                  setEditText(item.text)
                                },
                              },
                              t(locale, 'card.edit'),
                            ),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ps-tool-btn',
                                'data-prompt-stash-copy': item.id,
                                onClick: () => void handleCopyItem(item),
                              },
                              t(locale, 'card.copy'),
                            ),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ps-tool-btn dsh-ps-tool-btn-danger',
                                'data-prompt-stash-delete': item.id,
                                onClick: () => void handleDeleteItem(item.id),
                              },
                              t(locale, 'card.delete'),
                            ),
                          ),
                        ),
                      )
                    }),
            ),

            // Footer with toast + platform-adaptive shortcut hints
            React.createElement(
              'div',
              { className: 'dsh-ps-footer' },
              toast
                ? React.createElement('div', { className: 'dsh-ps-toast', role: 'status' }, toast)
                : null,
              React.createElement(
                'div',
                { className: 'dsh-ps-shortcut-row' },
                isMac ? t(locale, 'drawer.shortcutMac') : t(locale, 'drawer.shortcutWin'),
              ),
            ),
          )
        : null,
    )

    if (ReactDOM && typeof document !== 'undefined' && document.body) {
      return ReactDOM.createPortal(portalContent, document.body)
    }
    return portalContent
  }
}

export function apply(ctx: PromptStashClientContext): void {
  const registerLocales = () => {
    const cleanups: Array<() => void> = []
    if (ctx.locale && typeof ctx.locale.register === 'function') {
      const cZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', { ...PROMPT_STASH_MESSAGES.zh })
      const cEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', { ...PROMPT_STASH_MESSAGES.en })
      if (typeof cZh === 'function') cleanups.push(cZh)
      if (typeof cEn === 'function') cleanups.push(cEn)
    } else if (ctx.locale && typeof ctx.locale.registerNamespace === 'function') {
      const c = ctx.locale.registerNamespace(LOCALE_NAMESPACE, {
        zh: { ...PROMPT_STASH_MESSAGES.zh },
        en: { ...PROMPT_STASH_MESSAGES.en },
      })
      if (typeof c === 'function') cleanups.push(c)
    }
    return () => {
      for (const fn of cleanups) fn()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerLocales, 'dsh-sora-prompt-stash:locales')
  } else {
    registerLocales()
  }

  const slots = ctx.slots
  if (!slots) return
  const Overlay = createPromptStashOverlay(ctx)

  slots.inject(SLOT_NAME, () =>
    slots.register(
      {
        name: SLOT_NAME,
        id: PLUGIN_SLOT_ID,
        order: 20,
        label: () => t(detectActiveLocale(ctx.locale), 'drawer.title'),
      },
      Overlay,
    ),
  )
}

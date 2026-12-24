/**
 * DSH v0.2.2-rc.5 client plugin entrypoint for `@dsh-sora/dsh-prompt-stash`.
 *
 * Native Rightbar Tab architecture (Milestone 2):
 * - Registers via upstream `sidebarRightTabs.register` + `sidebar.right.pane.tab`
 *   (+ `sidebar.right.pane.tab.title`) so Prompt Stash occupies the native 360px
 *   rightbar Grid track (or `<1100px` edge overlay) without occluding composer
 *   send buttons or code-block copy buttons.
 * - Keeps `conversation.input.overlay` strictly as a UI-less Composer draft /
 *   attachment / `@reference` / quote / `/` command bridge (`returns null`).
 * - Preserves 100% of existing Store, `/api/dsh-sora/prompt-stash/*` HTTP
 *   contracts, RootFS Helper invariants, two-phase transactional rollback, and
 *   keep / pop / append restore semantics (auto-stashing non-empty current
 *   composer drafts before replacement in keep/pop modes).
 * - Disables "Stash Current" whenever the active composer draft is empty and
 *   avoids duplicate highlighted primary buttons in the empty state.
 * - Complies with VDI zero-wide-blur shadows and `html[data-motion="off"]`.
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
import {
  COMPOSER_RIGHT_SLOT,
  COMPOSER_STASH_BTN_ID,
  COMPOSER_STASH_BTN_ORDER,
  COMPOSER_STASH_CSS,
  COMPOSER_STASH_STYLE_ID,
  computeQuickAnchorPos,
  createPromptStashComposerButton,
  ensureComposerStashStyles,
} from './composer-button.ts'

export {
  PROMPT_STASH_MESSAGES,
  resolveLocale,
  t,
  type PromptStashLocaleKey,
  type SupportedLocale,
} from './locales.ts'
export {
  COMPOSER_RIGHT_SLOT,
  COMPOSER_STASH_BTN_ID,
  COMPOSER_STASH_BTN_ORDER,
  COMPOSER_STASH_CSS,
  COMPOSER_STASH_STYLE_ID,
  computeQuickAnchorPos,
  createPromptStashComposerButton,
  ensureComposerStashStyles,
} from './composer-button.ts'

declare const __dshRequire: ((id: string) => unknown) | undefined

export const inject = ['slots', 'locale']
export const SLOT_NAME = 'conversation.input.overlay'
export const PLUGIN_SLOT_ID = 'dsh-sora-prompt-stash'
export const PROMPT_STASH_TAB_ID = 'dsh-sora:prompt-stash'
export const PROMPT_STASH_TAB_KIND = 'prompt-stash'
export const RIGHTBAR_TAB_SLOT = 'sidebar.right.pane.tab'
export const RIGHTBAR_TAB_TITLE_SLOT = 'sidebar.right.pane.tab.title'
export const LOCALE_NAMESPACE = 'promptStash'
export const API_ITEMS_URL = './api/dsh-sora/prompt-stash/items'
export const API_BLOBS_URL = './api/dsh-sora/prompt-stash/blobs'
export const RESTORE_MODE_STORAGE_KEY = 'dsh-sora.prompt-stash.restoreMode'
export const PROMPT_STASH_COUNT_EVENT = 'dsh-sora:prompt-stash:count'

export type RestoreMode = 'keep' | 'pop' | 'append'

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T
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

interface SidebarRightTabsLike {
  register(definition: Record<string, unknown>): () => void
  get?(kind: string): unknown
}

interface SidebarRightControllerLike {
  openTab?(kind: string, options?: Record<string, unknown>): void
  openTabIn?(sessionId: string, kind: string, options?: Record<string, unknown>): void
  toggleExpanded?(): void
  isExpanded?(): boolean
  active?(): { readonly id: string; readonly kind: string } | undefined
  hide?(tabId: string): void
  close?(tabId: string): void
  readonly mounted?: {
    getSnapshot?(): string | undefined
    subscribe?(listener: () => void): () => void
  }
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

interface RightbarTabSlotProps {
  readonly sessionId?: string
  readonly useTabInfo?: () => {
    readonly tab?: {
      readonly id?: string
      readonly actions?: {
        close?(): void
      }
    }
  }
}

export interface PromptStashClientContext {
  readonly locale?: LocaleServiceLike
  readonly slots?: SlotRegistryLike
  readonly reflect?: { get?(name: string): unknown }
  readonly get?: (name: string) => unknown
  readonly inject?: (deps: readonly string[], callback: (scoped: PromptStashClientContext) => (() => void) | void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly sidebarRightTabs?: SidebarRightTabsLike
  readonly sidebarRight?: SidebarRightControllerLike
}

export interface PromptStashCountService {
  getCount(): number
  subscribe(listener: () => void): () => void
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
  try {
    if (typeof ctx.get === 'function') {
      const val = ctx.get(serviceName)
      if (val !== undefined) return val as T
    }
  } catch {
    // ignore Cordis proxy error
  }
  if (!ctx.reflect && !ctx.get) {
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

export function hasLiveDraftContent(
  snapshot: PromptStashDraftSnapshot | undefined,
  attachmentIds: readonly string[] | undefined,
): boolean {
  if (attachmentIds && attachmentIds.length > 0) return true
  if (!snapshot) return false
  if (snapshot.text.trim().length > 0) return true
  if (snapshot.references && snapshot.references.length > 0) return true
  if (snapshot.quotes && snapshot.quotes.length > 0) return true
  if (snapshot.command?.token?.trim()) return true
  return false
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

function restoreFocusAfterClose(preferredTrigger?: HTMLElement | null): void {
  if (typeof document === 'undefined') return
  const focusLater = () => {
    try {
      if (
        preferredTrigger
        && preferredTrigger.isConnected
        && preferredTrigger.closest('[aria-hidden="true"], [hidden]') === null
      ) {
        preferredTrigger.focus({ preventScroll: true })
        return
      }
      const composer = document.querySelector<HTMLElement>(
        '[data-composer-card] [contenteditable="true"], [data-composer-seat] [contenteditable="true"]',
      )
      if (composer && composer.isConnected) {
        composer.focus({ preventScroll: true })
      }
    } catch {
      // non-fatal
    }
  }
  if (typeof queueMicrotask === 'function') queueMicrotask(focusLater)
  else focusLater()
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
  readonly autoStashCurrent?: () => Promise<PromptStashItem | null>
}

/**
 * Two-phase transactional prompt restore:
 * - Stage 1 (read-only): fetch & assemble every attachment blob before mutating the composer.
 *   Any fetch failure aborts cleanly without touching the current draft.
 * - Stage 1.5 (keep/pop non-empty overwrite protection): when `restoreMode !== 'append'`,
 *   composer currently holds draft text/refs/quotes/command/attachments, and `autoStashCurrent`
 *   is provided, auto-stash the existing composer draft first before replacing it.
 * - Stage 2 (rollback-safe): register attachments and apply draft snapshot; on any composer
 *   rejection or error, release newly created attachments, re-attach any cleared previous
 *   attachments, and restore the original draft snapshot.
 * - Stage 3 (pop-only): delete the stashed item only after Stages 1–2 succeed.
 */
export async function restorePromptStashItemTransactionally(
  deps: RestoreTransactionDeps,
): Promise<{ readonly popped: boolean; readonly autoStashedItem?: PromptStashItem | null }> {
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
    autoStashCurrent,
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

  // Stage 2 prep: Capture pre-change composer snapshot + existing attachment IDs.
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
  const prevAttachmentIds = [...(inputState?.attachmentIds ?? [])]

  const curHasContent = prevDraftSnapshot.text.length > 0
    || prevDraftSnapshot.references.length > 0
    || (prevDraftSnapshot.quotes?.length ?? 0) > 0
    || Boolean(prevDraftSnapshot.command?.token?.trim())
  const curHasAny = curHasContent || prevAttachmentIds.length > 0
  const targetHasContent = targetSnapshot.text.length > 0
    || targetSnapshot.references.length > 0
    || (targetSnapshot.quotes?.length ?? 0) > 0
    || Boolean(targetSnapshot.command?.token?.trim())

  // Stage 1.5: Auto-stash existing non-empty composer draft before replacing in keep/pop modes.
  let autoStashedItem: PromptStashItem | null = null
  const shouldReplaceWithAutoStash = restoreMode !== 'append' && curHasAny && typeof autoStashCurrent === 'function'
  if (shouldReplaceWithAutoStash) {
    autoStashedItem = await autoStashCurrent()
  }

  const applyDraft = (draft: PromptStashDraftSnapshot | string): void => {
    if (shell?.setDraft) {
      shell.setDraft(draft)
    } else {
      slotProps?.inputActions?.setDraft?.(draft)
    }
    slotProps?.inputActions?.persistDraft?.()
  }

  const removeAttachmentById = (id: string): void => {
    if (shell?.removeAttachment) {
      shell.removeAttachment(id)
    } else if (slotProps?.removeAttachment) {
      slotProps.removeAttachment(id)
    } else {
      slotProps?.inputActions?.removeAttachment?.(id)
    }
  }

  let createdDrafts: readonly ComposerAttachmentLike[] = []
  let attachedDraftIds: readonly string[] = []
  let removedPrevAttachmentIds: string[] = []
  let draftApplied = false

  const rollback = (): void => {
    for (const id of attachedDraftIds) {
      removeAttachmentById(id)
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
    if (removedPrevAttachmentIds.length > 0) {
      if (shell?.addAttachments) {
        shell.addAttachments(removedPrevAttachmentIds)
      } else {
        slotProps?.inputActions?.addAttachments?.(removedPrevAttachmentIds)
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
    if (shouldReplaceWithAutoStash && prevAttachmentIds.length > 0) {
      for (const id of prevAttachmentIds) {
        removeAttachmentById(id)
        removedPrevAttachmentIds.push(id)
      }
    }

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

    if (shouldReplaceWithAutoStash) {
      applyDraft(targetHasContent ? targetSnapshot : '')
      draftApplied = true
    } else if (targetHasContent) {
      const nextDraft = (curHasContent || restoreMode === 'append')
        ? mergeDraftSnapshots(prevDraftSnapshot, targetSnapshot)
        : targetSnapshot
      applyDraft(nextDraft)
      draftApplied = true
    }

    // Release replaced old draft attachments only after Stage 2 fully commits.
    for (const id of removedPrevAttachmentIds) {
      conversation?.releaseDraftAttachment?.(id)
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
    return { popped: delResp.ok, ...(autoStashedItem !== null ? { autoStashedItem } : {}) }
  }
  return { popped: false, ...(autoStashedItem !== null ? { autoStashedItem } : {}) }
}

const STYLE_ID = 'dsh-sora-prompt-stash-styles'
const PROMPT_STASH_CSS = `
.dsh-ps-pane {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 13px;
  user-select: none;
}
.dsh-ps-pane *,
.dsh-ps-pane *::before,
.dsh-ps-pane *::after {
  box-sizing: border-box;
}
.dsh-ps-tab-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-ps-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 38px;
  padding: 0 12px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  flex-shrink: 0;
  min-width: 0;
}
/* Windows 2A: keep 38px header (38+38=76px flush rule) while keeping action controls at y >= 48px below native caption buttons */
html[data-sora-win-titlebar="true"]:not([data-fullscreen]) .dsh-ps-header {
  padding-top: 10px;
  padding-bottom: 2px;
}
html[data-sora-win-titlebar="true"]:not([data-fullscreen]) .dsh-ps-header .dsh-ps-btn {
  height: 24px;
}
html[data-sora-win-titlebar="true"]:not([data-fullscreen]) .dsh-ps-header .dsh-ps-btn-icon {
  width: 24px;
  height: 24px;
}
.dsh-ps-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
}
.dsh-ps-count {
  font-size: 11px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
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
  height: 26px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color var(--dsh-dur-fast, 100ms) ease, border-color var(--dsh-dur-fast, 100ms) ease, opacity var(--dsh-dur-fast, 100ms) ease;
}
.dsh-ps-btn:hover:not(:disabled) {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
}
.dsh-ps-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.dsh-ps-btn-primary {
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
  color: var(--dsh-accent-fg, var(--dsw-alias-label-on-color, #ffffff));
  border-color: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}
.dsh-ps-btn-primary:hover:not(:disabled) {
  opacity: 0.92;
  background: var(--dsh-accent, var(--dsw-alias-state-business-primary, #2f5bd8));
}
.dsh-ps-btn-primary:disabled {
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  border-color: var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  opacity: 0.72;
}
.dsh-ps-btn-icon {
  width: 26px;
  padding: 0;
}
.dsh-ps-subbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  flex-shrink: 0;
  min-width: 0;
}
.dsh-ps-search {
  flex: 1 1 0;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: inherit;
  font-size: 12px;
  user-select: text;
}
.dsh-ps-mode-select {
  height: 28px;
  max-width: 132px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 12px;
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
  width: 44px;
  height: 44px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
}
.dsh-ps-empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-ps-empty-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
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
  border-radius: 8px;
  padding: 0 14px;
  height: 30px;
}
.dsh-ps-composer-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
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
  border-radius: 8px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-bg, var(--dsw-alias-bg-base, #fbfbf9));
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
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-raised, var(--dsw-alias-bg-layer-2, #ffffff));
  transition: border-color var(--dsh-dur-fast, 100ms) ease;
}
.dsh-ps-card:hover {
  border-color: var(--dsh-line-2, var(--dsw-alias-border-l3, #d4d2cc));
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
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-card-age {
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.dsh-ps-card-preview {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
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
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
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
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  border: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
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
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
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
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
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
  height: 26px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsh-fg-2, var(--dsw-alias-label-secondary, #5c5a54));
  font-size: 11px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.dsh-ps-tool-btn:hover {
  background: var(--dsh-hover, var(--dsw-alias-interactive-bg-hover, #eae9e5));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
}
.dsh-ps-tool-btn-danger:hover {
  color: var(--dsh-danger, var(--dsw-alias-state-error-primary, #c0392f));
  background: var(--dsh-danger-soft, #f9e6e4);
}
.dsh-ps-footer {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 12px;
  border-top: 1px solid var(--dsh-line, var(--dsw-alias-border-l1, #e6e4df));
  font-size: 11px;
  color: var(--dsh-fg-3, var(--dsw-alias-label-tertiary, #8c8a83));
  flex-shrink: 0;
  min-width: 0;
}
.dsh-ps-toast {
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--dsh-sunken, var(--dsw-alias-bg-layer-1, #f5f4f1));
  color: var(--dsh-fg, var(--dsw-alias-label-primary, #1c1b19));
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ps-shortcut-row {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
html[data-motion="off"] .dsh-ps-pane,
html[data-motion="off"] .dsh-ps-pane * {
  transition: none !important;
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ps-pane,
  .dsh-ps-pane * {
    transition: none !important;
    animation: none !important;
  }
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
      strokeWidth: 1.55,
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

export interface LiveComposer {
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
  if (!hasLiveDraftContent(snapshot, ids)) return null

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
  if (
    current.sessionId === start.sessionId
    && JSON.stringify(current.snapshot) === fingerprint
    && JSON.stringify(current.ids) === JSON.stringify(ids)
    && resolvedAttachments.every((att, i) => current.attachments[i]?.id === att.id && current.attachments[i]?.file === att.file)
  ) {
    current.clear(uploadedAttachments.map((att) => att.id))
  }
  return postData.item
}

export interface SessionComposerBridgeRecord {
  readonly sessionId: string
  readonly hasDraft: boolean
  readonly inputState?: InputStateSnapshotLike
  readonly slotProps?: OverlaySlotProps
  readonly readComposer: () => LiveComposer
}

export interface PromptStashBridge {
  setSession(sessionId: string, record: SessionComposerBridgeRecord): void
  removeSession(sessionId: string, record: SessionComposerBridgeRecord): void
  getSession(sessionId?: string): SessionComposerBridgeRecord | undefined
  getItems(): readonly PromptStashItem[]
  isLoading(): boolean
  getToast(): string | null
  setToast(msg: string | null): void
  setItems(next: readonly PromptStashItem[] | ((prev: readonly PromptStashItem[]) => readonly PromptStashItem[])): void
  bumpItemsEpoch(): number
  getItemsEpoch(): number
  fetchItems(fetchImpl?: typeof fetch): Promise<void>
  subscribe(listener: () => void): () => void
  getCount(): number
  dispose(): void
}

export function createPromptStashBridge(): PromptStashBridge {
  const sessions = new Map<string, SessionComposerBridgeRecord>()
  const listeners = new Set<() => void>()
  const inFlightControllers = new Set<AbortController>()
  let lastSessionId: string | undefined
  let items: readonly PromptStashItem[] = []
  let itemsEpoch = 0
  let latestFetchId = 0
  let loading = false
  let toast: string | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let lastBroadcastCount = -1
  let disposed = false

  const emit = () => {
    if (disposed) return
    const nextCount = items.length
    if (nextCount !== lastBroadcastCount) {
      lastBroadcastCount = nextCount
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try {
          window.dispatchEvent(new CustomEvent(PROMPT_STASH_COUNT_EVENT, { detail: { count: nextCount } }))
        } catch {
          // ignore
        }
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // isolate subscriber errors
      }
    }
  }

  return {
    setSession(sessionId, record) {
      if (!sessionId) return
      const prev = sessions.get(sessionId)
      sessions.set(sessionId, record)
      lastSessionId = sessionId
      if (
        !prev
        || prev.hasDraft !== record.hasDraft
        || prev.inputState?.phase !== record.inputState?.phase
      ) {
        emit()
      }
    },
    removeSession(sessionId, record) {
      if (sessions.get(sessionId) !== record) return
      sessions.delete(sessionId)
      if (lastSessionId === sessionId) {
        const remaining = [...sessions.keys()]
        lastSessionId = remaining.length > 0 ? remaining[remaining.length - 1] : undefined
      }
      emit()
    },
    getSession(sessionId) {
      if (sessionId && sessions.has(sessionId)) return sessions.get(sessionId)
      if (lastSessionId && sessions.has(lastSessionId)) return sessions.get(lastSessionId)
      for (const rec of sessions.values()) return rec
      return undefined
    },
    getItems() {
      return items
    },
    isLoading() {
      return loading
    },
    getToast() {
      return toast
    },
    setToast(msg) {
      toast = msg
      if (toastTimer !== null) {
        clearTimeout(toastTimer)
        toastTimer = null
      }
      if (msg !== null && !disposed) {
        toastTimer = setTimeout(() => {
          toast = null
          toastTimer = null
          emit()
        }, 2800)
      }
      emit()
    },
    setItems(next) {
      if (disposed) return
      itemsEpoch += 1
      items = typeof next === 'function' ? next(items) : next
      emit()
    },
    bumpItemsEpoch() {
      itemsEpoch += 1
      return itemsEpoch
    },
    getItemsEpoch() {
      return itemsEpoch
    },
    async fetchItems(fetchImpl = fetch) {
      if (typeof fetchImpl !== 'function' || disposed) return
      const reqEpoch = ++itemsEpoch
      const reqId = ++latestFetchId
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      if (controller) inFlightControllers.add(controller)
      loading = true
      emit()
      try {
        const resp = await fetchImpl(API_ITEMS_URL, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          ...(controller ? { signal: controller.signal } : {}),
        })
        if (!resp.ok || disposed || reqEpoch !== itemsEpoch) return
        const data = (await resp.json()) as { ok?: boolean; items?: PromptStashItem[] }
        if (disposed || reqEpoch !== itemsEpoch) return
        if (data?.ok && Array.isArray(data.items)) {
          items = data.items
        }
      } catch {
        // non-fatal (includes AbortError on dispose)
      } finally {
        if (controller) inFlightControllers.delete(controller)
        if (!disposed && reqId === latestFetchId) {
          loading = false
          emit()
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getCount() {
      return items.length
    },
    dispose() {
      disposed = true
      itemsEpoch += 1
      latestFetchId += 1
      loading = false
      for (const ac of [...inFlightControllers]) {
        try {
          ac.abort()
        } catch {
          // ignore
        }
      }
      inFlightControllers.clear()
      if (toastTimer !== null) {
        clearTimeout(toastTimer)
        toastTimer = null
      }
      sessions.clear()
      listeners.clear()
    },
  }
}

function resolveComposerServices(ctx: PromptStashClientContext, sessionId?: string) {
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

function createComposerOverlayBridge(ctx: PromptStashClientContext, bridge: PromptStashBridge) {
  /**
   * UI-less bridge mounted in `conversation.input.overlay` (`scope: 'session'`).
   * Renders strictly `null` while exposing live Composer draft/attachments/refs/
   * commands to the native rightbar tab.
   */
  return function PromptStashComposerBridge(slotProps: OverlaySlotProps): unknown {
    const React = getReact()
    const sessionId = slotProps?.sessionId
    const inputState = typeof slotProps?.useInput === 'function'
      ? slotProps.useInput((s) => s)
      : undefined

    const mountedRef = React.useRef(true)
    const slotPropsRef = React.useRef(slotProps)
    slotPropsRef.current = slotProps
    const inputStateRef = React.useRef(inputState)
    inputStateRef.current = inputState

    const readComposer = React.useCallback((): LiveComposer => {
      const latestSlot = slotPropsRef.current
      const latestInput = inputStateRef.current
      const sid = latestSlot?.sessionId
      const { conversation, shell } = resolveComposerServices(ctx, sid)
      const ids = latestInput?.attachmentIds ?? []
      const resolve = latestSlot?.resolveDraftAttachments ?? conversation?.resolveDraftAttachments?.bind(conversation)
      return {
        sessionId: sid,
        snapshot: shell?.draftSnapshot ?? {
          text: latestInput?.draft ?? '',
          references: latestInput?.occurrences ?? [],
        },
        ids,
        attachments: ids.length && resolve ? resolve(ids) : [],
        clear(uploaded) {
          if (!mountedRef.current) return
          if (shell?.setDraft) shell.setDraft('')
          else latestSlot?.inputActions?.setDraft?.('')
          for (const id of uploaded) {
            if (shell?.removeAttachment) shell.removeAttachment(id)
            else latestSlot?.removeAttachment?.(id)
            conversation?.releaseDraftAttachment?.(id)
          }
          latestSlot?.inputActions?.persistDraft?.()
        },
      }
    }, [])

    const liveDraftSnapshot = React.useMemo(() => {
      const { shell } = resolveComposerServices(ctx, sessionId)
      return shell?.draftSnapshot ?? {
        text: inputState?.draft ?? '',
        references: inputState?.occurrences ?? [],
      }
    }, [sessionId, inputState?.draft, inputState?.occurrences])

    const hasDraft = hasLiveDraftContent(liveDraftSnapshot, inputState?.attachmentIds)

    const recordRef = React.useRef<SessionComposerBridgeRecord | null>(null)
    const latestRecord = React.useMemo<SessionComposerBridgeRecord | null>(
      () => (sessionId
        ? {
            sessionId,
            hasDraft,
            inputState,
            slotProps,
            readComposer,
          }
        : null),
      [sessionId, hasDraft, inputState, slotProps, readComposer],
    )

    React.useEffect(() => {
      mountedRef.current = true
      if (!sessionId || !latestRecord) return
      recordRef.current = latestRecord
      bridge.setSession(sessionId, latestRecord)
    }, [sessionId, latestRecord])

    React.useEffect(() => {
      return () => {
        mountedRef.current = false
        if (sessionId && recordRef.current) {
          bridge.removeSession(sessionId, recordRef.current)
        }
      }
    }, [sessionId])

    return null
  }
}

function createPromptStashPane(
  ctx: PromptStashClientContext,
  bridge: PromptStashBridge,
  getSidebarRight: () => SidebarRightControllerLike | undefined,
  getLastTrigger: () => HTMLElement | null,
) {
  return function PromptStashPane(tabProps: RightbarTabSlotProps): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    const isMac = isMacPlatform()

    const tabInfo = typeof tabProps?.useTabInfo === 'function' ? tabProps.useTabInfo() : undefined
    const sidebarRight = getSidebarRight()
    const sessionId = tabProps?.sessionId
      ?? (typeof sidebarRight?.mounted?.getSnapshot === 'function' ? sidebarRight.mounted.getSnapshot() : undefined)

    const [, setTick] = React.useState(0)
    const [stashing, setStashing] = React.useState(false)
    const [restoringId, setRestoringId] = React.useState<string | null>(null)
    const [restoreMode, setRestoreMode] = React.useState<RestoreMode>(() => loadSavedRestoreMode())
    const [searchQuery, setSearchQuery] = React.useState('')
    const [creatingNew, setCreatingNew] = React.useState(false)
    const [newTitle, setNewTitle] = React.useState('')
    const [newText, setNewText] = React.useState('')
    const [editingId, setEditingId] = React.useState<string | null>(null)
    const [editTitle, setEditTitle] = React.useState('')
    const [editText, setEditText] = React.useState('')

    React.useEffect(() => {
      ensureStyles(typeof document !== 'undefined' ? document : undefined)
      const unsub = bridge.subscribe(() => setTick((n) => n + 1))
      void bridge.fetchItems()
      return () => {
        unsub()
      }
    }, [])

    const items = bridge.getItems()
    const loading = bridge.isLoading()
    const toast = bridge.getToast()
    const sessionBridge = bridge.getSession(sessionId)

    const liveComposerForDraftCheck = React.useMemo(() => {
      if (sessionBridge) {
        return {
          hasDraft: sessionBridge.hasDraft,
          inputState: sessionBridge.inputState,
        }
      }
      const { shell } = resolveComposerServices(ctx, sessionId)
      return {
        hasDraft: hasLiveDraftContent(shell?.draftSnapshot, undefined),
        inputState: undefined,
      }
    }, [sessionBridge, sessionId])

    const hasComposerDraft = liveComposerForDraftCheck.hasDraft

    const readActiveComposer = React.useCallback((): LiveComposer => {
      const activeBridge = bridge.getSession(sessionId)
      if (activeBridge) return activeBridge.readComposer()
      const { shell } = resolveComposerServices(ctx, sessionId)
      return {
        sessionId,
        snapshot: shell?.draftSnapshot ?? { text: '', references: [] },
        ids: [],
        attachments: [],
        clear() {
          shell?.setDraft?.('')
          shell?.persistCurrentDraft?.()
        },
      }
    }, [sessionId])

    const handleStashCurrent = React.useCallback(async () => {
      if (stashing) return
      setStashing(true)
      bridge.bumpItemsEpoch()
      try {
        const item = await stashComposer(readActiveComposer)
        if (!item) {
          bridge.setToast(t(locale, 'toast.stashedEmpty'))
          return
        }
        bridge.setItems((prev) => [item, ...prev.filter((it) => it.id !== item.id)])
        bridge.setToast(t(locale, 'toast.stashed'))
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setStashing(false)
      }
    }, [stashing, readActiveComposer, locale])

    const handleCloseTab = React.useCallback(() => {
      const sr = getSidebarRight()
      const tabId = tabInfo?.tab?.id
      if (sr && tabId && typeof sr.hide === 'function') {
        sr.hide(tabId)
      } else if (sr && typeof sr.toggleExpanded === 'function' && sr.isExpanded?.()) {
        sr.toggleExpanded()
      } else if (typeof tabInfo?.tab?.actions?.close === 'function') {
        tabInfo.tab.actions.close()
      }
      restoreFocusAfterClose(getLastTrigger())
    }, [tabInfo])

    const handleRestoreItem = async (item: PromptStashItem) => {
      if (restoringId !== null) return
      const activeBridge = bridge.getSession(sessionId)
      const inputState = activeBridge?.inputState
      if (!canRestoreInPhase(inputState?.phase)) {
        bridge.setToast(t(locale, 'toast.restoreBlocked'))
        return
      }
      setRestoringId(item.id)
      bridge.bumpItemsEpoch()
      try {
        const targetSid = activeBridge?.sessionId ?? sessionId
        const { conversation, sessions, shell } = resolveComposerServices(ctx, targetSid)
        const { popped, autoStashedItem } = await restorePromptStashItemTransactionally({
          item,
          restoreMode,
          sessionId: targetSid,
          inputState,
          shell,
          conversation,
          sessions,
          slotProps: activeBridge?.slotProps,
          autoStashCurrent: async () =>
            stashComposer(() => {
              const live = readActiveComposer()
              return { ...live, clear() {} }
            }),
        })
        if (autoStashedItem) {
          bridge.setItems((prev) => [autoStashedItem, ...prev.filter((it) => it.id !== autoStashedItem.id)])
        }
        if (restoreMode === 'pop') {
          if (popped) {
            bridge.setItems((prev) => prev.filter((it) => it.id !== item.id))
          }
          bridge.setToast(
            t(locale, autoStashedItem ? 'toast.restoredPoppedAutoStashed' : 'toast.restoredPopped'),
          )
        } else {
          bridge.setToast(
            t(locale, autoStashedItem ? 'toast.restoredAutoStashed' : 'toast.restored'),
          )
        }
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      } finally {
        setRestoringId(null)
      }
    }

    const handleCreateManual = async () => {
      if (!newText.trim()) return
      bridge.bumpItemsEpoch()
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
        bridge.setItems((prev) => [data.item!, ...prev])
        setNewTitle('')
        setNewText('')
        setCreatingNew(false)
        bridge.setToast(t(locale, 'toast.created'))
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleSaveEdit = async (item: PromptStashItem) => {
      bridge.bumpItemsEpoch()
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
        bridge.setItems((prev) => prev.map((it) => (it.id === item.id ? data.item! : it)))
        setEditingId(null)
        bridge.setToast(t(locale, 'toast.saved'))
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleDeleteItem = async (id: string) => {
      bridge.bumpItemsEpoch()
      try {
        const resp = await fetch(`${API_ITEMS_URL}/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        bridge.setItems((prev) => prev.filter((it) => it.id !== id))
        if (editingId === id) setEditingId(null)
        bridge.setToast(t(locale, 'toast.deleted'))
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }

    const handleCopyItem = async (item: PromptStashItem) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(item.text || item.title)
        }
        bridge.setToast(t(locale, 'toast.copied'))
      } catch (err) {
        bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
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

    return React.createElement(
      'section',
      {
        className: 'dsh-ps-pane',
        'data-prompt-stash-pane': 'true',
        'aria-label': t(locale, 'drawer.title'),
      },
      // Header (Option A12 + C5 + 2A: 38px flush with 38px dockkit strip = 76px; omit duplicate tab title)
      React.createElement(
        'div',
        { className: 'dsh-ps-header' },
        React.createElement(
          'div',
          { className: 'dsh-ps-title-wrap' },
          StackedPaperIcon(React, 15),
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
              disabled: stashing || !hasComposerDraft,
              title: !hasComposerDraft ? t(locale, 'drawer.stashEmptyHint') : t(locale, 'drawer.stashCurrent'),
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
              onClick: handleCloseTab,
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

      // Body
      React.createElement(
        'div',
        { className: 'dsh-ps-body' },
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

        // Empty state (single restrained secondary CTA; no duplicate highlighted stash button)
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
                    className: 'dsh-ps-btn',
                    'data-prompt-stash-empty-new': 'true',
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
            : filteredItems.map((item, cardIndex) => {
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
                  item.text.trim().length > 0
                    ? React.createElement('p', { className: 'dsh-ps-card-preview' }, item.text)
                    : null,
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
                  metaSummary
                    ? React.createElement('div', { className: 'dsh-ps-card-meta', title: metaSummary }, metaSummary)
                    : null,
                  React.createElement(
                    'div',
                    { className: 'dsh-ps-card-actions' },
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: cardIndex === 0 ? 'dsh-ps-btn dsh-ps-btn-primary' : 'dsh-ps-btn',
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

      // Footer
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
  }
}

function createPromptStashPaneTitle(ctx: PromptStashClientContext) {
  return function PromptStashPaneTitle(): unknown {
    const React = getReact()
    const locale = detectActiveLocale(ctx.locale)
    return React.createElement(
      'span',
      { className: 'dsh-ps-tab-title' },
      StackedPaperIcon(React, 14),
      t(locale, 'drawer.tabTitle'),
    )
  }
}

export function apply(ctx: PromptStashClientContext): void {
  const bridge = createPromptStashBridge()
  let sidebarRightRef: SidebarRightControllerLike | undefined = safeGetService<SidebarRightControllerLike>(
    ctx,
    'sidebarRight',
  )
  let lastTriggerEl: HTMLElement | null = null

  const runEffect = (fn: () => (() => void) | void, label: string): void => {
    if (typeof ctx.effect === 'function') {
      ctx.effect(fn, label)
    } else {
      fn()
    }
  }

  runEffect(() => {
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
  }, 'dsh-sora-prompt-stash:locales')

  // Publish read-only count service for header indicator dot & clean up on dispose
  runEffect(() => {
    const g = globalThis as { __DSH_SORA_PROMPT_STASH__?: PromptStashCountService }
    const prev = g.__DSH_SORA_PROMPT_STASH__
    const countService: PromptStashCountService = {
      getCount: () => bridge.getCount(),
      subscribe: (listener) => bridge.subscribe(listener),
    }
    g.__DSH_SORA_PROMPT_STASH__ = countService
    void bridge.fetchItems()
    return () => {
      if (g.__DSH_SORA_PROMPT_STASH__ === countService) {
        if (prev === undefined) delete g.__DSH_SORA_PROMPT_STASH__
        else g.__DSH_SORA_PROMPT_STASH__ = prev
      }
      bridge.dispose()
    }
  }, 'dsh-sora-prompt-stash:bridge-service')

  // Global keyboard shortcuts (e.code === 'KeyS', skip IME composition)
  runEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const isMac = isMacPlatform()
    let shortcutStashing = false
    const onKeyDown = (e: KeyboardEvent) => {
      const action = matchPromptStashShortcut(e, isMac)
      if (!action) return
      const sr = sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
      if (!sr) return
      e.preventDefault()
      e.stopPropagation()

      if (action === 'toggle') {
        const expanded = sr.isExpanded?.() === true
        const activeKind = sr.active?.()?.kind
        if (expanded && activeKind === PROMPT_STASH_TAB_KIND) {
          sr.toggleExpanded?.()
          restoreFocusAfterClose(lastTriggerEl)
        } else {
          if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
            lastTriggerEl = document.activeElement
          }
          try {
            sr.openTab?.(PROMPT_STASH_TAB_KIND)
          } catch {
            // no mounted session surface
          }
        }
        return
      }

      if (action === 'stash' && !shortcutStashing) {
        shortcutStashing = true
        bridge.bumpItemsEpoch()
        const locale = detectActiveLocale(ctx.locale)
        const mountedSid = sr.mounted?.getSnapshot?.()
        const sessionBridge = bridge.getSession(mountedSid)
        const reader = sessionBridge?.readComposer
        ;(async () => {
          try {
            if (!reader) {
              bridge.setToast(t(locale, 'toast.stashedEmpty'))
              return
            }
            const item = await stashComposer(reader)
            if (!item) {
              bridge.setToast(t(locale, 'toast.stashedEmpty'))
              return
            }
            bridge.setItems((prev) => [item, ...prev.filter((it) => it.id !== item.id)])
            bridge.setToast(t(locale, 'toast.stashed'))
            try {
              sr.openTab?.(PROMPT_STASH_TAB_KIND)
            } catch {
              // non-fatal
            }
          } catch (err) {
            bridge.setToast(t(locale, 'toast.error', { reason: err instanceof Error ? err.message : String(err) }))
          } finally {
            shortcutStashing = false
          }
        })()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, 'dsh-sora-prompt-stash:shortcuts')

  const slots = ctx.slots
  if (!slots) return

  // 1. UI-less Composer bridge on `conversation.input.overlay`
  const OverlayBridge = createComposerOverlayBridge(ctx, bridge)
  slots.inject(SLOT_NAME, () =>
    slots.register(
      {
        name: SLOT_NAME,
        id: PLUGIN_SLOT_ID,
        order: 20,
        label: () => t(detectActiveLocale(ctx.locale), 'drawer.title'),
      },
      OverlayBridge,
    ),
  )

  // 1b. Composer quick-stash button on `conversation.input.right` (left of unified model capsule)
  const removeComposerBtnStyles = ensureComposerStashStyles()
  runEffect(() => () => removeComposerBtnStyles(), 'dsh-sora-prompt-stash:composer-btn-styles')
  const ComposerButton = createPromptStashComposerButton(
    ctx,
    bridge,
    () => sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight'),
    (sid) => resolveComposerServices(ctx, sid),
    {
      apiItemsUrl: API_ITEMS_URL,
      tabKind: PROMPT_STASH_TAB_KIND,
      restoreModeStorageKey: RESTORE_MODE_STORAGE_KEY,
      canRestoreInPhase,
      hasLiveDraftContent,
      stashComposer,
      restoreTransactionally: restorePromptStashItemTransactionally,
    },
  )
  slots.inject(COMPOSER_RIGHT_SLOT, () =>
    slots.register(
      {
        name: COMPOSER_RIGHT_SLOT,
        id: COMPOSER_STASH_BTN_ID,
        order: COMPOSER_STASH_BTN_ORDER,
        label: () => t(detectActiveLocale(ctx.locale), 'drawer.tabTitle'),
      },
      ComposerButton,
    ),
  )

  // 2. Native Rightbar Tab registration (`sidebarRightTabs` + `sidebar.right.pane.tab`)
  const Pane = createPromptStashPane(
    ctx,
    bridge,
    () => sidebarRightRef ?? safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight'),
    () => lastTriggerEl,
  )
  const PaneTitle = createPromptStashPaneTitle(ctx)

  const mountRightbarTab = (
    tabsReg: SidebarRightTabsLike | undefined,
    rightCtrl: SidebarRightControllerLike | undefined,
    registerSlots: SlotRegistryLike,
  ): (() => void) => {
    const disposers: Array<() => void> = []
    sidebarRightRef = rightCtrl ?? sidebarRightRef

    if (tabsReg && typeof tabsReg.register === 'function') {
      try {
        const already = typeof tabsReg.get === 'function' ? tabsReg.get(PROMPT_STASH_TAB_KIND) : undefined
        if (!already) {
          const disposeType = tabsReg.register({
            id: PROMPT_STASH_TAB_ID,
            kind: PROMPT_STASH_TAB_KIND,
            priority: 'extension',
            title: () => t(detectActiveLocale(ctx.locale), 'drawer.title'),
            guide: [
              {
                id: PROMPT_STASH_TAB_ID,
                order: 40,
                title: () => t(detectActiveLocale(ctx.locale), 'drawer.title'),
                description: () => t(detectActiveLocale(ctx.locale), 'drawer.tabDescription'),
                icon: (iconProps: { readonly size?: number }) =>
                  StackedPaperIcon(getReact(), typeof iconProps?.size === 'number' ? iconProps.size : 18),
              },
            ],
          })
          if (typeof disposeType === 'function') disposers.push(disposeType)
        }
      } catch {
        // Guard against duplicate tab registration during hot reload
      }
    }

    const dBody = registerSlots.inject(RIGHTBAR_TAB_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_SLOT,
          key: PROMPT_STASH_TAB_ID,
          locale: LOCALE_NAMESPACE,
        },
        Pane,
      ),
    )
    if (typeof dBody === 'function') disposers.push(dBody as () => void)

    const dTitle = registerSlots.inject(RIGHTBAR_TAB_TITLE_SLOT, () =>
      registerSlots.register(
        {
          name: RIGHTBAR_TAB_TITLE_SLOT,
          key: PROMPT_STASH_TAB_ID,
          locale: LOCALE_NAMESPACE,
        },
        PaneTitle,
      ),
    )
    if (typeof dTitle === 'function') disposers.push(dTitle as () => void)

    return () => {
      if (sidebarRightRef === rightCtrl) sidebarRightRef = undefined
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scoped) => {
      const tabsReg = safeGetService<SidebarRightTabsLike>(scoped, 'sidebarRightTabs')
      const rightCtrl = safeGetService<SidebarRightControllerLike>(scoped, 'sidebarRight')
      return mountRightbarTab(tabsReg, rightCtrl, scoped.slots ?? slots)
    })
  } else {
    const tabsReg = safeGetService<SidebarRightTabsLike>(ctx, 'sidebarRightTabs')
    const rightCtrl = safeGetService<SidebarRightControllerLike>(ctx, 'sidebarRight')
    if (tabsReg || rightCtrl) {
      runEffect(() => mountRightbarTab(tabsReg, rightCtrl, slots), 'dsh-sora-prompt-stash:rightbar-tab')
    }
  }
}

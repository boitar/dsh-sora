/**
 * Kettu + T3 style centered `Cmd/Ctrl+K` Command Search overlay for
 * `@dsh-sora/dsh-task-sidebar`.
 *
 * Features:
 * - Centered widescreen modal (`width: min(620px, 92vw)`) with VDI-safe zero-blur
 *   scrim, theme-variable styling, and zero transitions under `data-motion="off"`.
 * - Scope category pills with live hit counts:
 *   `all` | `sessions` | `messages` | `workspaces` | `actions`.
 * - Empty-query instant discovery: Recent Sessions (top 6 with status, workspace,
 *   relative time) + Quick Actions (New Session, Toggle Rightbar, Switch View Mode,
 *   Appearance, Session Import, Sidebar Nav, About, General Settings).
 * - Multi-word case-folded AND matching with exact `<mark>` highlights (0 RegExp
 *   on user input -> 0 ReDoS).
 * - Full keyboard flow (`↑`/`↓` with `scrollIntoView`, `Tab`/`Shift+Tab` scope
 *   cycling, `Enter` execute/jump, `Esc` close + restore focus, IME-safe).
 * - Async read-only full-text conversation search (`GET /api/dsh-sora/search/conversations`)
 *   with ~180ms debounce, `AbortController` + `requestGeneration` race protection,
 *   and inline retry on failure without blocking instant local search.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/command-search
 */

import { type TaskSectionId, type ViewMode } from '../core/rules.ts'
import { t, type SupportedLocale, type TaskSidebarLocaleKey } from './locales.ts'
import {
  formatRelativeShort,
  getReact,
  getReactDom,
  ICONS,
  IconSvg,
  type EnrichedSession,
  type TaskSidebarClientContext,
  type WorkspaceViewLike,
} from './react-bridge.ts'

export const API_CONVERSATION_SEARCH_URL = './api/dsh-sora/search/conversations'
export const CONVERSATION_SEARCH_DEBOUNCE_MS = 180
export const RECENT_SESSIONS_LIMIT = 6
export const ALL_SCOPE_GROUP_PREVIEW_LIMIT = 4

export type CommandSearchScope = 'all' | 'sessions' | 'messages' | 'workspaces' | 'actions'

export const COMMAND_SEARCH_SCOPES: readonly CommandSearchScope[] = [
  'all',
  'sessions',
  'messages',
  'workspaces',
  'actions',
]

export interface ConversationMessageHit {
  readonly sessionId: string
  readonly title: string
  readonly cwd: string | null
  readonly role: 'user' | 'assistant'
  readonly snippet: string
  readonly updatedAt: number
  readonly matchCount: number
}

export interface CommandQuickAction {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly keywords: string
  readonly shortcutHint?: string
  readonly run: () => void
}

export interface HighlightSpan {
  readonly start: number
  readonly end: number
}

/**
 * Split a search query into deduplicated case-folded whitespace tokens.
 * Never constructs a `RegExp` from user input.
 */
export function tokenizeSearchQuery(query: string): readonly string[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of trimmed.split(/\s+/)) {
    if (part && !seen.has(part)) {
      seen.add(part)
      out.push(part)
    }
  }
  return out
}

/**
 * Case-folded multi-token AND substring check (0 RegExp).
 */
export function matchesAllTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const lower = haystack.toLowerCase()
  for (const tok of tokens) {
    if (lower.indexOf(tok) === -1) return false
  }
  return true
}

/**
 * Compute sorted, merged character highlight spans for all occurrences of all
 * tokens inside `text` using pure case-folded `.indexOf()` (0 RegExp).
 */
export function findHighlightSpans(
  text: string,
  tokens: readonly string[],
): readonly HighlightSpan[] {
  if (!text || tokens.length === 0) return []
  const lower = text.toLowerCase()
  const raw: HighlightSpan[] = []

  for (const tok of tokens) {
    if (!tok) continue
    let pos = 0
    while (pos < lower.length) {
      const idx = lower.indexOf(tok, pos)
      if (idx === -1) break
      raw.push({ start: idx, end: idx + tok.length })
      pos = idx + tok.length
    }
  }

  if (raw.length === 0) return []
  raw.sort((a, b) => a.start - b.start || b.end - a.end)

  const merged: HighlightSpan[] = [raw[0]!]
  for (let i = 1; i < raw.length; i += 1) {
    const cur = raw[i]!
    const prev = merged[merged.length - 1]!
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) {
        merged[merged.length - 1] = { start: prev.start, end: cur.end }
      }
    } else {
      merged.push(cur)
    }
  }
  return merged
}

/**
 * Render `text` with exact multi-token `<mark>` highlights.
 */
export function renderMultiTokenHighlight(
  React: ReturnType<typeof getReact>,
  text: string,
  tokens: readonly string[],
): unknown {
  const spans = findHighlightSpans(text, tokens)
  if (spans.length === 0) return text
  const nodes: unknown[] = []
  let cursor = 0
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!
    if (sp.start > cursor) {
      nodes.push(text.slice(cursor, sp.start))
    }
    nodes.push(
      React.createElement(
        'mark',
        { key: `cm-${i}`, className: 'dsh-cmd-mark' },
        text.slice(sp.start, sp.end),
      ),
    )
    cursor = sp.end
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

export interface CommandSearchSessionRow {
  readonly kind: 'session'
  readonly key: string
  readonly session: EnrichedSession
  readonly section: TaskSectionId
}

export interface CommandSearchMessageRow {
  readonly kind: 'message'
  readonly key: string
  readonly hit: ConversationMessageHit
  readonly session?: EnrichedSession
}

export interface CommandSearchWorkspaceRow {
  readonly kind: 'workspace'
  readonly key: string
  readonly workspace: WorkspaceViewLike
  readonly sessionCount: number
}

export interface CommandSearchActionRow {
  readonly kind: 'action'
  readonly key: string
  readonly action: CommandQuickAction
}

export interface CommandSearchViewAllRow {
  readonly kind: 'view-all'
  readonly key: string
  readonly targetScope: Exclude<CommandSearchScope, 'all'>
  readonly totalCount: number
}

export type CommandSearchFlatItem =
  | CommandSearchSessionRow
  | CommandSearchMessageRow
  | CommandSearchWorkspaceRow
  | CommandSearchActionRow
  | CommandSearchViewAllRow

export interface CommandSearchGroup {
  readonly id: 'recent' | 'sessions' | 'messages' | 'workspaces' | 'actions'
  readonly labelKey: TaskSidebarLocaleKey
  readonly totalCount: number
  readonly targetScope: Exclude<CommandSearchScope, 'all'>
  readonly items: readonly CommandSearchFlatItem[]
}

export interface CommandSearchModel {
  readonly hasQuery: boolean
  readonly tokens: readonly string[]
  readonly counts: Readonly<Record<CommandSearchScope, number>>
  readonly groups: readonly CommandSearchGroup[]
  readonly flatItems: readonly CommandSearchFlatItem[]
}

export function buildCommandSearchModel(input: {
  readonly query: string
  readonly scope: CommandSearchScope
  readonly sessions: readonly EnrichedSession[]
  readonly sectionBySessionId: ReadonlyMap<string, TaskSectionId>
  readonly workspaces: readonly WorkspaceViewLike[]
  readonly actions: readonly CommandQuickAction[]
  readonly messageHits: readonly ConversationMessageHit[]
}): CommandSearchModel {
  const tokens = tokenizeSearchQuery(input.query)
  const hasQuery = tokens.length > 0
  const sessionById = new Map<string, EnrichedSession>()
  const nonBlankSessions: EnrichedSession[] = []
  for (const s of input.sessions) {
    if (s.blank) continue
    sessionById.set(s.id, s)
    nonBlankSessions.push(s)
  }

  // Sessions: empty query -> top 6 recent non-archived sessions; with query -> all matching sessions (incl. settled/archived)
  const matchedSessions: EnrichedSession[] = hasQuery
    ? nonBlankSessions
        .filter((s) =>
          matchesAllTokens(`${s.title} ${s.workspaceTitle} ${s.workspacePath ?? ''} ${s.cwd ?? ''}`, tokens),
        )
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    : nonBlankSessions
        .filter((s) => !s.archived)
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .slice(0, RECENT_SESSIONS_LIMIT)

  // Workspaces
  const matchedWorkspaces: WorkspaceViewLike[] = hasQuery
    ? input.workspaces.filter((ws) => matchesAllTokens(`${ws.title} ${ws.path}`, tokens))
    : [...input.workspaces]

  // Actions
  const matchedActions: CommandQuickAction[] = hasQuery
    ? input.actions.filter((act) =>
        matchesAllTokens(`${act.label} ${act.description} ${act.keywords}`, tokens),
      )
    : [...input.actions]

  // Messages (only populated when query.trim().length >= 2)
  const matchedMessages: readonly ConversationMessageHit[] = hasQuery ? input.messageHits : []

  const counts: Record<CommandSearchScope, number> = {
    all: hasQuery
      ? matchedSessions.length + matchedMessages.length + matchedWorkspaces.length + matchedActions.length
      : matchedSessions.length + matchedActions.length,
    sessions: matchedSessions.length,
    messages: matchedMessages.length,
    workspaces: matchedWorkspaces.length,
    actions: matchedActions.length,
  }

  const makeSessionRow = (s: EnrichedSession): CommandSearchSessionRow => ({
    kind: 'session',
    key: `session:${s.id}`,
    session: s,
    section: input.sectionBySessionId.get(s.id) ?? (s.archived ? 'archived' : 'active'),
  })

  const makeMessageRow = (hit: ConversationMessageHit): CommandSearchMessageRow => ({
    kind: 'message',
    key: `message:${hit.sessionId}`,
    hit,
    session: sessionById.get(hit.sessionId),
  })

  const makeWorkspaceRow = (ws: WorkspaceViewLike): CommandSearchWorkspaceRow => {
    let count = 0
    for (const sid of ws.sessionIds ?? []) {
      const found = sessionById.get(sid)
      if (found && !found.archived) count += 1
    }
    return {
      kind: 'workspace',
      key: `workspace:${ws.workspaceId}`,
      workspace: ws,
      sessionCount: count,
    }
  }

  const makeActionRow = (action: CommandQuickAction): CommandSearchActionRow => ({
    kind: 'action',
    key: `action:${action.id}`,
    action,
  })

  const groups: CommandSearchGroup[] = []
  const previewLimit = ALL_SCOPE_GROUP_PREVIEW_LIMIT

  if (!hasQuery) {
    if (input.scope === 'all' || input.scope === 'sessions') {
      if (matchedSessions.length > 0) {
        groups.push({
          id: 'recent',
          labelKey: 'cmdSearch.groupRecent',
          totalCount: matchedSessions.length,
          targetScope: 'sessions',
          items: matchedSessions.map(makeSessionRow),
        })
      }
    }
    if (input.scope === 'workspaces' && matchedWorkspaces.length > 0) {
      groups.push({
        id: 'workspaces',
        labelKey: 'cmdSearch.groupWorkspaces',
        totalCount: matchedWorkspaces.length,
        targetScope: 'workspaces',
        items: matchedWorkspaces.map(makeWorkspaceRow),
      })
    }
    if (input.scope === 'all' || input.scope === 'actions') {
      if (matchedActions.length > 0) {
        groups.push({
          id: 'actions',
          labelKey: 'cmdSearch.groupActions',
          totalCount: matchedActions.length,
          targetScope: 'actions',
          items: matchedActions.map(makeActionRow),
        })
      }
    }
  } else {
    const pushGroup = (
      id: 'sessions' | 'messages' | 'workspaces' | 'actions',
      labelKey: TaskSidebarLocaleKey,
      allRows: CommandSearchFlatItem[],
    ) => {
      if (allRows.length === 0) return
      if (input.scope === 'all' && allRows.length > previewLimit) {
        const sliced = allRows.slice(0, previewLimit)
        sliced.push({
          kind: 'view-all',
          key: `view-all:${id}`,
          targetScope: id,
          totalCount: allRows.length,
        })
        groups.push({
          id,
          labelKey,
          totalCount: allRows.length,
          targetScope: id,
          items: sliced,
        })
      } else {
        groups.push({
          id,
          labelKey,
          totalCount: allRows.length,
          targetScope: id,
          items: allRows,
        })
      }
    }

    if (input.scope === 'all' || input.scope === 'sessions') {
      pushGroup('sessions', 'cmdSearch.groupSessions', matchedSessions.map(makeSessionRow))
    }
    if (input.scope === 'all' || input.scope === 'messages') {
      pushGroup('messages', 'cmdSearch.groupMessages', matchedMessages.map(makeMessageRow))
    }
    if (input.scope === 'all' || input.scope === 'workspaces') {
      pushGroup('workspaces', 'cmdSearch.groupWorkspaces', matchedWorkspaces.map(makeWorkspaceRow))
    }
    if (input.scope === 'all' || input.scope === 'actions') {
      pushGroup('actions', 'cmdSearch.groupActionsMatch', matchedActions.map(makeActionRow))
    }
  }

  const flatItems: CommandSearchFlatItem[] = []
  for (const grp of groups) {
    for (const item of grp.items) {
      flatItems.push(item)
    }
  }

  return {
    hasQuery,
    tokens,
    counts,
    groups,
    flatItems,
  }
}

interface SettingsShellStoreLike {
  create?(): {
    readonly actions?: {
      open?(): void
      openSection?(sectionId: string): void
    }
  }
}

/**
 * Open the native DSH Settings modal directly to a specific `settings.section`
 * (e.g., `'general'`, `'dsh-sora-offline-skins'`, `'dsh-sora-session-import'`,
 * `'dsh-sora-sidebar-nav'`, `'dsh-sora-about'`).
 *
 * Uses the singleton `sidebar.settings` slot store (`actions.openSection`),
 * falling back cleanly to DOM trigger activation when unavailable in isolated tests.
 */
export function openSettingsSection(
  ctx: TaskSidebarClientContext,
  sectionId: string,
): boolean {
  try {
    const entries =
      ctx.slots?.entriesOfSlot?.('sidebar.settings')
      ?? ctx.slots?.entries?.('sidebar.settings')
      ?? []
    for (const entry of entries) {
      const store = (entry as { store?: SettingsShellStoreLike; options?: { store?: SettingsShellStoreLike } })
        .options?.store
        ?? (entry as { store?: SettingsShellStoreLike }).store
      const inst = typeof store?.create === 'function' ? store.create() : undefined
      if (typeof inst?.actions?.openSection === 'function') {
        inst.actions.openSection(sectionId)
        return true
      }
      if (typeof inst?.actions?.open === 'function') {
        inst.actions.open()
        return true
      }
    }
  } catch {
    // Fall through to DOM trigger fallback
  }

  if (typeof document !== 'undefined') {
    try {
      const trigger = document.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="dialog"][aria-keyshortcuts]',
      )
      if (trigger) {
        trigger.click()
        return true
      }
    } catch {
      // ignore
    }
  }
  return false
}

export interface CommandSearchModalProps {
  readonly open: boolean
  readonly locale: SupportedLocale
  readonly sessions: readonly EnrichedSession[]
  readonly sectionBySessionId: ReadonlyMap<string, TaskSectionId>
  readonly workspaces: readonly WorkspaceViewLike[]
  readonly viewMode: ViewMode
  readonly nowMs: number
  readonly ctx: TaskSidebarClientContext
  readonly onClose: () => void
  readonly onOpenSession: (sessionId: string) => void
  readonly onOpenWorkspace: (workspace: WorkspaceViewLike) => void
  readonly onNewSession: () => void
  readonly onToggleRightbar: () => void
  readonly onToggleViewMode: () => void
  readonly fetchFn?: typeof fetch
}

function sessionStatusBadgeText(
  s: EnrichedSession,
  section: TaskSectionId,
  locale: SupportedLocale,
): { readonly label: string; readonly tone: 'warn' | 'error' | 'running' | 'accent' | 'muted' } | null {
  if (s.pendingInteraction === 'approval') return { label: t(locale, 'status.shortApproval'), tone: 'warn' }
  if (s.pendingInteraction === 'plan-review') return { label: t(locale, 'status.shortPlan'), tone: 'warn' }
  if (s.pendingInteraction === 'question') return { label: t(locale, 'status.shortQuestion'), tone: 'warn' }
  if (s.hasError) return { label: t(locale, 'status.shortError'), tone: 'error' }
  if (s.running) return { label: t(locale, 'status.shortRunning'), tone: 'running' }
  if (s.completionUnread) return { label: t(locale, 'status.shortDone'), tone: 'accent' }
  if (s.archived) return { label: t(locale, 'search.archivedBadge'), tone: 'muted' }
  if (section === 'snoozed') return { label: t(locale, 'search.snoozedBadge'), tone: 'muted' }
  if (section === 'settled') return { label: t(locale, 'search.settledBadge'), tone: 'muted' }
  return null
}

function scopeLabelKey(scope: CommandSearchScope): TaskSidebarLocaleKey {
  switch (scope) {
    case 'all':
      return 'cmdSearch.scopeAll'
    case 'sessions':
      return 'cmdSearch.scopeSessions'
    case 'messages':
      return 'cmdSearch.scopeMessages'
    case 'workspaces':
      return 'cmdSearch.scopeWorkspaces'
    case 'actions':
      return 'cmdSearch.scopeActions'
  }
}

export function CommandSearchModal(props: CommandSearchModalProps): unknown {
  const React = getReact()
  const {
    open,
    locale,
    sessions,
    sectionBySessionId,
    workspaces,
    viewMode,
    nowMs,
    ctx,
    onClose,
    onOpenSession,
    onOpenWorkspace,
    onNewSession,
    onToggleRightbar,
    onToggleViewMode,
    fetchFn,
  } = props

  const [query, setQuery] = React.useState('')
  const [scope, setScope] = React.useState<CommandSearchScope>('all')
  const [activeIndex, setActiveIndex] = React.useState(0)
  const [messageHits, setMessageHits] = React.useState<readonly ConversationMessageHit[]>([])
  const [messagesLoading, setMessagesLoading] = React.useState(false)
  const [messagesError, setMessagesError] = React.useState<string | null>(null)
  const [retryTick, setRetryTick] = React.useState(0)

  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const isComposingRef = React.useRef(false)
  const requestGenRef = React.useRef(0)

  // Reset transient state & focus input on open
  React.useEffect(() => {
    if (!open) {
      requestGenRef.current += 1
      return
    }
    setQuery('')
    setScope('all')
    setActiveIndex(0)
    setMessageHits([])
    setMessagesLoading(false)
    setMessagesError(null)
    const timer = setTimeout(() => {
      inputRef.current?.focus()
    }, 10)
    return () => clearTimeout(timer)
  }, [open])

  // Debounced read-only conversation full-text search with AbortController + requestGeneration
  const trimmedQuery = query.trim()
  React.useEffect(() => {
    if (!open) return
    if (trimmedQuery.length < 2) {
      requestGenRef.current += 1
      setMessageHits([])
      setMessagesLoading(false)
      setMessagesError(null)
      return
    }

    const activeFetch = fetchFn ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!activeFetch) {
      setMessageHits([])
      setMessagesLoading(false)
      return
    }

    const gen = ++requestGenRef.current
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
    setMessagesLoading(true)
    setMessagesError(null)

    const timer = setTimeout(() => {
      ;(async () => {
        try {
          const url = `${API_CONVERSATION_SEARCH_URL}?q=${encodeURIComponent(trimmedQuery)}&limit=20`
          const resp = await activeFetch(url, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
            signal: controller?.signal,
          })
          if (gen !== requestGenRef.current) return
          if (!resp.ok) {
            setMessageHits([])
            setMessagesError(`HTTP ${resp.status}`)
            setMessagesLoading(false)
            return
          }
          const data = (await resp.json()) as { items?: ConversationMessageHit[] }
          if (gen !== requestGenRef.current) return
          setMessageHits(Array.isArray(data?.items) ? data.items : [])
          setMessagesError(null)
          setMessagesLoading(false)
        } catch (err) {
          if (gen !== requestGenRef.current) return
          if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
            return
          }
          setMessageHits([])
          setMessagesError(err instanceof Error ? err.message : 'search failed')
          setMessagesLoading(false)
        }
      })()
    }, CONVERSATION_SEARCH_DEBOUNCE_MS)

    return () => {
      clearTimeout(timer)
      controller?.abort()
    }
  }, [open, trimmedQuery, retryTick, fetchFn])

  const quickActions = React.useMemo<readonly CommandQuickAction[]>(
    () => [
      {
        id: 'new-session',
        label: t(locale, 'cmdSearch.actionNewSession'),
        description: t(locale, 'cmdSearch.actionNewSessionDesc'),
        keywords: 'new session chat conversation create 新建 对话 会话',
        run: onNewSession,
      },
      {
        id: 'toggle-rightbar',
        label: t(locale, 'cmdSearch.actionToggleRightbar'),
        description: t(locale, 'cmdSearch.actionToggleRightbarDesc'),
        keywords: 'right sidebar panel toggle 右侧栏 面板 切换',
        shortcutHint: '⌘⌥B',
        run: onToggleRightbar,
      },
      {
        id: 'switch-view-mode',
        label: t(
          locale,
          viewMode === 'status'
            ? 'cmdSearch.actionSwitchModeWorkspace'
            : 'cmdSearch.actionSwitchModeStatus',
        ),
        description: t(locale, 'cmdSearch.actionSwitchModeDesc'),
        keywords: 'mode view workspace status tree stream 模式 视图 工作区 任务 状态流',
        run: onToggleViewMode,
      },
      {
        id: 'open-appearance',
        label: t(locale, 'cmdSearch.actionOpenAppearance'),
        description: t(locale, 'cmdSearch.actionOpenAppearanceDesc'),
        keywords: 'appearance theme skin dark light motion background 外观 主题 皮肤 背景 动效',
        run: () => {
          openSettingsSection(ctx, 'dsh-sora-offline-skins')
        },
      },
      {
        id: 'open-import',
        label: t(locale, 'cmdSearch.actionOpenImport'),
        description: t(locale, 'cmdSearch.actionOpenImportDesc'),
        keywords: 'import session migrate mcp skills 数据导入 导入 迁移 历史会话',
        run: () => {
          openSettingsSection(ctx, 'dsh-sora-session-import')
        },
      },
      {
        id: 'open-sidebar-nav',
        label: t(locale, 'cmdSearch.actionOpenSidebarNav'),
        description: t(locale, 'cmdSearch.actionOpenSidebarNavDesc'),
        keywords: 'sidebar navigation pin collapse 左侧栏 导航 快捷入口 置顶',
        run: () => {
          openSettingsSection(ctx, 'dsh-sora-sidebar-nav')
        },
      },
      {
        id: 'open-about',
        label: t(locale, 'cmdSearch.actionOpenAbout'),
        description: t(locale, 'cmdSearch.actionOpenAboutDesc'),
        keywords: 'about version release feedback license 关于 版本 问题反馈 许可',
        run: () => {
          openSettingsSection(ctx, 'dsh-sora-about')
        },
      },
      {
        id: 'open-general',
        label: t(locale, 'cmdSearch.actionOpenGeneral'),
        description: t(locale, 'cmdSearch.actionOpenGeneralDesc'),
        keywords: 'general settings preferences data dir dsh home 通用 设置 数据目录',
        run: () => {
          openSettingsSection(ctx, 'general')
        },
      },
    ],
    [locale, viewMode, ctx, onNewSession, onToggleRightbar, onToggleViewMode],
  )

  const model = React.useMemo(
    () =>
      buildCommandSearchModel({
        query,
        scope,
        sessions,
        sectionBySessionId,
        workspaces,
        actions: quickActions,
        messageHits,
      }),
    [query, scope, sessions, sectionBySessionId, workspaces, quickActions, messageHits],
  )

  // Keep activeIndex in bounds whenever filtered results change
  React.useEffect(() => {
    setActiveIndex(0)
  }, [query, scope])

  React.useEffect(() => {
    if (model.flatItems.length === 0) return
    if (activeIndex >= model.flatItems.length) {
      setActiveIndex(model.flatItems.length - 1)
    }
  }, [activeIndex, model.flatItems.length])

  // Auto-scroll active item into view
  React.useEffect(() => {
    if (!open || !listRef.current) return
    const selectedEl = listRef.current.querySelector<HTMLElement>('[data-cmd-selected="true"]')
    selectedEl?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex, scope, query, model.flatItems.length])

  const executeItem = React.useCallback(
    (item: CommandSearchFlatItem) => {
      if (item.kind === 'view-all') {
        setScope(item.targetScope)
        setActiveIndex(0)
        inputRef.current?.focus()
        return
      }
      onClose()
      if (item.kind === 'session') {
        onOpenSession(item.session.id)
      } else if (item.kind === 'message') {
        onOpenSession(item.hit.sessionId)
      } else if (item.kind === 'workspace') {
        onOpenWorkspace(item.workspace)
      } else if (item.kind === 'action') {
        item.action.run()
      }
    },
    [onClose, onOpenSession, onOpenWorkspace],
  )

  if (!open) return null

  const flatIndexByKey = new Map<string, number>()
  model.flatItems.forEach((item, idx) => {
    flatIndexByKey.set(item.key, idx)
  })

  const onDialogKeyDown = (e: KeyboardEvent) => {
    if (isComposingRef.current || e.isComposing || e.keyCode === 229) {
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      const idx = COMMAND_SEARCH_SCOPES.indexOf(scope)
      const delta = e.shiftKey ? -1 : 1
      const nextIdx = (idx + delta + COMMAND_SEARCH_SCOPES.length) % COMMAND_SEARCH_SCOPES.length
      setScope(COMMAND_SEARCH_SCOPES[nextIdx]!)
      setActiveIndex(0)
      inputRef.current?.focus()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (model.flatItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % model.flatItems.length)
      }
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (model.flatItems.length > 0) {
        setActiveIndex((prev) => (prev - 1 + model.flatItems.length) % model.flatItems.length)
      }
      return
    }
    if (e.key === 'Enter') {
      const target = model.flatItems[activeIndex]
      if (target) {
        e.preventDefault()
        e.stopPropagation()
        executeItem(target)
      }
    }
  }

  const renderFlatRow = (item: CommandSearchFlatItem): unknown => {
    const idx = flatIndexByKey.get(item.key) ?? -1
    const isSelected = idx === activeIndex

    if (item.kind === 'view-all') {
      return React.createElement(
        'button',
        {
          key: item.key,
          type: 'button',
          role: 'option',
          className: 'dsh-cmd-item dsh-cmd-item--viewall',
          'aria-selected': isSelected ? 'true' : 'false',
          'data-cmd-selected': isSelected ? 'true' : 'false',
          'data-cmd-view-all': item.targetScope,
          onMouseEnter: () => setActiveIndex(idx),
          onClick: () => executeItem(item),
        },
        React.createElement(
          'span',
          null,
          t(locale, 'cmdSearch.viewAll', { count: item.totalCount }),
        ),
        IconSvg(React, 13, ICONS.chevronRight),
      )
    }

    if (item.kind === 'session') {
      const s = item.session
      const badge = sessionStatusBadgeText(s, item.section, locale)
      const relTime = formatRelativeShort(s.lastActivityAt, nowMs, locale)
      return React.createElement(
        'button',
        {
          key: item.key,
          type: 'button',
          role: 'option',
          className: 'dsh-cmd-item',
          'aria-selected': isSelected ? 'true' : 'false',
          'data-cmd-selected': isSelected ? 'true' : 'false',
          'data-cmd-item-kind': 'session',
          'data-cmd-session-id': s.id,
          onMouseEnter: () => setActiveIndex(idx),
          onClick: () => executeItem(item),
        },
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-icon' },
          IconSvg(React, 15, ICONS.inbox),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-main' },
          React.createElement(
            'span',
            { className: 'dsh-cmd-item-title' },
            renderMultiTokenHighlight(React, s.title, model.tokens),
          ),
          React.createElement(
            'span',
            { className: 'dsh-cmd-item-sub' },
            React.createElement(
              'span',
              { className: 'dsh-cmd-tag' },
              renderMultiTokenHighlight(React, s.workspaceTitle, model.tokens),
            ),
            badge
              ? React.createElement(
                  'span',
                  { className: 'dsh-cmd-status', 'data-tone': badge.tone },
                  badge.label,
                )
              : null,
          ),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-trailing' },
          relTime ? React.createElement('span', { className: 'dsh-cmd-time' }, relTime) : null,
          isSelected ? React.createElement('span', { className: 'dsh-cmd-kbd' }, '↵') : null,
        ),
      )
    }

    if (item.kind === 'message') {
      const hit = item.hit
      const title = item.session?.title || hit.title || hit.sessionId
      const relTime = formatRelativeShort(hit.updatedAt, nowMs, locale)
      const roleLabel = hit.role === 'user' ? t(locale, 'cmdSearch.roleUser') : t(locale, 'cmdSearch.roleAssistant')
      return React.createElement(
        'button',
        {
          key: item.key,
          type: 'button',
          role: 'option',
          className: 'dsh-cmd-item dsh-cmd-item--message',
          'aria-selected': isSelected ? 'true' : 'false',
          'data-cmd-selected': isSelected ? 'true' : 'false',
          'data-cmd-item-kind': 'message',
          'data-cmd-session-id': hit.sessionId,
          onMouseEnter: () => setActiveIndex(idx),
          onClick: () => executeItem(item),
        },
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-icon' },
          IconSvg(React, 15, ICONS.search),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-main' },
          React.createElement(
            'span',
            { className: 'dsh-cmd-item-title-row' },
            React.createElement('span', { className: 'dsh-cmd-item-title' }, title),
            React.createElement('span', { className: 'dsh-cmd-tag' }, roleLabel),
          ),
          React.createElement(
            'span',
            { className: 'dsh-cmd-snippet' },
            renderMultiTokenHighlight(React, hit.snippet, model.tokens),
          ),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-trailing' },
          relTime ? React.createElement('span', { className: 'dsh-cmd-time' }, relTime) : null,
          isSelected ? React.createElement('span', { className: 'dsh-cmd-kbd' }, '↵') : null,
        ),
      )
    }

    if (item.kind === 'workspace') {
      const ws = item.workspace
      return React.createElement(
        'button',
        {
          key: item.key,
          type: 'button',
          role: 'option',
          className: 'dsh-cmd-item',
          'aria-selected': isSelected ? 'true' : 'false',
          'data-cmd-selected': isSelected ? 'true' : 'false',
          'data-cmd-item-kind': 'workspace',
          'data-cmd-workspace-id': ws.workspaceId,
          onMouseEnter: () => setActiveIndex(idx),
          onClick: () => executeItem(item),
        },
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-icon' },
          IconSvg(React, 15, ICONS.folder),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-main' },
          React.createElement(
            'span',
            { className: 'dsh-cmd-item-title' },
            renderMultiTokenHighlight(React, ws.title, model.tokens),
          ),
          React.createElement(
            'span',
            { className: 'dsh-cmd-item-sub dsh-cmd-mono' },
            renderMultiTokenHighlight(React, ws.path, model.tokens),
          ),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-trailing' },
          React.createElement(
            'span',
            { className: 'dsh-cmd-time' },
            t(locale, 'cmdSearch.workspaceSessionCount', { count: item.sessionCount }),
          ),
          isSelected ? React.createElement('span', { className: 'dsh-cmd-kbd' }, '↵') : null,
        ),
      )
    }

    // Action row
    const act = item.action
    return React.createElement(
      'button',
      {
        key: item.key,
        type: 'button',
        role: 'option',
        className: 'dsh-cmd-item',
        'aria-selected': isSelected ? 'true' : 'false',
        'data-cmd-selected': isSelected ? 'true' : 'false',
        'data-cmd-item-kind': 'action',
        'data-cmd-action-id': act.id,
        onMouseEnter: () => setActiveIndex(idx),
        onClick: () => executeItem(item),
      },
      React.createElement(
        'span',
        { className: 'dsh-cmd-item-icon' },
        IconSvg(React, 15, act.id === 'new-session' ? ICONS.plus : ICONS.sliders),
      ),
      React.createElement(
        'span',
        { className: 'dsh-cmd-item-main' },
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-title' },
          renderMultiTokenHighlight(React, act.label, model.tokens),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-item-sub' },
          renderMultiTokenHighlight(React, act.description, model.tokens),
        ),
      ),
      React.createElement(
        'span',
        { className: 'dsh-cmd-item-trailing' },
        act.shortcutHint
          ? React.createElement('span', { className: 'dsh-cmd-kbd' }, act.shortcutHint)
          : isSelected
            ? React.createElement('span', { className: 'dsh-cmd-kbd' }, '↵')
            : null,
      ),
    )
  }

  const showMessageStatusBox =
    (scope === 'messages' || (scope === 'all' && trimmedQuery.length >= 2))
    && (
      (scope === 'messages' && trimmedQuery.length < 2)
      || messagesLoading
      || messagesError !== null
    )

  const renderMessageStatusBanner = (): unknown => {
    if (!showMessageStatusBox) return null
    if (scope === 'messages' && trimmedQuery.length === 0) {
      return React.createElement(
        'div',
        { className: 'dsh-cmd-status-box', 'data-cmd-messages-hint': 'empty' },
        t(locale, 'cmdSearch.emptyQueryMessagesHint'),
      )
    }
    if (scope === 'messages' && trimmedQuery.length === 1) {
      return React.createElement(
        'div',
        { className: 'dsh-cmd-status-box', 'data-cmd-messages-hint': 'short' },
        t(locale, 'cmdSearch.minCharsMessagesHint'),
      )
    }
    if (messagesLoading) {
      return React.createElement(
        'div',
        { className: 'dsh-cmd-status-box', 'data-cmd-messages-loading': 'true', role: 'status' },
        t(locale, 'cmdSearch.searchingMessages'),
      )
    }
    if (messagesError !== null) {
      return React.createElement(
        'div',
        { className: 'dsh-cmd-status-box dsh-cmd-status-box--error', 'data-cmd-messages-error': 'true', role: 'alert' },
        React.createElement('span', null, t(locale, 'cmdSearch.messagesError')),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dsh-cmd-retry-btn',
            'data-cmd-messages-retry': 'true',
            onClick: () => setRetryTick((n) => n + 1),
          },
          t(locale, 'cmdSearch.retry'),
        ),
      )
    }
    return null
  }

  const modalNode = React.createElement(
    'div',
    {
      className: 'dsh-cmd-scrim',
      'data-command-search-scrim': 'true',
      onMouseDown: (e: MouseEvent) => {
        if (e.target === e.currentTarget) {
          onClose()
        }
      },
    },
    React.createElement(
      'div',
      {
        className: 'dsh-cmd-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t(locale, 'cmdSearch.dialogLabel'),
        'data-command-search-dialog': 'true',
        'data-shortcut-modal': 'command-search',
        onKeyDown: onDialogKeyDown,
      },
      // Top search input bar
      React.createElement(
        'div',
        { className: 'dsh-cmd-input-row' },
        React.createElement(
          'span',
          { className: 'dsh-cmd-input-icon' },
          IconSvg(React, 16, ICONS.search),
        ),
        React.createElement('input', {
          ref: inputRef,
          type: 'text',
          className: 'dsh-cmd-input',
          'data-command-search-input': 'true',
          value: query,
          placeholder: t(locale, 'cmdSearch.placeholder'),
          'aria-label': t(locale, 'cmdSearch.dialogLabel'),
          autoComplete: 'off',
          spellCheck: false,
          onCompositionStart: () => {
            isComposingRef.current = true
          },
          onCompositionEnd: () => {
            isComposingRef.current = false
          },
          onChange: (e: Event) => {
            setQuery((e.target as HTMLInputElement).value)
          },
        }),
        query
          ? React.createElement(
              'button',
              {
                type: 'button',
                className: 'dsh-cmd-clear-btn',
                'data-command-search-clear': 'true',
                title: t(locale, 'cmdSearch.clear'),
                'aria-label': t(locale, 'cmdSearch.clear'),
                onClick: () => {
                  setQuery('')
                  inputRef.current?.focus()
                },
              },
              IconSvg(React, 13, ICONS.close),
            )
          : null,
        React.createElement('span', { className: 'dsh-cmd-kbd', 'aria-hidden': 'true' }, 'Esc'),
      ),

      // Scope pill bar with live hit counts
      React.createElement(
        'div',
        { className: 'dsh-cmd-scopes', role: 'tablist', 'aria-label': t(locale, 'cmdSearch.hintScope') },
        ...COMMAND_SEARCH_SCOPES.map((sc) => {
          const active = sc === scope
          return React.createElement(
            'button',
            {
              key: sc,
              type: 'button',
              role: 'tab',
              className: 'dsh-cmd-scope-pill',
              'aria-selected': active ? 'true' : 'false',
              'data-cmd-scope': sc,
              'data-active': active ? 'true' : 'false',
              onClick: () => {
                setScope(sc)
                setActiveIndex(0)
                inputRef.current?.focus()
              },
            },
            React.createElement('span', null, t(locale, scopeLabelKey(sc))),
            React.createElement(
              'span',
              { className: 'dsh-cmd-scope-count', 'data-cmd-scope-count': sc },
              String(model.counts[sc]),
            ),
          )
        }),
      ),

      // Scrollable results body
      React.createElement(
        'div',
        {
          ref: listRef,
          className: 'dsh-cmd-body',
          role: 'listbox',
          'data-command-search-results': 'true',
        },
        ...model.groups.map((grp) =>
          React.createElement(
            'div',
            {
              key: `grp-${grp.id}`,
              className: 'dsh-cmd-group',
              'data-cmd-group': grp.id,
            },
            React.createElement(
              'div',
              { className: 'dsh-cmd-group-head' },
              React.createElement('span', null, t(locale, grp.labelKey)),
              React.createElement('span', { className: 'dsh-cmd-group-count' }, String(grp.totalCount)),
            ),
            ...grp.items.map(renderFlatRow),
          ),
        ),
        renderMessageStatusBanner(),
        model.groups.length === 0 && !showMessageStatusBox
          ? React.createElement(
              'div',
              { className: 'dsh-cmd-empty', 'data-cmd-empty': 'true' },
              t(locale, 'cmdSearch.emptyResults'),
            )
          : null,
      ),

      // Keyboard shortcut footer
      React.createElement(
        'div',
        { className: 'dsh-cmd-footer', 'aria-hidden': 'true' },
        React.createElement(
          'span',
          { className: 'dsh-cmd-footer-hint' },
          React.createElement('span', { className: 'dsh-cmd-kbd' }, '↑↓'),
          React.createElement('span', null, t(locale, 'cmdSearch.hintNavigate')),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-footer-hint' },
          React.createElement('span', { className: 'dsh-cmd-kbd' }, 'Tab'),
          React.createElement('span', null, t(locale, 'cmdSearch.hintScope')),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-footer-hint' },
          React.createElement('span', { className: 'dsh-cmd-kbd' }, '↵'),
          React.createElement('span', null, t(locale, 'cmdSearch.hintOpen')),
        ),
        React.createElement(
          'span',
          { className: 'dsh-cmd-footer-hint' },
          React.createElement('span', { className: 'dsh-cmd-kbd' }, 'Esc'),
          React.createElement('span', null, t(locale, 'cmdSearch.hintClose')),
        ),
      ),
    ),
  )

  const reactDom = getReactDom()
  if (reactDom?.createPortal && typeof document !== 'undefined' && document.body) {
    return reactDom.createPortal(modalNode, document.body)
  }
  return modalNode
}

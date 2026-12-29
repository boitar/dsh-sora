/**
 * T3-style independent Right Sidebar Git Workbench Pane (`sidebar.right.pane.tab`
 * + `sidebar.right.pane.tab.title`) for `@dsh-sora/dsh-git-workbench`.
 *
 * Strictly zero bare text literals (all copy from `./locales.ts`),
 * zero `backdrop-filter`, zero `html[data-platform]`, and zero `node:*` imports.
 *
 * @module @dsh-sora/dsh-git-workbench/client/git-pane
 */

import {
  formatBytesCompact,
  resolveSessionWorkingContext,
  type ClientConflictState,
  type ClientGitBranch,
  type ClientGitCommit,
  type ClientGitDiff,
  type ClientGitFileEntry,
  type ClientGitInspect,
  type ClientGitStatus,
  type ClientPrStatus,
  type ClientWorktreeEntry,
  type ClientWorktreeList,
  type GitWorkbenchClientHub,
  type MergeStrategy,
  type SessionScopedSlotProps,
} from './api.ts'
import { AlertIcon, ChevronIcon, GitBranchIcon, RefreshIcon, SparkleIcon } from './icons.ts'
import { t, type GitWorkbenchLocaleKey, type SupportedLocale } from './locales.ts'

export type GitSubTab = 'changes' | 'merge' | 'worktrees'

export interface ReactHooksLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
}

export interface GitPaneDeps {
  readonly getReact: () => ReactHooksLike
  readonly readLocale: () => SupportedLocale
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly hub: GitWorkbenchClientHub
  readonly readFallbackCwd?: (sessionId?: string) => string
}

export function strategyMetaKeys(strategy: MergeStrategy): {
  readonly title: GitWorkbenchLocaleKey
  readonly sub: GitWorkbenchLocaleKey
  readonly desc: GitWorkbenchLocaleKey
} {
  if (strategy === 'ff-only') {
    return {
      title: 'merge.strategy.ffOnly.title',
      sub: 'merge.strategy.ffOnly.sub',
      desc: 'merge.strategy.ffOnly.desc',
    }
  }
  if (strategy === 'rebase-ff') {
    return {
      title: 'merge.strategy.rebaseFf.title',
      sub: 'merge.strategy.rebaseFf.sub',
      desc: 'merge.strategy.rebaseFf.desc',
    }
  }
  return {
    title: 'merge.strategy.squash.title',
    sub: 'merge.strategy.squash.sub',
    desc: 'merge.strategy.squash.desc',
  }
}

export function createGitWorkbenchPaneTitle(deps: GitPaneDeps): () => unknown {
  return function GitWorkbenchPaneTitle(): unknown {
    const React = deps.getReact()
    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    React.useEffect(() => deps.subscribeLocale(() => setLocale(deps.readLocale())), [])
    return React.createElement(
      'span',
      {
        title: t(locale, 'pane.tabTitle'),
        style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap', flexShrink: 0 },
      },
      GitBranchIcon(React, 14),
      React.createElement('span', null, t(locale, 'pane.tabShortTitle')),
    )
  }
}

function renderDiffLines(React: ReactHooksLike, diffText: string): unknown[] {
  const lines = diffText.split('\n')
  return lines.map((line, idx) => {
    let cls: string | undefined
    if (line.startsWith('+') && !line.startsWith('+++')) cls = 'dsh-gw-diff-add'
    else if (line.startsWith('-') && !line.startsWith('---')) cls = 'dsh-gw-diff-del'
    else if (line.startsWith('@@')) cls = 'dsh-gw-diff-hunk'
    return React.createElement('span', { key: `dl-${idx}`, className: cls }, `${line}\n`)
  })
}

export function createGitWorkbenchPane(deps: GitPaneDeps): (props?: SessionScopedSlotProps) => unknown {
  return function GitWorkbenchPane(props?: SessionScopedSlotProps): unknown {
    const React = deps.getReact()
    const h = React.createElement

    const sessionSnap = typeof props?.useSession === 'function' ? props.useSession((s) => s) : undefined
    const sessionsSnap = typeof props?.useSessions === 'function' ? props.useSessions((s) => s) : undefined
    const workspacesSnap = typeof props?.useWorkspaces === 'function' ? props.useWorkspaces((w) => w) : undefined
    const resolved = resolveSessionWorkingContext({
      propSessionId: props?.sessionId,
      injectedSessionId: props?.injectedSessionId,
      sessionSnap,
      sessionsSnap,
      workspacesSnap,
      readFallbackCwd: deps.readFallbackCwd,
    })
    const sessionId = resolved.sessionId
    const sessionCwd = resolved.cwd

    const [locale, setLocale] = React.useState<SupportedLocale>(() => deps.readLocale())
    const [cwd, setCwd] = React.useState<string>(() => deps.hub.getEffectiveCwd() || sessionCwd)
    const [subTab, setSubTab] = React.useState<GitSubTab>(() => deps.hub.consumeRequestedSubTab() ?? 'changes')
    const [loading, setLoading] = React.useState<boolean>(false)
    const [inspect, setInspect] = React.useState<ClientGitInspect | null>(null)
    const [status, setStatus] = React.useState<ClientGitStatus | null>(null)
    const [branches, setBranches] = React.useState<readonly ClientGitBranch[]>([])
    const [commits, setCommits] = React.useState<readonly ClientGitCommit[]>([])
    const [worktrees, setWorktrees] = React.useState<ClientWorktreeList | null>(null)
    const [prState, setPrState] = React.useState<ClientPrStatus | null>(null)

    const [expandedDiffKey, setExpandedDiffKey] = React.useState<string | null>(null)
    const [diffMap, setDiffMap] = React.useState<Record<string, ClientGitDiff | 'loading'>>({})
    const [confirmDiscard, setConfirmDiscard] = React.useState<string | null>(null)

    const [commitMsg, setCommitMsg] = React.useState<string>('')
    const [amend, setAmend] = React.useState<boolean>(false)
    const [aiGenerating, setAiGenerating] = React.useState<boolean>(false)
    const [committing, setCommitting] = React.useState<boolean>(false)

    const [mergeSource, setMergeSource] = React.useState<string>('')
    const [mergeTarget, setMergeTarget] = React.useState<string>('')
    const [mergeStrategy, setMergeStrategy] = React.useState<MergeStrategy>('squash')
    const [useGate, setUseGate] = React.useState<boolean>(false)
    const [gateCmd, setGateCmd] = React.useState<string>('')
    const [cleanupAfterMerge, setCleanupAfterMerge] = React.useState<boolean>(true)
    const [merging, setMerging] = React.useState<boolean>(false)
    const [conflictState, setConflictState] = React.useState<ClientConflictState | null>(null)

    const [prTitle, setPrTitle] = React.useState<string>('')
    const [prBody, setPrBody] = React.useState<string>('')
    const [prDraft, setPrDraft] = React.useState<boolean>(false)
    const [creatingPr, setCreatingPr] = React.useState<boolean>(false)

    const [newWtBranch, setNewWtBranch] = React.useState<string>('')
    const [creatingWt, setCreatingWt] = React.useState<boolean>(false)
    const [pruningWt, setPruningWt] = React.useState<boolean>(false)
    const [confirmForceWt, setConfirmForceWt] = React.useState<string | null>(null)

    const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
    const [toastMsg, setToastMsg] = React.useState<string | null>(null)

    const mountedRef = React.useRef<boolean>(true)
    const requestGenRef = React.useRef<number>(0)
    const activeCwdRef = React.useRef<string>(cwd)
    const activeSessionIdRef = React.useRef<string | undefined>(sessionId)
    const tr = (key: GitWorkbenchLocaleKey, params?: Readonly<Record<string, string | number>>): string =>
      t(locale, key, params)

    const refreshAll = React.useCallback(async (targetCwd: string, force: boolean = false) => {
      const reqGen = ++requestGenRef.current
      activeCwdRef.current = targetCwd
      const isStale = (): boolean =>
        !mountedRef.current || requestGenRef.current !== reqGen || activeCwdRef.current !== targetCwd

      if (!targetCwd) {
        setInspect(null)
        setStatus(null)
        setBranches([])
        setCommits([])
        setWorktrees(null)
        setPrState(null)
        setConflictState(null)
        setLoading(false)
        return
      }
      setLoading(true)
      setErrorMsg(null)
      try {
        const info = await deps.hub.inspect(targetCwd, force ? { force: true } : undefined)
        if (isStale()) return
        setInspect(info)
        if (!info.isGitRepo) {
          setStatus(null)
          setBranches([])
          setCommits([])
          setWorktrees(null)
          setPrState(null)
          setConflictState(null)
          return
        }

        const [stRes, brRes, cmRes, wtRes] = await Promise.all([
          deps.hub.status(targetCwd),
          deps.hub.branches(targetCwd),
          deps.hub.commits(targetCwd, info.baseBranch),
          deps.hub.worktrees(targetCwd),
        ])
        if (isStale()) return
        setStatus(stRes)
        setBranches(brRes.branches)
        setCommits(cmRes.commits)
        setWorktrees(wtRes)

        const branchNames = new Set(brRes.branches.map((b) => b.name))
        if (info.currentBranch && !info.detached) {
          setMergeSource((prev) => (prev && branchNames.has(prev) ? prev : info.currentBranch || ''))
        }
        if (info.baseBranch) {
          setMergeTarget((prev) => (prev && branchNames.has(prev) ? prev : info.baseBranch || ''))
        }

        if (info.conflictKind !== 'none' && info.conflictFiles.length > 0) {
          setConflictState((prev) =>
            prev && prev.cwd === (info.repoRoot ?? targetCwd)
              ? prev
              : {
                  kind: info.conflictKind,
                  files: info.conflictFiles,
                  cwd: info.repoRoot ?? targetCwd,
                  sourceBranch: info.currentBranch,
                  targetBranch: info.baseBranch,
                  aiPrompt: `${info.conflictFiles.join('\n')}`,
                },
          )
        } else {
          setConflictState(null)
        }

        if (info.remoteType === 'github') {
          try {
            const pr = await deps.hub.prStatus(targetCwd)
            if (!isStale()) setPrState(pr)
          } catch {
            if (!isStale()) setPrState(null)
          }
        } else {
          setPrState(null)
        }
      } catch (err) {
        if (isStale()) return
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        if (!isStale()) setLoading(false)
      }
    }, [])

    React.useEffect(() => {
      mountedRef.current = true
      const unsubLocale = deps.subscribeLocale(() => {
        if (mountedRef.current) setLocale(deps.readLocale())
      })
      return () => {
        mountedRef.current = false
        requestGenRef.current += 1
        unsubLocale()
      }
    }, [])

    React.useEffect(() => {
      const clearCwdBoundState = () => {
        setInspect(null)
        setStatus(null)
        setBranches([])
        setCommits([])
        setWorktrees(null)
        setPrState(null)
        setExpandedDiffKey(null)
        setDiffMap({})
        setConfirmDiscard(null)
        setCommitMsg('')
        setAmend(false)
        setMergeSource('')
        setMergeTarget('')
        setConflictState(null)
        setPrTitle('')
        setPrBody('')
        setNewWtBranch('')
        setConfirmForceWt(null)
        setErrorMsg(null)
        setToastMsg(null)
      }
      const syncFromHub = () => {
        if (!mountedRef.current) return
        const requestedTab = deps.hub.consumeRequestedSubTab()
        if (requestedTab) setSubTab(requestedTab)
        const nextCwd = deps.hub.getEffectiveCwd() || sessionCwd
        const cwdChanged = nextCwd !== activeCwdRef.current
        const sessionChanged = sessionId !== activeSessionIdRef.current
        if (cwdChanged || sessionChanged) {
          activeCwdRef.current = nextCwd
          activeSessionIdRef.current = sessionId
          requestGenRef.current += 1
          clearCwdBoundState()
        }
        setCwd(nextCwd)
        if (nextCwd) {
          void refreshAll(nextCwd)
        } else {
          clearCwdBoundState()
        }
      }
      const unsubHub = deps.hub.subscribe(syncFromHub)
      const notified =
        sessionId || sessionCwd
          ? deps.hub.setActiveSessionContext(sessionId, sessionCwd)
          : false
      if (!notified) {
        syncFromHub()
      }
      return () => {
        requestGenRef.current += 1
        unsubHub()
      }
    }, [sessionId, sessionCwd, refreshAll])

    const resolveGuardedOpCwd = (): string | null => {
      const opCwd = activeCwdRef.current
      if (!opCwd) return null
      if (activeSessionIdRef.current !== sessionId) return null
      if (inspect && inspect.cwd && inspect.cwd !== opCwd) return null
      return opCwd
    }

    const handleToggleDiff = async (filePath: string, staged: boolean): Promise<void> => {
      const key = `${staged ? 's' : 'u'}:${filePath}`
      if (expandedDiffKey === key) {
        setExpandedDiffKey(null)
        return
      }
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      const opGen = requestGenRef.current
      setExpandedDiffKey(key)
      setDiffMap((prev) => ({ ...prev, [key]: 'loading' }))
      try {
        const res = await deps.hub.diff(opCwd, filePath, staged)
        if (mountedRef.current && activeCwdRef.current === opCwd && requestGenRef.current === opGen) {
          setDiffMap((prev) => ({ ...prev, [key]: res }))
        }
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd && requestGenRef.current === opGen) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleStage = async (files: readonly string[] | 'all'): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setErrorMsg(null)
      try {
        const next = await deps.hub.stage(opCwd, files)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setStatus(next)
        deps.hub.notify()
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleUnstage = async (files: readonly string[] | 'all'): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setErrorMsg(null)
      try {
        const next = await deps.hub.unstage(opCwd, files)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setStatus(next)
        deps.hub.notify()
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleDiscard = async (filePath: string): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      if (confirmDiscard !== filePath) {
        setConfirmDiscard(filePath)
        return
      }
      setConfirmDiscard(null)
      setErrorMsg(null)
      try {
        const next = await deps.hub.discard(opCwd, [filePath])
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setStatus(next)
        deps.hub.notify()
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleAiGenerate = async (): Promise<void> => {
      if (aiGenerating) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      const opGen = requestGenRef.current
      setAiGenerating(true)
      setErrorMsg(null)
      try {
        const res = await deps.hub.generateCommitMessage(opCwd, deps.hub.getActiveSessionId())
        if (!mountedRef.current || activeCwdRef.current !== opCwd || requestGenRef.current !== opGen) return
        if (res.ok && res.message) {
          setCommitMsg(res.message)
        } else {
          setErrorMsg(res.error ?? tr('changes.aiGenerate'))
        }
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd && requestGenRef.current === opGen) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setAiGenerating(false)
      }
    }

    const handleCommit = async (): Promise<void> => {
      if (committing || !commitMsg.trim()) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setCommitting(true)
      setErrorMsg(null)
      setToastMsg(null)
      try {
        const res = await deps.hub.commit(opCwd, commitMsg.trim(), amend)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setCommitMsg('')
        setAmend(false)
        setToastMsg(tr('changes.commitSuccess', { sha: res.sha }))
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setCommitting(false)
      }
    }

    const handleSwitchBranch = async (branch: string): Promise<void> => {
      if (!branch || branch === inspect?.currentBranch) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setErrorMsg(null)
      setToastMsg(null)
      try {
        await deps.hub.switchBranch(opCwd, branch)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setMergeSource(branch)
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleMergeLocal = async (): Promise<void> => {
      if (merging || !mergeSource || !mergeTarget) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setMerging(true)
      setErrorMsg(null)
      setToastMsg(null)
      try {
        const res = await deps.hub.mergeLocal(opCwd, {
          sourceBranch: mergeSource,
          targetBranch: mergeTarget,
          strategy: mergeStrategy,
          ...(useGate && gateCmd.trim() ? { gateCmd: gateCmd.trim() } : {}),
          cleanupAfterMerge,
        })
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        if (!res.ok) {
          if (res.conflict) {
            setConflictState(res.conflict)
          }
          const detail = res.outputTail ? `${res.error ?? ''}\n${res.outputTail}` : (res.error ?? '')
          setErrorMsg(detail || tr('merge.gateFailed', { code: res.exitCode ?? 1 }))
          return
        }
        setConflictState(null)
        const baseText = tr('merge.success', { target: mergeTarget, sha: res.commitSha ?? '' })
        const suffix = res.worktreeRemoved || res.branchDeleted ? ` ${tr('merge.cleanupDone')}` : ''
        setToastMsg(`${baseText}${suffix}`)
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setMerging(false)
      }
    }

    const handleAskAiConflict = (): void => {
      if (!conflictState || !resolveGuardedOpCwd()) return
      deps.hub.injectPromptToComposer(conflictState.aiPrompt)
      setToastMsg(tr('conflict.aiSent'))
    }

    const handleAbortConflict = async (): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setErrorMsg(null)
      try {
        const target = conflictState?.cwd || opCwd
        await deps.hub.abortOperation(target)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setConflictState(null)
        setToastMsg(tr('conflict.aborted'))
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const handleCreatePr = async (): Promise<void> => {
      if (creatingPr || !prTitle.trim()) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setCreatingPr(true)
      setErrorMsg(null)
      try {
        const res = await deps.hub.createPr(opCwd, {
          title: prTitle.trim(),
          body: prBody.trim(),
          baseBranch: mergeTarget || inspect?.baseBranch,
          draft: prDraft,
        })
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setPrTitle('')
        setPrBody('')
        setToastMsg(tr('pr.created', { url: res.url }))
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setCreatingPr(false)
      }
    }

    const handleCreateWorktree = async (): Promise<void> => {
      if (creatingWt || !newWtBranch.trim()) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setCreatingWt(true)
      setErrorMsg(null)
      try {
        await deps.hub.createWorktree(opCwd, newWtBranch.trim(), inspect?.baseBranch)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setNewWtBranch('')
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setCreatingWt(false)
      }
    }

    const handlePruneWorktrees = async (): Promise<void> => {
      if (pruningWt) return
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setPruningWt(true)
      setErrorMsg(null)
      try {
        const res = await deps.hub.pruneSafeWorktrees(opCwd)
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        setToastMsg(tr('worktrees.prunedToast', { count: res.removed.length }))
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (mountedRef.current) setPruningWt(false)
      }
    }

    const handleRemoveWorktree = async (item: ClientWorktreeEntry, force: boolean): Promise<void> => {
      const opCwd = resolveGuardedOpCwd()
      if (!opCwd) return
      setErrorMsg(null)
      setConfirmForceWt(null)
      try {
        await deps.hub.removeWorktree(opCwd, item.path, { force, deleteBranch: item.state === 'merged' })
        if (!mountedRef.current || activeCwdRef.current !== opCwd) return
        await refreshAll(opCwd)
      } catch (err) {
        if (mountedRef.current && activeCwdRef.current === opCwd) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      }
    }

    // ── Empty / Switching Loading States (Never render stale workspace controls) ──
    if (!cwd) {
      return h(
        'div',
        { className: 'dsh-gw-pane', 'data-git-workbench-pane': 'empty-cwd' },
        h(
          'div',
          { className: 'dsh-gw-empty' },
          GitBranchIcon(React, 22),
          h('strong', null, tr('pane.emptyNoCwdTitle')),
          h('span', { className: 'dsh-gw-muted' }, tr('pane.emptyNoCwdDesc')),
        ),
      )
    }

    const activeTargetCwd = activeCwdRef.current || cwd
    const snapshotBelongsToActiveCwd = Boolean(
      inspect &&
        activeSessionIdRef.current === sessionId &&
        (!inspect.cwd || !activeTargetCwd || inspect.cwd === activeTargetCwd),
    )
    if (!snapshotBelongsToActiveCwd) {
      return h(
        'div',
        { className: 'dsh-gw-pane', 'data-git-workbench-pane': 'loading' },
        h(
          'div',
          { className: 'dsh-gw-empty' },
          GitBranchIcon(React, 22),
          h('span', { className: 'dsh-gw-muted' }, tr('pane.loading')),
        ),
      )
    }

    if (inspect && !inspect.isGitRepo) {
      return h(
        'div',
        { className: 'dsh-gw-pane', 'data-git-workbench-pane': 'not-git' },
        h(
          'div',
          { className: 'dsh-gw-empty' },
          GitBranchIcon(React, 22),
          h('strong', null, tr('pane.emptyNotGitTitle')),
          h('span', { className: 'dsh-gw-muted' }, tr('pane.emptyNotGitDesc')),
        ),
      )
    }

    const renderFileGroup = (
      title: string,
      files: readonly ClientGitFileEntry[],
      stagedGroup: boolean,
      batchActionLabel: string,
      onBatch: () => void,
    ): unknown => {
      if (files.length === 0) return null
      return h(
        'div',
        { className: 'dsh-gw-card', 'data-gw-group': stagedGroup ? 'staged' : 'unstaged' },
        h(
          'div',
          { className: 'dsh-gw-row' },
          h('span', { className: 'dsh-gw-card-title' }, `${title} (${files.length})`),
          h(
            'button',
            { type: 'button', className: 'dsh-gw-btn dsh-gw-btn-sm', onClick: onBatch },
            batchActionLabel,
          ),
        ),
        h(
          'div',
          { className: 'dsh-gw-file-list' },
          ...files.map((f) => {
            const diffKey = `${stagedGroup ? 's' : 'u'}:${f.path}`
            const isOpen = expandedDiffKey === diffKey
            const diffEntry = diffMap[diffKey]
            return h(
              'div',
              { key: diffKey, className: 'dsh-gw-file-item' },
              h(
                'div',
                { className: 'dsh-gw-file-row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gw-file-toggle',
                    onClick: () => { void handleToggleDiff(f.path, stagedGroup) },
                  },
                  ChevronIcon(React, isOpen, 12),
                  h('span', { className: 'dsh-gw-status-tag' }, f.code.trim() || 'M'),
                  h('span', { className: 'dsh-gw-file-path', title: f.path }, f.path),
                ),
                stagedGroup
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-gw-btn dsh-gw-btn-sm',
                        onClick: () => { void handleUnstage([f.path]) },
                      },
                      tr('changes.unstageOne'),
                    )
                  : h(
                      'div',
                      { style: { display: 'inline-flex', gap: '4px', flexShrink: 0 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gw-btn dsh-gw-btn-sm',
                          onClick: () => { void handleStage([f.path]) },
                        },
                        tr('changes.stageOne'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-gw-btn dsh-gw-btn-sm dsh-gw-btn-danger',
                          onClick: () => { void handleDiscard(f.path) },
                        },
                        confirmDiscard === f.path ? tr('changes.discardConfirm') : tr('changes.discardOne'),
                      ),
                    ),
              ),
              isOpen
                ? h(
                    'div',
                    { className: 'dsh-gw-diff-box', 'data-gw-diff': f.path },
                    diffEntry === 'loading'
                      ? tr('changes.diffLoading')
                      : !diffEntry || !diffEntry.diff
                        ? tr('changes.diffEmpty')
                        : diffEntry.binary
                          ? tr('changes.diffBinary')
                          : h(
                              'div',
                              null,
                              diffEntry.truncated
                                ? h('div', { className: 'dsh-gw-muted', style: { marginBottom: '4px' } }, tr('changes.diffTruncated'))
                                : null,
                              ...renderDiffLines(React, diffEntry.diff),
                            ),
                  )
                : null,
            )
          }),
        ),
      )
    }

    const activeStrategyKeys = strategyMetaKeys(mergeStrategy)

    return h(
      'div',
      { className: 'dsh-gw-pane', 'data-git-workbench-pane': 'ready' },

      // ── Top Repo Header ────────────────────────────────────────────────────
      h(
        'div',
        { className: 'dsh-gw-header' },
        h(
          'div',
          { className: 'dsh-gw-branch-wrap' },
          GitBranchIcon(React, 14),
          inspect?.detached
            ? h('span', { className: 'dsh-gw-meta-pill' }, tr('pane.detachedHead'))
            : h(
                'select',
                {
                  className: 'dsh-gw-branch-select',
                  'aria-label': tr('pane.branchSwitchLabel'),
                  value: inspect?.currentBranch ?? '',
                  onChange: (e: { target: { value: string } }) => { void handleSwitchBranch(e.target.value) },
                },
                ...branches.map((b) => h('option', { key: b.name, value: b.name }, b.name)),
              ),
          inspect?.isWorktree
            ? h('span', { className: 'dsh-gw-meta-pill' }, tr('pane.worktreeBadge'))
            : null,
          inspect && ((inspect.ahead ?? 0) > 0 || (inspect.behind ?? 0) > 0)
            ? h(
                'span',
                { className: 'dsh-gw-meta-pill' },
                tr('pane.aheadBehind', { ahead: inspect.ahead ?? 0, behind: inspect.behind ?? 0 }),
              )
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-gw-icon-btn',
            title: tr('pane.refresh'),
            'aria-label': tr('pane.refresh'),
            disabled: loading,
            onClick: () => { void refreshAll(cwd, true) },
          },
          RefreshIcon(React, 13),
        ),
      ),

      // ── 3 Internal Sub-tabs: 变更 / 提交与合入 / 工作树 ───────────────────
      h(
        'div',
        { className: 'dsh-gw-subtabs' },
        h(
          'div',
          { className: 'dsh-gw-seg', role: 'tablist' },
          ...(['changes', 'merge', 'worktrees'] as const).map((tabId) => {
            const labelKey: GitWorkbenchLocaleKey =
              tabId === 'changes' ? 'tabs.changes' : tabId === 'merge' ? 'tabs.merge' : 'tabs.worktrees'
            return h(
              'button',
              {
                key: tabId,
                type: 'button',
                role: 'tab',
                className: 'dsh-gw-seg-btn',
                'data-gw-subtab': tabId,
                'data-active': subTab === tabId ? 'true' : 'false',
                onClick: () => setSubTab(tabId),
              },
              tr(labelKey),
            )
          }),
        ),
      ),

      // ── Main Scroll Body ───────────────────────────────────────────────────
      h(
        'div',
        { className: 'dsh-gw-body' },
        errorMsg ? h('div', { className: 'dsh-gw-error', 'data-gw-error': 'true' }, errorMsg) : null,
        toastMsg ? h('div', { className: 'dsh-gw-toast', 'data-gw-toast': 'true' }, toastMsg) : null,

        // Conflict Takeover Card (always visible at top when conflicted)
        conflictState
          ? h(
              'div',
              { className: 'dsh-gw-conflict-card', 'data-gw-conflict-card': 'true' },
              h(
                'div',
                { className: 'dsh-gw-row' },
                h(
                  'strong',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  AlertIcon(React, 14),
                  tr('conflict.title', { count: conflictState.files.length }),
                ),
                h(
                  'span',
                  { className: 'dsh-gw-badge', 'data-tone': 'danger' },
                  conflictState.kind === 'rebasing'
                    ? tr('conflict.kindRebasing')
                    : conflictState.kind === 'cherry-picking'
                      ? tr('conflict.kindCherryPicking')
                      : tr('conflict.kindMerging'),
                ),
              ),
              h(
                'div',
                { className: 'dsh-gw-file-list' },
                ...conflictState.files.map((cf) =>
                  h('div', { key: cf, className: 'dsh-gw-path-mono' }, cf),
                ),
              ),
              h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gw-btn dsh-gw-btn-primary',
                    'data-gw-ask-ai-conflict': 'true',
                    onClick: handleAskAiConflict,
                  },
                  SparkleIcon(React, 12),
                  tr('conflict.askAi'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gw-btn dsh-gw-btn-danger',
                    'data-gw-abort-conflict': 'true',
                    onClick: () => { void handleAbortConflict() },
                  },
                  tr('conflict.abort'),
                ),
              ),
            )
          : null,

        // ── Tab 1: 变更 ──────────────────────────────────────────────────────
        subTab === 'changes'
          ? status && status.isClean
            ? h(
                'div',
                { className: 'dsh-gw-empty' },
                h('strong', null, tr('changes.cleanTitle')),
                h('span', { className: 'dsh-gw-muted' }, tr('changes.cleanDesc')),
              )
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                renderFileGroup(
                  tr('changes.stagedTitle'),
                  status?.staged ?? [],
                  true,
                  tr('changes.unstageAll'),
                  () => { void handleUnstage('all') },
                ),
                renderFileGroup(
                  tr('changes.unstagedTitle'),
                  [...(status?.unstaged ?? []), ...(status?.untracked ?? [])],
                  false,
                  tr('changes.stageAll'),
                  () => { void handleStage('all') },
                ),
              )
          : null,

        // ── Tab 2: 提交与合入 ────────────────────────────────────────────────
        subTab === 'merge'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              // Local Merge Card
              h(
                'div',
                { className: 'dsh-gw-card', 'data-gw-local-merge': 'true' },
                h('div', { className: 'dsh-gw-card-title' }, tr('merge.cardTitle')),
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' } },
                  h(
                    'label',
                    null,
                    h('div', { className: 'dsh-gw-muted' }, tr('merge.sourceLabel')),
                    h(
                      'select',
                      {
                        className: 'dsh-gw-select',
                        value: mergeSource,
                        onChange: (e: { target: { value: string } }) => setMergeSource(e.target.value),
                      },
                      ...branches.map((b) => h('option', { key: `s-${b.name}`, value: b.name }, b.name)),
                    ),
                  ),
                  h(
                    'label',
                    null,
                    h('div', { className: 'dsh-gw-muted' }, tr('merge.targetLabel')),
                    h(
                      'select',
                      {
                        className: 'dsh-gw-select',
                        value: mergeTarget,
                        onChange: (e: { target: { value: string } }) => setMergeTarget(e.target.value),
                      },
                      ...branches.map((b) => h('option', { key: `t-${b.name}`, value: b.name }, b.name)),
                    ),
                  ),
                ),

                // 3-tier merge strategy selector (Chinese primary + English sub + plain Chinese explanation directly below)
                h('div', { className: 'dsh-gw-muted' }, tr('merge.strategyLabel')),
                h(
                  'div',
                  { className: 'dsh-gw-strategy-grid', role: 'radiogroup', 'aria-label': tr('merge.strategyLabel') },
                  ...(['squash', 'ff-only', 'rebase-ff'] as const).map((strat) => {
                    const mk = strategyMetaKeys(strat)
                    return h(
                      'button',
                      {
                        key: strat,
                        type: 'button',
                        className: 'dsh-gw-strategy-btn',
                        'data-gw-strategy': strat,
                        'data-active': mergeStrategy === strat ? 'true' : 'false',
                        onClick: () => setMergeStrategy(strat),
                      },
                      h('span', { className: 'dsh-gw-strategy-title' }, tr(mk.title)),
                      h('span', { className: 'dsh-gw-strategy-sub' }, tr(mk.sub)),
                    )
                  }),
                ),
                h(
                  'div',
                  { className: 'dsh-gw-strategy-explain', 'data-gw-strategy-explain': mergeStrategy },
                  tr(activeStrategyKeys.desc),
                ),

                // Optional Pre-Merge Gate
                h(
                  'label',
                  { className: 'dsh-gw-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: useGate,
                    onChange: (e: { target: { checked: boolean } }) => setUseGate(e.target.checked),
                  }),
                  h('span', null, tr('merge.gateToggle')),
                ),
                useGate
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                      h('input', {
                        type: 'text',
                        className: 'dsh-gw-input',
                        value: gateCmd,
                        placeholder: tr('merge.gatePlaceholder'),
                        onChange: (e: { target: { value: string } }) => setGateCmd(e.target.value),
                      }),
                      h('div', { className: 'dsh-gw-muted' }, tr('merge.gateHint')),
                    )
                  : null,

                // Auto cleanup toggle
                h(
                  'label',
                  { className: 'dsh-gw-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: cleanupAfterMerge,
                    onChange: (e: { target: { checked: boolean } }) => setCleanupAfterMerge(e.target.checked),
                  }),
                  h('span', null, tr('merge.cleanupToggle')),
                ),

                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-gw-btn dsh-gw-btn-primary',
                    disabled: merging || !mergeSource || !mergeTarget || mergeSource === mergeTarget,
                    'data-gw-merge-submit': 'true',
                    onClick: () => { void handleMergeLocal() },
                  },
                  merging
                    ? tr('merge.merging')
                    : tr('merge.submit', { target: mergeTarget || inspect?.baseBranch || 'main' }),
                ),
              ),

              // Optional GitHub PR Card (hidden completely for local / intranet repos)
              inspect?.remoteType === 'github' && prState?.available
                ? h(
                    'div',
                    { className: 'dsh-gw-card', 'data-gw-github-pr': 'true' },
                    h('div', { className: 'dsh-gw-card-title' }, tr('pr.cardTitle')),
                    prState.pr
                      ? h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                          h('div', null, `#${prState.pr.number} ${prState.pr.title}`),
                          h(
                            'a',
                            {
                              href: prState.pr.url,
                              target: '_blank',
                              rel: 'noreferrer noopener',
                              className: 'dsh-gw-btn dsh-gw-btn-sm',
                            },
                            tr('pr.openExternal', { number: prState.pr.number }),
                          ),
                        )
                      : h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                          h('input', {
                            type: 'text',
                            className: 'dsh-gw-input',
                            value: prTitle,
                            placeholder: tr('pr.titlePlaceholder'),
                            onChange: (e: { target: { value: string } }) => setPrTitle(e.target.value),
                          }),
                          h('textarea', {
                            className: 'dsh-gw-textarea',
                            value: prBody,
                            placeholder: tr('pr.bodyPlaceholder'),
                            onChange: (e: { target: { value: string } }) => setPrBody(e.target.value),
                          }),
                          h(
                            'label',
                            { className: 'dsh-gw-check-row' },
                            h('input', {
                              type: 'checkbox',
                              checked: prDraft,
                              onChange: (e: { target: { checked: boolean } }) => setPrDraft(e.target.checked),
                            }),
                            h('span', null, tr('pr.draftToggle')),
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'dsh-gw-btn dsh-gw-btn-primary',
                              disabled: creatingPr || !prTitle.trim(),
                              onClick: () => { void handleCreatePr() },
                            },
                            creatingPr ? tr('pr.creating') : tr('pr.createButton'),
                          ),
                        ),
                  )
                : null,

              // Commits list relative to base branch
              h(
                'div',
                { className: 'dsh-gw-card', 'data-gw-commits-list': 'true' },
                h(
                  'div',
                  { className: 'dsh-gw-card-title' },
                  tr('commits.title', { base: mergeTarget || inspect?.baseBranch || 'main' }),
                ),
                commits.length === 0
                  ? h('div', { className: 'dsh-gw-muted' }, tr('commits.empty'))
                  : h(
                      'div',
                      { className: 'dsh-gw-file-list' },
                      ...commits.map((c) =>
                        h(
                          'div',
                          { key: c.sha, className: 'dsh-gw-file-item', style: { padding: '6px 8px' } },
                          h(
                            'div',
                            { className: 'dsh-gw-row' },
                            h('span', { style: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.subject),
                            h('code', { className: 'dsh-gw-muted' }, c.shortSha),
                          ),
                          h('div', { className: 'dsh-gw-muted' }, `${c.author} · ${c.relativeTime}`),
                        ),
                      ),
                    ),
              ),
            )
          : null,

        // ── Tab 3: 工作树 ────────────────────────────────────────────────────
        subTab === 'worktrees'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              // Summary bar + one-click safe prune
              h(
                'div',
                { className: 'dsh-gw-card', 'data-gw-worktree-summary': 'true' },
                h(
                  'div',
                  { className: 'dsh-gw-row', style: { flexWrap: 'wrap' } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('span', { className: 'dsh-gw-badge' }, tr('worktrees.summaryCount', { count: worktrees?.totalCount ?? 0 })),
                    h(
                      'span',
                      { className: 'dsh-gw-badge' },
                      tr('worktrees.summarySize', { size: formatBytesCompact(worktrees?.totalEstimatedBytes ?? 0) }),
                    ),
                    h(
                      'span',
                      { className: 'dsh-gw-badge', 'data-tone': (worktrees?.safeReclaimableCount ?? 0) > 0 ? 'ok' : undefined },
                      tr('worktrees.summaryReclaimable', { count: worktrees?.safeReclaimableCount ?? 0 }),
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-gw-btn dsh-gw-btn-sm',
                      disabled: pruningWt || (worktrees?.safeReclaimableCount ?? 0) === 0,
                      'data-gw-prune-worktrees': 'true',
                      onClick: () => { void handlePruneWorktrees() },
                    },
                    pruningWt ? tr('worktrees.pruning') : tr('worktrees.pruneButton'),
                  ),
                ),
              ),

              // Create new isolated worktree
              h(
                'div',
                { className: 'dsh-gw-card' },
                h('div', { className: 'dsh-gw-card-title' }, tr('worktrees.createTitle')),
                h(
                  'div',
                  { className: 'dsh-gw-row' },
                  h('input', {
                    type: 'text',
                    className: 'dsh-gw-input',
                    value: newWtBranch,
                    placeholder: tr('worktrees.branchPlaceholder'),
                    onChange: (e: { target: { value: string } }) => setNewWtBranch(e.target.value),
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-gw-btn dsh-gw-btn-primary',
                      disabled: creatingWt || !newWtBranch.trim(),
                      onClick: () => { void handleCreateWorktree() },
                    },
                    creatingWt ? tr('worktrees.creating') : tr('worktrees.createButton'),
                  ),
                ),
              ),

              // Worktree cards
              !worktrees || worktrees.items.length === 0
                ? h('div', { className: 'dsh-gw-muted' }, tr('worktrees.empty'))
                : h(
                    'div',
                    { className: 'dsh-gw-file-list' },
                    ...worktrees.items.map((wt) => {
                      const stateTone =
                        wt.state === 'merged'
                          ? 'ok'
                          : wt.state === 'dirty' || wt.state === 'detached_unmerged'
                            ? 'danger'
                            : wt.state === 'orphan'
                              ? 'warn'
                              : undefined
                      const stateLabel =
                        wt.state === 'main'
                          ? tr('worktrees.state.main')
                          : wt.state === 'merged'
                            ? tr('worktrees.state.merged')
                            : wt.state === 'orphan'
                              ? tr('worktrees.state.orphan')
                              : wt.state === 'detached_unmerged'
                                ? tr('worktrees.state.detachedUnmerged')
                                : wt.state === 'dirty'
                                  ? tr('worktrees.state.dirty', { count: wt.dirtyCount })
                                  : tr('worktrees.state.active')
                      const requiresForce = wt.dirtyCount > 0 || wt.state === 'detached_unmerged'
                      const confirmingForce = confirmForceWt === wt.path
                      return h(
                        'div',
                        { key: wt.path, className: 'dsh-gw-card', 'data-gw-worktree-card': wt.path },
                        h(
                          'div',
                          { className: 'dsh-gw-row' },
                          h('strong', null, wt.branch ?? tr('pane.detachedHead')),
                          h(
                            'div',
                            { style: { display: 'inline-flex', gap: '4px' } },
                            wt.isCurrent ? h('span', { className: 'dsh-gw-badge', 'data-tone': 'ok' }, tr('worktrees.currentTag')) : null,
                            h('span', { className: 'dsh-gw-badge', 'data-tone': stateTone }, stateLabel),
                          ),
                        ),
                        h('div', { className: 'dsh-gw-path-mono' }, wt.path),
                        h(
                          'div',
                          { className: 'dsh-gw-row', style: { flexWrap: 'wrap' } },
                          h('span', { className: 'dsh-gw-muted' }, formatBytesCompact(wt.estimatedBytes)),
                          h(
                            'div',
                            { style: { display: 'inline-flex', gap: '5px' } },
                            !wt.isCurrent
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-gw-btn dsh-gw-btn-sm',
                                    onClick: () => deps.hub.setCwdOverride(wt.path),
                                  },
                                  tr('worktrees.actionInspect'),
                                )
                              : null,
                            !wt.isMain && !requiresForce
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-gw-btn dsh-gw-btn-sm',
                                    onClick: () => { void handleRemoveWorktree(wt, false) },
                                  },
                                  tr('worktrees.actionClean'),
                                )
                              : null,
                            !wt.isMain && requiresForce && !confirmingForce
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-gw-btn dsh-gw-btn-sm dsh-gw-btn-danger',
                                    'data-gw-force-trigger': wt.path,
                                    onClick: () => setConfirmForceWt(wt.path),
                                  },
                                  tr('worktrees.actionForceRemove'),
                                )
                              : null,
                          ),
                        ),
                        confirmingForce
                          ? h(
                              'div',
                              { className: 'dsh-gw-error', 'data-gw-force-confirm': wt.path },
                              h(
                                'div',
                                null,
                                wt.dirtyCount > 0
                                  ? tr('worktrees.forceConfirmWarn', { count: wt.dirtyCount })
                                  : tr('worktrees.forceConfirmDetachedWarn'),
                              ),
                              h(
                                'div',
                                { style: { display: 'flex', gap: '6px', marginTop: '6px' } },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-gw-btn dsh-gw-btn-sm dsh-gw-btn-danger',
                                    onClick: () => { void handleRemoveWorktree(wt, true) },
                                  },
                                  tr('worktrees.forceConfirmYes'),
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'dsh-gw-btn dsh-gw-btn-sm',
                                    onClick: () => setConfirmForceWt(null),
                                  },
                                  tr('worktrees.cancel'),
                                ),
                              ),
                            )
                          : null,
                      )
                    }),
                  ),
            )
          : null,
      ),

      // ── Bottom Commit Box (Changes Tab) ────────────────────────────────────
      subTab === 'changes'
        ? h(
            'div',
            { className: 'dsh-gw-commit-box', 'data-gw-commit-box': 'true' },
            h('textarea', {
              className: 'dsh-gw-textarea',
              value: commitMsg,
              placeholder: tr('changes.commitPlaceholder'),
              onChange: (e: { target: { value: string } }) => setCommitMsg(e.target.value),
            }),
            h(
              'label',
              { className: 'dsh-gw-check-row', 'data-gw-amend-row': 'true' },
              h('input', {
                type: 'checkbox',
                checked: amend,
                onChange: (e: { target: { checked: boolean } }) => setAmend(e.target.checked),
              }),
              h(
                'div',
                null,
                h('div', { style: { fontWeight: 500 } }, tr('changes.amendLabel')),
                h('div', { className: 'dsh-gw-muted' }, tr('changes.amendDesc')),
              ),
            ),
            h(
              'div',
              { className: 'dsh-gw-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gw-btn',
                  disabled: aiGenerating,
                  'data-gw-ai-commit': 'true',
                  onClick: () => { void handleAiGenerate() },
                },
                SparkleIcon(React, 12),
                aiGenerating ? tr('changes.aiGenerating') : tr('changes.aiGenerate'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-gw-btn dsh-gw-btn-primary',
                  disabled: committing || !commitMsg.trim(),
                  'data-gw-commit-submit': 'true',
                  onClick: () => { void handleCommit() },
                },
                committing ? tr('changes.committing') : tr('changes.commitButton'),
              ),
            ),
          )
        : null,
    )
  }
}

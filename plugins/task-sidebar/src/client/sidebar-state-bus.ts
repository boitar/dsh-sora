/**
 * Scoped client coordination bus sharing live `TaskSidebarState`, workspace pin
 * toggles, and the Additional Folders modal trigger across `TaskSidebarBrowser`,
 * `SidebarNavSettingsSection`, and workspace context menu actions within one
 * plugin lifecycle.
 *
 * @module @dsh-sora/dsh-task-sidebar/client/sidebar-state-bus
 */

import {
  createDefaultState,
  type TaskSidebarPatchPayload,
  type TaskSidebarState,
} from '../core/rules.ts'

export interface AdditionalDirsModalTarget {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
}

export type PendingPatchDelta = Omit<TaskSidebarPatchPayload, 'baseRevision'>

export interface TaskSidebarClientBus {
  getState(): TaskSidebarState
  isReadOnly(): boolean
  subscribe(listener: () => void): () => void
  publishState(state: TaskSidebarState, readOnly?: boolean): void
  registerCommitHandler(handler: (delta: PendingPatchDelta) => void): () => void
  commitPatch(delta: PendingPatchDelta): boolean
  toggleWorkspacePin(workspaceId: string): boolean
  registerOpenAdditionalDirsHandler(handler: (target: AdditionalDirsModalTarget) => void): () => void
  openAdditionalDirsModal(target: AdditionalDirsModalTarget): boolean
}

export function createTaskSidebarClientBus(
  initialState: TaskSidebarState = createDefaultState('status'),
): TaskSidebarClientBus {
  let state = initialState
  let readOnly = false
  let commitHandler: ((delta: PendingPatchDelta) => void) | null = null
  let openAdditionalDirsHandler: ((target: AdditionalDirsModalTarget) => void) | null = null
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // Never allow one listener failure to break other subscribers
      }
    }
  }

  return {
    getState(): TaskSidebarState {
      return state
    },
    isReadOnly(): boolean {
      return readOnly
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publishState(nextState: TaskSidebarState, nextReadOnly?: boolean): void {
      state = nextState
      if (typeof nextReadOnly === 'boolean') {
        readOnly = nextReadOnly
      }
      notify()
    },
    registerCommitHandler(handler: (delta: PendingPatchDelta) => void): () => void {
      commitHandler = handler
      return () => {
        if (commitHandler === handler) {
          commitHandler = null
        }
      }
    },
    commitPatch(delta: PendingPatchDelta): boolean {
      if (!commitHandler) return false
      commitHandler(delta)
      return true
    },
    toggleWorkspacePin(workspaceId: string): boolean {
      if (!workspaceId || !commitHandler) return false
      const current = state.prefs.pinnedWorkspaceIds ?? []
      const exists = current.includes(workspaceId)
      const nextPinned = exists
        ? current.filter((id) => id !== workspaceId)
        : [workspaceId, ...current]
      commitHandler({ prefs: { pinnedWorkspaceIds: nextPinned } })
      return true
    },
    registerOpenAdditionalDirsHandler(
      handler: (target: AdditionalDirsModalTarget) => void,
    ): () => void {
      openAdditionalDirsHandler = handler
      return () => {
        if (openAdditionalDirsHandler === handler) {
          openAdditionalDirsHandler = null
        }
      }
    },
    openAdditionalDirsModal(target: AdditionalDirsModalTarget): boolean {
      if (!openAdditionalDirsHandler) return false
      openAdditionalDirsHandler(target)
      return true
    },
  }
}

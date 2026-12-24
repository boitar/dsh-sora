import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  SETTLED_INITIAL_VISIBLE,
  SETTLED_LOAD_MORE_STEP,
  STATE_FILENAME,
  TaskSidebarStateStore,
  applyStatePatch,
  createDefaultState,
  sortActiveSessions,
  sortSettledSessions,
  sortWorkingSessions,
  validateStatePatch,
} from '../src/index.ts'
import {
  COLLAPSE_STORAGE_KEY,
  DEFAULT_COLLAPSE_STATE,
  RowShiftGuard,
  RunningElapsedLabel,
  SessionHoverCard,
  WORKING_EXIT_GRACE_MS,
  WorkingExitGraceTracker,
  beginActionSweep,
  buildUndoRestorePlan,
  cancelActionSweep,
  computeHoverCardPosition,
  computeReleasePadding,
  createSharedSecondClock,
  createTaskSidebarComponent,
  deriveRowTrailingStatus,
  extendActionSweep,
  formatUndoBatchMessage,
  isSessionEligibleForSweep,
  isWorkingRowVisual,
  loadCollapseState,
  markComposerTyped,
  pushUndoAction,
  saveCollapseState,
  sharedSecondClock,
  shouldHijackUndoShortcut,
  shouldRecedeRow,
} from '../src/client/index.ts'

function makeSession(overrides = {}) {
  return {
    id: 's1',
    archived: false,
    pinned: false,
    running: false,
    pendingInteraction: null,
    hasError: false,
    completionUnread: false,
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeEnriched(overrides = {}) {
  return {
    ...makeSession(overrides),
    title: overrides.title ?? `Session ${overrides.id ?? 's1'}`,
    workspaceId: overrides.workspaceId ?? 'ws-1',
    workspaceTitle: overrides.workspaceTitle ?? 'Core',
    workspacePath: overrides.workspacePath ?? '/work/core',
    cwd: overrides.cwd ?? '/work/core',
    projectKey: overrides.projectKey ?? 'ws-1',
    errorSummary: overrides.errorSummary ?? null,
    blank: overrides.blank ?? false,
    selected: overrides.selected ?? false,
  }
}

/**
 * Strict React Rules-of-Hooks enforcing test renderer.
 * Tracks per-fiber Hook sequences and throws the exact React runtime errors
 * when a component renders fewer/more hooks or reorders hooks across renders
 * (e.g. `wide: true -> false -> true`).
 */
function createStrictHooksReactHarness() {
  const fibers = new Map()
  let activeFiber = null
  let hookCursor = 0

  function assertHook(kind) {
    if (!activeFiber) throw new Error('Invalid hook call outside render')
    const idx = hookCursor++
    if (!activeFiber.mounted) {
      const entry = { kind, value: undefined, deps: undefined }
      activeFiber.hooks.push(entry)
      return { entry, isMount: true }
    }
    if (idx >= activeFiber.hooks.length) {
      throw new Error('Rendered more hooks than during the previous render.')
    }
    const existing = activeFiber.hooks[idx]
    if (existing.kind !== kind) {
      throw new Error(
        `React has detected a change in the order of Hooks called (${existing.kind} -> ${kind}).`,
      )
    }
    return { entry: existing, isMount: false }
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const Fragment = Symbol('Fragment')

  const React = {
    Fragment,
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(init) {
      const { entry, isMount } = assertHook('useState')
      if (isMount) {
        entry.value = typeof init === 'function' ? init() : init
      }
      const setState = (next) => {
        entry.value = typeof next === 'function' ? next(entry.value) : next
      }
      return [entry.value, setState]
    },
    useRef(init) {
      const { entry, isMount } = assertHook('useRef')
      if (isMount) {
        entry.value = { current: init }
      }
      return entry.value
    },
    useMemo(factory, deps) {
      const { entry, isMount } = assertHook('useMemo')
      if (isMount || depsChanged(entry.deps, deps)) {
        entry.value = factory()
        entry.deps = deps
      }
      return entry.value
    },
    useCallback(fn, deps) {
      const { entry, isMount } = assertHook('useCallback')
      if (isMount || depsChanged(entry.deps, deps)) {
        entry.value = fn
        entry.deps = deps
      }
      return entry.value
    },
    useEffect(_effect, deps) {
      const { entry } = assertHook('useEffect')
      entry.deps = deps
    },
    useLayoutEffect(_effect, deps) {
      const { entry } = assertHook('useLayoutEffect')
      entry.deps = deps
    },
    useSyncExternalStore(_sub, getSnapshot) {
      const { entry } = assertHook('useSyncExternalStore')
      entry.value = getSnapshot()
      return entry.value
    },
  }

  function renderComponent(Comp, props, path = 'root') {
    let fiber = fibers.get(path)
    if (!fiber || fiber.comp !== Comp) {
      fiber = { comp: Comp, hooks: [], mounted: false }
      fibers.set(path, fiber)
    }
    const prevFiber = activeFiber
    const prevCursor = hookCursor
    activeFiber = fiber
    hookCursor = 0
    let rendered
    try {
      rendered = Comp(props)
      if (fiber.mounted && hookCursor < fiber.hooks.length) {
        throw new Error(
          'Rendered fewer hooks than expected. This may be caused by an accidental early return statement.',
        )
      }
      fiber.mounted = true
    } finally {
      activeFiber = prevFiber
      hookCursor = prevCursor
    }
    return expandTree(rendered, path)
  }

  function expandTree(node, path) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) {
      return node.map((child, idx) => expandTree(child, `${path}[${idx}]`))
    }
    if (typeof node.type === 'function') {
      const key = node.props?.key ?? node.type.name ?? 'fn'
      return renderComponent(node.type, node.props, `${path}>${String(key)}`)
    }
    const children = (node.children ?? []).map((child, idx) => {
      const childKey = child && typeof child === 'object' && child.props?.key ? child.props.key : idx
      return expandTree(child, `${path}.${String(childKey)}`)
    })
    return { ...node, children }
  }

  return { React, renderComponent }
}

function walkNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) walkNodes(item, out)
    return out
  }
  out.push(node)
  for (const ch of node.children ?? []) walkNodes(ch, out)
  return out
}

// ============================================================================
// #7 P0 Regression Tests: Rules of Hooks across wide: true <-> false round-trips
// ============================================================================

test('#7 P0 regression: strict Rules-of-Hooks harness catches conditional hooks AND TaskSidebarBrowser survives wide true<->false round-trips', () => {
  // 1. Self-test: verify harness catches the exact buggy pattern that caused #7
  {
    const harness = createStrictHooksReactHarness()
    function BuggyComponent({ wide }) {
      harness.React.useState(0)
      if (!wide) return harness.React.createElement('div', null, 'rail')
      harness.React.useMemo(() => 'wide-only', [])
      return harness.React.createElement('div', null, 'wide')
    }
    harness.renderComponent(BuggyComponent, { wide: true })
    assert.throws(
      () => harness.renderComponent(BuggyComponent, { wide: false }),
      /Rendered fewer hooks than expected/,
    )
  }

  // 2. Test TaskSidebarBrowser: wide true -> false -> true -> false -> true
  const prevReact = globalThis.__DSH_TEST_REACT__
  const harnessA = createStrictHooksReactHarness()
  globalThis.__DSH_TEST_REACT__ = harnessA.React

  const mockCtx = {
    slots: {
      inject: (_n, fn) => fn(),
      register: () => () => {},
      entriesOfSlot: () => [],
      subscribe: () => () => {},
    },
    locale: {
      getSnapshot: () => ({ active: 'zh' }),
    },
  }

  const baseSlotProps = {
    expandSidebar: () => {},
    useSessions: (sel) =>
      sel({
        ids: ['s1', 's2', 's3'],
        byId: {
          s1: { id: 's1', title: 'Urgent Approval', updatedAt: 1000 },
          s2: { id: 's2', title: 'Regular Task', updatedAt: 2000 },
          s3: { id: 's3', title: 'Pinned Task', updatedAt: 500 },
        },
        projectionsBySession: {},
      }),
    useSessionStatus: (sel) =>
      sel(
        new Map([
          ['s1', { running: false, pendingInteraction: { kind: 'approval' }, completionUnread: false }],
          ['s2', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s3', { running: false, pendingInteraction: null, completionUnread: false }],
        ]),
      ),
    useWorkspaces: (sel) =>
      sel({
        items: [{ workspaceId: 'ws-1', path: '/repo/app', title: 'App', sessionIds: ['s1', 's2', 's3'] }],
        archivedSessionIds: [],
        pinnedSessionIds: ['s3'],
      }),
    usePanelInfo: (sel) => sel({ activePanelId: null }),
  }

  try {
    const TaskSidebarBrowser = createTaskSidebarComponent(mockCtx)

    // Sequence A: start wide=true -> collapse -> expand -> collapse -> expand
    const t1 = harnessA.renderComponent(TaskSidebarBrowser, { ...baseSlotProps, wide: true })
    assert.ok(walkNodes(t1).some((n) => n.props?.['data-task-sidebar'] === 'true'))

    const t2 = harnessA.renderComponent(TaskSidebarBrowser, { ...baseSlotProps, wide: false })
    assert.ok(walkNodes(t2).some((n) => n.props?.['data-task-sidebar-rail'] === 'true'))

    const t3 = harnessA.renderComponent(TaskSidebarBrowser, { ...baseSlotProps, wide: true })
    assert.ok(walkNodes(t3).some((n) => n.props?.['data-task-sidebar'] === 'true'))

    const t4 = harnessA.renderComponent(TaskSidebarBrowser, { ...baseSlotProps, wide: false })
    assert.ok(walkNodes(t4).some((n) => n.props?.['data-task-sidebar-rail'] === 'true'))

    const t5 = harnessA.renderComponent(TaskSidebarBrowser, { ...baseSlotProps, wide: true })
    assert.ok(walkNodes(t5).some((n) => n.props?.['data-task-sidebar'] === 'true'))

    // Sequence B: start collapsed wide=false -> expand -> collapse -> expand
    const harnessB = createStrictHooksReactHarness()
    globalThis.__DSH_TEST_REACT__ = harnessB.React
    const TaskSidebarBrowserB = createTaskSidebarComponent(mockCtx)

    const b1 = harnessB.renderComponent(TaskSidebarBrowserB, { ...baseSlotProps, wide: false })
    assert.ok(walkNodes(b1).some((n) => n.props?.['data-task-sidebar-rail'] === 'true'))

    const b2 = harnessB.renderComponent(TaskSidebarBrowserB, { ...baseSlotProps, wide: true })
    assert.ok(walkNodes(b2).some((n) => n.props?.['data-task-sidebar'] === 'true'))

    const b3 = harnessB.renderComponent(TaskSidebarBrowserB, { ...baseSlotProps, wide: false })
    assert.ok(walkNodes(b3).some((n) => n.props?.['data-task-sidebar-rail'] === 'true'))

    const b4 = harnessB.renderComponent(TaskSidebarBrowserB, { ...baseSlotProps, wide: true })
    assert.ok(walkNodes(b4).some((n) => n.props?.['data-task-sidebar'] === 'true'))
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

// ============================================================================
// #1 Sort Direction Rules, Persistence & Legacy Compatibility (D1)
// ============================================================================

test('#1 D1 sorting: urgent states stay at top of Active in both asc/desc; Working & Settled flip cleanly', () => {
  const activeItems = [
    makeSession({ id: 'idle-old', lastActivityAt: 100 }),
    makeSession({ id: 'idle-new', lastActivityAt: 900 }),
    makeSession({ id: 'unread-old', completionUnread: true, lastActivityAt: 200 }),
    makeSession({ id: 'unread-new', completionUnread: true, lastActivityAt: 700 }),
    makeSession({ id: 'err-old', hasError: true, lastActivityAt: 150 }),
    makeSession({ id: 'pend-new', pendingInteraction: 'approval', lastActivityAt: 600 }),
    makeSession({ id: 'q-mid', pendingInteraction: 'question', lastActivityAt: 350 }),
  ]

  assert.deepEqual(
    sortActiveSessions(activeItems, 'desc').map((s) => s.id),
    ['pend-new', 'q-mid', 'err-old', 'unread-new', 'unread-old', 'idle-new', 'idle-old'],
  )

  // Under asc: urgent (err-old, q-mid, pend-new) MUST STILL stay at very top, sorted oldest-first internally!
  assert.deepEqual(
    sortActiveSessions(activeItems, 'asc').map((s) => s.id),
    ['err-old', 'q-mid', 'pend-new', 'unread-old', 'unread-new', 'idle-old', 'idle-new'],
  )

  // Working section strictly flips
  const workingItems = [
    makeSession({ id: 'w-mid', running: true, lastActivityAt: 500 }),
    makeSession({ id: 'w-old', running: true, lastActivityAt: 100 }),
    makeSession({ id: 'w-new', running: true, lastActivityAt: 900 }),
  ]
  assert.deepEqual(
    sortWorkingSessions(workingItems, 'desc').map((s) => s.id),
    ['w-new', 'w-mid', 'w-old'],
  )
  assert.deepEqual(
    sortWorkingSessions(workingItems, 'asc').map((s) => s.id),
    ['w-old', 'w-mid', 'w-new'],
  )

  // Settled section uses parseIsoMs(meta.settledAt) ?? lastActivityAt and flips strictly
  const settledMeta = {
    s1: { snoozedUntil: null, settledAt: '2026-12-10T08:00:00.000Z' },
    s2: { snoozedUntil: null, settledAt: '2026-12-10T14:00:00.000Z' },
    s3: { snoozedUntil: null, settledAt: null },
  }
  const settledItems = [
    makeSession({ id: 's1', lastActivityAt: Date.parse('2026-12-10T20:00:00.000Z') }),
    makeSession({ id: 's2', lastActivityAt: Date.parse('2026-12-10T01:00:00.000Z') }),
    makeSession({ id: 's3', lastActivityAt: Date.parse('2026-12-10T11:00:00.000Z') }),
  ]
  assert.deepEqual(
    sortSettledSessions(settledItems, settledMeta, 'desc').map((s) => s.id),
    ['s2', 's3', 's1'],
  )
  assert.deepEqual(
    sortSettledSessions(settledItems, settledMeta, 'asc').map((s) => s.id),
    ['s1', 's3', 's2'],
  )
})

test('#1 sortDirection schema validation, legacy state-file default fallback, and atomic persistence', async () => {
  // Default state has sortDirection === 'desc'
  assert.equal(createDefaultState('status').prefs.sortDirection, 'desc')

  // Validation accepts asc / desc and rejects invalid values
  assert.equal(validateStatePatch({ baseRevision: 0, prefs: { sortDirection: 'asc' } }).ok, true)
  assert.equal(validateStatePatch({ baseRevision: 0, prefs: { sortDirection: 'desc' } }).ok, true)
  assert.equal(validateStatePatch({ baseRevision: 0, prefs: { sortDirection: 'up' } }).ok, false)

  // applyStatePatch updates sortDirection cleanly
  const patched = applyStatePatch(createDefaultState(), { prefs: { sortDirection: 'asc' } }, true)
  assert.equal(patched.ok, true)
  assert.equal(patched.state.prefs.sortDirection, 'asc')

  // Legacy task-sidebar-state.json missing sortDirection loads cleanly as 'desc'
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ts-wave3-sort-'))
  try {
    await writeFile(
      join(dir, STATE_FILENAME),
      JSON.stringify({
        version: 1,
        revision: 4,
        prefs: {
          viewMode: 'status',
          showWorking: true,
          showArchivedInWorkspace: false,
          autoNext: true,
          projectFilter: [],
        },
        sessions: {},
      }),
      'utf8',
    )
    const store = new TaskSidebarStateStore(dir)
    const loaded = await store.getState()
    assert.equal(loaded.revision, 4)
    assert.equal(loaded.prefs.sortDirection, 'desc')

    const res = await store.applyPatch({ baseRevision: 4, prefs: { sortDirection: 'asc' } })
    assert.equal(res.status, 'ok')
    assert.equal(res.state.prefs.sortDirection, 'asc')

    const freshStore = new TaskSidebarStateStore(dir)
    const reloaded = await freshStore.getState()
    assert.equal(reloaded.prefs.sortDirection, 'asc')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// #11 Visual Attention Model, Right Single-Slot Reuse & Row Rendering
// ============================================================================

test('#11 visual model: quiet-recede attention rules, working dimming, and right single-slot status derivation', () => {
  // High-contrast rows (shouldRecede === false)
  assert.equal(shouldRecedeRow(makeEnriched({ selected: true }), false), false)
  assert.equal(shouldRecedeRow(makeEnriched({ pendingInteraction: 'approval' }), false), false)
  assert.equal(shouldRecedeRow(makeEnriched({ pendingInteraction: 'question' }), false), false)
  assert.equal(shouldRecedeRow(makeEnriched({ hasError: true }), false), false)
  assert.equal(shouldRecedeRow(makeEnriched({ completionUnread: true }), false), false)
  assert.equal(shouldRecedeRow(makeEnriched(), true), false) // recently woke

  // Receding rows (shouldRecede === true)
  assert.equal(shouldRecedeRow(makeEnriched(), false), true)
  assert.equal(shouldRecedeRow(makeEnriched({ running: true }), false), true)

  // Working dim flag never dims urgent pending/error rows
  assert.equal(isWorkingRowVisual(makeEnriched({ running: true }), 'working'), true)
  assert.equal(
    isWorkingRowVisual(makeEnriched({ running: true, pendingInteraction: 'approval' }), 'active'),
    false,
  )
  assert.equal(isWorkingRowVisual(makeEnriched({ running: true, hasError: true }), 'active'), false)

  // Right single-slot status precedence
  const now = 100_000
  assert.equal(
    deriveRowTrailingStatus(makeEnriched({ pendingInteraction: 'approval', hasError: true }), {
      woke: true,
      nowMs: now,
    }).kind,
    'approval',
  )
  assert.equal(
    deriveRowTrailingStatus(makeEnriched({ hasError: true, completionUnread: true }), {
      woke: false,
      nowMs: now,
    }).kind,
    'error',
  )
  assert.equal(
    deriveRowTrailingStatus(makeEnriched({ completionUnread: true, running: true }), {
      woke: false,
      nowMs: now,
    }).kind,
    'unread',
  )
  assert.equal(
    deriveRowTrailingStatus(makeEnriched({ running: true }), { woke: true, nowMs: now }).kind,
    'woke',
  )
  const runningDesc = deriveRowTrailingStatus(makeEnriched({ running: true }), {
    woke: false,
    runningSinceMs: 22_000,
    nowMs: 100_000,
  })
  assert.equal(runningDesc.kind, 'running')
  assert.equal(runningDesc.elapsedMs, 78_000)

  assert.equal(deriveRowTrailingStatus(makeEnriched(), { woke: false, nowMs: now }).kind, 'time')
})

test('#11 UI renders Mode B sort toggle, zero status-dot clutter, pin micro-icon, and hides subtoolbar in Mode A', () => {
  const prevReact = globalThis.__DSH_TEST_REACT__
  const harness = createStrictHooksReactHarness()
  globalThis.__DSH_TEST_REACT__ = harness.React

  const mockCtx = {
    slots: {
      inject: (_n, fn) => fn(),
      register: () => () => {},
      entriesOfSlot: () => [],
      subscribe: () => () => {},
    },
    locale: { getSnapshot: () => ({ active: 'zh' }) },
  }

  const slotProps = {
    wide: true,
    useSessions: (sel) =>
      sel({
        ids: ['pin1', 'urg1', 'idle1'],
        byId: {
          pin1: { id: 'pin1', title: 'Pinned Session', updatedAt: 1000 },
          urg1: { id: 'urg1', title: 'Needs Approval', updatedAt: 2000 },
          idle1: { id: 'idle1', title: 'Quiet Idle', updatedAt: 3000 },
        },
        projectionsBySession: {},
      }),
    useSessionStatus: (sel) =>
      sel(
        new Map([
          ['urg1', { running: false, pendingInteraction: { kind: 'approval' }, completionUnread: false }],
        ]),
      ),
    useWorkspaces: (sel) =>
      sel({
        items: [{ workspaceId: 'ws-1', path: '/work/demo', title: 'Demo', sessionIds: ['pin1', 'urg1', 'idle1'] }],
        archivedSessionIds: [],
        pinnedSessionIds: ['pin1'],
      }),
    usePanelInfo: (sel) => sel({ activePanelId: null }),
  }

  try {
    const TaskSidebarBrowser = createTaskSidebarComponent(mockCtx)
    const tree = harness.renderComponent(TaskSidebarBrowser, slotProps)
    const nodes = walkNodes(tree)

    // Mode B subtoolbar & sort toggle button present
    const sortBtn = nodes.find((n) => n.props?.['data-sort-toggle'] === 'true')
    assert.ok(sortBtn, 'Mode B must render sort toggle button')
    assert.equal(sortBtn.props['data-sort-direction'], 'desc')

    // Zero left-side status dots
    assert.equal(
      nodes.filter((n) => n.props?.className === 'dsh-ts-dot').length,
      0,
      'Wave 3 eliminates left-side status dot clutter',
    )

    // Option A1: Mode B Pinned section omits redundant inline pin so titles align on the 20px axis;
    // idle row recedes; urgent row has full contrast
    assert.equal(nodes.filter((n) => n.props?.className === 'dsh-ts-pin-micro').length, 0)
    const idleRow = nodes.find((n) => n.props?.['data-row-session-id'] === 'idle1')
    const urgRow = nodes.find((n) => n.props?.['data-row-session-id'] === 'urg1')
    assert.equal(idleRow.props['data-recede'], 'true')
    assert.equal(urgRow.props['data-recede'], undefined)
    assert.equal(urgRow.props['data-attention'], 'true')

    // Switch to Mode A via mode toggle radio button -> subtoolbar & sort toggle disappear,
    // and pinned row displays its pin icon in the trailing slot without shifting title left edge
    const wsRadio = nodes.find(
      (n) => n.props?.role === 'radio' && n.props?.['aria-checked'] === 'false',
    )
    assert.ok(wsRadio)
    wsRadio.props.onClick()
    const treeModeA = harness.renderComponent(TaskSidebarBrowser, slotProps)
    const nodesA = walkNodes(treeModeA)
    assert.equal(
      nodesA.find((n) => n.props?.['data-sort-toggle'] === 'true'),
      undefined,
      'Mode A must hide Mode B sub-toolbar and sort toggle',
    )
    assert.equal(
      nodesA.filter((n) => n.props?.className === 'dsh-ts-pin-micro').length,
      1,
      'Mode A shows pin micro-icon in the trailing slot on pinned rows',
    )
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

// ============================================================================
// #11 500ms ShiftGuard, 2s Working Exit Grace, & Bottom Release Padding
// ============================================================================

test('#11 RowShiftGuard blocks unintended clicks for 500ms after >16px background shift and exempts user-triggered shifts', () => {
  const guard = new RowShiftGuard()

  // Initial positions at t=1000
  assert.deepEqual(guard.recordPositions({ a: 0, b: 34, c: 68 }, 1000), [])
  assert.equal(guard.shouldBlockClick('b', 1000), false)

  // Small shift <= 16px does not guard
  assert.deepEqual(guard.recordPositions({ a: 0, b: 48, c: 68 }, 2000), [])
  assert.equal(guard.shouldBlockClick('b', 2010), false)

  // Background shift > 16px at t=3000 -> guards row 'b' for [3000, 3500)
  assert.deepEqual(guard.recordPositions({ a: 0, b: 82, c: 116 }, 3000), ['b', 'c'])
  assert.equal(guard.shouldBlockClick('a', 3100), false)
  assert.equal(guard.shouldBlockClick('b', 3100), true)
  assert.equal(guard.shouldBlockClick('b', 3499), true)
  assert.equal(guard.shouldBlockClick('b', 3500), false)

  // User action at t=5000 exempts shifts within 500ms
  guard.markUserAction(5000)
  assert.deepEqual(guard.recordPositions({ a: 0, b: 34, c: 68 }, 5200), [])
  assert.equal(guard.shouldBlockClick('b', 5250), false)
})

test('#11 WorkingExitGraceTracker buffers 2s between tool calls and penetrates immediately on pending/error', () => {
  const tracker = new WorkingExitGraceTracker(WORKING_EXIT_GRACE_MS)
  assert.equal(WORKING_EXIT_GRACE_MS, 2000)

  // t=1000: s1 starts running
  let snap = tracker.update([makeSession({ id: 's1', running: true })], 1000)
  assert.equal(snap.effectiveRunningById.get('s1'), true)
  assert.equal(snap.runningSinceById.get('s1'), 1000)
  assert.equal(snap.nextExpiryAtMs, null)

  // t=5000: s1 briefly finishes tool call (running: false) -> stays in Working for 2000ms
  snap = tracker.update([makeSession({ id: 's1', running: false })], 5000)
  assert.equal(snap.effectiveRunningById.get('s1'), true)
  assert.equal(snap.runningSinceById.get('s1'), 1000)
  assert.equal(snap.nextExpiryAtMs, 7000)

  // t=6200: next tool call starts (running: true) -> never bounced to Active, keeps runningSinceMs=1000
  snap = tracker.update([makeSession({ id: 's1', running: true })], 6200)
  assert.equal(snap.effectiveRunningById.get('s1'), true)
  assert.equal(snap.runningSinceById.get('s1'), 1000)
  assert.equal(snap.nextExpiryAtMs, null)

  // t=9000: finishes for real -> buffered until 11000
  snap = tracker.update([makeSession({ id: 's1', running: false })], 9000)
  assert.equal(snap.effectiveRunningById.get('s1'), true)
  assert.equal(snap.nextExpiryAtMs, 11000)

  // t=11000: grace expires -> exits Working cleanly
  snap = tracker.update([makeSession({ id: 's1', running: false })], 11000)
  assert.equal(snap.effectiveRunningById.get('s1'), false)
  assert.equal(snap.nextExpiryAtMs, null)

  // Immediate bypass on pendingInteraction & error (ZERO 2s wait!)
  tracker.update(
    [
      makeSession({ id: 'p1', running: true }),
      makeSession({ id: 'e1', running: true }),
    ],
    20_000,
  )
  snap = tracker.update(
    [
      makeSession({ id: 'p1', running: false, pendingInteraction: 'approval' }),
      makeSession({ id: 'e1', running: false, hasError: true }),
    ],
    21_000,
  )
  assert.equal(snap.effectiveRunningById.get('p1'), false)
  assert.equal(snap.effectiveRunningById.get('e1'), false)
  assert.equal(snap.nextExpiryAtMs, null)

  // Bottom releasePadding helper
  assert.equal(computeReleasePadding(600, 520, 140, 0), 80)
  assert.equal(computeReleasePadding(600, 520, 0, 0), 0)
})

// ============================================================================
// #11 Aggregated Inline Undo Batch & First-Hit Composer ⌘Z Hijack
// ============================================================================

test('#11 aggregated undo coalesces consecutive same-kind actions, restores pin/snooze/settledAt, and hijacks first composer ⌘Z only until typed', () => {
  let batch = null
  batch = pushUndoAction(
    batch,
    'settle',
    [
      {
        sessionId: 's1',
        title: 'Task 1',
        previousMeta: { snoozedUntil: '2026-12-12T09:00:00.000Z', settledAt: null },
        wasPinned: true,
      },
    ],
    10_000,
  )
  assert.equal(batch.entries.length, 1)
  assert.equal(formatUndoBatchMessage(batch, 'zh'), '已收尾「Task 1」')

  // Second & third settle within 5s aggregate cleanly
  batch = pushUndoAction(
    batch,
    'settle',
    [
      { sessionId: 's2', title: 'Task 2', previousMeta: null, wasPinned: false },
      { sessionId: 's3', title: 'Task 3', previousMeta: null, wasPinned: false },
    ],
    12_000,
  )
  assert.equal(batch.entries.length, 3)
  assert.equal(batch.expiresAt, 17_000)
  assert.equal(formatUndoBatchMessage(batch, 'zh'), '已收尾 3 条')
  assert.equal(formatUndoBatchMessage(batch, 'en'), 'Settled 3 tasks')

  // First-hit composer ⌘Z hijack BEFORE typing -> true; AFTER typing -> false (yielded back to composer!)
  assert.equal(shouldHijackUndoShortcut(batch, 12_500, true), true)
  assert.equal(shouldHijackUndoShortcut(batch, 12_500, false), true)

  const typedBatch = markComposerTyped(batch)
  assert.equal(shouldHijackUndoShortcut(typedBatch, 12_600, true), false)
  assert.equal(shouldHijackUndoShortcut(typedBatch, 12_600, false), true)
  // After 5s window expires -> false everywhere
  assert.equal(shouldHijackUndoShortcut(typedBatch, 17_000, false), false)

  // Restore plan accurately restores snoozedUntil, settledAt, and pin state
  const plan = buildUndoRestorePlan(batch)
  assert.deepEqual(plan.sessionPatches.s1, {
    snoozedUntil: '2026-12-12T09:00:00.000Z',
    settledAt: null,
  })
  assert.deepEqual(plan.sessionPatches.s2, { snoozedUntil: null, settledAt: null })
  assert.deepEqual(plan.repinSessionIds, ['s1'])

  // Different action kind resets batch instead of mixing
  const snoozeBatch = pushUndoAction(
    batch,
    'snooze',
    [{ sessionId: 's4', title: 'Task 4', previousMeta: null, wasPinned: false }],
    13_000,
  )
  assert.equal(snoozeBatch.action, 'snooze')
  assert.equal(snoozeBatch.entries.length, 1)
})

// ============================================================================
// #11 Drag-to-Settle Action Sweep, Hover Detail Card, & Collapse Persistence
// ============================================================================

test('#11 Action Sweep collects eligible rows, blocks R7 pending/error rows, and cancels cleanly on Esc', () => {
  const sActive = makeEnriched({ id: 'a1' })
  const sPending = makeEnriched({ id: 'p1', pendingInteraction: 'approval' })
  const sError = makeEnriched({ id: 'e1', hasError: true })
  const sSettled = makeEnriched({ id: 'st1' })
  const sSnoozed = makeEnriched({ id: 'sn1' })

  assert.equal(isSessionEligibleForSweep('settle', sActive, 'active'), true)
  assert.equal(isSessionEligibleForSweep('settle', sPending, 'active'), false)
  assert.equal(isSessionEligibleForSweep('settle', sError, 'active'), false)
  assert.equal(isSessionEligibleForSweep('settle', sSettled, 'settled'), false)
  assert.equal(isSessionEligibleForSweep('reopen', sSettled, 'settled'), true)
  assert.equal(isSessionEligibleForSweep('wake', sSnoozed, 'snoozed'), true)

  let sweep = beginActionSweep('settle', 'a1')
  assert.deepEqual(sweep.visitedIds, ['a1'])
  assert.equal(sweep.moved, false)

  // Blocked row is ignored
  sweep = extendActionSweep(sweep, 'p1', false)
  assert.deepEqual(sweep.visitedIds, ['a1'])
  assert.equal(sweep.moved, false)

  // Eligible neighboring row added & deduplicated
  sweep = extendActionSweep(sweep, 'a2', true)
  sweep = extendActionSweep(sweep, 'a2', true)
  sweep = extendActionSweep(sweep, 'a3', true)
  assert.deepEqual(sweep.visitedIds, ['a1', 'a2', 'a3'])
  assert.equal(sweep.moved, true)

  // Esc cancels with null
  assert.equal(cancelActionSweep(), null)
})

test('#11 Hover detail card clamps within viewport, uses pure React.createElement (no dangerouslySetInnerHTML), and portals safely', () => {
  // Normal right placement
  const rightPos = computeHoverCardPosition(
    { left: 8, right: 260, top: 120, bottom: 152 },
    1280,
    800,
  )
  assert.equal(rightPos.left, 270)
  assert.equal(rightPos.top, 116)

  // Near right edge -> flips left cleanly; near bottom -> clamps above bottom edge
  const clampedPos = computeHoverCardPosition(
    { left: 980, right: 1240, top: 760, bottom: 792 },
    1280,
    800,
  )
  assert.ok(clampedPos.left < 980, 'must flip left when right space is insufficient')
  assert.ok(clampedPos.top <= 800 - 176 - 8, 'must clamp inside viewport height')

  // Render card with portal hook and verify zero dangerouslySetInnerHTML
  const prevReact = globalThis.__DSH_TEST_REACT__
  const prevReactDom = globalThis.__DSH_TEST_REACT_DOM__
  const harness = createStrictHooksReactHarness()
  let portalCalled = false
  globalThis.__DSH_TEST_REACT__ = harness.React
  globalThis.__DSH_TEST_REACT_DOM__ = {
    createPortal(el) {
      portalCalled = true
      return { type: 'Portal', props: {}, children: [el] }
    },
  }
  const prevDoc = globalThis.document
  globalThis.document = { body: {} }
  try {
    const tree = harness.renderComponent(SessionHoverCard, {
      session: makeEnriched({
        id: 'err-1',
        title: 'Deploy <script>alert(1)</script>',
        hasError: true,
        errorSummary: 'Upstream timeout',
      }),
      meta: { snoozedUntil: null, settledAt: '2026-12-10T10:30:00.000Z' },
      statusLabel: '发生错误',
      anchor: { left: 8, right: 250, top: 100, bottom: 132 },
      locale: 'zh',
    })
    assert.equal(portalCalled, true)
    const nodes = walkNodes(tree)
    for (const n of nodes) {
      assert.equal(n.props?.dangerouslySetInnerHTML, undefined)
    }
    const cardNode = nodes.find((n) => n.props?.['data-dsh-ts-hover-card'] === 'true')
    assert.ok(cardNode)
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
    if (prevReactDom === undefined) delete globalThis.__DSH_TEST_REACT_DOM__
    else globalThis.__DSH_TEST_REACT_DOM__ = prevReactDom
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('#11 Collapse state persistence in localStorage (safe try/catch) and Settled 10 + 25 pagination constants', () => {
  assert.equal(SETTLED_INITIAL_VISIBLE, 10)
  assert.equal(SETTLED_LOAD_MORE_STEP, 25)

  const backing = new Map()
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
  }

  assert.deepEqual(loadCollapseState(storage), DEFAULT_COLLAPSE_STATE)

  const custom = {
    workspaces: { 'ws-1': true, 'ws-2': false },
    sections: { working: true, snoozed: true, settled: false },
  }
  saveCollapseState(custom, storage)
  assert.ok(backing.has(COLLAPSE_STORAGE_KEY))
  assert.deepEqual(loadCollapseState(storage), custom)

  // Corrupted JSON or throwing storage degrades cleanly without throwing
  backing.set(COLLAPSE_STORAGE_KEY, '{corrupt')
  assert.deepEqual(loadCollapseState(storage), DEFAULT_COLLAPSE_STATE)

  const throwingStorage = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
  }
  assert.doesNotThrow(() => saveCollapseState(custom, throwingStorage))
  assert.deepEqual(loadCollapseState(throwingStorage), DEFAULT_COLLAPSE_STATE)
})

test('Nit 12: animateFlipRows returns cleanup that cancels rAF/timeout and skips detached DOM nodes', async () => {
  const { animateFlipRows } = await import('../src/client/motion.ts')

  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  let scheduledRafId = 0
  let cancelledRafId = null
  let rafCallback = null

  globalThis.requestAnimationFrame = (cb) => {
    scheduledRafId += 1
    rafCallback = cb
    return scheduledRafId
  }
  globalThis.cancelAnimationFrame = (id) => {
    cancelledRafId = id
  }

  try {
    const rowEl = {
      isConnected: true,
      style: { transition: '', transform: '', opacity: '' },
      getAttribute(name) {
        if (name === 'data-row-key') return 'row-1'
        if (name === 'data-row-section') return 'active'
        return null
      },
      getBoundingClientRect() {
        return { top: 100, height: 32 }
      },
    }
    const container = {
      scrollTop: 0,
      offsetHeight: 300,
      getBoundingClientRect() {
        return { top: 0, height: 300 }
      },
      querySelectorAll() {
        return [rowEl]
      },
    }

    const prevBoxes = new Map([['row-1', { top: 20, height: 32, section: 'active' }]])
    const cleanup = animateFlipRows(container, prevBoxes)
    assert.equal(typeof cleanup, 'function')
    assert.equal(scheduledRafId, 1)
    assert.equal(rowEl.style.transform, 'translateY(-80px)')

    // Simulate component unmount: detach node & call cleanup
    rowEl.isConnected = false
    cleanup()
    assert.equal(cancelledRafId, 1, 'cleanup must call cancelAnimationFrame')

    // Even if a stale rAF callback fires afterwards, it must be a no-op
    rowEl.style.transition = 'sentinel'
    rafCallback?.()
    assert.equal(rowEl.style.transition, 'sentinel')
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCancelRaf
  }
})

// ============================================================================
// Wave 1 Perf Regression: Isolated 1s RunningElapsedLabel + Targeted Snooze Wake
// ============================================================================

test('Wave 1 perf: running 1s timer updates only RunningElapsedLabel without re-rendering TaskSidebarBrowser, while snoozed wake-up fires accurately', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 })

  // Fiber-scoped interactive React harness: state updates only re-render the owning fiber,
  // matching real React reconciliation, and runs useEffect + cleanups faithfully.
  function createInteractiveReactHarness() {
    const fibers = new Map()
    let activeFiber = null
    let hookCursor = 0
    const pendingEffects = []

    function depsChanged(prev, next) {
      if (!prev || !next) return true
      if (prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true
      }
      return false
    }

    function assertHook(kind) {
      const idx = hookCursor++
      if (!activeFiber.mounted) {
        const entry = { kind, value: undefined, deps: undefined, cleanup: undefined }
        activeFiber.hooks.push(entry)
        return { entry, isMount: true }
      }
      const existing = activeFiber.hooks[idx]
      if (!existing || existing.kind !== kind) {
        throw new Error(`Hook mismatch at ${activeFiber.path}[${idx}]: ${existing?.kind} vs ${kind}`)
      }
      return { entry: existing, isMount: false }
    }

    const Fragment = Symbol('Fragment')

    const React = {
      Fragment,
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat(Infinity) }
      },
      useState(init) {
        const fiber = activeFiber
        const { entry, isMount } = assertHook('useState')
        if (isMount) {
          entry.value = typeof init === 'function' ? init() : init
        }
        const setState = (next) => {
          const resolved = typeof next === 'function' ? next(entry.value) : next
          if (Object.is(resolved, entry.value)) return
          entry.value = resolved
          if (fiber.alive) {
            renderFiber(fiber, fiber.lastProps)
            flushEffects()
          }
        }
        return [entry.value, setState]
      },
      useRef(init) {
        const { entry, isMount } = assertHook('useRef')
        if (isMount) entry.value = { current: init }
        return entry.value
      },
      useMemo(factory, deps) {
        const { entry, isMount } = assertHook('useMemo')
        if (isMount || depsChanged(entry.deps, deps)) {
          entry.value = factory()
          entry.deps = deps
        }
        return entry.value
      },
      useCallback(fn, deps) {
        const { entry, isMount } = assertHook('useCallback')
        if (isMount || depsChanged(entry.deps, deps)) {
          entry.value = fn
          entry.deps = deps
        }
        return entry.value
      },
      useEffect(effect, deps) {
        const fiber = activeFiber
        const { entry, isMount } = assertHook('useEffect')
        if (isMount || depsChanged(entry.deps, deps)) {
          entry.deps = deps
          pendingEffects.push({ fiber, entry, effect })
        }
      },
      useLayoutEffect(effect, deps) {
        const fiber = activeFiber
        const { entry, isMount } = assertHook('useLayoutEffect')
        if (isMount || depsChanged(entry.deps, deps)) {
          entry.deps = deps
          pendingEffects.push({ fiber, entry, effect })
        }
      },
    }

    function unmountSubtree(prefix) {
      for (const [path, f] of [...fibers.entries()]) {
        if (path === prefix || path.startsWith(`${prefix}>`) || path.startsWith(`${prefix}.`)) {
          f.alive = false
          for (const h of f.hooks) {
            if (typeof h.cleanup === 'function') {
              h.cleanup()
              h.cleanup = undefined
            }
          }
          fibers.delete(path)
        }
      }
    }

    function renderFiber(fiber, props) {
      fiber.lastProps = props
      fiber.renderCount += 1
      const prevFiber = activeFiber
      const prevCursor = hookCursor
      activeFiber = fiber
      hookCursor = 0
      const seenChildFibers = new Set()
      let raw
      try {
        raw = fiber.comp(props)
        fiber.mounted = true
      } finally {
        activeFiber = prevFiber
        hookCursor = prevCursor
      }
      fiber.lastTree = expandNode(raw, fiber.path, seenChildFibers)
      // Unmount any child fibers under this fiber that are no longer rendered
      for (const existingPath of [...fibers.keys()]) {
        if (
          existingPath !== fiber.path &&
          (existingPath.startsWith(`${fiber.path}>`) || existingPath.startsWith(`${fiber.path}.`)) &&
          !seenChildFibers.has(existingPath)
        ) {
          unmountSubtree(existingPath)
        }
      }
      return fiber.lastTree
    }

    function expandNode(node, path, seen) {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) {
        return node.map((child, idx) => expandNode(child, `${path}[${idx}]`, seen))
      }
      if (typeof node.type === 'function') {
        const key = node.props?.key ?? node.type.name ?? 'fn'
        const childPath = `${path}>${String(key)}`
        seen.add(childPath)
        let childFiber = fibers.get(childPath)
        if (!childFiber || childFiber.comp !== node.type) {
          if (childFiber) unmountSubtree(childPath)
          childFiber = {
            path: childPath,
            comp: node.type,
            hooks: [],
            mounted: false,
            alive: true,
            renderCount: 0,
            lastProps: node.props,
            lastTree: null,
          }
          fibers.set(childPath, childFiber)
        }
        const tree = renderFiber(childFiber, node.props)
        // Also record descendants of childFiber so parent cleanup doesn't unmount them
        for (const p of fibers.keys()) {
          if (p.startsWith(`${childPath}>`) || p.startsWith(`${childPath}.`)) seen.add(p)
        }
        return tree
      }
      const children = (node.children ?? []).map((child, idx) => {
        const childKey = child && typeof child === 'object' && child.props?.key ? child.props.key : idx
        return expandNode(child, `${path}.${String(childKey)}`, seen)
      })
      return { ...node, children }
    }

    function flushEffects() {
      while (pendingEffects.length > 0) {
        const batch = pendingEffects.splice(0, pendingEffects.length)
        for (const { fiber, entry, effect } of batch) {
          if (!fiber.alive) continue
          if (typeof entry.cleanup === 'function') {
            entry.cleanup()
            entry.cleanup = undefined
          }
          const cleanup = effect()
          if (typeof cleanup === 'function') {
            entry.cleanup = cleanup
          }
        }
      }
    }

    function mount(Comp, props) {
      const rootFiber = {
        path: 'root',
        comp: Comp,
        hooks: [],
        mounted: false,
        alive: true,
        renderCount: 0,
        lastProps: props,
        lastTree: null,
      }
      fibers.set('root', rootFiber)
      renderFiber(rootFiber, props)
      flushEffects()
      return rootFiber
    }

    return {
      React,
      mount,
      fibers,
      unmountAll: () => unmountSubtree('root'),
    }
  }

  // First check standalone createSharedSecondClock lifecycle
  const localClock = createSharedSecondClock(1000)
  assert.equal(localClock.isRunning(), false)
  let localTicks = 0
  const unsub1 = localClock.subscribe(() => { localTicks += 1 })
  const unsub2 = localClock.subscribe(() => { localTicks += 1 })
  assert.equal(localClock.isRunning(), true)
  assert.equal(localClock.getSubscriberCount(), 2)
  t.mock.timers.tick(3000)
  assert.equal(localTicks, 6)
  unsub1()
  assert.equal(localClock.isRunning(), true)
  unsub2()
  assert.equal(localClock.isRunning(), false)
  assert.equal(localClock.getSubscriberCount(), 0)

  // Now mount full TaskSidebarBrowser with 1 running session + 1 idle session + 1 snoozed session
  const prevReact = globalThis.__DSH_TEST_REACT__
  const prevFetch = globalThis.fetch
  const harness = createInteractiveReactHarness()
  globalThis.__DSH_TEST_REACT__ = harness.React

  const snoozeWakeAtMs = Date.now() + 500
  const patchPayloads = []
  let serverState = {
    ...createDefaultState('status'),
    revision: 1,
    sessions: {
      's-snooze': { snoozedUntil: new Date(snoozeWakeAtMs).toISOString(), settledAt: null },
    },
  }

  globalThis.fetch = async (_url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => serverState }
    }
    const body = JSON.parse(init.body)
    patchPayloads.push(body)
    serverState = {
      ...serverState,
      revision: serverState.revision + 1,
      sessions: {
        ...serverState.sessions,
        ...(body.sessions ?? {}),
      },
    }
    return { ok: true, status: 200, json: async () => serverState }
  }

  const mockCtx = {
    slots: {
      inject: (_n, fn) => fn(),
      register: () => () => {},
      entriesOfSlot: () => [],
      subscribe: () => () => {},
    },
    locale: { getSnapshot: () => ({ active: 'en' }) },
  }

  let useSessionsCalls = 0
  const sessionsSnapshot = {
    ids: ['s-run', 's-idle', 's-snooze'],
    byId: {
      's-run': { id: 's-run', title: 'Running Task', updatedAt: Date.now() - 10_000 },
      's-idle': { id: 's-idle', title: 'Idle Task', updatedAt: Date.now() - 20_000 },
      's-snooze': { id: 's-snooze', title: 'Snoozed Task', updatedAt: Date.now() - 30_000 },
    },
    projectionsBySession: {},
  }
  const statusSnapshot = new Map([
    ['s-run', { running: true, pendingInteraction: null, completionUnread: false }],
    ['s-idle', { running: false, pendingInteraction: null, completionUnread: false }],
    ['s-snooze', { running: false, pendingInteraction: null, completionUnread: false }],
  ])
  const workspacesSnapshot = {
    items: [{ workspaceId: 'ws-1', path: '/repo', title: 'Repo', sessionIds: ['s-run', 's-idle', 's-snooze'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }

  const slotProps = {
    wide: true,
    expandSidebar: () => {},
    useSessions: (sel) => {
      useSessionsCalls += 1
      return sel(sessionsSnapshot)
    },
    useSessionStatus: (sel) => sel(statusSnapshot),
    useWorkspaces: (sel) => sel(workspacesSnapshot),
    usePanelInfo: (sel) => sel({ activePanelId: null }),
  }

  try {
    const TaskSidebarBrowser = createTaskSidebarComponent(mockCtx)
    const rootFiber = harness.mount(TaskSidebarBrowser, slotProps)

    // Allow initial GET hydration microtasks to settle
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // M2 T3 dock: all 3 sink rows start collapsed by default; expand "working" to mount RunningElapsedLabel
    const workingTrigger = walkNodes(rootFiber.lastTree).find(
      (n) => n.props?.['data-dock-trigger'] === 'working',
    )
    assert.ok(workingTrigger, 'expected bottom dock working trigger')
    assert.equal(workingTrigger.props['aria-expanded'], 'false')
    workingTrigger.props.onClick()
    await Promise.resolve()

    const findRunningLabelFiber = () =>
      [...harness.fibers.values()].find((f) => f.comp === RunningElapsedLabel)

    assert.equal(sharedSecondClock.isRunning(), true)
    assert.equal(sharedSecondClock.getSubscriberCount(), 1)
    assert.ok(findRunningLabelFiber(), 'RunningElapsedLabel child must be mounted for running row')

    // Verify s-snooze is counted in snoozed dock (collapsed while working is expanded) before wake
    const snoozedTriggerBefore = walkNodes(rootFiber.lastTree).find(
      (n) => n.props?.['data-dock-trigger'] === 'snoozed',
    )
    assert.ok(snoozedTriggerBefore)
    assert.equal(snoozedTriggerBefore.props['data-empty'], 'false')

    // Advance 300ms (before snooze expiry at 500ms) -> zero top-level re-renders!
    const topRendersBeforeWait = rootFiber.renderCount
    t.mock.timers.tick(300)
    assert.equal(rootFiber.renderCount, topRendersBeforeWait, 'must not re-render top-level before snooze wake')

    // Advance 300ms more (past 500ms + 25ms snooze wake timer) -> s-snooze wakes cleanly!
    t.mock.timers.tick(300)
    await Promise.resolve()
    await Promise.resolve()
    const snoozedRowAfter = walkNodes(rootFiber.lastTree).find(
      (n) => n.props?.['data-row-session-id'] === 's-snooze',
    )
    assert.equal(snoozedRowAfter?.props?.['data-row-section'], 'active', 'snoozed session must wake on schedule')
    assert.ok(
      patchPayloads.some((p) => p.sessions?.['s-snooze']?.snoozedUntil === null),
      'wake must persist snoozedUntil: null patch',
    )

    // Now advance 5 full seconds while s-run is running:
    // Top-level TaskSidebarBrowser & rule computation MUST perform ZERO extra renders!
    // ONLY the isolated RunningElapsedLabel leaf component advances!
    const topRendersSteady = rootFiber.renderCount
    const useSessionsSteady = useSessionsCalls
    const labelFiber = findRunningLabelFiber()
    const labelRendersSteady = labelFiber.renderCount

    for (let sec = 0; sec < 5; sec += 1) {
      t.mock.timers.tick(1000)
    }

    assert.equal(
      rootFiber.renderCount,
      topRendersSteady,
      'top-level TaskSidebarBrowser must NOT re-render on 1s running ticks',
    )
    assert.equal(
      useSessionsCalls,
      useSessionsSteady,
      'top-level rule/bundle computation must NOT rerun on 1s running ticks',
    )
    assert.equal(
      labelFiber.renderCount,
      labelRendersSteady + 5,
      `RunningElapsedLabel must advance independently on every 1s tick (renders ${labelRendersSteady} -> ${labelFiber.renderCount})`,
    )
    assert.match(
      String(labelFiber.lastTree?.children?.[0] ?? ''),
      /\b[56]s\b/,
      `expected elapsed label around 5-6s, got ${String(labelFiber.lastTree?.children?.[0])}`,
    )

    // Unmount cleans up all subscribers & stops the shared 1s interval
    harness.unmountAll()
    assert.equal(sharedSecondClock.getSubscriberCount(), 0)
    assert.equal(sharedSecondClock.isRunning(), false)
  } finally {
    harness.unmountAll()
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
    if (prevFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = prevFetch
  }
})

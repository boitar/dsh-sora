import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  API_STATE_PATH,
  STATE_FILENAME,
  apply as applyHost,
  applyStatePatch,
  buildPinClearPatch,
  canSnoozeOrSettle,
  computeSnoozePreset,
  hasPersistentContinuationError,
  mergePendingPatches,
  normalizeTaskState,
  pickAutoNextSessionId,
  sectionOf,
  shouldMarkReadOnTransition,
  sortActiveSessions,
  sortSettledSessions,
  sortSnoozedSessions,
  validateStatePatch,
} from '../src/index.ts'
import {
  SIDEBAR_SLOT_PRIORITY,
  TASK_SIDEBAR_MESSAGES,
  apply as applyClient,
  resolveExternalEntryProps,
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

test('sectionOf enforces strict 7-level precedence', () => {
  const now = Date.parse('2026-12-10T10:00:00.000Z')
  const prefsOn = { showWorking: true }
  const prefsOff = { showWorking: false }
  const snoozedMeta = { snoozedUntil: '2026-12-10T15:00:00.000Z', settledAt: null }
  const settledMeta = { snoozedUntil: null, settledAt: '2026-12-10T09:00:00.000Z' }

  // 1. archived wins over everything (including pinned & pending)
  assert.equal(
    sectionOf(
      makeSession({ archived: true, pinned: true, pendingInteraction: 'approval', running: true }),
      snoozedMeta,
      prefsOn,
      now,
    ),
    'archived',
  )

  // 2. pinned wins over attention, snoozed, settled, working
  assert.equal(
    sectionOf(
      makeSession({ pinned: true, pendingInteraction: 'question', running: true }),
      snoozedMeta,
      prefsOn,
      now,
    ),
    'pinned',
  )

  // 3. attention (pending / error / completionUnread) maps to active even if snoozed/settled
  assert.equal(
    sectionOf(makeSession({ pendingInteraction: 'plan-review' }), snoozedMeta, prefsOn, now),
    'active',
  )
  assert.equal(
    sectionOf(makeSession({ hasError: true }), settledMeta, prefsOn, now),
    'active',
  )
  assert.equal(
    sectionOf(makeSession({ completionUnread: true }), snoozedMeta, prefsOn, now),
    'active',
  )

  // 4. snoozed (future ISO or 'inf') wins over settled and working
  assert.equal(
    sectionOf(makeSession({ running: true }), snoozedMeta, prefsOn, now),
    'snoozed',
  )
  assert.equal(
    sectionOf(makeSession(), { snoozedUntil: 'inf', settledAt: '2026-12-10T09:00:00.000Z' }, prefsOn, now),
    'snoozed',
  )
  // Expired snooze falls through
  assert.equal(
    sectionOf(makeSession(), { snoozedUntil: '2026-12-10T09:59:59.000Z', settledAt: null }, prefsOn, now),
    'active',
  )

  // 5. settled
  assert.equal(
    sectionOf(makeSession({ running: true }), settledMeta, prefsOn, now),
    'settled',
  )

  // 6. working when running && showWorking
  assert.equal(sectionOf(makeSession({ running: true }), undefined, prefsOn, now), 'working')
  assert.equal(sectionOf(makeSession({ running: true }), undefined, prefsOff, now), 'active')

  // 7. idle active
  assert.equal(sectionOf(makeSession(), undefined, prefsOn, now), 'active')

  // Persistent continuation error helper
  assert.equal(hasPersistentContinuationError({ values: { conversationContinuation: { reason: 'err' } } }), true)
  assert.equal(hasPersistentContinuationError({ values: { conversationContinuation: null } }), false)
  assert.equal(hasPersistentContinuationError(undefined), false)
})

test('R1-R7 normalization, guards, and transition helpers', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z')
  const sessions = [
    // R1: attention wakes snoozed
    makeSession({ id: 'r1', pendingInteraction: 'approval' }),
    // R2: attention re-activates settled
    makeSession({ id: 'r2', completionUnread: true }),
    // R3: expired snooze wakes
    makeSession({ id: 'r3' }),
    // R3 future snooze remains & sets nextWakeAtMs
    makeSession({ id: 'r3-future' }),
    // R3 'inf' snooze remains indefinitely
    makeSession({ id: 'r3-inf' }),
    // R4: activity after settledAt flows back
    makeSession({ id: 'r4-new', lastActivityAt: Date.parse('2026-12-10T11:30:00.000Z') }),
    // R4: activity <= settledAt stays settled
    makeSession({ id: 'r4-old', lastActivityAt: Date.parse('2026-12-10T10:00:00.000Z') }),
  ]

  const metaMap = {
    r1: { snoozedUntil: '2026-12-10T18:00:00.000Z', settledAt: null },
    r2: { snoozedUntil: null, settledAt: '2026-12-10T08:00:00.000Z' },
    r3: { snoozedUntil: '2026-12-10T12:00:00.000Z', settledAt: null },
    'r3-future': { snoozedUntil: '2026-12-10T14:00:00.000Z', settledAt: null },
    'r3-inf': { snoozedUntil: 'inf', settledAt: null },
    'r4-new': { snoozedUntil: null, settledAt: '2026-12-10T11:00:00.000Z' },
    'r4-old': { snoozedUntil: null, settledAt: '2026-12-10T10:00:00.000Z' },
  }

  const res = normalizeTaskState(sessions, metaMap, now)
  assert.equal(res.hasChanges, true)
  assert.deepEqual(res.sessionPatches.r1, { snoozedUntil: null })
  assert.deepEqual(res.sessionPatches.r2, { settledAt: null })
  assert.deepEqual(res.sessionPatches.r3, { snoozedUntil: null })
  assert.deepEqual(res.sessionPatches['r4-new'], { settledAt: null })
  assert.equal(res.sessionPatches['r3-future'], undefined)
  assert.equal(res.sessionPatches['r3-inf'], undefined)
  assert.equal(res.sessionPatches['r4-old'], undefined)
  assert.equal(res.nextWakeAtMs, Date.parse('2026-12-10T14:00:00.000Z'))
  assert.equal(res.nextSessions.r1, undefined)
  assert.equal(res.nextSessions['r3-inf'].snoozedUntil, 'inf')
  assert.equal(res.nextSessions['r4-old'].settledAt, '2026-12-10T10:00:00.000Z')

  // R5: pin clears snoozedUntil & settledAt
  assert.deepEqual(
    buildPinClearPatch({ snoozedUntil: 'inf', settledAt: '2026-12-10T10:00:00.000Z' }),
    { snoozedUntil: null, settledAt: null },
  )
  assert.equal(buildPinClearPatch(undefined), null)
  assert.equal(buildPinClearPatch({ snoozedUntil: null, settledAt: null }), null)

  // R6: snooze/settle unread marks as read
  assert.equal(shouldMarkReadOnTransition(makeSession({ completionUnread: true }), 'snooze'), true)
  assert.equal(shouldMarkReadOnTransition(makeSession({ completionUnread: true }), 'settle'), true)
  assert.equal(shouldMarkReadOnTransition(makeSession({ completionUnread: false }), 'settle'), false)

  // R7: pending or error blocks snooze/settle
  assert.deepEqual(canSnoozeOrSettle(makeSession({ pendingInteraction: 'approval' })), {
    allowed: false,
    reason: 'pending',
  })
  assert.deepEqual(canSnoozeOrSettle(makeSession({ pendingInteraction: 'plan-review' })), {
    allowed: false,
    reason: 'pending',
  })
  assert.deepEqual(canSnoozeOrSettle(makeSession({ pendingInteraction: 'question' })), {
    allowed: false,
    reason: 'pending',
  })
  assert.deepEqual(canSnoozeOrSettle(makeSession({ hasError: true })), {
    allowed: false,
    reason: 'error',
  })
  assert.deepEqual(canSnoozeOrSettle(makeSession({ completionUnread: true })), { allowed: true })
  assert.deepEqual(canSnoozeOrSettle(makeSession({ running: true })), { allowed: true })
})

test('sorting for active, snoozed, settled and autoNext selection', () => {
  const activeOrdered = sortActiveSessions([
    makeSession({ id: 'idle-new', lastActivityAt: 500 }),
    makeSession({ id: 'run-1', running: true, lastActivityAt: 100 }),
    makeSession({ id: 'unread-old', completionUnread: true, lastActivityAt: 100 }),
    makeSession({ id: 'unread-new', completionUnread: true, lastActivityAt: 400 }),
    makeSession({ id: 'err-old', hasError: true, lastActivityAt: 50 }),
    makeSession({ id: 'pend-new', pendingInteraction: 'question', lastActivityAt: 300 }),
  ])
  assert.deepEqual(
    activeOrdered.map((s) => s.id),
    ['pend-new', 'err-old', 'unread-new', 'unread-old', 'run-1', 'idle-new'],
  )

  const snoozedMeta = {
    a: { snoozedUntil: 'inf', settledAt: null },
    b: { snoozedUntil: '2026-12-10T18:00:00.000Z', settledAt: null },
    c: { snoozedUntil: '2026-12-10T14:00:00.000Z', settledAt: null },
  }
  const snoozedOrdered = sortSnoozedSessions(
    [makeSession({ id: 'a' }), makeSession({ id: 'b' }), makeSession({ id: 'c' })],
    snoozedMeta,
  )
  assert.deepEqual(
    snoozedOrdered.map((s) => s.id),
    ['c', 'b', 'a'],
  )

  const settledMeta = {
    x: { snoozedUntil: null, settledAt: '2026-12-10T08:00:00.000Z' },
    y: { snoozedUntil: null, settledAt: '2026-12-10T11:00:00.000Z' },
  }
  assert.deepEqual(
    sortSettledSessions([makeSession({ id: 'x' }), makeSession({ id: 'y' })], settledMeta).map((s) => s.id),
    ['y', 'x'],
  )

  // autoNext picks next row, or previous if last, or null if only one
  assert.equal(pickAutoNextSessionId(['a', 'b', 'c'], 'a'), 'b')
  assert.equal(pickAutoNextSessionId(['a', 'b', 'c'], 'c'), 'b')
  assert.equal(pickAutoNextSessionId(['a'], 'a'), null)
})

test('computeSnoozePreset handles 3h, tonight cutoff (<=30m), tomorrow 09:00, next Monday, and inf', () => {
  // Thursday 2026-12-10 14:00 local
  const afternoon = new Date(2026, 11, 10, 14, 0, 0, 0)
  assert.equal(
    Date.parse(computeSnoozePreset('3h', afternoon)) - afternoon.getTime(),
    3 * 60 * 60 * 1000,
  )

  const tonightOk = new Date(computeSnoozePreset('tonight', afternoon))
  assert.equal(tonightOk.getDate(), 10)
  assert.equal(tonightOk.getHours(), 20)
  assert.equal(tonightOk.getMinutes(), 0)

  // 19:30 local -> exactly 30 min before 20:00 -> rolls to tomorrow 20:00
  const cutoff = new Date(2026, 11, 10, 19, 30, 0, 0)
  const tonightRolled = new Date(computeSnoozePreset('tonight', cutoff))
  assert.equal(tonightRolled.getDate(), 11)
  assert.equal(tonightRolled.getHours(), 20)

  const tomorrowAm = new Date(computeSnoozePreset('tomorrow-morning', afternoon))
  assert.equal(tomorrowAm.getDate(), 11)
  assert.equal(tomorrowAm.getHours(), 9)

  // Thursday Dec 10 -> next Monday Dec 14 09:00
  const nextMonFromThu = new Date(computeSnoozePreset('next-monday', afternoon))
  assert.equal(nextMonFromThu.getDay(), 1)
  assert.equal(nextMonFromThu.getDate(), 14)
  assert.equal(nextMonFromThu.getHours(), 9)

  // Monday Dec 14 -> next Monday Dec 21 09:00 (+7 days)
  const mondayMorning = new Date(2026, 11, 14, 8, 0, 0, 0)
  const nextMonFromMon = new Date(computeSnoozePreset('next-monday', mondayMorning))
  assert.equal(nextMonFromMon.getDay(), 1)
  assert.equal(nextMonFromMon.getDate(), 21)

  assert.equal(computeSnoozePreset('inf', afternoon), 'inf')
})

test('Host API enforces single-arg Node HTTP contract, fail-closed admission, 409 optimistic lock, validation, and atomic 0600 write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-sidebar-test-'))
  let server = null
  try {
    let registeredRoute = null
    let currentConn = undefined
    const mockCtx = {
      reflect: {
        get(svc) {
          if (svc === 'webServer') {
            return {
              register(route) {
                assert.equal(arguments.length, 1, 'webServer.register must be called with a single route object')
                assert.equal(route.kind, 'exact')
                assert.equal(route.path, API_STATE_PATH)
                assert.equal(typeof route.handler, 'function')
                registeredRoute = route
                return () => {}
              },
            }
          }
          if (svc === 'connection') return currentConn
          return undefined
        },
      },
      inject(_deps, cb) {
        cb(mockCtx)
      },
    }

    applyHost(mockCtx, { dshHome: dir })
    assert.ok(registeredRoute, 'state route must be registered')

    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname === registeredRoute.path) {
        void registeredRoute.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const { port } = server.address()
    const baseUrl = `http://127.0.0.1:${port}${API_STATE_PATH}`

    // 1. Missing connection -> 503
    currentConn = undefined
    let resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 503)

    // 2. connection missing admit() -> 503
    currentConn = {}
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 503)

    // 3. admit() throws -> 503 (strict fail-closed)
    currentConn = {
      admit() {
        throw new Error('connection service crashed')
      },
    }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 503)

    // 4. admit() returns synchronous numeric rejection 401 -> 401
    currentConn = { admit: () => ({ rejection: 401 }) }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 401)

    // 5. admit() returns synchronous numeric rejection 403 -> 403
    currentConn = { admit: () => ({ rejection: 403 }) }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 403)

    // 6. non-owner principal ('guest') -> 403
    currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 403)

    // 7. missing principal -> 403
    currentConn = { admit: () => ({ peer: {} }) }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 403)

    // Owner principal -> allowed (verify real IncomingMessage is passed to admit)
    let sawIncomingMessage = false
    currentConn = {
      admit(req) {
        sawIncomingMessage = req instanceof http.IncomingMessage
        return { peer: { principal: { kind: 'owner' } } }
      },
    }
    resp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(resp.status, 200)
    assert.equal(sawIncomingMessage, true, 'conn.admit must receive Node IncomingMessage')
    const initial = await resp.json()
    assert.equal(initial.version, 1)
    assert.equal(initial.revision, 0)
    assert.equal(initial.prefs.viewMode, 'status')
    assert.equal(initial.prefs.autoNext, true)

    // HEAD returns 200 with empty body
    resp = await fetch(baseUrl, { method: 'HEAD' })
    assert.equal(resp.status, 200)
    assert.equal(await resp.text(), '')

    // PATCH valid update
    const snoozeIso = '2026-12-11T09:00:00.000Z'
    resp = await fetch(baseUrl, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        prefs: { viewMode: 'workspace', projectFilter: ['ws-1', '__none'] },
        sessions: { 'sess-1': { snoozedUntil: snoozeIso } },
      }),
    })
    assert.equal(resp.status, 200)
    const updated = await resp.json()
    assert.equal(updated.revision, 1)
    assert.equal(updated.prefs.viewMode, 'workspace')
    assert.deepEqual(updated.prefs.projectFilter, ['ws-1', '__none'])
    assert.deepEqual(updated.sessions['sess-1'], { snoozedUntil: snoozeIso, settledAt: null })

    // Verify atomic file on disk & POSIX 0600 permissions & no leftover temp files
    const entries = await readdir(dir)
    assert.deepEqual(entries, [STATE_FILENAME])
    if (process.platform !== 'win32') {
      const st = await stat(join(dir, STATE_FILENAME))
      assert.equal(st.mode & 0o777, 0o600)
    }

    // Stale baseRevision -> 409 { current }
    resp = await fetch(baseUrl, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        sessions: { 'sess-2': { settledAt: '2026-12-10T10:00:00.000Z' } },
      }),
    })
    assert.equal(resp.status, 409)
    const conflictBody = await resp.json()
    assert.equal(conflictBody.current.revision, 1)

    // Client replay helper on top of conflictBody.current
    const merged = mergePendingPatches(
      { sessions: { 'sess-2': { settledAt: '2026-12-10T10:00:00.000Z' } } },
      { prefs: { autoNext: false } },
    )
    const replayed = applyStatePatch(conflictBody.current, merged, false)
    assert.equal(replayed.ok, true)
    assert.equal(replayed.state.prefs.autoNext, false)
    assert.equal(replayed.state.sessions['sess-1'].snoozedUntil, snoozeIso)
    assert.equal(replayed.state.sessions['sess-2'].settledAt, '2026-12-10T10:00:00.000Z')

    // Malformed JSON -> 400
    resp = await fetch(baseUrl, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    })
    assert.equal(resp.status, 400)

    // Invalid payloads -> 400
    for (const badBody of [
      { baseRevision: -1 },
      { baseRevision: 1, extra: true },
      { baseRevision: 1, prefs: { viewMode: 'bogus' } },
      { baseRevision: 1, prefs: { projectFilter: Array.from({ length: 201 }, (_, i) => `p${i}`) } },
      { baseRevision: 1, sessions: { s1: { snoozedUntil: 'not-a-date' } } },
      { baseRevision: 1, sessions: { s1: { settledAt: 'inf' } } },
    ]) {
      resp = await fetch(baseUrl, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      })
      assert.equal(resp.status, 400, `expected 400 for ${JSON.stringify(badBody)}`)
    }

    // Oversized body (> 1 MiB) -> 413
    const huge = JSON.stringify({ baseRevision: 1, padding: 'x'.repeat(1024 * 1024 + 32) })
    resp = await fetch(baseUrl, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: huge,
    })
    assert.equal(resp.status, 413)

    // Unsupported method -> 405
    resp = await fetch(baseUrl, { method: 'DELETE' })
    assert.equal(resp.status, 405)

    // Fresh store instance reads persisted state back via single-arg register
    let secondRoute = null
    applyHost(
      {
        webServer: {
          register(route) {
            assert.equal(arguments.length, 1)
            secondRoute = route
            return () => {}
          },
        },
        connection: currentConn,
      },
      { dshHome: dir },
    )
    registeredRoute = secondRoute
    const reloadResp = await fetch(baseUrl, { method: 'GET' })
    assert.equal(reloadResp.status, 200)
    const reloaded = await reloadResp.json()
    assert.equal(reloaded.revision, 1)
    assert.equal(reloaded.sessions['sess-1'].snoozedUntil, snoozeIso)
  } finally {
    if (server) {
      await new Promise((r) => server.close(r))
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('validateStatePatch accepts valid ISO UTC and rejects malformed values', () => {
  const ok = validateStatePatch({
    baseRevision: 3,
    prefs: { viewMode: 'status', showWorking: false, autoNext: true, projectFilter: ['a', 'a', 'b'] },
    sessions: {
      s1: { snoozedUntil: 'inf', settledAt: null },
      s2: null,
    },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.patch.prefs.projectFilter, ['a', 'b'])
})

test('client plugin registers sidebar.workspaces at priority -10 without re-declaring children and has aligned bilingual keys', () => {
  const registeredSlots = []
  const localeRegs = []
  applyClient({
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(spec, comp) {
        registeredSlots.push({ spec, comp })
      },
    },
    locale: {
      register(ns, lang, dict) {
        localeRegs.push({ ns, lang, keys: Object.keys(dict) })
      },
    },
  })

  assert.equal(registeredSlots.length, 1)
  assert.equal(registeredSlots[0].spec.name, 'sidebar.workspaces')
  assert.equal(registeredSlots[0].spec.priority, SIDEBAR_SLOT_PRIORITY)
  assert.equal(registeredSlots[0].spec.priority, -10)
  assert.equal(registeredSlots[0].spec.children, undefined)
  assert.equal(typeof registeredSlots[0].comp, 'function')

  const zhKeys = Object.keys(TASK_SIDEBAR_MESSAGES.zh).sort()
  const enKeys = Object.keys(TASK_SIDEBAR_MESSAGES.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const k of zhKeys) {
    assert.ok(TASK_SIDEBAR_MESSAGES.zh[k].length > 0, `empty zh value for ${k}`)
    assert.ok(TASK_SIDEBAR_MESSAGES.en[k].length > 0, `empty en value for ${k}`)
  }
  assert.equal(localeRegs.length, 2)
})

test('resolveExternalEntryProps binds top-level entry.inject hooks/keyedHooks to use<Name> and locale.bind', () => {
  const fakeReact = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  const entry = {
    component: () => null,
    locale: 'forge',
    inject: () => ({
      flag: true,
      hooks: {
        sessions: {
          subscribe: () => () => {},
          getSnapshot: () => ({ byId: { s1: { id: 's1' } } }),
        },
      },
      keyedHooks: {
        forgeFact: {
          subscribe: () => () => {},
          getSnapshot: (k) => ({ key: k, ok: true }),
        },
      },
    }),
  }
  const props = resolveExternalEntryProps(fakeReact, entry, {
    bind: (ns) => (k) => `${ns}:${k}`,
  })
  assert.equal(props.flag, true)
  assert.equal(typeof props.useSessions, 'function')
  assert.deepEqual(props.useSessions((s) => s.byId.s1), { id: 's1' })
  assert.equal(typeof props.useForgeFact, 'function')
  assert.deepEqual(props.useForgeFact('s1'), { key: 's1', ok: true })
  assert.equal(typeof props.t, 'function')
  assert.equal(props.t('badge'), 'forge:badge')
})

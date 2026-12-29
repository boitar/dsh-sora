import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
  API_STATE_PATH,
  MAX_STATE_BODY_BYTES,
  STATE_FILENAME,
  apply as applyHost,
  applyStatePatch,
  buildPinClearPatch,
  canSnoozeOrSettle,
  computeSnoozePreset,
  createDefaultState,
  createTaskSidebarStateHandler,
  hasPersistentContinuationError,
  mergePendingPatches,
  normalizeTaskState,
  pickAutoNextSessionId,
  readBoundedJsonBody,
  sectionOf,
  shouldMarkReadOnTransition,
  sortActiveSessions,
  sortSettledSessions,
  sortSnoozedSessions,
  TaskSidebarStateStore,
  validateStatePatch,
} from '../src/index.ts'
import {
  BACKOFF_DELAYS_MS,
  IMMEDIATE_CONFLICT_RETRIES,
  SIDEBAR_NAV_SETTINGS_ORDER,
  SIDEBAR_NAV_SETTINGS_SECTION_ID,
  SIDEBAR_SLOT_PRIORITY,
  TASK_SIDEBAR_MESSAGES,
  TaskSidebarSyncController,
  apply as applyClient,
  createSidebarNavSettingsSection,
  movePanelInOrder,
  resolveExternalEntryProps,
  resolveSidebarPanelPrefsService,
  sortSidebarPanels,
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
    const registeredRoutes = new Map()
    let currentConn = undefined
    const mockCtx = {
      reflect: {
        get(svc) {
          if (svc === 'webServer') {
            return {
              register(route) {
                assert.equal(arguments.length, 1, 'webServer.register must be called with a single route object')
                assert.equal(route.kind, 'exact')
                assert.ok(
                  route.path === API_STATE_PATH
                    || route.path === '/api/dsh-sora/search/conversations'
                    || route.path === '/api/dsh-sora/workspace-additional-dirs',
                  `unexpected route path: ${route.path}`,
                )
                assert.equal(typeof route.handler, 'function')
                registeredRoutes.set(route.path, route)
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
    let registeredRoute = registeredRoutes.get(API_STATE_PATH)
    assert.ok(registeredRoute, 'state route must be registered')
    assert.ok(registeredRoutes.has('/api/dsh-sora/search/conversations'), 'conversation search route must be registered')
    assert.ok(registeredRoutes.has('/api/dsh-sora/workspace-additional-dirs'), 'workspace additional dirs route must be registered')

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

    // Oversized Content-Length (> 1 MiB) -> immediate 413 + Connection: close + socket disconnect without draining
    const oversizedRes = await new Promise((resolveReq, rejectReq) => {
      let socketClosed = false
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: API_STATE_PATH,
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'content-length': String(MAX_STATE_BODY_BYTES + 4096),
          },
        },
        (res) => {
          res.socket?.once('close', () => {
            socketClosed = true
          })
          let raw = ''
          res.on('data', (c) => {
            raw += c
          })
          res.on('end', () => {
            setTimeout(() => {
              resolveReq({
                status: res.statusCode,
                connection: res.headers.connection,
                body: raw,
                socketClosed,
              })
            }, 20)
          })
        },
      )
      r.on('error', (err) => {
        if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
      })
      r.flushHeaders()
    })
    assert.equal(oversizedRes.status, 413)
    assert.equal(oversizedRes.connection, 'close')
    assert.equal(oversizedRes.socketClosed, true)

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
            if (route.path === API_STATE_PATH) secondRoute = route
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

  assert.equal(registeredSlots.length, 6)
  assert.deepEqual(
    registeredSlots.map((entry) => entry.spec.name),
    [
      'sidebar.workspaces',
      'settings.section',
      'settings.section.icon',
      'conversation.session.header.utilities',
      'main',
      'sidebar.panellist',
    ],
  )
  assert.equal(registeredSlots[0].spec.priority, SIDEBAR_SLOT_PRIORITY)
  assert.equal(registeredSlots[0].spec.priority, -10)
  assert.equal(registeredSlots[0].spec.children, undefined)
  assert.equal(typeof registeredSlots[0].comp, 'function')
  assert.equal(registeredSlots[3].spec.id, 'dsh-sora-header-panels')
  assert.equal(registeredSlots[3].spec.order, 5)
  assert.equal(registeredSlots[4].spec.key, 'dsh-sora-fleet')
  assert.equal(registeredSlots[5].spec.id, 'dsh-sora-fleet')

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

test('Host PATCH hard-stops streaming oversized body (413+close) and enforces read timeout (408+close)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-task-sidebar-limits-'))
  let server = null
  try {
    const store = new TaskSidebarStateStore(dir)
    const handler = createTaskSidebarStateHandler(
      store,
      () => ({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }),
      { maxBodyBytes: 8 * 1024, bodyReadTimeoutMs: 70 },
    )
    server = http.createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()

    // 1. Streaming chunked overflow (no Content-Length) -> immediate 413 + Connection: close
    const streamRes = await new Promise((resolveReq, rejectReq) => {
      let chunksSent = 0
      let settled = false
      let interval = null
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: API_STATE_PATH,
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        },
        (resp) => {
          if (interval) clearInterval(interval)
          let raw = ''
          resp.on('data', (c) => {
            raw += c
          })
          resp.on('end', () => {
            if (!settled) {
              settled = true
              resolveReq({ status: resp.statusCode, connection: resp.headers.connection, chunksSent })
            }
          })
        },
      )
      r.on('error', (err) => {
        if (interval) clearInterval(interval)
        if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET' && !settled) {
          settled = true
          rejectReq(err)
        }
      })
      const chunk = Buffer.alloc(4 * 1024, 0x7a)
      interval = setInterval(() => {
        if (r.destroyed || settled) {
          clearInterval(interval)
          return
        }
        chunksSent += 1
        r.write(chunk)
        if (chunksSent >= 20) clearInterval(interval)
      }, 5)
    })
    assert.equal(streamRes.status, 413)
    assert.equal(streamRes.connection, 'close')
    assert.ok(streamRes.chunksSent < 10, `expected early abort, sent ${streamRes.chunksSent} chunks`)

    // Verify readBoundedJsonBody detaches data/end listeners immediately on overflow
    const fakeReq = new Readable({ read() {} })
    fakeReq.headers = {}
    const readP = readBoundedJsonBody(fakeReq, 32, 500)
    fakeReq.push(Buffer.alloc(24, 0x61))
    fakeReq.push(Buffer.alloc(24, 0x62))
    const readRes = await readP
    assert.equal(readRes.ok, false)
    assert.equal(readRes.status, 413)
    assert.equal(fakeReq.listenerCount('data'), 0)
    assert.equal(fakeReq.listenerCount('end'), 0)

    // 2. Slow/stalled request body -> 408 Request Timeout + Connection: close + socket closed
    const timeoutRes = await new Promise((resolveReq, rejectReq) => {
      let socketClosed = false
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: API_STATE_PATH,
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'content-length': '64' },
        },
        (resp) => {
          resp.socket?.once('close', () => {
            socketClosed = true
          })
          let raw = ''
          resp.on('data', (c) => {
            raw += c
          })
          resp.on('end', () => {
            setTimeout(() => {
              resolveReq({
                status: resp.statusCode,
                connection: resp.headers.connection,
                body: raw,
                socketClosed,
              })
            }, 20)
          })
        },
      )
      r.on('error', (err) => {
        if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
      })
      r.write('{"baseRevision":0,')
      // Intentionally stall
    })
    assert.equal(timeoutRes.status, 408)
    assert.equal(timeoutRes.connection, 'close')
    assert.equal(timeoutRes.socketClosed, true)
  } finally {
    if (server) {
      await new Promise((r) => server.close(r))
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('TaskSidebarSyncController recovers via exponential backoff after 4 consecutive 409 conflicts', async () => {
  const scheduled = []
  let clearedCount = 0
  let calls = 0
  const base = createDefaultState('status')
  const statuses = []

  const ctrl = new TaskSidebarSyncController({
    initialState: base,
    apiUrl: API_STATE_PATH,
    immediateAttempts: IMMEDIATE_CONFLICT_RETRIES,
    backoffDelaysMs: BACKOFF_DELAYS_MS,
    scheduleTimer(fn, ms) {
      const token = { fn, ms, cleared: false }
      scheduled.push(token)
      return token
    },
    clearTimer(token) {
      if (token && !token.cleared) {
        token.cleared = true
        clearedCount += 1
      }
    },
    onSyncStatusChange(st) {
      statuses.push(st)
    },
    async fetchImpl(_url, init) {
      calls += 1
      const body = JSON.parse(init.body)
      if (calls <= 4) {
        assert.equal(body.baseRevision, calls - 1)
        return {
          status: 409,
          async json() {
            return {
              error: 'Revision conflict',
              current: { ...base, revision: calls, prefs: { ...base.prefs, showWorking: false } },
            }
          },
        }
      }
      // 5th attempt (backoff #1) succeeds
      assert.equal(body.baseRevision, 4)
      assert.equal(body.prefs.autoNext, false)
      return {
        status: 200,
        async json() {
          return {
            ...base,
            revision: 5,
            prefs: { ...base.prefs, showWorking: false, autoNext: false },
          }
        },
      }
    },
  })

  await ctrl.commitPatch({ prefs: { autoNext: false } })
  // First 4 attempts returned 409 immediately; now waiting on 1st backoff timer (1000ms)
  assert.equal(calls, 4)
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 1000)
  assert.deepEqual(ctrl.getSyncStatus(), { phase: 'retrying', attempt: 1, maxAttempts: 3 })
  assert.ok(ctrl.getPendingPatch(), 'pending patch retained during scheduled backoff')

  // Trigger backoff #1 -> 5th attempt succeeds
  scheduled[0].fn()
  // Allow async flush microtasks to settle
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))

  assert.equal(calls, 5)
  assert.equal(ctrl.getState().revision, 5)
  assert.equal(ctrl.getState().prefs.autoNext, false)
  assert.equal(ctrl.getState().prefs.showWorking, false)
  assert.equal(ctrl.getPendingPatch(), null)
  assert.deepEqual(ctrl.getSyncStatus(), { phase: 'idle' })
  assert.ok(statuses.some((s) => s.phase === 'retrying'))
  assert.equal(clearedCount, 0)
  ctrl.dispose()
})

test('TaskSidebarSyncController rolls back cleanly to latest server snapshot and exposes error after all retries exhaust', async () => {
  const scheduled = []
  let clearedCount = 0
  let calls = 0
  let shouldSucceedNow = false
  const base = createDefaultState('status')

  const ctrl = new TaskSidebarSyncController({
    initialState: base,
    apiUrl: API_STATE_PATH,
    immediateAttempts: IMMEDIATE_CONFLICT_RETRIES,
    backoffDelaysMs: BACKOFF_DELAYS_MS,
    scheduleTimer(fn, ms) {
      const token = { fn, ms, cleared: false }
      scheduled.push(token)
      return token
    },
    clearTimer(token) {
      if (token && !token.cleared) {
        token.cleared = true
        clearedCount += 1
      }
    },
    async fetchImpl(_url, init) {
      calls += 1
      const body = JSON.parse(init.body)
      if (!shouldSucceedNow) {
        return {
          status: 409,
          async json() {
            return {
              error: 'Revision conflict',
              current: {
                ...base,
                revision: calls,
                prefs: { ...base.prefs, viewMode: 'workspace', autoNext: true },
              },
            }
          },
        }
      }
      return {
        status: 200,
        async json() {
          return {
            ...base,
            revision: body.baseRevision + 1,
            prefs: { ...base.prefs, viewMode: 'workspace', autoNext: body.prefs.autoNext },
          }
        },
      }
    },
  })

  await ctrl.commitPatch({ prefs: { autoNext: false } })
  // 4 immediate 409s -> backoff #1 scheduled at 1000ms
  assert.equal(calls, 4)
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 1000)

  // Fire backoff #1 (attempt 5 -> 409) -> backoff #2 scheduled at 2000ms
  scheduled[0].fn()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(calls, 5)
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[1].ms, 2000)
  assert.deepEqual(ctrl.getSyncStatus(), { phase: 'retrying', attempt: 2, maxAttempts: 3 })

  // Fire backoff #2 (attempt 6 -> 409) -> backoff #3 scheduled at 4000ms
  scheduled[1].fn()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(calls, 6)
  assert.equal(scheduled.length, 3)
  assert.equal(scheduled[2].ms, 4000)
  assert.deepEqual(ctrl.getSyncStatus(), { phase: 'retrying', attempt: 3, maxAttempts: 3 })

  // Fire backoff #3 (attempt 7 -> 409) -> EXHAUSTED! Must clear pendingPatch, rollback to rev 7, expose error
  scheduled[2].fn()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(calls, 7)
  assert.equal(ctrl.getPendingPatch(), null, 'dangling pendingPatch must be cleared on exhaustion')
  assert.equal(ctrl.getState().revision, 7, 'state must roll back to latest server current snapshot')
  assert.equal(ctrl.getState().prefs.autoNext, true, 'unpersisted optimistic autoNext=false must be rolled back')
  assert.equal(ctrl.getState().prefs.viewMode, 'workspace')
  const errStatus = ctrl.getSyncStatus()
  assert.equal(errStatus.phase, 'error')
  assert.equal(errStatus.reason, 'conflict-exhausted')
  assert.deepEqual(errStatus.lastFailedPatch, { prefs: { autoNext: false } })

  // User clicks manual retry -> recovers cleanly!
  shouldSucceedNow = true
  await ctrl.retryLastFailed()
  assert.equal(calls, 8)
  assert.equal(ctrl.getState().revision, 8)
  assert.equal(ctrl.getState().prefs.autoNext, false)
  assert.equal(ctrl.getPendingPatch(), null)
  assert.deepEqual(ctrl.getSyncStatus(), { phase: 'idle' })

  // Verify dispose() cancels an active backoff timer
  shouldSucceedNow = false
  await ctrl.commitPatch({ prefs: { showWorking: false } })
  assert.equal(ctrl.hasPendingTimer(), true)
  ctrl.dispose()
  assert.equal(ctrl.hasPendingTimer(), false)
  assert.ok(clearedCount >= 1)
})

test('Sidebar Navigation settings helpers sort stably and swap entries cleanly', () => {
  const panels = [
    { id: 'plugins', order: 1, label: '插件' },
    { id: 'artifacts', order: 2, label: '工件' },
    { id: 'dsh-context', order: 3, label: '上下文洞察' },
    { id: 'dsh-mneme', order: 4, label: '记忆' },
  ]
  assert.deepEqual(
    sortSidebarPanels(panels, ['dsh-mneme', 'plugins']).map((p) => p.id),
    ['dsh-mneme', 'plugins', 'artifacts', 'dsh-context'],
  )
  assert.deepEqual(
    sortSidebarPanels(panels, []).map((p) => p.id),
    ['plugins', 'artifacts', 'dsh-context', 'dsh-mneme'],
  )

  assert.deepEqual(movePanelInOrder(['a', 'b', 'c'], 1, -1), ['b', 'a', 'c'])
  assert.deepEqual(movePanelInOrder(['a', 'b', 'c'], 1, 1), ['a', 'c', 'b'])
  assert.deepEqual(movePanelInOrder(['a', 'b', 'c'], 0, -1), ['a', 'b', 'c'])
  assert.deepEqual(movePanelInOrder(['a', 'b', 'c'], 2, 1), ['a', 'b', 'c'])
})

test('TaskSidebar client registers Sidebar Navigation settings section at order 105 with matching icon and live controls', () => {
  const registered = []
  const mockPrefsState = {
    unpinned: ['dsh-mneme'],
    order: ['artifacts', 'plugins'],
    navCollapsed: false,
  }
  const calls = []
  const mockService = {
    getSnapshot: () => ({ ...mockPrefsState }),
    subscribe: () => () => {},
    getPanels: () => [
      { id: 'plugins', order: 1, label: '插件' },
      { id: 'artifacts', order: 2, label: '工件' },
      { id: 'dsh-mneme', order: 3, label: '记忆' },
    ],
    subscribePanels: () => () => {},
    setPinned: (id, pinned) => calls.push(['setPinned', id, pinned]),
    setOrder: (order) => calls.push(['setOrder', order]),
    setNavCollapsed: (collapsed) => calls.push(['setNavCollapsed', collapsed]),
    reset: () => calls.push(['reset']),
  }

  const ctx = {
    slots: {
      inject(_name, factory) {
        return factory()
      },
      register(spec, component) {
        registered.push({ spec, component })
      },
    },
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    reflect: {
      get: (name) => (name === 'sidebarPanelPrefs' ? mockService : undefined),
    },
  }

  assert.equal(resolveSidebarPanelPrefsService(ctx), mockService)
  applyClient(ctx)

  const navSection = registered.find((r) => r.spec.name === 'settings.section')
  const navIcon = registered.find((r) => r.spec.name === 'settings.section.icon')
  assert.ok(navSection, 'settings.section must be registered')
  assert.ok(navIcon, 'settings.section.icon must be registered')
  assert.equal(navSection.spec.id, SIDEBAR_NAV_SETTINGS_SECTION_ID)
  assert.equal(navSection.spec.order, SIDEBAR_NAV_SETTINGS_ORDER)
  assert.equal(navSection.spec.order, 105)
  assert.equal(navIcon.spec.id, SIDEBAR_NAV_SETTINGS_SECTION_ID)
  assert.equal(navSection.spec.label(), '左侧栏导航')

  // Render settings component with minimal test React harness and verify buttons invoke live service
  const prevReact = globalThis.__DSH_TEST_REACT__
  globalThis.__DSH_TEST_REACT__ = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() }
    },
    useState(init) {
      const val = typeof init === 'function' ? init() : init
      return [val, () => {}]
    },
    useEffect() {},
    useMemo(fn) {
      return fn()
    },
  }
  try {
    const Section = createSidebarNavSettingsSection(ctx)
    const tree = Section({
      renderFactorySlot: (slotName, props) => ({ slotName, id: props.id }),
    })
    const walk = (node, out = []) => {
      if (!node || typeof node !== 'object') return out
      out.push(node)
      for (const ch of node.children ?? []) walk(ch, out)
      return out
    }
    const nodes = walk(tree)
    const rows = nodes.filter((n) => n.props?.['data-sidebar-nav-row'])
    assert.deepEqual(
      rows.map((r) => r.props['data-sidebar-nav-row']),
      ['artifacts', 'plugins', 'dsh-mneme'],
    )

    const collapseBtn = nodes.find((n) => n.props?.['data-nav-collapse-toggle'] === 'true')
    const resetBtn = nodes.find((n) => n.props?.['data-nav-reset'] === 'true')
    const pluginsPinBtn = nodes.find((n) => n.props?.['data-panel-pin-toggle'] === 'plugins')
    const mnemePinBtn = nodes.find((n) => n.props?.['data-panel-pin-toggle'] === 'dsh-mneme')
    const pluginsUpBtn = nodes.find((n) => n.props?.['data-panel-move-up'] === 'plugins')

    collapseBtn.props.onClick()
    pluginsPinBtn.props.onClick()
    mnemePinBtn.props.onClick()
    pluginsUpBtn.props.onClick()
    resetBtn.props.onClick()

    assert.deepEqual(calls, [
      ['setNavCollapsed', true],
      ['setPinned', 'plugins', false],
      ['setPinned', 'dsh-mneme', true],
      ['setOrder', ['plugins', 'artifacts', 'dsh-mneme']],
      ['reset'],
    ])
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

test('late GET never rolls back a confirmed PATCH or overwrites a newer generation', async () => {
  const initialState = createDefaultState('status')
  const confirmed = { ...initialState, revision: 1, prefs: { ...initialState.prefs, autoNext: false } }
  const ctrl = new TaskSidebarSyncController({ initialState, apiUrl: API_STATE_PATH, fetchImpl: async () => Response.json(confirmed) })
  const generation = ctrl.beginHydration()
  await ctrl.commitPatch({ prefs: { autoNext: false } })
  ctrl.hydrateFromServer(initialState)
  ctrl.hydrateFromServer({ ...initialState, revision: 1 }, generation)
  assert.equal(ctrl.getState().revision, 1)
  assert.equal(ctrl.getState().prefs.autoNext, false)
  ctrl.dispose()
})

test('bulk changes skip FLIP without remeasuring rows', async () => {
  const { animateFlipRows } = await import('../src/client/motion.ts')
  const boxes = new Map(Array.from({ length: 21 }, (_, i) => [String(i), { top: i, height: 10, section: 'a' }]))
  const prev = new Map([['old', { top: 0, height: 10, section: 'a' }]])
  animateFlipRows({ querySelectorAll() { assert.fail('bulk animation') } }, prev, boxes)()
})

test('M1 regression: scheduleLongWakeTimer chains bounded chunks for >24.85d snooze and wakes accurately without dependency changes', async () => {
  const { scheduleLongWakeTimer, MAX_WAKE_TIMEOUT_CHUNK_MS } = await import('../src/client/index.ts')

  const DAY_MS = 24 * 60 * 60 * 1000
  let fakeNow = 1_735_000_000_000
  const targetMs = fakeNow + 30 * DAY_MS // 30 days > 24.85 days (2,147,483,647 ms)
  const scheduledDelays = []
  let pendingFn = null
  let nextId = 1
  let clearedCount = 0
  const wokenAt = []

  const cancel = scheduleLongWakeTimer(targetMs, (ts) => wokenAt.push(ts), {
    now: () => fakeNow,
    setTimeoutFn: (fn, ms) => {
      scheduledDelays.push(ms)
      pendingFn = fn
      return nextId++
    },
    clearTimeoutFn: () => {
      clearedCount += 1
      pendingFn = null
    },
  })

  // Advance simulated clock one chunk at a time until wake fires
  let guard = 0
  while (pendingFn && guard < 100) {
    guard += 1
    const delay = scheduledDelays[scheduledDelays.length - 1]
    assert.ok(delay <= MAX_WAKE_TIMEOUT_CHUNK_MS, `delay ${delay} exceeded bounded chunk ${MAX_WAKE_TIMEOUT_CHUNK_MS}`)
    assert.ok(delay <= 2_147_483_647, `delay ${delay} exceeded 32-bit timer cap`)
    fakeNow += delay
    const fn = pendingFn
    pendingFn = null
    fn()
  }

  assert.equal(wokenAt.length, 1, 'must fire onWake exactly once when 30-day target is reached')
  assert.ok(wokenAt[0] >= targetMs, 'wake timestamp must be at or after targetMs')
  assert.ok(scheduledDelays.length >= 30, `expected >= 30 chained 24h chunks, got ${scheduledDelays.length}`)
  cancel()

  // Also verify mid-chain cancellation prevents subsequent wake
  let cancelledWake = 0
  const cancelMid = scheduleLongWakeTimer(fakeNow + 40 * DAY_MS, () => { cancelledWake += 1 }, {
    now: () => fakeNow,
    setTimeoutFn: (fn, ms) => {
      pendingFn = fn
      return nextId++
    },
    clearTimeoutFn: () => {
      clearedCount += 1
      pendingFn = null
    },
  })
  assert.ok(pendingFn !== null)
  cancelMid()
  assert.equal(pendingFn, null)
  assert.equal(cancelledWake, 0)
  assert.ok(clearedCount >= 1)
})

test('M2 Pillar B: topbar 4-panel buttons degrade progressively, toggle active/close cleanly, hide on Hero/global, and stay SSR-safe', async () => {
  const {
    HEADER_PANEL_DESCRIPTORS,
    activateHeaderPanel,
    readRightbarPresentation,
    resolveAvailableHeaderPanels,
    shouldHideHeaderPanels,
  } = await import('../src/client/index.ts')

  assert.equal(HEADER_PANEL_DESCRIPTORS.length, 4)
  assert.deepEqual(
    HEADER_PANEL_DESCRIPTORS.map((d) => d.kind),
    ['dsh-context', 'artifact', 'dsh-mneme:memory', 'prompt-stash'],
  )

  // Progressive degradation: minimal preset with only prompt-stash registered -> only 1 button, zero crashes
  const minimalReg = {
    get(kind) {
      return kind === 'prompt-stash' ? { id: 'dsh-sora:prompt-stash', kind } : undefined
    },
  }
  assert.deepEqual(
    resolveAvailableHeaderPanels(minimalReg).map((p) => p.kind),
    ['prompt-stash'],
  )
  assert.deepEqual(resolveAvailableHeaderPanels(undefined), [])

  // Hide on Hero (hideChrome or blank session), global page (activePanelId !== null), or missing sessionId
  assert.equal(shouldHideHeaderPanels({ sessionId: 's1', hideChrome: true }), true)
  assert.equal(shouldHideHeaderPanels({ sessionId: 's1', activePanelId: 'plugins' }), true)
  assert.equal(shouldHideHeaderPanels({ sessionId: undefined, activePanelId: null }), true)
  assert.equal(shouldHideHeaderPanels({ sessionId: 's1', sessionBlank: true, hasConversationContent: false }), true)
  assert.equal(shouldHideHeaderPanels({ sessionId: 's1', sessionBlank: true, hasConversationContent: true }), false)
  assert.equal(shouldHideHeaderPanels({ sessionId: 's1', activePanelId: null, sessionBlank: false }), false)

  // Active highlight & toggle-close semantics + artifact opens without params.path (resets to session list)
  let expanded = false
  let activeKind
  const openedCalls = []
  let toggleCalls = 0
  const sr = {
    presentation: {
      getSnapshot: () => ({ sessionId: 's1', expanded, activeKind }),
    },
    openTab(kind, opts) {
      openedCalls.push({ kind, opts })
      expanded = true
      activeKind = kind
    },
    toggleExpanded() {
      toggleCalls += 1
      expanded = !expanded
    },
  }

  assert.equal(activateHeaderPanel(sr, 'artifact', { sessionId: 's1' }), 'opened')
  assert.equal(openedCalls.length, 1)
  assert.equal(openedCalls[0].kind, 'artifact')
  assert.deepEqual(openedCalls[0].opts, { params: {} }, 'artifact must open with empty params (no params.path) so real sidebarRight bumps revision to session list')
  assert.deepEqual(readRightbarPresentation(sr), { sessionId: 's1', expanded: true, activeKind: 'artifact' })

  // Clicking same active button closes rightbar
  assert.equal(activateHeaderPanel(sr, 'artifact', { sessionId: 's1' }), 'closed')
  assert.equal(toggleCalls, 1)
  assert.equal(expanded, false)

  // Clicking another tab opens it
  assert.equal(activateHeaderPanel(sr, 'prompt-stash', { sessionId: 's1' }), 'opened')
  assert.equal(activeKind, 'prompt-stash')
  assert.equal(expanded, true)
})

test('M2 Pillar C1: global fleet overview handles GET aggregate, 405->POST summary fallback, unavailable degradation, and jump-to-fleet-view', async () => {
  const {
    CONVERSATION_STORE_KEY,
    fetchGlobalFleetOverview,
    jumpToSessionFleetView,
  } = await import('../src/client/index.ts')

  const sessions = [
    { id: 'root-a', title: 'Build M2', updatedAt: 2000, workspaceName: 'dsh-sora' },
    { id: 'child-a1', title: 'Worker 1', parentId: 'root-a', updatedAt: 2100 },
    { id: 'root-b', title: 'Simple Chat', updatedAt: 1000, workspaceName: 'dsh-sora' },
    { id: 'blank-1', title: '', blank: true },
  ]

  // 1. Direct GET 200 aggregate payload
  const getRes = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async (url, init) => {
      assert.equal(init.method, 'GET')
      assert.equal(String(url), './api/dsh-context/fleet')
      return Response.json({
        ok: true,
        fleets: [
          {
            rootId: 'root-a',
            familySize: 3,
            members: [
              { id: 'm1', name: 'Researcher', role: 'research', phase: 'running' },
              { id: 'm2', name: 'Tester', role: 'qa', phase: 'completed' },
            ],
          },
        ],
      })
    },
  })
  assert.equal(getRes.status, 'ready')
  assert.equal(getRes.fleets.length, 1)
  assert.equal(getRes.fleets[0].title, 'Build M2')
  assert.deepEqual(getRes.stats, {
    fleetCount: 1,
    totalMembers: 2,
    runningMembers: 1,
    completedMembers: 1,
    errorMembers: 0,
  })

  // 2. Real upstream dsh-context@0.93.0 contract: GET -> 405, fallback to POST { sessionId, summary: true }
  const postBodies = []
  const postRes = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(init.body)
      postBodies.push(body)
      if (body.sessionId === 'root-a') {
        return Response.json({
          ok: true,
          value: {
            rootId: 'root-a',
            familySize: 2,
            members: [{ id: 'child-a1', label: 'Worker 1', phase: 'working' }],
          },
        })
      }
      return Response.json({ ok: true, value: { rootId: body.sessionId, familySize: 1, members: [] } })
    },
  })
  assert.equal(postRes.status, 'ready')
  assert.equal(postRes.fleets.length, 1)
  assert.equal(postRes.fleets[0].rootId, 'root-a')
  assert.equal(postRes.fleets[0].runningCount, 1)
  assert.equal(postBodies[0].sessionId, 'root-a', 'root sessions with child subagents must be queried first')
  assert.equal(postBodies[0].summary, true)
  assert.ok(postBodies.every((b) => b.sessionId !== 'blank-1' && b.sessionId !== 'child-a1'))

  // 3. Backend 503 unavailable -> graceful degraded status with zero fake data
  const unavail = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async () => new Response(null, { status: 503 }),
  })
  assert.equal(unavail.status, 'unavailable')
  assert.deepEqual(unavail.fleets, [])
  assert.equal(unavail.stats.fleetCount, 0)

  // 3b. Important #2 regressions: all-candidate POST 400 / 500 / 401 / 403 / ok:false / bad JSON MUST return unavailable (never fake empty ready)
  for (const statusCode of [400, 401, 403, 500]) {
    const failedAll = await fetchGlobalFleetOverview({
      sessions,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return new Response(null, { status: 405 })
        return new Response(null, { status: statusCode })
      },
    })
    assert.equal(failedAll.status, 'unavailable', `all POST ${statusCode} must return unavailable`)
    assert.deepEqual(failedAll.fleets, [])
    assert.equal(failedAll.errorMessage, `HTTP ${statusCode}`)
  }

  const failedLogical = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') return new Response(null, { status: 405 })
      return Response.json({ ok: false, error: 'gateway denied' })
    },
  })
  assert.equal(failedLogical.status, 'unavailable', 'all POST ok:false must return unavailable')

  const failedMalformed = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') return new Response(null, { status: 405 })
      return new Response('{bad-json', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(failedMalformed.status, 'unavailable', 'all POST invalid JSON must return unavailable')

  // Partial success + partial failure preserves successful fleets with status 'ready'
  const partialRes = await fetchGlobalFleetOverview({
    sessions,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') return new Response(null, { status: 405 })
      const body = JSON.parse(init.body)
      if (body.sessionId === 'root-a') {
        return Response.json({
          ok: true,
          value: {
            rootId: 'root-a',
            familySize: 2,
            members: [{ id: 'child-a1', name: 'Worker 1', phase: 'running' }],
          },
        })
      }
      return new Response(null, { status: 500 })
    },
  })
  assert.equal(partialRes.status, 'ready', 'partial POST success should preserve succeeded fleets')
  assert.equal(partialRes.fleets.length, 1)
  assert.equal(partialRes.fleets[0].rootId, 'root-a')

  // 3c. Important #4 regression: computeFleetSessionSignature reflects all candidate & display fields
  const { computeFleetSessionSignature } = await import('../src/client/index.ts')
  const baseSession = {
    id: 's-sig',
    title: 'Initial Title',
    parentId: null,
    subagent: null,
    blank: false,
    running: false,
    workspaceName: 'repo-a',
    workspacePath: '/work/repo-a',
    updatedAt: 1000,
    createdAt: 500,
  }
  const baseSig = computeFleetSessionSignature([baseSession])
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, blank: true }]), baseSig, 'blank change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, subagent: { id: 'sub' } }]), baseSig, 'subagent change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, title: 'Renamed Title' }]), baseSig, 'title change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, workspaceName: 'repo-b' }]), baseSig, 'workspaceName change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, workspacePath: '/work/repo-b' }]), baseSig, 'workspacePath change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, updatedAt: 2000 }]), baseSig, 'updatedAt change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, createdAt: 600 }]), baseSig, 'createdAt change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, parentId: 'root-1' }]), baseSig, 'parentId change must alter signature')
  assert.notEqual(computeFleetSessionSignature([{ ...baseSession, running: true }]), baseSig, 'running change must alter signature')

  // 4. Jump to session's fleet view preserves existing draft, switches panel to null, opens session, activates fleet view
  const memStorage = new Map([[`${CONVERSATION_STORE_KEY}.root-a`, JSON.stringify({ draft: 'keep draft', view: 'chat' })]])
  const events = []
  jumpToSessionFleetView('root-a', {
    storage: {
      getItem: (k) => memStorage.get(k) ?? null,
      setItem: (k, v) => memStorage.set(k, v),
    },
    layout: { selectPanel: (p) => events.push(['panel', p]) },
    uiWorkspace: { openSession: (s) => events.push(['open', s]) },
    uiConversation: { binding: (s) => ({ activate: (v) => events.push(['activate', s, v]) }) },
  })
  const stored = JSON.parse(memStorage.get(`${CONVERSATION_STORE_KEY}.root-a`))
  assert.equal(stored.draft, 'keep draft')
  assert.equal(stored.view, 'fleet')
  assert.deepEqual(events.slice(0, 3), [['panel', null], ['open', 'root-a'], ['activate', 'root-a', 'fleet']])
})

test('M2 Pillar C2 + D + v0.2.5-rc polish: 4-cap visiblePinnedIds, v2 dock collapse, WorkingAutoExpandTracker, showWorking hide, 待处理 copy, zero spin, and motion=off FLIP skip', async () => {
  const {
    COLLAPSE_STORAGE_KEY,
    DEFAULT_COLLAPSE_STATE,
    LEGACY_COLLAPSE_STORAGE_KEY,
    MAX_PINNED_PANELS,
    TASK_SIDEBAR_MESSAGES,
    WorkingAutoExpandTracker,
    computeVisiblePinnedIds,
    expandDockSection,
    getVisibleDockSections,
    loadCollapseState,
    toggleDockSection,
  } = await import('../src/client/index.ts')
  const { TASK_SIDEBAR_CSS } = await import('../src/client/styles.ts')
  const { prefersReducedMotion } = await import('../src/client/motion.ts')

  // 1. Pillar C2: 4-cap shared computeVisiblePinnedIds
  assert.equal(MAX_PINNED_PANELS, 4)
  const panels = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, i) => ({ id, order: i, label: id }))
  assert.deepEqual(computeVisiblePinnedIds(panels, []), ['p1', 'p2', 'p3', 'p4'])
  assert.deepEqual(computeVisiblePinnedIds(panels, ['p2']), ['p1', 'p3', 'p4', 'p5'])

  // 2. Copy disambiguation ("待处理" vs "进行中", "暂缓" never "已暂缓") & zero dsh-ts-spin animation in CSS
  assert.equal(TASK_SIDEBAR_MESSAGES.zh['section.active'], '待处理')
  assert.equal(TASK_SIDEBAR_MESSAGES.zh['section.working'], '进行中')
  assert.equal(TASK_SIDEBAR_MESSAGES.zh['section.snoozed'], '暂缓')
  assert.equal(TASK_SIDEBAR_CSS.includes('dsh-ts-spin'), false, 'must contain zero dsh-ts-spin keyframes or classes')
  assert.equal(TASK_SIDEBAR_CSS.includes('html[data-motion="off"]'), true)
  assert.equal(TASK_SIDEBAR_CSS.includes('max-height: 232px'), true)
  assert.equal(TASK_SIDEBAR_CSS.includes('min-height: 30px'), true)

  // 3. Pillar D v2 collapse migration & default all-3-collapsed & mutual exclusion + showWorking filter
  assert.deepEqual(DEFAULT_COLLAPSE_STATE.sections, { working: true, snoozed: true, settled: true })
  assert.deepEqual(getVisibleDockSections(true), ['working', 'snoozed', 'settled'])
  assert.deepEqual(getVisibleDockSections(false), ['snoozed', 'settled'])
  const legacyStoreMap = new Map([
    [
      LEGACY_COLLAPSE_STORAGE_KEY,
      JSON.stringify({
        workspaces: { 'ws-1': true },
        sections: { working: false, snoozed: false, settled: true },
      }),
    ],
  ])
  const migrated = loadCollapseState({
    getItem: (k) => legacyStoreMap.get(k) ?? null,
    setItem: (k, v) => legacyStoreMap.set(k, v),
  })
  assert.deepEqual(migrated.workspaces, { 'ws-1': true }, 'must preserve workspace collapse states on v1->v2 migration')
  assert.deepEqual(migrated.sections, { working: true, snoozed: true, settled: true }, 'must reset all 3 dock rows to collapsed')

  // Mutual exclusion toggling & expandDockSection
  let st = toggleDockSection(migrated, 'working')
  assert.deepEqual(st.sections, { working: false, snoozed: true, settled: true })
  st = toggleDockSection(st, 'snoozed')
  assert.deepEqual(st.sections, { working: true, snoozed: false, settled: true })
  const expandedWork = expandDockSection(st, 'working')
  assert.deepEqual(expandedWork.sections, { working: false, snoozed: true, settled: true })
  st = toggleDockSection(st, 'snoozed')
  assert.deepEqual(st.sections, { working: true, snoozed: true, settled: true })

  // Corrupted v2 storage with 2 expanded sections normalizes strictly to at most 1
  const v2Map = new Map([
    [COLLAPSE_STORAGE_KEY, JSON.stringify({ workspaces: {}, sections: { working: false, snoozed: false, settled: false } })],
  ])
  const loadedV2 = loadCollapseState({ getItem: (k) => v2Map.get(k) ?? null, setItem: () => {} })
  const expandedCount = Object.values(loadedV2.sections).filter((c) => c === false).length
  assert.equal(expandedCount, 1)

  // 4. WorkingAutoExpandTracker: auto-expands working dock once when selected session enters/becomes working, respects manual collapse
  const tracker = new WorkingAutoExpandTracker()
  // Frame 1: s1 is selected & idle; s2 is working -> do NOT auto-expand
  assert.equal(tracker.shouldAutoExpand(new Set(['s2']), 's1'), false)
  // Frame 2: user sends message on s1 -> s1 enters working while selected -> auto-expand!
  assert.equal(tracker.shouldAutoExpand(new Set(['s1', 's2']), 's1'), true)
  // Frame 3: stays working & selected (user may manually collapse) -> do NOT force re-expand!
  assert.equal(tracker.shouldAutoExpand(new Set(['s1', 's2']), 's1'), false)
  // Frame 4: user switches selection to s2 (already in working) -> auto-expand!
  assert.equal(tracker.shouldAutoExpand(new Set(['s1', 's2']), 's2'), true)
  // Frame 5: s2 finishes (leaves working), then restarts running while selected -> auto-expand again!
  assert.equal(tracker.shouldAutoExpand(new Set(['s1']), 's2'), false)
  assert.equal(tracker.shouldAutoExpand(new Set(['s1', 's2']), 's2'), true)

  // 5. motion=off disables FLIP via prefersReducedMotion() (SSR safe when document undefined)
  const prevDoc = globalThis.document
  try {
    globalThis.document = { documentElement: { dataset: { motion: 'off' } } }
    assert.equal(prefersReducedMotion(), true)
    globalThis.document = { documentElement: { dataset: { motion: 'standard' } } }
    assert.equal(prefersReducedMotion(), false)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('Host GET /api/dsh-sora/search/conversations: fail-closed auth, strict query validation, multi-word JSONL+zstd full-text search, tool-output exclusion, and symlink rejection', async () => {
  const { mkdir, symlink, writeFile } = await import('node:fs/promises')
  const { zstdCompressSync } = await import('node:zlib')
  const {
    API_SEARCH_CONVERSATIONS_PATH,
    apply: applyHost,
    createConversationSearchHandler,
    enforceTaskSidebarOwnerAdmission,
    parseConversationSearchQuery,
  } = await import('../src/index.ts')

  // 1. Query validation unit checks
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=a').ok, false)
  assert.equal(parseConversationSearchQuery(`/api/dsh-sora/search/conversations?q=${'x'.repeat(129)}`).ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=ab%00cd').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=ab%0Acd').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=foo&q=bar').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=foo&limit=5&limit=10').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=foo&limit=0').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=foo&limit=51').ok, false)
  assert.equal(parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=foo&limit=abc').ok, false)
  const validQ = parseConversationSearchQuery('/api/dsh-sora/search/conversations?q=%20Deploy%20Cluster%20&limit=10')
  assert.equal(validQ.ok, true)
  assert.deepEqual(validQ.value, { query: 'Deploy Cluster', tokens: ['deploy', 'cluster'], limit: 10 })

  // 2. Host apply() registers both exact routes
  const registeredPaths = []
  const dir = await mkdtemp(join(tmpdir(), 'dsh-conv-search-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-conv-outside-'))
  let server = null
  try {
    applyHost(
      {
        webServer: {
          register(spec) {
            registeredPaths.push({ kind: spec.kind, path: spec.path })
            return () => {}
          },
        },
        connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      },
      { dshHome: dir },
    )
    assert.ok(registeredPaths.some((r) => r.kind === 'exact' && r.path === API_SEARCH_CONVERSATIONS_PATH))

    // Seed real 3-tier DSH v4 sessions: one plain .jsonl + one concatenated-frame .jsonl.zstd + symlinks outside $DSH_HOME
    const s1Dir = join(dir, 'sessions', '--repo-alpha--', 'sess-plain-1')
    const s2Dir = join(dir, 'sessions', '--repo-beta--', 'sess-zstd-2')
    await mkdir(s1Dir, { recursive: true })
    await mkdir(s2Dir, { recursive: true })

    const plainLines = [
      JSON.stringify({ type: 'session', version: 4, id: 'sess-plain-1', cwd: '/repo/alpha', createdAt: 1_700_000_000_000 }),
      JSON.stringify({ type: 'session/title', seq: 1, time: 1_700_000_001_000, data: { title: 'Cluster Rollout Plan' } }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1_700_000_002_000,
        data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Please verify Kubernetes rollout canary health checks' }] },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 3,
        time: 1_700_000_003_000,
        data: { message: { role: 'tool', content: [{ type: 'text', text: 'RAW_TOOL_SECRET_MARKER_XYZ999' }] } },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 4,
        time: 1_700_000_004_000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Canary rollout verified with token Bearer SuperSecretTokenValue123456 and regex literal (a+)+$' },
              { type: 'tool-call', id: 'tc1', name: 'shell', arguments: '{"cmd":"ONLY_IN_TOOL_CALL_ARGS"}' },
            ],
          },
        },
      }),
    ].join('\n') + '\n'
    await writeFile(join(s1Dir, 'session.v4.jsonl'), plainLines, 'utf8')

    // Concatenated 2-frame Zstandard session log (real upstream append container!)
    const f1 = zstdCompressSync(
      Buffer.from(
        JSON.stringify({ type: 'session', version: 4, id: 'sess-zstd-2', cwd: '/repo/beta', createdAt: 1_700_000_010_000 }) + '\n'
        + JSON.stringify({ type: 'session/title', seq: 1, time: 1_700_000_011_000, data: { title: 'Zstd History Check' } }) + '\n',
        'utf8',
      ),
    )
    const f2 = zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1_700_000_012_000,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Compressed zstd frame contains Kubernetes rollout metrics.' }] } },
        }) + '\n',
        'utf8',
      ),
    )
    await writeFile(join(s2Dir, 'session.v4.jsonl.zstd'), Buffer.concat([f1, f2]))

    // Symlink escape attempts (both symlinked file and symlinked project dir) -> MUST be rejected!
    const secretFile = join(outsideDir, 'outside.jsonl')
    await writeFile(
      secretFile,
      JSON.stringify({
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'SYMLINK_ESCAPE_MARKER_SHOULD_NEVER_MATCH' }] },
      }) + '\n',
      'utf8',
    )
    await symlink(secretFile, join(s1Dir, 'escaped-link.jsonl'))
    await symlink(outsideDir, join(dir, 'sessions', '--escaped-project--'))

    let currentConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const handler = createConversationSearchHandler(
      dir,
      (req) => enforceTaskSidebarOwnerAdmission(currentConn, req),
    )
    server = http.createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}${API_SEARCH_CONVERSATIONS_PATH}`

    // Fail-closed admission checks
    currentConn = undefined
    assert.equal((await fetch(`${base}?q=kubernetes`)).status, 503)
    currentConn = { admit: () => { throw new Error('boom') } }
    assert.equal((await fetch(`${base}?q=kubernetes`)).status, 503)
    currentConn = { admit: () => ({ rejection: 401 }) }
    assert.equal((await fetch(`${base}?q=kubernetes`)).status, 401)
    currentConn = { admit: () => ({ rejection: 403 }) }
    assert.equal((await fetch(`${base}?q=kubernetes`)).status, 403)
    currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
    assert.equal((await fetch(`${base}?q=kubernetes`)).status, 403)

    // Restore owner
    currentConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }

    // Method checks -> strictly GET only
    const postRes = await fetch(`${base}?q=kubernetes`, { method: 'POST' })
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get('allow'), 'GET')
    const headRes = await fetch(`${base}?q=kubernetes`, { method: 'HEAD' })
    assert.equal(headRes.status, 405)

    // Bad query params -> 400
    assert.equal((await fetch(`${base}?q=a`)).status, 400)
    assert.equal((await fetch(`${base}?q=foo&q=bar`)).status, 400)
    assert.equal((await fetch(`${base}?q=kubernetes&limit=99`)).status, 400)

    // Valid multi-word search across both plain .jsonl and concatenated-frame .jsonl.zstd
    const okRes = await fetch(`${base}?q=${encodeURIComponent('KUBERNETES rollout')}&limit=10`)
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers.get('cache-control'), 'no-store')
    const body = await okRes.json()
    assert.equal(body.query, 'KUBERNETES rollout')
    assert.equal(body.items.length, 2)
    assert.deepEqual(body.items.map((it) => it.sessionId).sort(), ['sess-plain-1', 'sess-zstd-2'])
    const zstdHit = body.items.find((it) => it.sessionId === 'sess-zstd-2')
    assert.equal(zstdHit.title, 'Zstd History Check')
    assert.equal(zstdHit.role, 'assistant')
    assert.ok(zstdHit.snippet.includes('Kubernetes rollout'))

    // Redaction + literal regex metacharacter matching (0 ReDoS)
    const metaRes = await fetch(`${base}?q=${encodeURIComponent('(a+)+$')}`)
    assert.equal(metaRes.status, 200)
    const metaBody = await metaRes.json()
    assert.equal(metaBody.items.length, 1)
    assert.equal(metaBody.items[0].sessionId, 'sess-plain-1')
    assert.ok(metaBody.items[0].snippet.includes('Bearer [REDACTED]'))
    assert.equal(metaBody.items[0].snippet.includes('SuperSecretTokenValue123456'), false)

    // Tool outputs & tool calls strictly excluded
    const toolRes = await fetch(`${base}?q=RAW_TOOL_SECRET_MARKER_XYZ999`)
    assert.equal(toolRes.status, 200)
    assert.equal((await toolRes.json()).items.length, 0)
    const callArgsRes = await fetch(`${base}?q=ONLY_IN_TOOL_CALL_ARGS`)
    assert.equal(callArgsRes.status, 200)
    assert.equal((await callArgsRes.json()).items.length, 0)

    // Symlink escape files & directories strictly skipped
    const symRes = await fetch(`${base}?q=SYMLINK_ESCAPE_MARKER`)
    assert.equal(symRes.status, 200)
    assert.equal((await symRes.json()).items.length, 0)
  } finally {
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  }
})

test('Command Search pure helpers: multi-token AND matching, highlight spans, preview view-all, and openSettingsSection', async () => {
  const {
    buildCommandSearchModel,
    findHighlightSpans,
    matchesAllTokens,
    openSettingsSection,
    tokenizeSearchQuery,
  } = await import('../src/client/index.ts')

  assert.deepEqual(tokenizeSearchQuery('  Alpha   beta alpha  '), ['alpha', 'beta'])
  assert.equal(matchesAllTokens('Alpha Feature Beta', ['alpha', 'beta']), true)
  assert.equal(matchesAllTokens('Alpha Feature Only', ['alpha', 'beta']), false)
  assert.deepEqual(findHighlightSpans('Alpha beta (a+)+$', ['alpha', '(a+)+$']), [
    { start: 0, end: 5 },
    { start: 11, end: 17 },
  ])

  const sessions = Array.from({ length: 7 }, (_, i) => ({
    id: `s-${i}`,
    title: `Alpha Task ${i}`,
    workspaceId: 'ws-1',
    workspaceTitle: 'dsh-sora',
    workspacePath: '/repo/dsh-sora',
    cwd: '/repo/dsh-sora',
    projectKey: 'ws-1',
    archived: false,
    pinned: false,
    running: i === 0,
    pendingInteraction: null,
    hasError: false,
    errorSummary: null,
    completionUnread: false,
    lastActivityAt: 1000 + i * 100,
    blank: false,
    selected: false,
  }))
  const workspaces = [{ workspaceId: 'ws-1', path: '/repo/dsh-sora', title: 'dsh-sora', sessionIds: sessions.map((s) => s.id) }]
  const actions = [{ id: 'a1', label: 'Open About', description: 'Show version', keywords: 'about', run: () => {} }]

  // Empty query shows top 6 recent sessions + quick actions
  const emptyModel = buildCommandSearchModel({
    query: '',
    scope: 'all',
    sessions,
    sectionBySessionId: new Map(),
    workspaces,
    actions,
    messageHits: [],
  })
  assert.equal(emptyModel.hasQuery, false)
  assert.equal(emptyModel.counts.sessions, 6)
  assert.equal(emptyModel.groups[0].id, 'recent')
  assert.equal(emptyModel.groups[0].items.length, 6)

  // Non-empty query in `all` caps group at 4 + adds `view-all` row; switching to `sessions` shows all 7
  const allModel = buildCommandSearchModel({
    query: 'alpha task',
    scope: 'all',
    sessions,
    sectionBySessionId: new Map(),
    workspaces,
    actions,
    messageHits: [],
  })
  assert.equal(allModel.counts.sessions, 7)
  assert.equal(allModel.groups[0].items.length, 5)
  assert.equal(allModel.groups[0].items[4].kind, 'view-all')
  assert.equal(allModel.groups[0].items[4].totalCount, 7)

  const sessionsOnly = buildCommandSearchModel({
    query: 'alpha task',
    scope: 'sessions',
    sessions,
    sectionBySessionId: new Map(),
    workspaces,
    actions,
    messageHits: [],
  })
  assert.equal(sessionsOnly.groups[0].items.length, 7)

  // openSettingsSection calls sidebar.settings singleton store actions.openSection
  const openedSections = []
  const opened = openSettingsSection(
    {
      slots: {
        inject: () => {},
        register: () => {},
        entriesOfSlot: (k) =>
          k === 'sidebar.settings'
            ? [{ options: { store: { create: () => ({ actions: { openSection: (id) => openedSections.push(id) } }) } } }]
            : [],
      },
    },
    'dsh-sora-about',
  )
  assert.equal(opened, true)
  assert.deepEqual(openedSections, ['dsh-sora-about'])
})

test('v0.3.3: SidebarGitHeadsClient enforces strict Window.fetch binding, CSRF + batch resolve-heads, 403 retry, and silent 404/network degradation', async () => {
  const {
    createSidebarGitHeadsClient,
    GIT_WORKBENCH_CSRF_HEADER,
    GIT_WORKBENCH_CUSTOM_HEADER,
  } = await import('../src/client/git-heads-client.ts')

  const calls = []
  let failOnceWith403 = true
  const strictFetch = function strictWindowFetch(input, init) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
    }
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = init?.headers ?? {}
    calls.push({ url, method, headers, body: init?.body ? JSON.parse(String(init.body)) : null })
    assert.equal(headers[GIT_WORKBENCH_CUSTOM_HEADER], '1')

    if (url.endsWith('/csrf')) {
      const token = failOnceWith403 ? 'stale-tok-1' : 'fresh-tok-2'
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, csrfToken: token }), {
          status: 200,
          headers: { [GIT_WORKBENCH_CSRF_HEADER]: token },
        }),
      )
    }
    if (url.endsWith('/resolve-heads')) {
      if (failOnceWith403 && headers[GIT_WORKBENCH_CSRF_HEADER] === 'stale-tok-1') {
        failOnceWith403 = false
        return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'invalid_csrf_token' }), { status: 403 }))
      }
      assert.equal(headers[GIT_WORKBENCH_CSRF_HEADER], 'fresh-tok-2')
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            heads: {
              '/repo/.agents/worktrees/wt-run': {
                isGitRepo: true,
                cwd: '/repo/.agents/worktrees/wt-run',
                currentBranch: 'feat/wt-run',
                isWorktree: true,
                conflictKind: 'none',
                partial: true,
              },
              '/repo': {
                isGitRepo: true,
                cwd: '/repo',
                currentBranch: 'main',
                isWorktree: false,
                conflictKind: 'none',
                partial: true,
              },
            },
          }),
          { status: 200 },
        ),
      )
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: false }), { status: 404 }))
  }

  const client = createSidebarGitHeadsClient({ fetchImpl: strictFetch })
  let notifyCount = 0
  client.subscribe(() => { notifyCount += 1 })

  const snap = await client.resolveCwds([
    '/repo/.agents/worktrees/wt-run',
    '/repo',
    '/repo', // duplicate
    '/non-git',
  ])
  assert.equal(snap['/repo/.agents/worktrees/wt-run']?.isWorktree, true)
  assert.equal(snap['/repo/.agents/worktrees/wt-run']?.currentBranch, 'feat/wt-run')
  assert.equal(snap['/repo']?.isWorktree, false)
  assert.equal(snap['/repo']?.currentBranch, 'main')
  assert.equal(snap['/non-git'], undefined)
  assert.equal(notifyCount, 1)
  assert.equal(calls.filter((c) => c.url.endsWith('/resolve-heads')).length, 2, 'must retry once on 403 stale CSRF')

  // Subsequent call within TTL hits cache with 0 extra HTTP requests
  const prevCallCount = calls.length
  await client.resolveCwds(['/repo', '/repo/.agents/worktrees/wt-run'])
  assert.equal(calls.length, prevCallCount)

  // Silent degradation on 404 & network errors (0 throws, 0 console errors)
  const errLogs = []
  const origConsoleError = console.error
  console.error = (...args) => errLogs.push(args)
  try {
    const client404 = createSidebarGitHeadsClient({
      fetchImpl: () => Promise.resolve(new Response('not found', { status: 404 })),
    })
    assert.deepEqual(await client404.resolveCwds(['/repo']), {})

    const clientNetErr = createSidebarGitHeadsClient({
      fetchImpl: () => Promise.reject(new Error('network down')),
    })
    assert.deepEqual(await clientNetErr.resolveCwds(['/repo']), {})
    assert.equal(errLogs.length, 0, 'unavailable git-workbench endpoint must degrade silently with 0 console.error')
  } finally {
    console.error = origConsoleError
  }
})

test('v0.3.3: TaskSidebar renders 工作树 micro-badge & branch tag for Working/main sessions, compact 256px CSS guardrails, and SessionHoverCard cwd priority + branch/env row', async () => {
  const {
    apply: applyClient,
    createDefaultState,
    SessionHoverCard,
  } = await import('../src/client/index.ts')
  const { TASK_SIDEBAR_CSS } = await import('../src/client/styles.ts')

  // 1. Verify compact 256px CSS guardrails & zero backdrop-filter
  assert.equal(TASK_SIDEBAR_CSS.includes('backdrop-filter'), false)
  assert.match(TASK_SIDEBAR_CSS, /\.dsh-ts-wt-badge\s*\{[^}]*white-space:\s*nowrap/)
  assert.match(TASK_SIDEBAR_CSS, /\.dsh-ts-branch-tag\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/s)

  // 2. Verify SessionHoverCard prioritizes session.cwd over session.workspacePath AND renders branch/env row
  const miniReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  }
  const prevReact = globalThis.__DSH_TEST_REACT__
  const prevReactDom = globalThis.__DSH_TEST_REACT_DOM__
  globalThis.__DSH_TEST_REACT__ = miniReact
  delete globalThis.__DSH_TEST_REACT_DOM__

  try {
    const wtHoverTree = SessionHoverCard({
      session: {
        id: 'sess-wt',
        title: 'Refactor auth in worktree',
        workspaceId: 'ws-1',
        workspaceTitle: 'dsh-sora',
        workspacePath: '/repo/dsh-sora',
        cwd: '/repo/dsh-sora/.agents/worktrees/feat-auth',
        projectKey: 'ws-1',
        archived: false,
        pinned: false,
        running: true,
        pendingInteraction: null,
        hasError: false,
        errorSummary: null,
        completionUnread: false,
        lastActivityAt: Date.now(),
        blank: false,
        selected: false,
      },
      meta: undefined,
      statusLabel: '运行中',
      anchor: { left: 0, right: 256, top: 80, bottom: 120 },
      locale: 'zh',
      gitHead: {
        isGitRepo: true,
        cwd: '/repo/dsh-sora/.agents/worktrees/feat-auth',
        currentBranch: 'feat/auth',
        isWorktree: true,
        conflictKind: 'none',
        partial: true,
      },
    })
    const wtHoverJson = JSON.stringify(wtHoverTree)
    assert.ok(wtHoverJson.includes('/repo/dsh-sora/.agents/worktrees/feat-auth'), 'Hover card MUST prioritize session.cwd over workspacePath')
    assert.equal(wtHoverJson.includes('"/repo/dsh-sora"'), false, 'Hover card MUST NOT display main workspacePath when worktree session.cwd exists')
    assert.ok(wtHoverJson.includes('分支 / 环境'), 'Hover card MUST render 分支 / 环境 row')
    assert.ok(wtHoverJson.includes('隔离工作树 · feat/auth'), 'Hover card MUST distinguish worktree branch')

    const localHoverTree = SessionHoverCard({
      session: {
        id: 'sess-local',
        title: 'Main branch task',
        workspaceId: 'ws-1',
        workspaceTitle: 'dsh-sora',
        workspacePath: '/repo/dsh-sora',
        cwd: null,
        projectKey: 'ws-1',
        archived: false,
        pinned: false,
        running: false,
        pendingInteraction: null,
        hasError: false,
        errorSummary: null,
        completionUnread: false,
        lastActivityAt: Date.now(),
        blank: false,
        selected: false,
      },
      meta: undefined,
      statusLabel: '空闲',
      anchor: { left: 0, right: 256, top: 80, bottom: 120 },
      locale: 'zh',
      gitHead: {
        isGitRepo: true,
        cwd: '/repo/dsh-sora',
        currentBranch: 'main',
        isWorktree: false,
        conflictKind: 'none',
        partial: true,
      },
    })
    const localHoverJson = JSON.stringify(localHoverTree)
    assert.ok(localHoverJson.includes('"/repo/dsh-sora"'), 'Hover card falls back to workspacePath when session.cwd is null')
    assert.ok(localHoverJson.includes('本地目录 · main'), 'Hover card MUST display 本地目录 · branch for main repo')
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
    if (prevReactDom !== undefined) globalThis.__DSH_TEST_REACT_DOM__ = prevReactDom
  }

  // 3. Full TaskSidebarBrowser render: Working dock + Active list fetch batch resolve-heads & render 工作树 + branch tags
  const findNodes = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const item of node) findNodes(item, pred, out)
      return out
    }
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) {
      for (const c of node.children) findNodes(c, pred, out)
    }
    return out
  }

  const states = []
  const refs = []
  const effects = []
  let si = 0; let ri = 0; let ei = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (init) => {
      const idx = si++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      return [states[idx], (n) => { states[idx] = typeof n === 'function' ? n(states[idx]) : n }]
    },
    useEffect: (fn, deps) => {
      const idx = ei++
      const prev = effects[idx]
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const idx = ri++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
  }

  const origFetch = globalThis.fetch
  const origTestReact = globalThis.__DSH_TEST_REACT__
  let resolveBatchCalls = 0
  globalThis.fetch = function sidebarTestFetch(input, init) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
    }
    const url = String(input)
    if (url.includes('/api/dsh-sora/task-sidebar/state')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ...createDefaultState('status'),
            revision: 1,
          }),
          { status: 200 },
        ),
      )
    }
    if (url.includes('/api/dsh-sora/git-workbench/csrf')) {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, csrfToken: 'ts-csrf-1' }), { status: 200 }))
    }
    if (url.includes('/api/dsh-sora/git-workbench/resolve-heads')) {
      resolveBatchCalls += 1
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            heads: {
              '/repo/.agents/worktrees/feat-wt-run': {
                isGitRepo: true,
                cwd: '/repo/.agents/worktrees/feat-wt-run',
                currentBranch: 'feat/wt-run',
                isWorktree: true,
                conflictKind: 'none',
                partial: true,
              },
              '/repo': {
                isGitRepo: true,
                cwd: '/repo',
                currentBranch: 'main',
                isWorktree: false,
                conflictKind: 'none',
                partial: true,
              },
            },
          }),
          { status: 200 },
        ),
      )
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  }

  let registeredSidebar = null
  try {
    globalThis.__DSH_TEST_REACT__ = react
    applyClient({
      locale: { current: 'zh', register: () => () => {} },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (spec, comp) => {
          if (spec.name === 'sidebar.workspaces') registeredSidebar = comp
          return () => {}
        },
        entriesOfSlot: () => [],
      },
    })
    assert.ok(registeredSidebar)

    const now = Date.now()
    const slotProps = {
      wide: true,
      useSessions: (sel) =>
        sel({
          ids: ['sess-active-main', 'sess-working-wt'],
          byId: {
            'sess-active-main': {
              id: 'sess-active-main',
              title: 'Local main task',
              cwd: '/repo',
              running: false,
              updatedAt: now - 5_000,
            },
            'sess-working-wt': {
              id: 'sess-working-wt',
              title: 'Worktree running task',
              cwd: '/repo/.agents/worktrees/feat-wt-run',
              running: true,
              updatedAt: now - 1_000,
            },
          },
        }),
      useSessionStatus: (sel) =>
        sel(
          new Map([
            ['sess-active-main', { running: false, completionUnread: true }],
            ['sess-working-wt', { running: true }],
          ]),
        ),
      useWorkspaces: (sel) =>
        sel({
          items: [
            {
              workspaceId: 'ws-repo',
              path: '/repo',
              title: 'dsh-sora',
              sessionIds: ['sess-active-main', 'sess-working-wt'],
            },
          ],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        }),
      usePanelInfo: (sel) => sel({ activePanelId: null }),
    }

    const renderOnce = () => {
      si = 0; ri = 0; ei = 0
      const tree = registeredSidebar(slotProps)
      for (const eff of effects) {
        if (eff?.pending) {
          eff.pending = false
          if (typeof eff.cleanup === 'function') eff.cleanup()
          eff.cleanup = eff.fn()
        }
      }
      return tree
    }

    renderOnce()
    await new Promise((r) => setTimeout(r, 25))
    const tree1 = renderOnce()

    // Expand bottom Working dock section so Working row renders
    const workingTrigger = findNodes(tree1, (n) => n.props?.['data-dock-trigger'] === 'working')[0]
    assert.ok(workingTrigger, 'expected bottom dock working trigger')
    workingTrigger.props.onClick()
    const tree2 = renderOnce()
    assert.ok(resolveBatchCalls >= 1, 'TaskSidebar MUST batch-call POST /resolve-heads')

    const rows = findNodes(tree2, (n) => n.props?.['data-row-session-id'])
    const mainRow = rows.find((r) => r.props['data-row-session-id'] === 'sess-active-main')
    const workingRow = rows.find((r) => r.props['data-row-session-id'] === 'sess-working-wt')
    assert.ok(mainRow, 'active local session row must render')
    assert.ok(workingRow, 'working worktree session row must render in 进行中 dock')

    const mainGitMeta = findNodes(mainRow, (n) => n.props?.['data-dsh-ts-git-meta'] === 'true')
    assert.equal(mainGitMeta.length, 1)
    assert.equal(mainGitMeta[0].props['data-worktree'], 'false')
    assert.ok(JSON.stringify(mainGitMeta[0]).includes('"main"'))
    assert.equal(findNodes(mainRow, (n) => n.props?.['data-dsh-ts-wt-badge'] === 'true').length, 0)

    const wtGitMeta = findNodes(workingRow, (n) => n.props?.['data-dsh-ts-git-meta'] === 'true')
    assert.equal(wtGitMeta.length, 1)
    assert.equal(wtGitMeta[0].props['data-worktree'], 'true')
    assert.ok(String(wtGitMeta[0].props.title).includes('隔离工作树 · feat/wt-run · /repo/.agents/worktrees/feat-wt-run'))
    assert.equal(findNodes(workingRow, (n) => n.props?.['data-dsh-ts-wt-badge'] === 'true').length, 1)
    assert.ok(JSON.stringify(wtGitMeta[0]).includes('工作树'))
    assert.ok(JSON.stringify(wtGitMeta[0]).includes('feat/wt-run'))
  } finally {
    for (const eff of effects) if (typeof eff?.cleanup === 'function') eff.cleanup()
    globalThis.fetch = origFetch
    if (origTestReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = origTestReact
  }
})

/**
 * Comprehensive deterministic unit & Host-runtime tests for all 6 Mode A
 * workspace enhancements:
 * 1. Mode A default sorting (recent session activity descending) + multi-dim sort
 * 2. Pinned workspaces & `pinDefaultWorkspaceTop` priority tiers + authoritative `defaultWorkspaceId`
 * 3. State store backward compatibility & strict validation for new prefs fields
 * 4. Additional Folders Host HTTP API (fail-closed Owner auth, 405/415/413, strict
 *    path validation rejecting roots/symlinks/files/relative/device-ns/primary-root,
 *    20-dir cap, atomic 0600 JSON persistence, stale-dir DELETE)
 * 5. Live Host runtime (`sandboxPolicy.registerWritableRoot`, `session/created`,
 *    `session/disposed`, hot add/remove, M4 `sessionGrants.invalidate` linkage on
 *    real `SessionGrantEngine`, full-mode `systemPrompt.context`)
 * 6. Real patched `dsh-auto-approve` behavioral test recognizing `additionalWritableRoots`
 *    while still blocking unauthorized external writes!
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  ADDITIONAL_DIRS_FILENAME,
  ADDITIONAL_DIRS_PROMPT_CONTEXT_NAME,
  API_STATE_PATH,
  API_WORKSPACE_ADDITIONAL_DIRS_PATH,
  MAX_ADDITIONAL_DIRS_BODY_BYTES,
  MAX_ADDITIONAL_DIRS_PER_WORKSPACE,
  STATE_FILENAME,
  TaskSidebarStateStore,
  WorkspaceAdditionalDirsRuntime,
  WorkspaceAdditionalDirsStore,
  apply as applyHost,
  createDefaultPrefs,
  isDefaultWorkspace,
  isDefaultWorkspacePath,
  normalizeWorkspaceSortBy,
  resolveDefaultWorkspaceId,
  sortWorkspacesForModeA,
  validateRawAdditionalDirPath,
  validateStatePatch,
} from '../src/index.ts'
import { extractSessionActivityAtMs } from '../src/client/index.ts'
import { SessionGrantEngine } from '../../session-grants/src/core/state.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const NPM_CACHE = join(homedir(), '.cache', 'dsh-sora', 'npm', '_cacache')

// ============================================================================
// 1. Default sorting (recent activity desc), pinned workspaces & pinDefaultWorkspaceTop
// ============================================================================

test('Mode A workspace sorting defaults to none (completion time desc), supports direction flip, legacy recent mapping, and honors pinDefaultWorkspaceTop + pinned tiers', () => {
  const defaults = createDefaultPrefs('workspace')
  assert.equal(defaults.workspaceSortBy, 'none')
  assert.equal(defaults.workspaceSortDirection, 'desc')
  assert.equal(defaults.pinDefaultWorkspaceTop, true)
  assert.deepEqual(defaults.pinnedWorkspaceIds, [])
  assert.equal(normalizeWorkspaceSortBy('recent'), 'none')
  assert.equal(normalizeWorkspaceSortBy('none'), 'none')
  assert.equal(normalizeWorkspaceSortBy('unknown', 'none'), 'none')

  // Session completion/activity timestamp extraction supports numeric, ISO string,
  // completedAt, lastActivityAt, projectionValues.sessionListMetadata.lastPromptAt,
  // and live realtime completion timestamps.
  assert.equal(
    extractSessionActivityAtMs({ id: 's1', updatedAt: 1000, completedAt: 2500 }),
    2500,
  )
  assert.equal(
    extractSessionActivityAtMs({ id: 's2', updatedAt: '2026-06-01T00:00:10.000Z' }),
    Date.parse('2026-06-01T00:00:10.000Z'),
  )
  assert.equal(
    extractSessionActivityAtMs(
      { id: 's3', updatedAt: 1000, projectionValues: { sessionListMetadata: { lastPromptAt: 1500 } } },
      3000,
    ),
    3000,
  )

  const sample = [
    {
      workspaceId: 'ws-alpha',
      title: 'Alpha',
      path: '/work/alpha',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      latestSessionActivityAt: 1_000,
      earliestSessionActivityAt: 1_000,
      manualIndex: 0,
    },
    {
      workspaceId: 'ws-default',
      title: 'Default Workspace',
      path: '/Users/demo/Documents/deepseek-harness/default-workspace',
      createdAt: '2025-12-01T00:00:00.000Z',
      updatedAt: '2025-12-01T00:00:00.000Z',
      latestSessionActivityAt: 2_000,
      earliestSessionActivityAt: 2_000,
      manualIndex: 1,
    },
    {
      workspaceId: 'ws-zeta',
      title: 'Zeta 10',
      path: '/work/zeta',
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
      latestSessionActivityAt: 9_000,
      earliestSessionActivityAt: 4_000,
      manualIndex: 2,
    },
    {
      workspaceId: 'ws-empty',
      title: 'Zeta 2',
      path: '/work/empty',
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-05T00:00:00.000Z',
      latestSessionActivityAt: null, // falls back to updatedAt (2026-02-05 > epoch ms 9000!)
      earliestSessionActivityAt: null,
      manualIndex: 3,
    },
  ]

  // With realistic epoch timestamps so session activity compares directly with ISO updatedAt
  const base = Date.parse('2026-06-01T00:00:00.000Z')
  const realistic = [
    { ...sample[0], latestSessionActivityAt: base + 10_000, earliestSessionActivityAt: base + 10_000 },
    { ...sample[1], latestSessionActivityAt: base + 20_000, earliestSessionActivityAt: base + 20_000 },
    { ...sample[2], latestSessionActivityAt: base + 90_000, earliestSessionActivityAt: base + 5_000 },
    { ...sample[3], latestSessionActivityAt: null, updatedAt: '2026-05-01T00:00:00.000Z' },
  ]

  // Default: pinDefaultWorkspaceTop=true, sortBy='none', desc -> Default first, then Zeta 10 (90s), Alpha (10s), Zeta 2 (May 1 fallback)
  const defaultOrder = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'none',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(defaultOrder, ['ws-default', 'ws-zeta', 'ws-alpha', 'ws-empty'])

  // Reversing 'none' to 'asc' strictly reverses the non-default projects!
  const defaultOrderAsc = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'none',
    sortDirection: 'asc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(defaultOrderAsc, ['ws-default', 'ws-empty', 'ws-alpha', 'ws-zeta'])

  // Legacy 'recent' value maps identically to 'none'
  const legacyRecentOrder = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: /** @type {any} */ ('recent'),
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(legacyRecentOrder, defaultOrder)

  // Pinned workspaces stay below Default (when pinDefaultWorkspaceTop=true) and above regular workspaces,
  // and sort internally by active sort rule!
  const withPinned = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: ['ws-empty', 'ws-alpha'],
    sortBy: 'none',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(withPinned, ['ws-default', 'ws-alpha', 'ws-empty', 'ws-zeta'])

  // pinDefaultWorkspaceTop=false -> Default falls into natural completion-time desc order (below pinned)
  const unpinnedDefault = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: false,
    pinnedWorkspaceIds: ['ws-empty'],
    sortBy: 'none',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(unpinnedDefault, ['ws-empty', 'ws-zeta', 'ws-default', 'ws-alpha'])

  // pinDefaultWorkspaceTop=false AND default manually pinned -> Default joins pinned tier!
  const manualPinnedDefault = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: false,
    pinnedWorkspaceIds: ['ws-default', 'ws-empty'],
    sortBy: 'none',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(manualPinnedDefault, ['ws-default', 'ws-empty', 'ws-zeta', 'ws-alpha'])

  // Identical timestamps still reverse cleanly on asc vs desc via directional tie-breaking
  const tiedWorkspaces = [
    { workspaceId: 'w-a', title: 'Alpha', path: '/p/a', latestSessionActivityAt: null, earliestSessionActivityAt: null, manualIndex: 0 },
    { workspaceId: 'w-b', title: 'Beta', path: '/p/b', latestSessionActivityAt: null, earliestSessionActivityAt: null, manualIndex: 1 },
    { workspaceId: 'w-c', title: 'Gamma', path: '/p/c', latestSessionActivityAt: null, earliestSessionActivityAt: null, manualIndex: 2 },
  ]
  assert.deepEqual(
    sortWorkspacesForModeA(tiedWorkspaces, {
      pinDefaultWorkspaceTop: true,
      pinnedWorkspaceIds: [],
      sortBy: 'none',
      sortDirection: 'asc',
      locale: 'en-US',
    }).map((w) => w.workspaceId),
    ['w-a', 'w-b', 'w-c'],
  )
  assert.deepEqual(
    sortWorkspacesForModeA(tiedWorkspaces, {
      pinDefaultWorkspaceTop: true,
      pinnedWorkspaceIds: [],
      sortBy: 'none',
      sortDirection: 'desc',
      locale: 'en-US',
    }).map((w) => w.workspaceId),
    ['w-c', 'w-b', 'w-a'],
  )

  // Name sort asc (numeric natural: Zeta 2 before Zeta 10) & desc
  const byNameAsc = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'name',
    sortDirection: 'asc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(byNameAsc, ['ws-default', 'ws-alpha', 'ws-empty', 'ws-zeta'])

  const byNameDesc = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'name',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(byNameDesc, ['ws-default', 'ws-zeta', 'ws-empty', 'ws-alpha'])

  // Created sort desc & asc
  const byCreatedDesc = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'created',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(byCreatedDesc, ['ws-default', 'ws-zeta', 'ws-empty', 'ws-alpha'])

  const byCreatedAsc = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'created',
    sortDirection: 'asc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(byCreatedAsc, ['ws-default', 'ws-alpha', 'ws-empty', 'ws-zeta'])

  // Manual sort preserves manualIndex inside each tier
  const byManual = sortWorkspacesForModeA(realistic, {
    defaultWorkspaceId: 'ws-default',
    pinDefaultWorkspaceTop: true,
    pinnedWorkspaceIds: [],
    sortBy: 'manual',
    sortDirection: 'desc',
    locale: 'en-US',
  }).map((w) => w.workspaceId)
  assert.deepEqual(byManual, ['ws-default', 'ws-alpha', 'ws-zeta', 'ws-empty'])

  // Fallback default workspace recognition (when backend defaultWorkspaceId is null)
  assert.equal(isDefaultWorkspacePath('/Users/x/Documents/deepseek-harness/default-workspace/'), true)
  assert.equal(isDefaultWorkspacePath('C:\\Users\\x\\Documents\\deepseek-harness\\default-workspace'), true)
  assert.equal(isDefaultWorkspacePath('/work/my-project'), false)
  assert.equal(isDefaultWorkspace({ workspaceId: 'w1', path: '/a/default-workspace' }, null), true)
  assert.equal(isDefaultWorkspace({ workspaceId: 'w2', path: '/a/other', isDefault: true }, null), true)
  assert.equal(isDefaultWorkspace({ workspaceId: 'w1', path: '/a/default-workspace' }, 'w-auth'), false)
  assert.equal(isDefaultWorkspace({ workspaceId: 'w-auth', path: '/a/renamed' }, 'w-auth'), true)
})

// ============================================================================
// 2. State store validation, legacy migration & authoritative defaultWorkspaceId
// ============================================================================

test('TaskSidebarStateStore sanitizes legacy files and validates/persists Mode A prefs + returns defaultWorkspaceId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mode-a-state-'))
  let server = null
  try {
    // Write legacy v1 file with historical workspaceSortBy: 'recent' to verify smooth migration to 'none'
    await writeFile(
      join(dir, STATE_FILENAME),
      JSON.stringify({
        version: 1,
        revision: 3,
        prefs: { viewMode: 'workspace', sortDirection: 'asc', workspaceSortBy: 'recent' },
        sessions: {},
      }),
      'utf8',
    )

    const store = new TaskSidebarStateStore(dir)
    const loaded = await store.getState()
    assert.equal(loaded.revision, 3)
    assert.equal(loaded.prefs.workspaceSortBy, 'none')
    assert.equal(loaded.prefs.workspaceSortDirection, 'desc')
    assert.equal(loaded.prefs.pinDefaultWorkspaceTop, true)
    assert.deepEqual(loaded.prefs.pinnedWorkspaceIds, [])

    // Patch validation rejects bad types / unknown sortBy, and maps legacy 'recent' -> 'none'
    assert.equal(validateStatePatch({ baseRevision: 3, prefs: { pinnedWorkspaceIds: 'not-arr' } }).ok, false)
    assert.equal(validateStatePatch({ baseRevision: 3, prefs: { pinnedWorkspaceIds: [''] } }).ok, false)
    assert.equal(validateStatePatch({ baseRevision: 3, prefs: { pinDefaultWorkspaceTop: 'yes' } }).ok, false)
    assert.equal(validateStatePatch({ baseRevision: 3, prefs: { workspaceSortBy: 'size' } }).ok, false)
    assert.equal(validateStatePatch({ baseRevision: 3, prefs: { workspaceSortDirection: 'up' } }).ok, false)
    const legacyPatch = validateStatePatch({ baseRevision: 3, prefs: { workspaceSortBy: 'recent' } })
    assert.equal(legacyPatch.ok, true)
    assert.equal(legacyPatch.patch.prefs.workspaceSortBy, 'none')

    // Deduplicates pinnedWorkspaceIds cleanly
    const valid = validateStatePatch({
      baseRevision: 3,
      prefs: {
        pinnedWorkspaceIds: ['ws-a', 'ws-b', 'ws-a'],
        pinDefaultWorkspaceTop: false,
        workspaceSortBy: 'name',
        workspaceSortDirection: 'asc',
      },
    })
    assert.equal(valid.ok, true)
    assert.deepEqual(valid.patch.prefs.pinnedWorkspaceIds, ['ws-a', 'ws-b'])

    // Authoritative defaultWorkspaceId resolution helpers
    assert.equal(
      resolveDefaultWorkspaceId({
        state: { defaultWorkspaceId: 'ws-def-1' },
        get: (id) => (id === 'ws-def-1' ? { id: 'ws-def-1', path: '/tmp/default-workspace' } : undefined),
      }),
      'ws-def-1',
    )
    assert.equal(
      resolveDefaultWorkspaceId({
        state: { defaultWorkspaceId: 'ws-deleted' },
        get: () => undefined,
      }),
      null,
    )
    assert.equal(
      resolveDefaultWorkspaceId({
        list: () => [{ id: 'ws-path-def', path: '/Users/miyuu/Documents/deepseek-harness/default-workspace' }],
      }),
      'ws-path-def',
    )

    // Host HTTP GET & PATCH include authoritative defaultWorkspaceId
    const routes = new Map()
    const mockRegistry = {
      state: { defaultWorkspaceId: 'ws-def-live' },
      get: (id) => (id === 'ws-def-live' ? { id: 'ws-def-live', path: '/tmp/default-workspace' } : undefined),
      list: () => [{ id: 'ws-def-live', path: '/tmp/default-workspace' }],
    }
    const mockCtx = {
      reflect: {
        get(svc) {
          if (svc === 'webServer') return { register: (r) => { routes.set(r.path, r); return () => {} } }
          if (svc === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
          if (svc === 'workspaceRegistry') return mockRegistry
          return undefined
        },
      },
      inject(_deps, cb) { cb(mockCtx) },
    }
    const host = applyHost(mockCtx, { dshHome: dir })
    server = http.createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const r = routes.get(p)
      if (r) void r.handler(req, res)
      else { res.writeHead(404); res.end() }
    })
    await new Promise((resListen) => server.listen(0, '127.0.0.1', resListen))
    const { port } = server.address()

    const getResp = await fetch(`http://127.0.0.1:${port}${API_STATE_PATH}`)
    assert.equal(getResp.status, 200)
    const getBody = await getResp.json()
    assert.equal(getBody.defaultWorkspaceId, 'ws-def-live')
    assert.equal(getBody.prefs.workspaceSortBy, 'none')
    assert.equal(getBody.prefs.pinDefaultWorkspaceTop, true)

    const patchResp = await fetch(`http://127.0.0.1:${port}${API_STATE_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(valid.patch),
    })
    assert.equal(patchResp.status, 200)
    const patchBody = await patchResp.json()
    assert.equal(patchBody.revision, 4)
    assert.equal(patchBody.defaultWorkspaceId, 'ws-def-live')
    assert.deepEqual(patchBody.prefs.pinnedWorkspaceIds, ['ws-a', 'ws-b'])
    assert.equal(patchBody.prefs.pinDefaultWorkspaceTop, false)
    assert.equal(patchBody.prefs.workspaceSortBy, 'name')
    assert.equal(patchBody.prefs.workspaceSortDirection, 'asc')

    host.dispose()
  } finally {
    if (server) await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})

// ============================================================================
// 3 & 4. Additional Folders Host HTTP API + Live Runtime + M4 SessionGrants + SystemPrompt
// ============================================================================

test('Additional Folders API enforces fail-closed auth, path security, hot register/dispose, M4 sessionGrants.invalidate, and full-mode systemPrompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-additional-dirs-test-'))
  const dshHome = join(root, 'dsh-home')
  const wsPrimary = join(root, 'ws-primary')
  const extraA = join(root, 'extra-a')
  const extraB = join(root, 'extra-b')
  const extraFile = join(root, 'plain-file.txt')
  const extraSymlink = join(root, 'symlink-to-a')
  const extraGone = join(root, 'extra-gone')

  await mkdir(dshHome, { recursive: true })
  await mkdir(wsPrimary, { recursive: true })
  await mkdir(extraA, { recursive: true })
  await mkdir(extraB, { recursive: true })
  await mkdir(extraGone, { recursive: true })
  await writeFile(extraFile, 'hello', 'utf8')
  await symlink(extraA, extraSymlink)

  const canonExtraA = await realpath(extraA)
  const canonExtraB = await realpath(extraB)
  const canonExtraGone = await realpath(extraGone)
  const canonPrimary = await realpath(wsPrimary)

  let server = null
  try {
    // Pure syntactic rejections (cross-platform roots, Windows device namespaces, relative, control chars)
    for (const badPath of [
      '',
      '   ',
      'relative/path',
      './dot-rel',
      '/',
      '///',
      'C:\\',
      'C:/',
      'D:',
      'C:relpath',
      '\\\\server\\share',
      '\\\\server\\share\\',
      '\\\\?\\C:\\Windows',
      '\\\\.\\pipe\\test',
      '//?/C:/Windows',
      '//./PhysicalDrive0',
      '/tmp/has\0nul',
      '/tmp/has\nnewline',
    ]) {
      assert.equal(validateRawAdditionalDirPath(badPath, { requireHostAbsolute: false }).ok, false, `must reject ${JSON.stringify(badPath)}`)
    }

    // Build mock Host services + REAL SessionGrantEngine!
    const routes = new Map()
    const eventListeners = new Map()
    let currentConn = undefined
    let currentSandboxMode = 'workspace-write'

    const liveSessions = new Map()
    const registeredRoots = new Map() // Map<session, Map<dir, { disposed: boolean }>>
    const sessionCwd = canonPrimary
    const session1 = { id: 'sess-1', header: { cwd: sessionCwd } }
    const sessionOther = { id: 'sess-other', header: { cwd: '/tmp' } }
    liveSessions.set(session1.id, session1)
    liveSessions.set(sessionOther.id, sessionOther)

    const workspaces = [
      { id: 'ws-1', path: canonPrimary, title: 'Primary', sessionIds: ['sess-1'] },
      { id: 'ws-other', path: '/tmp', title: 'Other', sessionIds: ['sess-other'] },
    ]
    const workspaceRegistry = {
      archivedSessionIds: [],
      get: (id) => workspaces.find((w) => w.id === id),
      list: () => workspaces,
    }
    const sandboxPolicy = {
      registerWritableRoot(session, dir) {
        let map = registeredRoots.get(session)
        if (!map) {
          map = new Map()
          registeredRoots.set(session, map)
        }
        const token = { disposed: false }
        map.set(dir, token)
        return () => {
          token.disposed = true
          if (map.get(dir) === token) map.delete(dir)
        }
      },
      resolve({ session } = {}) {
        const dirs = [...(registeredRoots.get(session)?.keys() ?? [])]
        return {
          mode: currentSandboxMode,
          workspaceRoot: session?.header?.cwd ?? canonPrimary,
          additionalWritableRoots: dirs.length > 0 ? dirs : undefined,
        }
      },
    }

    // Real M4 SessionGrantEngine wired with spy wrapper to verify `invalidate(session)` call & real epoch bump!
    const realGrantEngine = new SessionGrantEngine({
      getService: (name) => {
        if (name === 'sessions') return { get: (id) => liveSessions.get(id) }
        if (name === 'workspaceRegistry') return workspaceRegistry
        if (name === 'sandboxPolicy') return sandboxPolicy
        return undefined
      },
    })
    const grantStateBefore = realGrantEngine.getOrCreateState(session1)
    const initialEpoch = grantStateBefore.epoch
    const invalidatedSessions = []
    const sessionGrantsProxy = {
      invalidate(session) {
        invalidatedSessions.push(session.id)
        realGrantEngine.invalidate(session)
      },
    }

    let promptContextSpec = null
    let promptDisposed = false
    const systemPrompt = {
      context(spec) {
        promptContextSpec = spec
        return () => {
          promptDisposed = true
        }
      },
    }

    const mockCtx = {
      reflect: {
        get(svc) {
          if (svc === 'webServer') return { register: (r) => { routes.set(r.path, r); return () => {} } }
          if (svc === 'connection') return currentConn
          if (svc === 'sessions') return { list: () => [...liveSessions.values()], get: (id) => liveSessions.get(id) }
          if (svc === 'workspaceRegistry') return workspaceRegistry
          if (svc === 'sandboxPolicy') return sandboxPolicy
          if (svc === 'sessionGrants') return sessionGrantsProxy
          if (svc === 'systemPrompt') return systemPrompt
          return undefined
        },
      },
      inject(_deps, cb) {
        cb(mockCtx)
      },
      on(event, fn) {
        if (!eventListeners.has(event)) eventListeners.set(event, new Set())
        eventListeners.get(event).add(fn)
        return () => eventListeners.get(event).delete(fn)
      },
    }

    const host = applyHost(mockCtx, { dshHome })
    const route = routes.get(API_WORKSPACE_ADDITIONAL_DIRS_PATH)
    assert.ok(route, 'additional dirs route must be registered')
    assert.ok(promptContextSpec, 'systemPrompt.context must be registered')
    assert.equal(promptContextSpec.name, ADDITIONAL_DIRS_PROMPT_CONTEXT_NAME)
    assert.equal(promptContextSpec.interpolate, false)

    server = http.createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const r = routes.get(p)
      if (r) void r.handler(req, res)
      else { res.writeHead(404); res.end() }
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const baseUrl = `http://127.0.0.1:${port}${API_WORKSPACE_ADDITIONAL_DIRS_PATH}`

    // 1. Fail-closed auth checks
    currentConn = undefined
    assert.equal((await fetch(baseUrl)).status, 503)
    currentConn = { admit() { throw new Error('boom') } }
    assert.equal((await fetch(baseUrl)).status, 503)
    currentConn = { admit: () => ({ rejection: 401 }) }
    assert.equal((await fetch(baseUrl)).status, 401)
    currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
    assert.equal((await fetch(baseUrl)).status, 403)

    // Switch to Owner
    currentConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }

    // 2. Method 405, non-JSON 415, oversized > 4 KiB 413
    const putResp = await fetch(baseUrl, { method: 'PUT' })
    assert.equal(putResp.status, 405)
    assert.equal(putResp.headers.get('cache-control'), 'no-store')

    const nonJsonResp = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ workspaceId: 'ws-1', path: extraA }),
    })
    assert.equal(nonJsonResp.status, 415)

    const tooLargeStatus = await new Promise((resolveStatus, rejectErr) => {
      const payload = JSON.stringify({ workspaceId: 'ws-1', path: '/' + 'a'.repeat(MAX_ADDITIONAL_DIRS_BODY_BYTES + 256) })
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          path: API_WORKSPACE_ADDITIONAL_DIRS_PATH,
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolveStatus(res.statusCode))
        },
      )
      r.on('error', rejectErr)
      r.end(payload)
    })
    assert.equal(tooLargeStatus, 413)

    // 3. Reject root, relative, missing, file, symlink (without and WITH trailing slash), primary root, unknown workspace
    const postJson = (body) =>
      fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    assert.equal((await postJson({ workspaceId: 'ws-missing', path: extraA })).status, 404)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: '/' })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: 'rel/dir' })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: join(root, 'does-not-exist') })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: extraFile })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: extraSymlink })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: `${extraSymlink}/` })).status, 400)
    assert.equal((await postJson({ workspaceId: 'ws-1', path: wsPrimary })).status, 400)

    // 4. POST valid extraA -> persisted atomically (0600), hot-registered on session1 (not sessionOther), invalidates M4 grants!
    const addA = await postJson({ workspaceId: 'ws-1', path: extraA })
    assert.equal(addA.status, 200)
    assert.equal(addA.headers.get('cache-control'), 'no-store')
    const addABody = await addA.json()
    assert.deepEqual(addABody.dirs, [canonExtraA])

    // Verify independent file $DSH_HOME/workspace-additional-dirs.json (0600 on POSIX)
    const diskPath = join(dshHome, ADDITIONAL_DIRS_FILENAME)
    const diskRaw = JSON.parse(await readFile(diskPath, 'utf8'))
    assert.deepEqual(diskRaw, { version: 1, workspaces: { 'ws-1': [canonExtraA] } })
    assert.equal(existsSync(join(dshHome, 'workspaces.json')), false, 'must never touch upstream workspaces.json')
    if (process.platform !== 'win32') {
      const st = await stat(diskPath)
      assert.equal(st.mode & 0o777, 0o600)
    }

    // Live sandboxPolicy registration on session1 only + M4 sessionGrants invalidated!
    assert.deepEqual(sandboxPolicy.resolve({ session: session1 }).additionalWritableRoots, [canonExtraA])
    assert.equal(sandboxPolicy.resolve({ session: sessionOther }).additionalWritableRoots, undefined)
    assert.deepEqual(invalidatedSessions, ['sess-1'])
    assert.equal(realGrantEngine.getExistingState(session1).epoch, initialEpoch + 1)

    // 5. Full-mode systemPrompt.context returns additional folders in read-only, workspace-write, danger-full-access!
    for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
      currentSandboxMode = mode
      const promptText = promptContextSpec.text({ agent: { session: session1 } })
      assert.ok(promptText.includes(canonExtraA), `systemPrompt must include additional dir in mode=${mode}`)
    }
    assert.equal(promptContextSpec.text({ agent: { session: sessionOther } }), '')

    // 6. New session created via `session/created` (matched purely by cwd!) immediately inherits extraA
    const session2 = { id: 'sess-2', header: { cwd: canonPrimary } }
    liveSessions.set(session2.id, session2)
    for (const fn of eventListeners.get('session/created') ?? []) fn(session2)
    assert.deepEqual(sandboxPolicy.resolve({ session: session2 }).additionalWritableRoots, [canonExtraA])

    // 7. POST extraB -> hot-registered on BOTH session1 & session2; duplicate POST is deduped cleanly
    const addB = await postJson({ workspaceId: 'ws-1', path: extraB })
    assert.equal(addB.status, 200)
    assert.deepEqual((await addB.json()).dirs, [canonExtraA, canonExtraB])
    assert.deepEqual(sandboxPolicy.resolve({ session: session1 }).additionalWritableRoots, [canonExtraA, canonExtraB])
    assert.deepEqual(sandboxPolicy.resolve({ session: session2 }).additionalWritableRoots, [canonExtraA, canonExtraB])

    const dupA = await postJson({ workspaceId: 'ws-1', path: extraA })
    assert.equal(dupA.status, 200)
    assert.deepEqual((await dupA.json()).dirs, [canonExtraA, canonExtraB])

    // GET single workspace & GET all
    const getOne = await (await fetch(`${baseUrl}?workspaceId=ws-1`)).json()
    assert.deepEqual(getOne.dirs, [canonExtraA, canonExtraB])
    const getAll = await (await fetch(baseUrl)).json()
    assert.deepEqual(getAll.workspaces, { 'ws-1': [canonExtraA, canonExtraB] })

    // 8. DELETE extraA -> exact disposer called immediately for BOTH live sessions + M4 sessionGrants invalidated!
    const epochBeforeDelete = realGrantEngine.getExistingState(session1).epoch
    const delA = await fetch(baseUrl, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', path: canonExtraA }),
    })
    assert.equal(delA.status, 200)
    assert.deepEqual((await delA.json()).dirs, [canonExtraB])
    assert.deepEqual(sandboxPolicy.resolve({ session: session1 }).additionalWritableRoots, [canonExtraB])
    assert.deepEqual(sandboxPolicy.resolve({ session: session2 }).additionalWritableRoots, [canonExtraB])
    assert.equal(realGrantEngine.getExistingState(session1).epoch, epochBeforeDelete + 1)

    // 9. DELETE stale directory that was already removed from disk still succeeds cleanly!
    await postJson({ workspaceId: 'ws-1', path: extraGone })
    await rm(extraGone, { recursive: true, force: true })
    const delGone = await fetch(baseUrl, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', path: canonExtraGone }),
    })
    assert.equal(delGone.status, 200)
    assert.deepEqual((await delGone.json()).dirs, [canonExtraB])

    // 10. `session/disposed` cleans up all disposers for session2
    for (const fn of eventListeners.get('session/disposed') ?? []) fn(session2)
    assert.equal(sandboxPolicy.resolve({ session: session2 }).additionalWritableRoots, undefined)

    // 11. Per-workspace cap (20) enforced cleanly
    for (let i = 0; i < MAX_ADDITIONAL_DIRS_PER_WORKSPACE - 1; i += 1) {
      const d = join(root, `cap-dir-${i}`)
      await mkdir(d, { recursive: true })
      const r = await postJson({ workspaceId: 'ws-1', path: d })
      assert.equal(r.status, 200)
    }
    const overCapDir = join(root, 'cap-dir-overflow')
    await mkdir(overCapDir, { recursive: true })
    const overResp = await postJson({ workspaceId: 'ws-1', path: overCapDir })
    assert.equal(overResp.status, 400)

    // 12. Plugin dispose tears down all root disposers & prompt context
    host.dispose()
    assert.equal(sandboxPolicy.resolve({ session: session1 }).additionalWritableRoots, undefined)
    assert.equal(promptDisposed, true)
  } finally {
    if (server) await new Promise((r) => server.close(r))
    await rm(root, { recursive: true, force: true })
  }
})

// ============================================================================
// 5. Real patched `dsh-auto-approve` behavioral test with additionalWritableRoots
// ============================================================================

test(
  'Patched dsh-auto-approve honors sandboxPolicy additionalWritableRoots and blocks unauthorized external writes',
  { skip: !existsSync(join(NPM_CACHE, 'index-v5')) },
  async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-auto-approve-extra-beh-'))
    try {
      // Extract real dsh-auto-approve-0.8.0.tgz and apply patch_auto_approve_session_memory_off
      const py = `
import base64, json, pathlib, sys, tarfile
repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
out = pathlib.Path(sys.argv[3])
sys.path.insert(0, str(repo / "scripts"))
import build_common as bc

sri = None
for idx_file in (npm_cache / "index-v5").rglob("*"):
    if not idx_file.is_file():
        continue
    for line in idx_file.read_text("utf-8", errors="ignore").splitlines():
        if "\\t" not in line:
            continue
        try:
            entry = json.loads(line.split("\\t", 1)[1])
        except Exception:
            continue
        if "dsh-auto-approve-0.8.0.tgz" in entry.get("key", "") and str(entry.get("integrity", "")).startswith("sha512-"):
            sri = entry["integrity"]
            break
    if sri:
        break
assert sri, "dsh-auto-approve-0.8.0.tgz missing"
hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
blob = npm_cache / "content-v2" / "sha512" / hx[:2] / hx[2:4] / hx[4:]
with tarfile.open(blob, "r:gz") as tf:
    tf.extractall(out, filter="data")
pkg = out / "package"
res = bc.patch_auto_approve_session_memory_off(pkg)
assert res["indexJsPatched"] is True
`
      execFileSync('python3', ['-B', '-c', py, REPO_ROOT, NPM_CACHE, tmp], { stdio: 'pipe' })

      // Provide minimal @deepseek-ai/schemastery shim only if needed so ESM import of index.js succeeds standalone
      const nmDir = join(tmp, 'package', 'node_modules', '@deepseek-ai', 'schemastery')
      await mkdir(nmDir, { recursive: true })
      await writeFile(join(nmDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/schemastery', type: 'module', main: 'index.js' }))
      await writeFile(
        join(nmDir, 'index.js'),
        `const mk = () => new Proxy(function SchemaStub(v) { return v }, { get(_t, _k) { return () => mk() } }); export default mk();\n`,
      )

      const autoMod = await import(pathToFileURL(join(tmp, 'package', 'index.js')).href)
      // Use paths strictly OUTSIDE os.tmpdir() because dsh-auto-approve exempts os.tmpdir() writes!
      const wsDir = '/dsh-sora-test-root/ws-main'
      const extraDir = '/dsh-sora-test-root/ws-extra'
      const outsideDir = '/dsh-sora-test-root/forbidden-outside'

      let activeExtraRoots = [extraDir]
      const precheckCalls = []
      const recordedDecisions = []

      const makeSession = (callId, targetPath, cwdOverride = wsDir) => ({
        id: 'sess-auto-1',
        header: { cwd: cwdOverride },
        snapshotEvents: () => [
          { type: 'permission/preset', data: { preset: 'sandboxed-auto' } },
          {
            type: 'tool/call',
            data: {
              callId,
              name: 'write',
              arguments: JSON.stringify({ file_path: targetPath, content: 'ok' }),
            },
          },
        ],
      })

      const autoLogs = []
      const ctx = {
        logger: {
          info(msg) { autoLogs.push(String(msg)) },
          warn(msg) { autoLogs.push(String(msg)) },
        },
        get(name) {
          if (name === 'permissionPresets') return { permissionState() {}, current: () => 'sandboxed-auto' }
          if (name === 'sandboxPolicy') {
            return {
              resolve: () => ({
                mode: 'workspace-write',
                workspaceRoot: wsDir,
                additionalWritableRoots: activeExtraRoots.length > 0 ? [...activeExtraRoots] : undefined,
              }),
            }
          }
          if (name === 'sessionGrants') {
            return {
              markAutoPrecheckPassed(req, session) {
                precheckCalls.push({ callId: req.callId, sessionId: session.id })
              },
            }
          }
          return undefined
        },
      }

      const config = {
        presetName: 'sandboxed-auto',
        sessionMemory: true, // patched handler must still disable implicit memory
        provider: null,
        model: null,
        timeoutMs: 5000,
      }
      const patterns = autoMod.compileDangerPatterns({
        dangerPatterns: [],
        extraDangerPatterns: [],
      })
      const handler = autoMod.createApprovalHandler(ctx, config, patterns, {
        recordDecision: (row) => recordedDecisions.push(row),
        trustedWriteRoots: [],
      })

      // 1. Write inside additionalWritableRoots -> passes writeScopeViolation & reaches markAutoPrecheckPassed!
      const extraTarget = join(extraDir, 'notes.md')
      const reqAllowed = {
        callId: 'call-extra-1',
        toolName: 'write',
        reason: 'write inside attached additional folder',
        agent: { id: 'a1', session: makeSession('call-extra-1', extraTarget) },
      }
      await handler(reqAllowed, async () => 'allowed-once')
      assert.equal(
        precheckCalls.some((c) => c.callId === 'call-extra-1'),
        true,
        'write inside additionalWritableRoots must pass writeScopeViolation and markAutoPrecheckPassed',
      )
      assert.equal(
        recordedDecisions.some((r) => r.detail?.includes('outside-workspace-write')),
        false,
        'write inside additionalWritableRoots must not be flagged as outside-workspace-write',
      )

      // 2. Write to unauthorized external dir -> MUST be blocked by writeScopeViolation & NEVER call markAutoPrecheckPassed!
      const outsideTarget = join(outsideDir, 'evil.md')
      const reqBlocked = {
        callId: 'call-outside-2',
        toolName: 'write',
        reason: 'write outside all allowed roots',
        agent: { id: 'a1', session: makeSession('call-outside-2', outsideTarget) },
      }
      let delegatedBlocked = false
      const outBlocked = await handler(reqBlocked, async () => {
        delegatedBlocked = true
        return 'rejected'
      })
      assert.equal(delegatedBlocked, true)
      assert.equal(outBlocked, 'rejected')
      assert.equal(
        precheckCalls.some((c) => c.callId === 'call-outside-2'),
        false,
        'unauthorized outside write MUST NOT reach markAutoPrecheckPassed',
      )
      assert.equal(
        recordedDecisions.some((r) => r.detail?.includes('outside-workspace-write')),
        true,
        'unauthorized outside write must record outside-workspace-write',
      )

      // 3. Once extraDir is removed from additionalWritableRoots, writes to extraDir are blocked again!
      activeExtraRoots = []
      const reqAfterRemove = {
        callId: 'call-after-remove-3',
        toolName: 'write',
        reason: 'write after folder removed',
        agent: { id: 'a1', session: makeSession('call-after-remove-3', extraTarget) },
      }
      await handler(reqAfterRemove, async () => 'rejected')
      assert.equal(
        precheckCalls.some((c) => c.callId === 'call-after-remove-3'),
        false,
        'write to removed additional dir MUST be blocked immediately',
      )

      // 4. Malicious / unsafe additionalWritableRoots MUST be filtered out before writeScopeViolation!
      const winWsDir = 'D:\\dsh-sora-win-ws\\main'
      const unsafeRootsAndTargets = [
        ['root-posix', '/', '/etc/dsh-sora-unsafe-root.txt', wsDir],
        ['root-posix-dot', '/.', '/etc/dsh-sora-unsafe-root-dot.txt', wsDir],
        ['root-win', 'C:\\', 'C:\\Windows\\System32\\dsh-sora-unsafe.txt', winWsDir],
        ['root-win-slash', 'C:/', 'C:\\dsh-sora-unsafe-slash.txt', winWsDir],
        ['root-win-bare', 'C:', 'C:\\dsh-sora-unsafe-bare.txt', winWsDir],
        ['relative-sub', 'relative/dir', '/dsh-sora-other-root/relative/dir/out.txt', wsDir],
        ['relative-parent', '../forbidden-outside', join(outsideDir, 'rel-escape.txt'), wsDir],
        ['dotdot-posix', '/dsh-sora-test-root/ws-main/../forbidden-outside', join(outsideDir, 'dotdot.txt'), wsDir],
        ['dotdot-win', 'C:\\repo\\..\\Windows', 'C:\\Windows\\dotdot.txt', winWsDir],
        ['win-device-q', '\\\\?\\C:\\dsh-sora-device', 'C:\\dsh-sora-device\\evil.txt', winWsDir],
        ['win-device-dot', '\\\\.\\C:\\dsh-sora-device', 'C:\\dsh-sora-device\\evil2.txt', winWsDir],
        ['unc-backslash', '\\\\server\\share', '\\\\server\\share\\evil.txt', winWsDir],
        ['unc-slash', '//server/share', '//server/share/evil.txt', wsDir],
        ['nul-control', `${outsideDir}\0`, join(outsideDir, 'nul.txt'), wsDir],
      ]
      for (const [label, injectedRoot, targetPath, sessionCwd] of unsafeRootsAndTargets) {
        activeExtraRoots = [injectedRoot]
        const callId = `call-unsafe-${label}`
        const reqUnsafe = {
          callId,
          toolName: 'write',
          reason: `unsafe additionalWritableRoots injection (${label})`,
          agent: { id: 'a1', session: makeSession(callId, targetPath, sessionCwd) },
        }
        let delegated = false
        await handler(reqUnsafe, async () => {
          delegated = true
          return 'rejected'
        })
        assert.equal(delegated, true, `${label}: unsafe root must delegate to manual approval`)
        assert.equal(
          precheckCalls.some((c) => c.callId === callId),
          false,
          `${label}: injected unsafe root ${JSON.stringify(injectedRoot)} MUST NOT pass writeScopeViolation`,
        )
      }

      // 5. Valid Windows additionalWritableRoot under a Windows session passes writeScopeViolation cleanly!
      activeExtraRoots = ['D:\\dsh-sora-win-extra\\shared']
      const reqWinOk = {
        callId: 'call-win-valid',
        toolName: 'write',
        reason: 'write inside valid Windows additional folder',
        agent: { id: 'a1', session: makeSession('call-win-valid', 'D:\\dsh-sora-win-extra\\shared\\ok.txt', winWsDir) },
      }
      await handler(reqWinOk, async () => 'allowed-once')
      assert.equal(
        precheckCalls.some((c) => c.callId === 'call-win-valid'),
        true,
        'valid Windows additionalWritableRoot must pass writeScopeViolation',
      )
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  },
)

// ============================================================================
// 6. Fail-closed workspace resolution when multiple workspaces share one primary root
// ============================================================================

test('WorkspaceAdditionalDirsRuntime fails closed (returns null and mounts 0 dirs) when multiple workspaces share the same primary path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ambiguous-ws-test-'))
  const dshHome = join(root, 'dsh-home')
  const sharedPrimary = join(root, 'shared-primary')
  const extraDirA = join(root, 'extra-a')
  const extraDirB = join(root, 'extra-b')
  await mkdir(dshHome, { recursive: true })
  await mkdir(sharedPrimary, { recursive: true })
  await mkdir(extraDirA, { recursive: true })
  await mkdir(extraDirB, { recursive: true })
  const canonShared = await realpath(sharedPrimary)

  try {
    const store = new WorkspaceAdditionalDirsStore(dshHome)
    assert.equal((await store.addDir('ws-dup-1', extraDirA, canonShared)).ok, true)
    assert.equal((await store.addDir('ws-dup-2', extraDirB, canonShared)).ok, true)

    const registered = []
    const workspaces = [
      { id: 'ws-dup-1', path: canonShared, title: 'Shared One', sessionIds: [] },
      { id: 'ws-dup-2', path: canonShared, title: 'Shared Two', sessionIds: [] },
    ]
    const runtime = new WorkspaceAdditionalDirsRuntime(store, {
      getSessions: () => ({ list: () => [] }),
      getWorkspaceRegistry: () => ({ list: () => workspaces, get: (id) => workspaces.find((w) => w.id === id) }),
      getSandboxPolicy: () => ({
        registerWritableRoot(session, dir) {
          registered.push({ sessionId: session.id, dir })
          return () => {}
        },
        resolve: () => ({ mode: 'workspace-write', workspaceRoot: canonShared }),
      }),
      getSessionGrants: () => undefined,
    })

    // Ambiguous session: no workspaceId, not listed in any ws.sessionIds, cwd shared by 2 workspaces
    const ambiguousSession = { id: 'sess-ambiguous', header: { cwd: canonShared } }
    assert.equal(runtime.resolveWorkspaceIdForSession(ambiguousSession), null)
    assert.deepEqual(runtime.getAdditionalDirsForSession(ambiguousSession), [])
    assert.equal(runtime.getPromptContextText({ agent: { session: ambiguousSession } }), '')

    runtime.syncSession(ambiguousSession)
    assert.equal(registered.length, 0, 'ambiguous cwd must mount 0 additional writable roots')
    assert.equal(runtime.getTrackedRootCount(ambiguousSession.id), 0)

    // Duplicate sessionId across 2 workspaces must also fail closed
    workspaces[0].sessionIds.push('sess-dup-id')
    workspaces[1].sessionIds.push('sess-dup-id')
    const dupIdSession = { id: 'sess-dup-id', header: { cwd: canonShared } }
    assert.equal(runtime.resolveWorkspaceIdForSession(dupIdSession), null)
    runtime.syncSession(dupIdSession)
    assert.equal(registered.length, 0, 'duplicate sessionId membership must fail closed and mount 0 roots')

    // Unique membership in exactly 1 workspace still resolves cleanly!
    workspaces[0].sessionIds.push('sess-unique-1')
    const uniqueSession = { id: 'sess-unique-1', header: { cwd: canonShared } }
    assert.equal(runtime.resolveWorkspaceIdForSession(uniqueSession), 'ws-dup-1')
    runtime.syncSession(uniqueSession)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].sessionId, 'sess-unique-1')

    runtime.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

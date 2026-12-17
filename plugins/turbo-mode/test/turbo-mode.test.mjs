import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { access, chmod, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  API_STATUS_PATH,
  Config,
  PrivateSpillManager,
  TurboHelperClient,
  WebDigestService,
  apply,
  cleanupExpiredSpills,
  compactOutputText,
  finalizeBudgetedOutput,
  htmlToStructuredMarkdown,
  parseAllowedCidrs,
  readLiveConfig,
  resolveSessionPermissions,
  scrubParentEnv,
  stripAnsiAndOsc,
  truncateUtf8Bytes,
  validateFetchTargetUrl,
} from '../src/index.ts'
import {
  SETTINGS_SECTION_ID,
  SETTINGS_SECTION_ORDER,
  apply as applyClient,
} from '../src/client/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../../..')

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function assertDshJsonSchemaSubset(node, path = '$') {
  assert.equal(typeof node, 'object', `${path} must be object`)
  assert.notEqual(node, null, `${path} must not be null`)
  for (const key of Object.keys(node)) {
    assert.ok(ALLOWED_SCHEMA_KEYWORDS.has(key), `${path} uses unsupported DSH JSON Schema keyword: ${key}`)
  }
  if (node.type === 'object') {
    if (!path.endsWith('.parameters')) {
      assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be boolean`)
    }
    if (node.properties) {
      for (const [k, v] of Object.entries(node.properties)) {
        assertDshJsonSchemaSubset(v, `${path}.properties.${k}`)
      }
    }
  }
  if (node.type === 'array' && node.items) {
    assertDshJsonSchemaSubset(node.items, `${path}.items`)
  }
  if (Array.isArray(node.oneOf)) {
    for (let i = 0; i < node.oneOf.length; i++) {
      assertDshJsonSchemaSubset(node.oneOf[i], `${path}.oneOf[${i}]`)
    }
  }
}

function makeVolatile(initial) {
  let current = initial
  return {
    get: () => current,
    set: (next) => {
      current = next
    },
  }
}

function createMockHost({
  preset = 'workspace-write',
  sandboxMode = 'workspace-write',
  approvalPolicy = 'ask',
  workspaceRoot = '',
  omitSandboxPolicy = false,
  omitPermissionPresets = false,
  connection = undefined,
  onPermissionRead = undefined,
} = {}) {
  let curPreset = preset
  let curSandboxMode = sandboxMode
  let curWorkspaceRoot = workspaceRoot
  const registeredTools = new Map()
  const guards = []
  const sections = []
  const contexts = []
  const routes = []
  const registerCallArgLengths = []
  const sandboxResolveCalls = []
  const disposeListeners = []
  const injectedDeps = []

  const toolsService = {
    register(def, opts = {}) {
      registeredTools.set(def.name, { def, opts })
      return () => {
        registeredTools.delete(def.name)
      }
    },
    guard(fn) {
      guards.push(fn)
      return () => {
        const idx = guards.indexOf(fn)
        if (idx >= 0) guards.splice(idx, 1)
      }
    },
    get(name, _scope, toolSet) {
      if (toolSet && typeof toolSet.view === 'function') {
        return toolSet.view(_scope).get(name)
      }
      return registeredTools.get(name)?.def
    },
  }

  const systemPromptService = {
    section(sec) {
      sections.push(sec)
      return () => {}
    },
    context(c) {
      contexts.push(c)
      return () => {}
    },
  }

  const services = new Map([
    ['tools', toolsService],
    ['systemPrompt', systemPromptService],
    ['approval', { config: { policy: approvalPolicy }, overrideOf: () => undefined }],
    ['workingDirectory', { get: () => curWorkspaceRoot }],
    [
      'webServer',
      {
        register(...args) {
          registerCallArgLengths.push(args.length)
          routes.push(args[0])
          return () => {
            const idx = routes.indexOf(args[0])
            if (idx >= 0) routes.splice(idx, 1)
          }
        },
      },
    ],
  ])

  if (!omitPermissionPresets) {
    services.set('permissionPresets', {
      current: () => {
        onPermissionRead?.()
        return curPreset
      },
    })
  }
  if (!omitSandboxPolicy) {
    services.set('sandboxPolicy', {
      resolve(req) {
        sandboxResolveCalls.push(req)
        return { mode: curSandboxMode, workspaceRoot: curWorkspaceRoot }
      },
    })
  }
  if (connection !== undefined) {
    services.set('connection', connection)
  }

  const ctx = {
    get: (name) => services.get(name),
    reflect: { get: (name) => services.get(name) },
    inject(deps, cb) {
      injectedDeps.push([...deps])
      if (deps.every((d) => services.has(d))) {
        cb(ctx)
      }
    },
    effect(cb) {
      const undo = cb()
      if (typeof undo === 'function') disposeListeners.push(undo)
    },
    on(event, fn) {
      if (event === 'dispose') disposeListeners.push(fn)
    },
  }

  return {
    ctx,
    services,
    registeredTools,
    guards,
    sections,
    contexts,
    routes,
    injectedDeps,
    registerCallArgLengths,
    sandboxResolveCalls,
    setPreset(next) {
      curPreset = next
    },
    setSandboxMode(next) {
      curSandboxMode = next
    },
    setWorkspaceRoot(next) {
      curWorkspaceRoot = next
    },
    setConnection(next) {
      if (next === undefined) services.delete('connection')
      else services.set('connection', next)
    },
    fireDispose() {
      for (const fn of disposeListeners) fn()
    },
  }
}

let compiledHelperBin = ''
let helperBuildDir = ''

test.before(async () => {
  helperBuildDir = await mkdtemp(join(tmpdir(), 'dsh-sora-turbo-bin-'))
  compiledHelperBin = join(helperBuildDir, process.platform === 'win32' ? 'dsh-sora.exe' : 'dsh-sora')
  execFileSync('go', ['build', '-o', compiledHelperBin, './cmd/dsh-sora'], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  })
})

test.after(async () => {
  if (helperBuildDir) {
    await rm(helperBuildDir, { recursive: true, force: true })
  }
})

test('Config fallback descriptor, Volatile hot-read, strict fail-closed isConcurrencySafe (I10/N01/N03), and JSON Schema compliance', async () => {
  // In bare repo without node_modules, Config is the fallback descriptor object;
  // real Schemastery function behavior is verified separately against upstream deps (N01).
  assert.ok(Config && (typeof Config === 'object' || typeof Config === 'function'))
  if (typeof Config === 'object' && Config !== null && 'fields' in Config) {
    assert.equal(Object.keys(Config.fields).length, 8)
    for (const field of Object.values(Config.fields)) {
      assert.equal(field.volatile, true)
    }
  }

  const enabled = makeVolatile(false)
  const maxParallel = makeVolatile(12) // clamps to 8
  const cacheMaxMb = makeVolatile(64) // clamps to 32
  const maxOutputBytes = makeVolatile(1024) // clamps to 4096
  const live = readLiveConfig({ enabled, maxParallel, cacheMaxMb, maxOutputBytes })
  assert.equal(live.enabled, false)
  assert.equal(live.maxParallel, 8)
  assert.equal(live.cacheMaxMb, 32)
  assert.equal(live.maxOutputBytes, 4096)

  enabled.set(true)
  assert.equal(readLiveConfig({ enabled }).enabled, true)

  const ws = await mkdtemp(join(tmpdir(), 'turbo-schema-'))
  try {
    const host = createMockHost({ workspaceRoot: ws })
    const handle = apply(host.ctx, { enabled: true, allowWebDigest: true })
    try {
      assert.equal(host.registeredTools.size, 3)
      for (const [toolName, { def }] of host.registeredTools.entries()) {
        assertDshJsonSchemaSubset(def.parameters, `${toolName}.parameters`)
        assertDshJsonSchemaSubset(def.output.schema, `${toolName}.output.schema`)
      }

      // Strict fail-closed isConcurrencySafe on sora_turbo_batch (I10)
      const batchDef = host.registeredTools.get('sora_turbo_batch').def
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'scan' }, { op: 'search', pattern: 'x' }] }), true)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'scan' }, { op: 'exec', program: 'echo' }] }), false)
      assert.equal(batchDef.isConcurrencySafe({}), false)
      assert.equal(batchDef.isConcurrencySafe(null), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [] }), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'bogus' }] }), false)
      assert.equal(
        batchDef.isConcurrencySafe({
          jobs: [
            { id: 'a', op: 'scan', after: ['b'] },
            { id: 'b', op: 'scan', after: ['a'] },
          ],
        }),
        false,
      )
      assert.equal(
        batchDef.isConcurrencySafe({ jobs: [{ id: 'a', op: 'scan', after: ['missing'] }] }),
        false,
      )
      assert.equal(
        batchDef.isConcurrencySafe({ jobs: Array.from({ length: 17 }, (_, i) => ({ id: `j${i}`, op: 'scan' })) }),
        false,
      )

      // Strict fail-closed isConcurrencySafe on sora_turbo_fetch (N03)
      const fetchDef = host.registeredTools.get('sora_turbo_fetch').def
      assert.equal(fetchDef.isConcurrencySafe({}), false)
      assert.equal(fetchDef.isConcurrencySafe({ url: '   ' }), false)
      assert.equal(fetchDef.isConcurrencySafe({ url: 'https://example.org/docs' }), true)
      assert.equal(host.registeredTools.get('sora_turbo_status').def.isConcurrencySafe({}), true)
    } finally {
      await handle.dispose()
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('Permission matrix (incl. auto preset) + live mid-DAG exec re-authorization (B03/N03)', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-perms-'))
  await writeFile(join(ws, 'hello.txt'), 'hello world\n', 'utf8')

  try {
    const deniedMatrix = [
      { label: 'read-only', preset: 'read-only', sandboxMode: 'read-only', allowDirectExec: true },
      { label: 'workspace-write', preset: 'workspace-write', sandboxMode: 'workspace-write', allowDirectExec: true },
      { label: 'sandboxed-auto', preset: 'sandboxed-auto', sandboxMode: 'workspace-write', allowDirectExec: true },
      { label: 'auto preset (workspace-write)', preset: 'auto', sandboxMode: 'workspace-write', allowDirectExec: true },
      { label: 'auto preset (danger sandbox)', preset: 'auto', sandboxMode: 'danger-full-access', allowDirectExec: true },
      { label: 'custom preset', preset: 'custom', sandboxMode: 'danger-full-access', allowDirectExec: true },
      { label: 'sandbox mismatch', preset: 'danger-full-access', sandboxMode: 'workspace-write', allowDirectExec: true },
      { label: 'allowDirectExec=false', preset: 'danger-full-access', sandboxMode: 'danger-full-access', allowDirectExec: false },
      { label: 'missing sandboxPolicy', preset: 'danger-full-access', omitSandboxPolicy: true, allowDirectExec: true },
      { label: 'missing permissionPresets', sandboxMode: 'danger-full-access', omitPermissionPresets: true, allowDirectExec: true },
    ]

    const session = { id: 'sess-1', header: { cwd: ws } }
    const execArgs = { jobs: [{ id: 'e1', op: 'exec', program: process.execPath, args: ['-e', 'console.log("hi")'] }] }
    const readArgs = { jobs: [{ id: 'r1', op: 'scan' }] }

    for (const tc of deniedMatrix) {
      const host = createMockHost({
        preset: tc.preset,
        sandboxMode: tc.sandboxMode,
        workspaceRoot: ws,
        omitSandboxPolicy: tc.omitSandboxPolicy,
        omitPermissionPresets: tc.omitPermissionPresets,
      })
      const handle = apply(host.ctx, { enabled: true, allowDirectExec: tc.allowDirectExec, helperBin: '' })
      try {
        const batchDef = host.registeredTools.get('sora_turbo_batch').def
        const execCtx = { name: 'sora_turbo_batch', arguments: execArgs, agent: { session }, signal: new AbortController().signal }

        // 1. Guard MUST deny exec
        const guardDenial = host.guards.map((g) => g(execCtx)).find(Boolean)
        assert.ok(guardDenial, `[${tc.label}] expected ctx.tools.guard to deny exec`)

        // 2. execute() MUST also fail closed if called directly
        await assert.rejects(() => batchDef.execute(execArgs, execCtx), /TURBO_EXEC_DENIED|Direct exec denied/i, `[${tc.label}] execute must deny exec`)

        // 3. Read-only scan batch MUST still be allowed
        const readCtx = { name: 'sora_turbo_batch', arguments: readArgs, agent: { session }, signal: new AbortController().signal }
        const readGuard = host.guards.map((g) => g(readCtx)).find(Boolean)
        assert.equal(readGuard, undefined, `[${tc.label}] read-only scan must pass guard`)
        const readOut = await batchDef.execute(readArgs, readCtx)
        assert.equal(readOut.ok, true, `[${tc.label}] read-only scan must succeed`)

        // 4. Verify sandboxPolicy.resolve was NEVER passed a `mode` override
        for (const call of host.sandboxResolveCalls) {
          assert.equal('mode' in (call ?? {}), false, `[${tc.label}] sandboxPolicy.resolve must NEVER receive mode override`)
        }
      } finally {
        await handle.dispose()
      }
    }

    // B03: Live mid-DAG revocation! Permission is active at batch start & step 1,
    // then revoked BEFORE step 2 dispatches -> step 2 MUST be hard-denied!
    const allowDirectExec = makeVolatile(true)
    const sideEffectFile = join(ws, 'revoked-exec-ran.txt')
    let permReads = 0
    const revHost = createMockHost({
      preset: 'danger-full-access',
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      workspaceRoot: ws,
      onPermissionRead: () => {
        permReads += 1
        // 1st read: batch entry check; 2nd read: step1 live authorizeExec;
        // on 3rd read (step2 live authorizeExec): revoke permission!
        if (permReads >= 3) {
          revHost.setPreset('workspace-write')
          allowDirectExec.set(false)
        }
      },
    })
    const revHandle = apply(revHost.ctx, {
      enabled: true,
      allowDirectExec,
      helperBin: compiledHelperBin,
    })
    try {
      const batchDef = revHost.registeredTools.get('sora_turbo_batch').def
      const res = await batchDef.execute(
        {
          jobs: [
            { id: 'step1', op: 'exec', program: process.execPath, args: ['-e', 'console.log("STEP1_OK")'] },
            {
              id: 'step2',
              op: 'exec',
              program: process.execPath,
              args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sideEffectFile)}, 'BAD')`],
              after: ['step1'],
            },
          ],
        },
        { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
      )
      const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
      assert.equal(byId.step1.status, 'ok')
      assert.equal(byId.step2.status, 'error')
      assert.equal(byId.step2.error.code, 'TURBO_EXEC_DENIED')
      assert.equal(res.ok, false)
      await assert.rejects(() => access(sideEffectFile), 'revoked step2 must never have executed!')
    } finally {
      await revHandle.dispose()
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('E2E Go helper: DAG, subpath read, I01 env rejection, I08 live cacheMaxMb=0, I11 error semantics, I15 structured budget, B06 dispose', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-e2e-go-'))
  const outside = await mkdtemp(join(tmpdir(), 'turbo-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'SECRET_OUTSIDE\n', 'utf8')
  await writeFile(join(ws, 'root-secret.txt'), 'ROOT_ONLY\n', 'utf8')
  await mkdir(join(ws, 'src'), { recursive: true })
  await writeFile(join(ws, 'src', 'app.ts'), 'export function greet(name: string) {\n  return "HELLO_" + name\n}\n', 'utf8')
  await writeFile(join(ws, 'src', 'math.go'), 'package math\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n', 'utf8')
  await symlink(join(outside, 'secret.txt'), join(ws, 'src', 'escape.txt'))

  const session = { id: 'sess-e2e', header: { cwd: ws } }
  const cacheMaxMb = makeVolatile(16)
  const host = createMockHost({
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    workspaceRoot: ws,
  })
  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    maxParallel: 4,
    cacheMaxMb,
    maxOutputBytes: 4096,
    helperBin: compiledHelperBin,
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def
    const statusDef = host.registeredTools.get('sora_turbo_status').def

    // 1. Combined DAG batch across all 5 ops + subpath read + I11 error semantics
    const res = await batchDef.execute(
      {
        jobs: [
          { id: 'scan1', op: 'scan' },
          { id: 'search1', op: 'search', patterns: ['HELLO_', 'func Add'], after: ['scan1'] },
          {
            id: 'readSub',
            op: 'read',
            subpath: 'src',
            requests: [
              { path: 'app.ts', startLine: 1, endLine: 2 },
              { path: '../root-secret.txt' },
              { path: 'escape.txt' },
            ],
            after: ['scan1'],
          },
          {
            id: 'readAllFail',
            op: 'read',
            subpath: 'src',
            requests: [{ path: '../root-secret.txt' }],
            after: ['scan1'],
          },
          { id: 'outline1', op: 'outline', subpath: 'src', after: ['scan1'] },
          { id: 'execFail', op: 'exec', program: process.execPath, args: ['-e', 'process.exit(2)'], after: ['scan1'] },
          { id: 'shouldSkip', op: 'scan', after: ['execFail'] },
          { id: 'afterAnyRuns', op: 'exec', program: process.execPath, args: ['-e', 'console.log("AFTER_ANY_OK")'], afterAny: ['execFail'] },
          {
            id: 'execBadEnv',
            op: 'exec',
            program: process.execPath,
            args: ['-e', 'console.log(1)'],
            env: { DSH_FORBIDDEN: '1' },
            after: ['scan1'],
          },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )

    assert.deepEqual(res.enginesUsed, ['go-helper'])
    assert.equal(res.ok, false, 'batch with failed jobs MUST report ok=false (I11)')
    assert.ok(res.failedCount >= 3)
    const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
    assert.equal(byId.scan1.status, 'ok')
    assert.equal(byId.scan1.data.skippedSymlinks >= 1, true)
    assert.equal(byId.search1.status, 'ok')
    assert.equal(byId.search1.data.matches.length, 2)
    // B05: read with subpath anchors reads inside src and blocks ../root-secret.txt
    assert.equal(byId.readSub.status, 'ok')
    assert.equal(byId.readSub.data.slices[0].ok, true)
    assert.equal(byId.readSub.data.slices[1].ok, false)
    assert.equal(byId.readSub.data.slices[1].code, 'INVALID_PATH')
    assert.equal(byId.readSub.data.slices[2].ok, false)
    assert.equal(byId.readSub.data.slices[2].code, 'SYMLINK_REJECTED')
    // I11: all-slices-failed read job -> status === 'error'
    assert.equal(byId.readAllFail.status, 'error')
    assert.equal(byId.outline1.status, 'ok')
    assert.equal(byId.outline1.data.files.length, 2)
    // I11: non-zero exitCode -> status === 'error'
    assert.equal(byId.execFail.status, 'error')
    assert.equal(byId.execFail.data.exitCode, 2)
    assert.equal(byId.shouldSkip.status, 'skipped')
    assert.equal(byId.afterAnyRuns.status, 'ok')
    assert.ok(byId.afterAnyRuns.data.stdout.includes('AFTER_ANY_OK'))
    // I01: explicit DSH_* env rejected fail-closed
    assert.equal(byId.execBadEnv.status, 'error')
    assert.equal(byId.execBadEnv.error.code, 'INVALID_REQUEST')

    // 2. I08: Live hot-update cacheMaxMb=16 -> 0 takes effect immediately on running Go helper!
    const hitSearch = await batchDef.execute(
      { jobs: [{ id: 's-hit', op: 'search', patterns: ['HELLO_'] }] },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.ok(hitSearch.results[0].data.cacheHits >= 1, 'expected warm Go LRU hit before disabling cache')

    cacheMaxMb.set(0)
    const noCacheSearch = await batchDef.execute(
      { jobs: [{ id: 's-nocache', op: 'search', patterns: ['HELLO_'] }] },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.equal(noCacheSearch.results[0].data.cacheHits, 0, 'hot cacheMaxMb=0 MUST disable Go LRU cache immediately')

    const status = await statusDef.execute({}, { name: 'sora_turbo_status', arguments: {}, agent: { session }, signal: new AbortController().signal })
    assert.equal(status.helper.online, true)
    assert.equal(status.helper.cache.enabled, false)
    assert.equal(status.permissions.directExecAllowed, true)

    // 3. I15: Large batch result triggers structuredTruncated + compact structured payload + private spill file!
    const hugeRes = await batchDef.execute(
      {
        jobs: [
          {
            id: 'big-exec',
            op: 'exec',
            program: process.execPath,
            args: ['-e', 'console.log("BIG_PAYLOAD_LINE_".repeat(2500))'],
          },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.equal(hugeRes.structuredTruncated, true, 'expected structuredTruncated=true for large output (I15)')
    assert.ok(Buffer.byteLength(JSON.stringify(hugeRes.results), 'utf8') <= 24 * 1024 + 1024)
    assert.ok(hugeRes.spillPath, 'expected spillPath to be created')
    const activeSpillDir = handle.spillManager.activeDir
    assert.ok(activeSpillDir, 'expected private spill dir')
    assert.ok(hugeRes.spillPath.startsWith(activeSpillDir))

    // 4. AbortSignal cancels an in-flight slow exec quickly via Go cancel frame
    const abortCtrl = new AbortController()
    setTimeout(() => abortCtrl.abort(new Error('user aborted')), 120)
    const cancelStart = Date.now()
    const cancelRes = await batchDef.execute(
      {
        jobs: [{ id: 'slow', op: 'exec', program: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'] }],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: abortCtrl.signal },
    )
    assert.ok(Date.now() - cancelStart < 2000, 'abort must finish rapidly')
    assert.equal(cancelRes.results[0].status, 'error')
    assert.equal(cancelRes.results[0].error.code, 'CANCELLED')

    // 5. I12: Pre-send oversized request frame rejected locally BEFORE spawning/writing to helper!
    const smallFrameClient = new TurboHelperClient({
      helperBin: compiledHelperBin,
      maxFrameBytes: 256,
    })
    try {
      await assert.rejects(
        () => smallFrameClient.call('ping', ws, { padding: 'x'.repeat(512) }),
        (err) => err && err.code === 'FRAME_TOO_LARGE' && err.phase === 'APPLICATION',
      )
      assert.equal(smallFrameClient.lastSpawnedPid, null, 'oversized request must be rejected before spawning helper')
    } finally {
      await smallFrameClient.close()
    }

    const spawnedPid = handle.helperClient.lastSpawnedPid
    assert.ok(typeof spawnedPid === 'number' && spawnedPid > 0)
    await handle.dispose()

    // B06: Private spill dir cleaned up on dispose()
    await assert.rejects(() => access(activeSpillDir), 'private spill dir must be removed on dispose()')

    // Confirm Go helper exited cleanly after dispose()
    await new Promise((r) => setTimeout(r, 80))
    let alive = false
    try {
      process.kill(spawnedPid, 0)
      alive = true
    } catch {
      alive = false
    }
    assert.equal(alive, false, `Go helper pid ${spawnedPid} must not linger after dispose()`)
  } finally {
    await handle.dispose()
    await rm(ws, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('B02: Mid-flight helper crash NEVER replays exec and plugin dispose() stops all fallback', async () => {
  if (process.platform === 'win32') return
  const ws = await mkdtemp(join(tmpdir(), 'turbo-b02-'))
  const counterFile = join(ws, 'exec-count.txt')
  const fakeHelper = join(ws, 'crash-helper.sh')
  await writeFile(join(ws, 'a.txt'), 'hello\n', 'utf8')
  await writeFile(counterFile, '0', 'utf8')

  // Fake helper: handles `configure`/`ping`, then on `exec` increments counterFile and crashes WITHOUT replying!
  const helperScript = `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping' || req.op === 'configure') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, cache: { enabled: false, maxBytes: 0, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'exec') {
    const cur = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8').trim() || '0');
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(cur + 1), 'utf8');
    process.exit(1);
  }
});
`
  await writeFile(fakeHelper, helperScript, 'utf8')
  await chmod(fakeHelper, 0o700)

  const session = { id: 'sess-b02', header: { cwd: ws } }
  const host = createMockHost({
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    workspaceRoot: ws,
  })
  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    helperBin: fakeHelper,
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def
    const res = await batchDef.execute(
      {
        jobs: [
          {
            id: 'non-idempotent',
            op: 'exec',
            program: process.execPath,
            args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(counterFile)}, '+REPLAY')`],
          },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.equal(res.ok, false)
    assert.equal(res.results[0].status, 'error')
    assert.equal(res.results[0].error.code, 'DISPATCHED_UNKNOWN')
    // Must have run AT MOST ONCE inside helper, NEVER replayed in Go or Node!
    assert.equal(await readFile(counterFile, 'utf8'), '1')

    // Also test mid-flight dispose() while a read-only scan is pending on a slow helper:
    // MUST abort cleanly and NEVER degrade to Node fallback (B02)!
    const slowHelper = join(ws, 'slow-helper.sh')
    const slowReady = join(ws, 'slow-ready.txt')
    await writeFile(
      slowHelper,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping' || req.op === 'configure') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, cache: { enabled: false, maxBytes: 0, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'scan') {
    fs.writeFileSync(${JSON.stringify(slowReady)}, 'READY', 'utf8');
    // Hold open until killed by dispose()
  }
});
`,
      'utf8',
    )
    await chmod(slowHelper, 0o700)

    const host2 = createMockHost({ workspaceRoot: ws })
    const handle2 = apply(host2.ctx, { enabled: true, helperBin: slowHelper })
    try {
      const batch2 = host2.registeredTools.get('sora_turbo_batch').def
      const inflightPromise = batch2.execute(
        { jobs: [{ id: 'inflight-scan', op: 'scan' }] },
        { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
      )
      // Wait deterministically for slow helper to receive the scan frame
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        try {
          await access(slowReady)
          break
        } catch {
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      await handle2.dispose()
      const midRes = await inflightPromise
      assert.equal(midRes.ok, false)
      assert.equal(midRes.results[0].status, 'error')
      assert.equal(midRes.enginesUsed.includes('node-fallback'), false, 'dispose() must NEVER trigger Node fallback!')
    } finally {
      await handle2.dispose()
    }

    // After plugin dispose(), subsequent batch calls fail immediately with CANCELLED (B02).
    await handle.dispose()
    await assert.rejects(
      () =>
        batchDef.execute(
          { jobs: [{ id: 'after-dispose-scan', op: 'scan' }] },
          { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
        ),
      /CANCELLED|disposed/i,
    )
  } finally {
    await handle.dispose()
    await rm(ws, { recursive: true, force: true })
  }
})

test('Hardened Node read-only fallback: exec fails closed (B04), subpath & trailing space (B05), worker budget (B07), strict helper mode, I01 env check', async () => {
  const baseTmp = await mkdtemp(join(tmpdir(), 'turbo-fallback-'))
  const ws = process.platform === 'win32' ? join(baseTmp, 'ws') : join(baseTmp, 'ws-space ')
  const outside = await mkdtemp(join(tmpdir(), 'turbo-fallback-out-'))
  await mkdir(join(ws, 'sub'), { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_DATA\n', 'utf8')
  await writeFile(join(ws, 'root-only.txt'), 'ROOT_ONLY\n', 'utf8')
  await writeFile(join(ws, 'sub', 'demo.py'), 'class Alpha:\n    def run(self):\n        return "NODE_HIT"\n', 'utf8')
  await symlink(join(outside, 'secret.txt'), join(ws, 'sub', 'bad-link.txt'))
  const symWs = join(baseTmp, 'sym-ws')
  await symlink(ws, symWs)

  const session = { id: 'sess-node', header: { cwd: ws } }
  const host = createMockHost({
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    workspaceRoot: ws,
  })

  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    maxParallel: 4,
    helperBin: join(ws, 'nonexistent-helper-bin'),
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def

    // 1. Read-only jobs degrade safely to Node (with trailing-space workspaceRoot preserved & subpath enforced!),
    //    while `exec` MUST fail closed (`EXEC_REQUIRES_TURBO_HELPER`, B04)!
    const res = await batchDef.execute(
      {
        jobs: [
          { id: 'scan', op: 'scan' },
          { id: 'search', op: 'search', patterns: ['NODE_HIT'] },
          {
            id: 'read',
            op: 'read',
            subpath: 'sub',
            requests: [
              { path: 'demo.py', startLine: 1, endLine: 3 },
              { path: '../root-only.txt' },
              { path: 'bad-link.txt' },
            ],
          },
          { id: 'outline', op: 'outline', subpath: 'sub' },
          { id: 'execNoHelper', op: 'exec', program: process.execPath, args: ['-e', 'console.log("NOPE")'] },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )

    const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
    assert.equal(byId.scan.status, 'ok')
    assert.equal(byId.scan.engine, 'node-fallback')
    assert.equal(byId.scan.data.skippedSymlinks >= 1, true)
    assert.equal(byId.search.data.matches.length, 1)
    assert.equal(byId.read.status, 'ok')
    assert.equal(byId.read.data.slices[0].ok, true)
    assert.equal(byId.read.data.slices[1].ok, false)
    assert.equal(byId.read.data.slices[1].code, 'INVALID_PATH')
    assert.equal(byId.read.data.slices[2].code, 'SYMLINK_REJECTED')
    assert.equal(byId.outline.data.files[0].symbols.length, 2)
    // B04: exec MUST NOT run on Node fallback!
    assert.equal(byId.execNoHelper.status, 'error')
    assert.equal(byId.execNoHelper.error.code, 'EXEC_REQUIRES_TURBO_HELPER')

    // 2. B07: Global shared worker token budget across parallel jobs never exceeds maxParallel (4)
    const workerSum =
      Number(byId.scan.data.workersUsed ?? 0) +
      Number(byId.search.data.workersUsed ?? 0) +
      Number(byId.outline.data.workersUsed ?? 0)
    assert.ok(workerSum <= 4, `parallel read jobs must not oversubscribe maxParallel=4, got sum=${workerSum}`)

    // 3. B05: Symlinked workspaceRoot rejected on Node fallback
    host.setWorkspaceRoot(symWs)
    const symRes = await batchDef.execute(
      { jobs: [{ id: 's-sym', op: 'scan' }] },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.equal(symRes.results[0].status, 'error')
    assert.equal(symRes.results[0].error.code, 'SYMLINK_REJECTED')
    host.setWorkspaceRoot(ws)

    // 4. B05: Strict mode DSH_SORA_REQUIRE_TURBO_HELPER=1 blocks Node read-only fallback!
    const prevReq = process.env.DSH_SORA_REQUIRE_TURBO_HELPER
    process.env.DSH_SORA_REQUIRE_TURBO_HELPER = '1'
    try {
      const strictRes = await batchDef.execute(
        { jobs: [{ id: 'strict-scan', op: 'scan' }] },
        { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
      )
      assert.equal(strictRes.ok, false)
      assert.equal(strictRes.results[0].status, 'error')
      assert.equal(strictRes.results[0].error.code, 'TURBO_HELPER_REQUIRED')
    } finally {
      if (prevReq === undefined) delete process.env.DSH_SORA_REQUIRE_TURBO_HELPER
      else process.env.DSH_SORA_REQUIRE_TURBO_HELPER = prevReq
    }

    // 5. I01: scrubParentEnv rejects sensitive & non-string explicit env values
    assert.throws(() => scrubParentEnv({ PATH: '/usr/bin' }, { DSH_SECRET: '1' }), /INVALID_REQUEST|Disallowed/i)
    assert.throws(() => scrubParentEnv({ PATH: '/usr/bin' }, { MY_TOKEN: '1' }), /INVALID_REQUEST|Disallowed/i)
    assert.throws(() => scrubParentEnv({ PATH: '/usr/bin' }, { BAD_VAL: 123 }), /must be a string/i)
  } finally {
    await handle.dispose()
    await rm(baseTmp, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('Output ANSI strip, linear diagnostic folding (I06), surrogate-safe truncation (N04), private spill & strict TTL removed>=1 (B06/N03)', async () => {
  const spillDir = await mkdtemp(join(tmpdir(), 'turbo-spill-'))
  const privateMgr = new PrivateSpillManager()
  try {
    // 1. ANSI/OSC strip
    assert.equal(stripAnsiAndOsc('\x1b]0;WindowTitle\x07\x1b[31mERROR\x1b[0m ok\r\n'), 'ERROR ok\n')

    // 2. Repetitive build line folding keeps errors intact + linear speed on adversarial line (I06)
    const noisyLines = [
      'Compiling module 101 in 12ms',
      'Compiling module 102 in 14ms',
      'Compiling module 103 in 11ms',
      'Compiling module 104 in 15ms',
      'Compiling module 105 in 13ms',
      'Compiling module 106 in 16ms',
      'src/app.ts:42: error TS2345: type mismatch',
      'Compiling module 107 in 10ms',
      'Compiling module 108 in 11ms',
      'Compiling module 109 in 12ms',
      'Compiling module 110 in 13ms',
      'Compiling module 111 in 14ms',
      'Done.',
    ].join('\n')
    const folded = compactOutputText(noisyLines)
    assert.ok(folded.foldedLines >= 4)
    assert.ok(folded.text.includes('error TS2345'))
    assert.ok(folded.text.includes('similar lines folded'))

    const t0 = Date.now()
    const adversarial = `${'a'.repeat(50_000)}:${'b'.repeat(50_000)}\n`.repeat(5)
    compactOutputText(adversarial)
    assert.ok(Date.now() - t0 < 200, 'diagnostic classifier must run linearly without backtracking')

    // 3. UTF-8 & UTF-16 surrogate-pair safe truncation at every boundary (N04)
    const utf8Text = '你好世界🚀'.repeat(40)
    for (const cap of [1, 2, 3, 4, 15, 16, 17, 127]) {
      const trunc = truncateUtf8Bytes(utf8Text, cap)
      assert.ok(Buffer.byteLength(trunc.text, 'utf8') <= cap)
      assert.equal(trunc.text.includes('\uFFFD'), false)
      // Verify no lone UTF-16 surrogate code units
      for (let i = 0; i < trunc.text.length; i++) {
        const c = trunc.text.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = trunc.text.charCodeAt(i + 1)
          assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at cap=${cap}`)
          i += 1
        } else {
          assert.ok(c < 0xdc00 || c > 0xdfff, `lone low surrogate at cap=${cap}`)
        }
      }
    }

    // 4. Strict filename TTL cleanup asserts removed >= 1 and NEVER touches unrelated files (B06/N03)
    const staleSpill = join(spillDir, 'spill-stale-1700000000000-abcdef01.txt')
    const freshSpill = join(spillDir, 'spill-fresh-1900000000000-abcdef02.txt')
    const unrelatedFile = join(spillDir, 'keep-me-even-if-old.txt')
    await writeFile(staleSpill, 'old', 'utf8')
    await writeFile(freshSpill, 'new', 'utf8')
    await writeFile(unrelatedFile, 'user-data', 'utf8')
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(staleSpill, twoHoursAgo, twoHoursAgo)
    await utimes(unrelatedFile, twoHoursAgo, twoHoursAgo)

    const removed = await cleanupExpiredSpills(spillDir, 60 * 60 * 1000)
    assert.equal(removed, 1, 'cleanupExpiredSpills must deterministically remove >= 1 matching stale spill (N03)')
    await assert.rejects(() => readFile(staleSpill, 'utf8'))
    assert.equal(await readFile(freshSpill, 'utf8'), 'new')
    assert.equal(await readFile(unrelatedFile, 'utf8'), 'user-data')

    // 5. PrivateSpillManager creates unique mkdtemp dir and removes it on dispose() (B06)
    const bigOutput = 'Line payload 中文内容 🚀 ' + 'x'.repeat(9000)
    const res = await finalizeBudgetedOutput(bigOutput, {
      maxOutputBytes: 4096,
      label: 'test',
      spillManager: privateMgr,
    })
    assert.equal(res.truncated, true)
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= 4096)
    assert.ok(res.spillPath && privateMgr.activeDir && res.spillPath.startsWith(privateMgr.activeDir))
    assert.equal(await readFile(res.spillPath, 'utf8'), bigOutput)

    const ownedDir = privateMgr.activeDir
    await privateMgr.dispose()
    await assert.rejects(() => access(ownedDir), 'PrivateSpillManager.dispose() must delete its private mkdtemp dir')
  } finally {
    await privateMgr.dispose()
    await rm(spillDir, { recursive: true, force: true })
  }
})

test('Web Digest: pinned TCP DNS-rebinding block (B01), fail-closed DNS w/ proxy, 2MiB stream cap, strict CIDR (I13), HTML $& (I07), policy cache invalidation (I14/B06/I15)', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'turbo-web-cache-'))
  let originHits = 0

  const server = createServer((req, res) => {
    if (req.url === '/redirect-imds') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    if (req.url === '/redirect-loop') {
      res.writeHead(302, { location: '/redirect-loop' })
      res.end()
      return
    }
    if (req.url === '/redirect-rebind') {
      res.writeHead(302, { location: '/docs' })
      res.end()
      return
    }
    if (req.url === '/stream-huge') {
      // Chunked transfer with NO content-length exceeding 2 MiB
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      const chunk = Buffer.alloc(256 * 1024, 0x41)
      let sent = 0
      const pump = () => {
        if (res.destroyed) return
        if (sent >= 10) {
          res.end()
          return
        }
        sent += 1
        res.write(chunk, () => setImmediate(pump))
      }
      pump()
      return
    }
    if (req.url === '/docs') {
      originHits += 1
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html>
<head><title>Turbo Architecture Guide</title><style>body{color:red}</style></head>
<body>
  <main>
    <h1>Turbo Architecture Guide</h1>
    <p>Intro overview for high-throughput batching.</p>
    <h2>Security Model</h2>
    <p>All workspace operations are pinned with kernel openroot descriptors and reject symlinks.</p>
    <h2>Caching Strategy</h2>
    <p>The LRU cache validates inode identity, size, and modification timestamp with zero filesystem watchers.</p>
    <pre><code>const pattern = "$&amp; $1 $$ $\` $'";</code></pre>
  </main>
  <script>alert('ignore me')</script>
</body>
</html>`)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  try {
    // 1. I13: Strict CIDR validation rejects malformed prefixes/entries
    for (const badCidr of [
      '192.0.2.0/',
      '10.0.0.0/33',
      '10.0.0.0/-1',
      '10.0.0.0/8/16',
      '10.0.0.0/1.5',
      '10.0.0.0/08',
      '::1/129',
      '999.0.0.1',
      '127.0.0.1:8080',
    ]) {
      assert.throws(
        () => parseAllowedCidrs(badCidr),
        (err) => err && err.code === 'INVALID_CIDR',
        `expected INVALID_CIDR for ${badCidr}`,
      )
    }
    // Explicit valid /0 and CIDRs parse cleanly
    assert.equal(parseAllowedCidrs('0.0.0.0/0, 10.20.0.0/16, fd00::/8, .example.org').length, 4)

    // 2. SSRF URL rejections (default empty webAllowedCidrs)
    const internalDomainUrl = ['http://', 'service.', 'internal', '/api'].join('')
    const blockedUrls = [
      'file:///etc/passwd',
      'ftp://example.com/a',
      'http://user:pass@example.com/',
      'http://localhost:8080/',
      'http://127.0.0.1/admin',
      'http://[::1]/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://172.16.4.1/',
      'http://192.168.1.10/',
      'http://100.64.0.1/',
      'http://[::ffff:127.0.0.1]/',
      'http://printer.local/',
      internalDomainUrl,
    ]
    for (const u of blockedUrls) {
      await assert.rejects(
        () => validateFetchTargetUrl(u, ''),
        (err) => err && err.code === 'SSRF_BLOCKED',
        `expected SSRF_BLOCKED for ${u}`,
      )
    }

    // 3. B01: DNS failure MUST fail closed EVEN WHEN HTTP_PROXY / HTTPS_PROXY env vars are set!
    const prevProxy = process.env.HTTP_PROXY
    process.env.HTTP_PROXY = 'http://proxy.example.org:8080'
    try {
      await assert.rejects(
        () => validateFetchTargetUrl('http://dns-fail.example.org/test', '', async () => {
          throw new Error('ENOTFOUND')
        }),
        (err) => err && err.code === 'DNS_FAILED',
        'DNS lookup failure must fail closed even with HTTP_PROXY set',
      )
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevProxy
    }

    // 4. B01: Real dual-response DNS rebinding test!
    //    Lookup #1 returns allowed 127.0.0.1; Lookup #2 returns blocked IMDS 169.254.169.254.
    //    Single-hop fetch MUST pin TCP directly to Lookup #1 (lookupCount === 1, zero re-resolution!).
    //    Redirect hop MUST re-run DNS validation (lookup #2) and block 169.254.169.254!
    let rebindCalls = 0
    const rebindLookup = async () => {
      rebindCalls += 1
      if (rebindCalls === 1) return [{ address: '127.0.0.1', family: 4 }]
      return [{ address: '169.254.169.254', family: 4 }]
    }
    const rebindDigest = new WebDigestService({ lookupImpl: rebindLookup })
    try {
      const pinnedOk = await rebindDigest.fetchOrQuery({
        url: `http://rebind.example.org:${port}/docs`,
        allowedCidrs: '127.0.0.1/32',
      })
      assert.equal(rebindCalls, 1, 'pinned HTTP connector must NEVER perform a second DNS lookup for same hop!')
      assert.equal(pinnedOk.title, 'Turbo Architecture Guide')
      // B06 + I15: Verify private mkdtemp dir created and accurate memory cost includes lines/headings overhead
      assert.ok(rebindDigest.activeCacheDir && rebindDigest.activeCacheDir.includes('dsh-sora-turbo-web-'))
      assert.ok(rebindDigest.memoryBytes > Buffer.byteLength(pinnedOk.content, 'utf8') / 2)

      // Now test redirect hop where 2nd lookup returns IMDS -> MUST block with SSRF_BLOCKED!
      rebindCalls = 0
      await assert.rejects(
        () =>
          rebindDigest.fetchOrQuery({
            url: `http://rebind.example.org:${port}/redirect-rebind`,
            allowedCidrs: '127.0.0.1/32',
          }),
        (err) => err && err.code === 'SSRF_BLOCKED',
        'redirect hop DNS rebinding to IMDS must be blocked!',
      )
      assert.equal(rebindCalls, 2)
    } finally {
      const ownedWebDir = rebindDigest.activeCacheDir
      await rebindDigest.dispose()
      if (ownedWebDir) {
        await assert.rejects(() => access(ownedWebDir), 'WebDigestService.dispose() must remove private cache dir')
      }
    }

    const digest = new WebDigestService({ cacheDir })
    try {
      // 5. Redirect from allowed 127.0.0.1 to IMDS 169.254.169.254 MUST be blocked on hop!
      await assert.rejects(
        () => digest.fetchOrQuery({ url: `http://127.0.0.1:${port}/redirect-imds`, allowedCidrs: '127.0.0.1/32' }),
        /SSRF_BLOCKED|169\.254\.169\.254/i,
      )

      // 6. Redirect loop capped at 5 hops
      await assert.rejects(
        () => digest.fetchOrQuery({ url: `http://127.0.0.1:${port}/redirect-loop`, allowedCidrs: '127.0.0.1/32' }),
        /TOO_MANY_REDIRECTS|Exceeded maximum/i,
      )

      // 7. B01: Chunked stream > 2 MiB (no Content-Length) aborts mid-stream with RESPONSE_TOO_LARGE
      await assert.rejects(
        () => digest.fetchOrQuery({ url: `http://127.0.0.1:${port}/stream-huge`, allowedCidrs: '127.0.0.1/32' }),
        (err) => err && err.code === 'RESPONSE_TOO_LARGE',
      )

      // 8. Allowed CIDR fetch -> Markdown + L-numbered outline + cache hit + I07 `$& $1 $$` verbatim preservation
      const docsUrl = `http://127.0.0.1:${port}/docs`
      const hitsBefore = originHits
      const first = await digest.fetchOrQuery({ url: docsUrl, allowedCidrs: '127.0.0.1/32' })
      assert.equal(first.cacheHit, false)
      assert.equal(first.mode, 'outline')
      assert.equal(first.title, 'Turbo Architecture Guide')
      assert.ok(first.content.includes('## Outline'))
      assert.ok(/L\d+: ## Security Model/.test(first.content))
      assert.equal(first.content.includes('alert('), false)
      assert.equal(originHits, hitsBefore + 1)

      const bySection = await digest.fetchOrQuery({ url: docsUrl, section: 'Caching Strategy', allowedCidrs: '127.0.0.1/32' })
      assert.equal(bySection.cacheHit, true)
      assert.equal(bySection.mode, 'section')
      assert.ok(bySection.content.includes('zero filesystem watchers'))
      // I07: `$& $1 $$` inside <pre><code> MUST be preserved verbatim!
      assert.ok(bySection.content.includes('$& $1 $$'), `expected verbatim $& $1 $$ in section:\n${bySection.content}`)
      assert.equal(originHits, hitsBefore + 1)

      const byQuery = await digest.fetchOrQuery({ url: docsUrl, query: 'openroot symlinks', allowedCidrs: '127.0.0.1/32' })
      assert.equal(byQuery.cacheHit, true)
      assert.equal(byQuery.mode, 'query')
      assert.ok(byQuery.content.includes('Security Model') || byQuery.content.includes('symlinks'))
      assert.equal(originHits, hitsBefore + 1)

      const byLines = await digest.fetchOrQuery({ url: docsUrl, lines: '1-4', allowedCidrs: '127.0.0.1/32' })
      assert.equal(byLines.cacheHit, true)
      assert.equal(byLines.mode, 'lines')
      assert.ok(byLines.content.includes('L1:'))
      assert.equal(originHits, hitsBefore + 1)

      // 9. I14: Tightening allowedCidrs invalidates/blocks cached page immediately!
      await assert.rejects(
        () => digest.fetchOrQuery({ url: docsUrl, allowedCidrs: '' }),
        (err) => err && err.code === 'SSRF_BLOCKED',
        'tightening webAllowedCidrs must block previously cached target immediately',
      )

      // 9b. I14: Cached page whose redirectChain includes a host that later rebinds to IMDS is evicted & rejected!
      let chainRebindPhase = 1
      const chainLookup = async (host) => {
        if (host === 'start.example.org') return [{ address: '127.0.0.1', family: 4 }]
        if (host === 'hop.example.org') {
          return chainRebindPhase === 1
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }]
        }
        return [{ address: '127.0.0.1', family: 4 }]
      }
      const chainServer = createServer((req, res) => {
        if (req.url === '/jump') {
          res.writeHead(302, { location: `http://hop.example.org:${chainServer.address().port}/final` })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<h1>Final</h1><p>hop target ok</p>')
      })
      await new Promise((r) => chainServer.listen(0, '127.0.0.1', r))
      const chainDigest = new WebDigestService({ lookupImpl: chainLookup })
      try {
        const jumpUrl = `http://start.example.org:${chainServer.address().port}/jump`
        const ok1 = await chainDigest.fetchOrQuery({ url: jumpUrl, allowedCidrs: '127.0.0.1/32' })
        assert.equal(ok1.cacheHit, false)
        assert.ok(ok1.finalUrl.includes('hop.example.org'))

        // Now hop.example.org rebinds to IMDS -> cached redirectChain MUST NOT be served!
        chainRebindPhase = 2
        await assert.rejects(
          () => chainDigest.fetchOrQuery({ url: jumpUrl, allowedCidrs: '127.0.0.1/32' }),
          (err) => err && err.code === 'SSRF_BLOCKED',
          'redirectChain revalidation must reject now-disallowed hop target instead of serving cache',
        )
      } finally {
        chainServer.close()
        await chainDigest.dispose()
      }

      // 10. Direct HTML converter check for `$&` / `$1` / `$$` and entities (I07)
      const md = htmlToStructuredMarkdown(
        '<h1>Doc</h1><p>Hello &amp; welcome</p><pre><code>echo "$&amp; $1 $$"</code></pre>',
        'text/html',
      )
      assert.equal(md.headings[0].text, 'Doc')
      assert.ok(md.markdown.includes('Hello & welcome'))
      assert.ok(md.markdown.includes('echo "$& $1 $$"'))
    } finally {
      await digest.dispose()
    }
  } finally {
    server.close()
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('I16: Read-only status HTTP route injects ONLY webServer, stays mounted when connection absent/removed, and fails closed 503/401/403/200', async () => {
  // Start with NO connection service at all!
  const host = createMockHost({ connection: undefined })
  const handle = apply(host.ctx, { enabled: true, maxParallel: 4, helperBin: compiledHelperBin })

  // Verify inject(['webServer']) was used WITHOUT gating on 'connection'!
  const statusInject = host.injectedDeps.find((deps) => deps.includes('webServer'))
  assert.deepEqual(statusInject, ['webServer'], 'status route must inject ONLY [webServer] (I16)')
  assert.deepEqual(host.registerCallArgLengths, [1], 'webServer.register MUST be called with exactly 1 argument')
  assert.equal(host.routes.length, 1)
  assert.equal(host.routes[0].kind, 'exact')
  assert.equal(host.routes[0].path, API_STATUS_PATH)

  const routeHandler = host.routes[0].handler
  const server = createServer((req, res) => {
    void routeHandler(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}${API_STATUS_PATH}`

  try {
    // 1. Missing connection service at startup -> route STILL mounted and returns 503!
    let r = await fetch(baseUrl)
    assert.equal(r.status, 503)

    // 2. Dynamically attach owner connection -> 200
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.ok, true)
    assert.equal(body.config.enabled, true)
    assert.equal(body.helper.online, true)

    // 3. Dynamically REMOVE connection service -> route stays mounted and fails closed with 503 (I16)!
    host.setConnection(undefined)
    assert.equal(host.routes.length, 1)
    r = await fetch(baseUrl)
    assert.equal(r.status, 503)

    // 4. Throwing connection.admit -> 503
    host.setConnection({ admit() { throw new Error('boom') } })
    r = await fetch(baseUrl)
    assert.equal(r.status, 503)

    // 5. Rejection 401 -> 401
    host.setConnection({ admit: () => ({ rejection: 401 }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 401)

    // 6. Rejection 403 -> 403
    host.setConnection({ admit: () => ({ rejection: 403 }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 403)

    // 7. Non-owner principal -> 403
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 403)

    // 8. POST -> 405 (strictly read-only!)
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    r = await fetch(baseUrl, { method: 'POST' })
    assert.equal(r.status, 405)
  } finally {
    server.close()
    await handle.dispose()
  }
})

test('System prompt conditional injection and optional guardReadonlyShell behavior', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-prompt-'))
  try {
    const enabled = makeVolatile(false)
    const guardReadonlyShell = makeVolatile(true)
    const host = createMockHost({ workspaceRoot: ws })
    const handle = apply(host.ctx, { enabled, guardReadonlyShell, helperBin: '' })

    try {
      const sec = host.sections.find((s) => s.name === 'sora:turbo')
      const ctxEntry = host.contexts.find((c) => c.name === 'sora:turbo-policy')
      assert.equal(sec.order, 1510)
      assert.equal(sec.interpolate, false)
      assert.equal(ctxEntry.order, 118)
      assert.equal(ctxEntry.interpolate, false)

      // Disabled -> zero prompt pollution
      assert.equal(sec.text({}), '')
      assert.equal(ctxEntry.text({}), '')

      // Enabled, but tool restricted out of toolSet -> empty
      enabled.set(true)
      const emptyToolSet = { view: () => new Map() }
      assert.equal(sec.text({ toolSet: emptyToolSet }), '')
      assert.equal(ctxEntry.text({ toolSet: emptyToolSet }), '')

      // Enabled and visible -> non-empty guidance
      assert.ok(sec.text({}).includes('sora_turbo_batch'))
      assert.ok(ctxEntry.text({}).includes('Turbo Mode active'))

      // guardReadonlyShell steers obvious bulk read-only bash/pwsh, allows # allow-shell, background, and mutations
      const runGuards = (name, args) =>
        host.guards.map((g) => g({ name, arguments: args, signal: new AbortController().signal })).find(Boolean)

      assert.ok(runGuards('bash', { command: 'find . -name "*.ts"' }))
      assert.ok(runGuards('bash', { command: 'find . -name "*.go"' }))
      assert.ok(runGuards('bash', { command: 'rg "node" src/' }))
      assert.ok(runGuards('pwsh', { command: 'Get-ChildItem -Recurse -Filter *.go' }))
      assert.equal(runGuards('bash', { command: 'find . -name "*.ts" # allow-shell' }), undefined)
      assert.equal(runGuards('bash', { command: 'rg "pattern" src/', run_in_background: true }), undefined)
      assert.equal(runGuards('bash', { command: 'npm test' }), undefined)
      assert.equal(runGuards('bash', { command: 'go test ./...' }), undefined)
      assert.equal(runGuards('bash', { command: 'cat a.txt > b.txt' }), undefined)
    } finally {
      await handle.dispose()
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('N03: Client Settings section executes real useEffect subscription + awaited configForms.set save status', async () => {
  const registeredSlots = []
  const setCalls = []
  const subscribers = new Set()
  let pendingResolve = null
  let snap = {
    status: 'ready',
    writable: true,
    value: {
      enabled: false,
      maxParallel: 4,
      cacheMaxMb: 16,
      maxOutputBytes: 12288,
      allowDirectExec: false,
      allowWebDigest: false,
      webAllowedCidrs: '',
      guardReadonlyShell: false,
    },
  }

  const form = {
    getSnapshot: () => snap,
    subscribe: (listener) => {
      subscribers.add(listener)
      return () => subscribers.delete(listener)
    },
    set(field, value) {
      setCalls.push([field, value])
      return new Promise((resolvePromise) => {
        pendingResolve = (accepted) => {
          if (accepted) {
            snap = { ...snap, value: { ...snap.value, [field]: value } }
            for (const fn of subscribers) fn()
          }
          resolvePromise(accepted)
        }
      })
    },
  }

  const mockCtx = {
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    configForms: {
      get(ns) {
        assert.equal(ns, SETTINGS_SECTION_ID)
        return form
      },
    },
    slots: {
      inject(_name, factory) {
        return factory()
      },
      register(spec, component) {
        registeredSlots.push({ spec, component })
        return () => {}
      },
    },
  }

  applyClient(mockCtx)
  assert.equal(registeredSlots.length, 2)
  const sectionEntry = registeredSlots.find((s) => s.spec.name === 'settings.section')
  const iconEntry = registeredSlots.find((s) => s.spec.name === 'settings.section.icon')
  assert.equal(sectionEntry.spec.id, SETTINGS_SECTION_ID)
  assert.equal(sectionEntry.spec.order, SETTINGS_SECTION_ORDER)
  assert.equal(iconEntry.spec.id, SETTINGS_SECTION_ID)

  // Stateful React test harness that runs real useEffect hooks & cleanups!
  const prevReact = globalThis.__DSH_TEST_REACT__
  const prevFetch = globalThis.fetch
  const stateCells = []
  const effectCleanups = []
  let hookCursor = 0
  let effectRunCount = 0
  let fetchCalled = 0

  globalThis.fetch = async () => {
    fetchCalled += 1
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          helper: { configured: true, online: true, version: '2.1.0', platform: 'darwin', arch: 'arm64', numCpu: 8, latencyMs: 1 },
        }
      },
    }
  }

  globalThis.__DSH_TEST_REACT__ = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      const idx = hookCursor++
      if (!(idx in stateCells)) {
        stateCells[idx] = typeof init === 'function' ? init() : init
      }
      const setState = (next) => {
        stateCells[idx] = typeof next === 'function' ? next(stateCells[idx]) : next
      }
      return [stateCells[idx], setState]
    },
    useEffect(effect) {
      if (effectRunCount < 2) {
        effectRunCount += 1
        const cleanup = effect()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      }
    },
    useCallback(fn) {
      return fn
    },
  }

  const renderSection = () => {
    hookCursor = 0
    return sectionEntry.component()
  }
  const collectText = (node, out = []) => {
    if (typeof node === 'string') out.push(node)
    else if (node && typeof node === 'object') {
      for (const ch of node.children ?? []) collectText(ch, out)
    }
    return out
  }
  const findButtons = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc
    if (node.type === 'button') acc.push(node)
    for (const ch of node.children ?? []) findButtons(ch, acc)
    return acc
  }

  try {
    const initialTree = renderSection()
    assert.equal(initialTree.props['data-turbo-settings'], 'root')
    assert.equal(subscribers.size, 1, 'real useEffect must subscribe to configForm')
    assert.equal(fetchCalled, 1, 'real useEffect must fetch helper status')

    const iconTree = iconEntry.component({ size: 16, active: true })
    assert.equal(iconTree.type, 'svg')

    // Click "开启" -> enters saving state, awaits Promise, then transitions to saved state!
    const enableBtn = findButtons(initialTree).find((b) => b.children.includes('开启'))
    assert.ok(enableBtn)
    enableBtn.props.onClick()
    assert.deepEqual(setCalls[0], ['enabled', true])

    // While Promise is pending, notice shows saving status
    const savingText = collectText(renderSection()).join(' ')
    assert.ok(savingText.includes('保存中'), `expected saving notice, got: ${savingText}`)

    // Resolve Promise with true -> flush microtasks -> re-render shows saved notice + updated state!
    pendingResolve(true)
    await new Promise((r) => setImmediate(r))
    const savedTree = renderSection()
    const savedText = collectText(savedTree).join(' ')
    assert.ok(savedText.includes('已热更新生效'), `expected saved notice, got: ${savedText}`)
    assert.equal(snap.value.enabled, true)

    // Also test rejected/false save result displays error notice!
    const disableBtn = findButtons(savedTree).find((b) => b.children.includes('关闭'))
    assert.ok(disableBtn)
    disableBtn.props.onClick()
    pendingResolve(false)
    await new Promise((r) => setImmediate(r))
    const errText = collectText(renderSection()).join(' ')
    assert.ok(errText.includes('保存失败'), `expected save error notice, got: ${errText}`)

    // Clean up real useEffect subscription
    for (const fn of effectCleanups) fn()
    assert.equal(subscribers.size, 0)
  } finally {
    globalThis.fetch = prevFetch
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

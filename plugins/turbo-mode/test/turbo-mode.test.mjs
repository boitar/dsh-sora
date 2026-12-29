import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, getEventListeners } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync } from 'node:fs'
import { access, chmod, mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  API_STATUS_PATH,
  Config,
  GlobalConcurrencyPool,
  PrivateSpillManager,
  TurboHelperClient,
  WebDigestService,
  apply,
  budgetStructuredResults,
  cleanupExpiredSpills,
  compactOutputText,
  compileLinearRegex,
  finalizeBudgetedOutput,
  htmlToStructuredMarkdown,
  nodeOutline,
  nodeReadSlices,
  nodeScan,
  nodeSearch,
  parseAllowedCidrs,
  readLiveConfig,
  resolveSessionPermissions,
  runPool,
  runTurboBatch,
  scrubParentEnv,
  stripAnsiAndOsc,
  truncateUtf8Bytes,
  validateFetchTargetUrl,
} from '../src/index.ts'
import {
  COMPOSER_RIGHT_SLOT,
  COMPOSER_TOGGLE_CSS,
  COMPOSER_TOGGLE_SLOT_ID,
  COMPOSER_TOGGLE_SLOT_ORDER,
  MODEL_POPOVER_CSS,
  MODEL_SLOT_NAME,
  MODEL_SLOT_PRIORITY,
  SETTINGS_SECTION_ID,
  SETTINGS_SECTION_ORDER,
  TURBO_STATE_EVENT,
  apply as applyClient,
  buildEffortChoices,
  computeFloatingAnchorPos,
  computeRulerDragPosition,
  createTurboModeComposerToggle,
  createTurboModeSettingsSection,
  createTurboModeSyncHub,
  formatComposerToggleTooltip,
  formatEffortLabel,
  orderModelProviders,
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
  if (typeof Config === 'function') {
    const resolved = Config({})
    assert.equal(Object.keys(resolved).length, 8)
    for (const key of [
      'enabled',
      'maxParallel',
      'cacheMaxMb',
      'maxOutputBytes',
      'allowDirectExec',
      'allowWebDigest',
      'webAllowedCidrs',
      'guardReadonlyShell',
    ]) {
      assert.equal(typeof resolved[key]?.get, 'function', `expected volatile box for ${key}`)
      assert.equal(Config.dict?.[key]?.meta?.volatile, true, `expected meta.volatile=true for ${key}`)
    }
    assert.ok(Config.toJSON(), 'Config.toJSON() must return schema metadata')
    if (Config['~standard']?.validate) {
      const validated = await Config['~standard'].validate({})
      assert.equal('issues' in validated && Boolean(validated.issues), false)
    }
  } else if (typeof Config === 'object' && Config !== null && 'fields' in Config) {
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
      // R2-I10 & R2-I12: Required per-op fields, conflicting op/type, oversized job.id -> false
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'search' }] }), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'read' }] }), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'scan', type: 'exec', program: 'echo' }] }), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ id: 'x'.repeat(65), op: 'scan' }] }), false)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'read', path: 'a.txt' }] }), true)

      // Strict fail-closed isConcurrencySafe on sora_turbo_fetch (N03 / R2-I10)
      const fetchDef = host.registeredTools.get('sora_turbo_fetch').def
      assert.equal(fetchDef.isConcurrencySafe({}), false)
      assert.equal(fetchDef.isConcurrencySafe({ url: '   ' }), false)
      assert.equal(fetchDef.isConcurrencySafe({ url: 'not-a-valid-url' }), false)
      assert.equal(fetchDef.isConcurrencySafe({ url: 'file:///etc/passwd' }), false)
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
      const handle = apply(host.ctx, { enabled: true, allowDirectExec: tc.allowDirectExec, helperBin: compiledHelperBin })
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
    // then revoked AFTER step 1 runs and BEFORE step 2 dispatches -> step 2 MUST be hard-denied!
    const allowDirectExec = makeVolatile(true)
    const step1DoneFile = join(ws, 'step1-done.txt')
    const sideEffectFile = join(ws, 'revoked-exec-ran.txt')
    const revHost = createMockHost({
      preset: 'danger-full-access',
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      workspaceRoot: ws,
      onPermissionRead: () => {
        // As soon as step 1 has executed on disk, revoke permission before step 2 dispatches!
        if (existsSync(step1DoneFile)) {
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
            {
              id: 'step1',
              op: 'exec',
              program: process.execPath,
              args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(step1DoneFile)}, 'OK'); console.log("STEP1_OK")`],
            },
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
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: req.payload?.generation ?? 0, cache: { enabled: false, maxBytes: 0, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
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
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: req.payload?.generation ?? 0, cache: { enabled: false, maxBytes: 0, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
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
      // Wait deterministically for slow helper to receive the scan frame (fail hard on timeout, N03!)
      let readySeen = false
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        try {
          await access(slowReady)
          readySeen = true
          break
        } catch {
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      assert.equal(readySeen, true, 'slow helper must deterministically write slowReady marker before dispose()')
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

  // B02: By default (without explicit test-only `allowUnpinnedNodeFallback: true`),
  // missing/unavailable Go helper MUST fail closed with TURBO_HELPER_REQUIRED!
  const defaultStrictHost = createMockHost({ workspaceRoot: ws })
  const defaultStrictHandle = apply(defaultStrictHost.ctx, {
    enabled: true,
    helperBin: join(ws, 'nonexistent-helper-bin'),
  })
  try {
    const defaultBatch = defaultStrictHost.registeredTools.get('sora_turbo_batch').def
    const defaultDenied = await defaultBatch.execute(
      { jobs: [{ id: 'default-scan', op: 'scan' }] },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )
    assert.equal(defaultDenied.ok, false)
    assert.equal(defaultDenied.results[0].status, 'error')
    assert.equal(defaultDenied.results[0].error.code, 'TURBO_HELPER_REQUIRED')

    const coercedOptIn = await runTurboBatch(
      { jobs: [{ id: 'coerced-scan', op: 'scan' }] },
      {
        workspaceRoot: ws,
        defaultMaxParallel: 1,
        helperClient: null,
        requireTurboHelper: false,
        allowUnpinnedNodeFallback: 'true',
      },
    )
    assert.equal(coercedOptIn.results[0].status, 'error')
    assert.equal(coercedOptIn.results[0].error.code, 'TURBO_HELPER_REQUIRED')
  } finally {
    await defaultStrictHandle.dispose()
  }

  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    maxParallel: 4,
    helperBin: join(ws, 'nonexistent-helper-bin'),
    allowUnpinnedNodeFallback: true,
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def

    // 1. Read-only jobs degrade safely to Node (with trailing-space workspaceRoot preserved & subpath enforced!),
    //    while `exec` MUST fail closed (`TURBO_HELPER_REQUIRED`, B04)!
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
    assert.equal(byId.execNoHelper.error.code, 'TURBO_HELPER_REQUIRED')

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
    assert.equal(
      stripAnsiAndOsc('\x1b]0;WindowTitle\x07\x1b[31mERROR\x1b[0m ok\x9dC1Title\x9c\x1bc\r\n'),
      'ERROR ok\n',
    )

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

    const explicitQuotaDir = await mkdtemp(join(tmpdir(), 'turbo-explicit-quota-'))
    try {
      for (let i = 0; i < 64; i++) {
        await writeFile(join(explicitQuotaDir, `spill-existing-${1700000000000 + i}-abcdef01.txt`), 'existing', 'utf8')
      }
      await chmod(explicitQuotaDir, 0o500)
      const quotaResult = await finalizeBudgetedOutput('x'.repeat(9000), {
        maxOutputBytes: 4096,
        spillDir: explicitQuotaDir,
        label: 'quota',
      })
      assert.equal(quotaResult.spillPath, null, 'explicit spillDir must refuse a 65th file when quota cleanup cannot proceed')
      assert.equal((await readdir(explicitQuotaDir)).length, 64)
    } finally {
      await chmod(explicitQuotaDir, 0o700).catch(() => {})
      await rm(explicitQuotaDir, { recursive: true, force: true })
    }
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
  assert.deepEqual(host.registerCallArgLengths, [1, 1], 'each webServer.register call MUST receive exactly 1 argument')
  assert.equal(host.routes.length, 2)
  assert.equal(host.routes[0].kind, 'exact')
  assert.equal(host.routes[0].path, API_STATUS_PATH)
  assert.equal(host.routes[1].kind, 'exact')
  assert.equal(host.routes[1].path, '/api/dsh-sora/turbo-mode/onboarding/dismiss')

  const routeHandler = host.routes[0].handler
  const server = createServer((req, res) => {
    void routeHandler(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}${API_STATUS_PATH}`

  try {
    // 1. Missing connection service at startup -> route STILL mounted and returns 503!
    const validStatusHeaders = {
      'x-dsh-sora-turbo-mode': '1',
      'sec-fetch-site': 'same-origin',
    }
    let r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 503)

    // 2. Dynamically attach owner connection -> 200 with valid custom header & same-origin metadata
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.ok, true)
    assert.equal(body.config.enabled, true)
    assert.equal(body.helper.online, true)

    // 2b. Missing custom header / cross-site / cross-origin / cross-referer GET -> 403!
    r = await fetch(baseUrl)
    assert.equal(r.status, 403, 'GET /status without custom header must be rejected with 403')
    r = await fetch(baseUrl, {
      headers: { 'x-dsh-sora-turbo-mode': '1', 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(r.status, 403, 'cross-site GET /status must be rejected with 403')
    r = await fetch(baseUrl, {
      headers: { 'x-dsh-sora-turbo-mode': '1', origin: 'http://evil.example' },
    })
    assert.equal(r.status, 403, 'cross-origin GET /status must be rejected with 403')
    r = await fetch(baseUrl, {
      headers: { 'x-dsh-sora-turbo-mode': '1', referer: 'http://evil.example/probe' },
    })
    assert.equal(r.status, 403, 'cross-referer GET /status must be rejected with 403')

    // 3. Dynamically REMOVE connection service -> routes stay mounted and fail closed with 503 (I16)!
    host.setConnection(undefined)
    assert.equal(host.routes.length, 2)
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 503)

    // 4. Throwing connection.admit -> 503
    host.setConnection({ admit() { throw new Error('boom') } })
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 503)

    // 5. Rejection 401 -> 401
    host.setConnection({ admit: () => ({ rejection: 401 }) })
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 401)

    // 6. Rejection 403 -> 403
    host.setConnection({ admit: () => ({ rejection: 403 }) })
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 403)

    // 7. Non-owner principal -> 403
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
    r = await fetch(baseUrl, { headers: validStatusHeaders })
    assert.equal(r.status, 403)

    // 8. POST -> 405 (strictly read-only!)
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    r = await fetch(baseUrl, { method: 'POST', headers: validStatusHeaders })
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

  const mockModelDirs = {
    directoryFor: () => ({
      store: {
        getSnapshot: () => ({
          current: null,
          routable: null,
          groups: [],
          failures: [],
          status: 'ready',
          pending: null,
          error: null,
        }),
        subscribe: () => () => {},
      },
      load: async () => ({
        current: null,
        routable: null,
        groups: [],
        failures: [],
        status: 'ready',
        pending: null,
        error: null,
      }),
      select: async () => ({ ok: true }),
    }),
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
    modelDirectories: mockModelDirs,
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
  assert.equal(registeredSlots.length, 3)
  const sectionEntry = registeredSlots.find((s) => s.spec.name === 'settings.section')
  const iconEntry = registeredSlots.find((s) => s.spec.name === 'settings.section.icon')
  const modelEntry = registeredSlots.find((s) => s.spec.name === MODEL_SLOT_NAME)
  const legacyRightEntry = registeredSlots.find((s) => s.spec.name === COMPOSER_RIGHT_SLOT)
  assert.equal(sectionEntry.spec.id, SETTINGS_SECTION_ID)
  assert.equal(sectionEntry.spec.order, SETTINGS_SECTION_ORDER)
  assert.equal(iconEntry.spec.id, SETTINGS_SECTION_ID)
  assert.equal(legacyRightEntry, undefined, 'conversation.input.right must be freed for prompt-stash')
  assert.ok(modelEntry, 'must register unified model popover on conversation.input.model')
  assert.equal(modelEntry.spec.priority, MODEL_SLOT_PRIORITY)

  // Pure helper contracts for Plan A+ unified model popover & precision ruler
  assert.equal(formatEffortLabel('zh', 'xhigh', 'Extra High'), '极高')
  assert.equal(formatEffortLabel('zh', 'low', 'Low'), '低')
  assert.equal(formatEffortLabel('zh', undefined), '自动')
  assert.equal(formatEffortLabel('en', 'medium', 'Medium'), 'Med')
  assert.equal(formatEffortLabel('zh', 'custom-tier', 'Custom Tier'), 'Custom Tier')

  const fourChoices = buildEffortChoices('zh', {
    defaultEffort: 'medium',
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Extra High' },
    ],
  })
  assert.deepEqual(
    fourChoices.map((c) => c.label),
    ['低', '中', '高', '极高'],
  )
  const withAutoChoices = buildEffortChoices('zh', {
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
  })
  assert.deepEqual(
    withAutoChoices.map((c) => c.label),
    ['自动', '低', '高'],
  )
  assert.deepEqual(buildEffortChoices('zh', undefined), [])

  const dragStart = computeRulerDragPosition(100, 100, 300, 4)
  assert.equal(dragStart.index, 0)
  const dragEnd = computeRulerDragPosition(400, 100, 300, 4)
  assert.equal(dragEnd.index, 3)
  assert.equal(dragEnd.progress, 3)
  const dragMid = computeRulerDragPosition(280, 100, 300, 4)
  assert.equal(dragMid.index, 2)

  const anchor = computeFloatingAnchorPos(
    { top: 820, left: 1320, right: 1430, bottom: 848, width: 110, height: 28 },
    328,
    1440,
    900,
    10,
  )
  assert.ok(anchor.left >= 12 && anchor.left + 328 <= 1440 - 12)
  assert.ok(anchor.bottom >= 12)
  assert.deepEqual(
    orderModelProviders([{ id: 'custom' }, { id: 'deepseek-official' }, { id: 'deepseek-account' }]).map((g) => g.id),
    ['deepseek-account', 'deepseek-official', 'custom'],
  )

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

    // Toggle master switch ON -> enters saving state, awaits Promise, then transitions to saved state!
    const enableBtn = findButtons(initialTree).find((b) => b.props?.['data-turbo-switch'] === 'enabled')
    assert.ok(enableBtn)
    assert.equal(enableBtn.props.role, 'switch')
    assert.equal(enableBtn.props['aria-checked'], 'false')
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
    const disableBtn = findButtons(savedTree).find((b) => b.props?.['data-turbo-switch'] === 'enabled')
    assert.ok(disableBtn)
    assert.equal(disableBtn.props['aria-checked'], 'true')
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

function createBackpressureMockSpawn() {
  const writtenFrames = []
  let latestChild = null
  let blockAfterFirstWrite = true

  const spawnImpl = () => {
    const child = new EventEmitter()
    child.pid = 999_001
    child.killed = false
    child.exitCode = null
    child.signalCode = null

    const stdin = new EventEmitter()
    stdin.destroyed = false
    stdin.writable = true
    stdin.write = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      for (const line of text.split('\n')) {
        if (line.trim()) writtenFrames.push(JSON.parse(line))
      }
      if (blockAfterFirstWrite) {
        return false
      }
      return true
    }
    stdin.end = () => {
      stdin.writable = false
      if (child.exitCode === null && child.signalCode === null) {
        child.exitCode = 0
        queueMicrotask(() => child.emit('close', 0, null))
      }
    }

    const stdout = new EventEmitter()
    const stderr = new EventEmitter()
    stderr.setEncoding = () => {}

    child.stdin = stdin
    child.stdout = stdout
    child.stderr = stderr
    child.kill = () => {
      child.killed = true
      stdin.destroyed = true
      stdin.writable = false
      queueMicrotask(() => child.emit('close', 0, 'SIGKILL'))
      return true
    }

    latestChild = child
    queueMicrotask(() => child.emit('spawn'))
    return child
  }

  return {
    spawnImpl,
    writtenFrames,
    get child() {
      return latestChild
    },
    releaseDrain() {
      blockAfterFirstWrite = false
      latestChild?.stdin.emit('drain')
    },
    reply(obj) {
      latestChild?.stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8'))
    },
  }
}

test('R2-B01, R2-B02, R2-I09: Backpressure queue drops cancelled/timed-out/revoked exec BEFORE stdin.write and enforces queue caps', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-bp-'))
  try {
    // 1. R2-B01 + R2-I09: Cancelled & timed-out queued execs NEVER reach stdin, NEVER emit cancel, and cap queue size!
    const mock1 = createBackpressureMockSpawn()
    const client1 = new TurboHelperClient({
      helperBin: 'mock-helper',
      spawnImpl: mock1.spawnImpl,
      maxWriteQueueEntries: 2,
    })
    try {
      // Frame #1 writes immediately and returns false -> triggers backpressure (stdinNeedsDrain = true)
      const pPing = client1.call('ping', ws, {}, { timeoutMs: 5000 })
      pPing.catch(() => {})
      assert.equal(mock1.writtenFrames.length, 1)
      assert.equal(mock1.writtenFrames[0].op, 'ping')

      // Frame #2 (queued): will be aborted before drain
      const ac = new AbortController()
      const pAbort = client1.call('exec', ws, { program: '/bin/echo', args: ['abort-me'] }, { timeoutMs: 5000, signal: ac.signal })
      pAbort.catch(() => {})

      // Frame #3 (queued): will time out before drain
      const pTimeout = client1.call('exec', ws, { program: '/bin/echo', args: ['timeout-me'] }, { timeoutMs: 60 })
      pTimeout.catch(() => {})

      // Frame #4 (exceeds maxWriteQueueEntries=2): immediately rejected with WRITE_QUEUE_FULL!
      await assert.rejects(
        () => client1.call('ping', ws, {}, { timeoutMs: 5000 }),
        (err) => err && err.code === 'WRITE_QUEUE_FULL',
      )

      // Cancel #2 and wait for #3 timeout BEFORE releasing drain!
      ac.abort(new Error('abort before write'))
      await assert.rejects(
        () => pAbort,
        (err) => err && err.code === 'CANCELLED' && err.phase === 'CANCELLED',
      )
      await assert.rejects(
        () => pTimeout,
        (err) => err && err.code === 'TIMEOUT' && err.phase === 'NOT_DISPATCHED',
      )

      // Now release drain -> NEITHER cancelled/timed-out exec NOR any cancel frame may be written!
      mock1.releaseDrain()
      await new Promise((r) => setImmediate(r))
      assert.equal(mock1.writtenFrames.length, 1, `expected ONLY ping written, got: ${JSON.stringify(mock1.writtenFrames)}`)
      assert.equal(mock1.writtenFrames.some((f) => f.op === 'exec'), false)
      assert.equal(mock1.writtenFrames.some((f) => f.op === 'cancel'), false)

      // Complete ping cleanly
      mock1.reply({ id: mock1.writtenFrames[0].id, ok: true, data: { pong: true } })
      const pingOut = await pPing
      assert.equal(pingOut.pong, true)
    } finally {
      await client1.close()
    }

    // 2. R2-B02 + Blocking-01 + I01: All 5 revocation modes + sync abort inside authorize + deadline expiry + throwing Error & Object.create(null)!
    for (const mode of [
      'preset-readonly',
      'sandbox-readonly',
      'enabled-false',
      'allowDirectExec-false',
      'switch-workspace',
      'sync-abort-inside-auth',
      'deadline-expired-event-loop-lag',
      'auth-throws-no-wedge',
      'auth-throws-null-proto',
    ]) {
      const mock2 = createBackpressureMockSpawn()
      const client2 = new TurboHelperClient({
        helperBin: 'mock-helper',
        spawnImpl: mock2.spawnImpl,
      })
      try {
        // Fill pipe with initial ping so next frame enters normalWriteQueue
        const pPing = client2.call('ping', ws, {}, { timeoutMs: 5000 })
        pPing.catch(() => {})
        assert.equal(mock2.writtenFrames.length, 1)

        if (mode === 'deadline-expired-event-loop-lag') {
          // Queue exec with 25ms timeout, busy-spin event loop for 35ms BEFORE drain -> deadlineMs check MUST reject without writing!
          const pLate = client2.call(
            'exec',
            ws,
            { program: '/bin/echo', args: ['late'] },
            { timeoutMs: 25, beforeWriteAuthorize: () => ({ ok: true }) },
          )
          pLate.catch(() => {})
          const spinUntil = Date.now() + 35
          while (Date.now() < spinUntil) {
            // Busy-wait so setTimeout callback hasn't fired yet before drain runs!
          }
          mock2.releaseDrain()
          await assert.rejects(
            () => pLate,
            (err) => err && err.code === 'TIMEOUT' && err.phase === 'NOT_DISPATCHED',
          )
          assert.equal(mock2.writtenFrames.length, 1, '[deadline-expired] expired exec must NEVER be written!')
          mock2.reply({ id: mock2.writtenFrames[0].id, ok: true, data: { pong: true } })
          await pPing
          continue
        }

        if (mode === 'auth-throws-no-wedge' || mode === 'auth-throws-null-proto') {
          // Throwing Error OR non-stringifiable Object.create(null) rejects cleanly with PERMISSION_REVOKED,
          // leaves ZERO pending/listeners/queued items, AND never wedges flushingWrites (Blocking-01, I01)!
          const throwAc = new AbortController()
          const pThrow = client2.call(
            'exec',
            ws,
            { program: '/bin/echo', args: ['boom'] },
            {
              timeoutMs: 5000,
              signal: throwAc.signal,
              beforeWriteAuthorize: () => {
                if (mode === 'auth-throws-null-proto') {
                  throw Object.create(null)
                }
                throw new Error('simulated auth callback crash')
              },
            },
          )
          pThrow.catch(() => {})
          const pAfter = client2.call('ping', ws, {}, { timeoutMs: 5000 })
          pAfter.catch(() => {})

          mock2.releaseDrain()
          await assert.rejects(
            () => pThrow,
            (err) => err && err.code === 'PERMISSION_REVOKED',
          )
          assert.equal(getEventListeners(throwAc.signal, 'abort').length, 0, `[${mode}] abort listener must be cleaned up`)
          assert.equal(client2.queuedCount, 0, `[${mode}] write queue must be drained to 0`)
          // Subsequent ping MUST still flush cleanly (proving flushingWrites was NOT wedged)!
          assert.equal(mock2.writtenFrames.length, 2, 'second ping must flush after throwing auth callback')
          assert.equal(mock2.writtenFrames.some((f) => f.op === 'exec'), false)
          mock2.reply({ id: mock2.writtenFrames[0].id, ok: true, data: { pong: true } })
          mock2.reply({ id: mock2.writtenFrames[1].id, ok: true, data: { pong: true } })
          await pPing
          const afterOut = await pAfter
          assert.equal(afterOut.pong, true)
          assert.equal(client2.pendingCount, 0, `[${mode}] pending map must be 0 after completion`)
          continue
        }

        if (mode === 'sync-abort-inside-auth') {
          // Callback triggers ac.abort() synchronously and still returns { ok: true } -> post-authorize barrier MUST block write!
          const ac = new AbortController()
          const pReEntrant = client2.call(
            'exec',
            ws,
            { program: '/bin/echo', args: ['reentrant'] },
            {
              timeoutMs: 5000,
              signal: ac.signal,
              beforeWriteAuthorize: () => {
                ac.abort(new Error('reentrant abort during authorize'))
                return { ok: true }
              },
            },
          )
          pReEntrant.catch(() => {})
          mock2.releaseDrain()
          await assert.rejects(
            () => pReEntrant,
            (err) => err && err.code === 'CANCELLED' && err.phase === 'CANCELLED',
          )
          assert.equal(mock2.writtenFrames.length, 1, 're-entrantly aborted exec must NEVER be written!')
          mock2.reply({ id: mock2.writtenFrames[0].id, ok: true, data: { pong: true } })
          await pPing
          continue
        }

        // Real host-level permission revocation across all 5 modes via resolveSessionPermissions!
        const enabledVol = makeVolatile(true)
        const allowDirectVol = makeVolatile(true)
        const permHost = createMockHost({
          preset: 'danger-full-access',
          sandboxMode: 'danger-full-access',
          workspaceRoot: ws,
        })
        const session = { id: `sess-${mode}`, header: { cwd: ws } }
        let authCalls = 0
        const batchPromise = runTurboBatch(
          { jobs: [{ id: 'queued-exec', op: 'exec', program: '/bin/echo', args: ['should-not-write'] }] },
          {
            workspaceRoot: ws,
            defaultMaxParallel: 2,
            helperClient: client2,
            authorizeExec: () => {
              authCalls += 1
              const liveCfg = readLiveConfig({ enabled: enabledVol, allowDirectExec: allowDirectVol })
              const livePerms = resolveSessionPermissions(permHost.ctx, session, liveCfg)
              if (!livePerms.directExecAllowed) {
                return { ok: false, code: 'PERMISSION_REVOKED', reason: livePerms.directExecDenyReason ?? 'revoked' }
              }
              return { ok: true, workspaceRoot: livePerms.workspaceRoot }
            },
          },
        )

        // Yield microtasks so runTurboBatch queues the exec frame in normalWriteQueue (still blocked behind ping)
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(authCalls, 1, `[${mode}] initial pre-enqueue authorizeExec must have passed once`)
        assert.equal(mock2.writtenFrames.length, 1, 'exec must still be buffered before drain')

        if (mode === 'preset-readonly') permHost.setPreset('read-only')
        else if (mode === 'sandbox-readonly') permHost.setSandboxMode('read-only')
        else if (mode === 'enabled-false') enabledVol.set(false)
        else if (mode === 'allowDirectExec-false') allowDirectVol.set(false)
        else if (mode === 'switch-workspace') permHost.setWorkspaceRoot(join(ws, 'other-workspace'))

        // Release drain -> beforeWriteAuthorize MUST block stdin.write()!
        mock2.releaseDrain()
        const batchRes = await batchPromise
        assert.equal(authCalls, 2, `[${mode}] beforeWriteAuthorize MUST re-check right before stdin.write()`)
        assert.equal(batchRes.results[0].status, 'error')
        assert.equal(batchRes.results[0].error.code, 'PERMISSION_REVOKED', `[${mode}] expected PERMISSION_REVOKED`)
        assert.equal(mock2.writtenFrames.length, 1, `[${mode}] revoked exec must NEVER be written to stdin!`)

        mock2.reply({ id: mock2.writtenFrames[0].id, ok: true, data: { pong: true } })
        await pPing
      } finally {
        await client2.close()
      }
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('R2-B04 & R2-I04: Compiled helper starts at gen=1, strict mode blocks Node fallback, Unix backslash dir works, Windows env case dedup', async () => {
  // 1. Live compiled Go helper binary behavioral verification (Important-03, Test #2;
  //    cmd/dsh-sora/main.go startBackend AST check is verified directly via go/ast in internal/turbo/turbo_test.go).
  const liveClient = new TurboHelperClient({ helperBin: compiledHelperBin })
  try {
    const ping = await liveClient.ping()
    assert.equal(ping.pong, true)
    assert.equal(ping.configGeneration, 1, 'Go helper must start at monotonic configGeneration=1 (Important-03)')
  } finally {
    await liveClient.close()
  }

  // 2. R2-I04: Case-colliding explicit env keys rejected fail-closed + Windows parent key dedup
  assert.throws(
    () => scrubParentEnv({ PATH: '/usr/bin' }, { Foo: '1', foo: '2' }),
    (err) => err && err.code === 'INVALID_REQUEST',
  )
  const winMerged = scrubParentEnv({ Path: 'C:\\old', KEEP: 'ok' }, { PATH: 'C:\\new' }, true)
  assert.equal(winMerged.PATH, 'C:\\new')
  assert.equal('Path' in winMerged, false, 'case-insensitive platform must remove superseded parent Path key')
  assert.equal(winMerged.KEEP, 'ok')

  // 3. R2-B04: On Unix, literal backslash in workspace dir path must NOT be mis-split!
  if (process.platform !== 'win32') {
    const baseTmp = await mkdtemp(join(tmpdir(), 'turbo-bslash-'))
    const ws = join(baseTmp, 'ws\\literal-slash')
    try {
      await mkdir(ws, { recursive: true })
      await writeFile(join(ws, 'ok.txt'), 'BACKSLASH_DIR_OK\n', 'utf8')
      const scanRes = await nodeScan(ws, {})
      assert.equal(scanRes.entries.some((e) => e.path === 'ok.txt'), true)
      const readRes = await nodeReadSlices(ws, { requests: [{ path: 'ok.txt', startLine: 1, endLine: 1 }] })
      assert.equal(readRes.slices[0].ok, true)
      assert.ok(readRes.slices[0].content.includes('BACKSLASH_DIR_OK'))
    } finally {
      await rm(baseTmp, { recursive: true, force: true })
    }
  }
})

test('R2-B05 & R2-I13: Cross-batch GlobalConcurrencyPool cap, exact 64 KiB prefix cap, 4 MiB shared read cap, and live nodeOutline cap', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-b05-'))
  try {
    // 1. Cross-batch GlobalConcurrencyPool + Blocking-04 dual-scan cap + runPool allSettled cleanup (Test #3)
    const pool = new GlobalConcurrencyPool(2)
    let active = 0
    let peak = 0
    const tasks = Array.from({ length: 8 }, async () => {
      const granted = await pool.acquire(2, 2)
      active += granted
      if (active > peak) peak = active
      assert.ok(pool.activeTokens <= 2, `pool oversubscribed: ${pool.activeTokens}`)
      await new Promise((r) => setTimeout(r, 15))
      active -= granted
      pool.release(granted)
    })
    await Promise.all(tasks)
    assert.ok(peak >= 1 && peak <= 2, `expected peak concurrency <= 2 across batches, got ${peak}`)
    assert.equal(pool.activeTokens, 0)

    // Real concurrent dual runTurboBatch sharing ONE GlobalConcurrencyPool(2):
    // Track live peakTokens during concurrent execution (Test #2: never only assert final activeTokens === 0!).
    await writeFile(join(ws, 'seed.txt'), 'hello\n', 'utf8')
    const sharedPool2 = new GlobalConcurrencyPool(2)
    let dualPeakTokens = 0
    const origAcquire = sharedPool2.acquire.bind(sharedPool2)
    sharedPool2.acquire = async (...acquireArgs) => {
      const granted = await origAcquire(...acquireArgs)
      if (sharedPool2.activeTokens > dualPeakTokens) {
        dualPeakTokens = sharedPool2.activeTokens
      }
      assert.ok(sharedPool2.activeTokens <= 2, `dual runTurboBatch oversubscribed shared pool: ${sharedPool2.activeTokens}`)
      return granted
    }
    const [b1, b2] = await Promise.all([
      runTurboBatch(
        { jobs: [{ id: 'a1', op: 'scan' }, { id: 'a2', op: 'scan' }] },
        { workspaceRoot: ws, defaultMaxParallel: 2, helperClient: null, allowUnpinnedNodeFallback: true, concurrencyPool: sharedPool2 },
      ),
      runTurboBatch(
        { jobs: [{ id: 'b1', op: 'scan' }, { id: 'b2', op: 'scan' }] },
        { workspaceRoot: ws, defaultMaxParallel: 2, helperClient: null, allowUnpinnedNodeFallback: true, concurrencyPool: sharedPool2 },
      ),
    ])
    assert.equal(b1.results.every((r) => r.status === 'ok'), true)
    assert.equal(b2.results.every((r) => r.status === 'ok'), true)
    assert.ok(dualPeakTokens >= 1 && dualPeakTokens <= 2, `expected live dual-batch peakTokens in 1..2, got ${dualPeakTokens}`)
    assert.equal(sharedPool2.activeTokens, 0)

    // Blocking-04: Global pool=8, batch maxParallel=4, two simultaneous scans MUST sum <= 4 (never 5)!
    const pool8 = new GlobalConcurrencyPool(8)
    const dualScan = await runTurboBatch(
      { maxParallel: 4, jobs: [{ id: 's1', op: 'scan' }, { id: 's2', op: 'scan' }] },
      { workspaceRoot: ws, defaultMaxParallel: 4, helperClient: null, allowUnpinnedNodeFallback: true, concurrencyPool: pool8 },
    )
    const dualSum =
      Number(dualScan.results[0].data.workersUsed ?? 0) + Number(dualScan.results[1].data.workersUsed ?? 0)
    assert.ok(dualSum <= 4, `dual scans under global=8/batch=4 oversubscribed batch cap: sum=${dualSum}`)
    assert.equal(pool8.activeTokens, 0)

    // Blocking-04: runPool waits for ALL started sibling workers to finish finally blocks before rejecting!
    let closedHandles = 0
    await assert.rejects(
      () =>
        runPool([0, 1, 2], 3, async (item) => {
          if (item === 0) {
            await new Promise((r) => setTimeout(r, 5))
            throw new Error('worker-0 boom')
          }
          try {
            await new Promise((r) => setTimeout(r, 35))
          } finally {
            closedHandles += 1
          }
        }),
      /worker-0 boom/,
    )
    assert.equal(closedHandles, 2, 'runPool MUST wait for sibling workers to run finally and close handles before rejecting!')

    // 2. Exact 64 KiB single-line ceiling INCLUDING "1: " prefix + top-level truncated=true (R2-B05/R2-I13)
    const bigEmojiLine = '🚀'.repeat(20_000) // 80,000 UTF-8 bytes
    await writeFile(join(ws, 'longline.txt'), `${bigEmojiLine}\n`, 'utf8')
    const oneSliceRes = await nodeReadSlices(ws, { requests: [{ path: 'longline.txt', startLine: 1, endLine: 1 }] })
    assert.equal(oneSliceRes.slices[0].ok, true)
    assert.equal(oneSliceRes.slices[0].truncated, true)
    assert.equal(oneSliceRes.truncated, true, 'single-line truncation MUST propagate to top-level truncated')
    const contentBytes = Buffer.byteLength(oneSliceRes.slices[0].content, 'utf8')
    assert.ok(contentBytes <= 65_536, `single line including prefix exceeded 65536 bytes: ${contentBytes}`)
    assert.equal(oneSliceRes.slices[0].content.includes('\uFFFD'), false)

    // 3. Shared 4 MiB cross-slice response ceiling across 4 concurrent 1.5 MiB files (R2-B05)
    const bigChunk = `${'A'.repeat(1000)}\n`.repeat(1500) // ~1.5 MiB each
    for (let i = 0; i < 4; i++) {
      await writeFile(join(ws, `big-${i}.txt`), bigChunk, 'utf8')
    }
    const multiRes = await nodeReadSlices(
      ws,
      {
        requests: [
          { path: 'big-0.txt', startLine: 1, endLine: 1500 },
          { path: 'big-1.txt', startLine: 1, endLine: 1500 },
          { path: 'big-2.txt', startLine: 1, endLine: 1500 },
          { path: 'big-3.txt', startLine: 1, endLine: 1500 },
        ],
        maxLines: 1500,
        maxParallel: 4,
      },
    )
    const totalReturnedBytes = multiRes.slices.reduce(
      (sum, s) => sum + Buffer.byteLength(s.content ?? '', 'utf8'),
      0,
    )
    assert.ok(totalReturnedBytes <= 4 * 1024 * 1024, `total slice bytes exceeded 4 MiB: ${totalReturnedBytes}`)
    assert.equal(multiRes.truncated, true, 'global 4 MiB budget hit must propagate to top-level truncated')

    // 4. Live shared maxSymbols cap in nodeOutline + top-level truncated=true (R2-B05/R2-I13)
    const tsFile = Array.from({ length: 10 }, (_, i) => `export function fn${i}() { return ${i} }`).join('\n')
    for (let i = 0; i < 4; i++) {
      await writeFile(join(ws, `mod-${i}.ts`), tsFile, 'utf8')
    }
    const outlineRes = await nodeOutline(ws, { maxSymbols: 3, maxParallel: 4 })
    const totalSymbols = outlineRes.files.reduce((sum, f) => sum + f.symbols.length, 0)
    assert.ok(totalSymbols <= 3, `expected live maxSymbols<=3, got ${totalSymbols}`)
    assert.equal(outlineRes.truncated, true, 'outline symbol budget hit must set top-level truncated=true')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('R2-I06: Linear Thompson NFA regex engine prevents ReDoS and rejects non-regular backreferences/lookarounds fail-closed', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-regex-'))
  try {
    // 1. Classic catastrophic backtracking pattern `(a+)+$` completes in linear time!
    const evilInput = `${'a'.repeat(40_000)}!`
    const re = compileLinearRegex('(a+)+$', true)
    const t0 = Date.now()
    assert.equal(re.findIndex(evilInput), -1)
    assert.ok(Date.now() - t0 < 200, `Thompson NFA took too long on evil ReDoS input: ${Date.now() - t0}ms`)

    // Positive match with character classes, alternation, anchors, case-insensitive
    const re2 = compileLinearRegex('^(foo|bar)\\s+[0-9]+$', false)
    assert.equal(re2.findIndex('BAR   42'), 0)
    assert.equal(re2.findIndex('baz 42'), -1)

    // 2. Non-regular features & unsupported/unknown escapes fail closed with REGEX_REQUIRES_TURBO_HELPER (Important-01)!
    for (const bad of ['(a)\\1', 'foo(?=bar)', 'foo(?!bar)', '(?<=a)b', '(?<!a)b', '\\Aabc', 'abc\\z', 'abc\\Z', '\\bfoo', '\\Bfoo', '\\p{L}', '\\P{L}', '\\q']) {
      assert.throws(
        () => compileLinearRegex(bad, true),
        (err) => err && err.code === 'REGEX_REQUIRES_TURBO_HELPER',
        `expected REGEX_REQUIRES_TURBO_HELPER for ${bad}`,
      )
    }

    // 2b. Important-01 + I04: Unicode code-point matching, accurate Unicode Simple Case Folding (`[ı]` vs `I` = false,
    //     `[\u0080-\u1E00]` vs `ḁ` = true!), extraPreds step-budget cap, and DAG error-code preservation!
    assert.equal(compileLinearRegex('^.$', true).test('😀'), true, '^.$ must match single emoji code point')
    assert.equal(compileLinearRegex('^[😀]$', true).test('😀'), true, '^[😀]$ must match 😀')
    assert.equal(compileLinearRegex('[😀]', true).test('😁'), false, '[😀] must NOT match 😁 via shared high surrogate!')
    assert.equal(compileLinearRegex('^😀+$', true).test('😀😀'), true, '^😀+$ must match 😀😀')
    assert.equal(compileLinearRegex('σ', false).test('Σ'), true, 'case-insensitive σ must match Σ')
    assert.equal(compileLinearRegex('σ', false).test('ς'), true, 'case-insensitive σ must match final sigma ς')
    assert.equal(compileLinearRegex('ς', false).test('Σ'), true, 'case-insensitive ς must match Σ')
    // I04 differential regressions: Turkish dotless ı MUST NOT match I; wide range >4096 MUST fold ḁ <-> Ḁ!
    assert.equal(compileLinearRegex('[ı]', false).test('I'), false, 'I04: [ı] must NOT fold to ASCII I')
    assert.equal(compileLinearRegex('[I]', false).test('ı'), false, 'I04: [I] must NOT fold to Turkish dotless ı')
    assert.equal(compileLinearRegex('[\\u0080-\\u1E00]', false).test('ḁ'), true, 'I04: [\\u0080-\\u1E00] must match ḁ (U+1E01 <-> U+1E00)')
    // I04 step-budget exhaustion throws REGEX_REQUIRES_TURBO_HELPER (including extraPreds!)
    assert.throws(
      () => compileLinearRegex('[\\d\\w\\s]+$', true).findIndex('a'.repeat(50), 20),
      (err) => err && err.code === 'REGEX_REQUIRES_TURBO_HELPER',
    )
    // I04 DAG preserves REGEX_REQUIRES_TURBO_HELPER when linear-regex fails at compile or match time!
    await writeFile(join(ws, 'step.txt'), `${'a'.repeat(12_000)}!\n`, 'utf8')
    const heavyPat = '(a|a|a|a|a|a|a|a|a|a){20}b' // ~400 states * 12,000 chars > 2,000,000 steps!
    const dagStepRes = await runTurboBatch(
      { jobs: [{ id: 's-step', op: 'search', patterns: [heavyPat] }] },
      { workspaceRoot: ws, defaultMaxParallel: 2, helperClient: null, allowUnpinnedNodeFallback: true },
    )
    assert.equal(dagStepRes.results[0].status, 'error')
    assert.equal(
      dagStepRes.results[0].error.code,
      'REGEX_REQUIRES_TURBO_HELPER',
      `expected DAG to preserve REGEX_REQUIRES_TURBO_HELPER, got ${JSON.stringify(dagStepRes.results[0].error)}`,
    )
    assert.throws(
      () => compileLinearRegex('界'.repeat(171), true), // 171 * 3 = 513 UTF-8 bytes > 512
      (err) => err && err.code === 'INVALID_REQUEST',
      'pattern > 512 UTF-8 bytes must be rejected',
    )

    // 3. End-to-end via nodeSearch: evil ReDoS pattern runs cleanly and fast without hanging!
    await writeFile(join(ws, 'evil.txt'), `${'a'.repeat(20_000)}!\nmatch_here\n`, 'utf8')
    const t1 = Date.now()
    const sr = await nodeSearch(ws, { patterns: ['(a+)+$', 'match_here'] })
    assert.ok(Date.now() - t1 < 300, `nodeSearch took too long on ReDoS input: ${Date.now() - t1}ms`)
    assert.equal(sr.matches.length, 1)
    assert.equal(sr.matches[0].text, 'match_here')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('R2-I01, R2-I07, R2-I12, I13-residual: HTTP 101 reject, DNS deadline, zero abort listener leak, HTML edge cases, IPv6 zone CIDR, Web title & immediate cache quota', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'turbo-r2-web-'))

  // Raw TCP server that sends HTTP 101 Switching Protocols (R2-I01)
  const upgradeServer = createNetServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
  })
  await new Promise((r) => upgradeServer.listen(0, '127.0.0.1', r))
  const upgradePort = upgradeServer.address().port

  // Regular HTTP server for title budget, abort listener leak, and immediate cache quota tests
  const httpServer = createServer((req, res) => {
    if (req.url === '/long-title') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      // Long Chinese title (3000B) + ANSI ESC/OSC sequences + 3500 double quotes (Important-04, I08, Test #6)!
      res.end(`<html><head><title>${'标题'.repeat(500)}</title></head><body><h1>Head</h1><p>\x1b]0;EvilTitle\x07\x1b[31m${'"'.repeat(3500)}\x1b[0m</p></body></html>`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<html><head><title>Page ${req.url}</title></head><body><h1>${req.url}</h1><p>Content for ${req.url}</p></body></html>`)
  })
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r))
  const httpPort = httpServer.address().port

  try {
    // 1. I13 residual: IPv6 zone suffix `%` MUST be rejected in parseAllowedCidrs!
    for (const zoned of ['::1%eth0/128', 'fe80::1%en0', 'fe80::/64%lo0']) {
      assert.throws(
        () => parseAllowedCidrs(zoned),
        (err) => err && err.code === 'INVALID_CIDR',
        `expected INVALID_CIDR for IPv6 zone entry ${zoned}`,
      )
    }

    // 2. R2-I01: HTTP 101 Upgrade immediately rejected without hanging!
    const digest = new WebDigestService({ cacheDir, maxEntries: 2 })
    try {
      const t0 = Date.now()
      await assert.rejects(
        () =>
          digest.fetchOrQuery({
            url: `http://127.0.0.1:${upgradePort}/ws`,
            allowedCidrs: '127.0.0.1/32',
            timeoutMs: 2000,
          }),
        (err) => err && err.code === 'HTTP_ERROR',
      )
      assert.ok(Date.now() - t0 < 1000, 'HTTP 101 rejection must not hang')

      // 3. R2-I01: Hanging DNS lookup aborts promptly with FETCH_TIMEOUT!
      const hangingDigest = new WebDigestService({
        lookupImpl: () => new Promise(() => {}),
      })
      try {
        const tDns = Date.now()
        await assert.rejects(
          () =>
            hangingDigest.fetchOrQuery({
              url: 'http://hang.example.org/docs',
              allowedCidrs: '',
              timeoutMs: 120,
            }),
          (err) => err && err.code === 'FETCH_TIMEOUT',
        )
        assert.ok(Date.now() - tDns < 800, `hanging DNS took too long: ${Date.now() - tDns}ms`)
      } finally {
        await hangingDigest.dispose()
      }

      // 4. R2-I01: Zero AbortSignal listener leak across 15 sequential fetches sharing one signal!
      const sharedAc = new AbortController()
      for (let i = 0; i < 15; i++) {
        await digest.fetchOrQuery({
          url: `http://127.0.0.1:${httpPort}/p-${i}`,
          allowedCidrs: '127.0.0.1/32',
          signal: sharedAc.signal,
        })
      }
      assert.equal(
        getEventListeners(sharedAc.signal, 'abort').length,
        0,
        'AbortSignal must have ZERO lingering abort listeners after fetches complete!',
      )

      // 5. R2-I12 + Test #5: Immediate disk cache quota pruning (assert >=1 && <=2 to prevent zero-write false green!)
      const diskFiles = (await readdir(cacheDir)).filter((f) => /^web-[0-9a-f]{64}(?:-[0-9a-f]{16})?\.json$/.test(f))
      assert.ok(
        diskFiles.length >= 1 && diskFiles.length <= 2,
        `expected immediate disk cache pruning to 1..2 files, found ${diskFiles.length}`,
      )

      // 5b. Important-02: When quota unlink fails, service refuses to write a 3rd cache file (strict quota invariant!)
      const failUnlinkDir = await mkdtemp(join(tmpdir(), 'turbo-r4-unlinkfail-'))
      const strictDigest = new WebDigestService({
        cacheDir: failUnlinkDir,
        maxEntries: 2,
        unlinkImpl: async () => {
          throw new Error('EACCES simulated unlink failure')
        },
      })
      try {
        await strictDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/u1`, allowedCidrs: '127.0.0.1/32' })
        await strictDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/u2`, allowedCidrs: '127.0.0.1/32' })
        await strictDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/u3`, allowedCidrs: '127.0.0.1/32' })
        const surviving = (await readdir(failUnlinkDir)).filter((f) => /^web-[0-9a-f]{64}(?:-[0-9a-f]{16})?\.json$/.test(f))
        assert.equal(surviving.length, 2, 'must refuse writing 3rd cache file when eviction unlink fails!')
      } finally {
        await strictDigest.dispose()
        await rm(failUnlinkDir, { recursive: true, force: true })
      }

      // 5c. I13 residual (N01): Public IPv6 + `%` zone suffix (NOT fe80:: link-local!) MUST be rejected fail-closed!
      await assert.rejects(
        () =>
          validateFetchTargetUrl('http://zoned.example.org/doc', '', async () => [
            { address: '2606:4700:4700::1111%eth0', family: 6 },
          ]),
        (err) => err && err.code === 'SSRF_BLOCKED',
      )

      // 5d. I06: lstat failure during quota scan refuses writing new cache file, and 40-key churn bounds trackedDiskIndexSize + dispose clears!
      const lstatFailDir = await mkdtemp(join(tmpdir(), 'turbo-r5-lstatfail-'))
      const { lstat: realLstat } = await import('node:fs/promises')
      let failCacheLstat = false
      const lstatDigest = new WebDigestService({
        cacheDir: lstatFailDir,
        maxEntries: 2,
        lstatImpl: async (p, opts) => {
          if (failCacheLstat && String(p).includes('web-')) {
            throw new Error('EIO simulated lstat failure')
          }
          return realLstat(p, opts)
        },
      })
      try {
        await lstatDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/ls1`, allowedCidrs: '127.0.0.1/32' })
        failCacheLstat = true
        await lstatDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/ls2`, allowedCidrs: '127.0.0.1/32' })
        const lsFiles = (await readdir(lstatFailDir)).filter((f) => /^web-[0-9a-f]{64}(?:-[0-9a-f]{16})?\.json$/.test(f))
        assert.equal(lsFiles.length, 1, 'I06: lstat failure on existing cache file MUST refuse writing 2nd file!')
      } finally {
        await lstatDigest.dispose()
        await rm(lstatFailDir, { recursive: true, force: true })
      }

      const churnDir = await mkdtemp(join(tmpdir(), 'turbo-r5-churn-'))
      const churnDigest = new WebDigestService({ cacheDir: churnDir, maxEntries: 4 })
      try {
        for (let i = 0; i < 40; i++) {
          await churnDigest.fetchOrQuery({ url: `http://127.0.0.1:${httpPort}/churn-${i}`, allowedCidrs: '127.0.0.1/32' })
        }
        assert.ok(
          churnDigest.trackedDiskIndexSize <= 4,
          `I06: keyToDiskFile leaked across 40 evicted keys: size=${churnDigest.trackedDiskIndexSize}`,
        )
        await churnDigest.dispose()
        assert.equal(churnDigest.trackedDiskIndexSize, 0, 'I06: dispose() must clear keyToDiskFile to 0')
      } finally {
        await churnDigest.dispose()
        await rm(churnDir, { recursive: true, force: true })
      }

      // 5e. I05: Concurrent stale revalidation failure MUST NOT delete a freshly refreshed newer disk cache version!
      const raceDir = await mkdtemp(join(tmpdir(), 'turbo-r5-verrace-'))
      let hopLookupMode = 'ok'
      let releaseStaleReval = null
      const staleRevalEntered = new Promise((r) => {
        globalThis.__turboStaleRevalEntered = r
      })
      let staleGateArmed = false
      const verServer = createServer((req, res) => {
        if (req.url === '/v-jump') {
          res.writeHead(302, { location: `http://vhop.example.org:${verServer.address().port}/v-final` })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<h1>Fresh Version</h1><p>must survive stale eviction</p>')
      })
      await new Promise((r) => verServer.listen(0, '127.0.0.1', r))
      const raceDigest = new WebDigestService({
        cacheDir: raceDir,
        lookupImpl: async (host) => {
          if (host === 'vhop.example.org' && staleGateArmed) {
            staleGateArmed = false
            globalThis.__turboStaleRevalEntered?.()
            await new Promise((r) => {
              releaseStaleReval = r
            })
            return [{ address: '169.254.169.254', family: 4 }]
          }
          if (host === 'vhop.example.org' && hopLookupMode === 'bad') {
            return [{ address: '169.254.169.254', family: 4 }]
          }
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })
      try {
        const vUrl = `http://vstart.example.org:${verServer.address().port}/v-jump`
        // Populate V1 cache
        await raceDigest.fetchOrQuery({ url: vUrl, allowedCidrs: '127.0.0.1/32' })
        const filesAfterV1 = (await readdir(raceDir)).filter((f) => /^web-[0-9a-f]{64}-[0-9a-f]{16}\.json$/.test(f))
        assert.equal(filesAfterV1.length, 1)

        // Start Req A (hits V1, pauses inside revalidateCachedPageChain)
        staleGateArmed = true
        const reqAPromise = raceDigest.fetchOrQuery({ url: vUrl, allowedCidrs: '127.0.0.1/32' })
        await staleRevalEntered

        // While Req A is paused revalidating V1, Req B refreshes and writes V2!
        hopLookupMode = 'ok'
        await raceDigest.fetchOrQuery({ url: vUrl, refresh: true, allowedCidrs: '127.0.0.1/32' })
        const filesAfterV2 = (await readdir(raceDir)).filter((f) => /^web-[0-9a-f]{64}-[0-9a-f]{16}\.json$/.test(f))
        assert.equal(filesAfterV2.length, 1)
        const v2File = filesAfterV2[0]
        assert.notEqual(v2File, filesAfterV1[0], 'refresh must write a distinct versioned filename')

        // Now switch hopLookupMode='bad' so Req A's post-eviction re-fetch also fails with SSRF_BLOCKED
        // (so Req A does NOT write a V3), then release Req A -> its V1 eviction MUST NOT delete V2!
        hopLookupMode = 'bad'
        releaseStaleReval()
        await assert.rejects(() => reqAPromise, (err) => err && err.code === 'SSRF_BLOCKED')
        const filesAfterReqA = (await readdir(raceDir)).filter((f) => /^web-[0-9a-f]{64}-[0-9a-f]{16}\.json$/.test(f))
        assert.deepEqual(filesAfterReqA, [v2File], 'I05: stale V1 eviction MUST NEVER delete newer V2 cache file!')
      } finally {
        delete globalThis.__turboStaleRevalEntered
        verServer.close()
        await raceDigest.dispose()
        await rm(raceDir, { recursive: true, force: true })
      }
    } finally {
      await digest.dispose()
    }

    // 6. R2-I07: HTML converter fixes (raw-text </scriptx> boundary, code blank lines, surrogate/prototype entities, 10k mismatched tags)
    const rawBound = htmlToStructuredMarkdown('<script>const x = "</scriptx>LEAKED";</script><p>SAFE_TEXT</p>', 'text/html')
    assert.ok(rawBound.markdown.includes('SAFE_TEXT'))
    assert.equal(rawBound.markdown.includes('LEAKED'), false, '</scriptx> must NOT prematurely terminate <script>')

    const codeBlank = htmlToStructuredMarkdown('<pre><code>lineA\n\n\n\nlineB</code></pre>', 'text/html')
    assert.ok(codeBlank.markdown.includes('lineA\n\n\n\nlineB'), 'blank lines inside <pre><code> must be preserved verbatim')

    const entitySafe = htmlToStructuredMarkdown('<p>&#xD800;&#55296;&#xDFFF;&toString;&constructor;</p>', 'text/html')
    for (let i = 0; i < entitySafe.markdown.length; i++) {
      const code = entitySafe.markdown.charCodeAt(i)
      assert.ok(code < 0xd800 || code > 0xdfff, `surrogate code unit leaked in entity decode: 0x${code.toString(16)}`)
    }
    assert.equal(entitySafe.markdown.includes('function toString'), false)
    assert.equal(entitySafe.markdown.includes('function Object'), false)

    const mismatchHtml = `<main><p>ok</p>${'</main></article>'.repeat(5000)}</main>`
    const tHtml = Date.now()
    const mm = htmlToStructuredMarkdown(mismatchHtml, 'text/html')
    assert.ok(Date.now() - tHtml < 200, `10k mismatched closing tags took too long: ${Date.now() - tHtml}ms`)
    assert.ok(mm.markdown.includes('ok'))

    // 7. R2-I12: sora_turbo_fetch budgets oversized 5 KiB <title> within maxOutputBytes & truncates title!
    const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-title-'))
    const host = createMockHost({ workspaceRoot: ws })
    const handle = apply(host.ctx, {
      enabled: true,
      allowWebDigest: true,
      webAllowedCidrs: '127.0.0.1/32',
      maxOutputBytes: 4096,
      helperBin: compiledHelperBin,
      allowDirectExec: true,
    })
    try {
      const fetchDef = host.registeredTools.get('sora_turbo_fetch').def
      const out = await fetchDef.execute(
        { url: `http://127.0.0.1:${httpPort}/long-title` },
        { name: 'sora_turbo_fetch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
      )
      assert.ok(Buffer.byteLength(out.title, 'utf8') <= 256, `expected oversized title truncated <=256B, got ${Buffer.byteLength(out.title, 'utf8')}`)
      assert.equal(out.truncated, true)
      const totalJsonBytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
      assert.ok(totalJsonBytes <= 4096, `Important-04: total JSON.stringify(out) exceeded 4096B (got ${totalJsonBytes}B)`)
      // I08: Zero ANSI/OSC ESC residue in BOTH returned content AND spill file!
      assert.equal(out.content.includes('\x1b'), false, 'I08: secondary truncated content must have ZERO ESC residue!')
      if (out.spillPath) {
        const spilled = await readFile(out.spillPath, 'utf8')
        assert.equal(spilled.includes('\x1b'), false, 'I08: web spill file must have ZERO ESC residue!')
      }

      // I08: Extreme long spillPath must be dropped so total JSON.stringify(out) STILL stays <= maxOutputBytes!
      const deepSpillBase = await mkdtemp(join(tmpdir(), 'turbo-deep-spill-'))
      let deepDir = deepSpillBase
      for (let d = 0; d < 20; d++) {
        deepDir = join(deepDir, `segment-${d}-${'p'.repeat(18)}`)
      }
      await mkdir(deepDir, { recursive: true, mode: 0o700 })
      const tinyBudgetHost = createMockHost({ workspaceRoot: ws })
      const tinyHandle = apply(tinyBudgetHost.ctx, {
        enabled: true,
        allowWebDigest: true,
        webAllowedCidrs: '127.0.0.1/32',
        maxOutputBytes: 4096,
        spillDir: deepDir,
        helperBin: compiledHelperBin,
      })
      try {
        const tinyFetch = tinyBudgetHost.registeredTools.get('sora_turbo_fetch').def
        const tinyOut = await tinyFetch.execute(
          { url: `http://127.0.0.1:${httpPort}/long-title` },
          { name: 'sora_turbo_fetch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
        )
        const tinyJsonBytes = Buffer.byteLength(JSON.stringify(tinyOut), 'utf8')
        assert.ok(tinyJsonBytes <= 4096, `I08: extreme spillPath pushed JSON over 4096B (${tinyJsonBytes}B)`)
      } finally {
        await tinyHandle.dispose()
        await rm(deepSpillBase, { recursive: true, force: true })
      }

      // Important-04 (Test #6): batch top-level truncated MUST reflect child scan truncation AND exec stdoutTruncated!
      for (let i = 0; i < 5; i++) {
        await writeFile(join(ws, `f-${i}.txt`), `file ${i}\n`, 'utf8')
      }
      const batchDef = host.registeredTools.get('sora_turbo_batch').def
      const childTruncOut = await batchDef.execute(
        { jobs: [{ id: 'tiny-scan', op: 'scan', maxEntries: 1 }] },
        { name: 'sora_turbo_batch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
      )
      assert.equal(childTruncOut.results[0].data.truncated, true)
      assert.equal(childTruncOut.truncated, true, 'top-level batch truncated must merge child data.truncated!')

      host.setPreset('danger-full-access')
      host.setSandboxMode('danger-full-access')
      const execTruncOut = await batchDef.execute(
        {
          jobs: [
            {
              id: 'trunc-stdout',
              op: 'exec',
              program: process.execPath,
              args: ['-e', 'process.stdout.write("A".repeat(4096))'],
              maxOutputBytes: 512,
            },
          ],
        },
        { name: 'sora_turbo_batch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
      )
      assert.equal(execTruncOut.results[0].data.stdoutTruncated, true)
      assert.equal(execTruncOut.truncated, true, 'top-level batch truncated must merge child stdoutTruncated!')

      // Important-05 (Test #8): execute() validates rawArgs BEFORE config override/syncConfig & enforces safe integers!
      await assert.rejects(
        () =>
          batchDef.execute(
            { jobs: [{ id: 's1', op: 'scan' }], maxParallel: 'bad' },
            { name: 'sora_turbo_batch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
          ),
        /INVALID_REQUEST|safe integer/i,
      )
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'read', path: 'f-0.txt', startLine: 1.5 }] }), false)
      await assert.rejects(
        () =>
          batchDef.execute(
            { jobs: [{ id: 'r1', op: 'read', path: 'f-0.txt', startLine: 1.5 }] },
            { name: 'sora_turbo_batch', arguments: {}, agent: { session: { id: 's', header: { cwd: ws } } }, signal: new AbortController().signal },
          ),
        /INVALID_REQUEST|safe integer/i,
      )
    } finally {
      await handle.dispose()
      await rm(ws, { recursive: true, force: true })
    }
  } finally {
    upgradeServer.close()
    httpServer.close()
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('R2-I05 (Test #7): Controlled hanging mkdtemp + dispose() race leaves zero orphan dir and refuses world-writable spill dir', async () => {
  // 1. Real deterministic race: mkdtemp hangs until dispose() has been invoked (initCalls === 1)!
  let initCalls = 0
  let createdDirPath = ''
  let releaseMkdtemp = null
  const mkdtempEntered = new Promise((resolveEntered) => {
    const gatedMkdtemp = async (prefix) => {
      initCalls += 1
      resolveEntered()
      await new Promise((r) => {
        releaseMkdtemp = r
      })
      createdDirPath = await mkdtemp(prefix)
      return createdDirPath
    }
    globalThis.__turboTestGatedMkdtemp = gatedMkdtemp
  })
  const mgr = new PrivateSpillManager(undefined, { mkdtempImpl: globalThis.__turboTestGatedMkdtemp })
  delete globalThis.__turboTestGatedMkdtemp

  const writePromise = mgr.writeSpill('race', 'payload-content-for-race')
  await mkdtempEntered
  assert.equal(initCalls, 1, 'mkdtemp must be actively in-flight when dispose() starts')
  const disposePromise = mgr.dispose()
  releaseMkdtemp()
  const [maybePath] = await Promise.all([writePromise, disposePromise])
  assert.equal(maybePath, null, 'writeSpill racing with dispose() must return null')
  assert.equal(mgr.activeDir, null)
  assert.ok(createdDirPath.length > 0, 'gated mkdtemp must have created a real dir to test cleanup')
  await assert.rejects(() => access(createdDirPath), 'dir created during concurrent dispose() must be deleted from disk!')

  // 2. I06: When eviction unlink fails, spill manager strictly caps at MAX_SPILL_FILES (64) and refuses 65th file!
  const quotaSpillDir = await mkdtemp(join(tmpdir(), 'turbo-spill-quota-'))
  try {
    const quotaMgr = new PrivateSpillManager(quotaSpillDir, {
      unlinkImpl: async () => {
        throw new Error('EACCES simulated spill unlink failure')
      },
    })
    for (let i = 0; i < 64; i++) {
      const p = await quotaMgr.writeSpill(`f${i}`, `payload-${i}`)
      assert.ok(p, `expected spill file #${i + 1} within 64 limit to succeed`)
    }
    const denied65 = await quotaMgr.writeSpill('f64', 'must-be-refused')
    assert.equal(denied65, null, 'I06: 65th spill file MUST be refused when unlink fails!')
    const spillFiles = (await readdir(quotaSpillDir)).filter((f) => /^spill-.*\.txt$/.test(f))
    assert.equal(spillFiles.length, 64, 'I06: disk spill file count must strictly remain 64')
  } finally {
    await rm(quotaSpillDir, { recursive: true, force: true })
  }

  // 3. Non-Windows rejects 0777 world-writable explicit spillDir
  if (process.platform !== 'win32') {
    const looseDir = await mkdtemp(join(tmpdir(), 'turbo-loose-spill-'))
    try {
      await chmod(looseDir, 0o777)
      const looseMgr = new PrivateSpillManager(looseDir)
      const path = await looseMgr.writeSpill('bad', 'data')
      assert.equal(path, null, 'must refuse world-writable 0777 spill directory!')
    } finally {
      await chmod(looseDir, 0o700).catch(() => {})
      await rm(looseDir, { recursive: true, force: true })
    }
  }
})

test('R2-I08: Failed or stale configure sync refuses batch dispatch with CONFIG_SYNC_FAILED and terminates stale helper', async () => {
  if (process.platform === 'win32') return
  const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-i08-'))
  const badCfgHelper = join(ws, 'bad-cfg-helper.sh')
  await writeFile(join(ws, 'x.txt'), 'hello\n', 'utf8')
  await writeFile(
    badCfgHelper,
    `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 1, cache: { enabled: true, maxBytes: 16777216, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'configure') {
    // Reject live config sync to verify host does NOT silently continue with stale helper!
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'INVALID_REQUEST', message: 'simulated configure failure' } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { entries: [], truncated: false } }) + '\\n');
});
`,
    'utf8',
  )
  await chmod(badCfgHelper, 0o700)

  const cacheMaxMb = makeVolatile(16)
  const host = createMockHost({ workspaceRoot: ws })
  const handle = apply(host.ctx, { enabled: true, cacheMaxMb, helperBin: badCfgHelper })
  const session = { id: 'sess-i08', header: { cwd: ws } }

  try {
    // Warm up the helper so child process is running
    await handle.helperClient.ping()
    const stalePid = handle.helperClient.lastSpawnedPid
    assert.ok(stalePid && stalePid > 0)

    // Mutate config so syncConfig() MUST succeed before dispatching next batch!
    cacheMaxMb.set(0)
    const batchDef = host.registeredTools.get('sora_turbo_batch').def
    await assert.rejects(
      () =>
        batchDef.execute(
          { jobs: [{ id: 's1', op: 'scan' }] },
          { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
        ),
      /CONFIG_SYNC_FAILED/i,
    )

    // Stale helper process must have been terminated on configure failure!
    await new Promise((r) => setTimeout(r, 80))
    let alive = false
    try {
      process.kill(stalePid, 0)
      alive = true
    } catch {
      alive = false
    }
    assert.equal(alive, false, `stale helper pid ${stalePid} must be killed after configure failure`)

    // Important-03 (Test #8): Over-advanced configGeneration ACK (99 != expected 2) MUST also be rejected & kill helper!
    const aheadHelper = join(ws, 'ahead-cfg-helper.sh')
    await writeFile(
      aheadHelper,
      `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 1, cache: { enabled: true, maxBytes: 16777216, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'configure') {
    // Deliberately return over-advanced generation 99 instead of exact targetGen!
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 99, cache: { enabled: false, maxBytes: 0, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
});
`,
      'utf8',
    )
    await chmod(aheadHelper, 0o700)
    const aheadCache = makeVolatile(16)
    const aheadHost = createMockHost({ workspaceRoot: ws })
    const aheadHandle = apply(aheadHost.ctx, { enabled: true, cacheMaxMb: aheadCache, helperBin: aheadHelper })
    try {
      await aheadHandle.helperClient.ping()
      const aheadPid = aheadHandle.helperClient.lastSpawnedPid
      assert.ok(aheadPid && aheadPid > 0)
      aheadCache.set(0)
      const aheadBatch = aheadHost.registeredTools.get('sora_turbo_batch').def
      await assert.rejects(
        () =>
          aheadBatch.execute(
            { jobs: [{ id: 's-ahead', op: 'scan' }] },
            { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
          ),
        /CONFIG_SYNC_FAILED/i,
      )
      // N03: Confirm over-advanced ACK helper was actually terminated!
      await new Promise((r) => setTimeout(r, 80))
      let aheadAlive = false
      try {
        process.kill(aheadPid, 0)
        aheadAlive = true
      } catch {
        aheadAlive = false
      }
      assert.equal(aheadAlive, false, `over-advanced ACK helper pid ${aheadPid} must be terminated`)
    } finally {
      await aheadHandle.dispose()
    }

    // N03: Low-generation ACK (0 < expected 2) MUST also be rejected & terminate helper!
    const lowHelper = join(ws, 'low-cfg-helper.sh')
    await writeFile(
      lowHelper,
      `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 1, cache: { enabled: true, maxBytes: 16777216, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'configure') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 1, cache: { enabled: true, maxBytes: 16777216, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
});
`,
      'utf8',
    )
    await chmod(lowHelper, 0o700)
    const lowCache = makeVolatile(16)
    const lowHost = createMockHost({ workspaceRoot: ws })
    const lowHandle = apply(lowHost.ctx, { enabled: true, cacheMaxMb: lowCache, helperBin: lowHelper })
    try {
      await lowHandle.helperClient.ping()
      const lowPid = lowHandle.helperClient.lastSpawnedPid
      lowCache.set(0)
      const lowBatch = lowHost.registeredTools.get('sora_turbo_batch').def
      await assert.rejects(
        () =>
          lowBatch.execute(
            { jobs: [{ id: 's-low', op: 'scan' }] },
            { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
          ),
        /CONFIG_SYNC_FAILED/i,
      )
      await new Promise((r) => setTimeout(r, 80))
      let lowAlive = false
      try { process.kill(lowPid, 0); lowAlive = true } catch { lowAlive = false }
      assert.equal(lowAlive, false, `low-gen ACK helper pid ${lowPid} must be terminated`)
    } finally {
      await lowHandle.dispose()
    }

    // I07 (N03): Cancelled but unconfirmed in-flight `exec` followed by configure failure MUST close stdin
    // first for clean EOF grace teardown instead of immediate SIGKILL!
    const eofMarker = join(ws, 'stdin-eof-seen.txt')
    const graceHelper = join(ws, 'grace-cfg-helper.sh')
    await writeFile(
      graceHelper,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, data: { pong: true, version: '2.1.0', platform: process.platform, arch: process.arch, numCpu: 4, defaultWorkers: 4, maxWorkers: 8, configGeneration: 1, cache: { enabled: true, maxBytes: 16777216, bytes: 0, entries: 0, hits: 0, misses: 0 } } }) + '\\n');
    return;
  }
  if (req.op === 'exec') {
    // Deliberately do NOT reply yet so exec remains unconfirmed even after caller aborts!
    return;
  }
  if (req.op === 'configure') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'INVALID_REQUEST', message: 'fail configure' } }) + '\\n');
    return;
  }
});
rl.on('close', () => {
  fs.writeFileSync(${JSON.stringify(eofMarker)}, 'GRACEFUL_EOF_OK', 'utf8');
  process.exit(0);
});
`,
      'utf8',
    )
    await chmod(graceHelper, 0o700)
    const graceClient = new TurboHelperClient({ helperBin: graceHelper })
    try {
      await graceClient.ping()
      const execAc = new AbortController()
      const execPromise = graceClient.call('exec', ws, { program: '/bin/sleep', args: ['10'] }, { signal: execAc.signal })
      execPromise.catch(() => {})
      // Yield so exec frame is dispatched, then cancel caller while helper has NOT replied yet!
      await new Promise((r) => setTimeout(r, 30))
      execAc.abort(new Error('cancel unconfirmed exec'))
      await assert.rejects(() => execPromise, (err) => err && err.code === 'CANCELLED')

      // Now trigger configure failure -> MUST take graceful stdin.end() path and let helper observe EOF!
      await assert.rejects(
        () => graceClient.syncConfig(0, 4),
        (err) => err && (err.code === 'INVALID_REQUEST' || err.code === 'CONFIG_SYNC_FAILED'),
      )
      assert.equal(await readFile(eofMarker, 'utf8'), 'GRACEFUL_EOF_OK', 'I07: unconfirmed cancelled exec must trigger graceful stdin EOF before SIGKILL!')
    } finally {
      await graceClient.close()
    }
  } finally {
    await handle.dispose()
    await rm(ws, { recursive: true, force: true })
  }
})

test('R2-I11 & R2-I12: Explicit missing outline targets fail job & block after on Go+Node, and budgetStructuredResults caps serialized JSON bytes', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-r2-i11-'))
  try {
    await writeFile(join(ws, 'ok.txt'), 'ok\n', 'utf8')
    const session = { id: 'sess-i11', header: { cwd: ws } }

    for (const [label, helperBin] of [
      ['go-helper', compiledHelperBin],
      ['node-fallback', join(ws, 'missing-helper')],
    ]) {
      const host = createMockHost({ workspaceRoot: ws })
      const handle = apply(host.ctx, {
        enabled: true,
        helperBin,
        allowUnpinnedNodeFallback: label === 'node-fallback',
      })
      try {
        const batchDef = host.registeredTools.get('sora_turbo_batch').def
        const res = await batchDef.execute(
          {
            jobs: [
              { id: 'o-miss', op: 'outline', paths: ['does-not-exist.ts'] },
              { id: 'after-miss', op: 'scan', after: ['o-miss'] },
            ],
          },
          { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
        )
        const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
        assert.equal(byId['o-miss'].status, 'error', `[${label}] explicit missing outline target must fail job`)
        assert.equal(byId['after-miss'].status, 'skipped', `[${label}] dependent after job must be skipped`)
        assert.equal(res.ok, false, `[${label}] top-level ok must be false`)
      } finally {
        await handle.dispose()
      }
    }

    // R2-I12: Post-serialization JSON byte cap in budgetStructuredResults
    const verboseOutcomes = Array.from({ length: 16 }, (_, i) => ({
      id: `job-${i}-${'x'.repeat(24)}`,
      op: 'exec',
      engine: 'go-helper',
      status: 'ok',
      durationMs: 12,
      data: { stdout: 'S'.repeat(2000), stderr: 'E'.repeat(1000), exitCode: 0 },
    }))
    const budgeted = budgetStructuredResults(verboseOutcomes, 512)
    assert.equal(budgeted.structuredTruncated, true)
    const serializedBytes = Buffer.byteLength(JSON.stringify(budgeted.results), 'utf8')
    assert.ok(serializedBytes <= 512, `expected serialized JSON <= 512B, got ${serializedBytes}B`)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})


test('Composer quick-toggle lightning button: 3 states, in-flight anti-double-click lock, two-way sync with settings, and zero listener leak', async () => {
  const prevReact = globalThis.__DSH_TEST_REACT__
  const prevFetch = globalThis.fetch
  const prevWindow = globalThis.window

  let snap = {
    status: 'ready',
    writable: true,
    value: { enabled: false, maxParallel: 4, cacheMaxMb: 16, maxOutputBytes: 12288 },
  }
  const subscribers = new Set()
  const setCalls = []
  let pendingResolve = null
  let helperOnline = true
  const dispatchedEvents = []
  const winListeners = new Map()

  globalThis.window = {
    dispatchEvent(ev) {
      dispatchedEvents.push(ev)
      for (const fn of winListeners.get(ev.type) ?? []) fn(ev)
      return true
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
  }

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        helper: { configured: true, online: helperOnline, version: '2.1.0', platform: 'darwin', arch: 'arm64', numCpu: 8, latencyMs: 1 },
      }
    },
  })

  const form = {
    getSnapshot: () => snap,
    subscribe(fn) {
      subscribers.add(fn)
      return () => subscribers.delete(fn)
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

  const createHookHarness = () => {
    const stateCells = []
    const effectCleanups = []
    let hookCursor = 0
    let mounted = false
    return {
      beginRender() {
        hookCursor = 0
      },
      useState(init) {
        const idx = hookCursor++
        if (!(idx in stateCells)) {
          stateCells[idx] = typeof init === 'function' ? init() : init
        }
        return [stateCells[idx], (next) => {
          stateCells[idx] = typeof next === 'function' ? next(stateCells[idx]) : next
        }]
      },
      useEffect(effect) {
        if (!mounted) {
          const cleanup = effect()
          if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        }
      },
      finishRender() {
        mounted = true
      },
      useCallback(fn) {
        return fn
      },
      unmount() {
        for (const fn of effectCleanups) fn()
        effectCleanups.length = 0
      },
    }
  }

  let activeHarness = null
  globalThis.__DSH_TEST_REACT__ = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState: (init) => activeHarness.useState(init),
    useEffect: (effect) => activeHarness.useEffect(effect),
    useCallback: (fn) => activeHarness.useCallback(fn),
  }

  const mockCtx = {
    locale: { getSnapshot: () => ({ active: 'zh' }) },
    configForms: { get: () => form },
    slots: { inject: (_n, f) => f(), register: () => () => {} },
  }

  const hub = createTurboModeSyncHub(form)
  const ComposerToggle = createTurboModeComposerToggle(mockCtx, hub)
  const SettingsSection = createTurboModeSettingsSection(mockCtx, form, hub)
  const toggleHarness = createHookHarness()
  const settingsHarness = createHookHarness()

  const renderToggle = () => {
    activeHarness = toggleHarness
    toggleHarness.beginRender()
    const tree = ComposerToggle()
    toggleHarness.finishRender()
    return tree
  }
  const renderSettings = () => {
    activeHarness = settingsHarness
    settingsHarness.beginRender()
    const tree = SettingsSection()
    settingsHarness.finishRender()
    return tree
  }

  try {
    // Verify CSS contains explicit native button reset (anti-WebView2 1px black border) and instant custom tooltip
    assert.ok(COMPOSER_TOGGLE_CSS.includes('appearance:none'))
    assert.ok(COMPOSER_TOGGLE_CSS.includes('-webkit-appearance:none'))
    assert.ok(COMPOSER_TOGGLE_CSS.includes('border:1px solid transparent'))
    assert.ok(COMPOSER_TOGGLE_CSS.includes('box-shadow:none'))
    assert.ok(COMPOSER_TOGGLE_CSS.includes('.dsh-tm-tooltip{'))
    assert.ok(MODEL_POPOVER_CSS.includes('html[data-motion="off"] .dsh-ump-spinner'))
    assert.ok(COMPOSER_TOGGLE_CSS.includes('pointer-events:none'))

    const unwrapToggle = (tree) => {
      assert.equal(tree.type, 'span')
      assert.equal(tree.props['data-turbo-wrap'], 'composer')
      const [btn, tooltip] = tree.children
      return { btn, tooltip }
    }
    const collectText = (node) => {
      if (node == null || typeof node === 'boolean') return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(collectText).join('')
      return (node.children ?? []).map(collectText).join('')
    }

    // 1. Initial mount: OFF state, aria-pressed=false, NO native title, custom role=tooltip present
    let toggleTree = renderToggle()
    renderSettings()
    await new Promise((r) => setImmediate(r))
    toggleTree = renderToggle()
    let { btn, tooltip } = unwrapToggle(toggleTree)

    assert.equal(btn.type, 'button')
    assert.equal(btn.props.type, 'button')
    assert.equal(btn.props['aria-pressed'], false)
    assert.equal(btn.props['data-turbo-state'], 'off')
    assert.equal(btn.props.title, undefined, 'must not set native title to avoid slow/duplicate OS tooltip')
    assert.equal(btn.props['aria-label'], '狂暴模式（已关闭）· 点击开启多命令并发加速')
    assert.equal(tooltip.props.role, 'tooltip')
    assert.equal(btn.props['aria-describedby'], tooltip.props.id)
    assert.ok(collectText(tooltip).includes('狂暴模式'))
    assert.ok(collectText(tooltip).includes('已关闭'))
    assert.ok(collectText(tooltip).includes('并行执行只读查询与命令，加快多文件分析速度'))
    assert.ok(collectText(tooltip).includes('点击开启'))
    assert.equal(subscribers.size, 1, 'shared hub should hold a single ref-counted form subscription')

    // 2. Click composer button -> anti-double-click lock blocks second click while in-flight
    btn.props.onClick()
    btn.props.onClick()
    assert.equal(setCalls.length, 1, 'in-flight lock must ignore rapid double click')
    assert.deepEqual(setCalls[0], ['enabled', true])

    // While in-flight, button is disabled and marks data-turbo-inflight="true"
    const { btn: inFlightBtn } = unwrapToggle(renderToggle())
    assert.equal(inFlightBtn.props.disabled, true)
    assert.equal(inFlightBtn.props['data-turbo-inflight'], 'true')

    // Resolve toggle -> both composer toggle & settings section sync to enabled=true
    pendingResolve(true)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    ;({ btn, tooltip } = unwrapToggle(renderToggle()))
    assert.equal(btn.props['aria-pressed'], true)
    assert.equal(btn.props['data-turbo-state'], 'on')
    assert.equal(btn.props['aria-label'], '狂暴模式（已开启 · 4 并发 · Go 引擎在线）· 点击关闭')
    assert.ok(collectText(tooltip).includes('已开启 · 4 并发'))
    assert.ok(collectText(tooltip).includes('点击关闭 · Go 引擎在线'))
    assert.ok(dispatchedEvents.some((e) => e.type === TURBO_STATE_EVENT && e.detail.enabled === true))

    // 3. Settings changes maxParallel to 8 -> composer tooltip updates live without reload
    const pMax = hub.setField('maxParallel', 8)
    pendingResolve(true)
    await pMax
    await new Promise((r) => setImmediate(r))
    ;({ btn, tooltip } = unwrapToggle(renderToggle()))
    assert.equal(btn.props['aria-label'], '狂暴模式（已开启 · 8 并发 · Go 引擎在线）· 点击关闭')
    assert.ok(collectText(tooltip).includes('已开启 · 8 并发'))

    // 4. Helper offline -> degraded state + offline dot + clear offline tooltip
    helperOnline = false
    await hub.refreshStatus()
    ;({ btn, tooltip } = unwrapToggle(renderToggle()))
    assert.equal(btn.props['data-turbo-state'], 'degraded')
    assert.equal(btn.props['aria-label'], '狂暴模式（已开启 · Go 引擎离线）· 点击关闭')
    assert.ok(collectText(tooltip).includes('引擎离线'))
    assert.ok(collectText(tooltip).includes('Go 引擎离线'))
    assert.ok(
      btn.children.some((c) => c && typeof c === 'object' && c.props?.['data-turbo-offline-dot'] === 'true'),
      'offline helper must render subtle offline indicator dot',
    )

    // 5. Bilingual tooltip formatting check (en)
    assert.equal(
      formatComposerToggleTooltip('en', {
        status: 'ready',
        writable: true,
        enabled: true,
        maxParallel: 8,
        helperOnline: true,
        inFlight: false,
      }),
      'Turbo Mode (On · 8 workers · Go Engine Online) · Click to disable',
    )

    // 6. Unmount all components -> zero form or window listener leaks
    toggleHarness.unmount()
    settingsHarness.unmount()
    assert.equal(subscribers.size, 0, 'form subscription must be released when all views unmount')
    assert.equal(winListeners.get(TURBO_STATE_EVENT)?.size ?? 0, 0, 'window event listener must be released')
    hub.dispose()
  } finally {
    globalThis.fetch = prevFetch
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('Onboarding dismissal persists across restarts in $DSH_HOME even when localStorage is empty (fail-closed CSRF + no first-frame flash)', async () => {
  const {
    API_ONBOARDING_DISMISS_PATH,
    API_STATUS_PATH,
    TURBO_CSRF_HEADER,
    TURBO_CUSTOM_HEADER,
    TurboCsrfStore,
    TurboUiStateStore,
    createTurboOnboardingDismissHandler,
    createTurboStatusHandler,
  } = await import('../src/index.ts')
  const { createTurboModeSyncHub } = await import('../src/client/index.ts')

  const stateDir = await mkdtemp(join(tmpdir(), 'turbo-onboard-state-'))
  const prevFetch = globalThis.fetch
  const prevLocalStorage = globalThis.localStorage
  try {
    const uiStore = new TurboUiStateStore(stateDir)
    const csrfStore = new TurboCsrfStore()
    const ownerPeer = { id: 'owner-onboard-1', principal: { kind: 'owner' } }
    const helperStub = { getStatus: async () => ({ configured: true, online: true }) }
    const statusHandler = createTurboStatusHandler(
      () => ({ admit: () => ({ peer: ownerPeer }) }),
      () => ({
        enabled: false,
        maxParallel: 4,
        cacheMaxMb: 16,
        maxOutputBytes: 12288,
        allowDirectExec: false,
        allowWebDigest: false,
        webAllowedCidrs: '',
        guardReadonlyShell: false,
      }),
      helperStub,
      uiStore,
      csrfStore,
    )
    const dismissHandler = createTurboOnboardingDismissHandler(
      () => ({ admit: () => ({ peer: ownerPeer }) }),
      uiStore,
      csrfStore,
      'http:',
    )

    const callHandler = async (handler, { method = 'GET', headers = {} } = {}) => {
      let statusCode = 200
      const respHeaders = {}
      let bodyText = ''
      const req = { method, headers: { host: '127.0.0.1:41234', ...headers } }
      const res = {
        writableEnded: false,
        writeHead(s, h) {
          statusCode = s
          for (const [k, v] of Object.entries(h ?? {})) respHeaders[k.toLowerCase()] = v
        },
        end(p) {
          bodyText = p ? String(p) : ''
          res.writableEnded = true
        },
      }
      await handler(req, res)
      return { status: statusCode, headers: respHeaders, json: bodyText ? JSON.parse(bodyText) : null }
    }

    // 1. Fresh install: GET /status requires custom header + same-origin metadata and issues CSRF token
    const badStatusNoHdr = await callHandler(statusHandler)
    assert.equal(badStatusNoHdr.status, 403)
    const badStatusCrossOrigin = await callHandler(statusHandler, {
      headers: { [TURBO_CUSTOM_HEADER]: '1', origin: 'http://evil.example' },
    })
    assert.equal(badStatusCrossOrigin.status, 403)
    const badStatusInvalidHost = await callHandler(statusHandler, {
      headers: { host: 'bad host!!', [TURBO_CUSTOM_HEADER]: '1' },
    })
    assert.equal(badStatusInvalidHost.status, 403)

    const st1 = await callHandler(statusHandler, {
      headers: { [TURBO_CUSTOM_HEADER]: '1', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(st1.status, 200)
    assert.equal(st1.json.onboardingDismissed, false)
    const csrfToken = st1.json.csrfToken
    assert.ok(typeof csrfToken === 'string' && csrfToken.length > 10)

    // 2. Fail-closed checks on POST /onboarding/dismiss (missing CSRF / Origin / custom header -> 403)
    const badNoOrigin = await callHandler(dismissHandler, {
      method: 'POST',
      headers: { [TURBO_CUSTOM_HEADER]: '1', [TURBO_CSRF_HEADER]: csrfToken },
    })
    assert.equal(badNoOrigin.status, 403)
    const badNoCsrf = await callHandler(dismissHandler, {
      method: 'POST',
      headers: { [TURBO_CUSTOM_HEADER]: '1', origin: 'http://127.0.0.1:41234' },
    })
    assert.equal(badNoCsrf.status, 403)
    assert.equal(uiStore.getState().onboardingDismissed, false)

    // 3. Valid POST /onboarding/dismiss persists atomically to disk
    const okDismiss = await callHandler(dismissHandler, {
      method: 'POST',
      headers: {
        [TURBO_CUSTOM_HEADER]: '1',
        [TURBO_CSRF_HEADER]: csrfToken,
        origin: 'http://127.0.0.1:41234',
      },
    })
    assert.equal(okDismiss.status, 200)
    assert.equal(okDismiss.json.onboardingDismissed, true)

    // 4. Simulated app restart: brand new TurboUiStateStore reading same $DSH_HOME dir + brand new empty localStorage!
    const restartedStore = new TurboUiStateStore(stateDir)
    assert.equal(restartedStore.getState().onboardingDismissed, true, 'must persist across restarts on disk')

    const emptyStorage = new Map()
    globalThis.localStorage = {
      getItem: (k) => (emptyStorage.has(k) ? emptyStorage.get(k) : null),
      setItem: (k, v) => emptyStorage.set(k, String(v)),
      removeItem: (k) => emptyStorage.delete(k),
    }

    // Client hub starts in 'loading' (zero first-frame flash!) and resolves to 'dismissed' from backend even with empty localStorage!
    const restartedStatusHandler = createTurboStatusHandler(
      () => ({ admit: () => ({ peer: ownerPeer }) }),
      () => ({
        enabled: false,
        maxParallel: 4,
        cacheMaxMb: 16,
        maxOutputBytes: 12288,
        allowDirectExec: false,
        allowWebDigest: false,
        webAllowedCidrs: '',
        guardReadonlyShell: false,
      }),
      helperStub,
      restartedStore,
      csrfStore,
    )

    function strictFetch(input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      assert.ok(String(input).includes(API_STATUS_PATH) || String(input).includes(API_ONBOARDING_DISMISS_PATH))
      const rawHeaders = init?.headers ?? {}
      const lowerHeaders = {}
      for (const [k, v] of Object.entries(rawHeaders)) lowerHeaders[k.toLowerCase()] = v
      assert.equal(lowerHeaders[TURBO_CUSTOM_HEADER], '1', 'client GET /status must carry custom header')
      return callHandler(restartedStatusHandler, { headers: lowerHeaders }).then(
        (r) => new Response(JSON.stringify(r.json), { status: r.status, headers: r.headers }),
      )
    }
    globalThis.fetch = strictFetch

    const mockForm = {
      getSnapshot: () => ({ status: 'ready', writable: true, value: { enabled: false, maxParallel: 4 } }),
      subscribe: () => () => {},
      set: async () => true,
    }
    const hub = createTurboModeSyncHub(mockForm)
    assert.equal(hub.getState().onboardingState, 'loading', 'must stay hidden (loading) before backend confirms')
    await hub.refreshStatus()
    assert.equal(
      hub.getState().onboardingState,
      'dismissed',
      'must remain permanently dismissed after restart even when localStorage is wiped on a new ephemeral port',
    )
    hub.dispose()

    // 5. Concurrent refreshStatus() + first POST 403 CSRF rotation auto-retry & resp.ok gating
    const retryStorage = new Map()
    globalThis.localStorage = {
      getItem: (k) => (retryStorage.has(k) ? retryStorage.get(k) : null),
      setItem: (k, v) => retryStorage.set(k, String(v)),
      removeItem: (k) => retryStorage.delete(k),
    }
    const deferredStatus = []
    let statusSeq = 0
    const postTokens = []
    let failDismissWith500 = false

    globalThis.fetch = function concurrentFetch(input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      const url = String(input)
      const hdrs = {}
      for (const [k, v] of Object.entries(init?.headers ?? {})) hdrs[k.toLowerCase()] = v
      assert.equal(hdrs[TURBO_CUSTOM_HEADER], '1')
      if (url.includes(API_STATUS_PATH)) {
        const idx = ++statusSeq
        return new Promise((resolve) => {
          deferredStatus.push({
            idx,
            resolve: (tok) =>
              resolve(
                new Response(
                  JSON.stringify({
                    ok: true,
                    onboardingDismissed: false,
                    csrfToken: tok,
                    helper: { configured: true, online: true },
                  }),
                  { status: 200, headers: { 'content-type': 'application/json', [TURBO_CSRF_HEADER]: tok } },
                ),
              ),
          })
        })
      }
      if (url.includes(API_ONBOARDING_DISMISS_PATH)) {
        const sentTok = hdrs[TURBO_CSRF_HEADER] ?? ''
        postTokens.push(sentTok)
        if (failDismissWith500) {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'disk_full' }), { status: 500 }))
        }
        if (sentTok !== 'csrf-rotated-3') {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'invalid_csrf_token' }), { status: 403 }))
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, onboardingDismissed: true }), {
            status: 200,
            headers: { 'content-type': 'application/json', [TURBO_CSRF_HEADER]: 'csrf-rotated-4' },
          }),
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const raceHub = createTurboModeSyncHub(mockForm)
    // Start initial refresh (gen 1), then dismissOnboarding() awaits it while a second concurrent refreshStatus() (gen 2) supersedes gen 1!
    const pRefresh1 = raceHub.refreshStatus()
    const pDismiss = raceHub.dismissOnboarding()
    const pRefresh2 = raceHub.refreshStatus()
    assert.equal(deferredStatus.length, 2, 'two concurrent status fetches should be in flight')
    // Resolve superseded gen 1 first, then gen 2 with token 'csrf-gen-2'
    deferredStatus[0].resolve('csrf-stale-1')
    deferredStatus[1].resolve('csrf-gen-2')
    await Promise.all([pRefresh1, pRefresh2])
    // First POST used 'csrf-gen-2', got 403, and triggered a 3rd forced refresh for rotated token!
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(deferredStatus.length, 3, '403 on POST dismiss must force a fresh GET /status for rotated CSRF')
    deferredStatus[2].resolve('csrf-rotated-3')
    await pDismiss

    assert.deepEqual(
      postTokens,
      ['csrf-gen-2', 'csrf-rotated-3'],
      'dismissOnboarding must await latest concurrent CSRF and auto-retry once on 403',
    )
    assert.equal(
      retryStorage.size,
      1,
      'localStorage dismissal must be persisted once backend confirms resp.ok',
    )
    raceHub.dispose()

    // Non-ok (500) backend failure must NOT persist localStorage flag
    const failStorage = new Map()
    globalThis.localStorage = {
      getItem: (k) => (failStorage.has(k) ? failStorage.get(k) : null),
      setItem: (k, v) => failStorage.set(k, String(v)),
      removeItem: (k) => failStorage.delete(k),
    }
    failDismissWith500 = true
    const failHub = createTurboModeSyncHub(mockForm)
    const pFailDismiss = failHub.dismissOnboarding()
    await new Promise((r) => setImmediate(r))
    deferredStatus[deferredStatus.length - 1].resolve('csrf-500-tok')
    await pFailDismiss
    assert.equal(
      failStorage.size,
      0,
      'must NOT persist localStorage dismissed flag when POST /onboarding/dismiss returns !resp.ok',
    )
    failHub.dispose()

    csrfStore.dispose()
  } finally {
    globalThis.fetch = prevFetch
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevLocalStorage
    await rm(stateDir, { recursive: true, force: true })
  }
})

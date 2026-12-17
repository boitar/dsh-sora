import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  API_STATUS_PATH,
  Config,
  TurboHelperClient,
  WebDigestService,
  apply,
  cleanupExpiredSpills,
  compactOutputText,
  finalizeBudgetedOutput,
  htmlToStructuredMarkdown,
  readLiveConfig,
  resolveSessionPermissions,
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
} = {}) {
  const registeredTools = new Map()
  const guards = []
  const sections = []
  const contexts = []
  const routes = []
  const registerCallArgLengths = []
  const sandboxResolveCalls = []
  const disposeListeners = []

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
    ['workingDirectory', { get: () => workspaceRoot }],
    [
      'webServer',
      {
        register(...args) {
          registerCallArgLengths.push(args.length)
          routes.push(args[0])
          return () => {}
        },
      },
    ],
  ])

  if (!omitPermissionPresets) {
    services.set('permissionPresets', {
      current: () => preset,
    })
  }
  if (!omitSandboxPolicy) {
    services.set('sandboxPolicy', {
      resolve(req) {
        sandboxResolveCalls.push(req)
        return { mode: sandboxMode, workspaceRoot }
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
    registeredTools,
    guards,
    sections,
    contexts,
    routes,
    registerCallArgLengths,
    sandboxResolveCalls,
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

test('Config schema, Volatile hot-read, and DSH JSON Schema subset compliance', async () => {
  assert.ok(Config && typeof Config === 'object')

  const enabled = makeVolatile(false)
  const maxParallel = makeVolatile(12) // should clamp to 8
  const cacheMaxMb = makeVolatile(64) // should clamp to 32
  const maxOutputBytes = makeVolatile(1024) // should clamp to 4096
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
      const batchDef = host.registeredTools.get('sora_turbo_batch').def
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'scan' }, { op: 'search', pattern: 'x' }] }), true)
      assert.equal(batchDef.isConcurrencySafe({ jobs: [{ op: 'scan' }, { op: 'exec', program: 'echo' }] }), false)
      assert.equal(host.registeredTools.get('sora_turbo_fetch').def.isConcurrencySafe({}), true)
      assert.equal(host.registeredTools.get('sora_turbo_status').def.isConcurrencySafe({}), true)
    } finally {
      await handle.dispose()
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('Permission matrix enforces dual-layer fail-closed exec gate and never overrides sandbox mode', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-perms-'))
  await writeFile(join(ws, 'hello.txt'), 'hello world\n', 'utf8')

  try {
    const deniedMatrix = [
      { label: 'read-only', preset: 'read-only', sandboxMode: 'read-only', allowDirectExec: true },
      { label: 'workspace-write', preset: 'workspace-write', sandboxMode: 'workspace-write', allowDirectExec: true },
      { label: 'sandboxed-auto', preset: 'sandboxed-auto', sandboxMode: 'workspace-write', allowDirectExec: true },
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

    // Allowed ONLY when enabled + allowDirectExec + danger-full-access preset + danger-full-access sandbox
    const fullHost = createMockHost({
      preset: 'danger-full-access',
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      workspaceRoot: ws,
    })
    const fullHandle = apply(fullHost.ctx, { enabled: true, allowDirectExec: true, helperBin: compiledHelperBin })
    try {
      const batchDef = fullHost.registeredTools.get('sora_turbo_batch').def
      const execCtx = { name: 'sora_turbo_batch', arguments: execArgs, agent: { session }, signal: new AbortController().signal }
      assert.equal(fullHost.guards.map((g) => g(execCtx)).find(Boolean), undefined)
      const res = await batchDef.execute(execArgs, execCtx)
      assert.equal(res.ok, true)
      assert.ok(res.rendered.includes('hi'))
    } finally {
      await fullHandle.dispose()
    }
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('End-to-end Go --internal-turbo-helper batch (scan/search/read/outline/exec/DAG/cancel) + clean dispose', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-e2e-go-'))
  const outside = await mkdtemp(join(tmpdir(), 'turbo-outside-'))
  await writeFile(join(outside, 'secret.txt'), 'SECRET_OUTSIDE\n', 'utf8')
  await mkdir(join(ws, 'src'), { recursive: true })
  await writeFile(join(ws, 'src', 'app.ts'), 'export function greet(name: string) {\n  return "HELLO_" + name\n}\n', 'utf8')
  await writeFile(join(ws, 'src', 'math.go'), 'package math\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n', 'utf8')
  await symlink(join(outside, 'secret.txt'), join(ws, 'src', 'escape.txt'))

  const session = { id: 'sess-e2e', header: { cwd: ws } }
  const host = createMockHost({
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    workspaceRoot: ws,
  })
  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    maxParallel: 4,
    cacheMaxMb: 16,
    helperBin: compiledHelperBin,
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def
    const statusDef = host.registeredTools.get('sora_turbo_status').def

    // 1. Combined DAG batch across all 5 ops + after / afterAny dependencies
    const res = await batchDef.execute(
      {
        jobs: [
          { id: 'scan1', op: 'scan' },
          { id: 'search1', op: 'search', patterns: ['HELLO_', 'func Add'], after: ['scan1'] },
          { id: 'read1', op: 'read', requests: [{ path: 'src/app.ts', startLine: 1, endLine: 2 }, { path: 'src/escape.txt' }], after: ['scan1'] },
          { id: 'outline1', op: 'outline', subpath: 'src', after: ['scan1'] },
          { id: 'execFail', op: 'exec', program: process.execPath, args: ['-e', 'process.exit(2)'], after: ['scan1'] },
          { id: 'shouldSkip', op: 'scan', after: ['execFail'] },
          { id: 'afterAnyRuns', op: 'exec', program: process.execPath, args: ['-e', 'console.log("AFTER_ANY_OK")'], afterAny: ['execFail'] },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )

    assert.deepEqual(res.enginesUsed, ['go-helper'])
    const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
    assert.equal(byId.scan1.status, 'ok')
    assert.equal(byId.scan1.data.skippedSymlinks >= 1, true)
    assert.equal(byId.search1.status, 'ok')
    assert.equal(byId.search1.data.matches.length, 2)
    assert.equal(byId.read1.status, 'ok')
    assert.equal(byId.read1.data.slices[0].ok, true)
    assert.equal(byId.read1.data.slices[1].ok, false)
    assert.equal(byId.read1.data.slices[1].code, 'SYMLINK_REJECTED')
    assert.equal(byId.outline1.status, 'ok')
    assert.equal(byId.outline1.data.files.length, 2)
    assert.equal(byId.execFail.data.exitCode, 2)
    assert.equal(byId.shouldSkip.status, 'skipped')
    assert.equal(byId.afterAnyRuns.status, 'ok')
    assert.ok(byId.afterAnyRuns.data.stdout.includes('AFTER_ANY_OK'))

    // 2. sora_turbo_status reflects online Go helper
    const status = await statusDef.execute({}, { name: 'sora_turbo_status', arguments: {}, agent: { session }, signal: new AbortController().signal })
    assert.equal(status.helper.online, true)
    assert.equal(status.permissions.directExecAllowed, true)
    assert.equal(typeof status.helper.version, 'string')

    // 3. AbortSignal cancels an in-flight slow exec quickly via Go cancel frame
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

    // 4. Cycle detection & max 16 jobs validation
    await assert.rejects(
      () =>
        batchDef.execute(
          { jobs: [{ id: 'a', op: 'scan', after: ['b'] }, { id: 'b', op: 'scan', after: ['a'] }] },
          { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
        ),
      /Cycle detected/i,
    )
    await assert.rejects(
      () =>
        batchDef.execute(
          { jobs: Array.from({ length: 17 }, (_, i) => ({ id: `j${i}`, op: 'scan' })) },
          { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
        ),
      /At most 16 jobs/i,
    )

    const spawnedPid = handle.helperClient.lastSpawnedPid
    assert.ok(typeof spawnedPid === 'number' && spawnedPid > 0)
    await handle.dispose()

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
    await rm(ws, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('Seamless fallback to Phase-1 Node 24 concurrent engine when Go helper is unavailable', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'turbo-fallback-'))
  const outside = await mkdtemp(join(tmpdir(), 'turbo-fallback-out-'))
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_DATA\n', 'utf8')
  await writeFile(join(ws, 'demo.py'), 'class Alpha:\n    def run(self):\n        return "NODE_HIT"\n', 'utf8')
  await symlink(join(outside, 'secret.txt'), join(ws, 'bad-link.txt'))

  const session = { id: 'sess-node', header: { cwd: ws } }
  const host = createMockHost({
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    workspaceRoot: ws,
  })
  const prevSecret = process.env.TURBO_TEST_SECRET_TOKEN
  const prevDsh = process.env.DSH_INTERNAL_FLAG
  process.env.TURBO_TEST_SECRET_TOKEN = 'must_not_leak'
  process.env.DSH_INTERNAL_FLAG = 'must_not_leak'

  const handle = apply(host.ctx, {
    enabled: true,
    allowDirectExec: true,
    helperBin: join(ws, 'nonexistent-helper-bin'), // triggers transport failure -> fallback
  })

  try {
    const batchDef = host.registeredTools.get('sora_turbo_batch').def
    const res = await batchDef.execute(
      {
        jobs: [
          { id: 'scan', op: 'scan' },
          { id: 'search', op: 'search', patterns: ['NODE_HIT'] },
          { id: 'read', op: 'read', requests: [{ path: 'demo.py', startLine: 1, endLine: 3 }, { path: 'bad-link.txt' }] },
          { id: 'outline', op: 'outline' },
          {
            id: 'exec',
            op: 'exec',
            program: process.execPath,
            args: ['-e', 'console.log(JSON.stringify({ secret: process.env.TURBO_TEST_SECRET_TOKEN || null, dsh: process.env.DSH_INTERNAL_FLAG || null, explicit: process.env.EXPLICIT_OK || null }))'],
            env: { EXPLICIT_OK: 'yes' },
          },
        ],
      },
      { name: 'sora_turbo_batch', arguments: {}, agent: { session }, signal: new AbortController().signal },
    )

    assert.deepEqual(res.enginesUsed, ['node-fallback'])
    const byId = Object.fromEntries(res.results.map((r) => [r.id, r]))
    assert.equal(byId.scan.status, 'ok')
    assert.equal(byId.scan.data.skippedSymlinks >= 1, true)
    assert.equal(byId.search.data.matches.length, 1)
    assert.equal(byId.read.data.slices[0].ok, true)
    assert.equal(byId.read.data.slices[1].code, 'SYMLINK_REJECTED')
    assert.equal(byId.outline.data.files[0].symbols.length, 2)
    const envReport = JSON.parse(byId.exec.data.stdout.trim())
    assert.deepEqual(envReport, { secret: null, dsh: null, explicit: 'yes' })
  } finally {
    if (prevSecret === undefined) delete process.env.TURBO_TEST_SECRET_TOKEN
    else process.env.TURBO_TEST_SECRET_TOKEN = prevSecret
    if (prevDsh === undefined) delete process.env.DSH_INTERNAL_FLAG
    else process.env.DSH_INTERNAL_FLAG = prevDsh
    await handle.dispose()
    await rm(ws, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('Output ANSI strip, repetitive line folding, UTF-8 safe truncation, spill, and 1-hour TTL cleanup', async () => {
  const spillDir = await mkdtemp(join(tmpdir(), 'turbo-spill-'))
  try {
    // 1. ANSI/OSC strip
    assert.equal(stripAnsiAndOsc('\x1b]0;WindowTitle\x07\x1b[31mERROR\x1b[0m ok\r\n'), 'ERROR ok\n')

    // 2. Repetitive build line folding keeps errors intact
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

    // 3. UTF-8 safe truncation never splits CJK or 4-byte emoji
    const utf8Text = '你好世界🚀'.repeat(300)
    const trunc = truncateUtf8Bytes(utf8Text, 127)
    assert.equal(trunc.truncated, true)
    assert.ok(Buffer.byteLength(trunc.text, 'utf8') <= 127)
    assert.equal(trunc.text.includes('\uFFFD'), false)

    // 4. Spill + TTL cleanup
    const staleFile = join(spillDir, 'spill-stale-001.txt')
    const freshFile = join(spillDir, 'spill-fresh-001.txt')
    await writeFile(staleFile, 'old', 'utf8')
    await writeFile(freshFile, 'new', 'utf8')
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(staleFile, twoHoursAgo, twoHoursAgo)

    const bigOutput = 'Line payload 中文内容 🚀 ' + 'x'.repeat(9000)
    const res = await finalizeBudgetedOutput(bigOutput, {
      maxOutputBytes: 4096,
      label: 'test',
      spillDir,
    })
    assert.equal(res.truncated, true)
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= 4096)
    assert.ok(res.spillPath && res.spillPath.startsWith(spillDir))
    const spilled = await readFile(res.spillPath, 'utf8')
    assert.equal(spilled, bigOutput)

    // Explicit TTL cleanup removes expired stale file and preserves fresh file
    const removed = await cleanupExpiredSpills(spillDir, 60 * 60 * 1000)
    // Either already removed by background trigger or removed here; verify stale is gone and fresh remains
    assert.ok(removed >= 0)
    await assert.rejects(() => readFile(staleFile, 'utf8'))
    assert.equal(await readFile(freshFile, 'utf8'), 'new')
  } finally {
    await rm(spillDir, { recursive: true, force: true })
  }
})

test('sora_turbo_fetch enforces strict SSRF blocking (IMDS/private/loopback/redirect) and caches structured digests', async () => {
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
    <p>The LRU cache validates size and modification timestamp with zero filesystem watchers.</p>
    <pre><code>const maxMb = 16;</code></pre>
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
    // 1. SSRF URL rejections (default empty webAllowedCidrs)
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

    // DNS rebinding returning IMDS IP must be blocked
    await assert.rejects(
      () => validateFetchTargetUrl('https://public-example.org/test', '', async () => [{ address: '169.254.169.254' }]),
      /SSRF_BLOCKED|169\.254\.169\.254/i,
    )

    const digest = new WebDigestService({ cacheDir })

    // 2. Redirect from allowed 127.0.0.1 to IMDS 169.254.169.254 MUST be blocked on hop!
    await assert.rejects(
      () => digest.fetchOrQuery({ url: `http://127.0.0.1:${port}/redirect-imds`, allowedCidrs: '127.0.0.1/32' }),
      /SSRF_BLOCKED|169\.254\.169\.254/i,
    )

    // 3. Redirect loop capped at 5 hops
    await assert.rejects(
      () => digest.fetchOrQuery({ url: `http://127.0.0.1:${port}/redirect-loop`, allowedCidrs: '127.0.0.1/32' }),
      /TOO_MANY_REDIRECTS|Exceeded maximum/i,
    )

    // 4. Allowed CIDR fetch -> Markdown + L-numbered outline + cache hit for query/section/lines
    const docsUrl = `http://127.0.0.1:${port}/docs`
    const first = await digest.fetchOrQuery({ url: docsUrl, allowedCidrs: '127.0.0.1/32' })
    assert.equal(first.cacheHit, false)
    assert.equal(first.mode, 'outline')
    assert.equal(first.title, 'Turbo Architecture Guide')
    assert.ok(first.content.includes('## Outline'))
    assert.ok(/L\d+: ## Security Model/.test(first.content))
    assert.equal(first.content.includes('alert('), false)
    assert.equal(originHits, 1)

    const bySection = await digest.fetchOrQuery({ url: docsUrl, section: 'Caching Strategy', allowedCidrs: '127.0.0.1/32' })
    assert.equal(bySection.cacheHit, true)
    assert.equal(bySection.mode, 'section')
    assert.ok(bySection.content.includes('zero filesystem watchers'))
    assert.equal(originHits, 1)

    const byQuery = await digest.fetchOrQuery({ url: docsUrl, query: 'openroot symlinks', allowedCidrs: '127.0.0.1/32' })
    assert.equal(byQuery.cacheHit, true)
    assert.equal(byQuery.mode, 'query')
    assert.ok(byQuery.content.includes('Security Model') || byQuery.content.includes('symlinks'))
    assert.equal(originHits, 1)

    const byLines = await digest.fetchOrQuery({ url: docsUrl, lines: '1-4', allowedCidrs: '127.0.0.1/32' })
    assert.equal(byLines.cacheHit, true)
    assert.equal(byLines.mode, 'lines')
    assert.ok(byLines.content.includes('L1:'))
    assert.equal(originHits, 1)

    // Sanity check HTML converter directly
    const md = htmlToStructuredMarkdown('<h1>Doc</h1><p>Hello &amp; welcome</p>', 'text/html')
    assert.equal(md.headings[0].text, 'Doc')
    assert.ok(md.markdown.includes('Hello & welcome'))
  } finally {
    server.close()
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test('Read-only status HTTP route enforces single-arg register and fail-closed 503/401/403/200 over real HTTP', async () => {
  const host = createMockHost({ connection: undefined })
  let activeConn = undefined
  host.setConnection({
    admit(req) {
      if (typeof activeConn === 'function') return activeConn(req)
      throw new Error('should not be called')
    },
  })

  const handle = apply(host.ctx, { enabled: true, maxParallel: 4, helperBin: compiledHelperBin })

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
    // 1. Missing connection service -> 503
    host.setConnection(undefined)
    let r = await fetch(baseUrl)
    assert.equal(r.status, 503)

    // 2. Throwing connection.admit -> 503
    host.setConnection({ admit() { throw new Error('boom') } })
    r = await fetch(baseUrl)
    assert.equal(r.status, 503)

    // 3. Rejection 401 -> 401
    host.setConnection({ admit: () => ({ rejection: 401 }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 401)

    // 4. Rejection 403 -> 403
    host.setConnection({ admit: () => ({ rejection: 403 }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 403)

    // 5. Non-owner principal -> 403
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 403)

    // 6. Owner principal -> 200 with live helper status
    host.setConnection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    r = await fetch(baseUrl)
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.ok, true)
    assert.equal(body.config.enabled, true)
    assert.equal(body.helper.online, true)

    // 7. POST -> 405 (strictly read-only!)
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

test('Client Settings section registers at settings.section order 230 via configForms with zero DOM mutations', async () => {
  const registeredSlots = []
  const setCalls = []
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
    subscribe: () => () => {},
    async set(field, value) {
      setCalls.push([field, value])
      snap = { ...snap, value: { ...snap.value, [field]: value } }
      return true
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
  assert.ok(sectionEntry)
  assert.ok(iconEntry)
  assert.equal(sectionEntry.spec.id, SETTINGS_SECTION_ID)
  assert.equal(sectionEntry.spec.order, SETTINGS_SECTION_ORDER)
  assert.equal(iconEntry.spec.id, SETTINGS_SECTION_ID)

  // Render component tree with lightweight React stub (no global document needed!)
  const prevReact = globalThis.__DSH_TEST_REACT__
  globalThis.__DSH_TEST_REACT__ = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    useEffect() {},
    useCallback(fn) {
      return fn
    },
  }

  try {
    const tree = sectionEntry.component()
    assert.equal(tree.props['data-turbo-settings'], 'root')
    const iconTree = iconEntry.component({ size: 16, active: true })
    assert.equal(iconTree.type, 'svg')

    // Locate the first "开启" button (enabled toggle) and click it to verify configForms.set wiring
    const findButtons = (node, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (node.type === 'button') acc.push(node)
      for (const ch of node.children ?? []) findButtons(ch, acc)
      return acc
    }
    const buttons = findButtons(tree)
    const enableBtn = buttons.find((b) => b.children.includes('开启'))
    assert.ok(enableBtn, 'expected On button in rendered settings section')
    enableBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(setCalls[0], ['enabled', true])
  } finally {
    if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
    else globalThis.__DSH_TEST_REACT__ = prevReact
  }
})

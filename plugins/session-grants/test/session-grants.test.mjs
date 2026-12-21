/**
 * Comprehensive Milestone 4 Security & Real-Upstream Integration Test Suite
 * for `@dsh-sora/dsh-session-grants`.
 *
 * Covers the full RFC §12 verification matrix:
 * - A01–A08: Approval protocol boundaries, R1 danger-full-access zero intervention,
 *   tools/pre-execute & checkGuards priority, 4-value ApprovalOutcome & V4 log purity,
 *   audit-commit failure rollback, cross-source isolation, non-owner blocking.
 * - S01–S04: Sandboxed Auto classifier preservation, locked sessionMemory=false,
 *   danger/write-scope forced manual fallback (no grant hit / no allow_session),
 *   autoPrecheckPassed proof enabling explicit grants after safe handoff.
 * - L01–L11: Pure in-memory WeakMap isolation across same-ID instances, session/agent
 *   disposal, archive/unarchive events + synchronous archive race + missing registry
 *   fail-closed, 5 invalidating session events, revoke/empty-clear epoch bumps defeating
 *   late approvals, abort cleanup, dispatchToolBody drift detection.
 * - F01–F09: Direct-parent directory scope only (blocks subdirs, src2 prefix, symlinks,
 *   dangling symlinks, apply_patch), real patched dsh-fs-sandbox + dsh-fs-local TOCTOU
 *   parent-swap defense, Windows fail-closed without rootfs helper, and Go os.OpenRoot
 *   helper atomic write/edit verification.
 * - C01–C11: Conservative v1 Bash & PowerShell parser allowlist, strict rejection of
 *   compounds/substitutions/redirects/interpreters/wrappers/code-exec/dangerous git flags
 *   & env & unsafe .git/config, path escapes, background, persistent shells, PTC nested
 *   calls, terminal_send, network-enabled, and mode-bound controlled escalation.
 * - W01–W08: Full HTTP Owner auth, Host/Origin/Sec-Fetch-Site/custom header, Peer-bound
 *   CSRF, duplicate query & JSON key rejection, 400/401/403/404/405/409/413/415/503,
 *   no implicit session loading, no-store & zero leakage.
 * - P01–P05 + V4 replay compatibility.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import {
  API_CLEAR_PATH,
  API_GRANTS_PATH,
  API_REVOKE_PATH,
  GRANTS_CSRF_HEADER,
  GRANTS_CUSTOM_HEADER,
  HARD_MAX_POST_BYTES,
  SESSION_GRANTS_CHANGED_EVENT,
  SessionGrantEngine,
  apply as applyHost,
  canSafelyPinDirectory,
  clampMaxPostBytes,
  encodeGrantKey,
  isAllowSessionWirePayload,
  isStrictDirectChildPath,
  parseSafeShellCommand,
  parseStrictJsonNoDuplicateKeys,
  parseStrictSessionIdQuery,
  resolveDirectParentScope,
  tokenizeSafeBashCommand,
  tokenizeSafePwshCommand,
} from '../src/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const NPM_CACHE = join(homedir(), '.cache', 'dsh-sora', 'npm', '_cacache')
const HAS_NPM_CACHE = existsSync(join(NPM_CACHE, 'index-v5'))

function makeMockReq({
  method = 'GET',
  url = '/',
  headers = {},
  body = '',
} = {}) {
  const ee = new EventEmitter()
  const req = Object.assign(ee, {
    method,
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    pause() {},
    destroy() {},
    socket: { destroy() {} },
  })
  if (method === 'POST' && body !== null) {
    queueMicrotask(() => {
      if (body.length > 0) req.emit('data', Buffer.from(body, 'utf8'))
      req.emit('end')
    })
  }
  return req
}

function makeMockRes() {
  let status = 200
  let headers = {}
  let body = ''
  let ended = false
  return {
    get status() { return status },
    get headers() { return headers },
    get body() { return body },
    get json() { return body ? JSON.parse(body) : null },
    get writableEnded() { return ended },
    writeHead(s, h = {}) {
      status = s
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))
    },
    end(b, cb) {
      if (b !== undefined) body += String(b)
      ended = true
      if (typeof cb === 'function') cb()
    },
  }
}

/**
 * Extract real locked upstream packages into an isolated temp `node_modules` tree
 * and apply ALL real M4 `build_common.py` patches so we can dynamically `import()`
 * and execute the actual patched upstream modules directly under Node 24!
 */
function preparePatchedUpstreamModules() {
  const py = `
import base64, json, pathlib, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-m4-upstream-unit-"))
nm = out / "node_modules"
nm.mkdir(parents=True)

sys.path.insert(0, str(repo / "scripts"))
import build_common as bc

wanted = {
    "@deepseek-ai/dsh-tools": "dsh-tools-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-sandbox": "dsh-sandbox-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-tool-fs": "dsh-tool-fs-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-fs-sandbox": "dsh-fs-sandbox-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-fs-local": "dsh-fs-local-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-fs": "dsh-fs-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-fs-patch": "dsh-fs-patch-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-tool-bash": "dsh-tool-bash-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-tool-pwsh": "dsh-tool-pwsh-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-user-approval": "dsh-user-approval-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-api-remotes": "dsh-api-remotes-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-api-gateway": "dsh-api-gateway-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-official-bundles": "dsh-official-bundles-0.2.2-rc.5.tgz",
    "dsh-auto-approve": "dsh-auto-approve-0.8.0.tgz",
    "@deepseek-ai/dsh-error": "dsh-error-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-llm": "dsh-llm-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-scope": "dsh-scope-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-util-values": "dsh-util-values-0.2.2-rc.5.tgz",
    "@deepseek-ai/dsh-deque": "dsh-deque-0.2.2-rc.5.tgz",
    "@deepseek-ai/cordis": "cordis-4.1.0.tgz",
    "@deepseek-ai/schemastery": "schemastery-3.19.0.tgz",
    "zod": "zod-4.6.6.tgz",
}

# Build full map of package_name -> list of (url_key, sha512) from local npm cacache
# so we can extract pinned roots AND automatically resolve transitive runtime dependencies!
by_pkg = {}
for idx_file in (npm_cache / "index-v5").rglob("*"):
    if not idx_file.is_file(): continue
    try: text = idx_file.read_text("utf-8", errors="ignore")
    except Exception: continue
    for line in text.splitlines():
        if "\\t" not in line: continue
        try: entry = json.loads(line.split("\\t", 1)[1])
        except Exception: continue
        key = entry.get("key", "")
        sri = entry.get("integrity", "")
        if not sri.startswith("sha512-") or "/-/" not in key or not key.endswith(".tgz"):
            continue
        # Extract package name from registry tarball URL:
        # e.g. make-fetch-happen:request-cache:https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz
        after_proto = key.split("://", 1)[-1]
        path_part = after_proto.split("/", 1)[-1]
        pkg_part = path_part.split("/-/", 1)[0].replace("%2f", "/").replace("%2F", "/")
        by_pkg.setdefault(pkg_part, []).append((key, sri))

content_root = npm_cache / "content-v2" / "sha512"
extracted = set()
queue = []

def select_sri(pkg_name, preferred_suffix=None):
    cands = by_pkg.get(pkg_name, [])
    if preferred_suffix:
        for key, sri in cands:
            if key.endswith("/" + preferred_suffix):
                return sri
    if pkg_name == "@deepseek-ai/schemastery":
        for key, sri in cands:
            if "schemastery-" in key:
                return sri
    return cands[-1][1] if cands else None

def extract_pkg(pkg_name, preferred_suffix=None):
    if pkg_name in extracted:
        return
    sri = select_sri(pkg_name, preferred_suffix)
    if not sri:
        return
    extracted.add(pkg_name)
    hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
    blob = content_root / hx[:2] / hx[2:4] / hx[4:]
    dest = nm / pathlib.Path(*pkg_name.split("/"))
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(blob, "r:gz") as tf:
        for m in tf.getmembers():
            if not m.isfile(): continue
            rel = m.name.removeprefix("package/")
            t = dest / rel
            t.parent.mkdir(parents=True, exist_ok=True)
            f = tf.extractfile(m)
            if f: t.write_bytes(f.read())
    pkg_json_path = dest / "package.json"
    if pkg_json_path.is_file():
        try:
            meta = json.loads(pkg_json_path.read_text("utf-8"))
            for dep in list((meta.get("dependencies") or {}).keys()) + [
                k for k in (meta.get("peerDependencies") or {}).keys() if k.startswith("@deepseek-ai/")
            ]:
                if dep not in extracted:
                    queue.append(dep)
        except Exception:
            pass

for pkg_name, suffix in wanted.items():
    extract_pkg(pkg_name, suffix)
while queue:
    dep = queue.pop(0)
    extract_pkg(dep, wanted.get(dep))

# Apply real M4 host patches
assert bc.patch_tools_session_grants(nm / "@deepseek-ai/dsh-tools")["libJsPatched"]
assert bc.patch_sandbox_session_grants(nm / "@deepseek-ai/dsh-sandbox")["libJsPatched"]
assert bc.patch_tool_fs_session_grants(nm / "@deepseek-ai/dsh-tool-fs")["libJsPatched"]
assert bc.patch_fs_sandbox_session_grants(nm / "@deepseek-ai/dsh-fs-sandbox")["libJsPatched"]
assert bc.patch_fs_local_session_grants(nm / "@deepseek-ai/dsh-fs-local")["libJsPatched"]
assert bc.patch_tool_bash_session_grants(nm / "@deepseek-ai/dsh-tool-bash")["libJsPatched"]
assert bc.patch_tool_pwsh_session_grants(nm / "@deepseek-ai/dsh-tool-pwsh")["libJsPatched"]
assert bc.patch_user_approval_session_grants(nm / "@deepseek-ai/dsh-user-approval")["libJsPatched"]
assert bc.patch_api_remotes_session_grants(nm / "@deepseek-ai/dsh-api-remotes")["libJsPatched"]
assert bc.patch_api_gateway_session_grants(nm / "@deepseek-ai/dsh-api-gateway")["libJsPatched"]
assert bc.patch_auto_approve_session_memory_off(nm / "dsh-auto-approve")["indexJsPatched"]
assert bc.patch_official_bundles_web_template(nm / "@deepseek-ai/dsh-official-bundles")["libJsPatched"]
assert bc.patch_official_bundles_protected_grants(nm / "@deepseek-ai/dsh-official-bundles")["libJsPatched"]

print(json.dumps({"tmpDir": str(out), "nm": str(nm)}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

/**
 * Helper to create a realistic mock host runtime harness wired to a real `SessionGrantEngine`.
 */
function createHostHarness({
  preset = 'workspace-write',
  sandboxMode = 'workspace-write',
  approvalPolicy = 'ask',
  cwd = '/tmp',
  rootfsHelperBin = '/mock/dsh-sora-rootfs-helper',
  maxPostBytes,
} = {}) {
  const session = { id: 'sess-alpha', header: { cwd } }
  const agent = { id: 'sess-alpha', session }
  const sessionsMap = new Map([[session.id, session]])
  const agentsMap = new Map([[agent.id, agent]])
  let archivedIds = []
  let registryThrows = false
  let registryMissing = false
  const emitted = []
  const listeners = new Map()
  const routes = new Map()
  const services = new Map()
  let currentPreset = preset
  let currentSandbox = sandboxMode
  let currentApprovalPolicy = approvalPolicy

  const peer = {
    id: 'owner-peer-1',
    principal: { kind: 'owner' },
    signal: new AbortController().signal,
  }
  let admitFn = () => ({ peer })

  services.set('connection', { admit: (req) => admitFn(req) })
  services.set('sessions', {
    get: (id) => sessionsMap.get(id),
    load() { throw new Error('FORBIDDEN: sessions.load() must never be called by session-grants!') },
    create() { throw new Error('FORBIDDEN: sessions.create() must never be called by session-grants!') },
  })
  services.set('agents', { get: (id) => agentsMap.get(id) })
  services.set('workspaceRegistry', {
    get archivedSessionIds() {
      if (registryThrows) throw new Error('workspaceRegistry unavailable')
      return archivedIds
    },
  })
  services.set('permissionPresets', { current: () => currentPreset })
  services.set('sandboxPolicy', { resolve: () => ({ mode: currentSandbox, workspaceRoot: cwd }) })
  services.set('approval', { effectivePolicy: () => currentApprovalPolicy })

  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    get(name) {
      if (name === 'workspaceRegistry' && registryMissing) return undefined
      return services.get(name)
    },
    provide(name, val) {
      services.set(name, val)
      return () => services.delete(name)
    },
    on(event, fn) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(fn)
      return () => set.delete(fn)
    },
    emit(ev, ...args) {
      emitted.push({ ev, args })
      for (const fn of listeners.get(ev) ?? []) fn(...args)
    },
  }

  const dispose = applyHost(ctx, { rootfsHelperBin, ...(maxPostBytes !== undefined ? { maxPostBytes } : {}) })
  const engine = services.get('sessionGrants')

  return {
    ctx,
    engine,
    session,
    agent,
    sessionsMap,
    agentsMap,
    routes,
    emitted,
    peer,
    setPreset(v) { currentPreset = v },
    setSandboxMode(v) { currentSandbox = v },
    setApprovalPolicy(v) { currentApprovalPolicy = v },
    setArchived(ids) { archivedIds = ids },
    setRegistryThrows(v) { registryThrows = v },
    setRegistryMissing(v) { registryMissing = v },
    setAdmit(fn) { admitFn = fn },
    fireEvent(ev, ...args) {
      for (const fn of listeners.get(ev) ?? []) fn(...args)
    },
    dispose,
  }
}

describe('@dsh-sora/dsh-session-grants RFC §12 full security matrix (M4.4)', () => {
  it('A01-A08: R1 danger-full-access zero intervention, forged payloads, audit failure, cross-source isolation, V4 log purity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-a-'))
    const realDir = await realpath(dir)
    const fileA = join(realDir, 'a.txt')
    await writeFile(fileA, 'hello')
    try {
      // A01: danger-full-access => 0 preResolve calls, 0 canAllowSession, 0 grant lookup
      const hFull = createHostHarness({
        preset: 'danger-full-access',
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        cwd: realDir,
      })
      let preResolveCalls = 0
      const fakeWriteTool = { name: 'write' }
      const provider = {}
      hFull.engine.registerTrustedTool(fakeWriteTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve() {
          preResolveCalls += 1
          return {
            kind: 'edit',
            toolName: 'write',
            providerIdentity: provider,
            target: { displayPath: fileA, targetKey: fileA },
            effectiveMode: 'danger-full-access',
            requestedMode: 'danger-full-access',
            workspaceKey: realDir,
            cwdKey: realDir,
          }
        },
      })
      const fullReq = { agent: hFull.agent, toolName: 'write', callId: 'c-full', reason: 'test' }
      await hFull.engine.prepareApprovalContext(fullReq, {
        source: 'pre-execute',
        exec: { callId: 'c-full', rootCallId: 'c-full', name: 'write', arguments: { file_path: fileA }, agent: hFull.agent },
        tool: fakeWriteTool,
      })
      assert.equal(preResolveCalls, 0, 'A01: danger-full-access must perform 0 preResolve calls')
      assert.equal('canAllowSession' in fullReq, false, 'A01: danger-full-access must not attach canAllowSession')
      assert.equal(hFull.engine.tryResolveBeforeRemote(fullReq, hFull.agent), undefined)
      hFull.dispose()

      // A04 + A05 + A07 + A08: workspace-write session
      const h = createHostHarness({
        preset: 'workspace-write',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        cwd: realDir,
      })
      const writeTool = { name: 'write' }
      h.engine.registerTrustedTool(writeTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve(exec, opts) {
          const fp = exec.arguments.file_path
          return {
            kind: 'edit',
            toolName: 'write',
            providerIdentity: provider,
            target: { displayPath: fp, targetKey: fp },
            effectiveMode: opts.effectiveMode ?? 'workspace-write',
            requestedMode: opts.requestedMode ?? 'workspace-write',
            workspaceKey: realDir,
            cwdKey: realDir,
          }
        },
      })

      // Prepare request on Path A (`pre-execute`)
      const exec1 = { callId: 'c1', rootCallId: 'c1', name: 'write', arguments: { file_path: fileA }, agent: h.agent }
      const req1 = { agent: h.agent, toolName: 'write', callId: 'c1', reason: 'write file' }
      await h.engine.prepareApprovalContext(req1, { source: 'pre-execute', exec: exec1, tool: writeTool })
      assert.equal(req1.canAllowSession, true)
      assert.equal(req1.grantPreview.scopeLabel, realDir)
      // A07: Verify ZERO Symbol or non-enumerable properties attached onto req1!
      for (const key of Reflect.ownKeys(req1)) {
        assert.equal(typeof key, 'string', 'A07: no Symbol keys allowed on request object')
        assert.equal(Object.getOwnPropertyDescriptor(req1, key).enumerable, true, 'A07: all request keys must be enumerable')
      }

      // A05: Forged payloads fail closed to 'unavailable'
      h.engine.beginPendingApproval(req1, { requestId: 'r1', session: h.session })
      assert.equal(
        h.engine.recordWebAllowSessionIntent(req1, { decision: 'allow_session', extra: true }, { event: 'approval/request', peerKind: 'owner' }),
        'unavailable',
      )
      assert.equal(
        h.engine.recordWebAllowSessionIntent(req1, { decision: 'allow_session' }, { event: 'user-questions/request', peerKind: 'owner' }),
        'unavailable',
      )
      assert.equal(
        h.engine.recordWebAllowSessionIntent(req1, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'guest' }),
        'unavailable',
      )

      // A08: Audit commit failure (commitPendingApproval NOT called when append throws) => 0 grants written
      assert.equal(
        h.engine.recordWebAllowSessionIntent(req1, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'allowed-once',
      )
      h.engine.finishPendingApproval(req1) // simulates append('approval/decided') throwing before commitPendingApproval
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 0)

      // Now commit properly on Path A
      const req2 = { agent: h.agent, toolName: 'write', callId: 'c2', reason: 'write file' }
      await h.engine.prepareApprovalContext(req2, { source: 'pre-execute', exec: exec1, tool: writeTool })
      h.engine.beginPendingApproval(req2, { requestId: 'r2', session: h.session })
      assert.equal(
        h.engine.recordWebAllowSessionIntent(req2, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'allowed-once',
      )
      // Non-allowed outcome writes 0 grants
      h.engine.commitPendingApproval(req2, 'rejected')
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 0)
      // Allowed outcome commits grant
      h.engine.commitPendingApproval(req2, 'allowed-once')
      h.engine.finishPendingApproval(req2)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1)

      // Cross-source isolation: Path A grant MUST NOT satisfy Path B (`sandbox-escalation`)!
      const reqEsc = { agent: h.agent, toolName: 'write', callId: 'c3', reason: 'escalate' }
      await h.engine.prepareApprovalContext(reqEsc, {
        source: 'sandbox-escalation',
        exec: { callId: 'c3', rootCallId: 'c3', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      assert.equal(h.engine.tryResolveBeforeRemote(reqEsc, h.agent), undefined, 'A08: pre-execute grant must not satisfy sandbox-escalation')

      // Path A reuse hits for another file in the SAME direct parent directory!
      const fileB = join(realDir, 'b.txt')
      const reqHit = { agent: h.agent, toolName: 'write', callId: 'c4', reason: 'write sibling' }
      await h.engine.prepareApprovalContext(reqHit, {
        source: 'pre-execute',
        exec: { callId: 'c4', rootCallId: 'c4', name: 'write', arguments: { file_path: fileB }, agent: h.agent },
        tool: writeTool,
      })
      assert.equal(h.engine.tryResolveBeforeRemote(reqHit, h.agent), 'allowed-once')

      // A04: Switching approvalPolicy to 'never' prevents reuse immediately
      h.setApprovalPolicy('never')
      const reqNever = { agent: h.agent, toolName: 'write', callId: 'c5', reason: 'write under never' }
      await h.engine.prepareApprovalContext(reqNever, {
        source: 'pre-execute',
        exec: { callId: 'c5', rootCallId: 'c5', name: 'write', arguments: { file_path: fileB }, agent: h.agent },
        tool: writeTool,
      })
      assert.equal(h.engine.tryResolveBeforeRemote(reqNever, h.agent), undefined)
      h.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('S01-S04: Sandboxed Auto precheck proof blocks danger/forced-manual grants while allowing safe handoff grants', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-auto-'))
    const realDir = await realpath(dir)
    const fileA = join(realDir, 'a.txt')
    await writeFile(fileA, 'auto')
    try {
      const h = createHostHarness({
        preset: 'sandboxed-auto',
        sandboxMode: 'workspace-write',
        approvalPolicy: 'ask',
        cwd: realDir,
      })
      const provider = {}
      const writeTool = { name: 'write' }
      h.engine.registerTrustedTool(writeTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve(exec, opts) {
          return {
            kind: 'edit',
            toolName: 'write',
            providerIdentity: provider,
            target: { displayPath: fileA, targetKey: fileA },
            effectiveMode: opts.effectiveMode ?? 'workspace-write',
            requestedMode: opts.requestedMode ?? 'danger-full-access',
            workspaceKey: realDir,
            cwdKey: realDir,
          }
        },
      })

      // S03: Missing autoPrecheckPassed proof (e.g., danger list or outside-workspace-write handoff)
      const exec1 = { callId: 'auto-1', rootCallId: 'auto-1', name: 'write', arguments: { file_path: fileA }, agent: h.agent }
      const reqDanger = { agent: h.agent, toolName: 'write', callId: 'auto-1', reason: 'escalate' }
      await h.engine.prepareApprovalContext(reqDanger, {
        source: 'sandbox-escalation',
        exec: exec1,
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      h.engine.beginPendingApproval(reqDanger, { requestId: 'ar-1', session: h.session })
      // Do NOT call markAutoPrecheckPassed (simulates danger / write-scope bypass)
      assert.equal(h.engine.tryResolveBeforeRemote(reqDanger, h.agent), undefined)
      assert.equal('canAllowSession' in reqDanger, false, 'S03: must strip canAllowSession without Auto precheck proof')
      assert.equal(
        h.engine.recordWebAllowSessionIntent(reqDanger, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'unavailable',
        'S03: forged allow_session must fail closed to unavailable',
      )
      h.engine.finishPendingApproval(reqDanger)

      // S04: With autoPrecheckPassed proof (safe classifier handoff to human)
      const reqSafe = { agent: h.agent, toolName: 'write', callId: 'auto-2', reason: 'escalate safe' }
      await h.engine.prepareApprovalContext(reqSafe, {
        source: 'sandbox-escalation',
        exec: { callId: 'auto-2', rootCallId: 'auto-2', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      h.engine.beginPendingApproval(reqSafe, { requestId: 'ar-2', session: h.session })
      h.engine.markAutoPrecheckPassed(reqSafe, h.session)
      assert.equal(h.engine.tryResolveBeforeRemote(reqSafe, h.agent), undefined)
      assert.equal(reqSafe.canAllowSession, true)
      assert.equal(
        h.engine.recordWebAllowSessionIntent(reqSafe, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'allowed-once',
      )
      h.engine.commitPendingApproval(reqSafe, 'allowed-once')
      h.engine.finishPendingApproval(reqSafe)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1)

      // Subsequent request with Auto precheck proof hits grant; subsequent request WITHOUT proof does NOT hit!
      const reqNoProof = { agent: h.agent, toolName: 'write', callId: 'auto-3', reason: 'danger' }
      await h.engine.prepareApprovalContext(reqNoProof, {
        source: 'sandbox-escalation',
        exec: { callId: 'auto-3', rootCallId: 'auto-3', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      assert.equal(h.engine.tryResolveBeforeRemote(reqNoProof, h.agent), undefined, 'S03: danger request must never hit existing grant')

      const reqWithProof = { agent: h.agent, toolName: 'write', callId: 'auto-4', reason: 'safe again' }
      await h.engine.prepareApprovalContext(reqWithProof, {
        source: 'sandbox-escalation',
        exec: { callId: 'auto-4', rootCallId: 'auto-4', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      h.engine.markAutoPrecheckPassed(reqWithProof, h.session)
      assert.equal(h.engine.tryResolveBeforeRemote(reqWithProof, h.agent), 'allowed-once', 'S04: safe request with proof hits grant')
      h.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('L01-L11: lifecycle invalidations, same-ID instance isolation, archive race, empty clear vs late approval, dispatch drift', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-life-'))
    const realDir = await realpath(dir)
    const fileA = join(realDir, 'a.txt')
    await writeFile(fileA, 'x')
    try {
      const h = createHostHarness({ cwd: realDir })
      const provider = {}
      const writeTool = { name: 'write' }
      h.engine.registerTrustedTool(writeTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve(exec, opts) {
          return {
            kind: 'edit',
            toolName: 'write',
            providerIdentity: provider,
            target: { displayPath: fileA, targetKey: fileA },
            effectiveMode: opts.effectiveMode ?? 'workspace-write',
            requestedMode: opts.requestedMode ?? 'workspace-write',
            workspaceKey: realDir,
            cwdKey: realDir,
          }
        },
      })

      const grantOne = async () => {
        const exec = { callId: 'c', rootCallId: 'c', name: 'write', arguments: { file_path: fileA }, agent: h.agent }
        const req = { agent: h.agent, toolName: 'write', callId: 'c', reason: 'r' }
        await h.engine.prepareApprovalContext(req, { source: 'pre-execute', exec, tool: writeTool })
        h.engine.beginPendingApproval(req, { requestId: 'rid', session: h.session })
        assert.equal(h.engine.recordWebAllowSessionIntent(req, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }), 'allowed-once')
        h.engine.commitPendingApproval(req, 'allowed-once')
        h.engine.finishPendingApproval(req)
      }

      // L09: Empty clear STILL bumps epoch and defeats an already-pending late approval!
      const snapEmpty = h.engine.getSessionSnapshot(h.session.id).snapshot
      const lateExec = { callId: 'late-1', rootCallId: 'late-1', name: 'write', arguments: { file_path: fileA }, agent: h.agent }
      const lateReq = { agent: h.agent, toolName: 'write', callId: 'late-1', reason: 'late' }
      await h.engine.prepareApprovalContext(lateReq, { source: 'pre-execute', exec: lateExec, tool: writeTool })
      h.engine.beginPendingApproval(lateReq, { requestId: 'late-r1', session: h.session })
      const cleared = h.engine.clearGrantsCas({
        sessionId: h.session.id,
        instanceId: snapEmpty.instanceId,
        epoch: snapEmpty.epoch,
        revision: snapEmpty.revision,
      })
      assert.equal(cleared.ok, true)
      assert.equal(cleared.snapshot.epoch, snapEmpty.epoch + 1)
      assert.equal(cleared.snapshot.revision, snapEmpty.revision + 1)
      // Late approval reply arrives AFTER empty clear -> MUST return 'cancelled' & 0 writes!
      assert.equal(
        h.engine.recordWebAllowSessionIntent(lateReq, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'cancelled',
      )
      h.engine.commitPendingApproval(lateReq, 'allowed-once')
      h.engine.finishPendingApproval(lateReq)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 0)

      // L07: All 5 invalidating session/event types clear grants & bump epoch
      for (const evType of [
        'permission/preset',
        'sandbox/mode',
        'approval/policy',
        'working-directory/change',
        'agent-preset/selected',
      ]) {
        await grantOne()
        assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1)
        const epBefore = h.engine.getSessionSnapshot(h.session.id).snapshot.epoch
        h.fireEvent('session/event', h.session, { type: evType })
        const after = h.engine.getSessionSnapshot(h.session.id).snapshot
        assert.equal(after.grants.length, 0, `L07: ${evType} must clear grants`)
        assert.equal(after.epoch, epBefore + 1, `L07: ${evType} must bump epoch`)
      }

      // L03 + L04: agent/disposed, workspace/session-archived, workspace/session-unarchiving
      for (const trigger of [
        () => h.fireEvent('agent/disposed', { agent: h.agent }),
        () => h.fireEvent('workspace/session-archived', { sessionId: h.session.id }),
        () => h.fireEvent('workspace/session-unarchiving', { sessionId: h.session.id }),
      ]) {
        await grantOne()
        assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1)
        trigger()
        assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 0)
      }

      // L05 + L06: Synchronous archive race & missing/throwing workspaceRegistry fail-closed
      await grantOne()
      h.setArchived([h.session.id])
      assert.equal(h.engine.getSessionSnapshot(h.session.id).status, 404)
      const reqArch = { agent: h.agent, toolName: 'write', callId: 'c-arch', reason: 'r' }
      await h.engine.prepareApprovalContext(reqArch, {
        source: 'pre-execute',
        exec: { callId: 'c-arch', rootCallId: 'c-arch', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
      })
      assert.equal(h.engine.tryResolveBeforeRemote(reqArch, h.agent), undefined)
      h.setArchived([])

      h.setRegistryThrows(true)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).status, 503)
      h.setRegistryThrows(false)
      h.setRegistryMissing(true)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).status, 503)
      h.setRegistryMissing(false)

      // L10: Aborted signal prevents commit
      const ac = new AbortController()
      const reqAbort = { agent: h.agent, toolName: 'write', callId: 'c-ab', reason: 'r', signal: ac.signal }
      await h.engine.prepareApprovalContext(reqAbort, {
        source: 'pre-execute',
        exec: { callId: 'c-ab', rootCallId: 'c-ab', name: 'write', arguments: { file_path: fileA }, agent: h.agent, signal: ac.signal },
        tool: writeTool,
      })
      h.engine.beginPendingApproval(reqAbort, { requestId: 'r-ab', session: h.session })
      ac.abort(new Error('user aborted'))
      assert.equal(
        h.engine.recordWebAllowSessionIntent(reqAbort, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }),
        'cancelled',
      )
      h.engine.finishPendingApproval(reqAbort)

      // L11: verifyBeforeExecute rejects if tool swaps OR grant is revoked between prepare & dispatch
      const hitExec = { callId: 'c-hit', rootCallId: 'c-hit', name: 'write', arguments: { file_path: fileA }, agent: h.agent }
      const hitReq = { agent: h.agent, toolName: 'write', callId: 'c-hit', reason: 'r' }
      await h.engine.prepareApprovalContext(hitReq, { source: 'pre-execute', exec: hitExec, tool: writeTool })
      assert.equal(h.engine.tryResolveBeforeRemote(hitReq, h.agent), 'allowed-once')
      h.engine.commitPendingApproval(hitReq, 'allowed-once')
      // Swapped tool object must throw
      await assert.rejects(() => h.engine.verifyBeforeExecute(hitExec, { name: 'write' }), /tool definition changed/)
      // Revoking grant before dispatch must throw
      const curSnap = h.engine.getSessionSnapshot(h.session.id).snapshot
      const rev = h.engine.revokeGrantCas({
        sessionId: h.session.id,
        instanceId: curSnap.instanceId,
        epoch: curSnap.epoch,
        revision: curSnap.revision,
        grantId: curSnap.grants[0].grantId,
      })
      assert.equal(rev.ok, true)
      await assert.rejects(() => h.engine.verifyBeforeExecute(hitExec, writeTool), /revoked or invalidated/)

      // L01 + L02: session/disposed + brand-new Session instance with SAME id has fresh instanceId & 0 grants
      await grantOne()
      const oldInstanceId = h.engine.getSessionSnapshot(h.session.id).snapshot.instanceId
      h.fireEvent('session/disposed', h.session)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).status, 404)
      const freshSession = { id: h.session.id, header: { cwd: realDir } }
      h.sessionsMap.set(freshSession.id, freshSession)
      const freshSnap = h.engine.getSessionSnapshot(freshSession.id).snapshot
      assert.notEqual(freshSnap.instanceId, oldInstanceId, 'L01: new session instance with same ID must get fresh instanceId')
      assert.equal(freshSnap.grants.length, 0, 'L01: new session instance must start with 0 grants')
      h.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('F01-F08 & C01-C11: filesystem direct-parent/symlink/Windows boundaries and strict finite shell parser', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sg-fc-'))
    const outsideBase = await mkdtemp(join(tmpdir(), 'sg-fc-outside-'))
    try {
      const realRoot = await realpath(root)
      const outsideDir = await realpath(outsideBase)
      const srcDir = join(realRoot, 'src')
      const subDir = join(srcDir, 'sub')
      const src2Dir = join(realRoot, 'src2')
      await mkdir(join(realRoot, '.git'), { recursive: true })
      await writeFile(join(realRoot, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
      await mkdir(subDir, { recursive: true })
      await mkdir(src2Dir, { recursive: true })
      await writeFile(join(srcDir, 'a.txt'), 'a')
      await writeFile(join(outsideDir, 'secret.txt'), 'secret')
      await symlink(join(outsideDir, 'secret.txt'), join(srcDir, 'link.txt'))
      await symlink(join(srcDir, 'a.txt'), join(srcDir, 'intra-link.txt'))
      await symlink(join(outsideDir, 'missing.txt'), join(srcDir, 'dangling.txt'))
      await symlink(outsideDir, join(srcDir, 'linkdir'))

      // F01-F03: direct parent only (requires rootfsHelperBin on ALL platforms — B1)
      assert.equal(canSafelyPinDirectory({ platform: 'darwin', rootfsHelperBin: '' }), false, 'B1: darwin must fail-closed without rootfs helper')
      assert.equal(canSafelyPinDirectory({ platform: 'linux', rootfsHelperBin: '' }), false, 'B1: linux must fail-closed without rootfs helper')
      assert.equal(await resolveDirectParentScope({ displayPath: join(srcDir, 'a.txt'), targetKey: join(srcDir, 'a.txt') }, { rootfsHelperBin: '' }), null)
      const sA = await resolveDirectParentScope({ displayPath: join(srcDir, 'a.txt'), targetKey: join(srcDir, 'a.txt') }, { rootfsHelperBin: '/mock/dsh-sora' })
      assert.ok(sA)
      assert.equal(isStrictDirectChildPath(join(srcDir, 'b.txt'), sA.pinnedDir.parentDir), true)
      assert.equal(isStrictDirectChildPath(join(subDir, 'c.txt'), sA.pinnedDir.parentDir), false)
      assert.equal(isStrictDirectChildPath(join(src2Dir, 'a.txt'), sA.pinnedDir.parentDir), false)

      // F05-F06: symlinks, dangling symlinks, missing parent rejected
      assert.equal(await resolveDirectParentScope({ displayPath: join(srcDir, 'link.txt'), targetKey: join(outsideDir, 'secret.txt') }, { rootfsHelperBin: '/mock/dsh-sora' }), null)
      assert.equal(await resolveDirectParentScope({ displayPath: join(srcDir, 'dangling.txt'), targetKey: join(outsideDir, 'missing.txt') }, { rootfsHelperBin: '/mock/dsh-sora' }), null)
      assert.equal(await resolveDirectParentScope({ displayPath: join(srcDir, 'linkdir', 'x.txt'), targetKey: join(srcDir, 'linkdir', 'x.txt') }, { rootfsHelperBin: '/mock/dsh-sora' }), null)
      assert.equal(await resolveDirectParentScope({ displayPath: join(realRoot, 'no-such-dir', 'a.txt'), targetKey: join(realRoot, 'no-such-dir', 'a.txt') }, { rootfsHelperBin: '/mock/dsh-sora' }), null)

      // F08: Windows fail-closed without rootfs helper, case-insensitive direct child with helper
      assert.equal(canSafelyPinDirectory({ platform: 'win32', rootfsHelperBin: '' }), false)
      assert.equal(canSafelyPinDirectory({ platform: 'win32', rootfsHelperBin: 'C:\\Program Files\\dsh-sora.exe' }), true)
      assert.equal(isStrictDirectChildPath('C:\\Repo\\SRC\\file.ts', 'c:\\repo\\src', 'win32'), true)
      assert.equal(isStrictDirectChildPath('C:\\Repo\\SRC2\\file.ts', 'c:\\repo\\src', 'win32'), false)
      assert.equal(isStrictDirectChildPath('C:\\Repo\\SRC\\Sub\\file.ts', 'c:\\repo\\src', 'win32'), false)

      // C01: Conservative allowlist & subcommand isolation
      const gStatus = await parseSafeShellCommand('bash', 'git status --short', { cwd: realRoot, programHint: '/bin/bash' })
      const gDiff = await parseSafeShellCommand('bash', 'git diff --stat', { cwd: realRoot, programHint: '/bin/bash' })
      const gLog = await parseSafeShellCommand('bash', 'git log --oneline -n 5', { cwd: realRoot, programHint: '/bin/bash' })
      assert.ok(gStatus && gDiff && gLog)
      assert.notEqual(gStatus.scopeKey, gDiff.scopeKey)
      assert.notEqual(gDiff.scopeKey, gLog.scopeKey)
      assert.ok(await parseSafeShellCommand('bash', 'pwd', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'git --version', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'go version', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'node --version', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'ls -la src', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'cat src/a.txt', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'rg -n a src/a.txt', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('pwsh', 'Get-Location', { cwd: realRoot, programHint: '/usr/local/bin/pwsh' }))
      assert.ok(await parseSafeShellCommand('pwsh', 'Get-ChildItem -Path src -File', { cwd: realRoot, programHint: '/usr/local/bin/pwsh' }))
      assert.ok(await parseSafeShellCommand('pwsh', 'Get-Content -LiteralPath src/a.txt -TotalCount 5', { cwd: realRoot, programHint: '/usr/local/bin/pwsh' }))

      // C02-C07: Every forbidden syntax / wrapper / flag / path escape
      const forbiddenBash = [
        'pwd && whoami', 'pwd || whoami', 'pwd; whoami', 'ls | head', 'ls &',
        'ls $(id)', 'ls `id`', 'cat $HOME/a', 'cat "$HOME/a"', 'ls > out', 'cat < src/a.txt',
        'cat <<EOF', 'ls 2>&1', 'pwd\nls', 'bash -c pwd', 'sh -c ls', 'eval pwd', 'exec ls',
        'source a.sh', '. a.sh', 'env ls', 'sudo ls', 'xargs cat', 'find . -exec id {} +',
        'rg --pre evil a src', 'rg -z a src', 'python3 -c "1"', 'node -e "1"', 'npm test',
        'go test ./...', 'make', 'GIT_PAGER=evil git status', 'git -c core.pager=x status',
        'git --config-env=core.pager=X status', 'git -C /tmp status', 'git diff --no-index /etc/hosts src/a.txt',
        'git diff --ext-diff', 'git diff --textconv', 'git diff --output=x',
        'cat /etc/hosts', 'cat ../outside/secret.txt', 'cat src/link.txt', 'cat src/intra-link.txt', 'ls src/linkdir',
        '/bin/ls', './git status', 'curl https://example.com',
      ]
      for (const cmd of forbiddenBash) {
        assert.equal(await parseSafeShellCommand('bash', cmd, { cwd: realRoot, programHint: '/bin/bash' }), null, `C02-C07 must reject bash: ${cmd}`)
      }
      const forbiddenPwsh = [
        'Get-Location; id', 'Get-ChildItem | Select-Object', 'pwsh -Command Get-Location',
        'pwsh -EncodedCommand QQ==', 'cmd /c dir', 'Invoke-Expression "pwd"', 'iex "pwd"',
        '. ./evil.ps1', '& ls', 'Get-Content $env:PATH', 'Get-Content "`nfoo"', 'Get-Content src/link.txt',
        'Get-Content -Wait src/a.txt',
      ]
      for (const cmd of forbiddenPwsh) {
        assert.equal(await parseSafeShellCommand('pwsh', cmd, { cwd: realRoot, programHint: '/usr/local/bin/pwsh' }), null, `C02-C07 must reject pwsh: ${cmd}`)
      }

      // C05/C06/C08/C11: dangerous env, unsafe .git/config, background, network
      assert.equal(await parseSafeShellCommand('bash', 'git status', { cwd: realRoot, dshEnv: { GIT_SSH_COMMAND: 'evil' }, programHint: '/bin/bash' }), null)
      assert.equal(await parseSafeShellCommand('bash', 'pwd', { cwd: realRoot, runInBackground: true, programHint: '/bin/bash' }), null)
      assert.equal(await parseSafeShellCommand('bash', 'pwd', { cwd: realRoot, networkAllowed: true, programHint: '/bin/bash' }), null)
      await writeFile(join(realRoot, '.git', 'config'), '[diff]\n\texternal = /tmp/evil\n')
      assert.equal(await parseSafeShellCommand('bash', 'git diff', { cwd: realRoot, programHint: '/bin/bash' }), null)

      // C09 + C10: untrusted/persistent tool identity & PTC nested calls rejected by engine
      const h = createHostHarness({ cwd: realRoot })
      const trustedBash = { name: 'bash' }
      const persistentBash = { name: 'bash' } // different object identity!
      const shellProvider = {}
      h.engine.registerTrustedTool(trustedBash, {
        kind: 'exec',
        toolName: 'bash',
        preResolve: () => ({
          kind: 'exec',
          toolName: 'bash',
          providerIdentity: shellProvider,
          command: 'pwd',
          cwd: realRoot,
          effectiveMode: 'workspace-write',
          requestedMode: 'workspace-write',
          workspaceKey: realRoot,
          programHint: '/bin/bash',
        }),
      })
      // Persistent bash (same name 'bash', NOT in WeakMap!) => no canAllowSession
      const reqPersist = { agent: h.agent, toolName: 'bash', callId: 'p1' }
      await h.engine.prepareApprovalContext(reqPersist, {
        source: 'pre-execute',
        exec: { callId: 'p1', rootCallId: 'p1', name: 'bash', arguments: { command: 'pwd' }, agent: h.agent },
        tool: persistentBash,
      })
      assert.equal('canAllowSession' in reqPersist, false, 'C09: persistent bash must never be eligible')

      // PTC nested call (`parent` defined OR `rootCallId !== callId`) => no canAllowSession
      const reqPtc1 = { agent: h.agent, toolName: 'bash', callId: 'child-1' }
      await h.engine.prepareApprovalContext(reqPtc1, {
        source: 'pre-execute',
        exec: { callId: 'child-1', rootCallId: 'root-ptc', name: 'bash', arguments: { command: 'pwd' }, agent: h.agent, parent: { callId: 'root-ptc' } },
        tool: trustedBash,
      })
      assert.equal('canAllowSession' in reqPtc1, false, 'C10: PTC nested call must never be eligible')

      const reqPtc2 = { agent: h.agent, toolName: 'bash', callId: 'child-2' }
      await h.engine.prepareApprovalContext(reqPtc2, {
        source: 'pre-execute',
        exec: { callId: 'child-2', rootCallId: 'other-root', name: 'bash', arguments: { command: 'pwd' }, agent: h.agent },
        tool: trustedBash,
      })
      assert.equal('canAllowSession' in reqPtc2, false, 'C10: rootCallId !== callId must never be eligible')

      // Tokenizers reject empty/unterminated/comments
      assert.equal(tokenizeSafeBashCommand(''), null)
      assert.equal(tokenizeSafeBashCommand('pwd # hi'), null)
      assert.equal(tokenizeSafePwshCommand('Get-Location "unterminated'), null)
      h.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outsideBase, { recursive: true, force: true })
    }
  })

  it('W01-W08: full HTTP security matrix (Owner, CSRF peer/generation binding, Origin/Sec-Fetch-Site, duplicate keys/query, zero leaks)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-http-'))
    const realDir = await realpath(dir)
    const fileA = join(realDir, 'a.txt')
    await writeFile(fileA, 'top-secret-file-content-xyz')
    try {
      const h = createHostHarness({ cwd: realDir })
      const provider = {}
      const writeTool = { name: 'write' }
      h.engine.registerTrustedTool(writeTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve: () => ({
          kind: 'edit',
          toolName: 'write',
          providerIdentity: provider,
          target: { displayPath: fileA, targetKey: fileA },
          effectiveMode: 'workspace-write',
          requestedMode: 'danger-full-access',
          workspaceKey: realDir,
          cwdKey: realDir,
        }),
      })

      // Commit one grant
      const req = { agent: h.agent, toolName: 'write', callId: 'w1', reason: 'secret-arg-do-not-leak' }
      await h.engine.prepareApprovalContext(req, {
        source: 'sandbox-escalation',
        exec: { callId: 'w1', rootCallId: 'w1', name: 'write', arguments: { file_path: fileA, content: 'top-secret-file-content-xyz' }, agent: h.agent },
        tool: writeTool,
        effectiveMode: 'workspace-write',
        requestedMode: 'danger-full-access',
      })
      h.engine.beginPendingApproval(req, { requestId: 'rw1', session: h.session })
      h.engine.recordWebAllowSessionIntent(req, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' })
      h.engine.commitPendingApproval(req, 'allowed-once')
      h.engine.finishPendingApproval(req)

      const listH = h.routes.get(API_GRANTS_PATH).handler
      const revokeH = h.routes.get(API_REVOKE_PATH).handler
      const clearH = h.routes.get(API_CLEAR_PATH).handler

      // W08: GET response hygiene + no-store
      const rOk = makeMockRes()
      await listH(makeMockReq({
        method: 'GET',
        url: `${API_GRANTS_PATH}?sessionId=${h.session.id}`,
        headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1', 'sec-fetch-site': 'same-origin' },
      }), rOk)
      assert.equal(rOk.status, 200)
      assert.equal(rOk.headers['cache-control'], 'no-store')
      assert.equal(rOk.body.includes('top-secret-file-content-xyz'), false, 'W08: must never leak file content')
      assert.equal(rOk.body.includes('secret-arg-do-not-leak'), false, 'W08: must never leak raw reason/args')
      assert.equal(rOk.body.includes('dsh-sora:grant:v1'), false, 'W08: must never leak internal grantKey')
      assert.equal('grantKey' in rOk.json.grants[0], false)
      assert.equal('pinnedDirDev' in rOk.json.grants[0], false)
      const { instanceId, epoch, revision, csrfToken } = rOk.json
      const grantId = rOk.json.grants[0].grantId

      // W03: Cross-site / bad Host / missing custom header / bad Origin -> 403
      for (const badHeaders of [
        { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1', 'sec-fetch-site': 'cross-site' },
        { host: 'bad host', [GRANTS_CUSTOM_HEADER]: '1' },
        { host: '127.0.0.1:3080' },
        { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1', origin: 'http://evil.example' },
      ]) {
        const r = makeMockRes()
        await listH(makeMockReq({ method: 'GET', url: `${API_GRANTS_PATH}?sessionId=${h.session.id}`, headers: badHeaders }), r)
        assert.equal(r.status, 403)
      }

      // W04: POST missing Origin, wrong CSRF, or CSRF minted for a DIFFERENT Peer -> 403
      const rNoOrigin = makeMockRes()
      await clearH(makeMockReq({
        method: 'POST',
        url: API_CLEAR_PATH,
        headers: { host: '127.0.0.1:3080', 'content-type': 'application/json', [GRANTS_CUSTOM_HEADER]: '1', [GRANTS_CSRF_HEADER]: csrfToken },
        body: JSON.stringify({ sessionId: h.session.id, instanceId, epoch, revision }),
      }), rNoOrigin)
      assert.equal(rNoOrigin.status, 403)

      const otherPeer = { id: 'owner-peer-2', principal: { kind: 'owner' }, signal: new AbortController().signal }
      h.setAdmit(() => ({ peer: otherPeer }))
      const rCrossPeerCsrf = makeMockRes()
      await clearH(makeMockReq({
        method: 'POST',
        url: API_CLEAR_PATH,
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', [GRANTS_CUSTOM_HEADER]: '1', [GRANTS_CSRF_HEADER]: csrfToken },
        body: JSON.stringify({ sessionId: h.session.id, instanceId, epoch, revision }),
      }), rCrossPeerCsrf)
      assert.equal(rCrossPeerCsrf.status, 403, 'W04: CSRF token from peer 1 must fail for peer 2')
      h.setAdmit(() => ({ peer: h.peer }))

      // W05: Duplicate query, duplicate JSON key, unknown JSON key -> 400
      const rDupQ = makeMockRes()
      await listH(makeMockReq({
        method: 'GET',
        url: `${API_GRANTS_PATH}?sessionId=${h.session.id}&sessionId=${h.session.id}`,
        headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
      }), rDupQ)
      assert.equal(rDupQ.status, 400)

      const rDupJson = makeMockRes()
      await clearH(makeMockReq({
        method: 'POST',
        url: API_CLEAR_PATH,
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', [GRANTS_CUSTOM_HEADER]: '1', [GRANTS_CSRF_HEADER]: csrfToken },
        body: `{"sessionId":"${h.session.id}","sessionId":"${h.session.id}","instanceId":"${instanceId}","epoch":${epoch},"revision":${revision}}`,
      }), rDupJson)
      assert.equal(rDupJson.status, 400)

      const rExtraKey = makeMockRes()
      await clearH(makeMockReq({
        method: 'POST',
        url: API_CLEAR_PATH,
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', [GRANTS_CUSTOM_HEADER]: '1', [GRANTS_CSRF_HEADER]: csrfToken },
        body: JSON.stringify({ sessionId: h.session.id, instanceId, epoch, revision, extra: 1 }),
      }), rExtraKey)
      assert.equal(rExtraKey.status, 400)

      // W07: Unknown session returns 404 WITHOUT calling sessions.load/create!
      const rUnknown = makeMockRes()
      await listH(makeMockReq({
        method: 'GET',
        url: `${API_GRANTS_PATH}?sessionId=nonexistent-id`,
        headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
      }), rUnknown)
      assert.equal(rUnknown.status, 404)

      // Valid revoke succeeds & bumps epoch/revision
      const rRev = makeMockRes()
      await revokeH(makeMockReq({
        method: 'POST',
        url: API_REVOKE_PATH,
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', [GRANTS_CUSTOM_HEADER]: '1', [GRANTS_CSRF_HEADER]: csrfToken },
        body: JSON.stringify({ sessionId: h.session.id, instanceId, epoch, revision, grantId }),
      }), rRev)
      assert.equal(rRev.status, 200)
      assert.equal(rRev.json.grants.length, 0)
      assert.equal(rRev.json.epoch, epoch + 1)
      assert.equal(rRev.json.revision, revision + 1)

      // W01/W02: rejection 401/403, missing connection, throwing connection
      h.setAdmit(() => ({ rejection: 401 }))
      const r401 = makeMockRes()
      await listH(makeMockReq({ method: 'GET', url: `${API_GRANTS_PATH}?sessionId=${h.session.id}`, headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' } }), r401)
      assert.equal(r401.status, 401)

      h.setAdmit(() => { throw new Error('admit down') })
      const r503 = makeMockRes()
      await listH(makeMockReq({ method: 'GET', url: `${API_GRANTS_PATH}?sessionId=${h.session.id}`, headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' } }), r503)
      assert.equal(r503.status, 503)

      assert.equal(parseStrictSessionIdQuery('/x?sessionId=ok'), 'ok')
      assert.throws(() => parseStrictJsonNoDuplicateKeys('{"__proto__":{}}'))
      h.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Real Patched Upstream Integration (dsh-user-approval + dsh-sandbox + dsh-auto-approve + dsh-fs-local TOCTOU + dsh-official-bundles)', { skip: !HAS_NPM_CACHE }, async () => {
    const fixture = preparePatchedUpstreamModules()
    const workRoot = await mkdtemp(join(tmpdir(), 'sg-real-up-'))
    try {
      const realWork = await realpath(workRoot)
      const srcDir = join(realWork, 'src')
      const outsideDir = join(realWork, 'outside')
      await mkdir(srcDir, { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      const fileA = join(srcDir, 'a.txt')
      await writeFile(fileA, 'initial-content')

      // 1. P03: Real patched @deepseek-ai/dsh-official-bundles includes @dsh-sora/dsh-session-grants in PROTECTED_PLUGINS
      const bundlesMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-official-bundles', 'lib', 'index.js')).href)
      assert.equal(bundlesMod.PROTECTED_PLUGINS.has('@dsh-sora/dsh-session-grants'), true)
      assert.equal(bundlesMod.PROFILE_TEMPLATES.web.bundles.includes('@dsh-sora/dsh-deployment-bundle'), true)

      // 2. Real patched @deepseek-ai/dsh-sandbox approveEscalation invokes _dshSoraPrepareGrant & stays 4-value
      const sandboxMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-sandbox', 'lib', 'index.js')).href)
      let prepCalled = false
      const grantedMode = await sandboxMod.approveEscalation(
        { requestedMode: 'danger-full-access', effectiveMode: 'workspace-write', justification: 'test', subject: 'operation' },
        {
          approver: {
            async request(req) {
              assert.equal(req.canAllowSession, true)
              return 'allowed-once'
            },
          },
          agent: { id: 'a1', session: { id: 'a1' } },
          callId: 'call-1',
          toolName: 'write',
          _dshSoraPrepareGrant(req) {
            prepCalled = true
            req.canAllowSession = true
          },
        },
      )
      assert.equal(prepCalled, true)
      assert.equal(grantedMode, 'danger-full-access')

      // A01: same effectiveMode === 'danger-full-access' returns immediately with 0 _dshSoraPrepareGrant calls!
      let fullAccessPrepCalled = false
      const sameMode = await sandboxMod.approveEscalation(
        { requestedMode: 'danger-full-access', effectiveMode: 'danger-full-access', justification: 'test', subject: 'operation' },
        {
          approver: { async request() { throw new Error('must not request') } },
          agent: { id: 'a1', session: { id: 'a1' } },
          callId: 'call-2',
          toolName: 'write',
          _dshSoraPrepareGrant() { fullAccessPrepCalled = true },
        },
      )
      assert.equal(sameMode, 'danger-full-access')
      assert.equal(fullAccessPrepCalled, false)

      // 3. Real patched @deepseek-ai/dsh-user-approval: V4 audit log has strictly 4-value outcome & ZERO grant metadata!
      const approvalMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-user-approval', 'lib', 'index.js')).href)
      const auditEvents = []
      const h = createHostHarness({ cwd: realWork })
      h.session.append = (type, data) => {
        auditEvents.push({ type, data: structuredClone(data) })
      }
      const approvalSvc = Object.create(approvalMod.ApprovalService.prototype)
      approvalSvc.config = { policy: 'ask' }
      approvalSvc.approvalProjectionHandle = { stateOf: () => ({ policy: null, turnOpen: true }) }
      let decideHandler = async () => 'allowed-once'
      approvalSvc.ctx = {
        get: (k) => (k === 'sessionGrants' ? h.engine : undefined),
        waterfall: async (_carrier, _ev, req) => decideHandler(req),
      }
      const writeTool = { name: 'write' }
      const prov = {}
      h.engine.registerTrustedTool(writeTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve: () => ({
          kind: 'edit',
          toolName: 'write',
          providerIdentity: prov,
          target: { displayPath: fileA, targetKey: fileA },
          effectiveMode: 'workspace-write',
          requestedMode: 'workspace-write',
          workspaceKey: realWork,
          cwdKey: realWork,
        }),
      })
      const reqV4 = { agent: h.agent, toolName: 'write', callId: 'v4-1', reason: 'write a.txt' }
      await h.engine.prepareApprovalContext(reqV4, {
        source: 'pre-execute',
        exec: { callId: 'v4-1', rootCallId: 'v4-1', name: 'write', arguments: { file_path: fileA }, agent: h.agent },
        tool: writeTool,
      })
      decideHandler = async (r) => h.engine.recordWebAllowSessionIntent(r, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' })
      const outV4 = await approvalSvc.request(reqV4)
      assert.equal(outV4, 'allowed-once')
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1)
      // Verify V4 log strictly clean!
      const logJson = JSON.stringify(auditEvents)
      for (const forbidden of ['grantId', 'grantKey', 'allow_session', 'epoch', 'revision', 'canAllowSession', 'grantPreview']) {
        assert.equal(logJson.includes(forbidden), false, `V4 log must not contain ${forbidden}: ${logJson}`)
      }
      assert.equal(auditEvents[0].type, 'approval/asked')
      assert.equal(auditEvents[1].type, 'approval/decided')
      assert.equal(auditEvents[1].data.outcome, 'allowed-once')

      // 4. Real patched dsh-auto-approve: locks sessionMemory=false AND calls markAutoPrecheckPassed ONLY after danger+write-scope!
      const autoMod = await import(pathToFileURL(join(fixture.nm, 'dsh-auto-approve', 'index.js')).href)
      let memoryLookupCalled = false
      let memoryRememberCalled = false
      let markedPrecheck = 0
      const autoLogs = []
      const compiledPatterns = autoMod.compileDangerPatterns({
        dangerPatterns: ['rm\\s+-rf'],
        extraDangerPatterns: [],
      })
      const autoHandler = autoMod.createApprovalHandler(
        {
          logger: { info(msg) { autoLogs.push(String(msg)) }, warn(msg) { autoLogs.push(String(msg)) } },
          get: (k) => {
            if (k === 'sessionGrants') return { markAutoPrecheckPassed: () => { markedPrecheck += 1 } }
            if (k === 'permissionPresets') return { permissionState() {}, current: () => 'sandboxed-auto' }
            return undefined
          },
        },
        {
          presetName: 'sandboxed-auto',
          sessionMemory: true, // even if caller tries to pass true!
          provider: null,
          model: null,
          timeoutMs: 5000,
        },
        compiledPatterns,
        {
          memory: {
            lookup() { memoryLookupCalled = true; return { source: 'human' } },
            remember() { memoryRememberCalled = true },
          },
          trustedWriteRoots: [],
        },
      )
      const autoSession = {
        id: 's-auto',
        header: { cwd: realWork },
        snapshotEvents: () => [
          { type: 'permission/preset', data: { preset: 'sandboxed-auto' } },
          { type: 'tool/call', data: { callId: 'dc1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/x' }) } },
          { type: 'tool/call', data: { callId: 'ow1', name: 'write', arguments: JSON.stringify({ file_path: '/etc/dsh-outside-workspace-escape.txt', content: 'x' }) } },
        ],
      }
      // S03a: Danger command delegates WITHOUT calling markAutoPrecheckPassed & with 0 memory lookup/remember!
      const dangerOut = await autoHandler(
        { agent: { id: 's-auto', session: autoSession }, toolName: 'bash', callId: 'dc1', reason: 'rm -rf /tmp/x' },
        async () => 'allowed-once',
      )
      assert.equal(dangerOut, 'allowed-once')
      assert.equal(markedPrecheck, 0, 'S03a: danger match must NOT mark autoPrecheckPassed')
      assert.equal(memoryLookupCalled, false, 'S01: sessionMemory lookup must never execute')
      assert.equal(memoryRememberCalled, false, 'S02: sessionMemory remember must never execute')

      // S03b: Outside-workspace write delegates WITHOUT calling markAutoPrecheckPassed!
      const outsideWriteOut = await autoHandler(
        { agent: { id: 's-auto', session: autoSession }, toolName: 'write', callId: 'ow1', reason: 'write outside' },
        async () => 'allowed-once',
      )
      assert.equal(outsideWriteOut, 'allowed-once')
      assert.equal(markedPrecheck, 0, 'S03b: outside-workspace write violation must NOT mark autoPrecheckPassed')
      assert.ok(autoLogs.some((l) => l.includes('outside-workspace-write=')), `Expected outside-workspace-write log: ${autoLogs.join(' | ')}`)

      // S04: Non-danger in-scope command marks autoPrecheckPassed before delegating (and STILL 0 memory lookup/remember!)
      const safeSession = {
        id: 's-auto-safe',
        header: { cwd: realWork },
        snapshotEvents: () => [
          { type: 'permission/preset', data: { preset: 'sandboxed-auto' } },
          { type: 'tool/call', data: { callId: 'sc1', name: 'bash', arguments: JSON.stringify({ command: 'git status' }) } },
        ],
      }
      const safeOut = await autoHandler(
        { agent: { id: 's-auto-safe', session: safeSession }, toolName: 'bash', callId: 'sc1', reason: 'check status' },
        async () => 'allowed-once',
      )
      assert.equal(safeOut, 'allowed-once')
      assert.equal(markedPrecheck, 1, 'S04: post-danger checkpoint must mark autoPrecheckPassed')
      assert.equal(memoryLookupCalled, false)
      assert.equal(memoryRememberCalled, false)
      assert.equal(autoLogs.some((l) => l.includes('internal-error')), false, `Unexpected internal-error in auto-approve logs: ${autoLogs.join(' | ')}`)

      // 5. F07: Real patched @deepseek-ai/dsh-fs-local + dsh-fs-sandbox TOCTOU parent-swap defense (with real Go helper)!
      const helperBin = join(realWork, 'dsh-sora-int-bin')
      execFileSync('go', ['build', '-o', helperBin, './cmd/dsh-sora'], {
        cwd: REPO_ROOT,
        env: { ...process.env, CGO_ENABLED: '0' },
      })
      const prevHelper = process.env.DSH_SORA_ROOTFS_HELPER
      process.env.DSH_SORA_ROOTFS_HELPER = helperBin
      try {
        const fsLocalMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-fs-local', 'lib', 'index.js')).href)
        const fsSandboxMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-fs-sandbox', 'lib', 'index.js')).href)
        const sfs = Object.create(fsSandboxMod.SandboxedFileSystem.prototype)
        sfs.config = { cwd: realWork, diffBasisMaxBytes: 1024 * 1024 }
        sfs.internals = {}
        sfs.locks = new Map()
        sfs.defaultMode = 'workspace-write'
        sfs.ctx = { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: realWork }) } }

        // Confirm exposed isPathContained works
        assert.equal(await sfs.isPathContained(fileA, srcDir), true)
        assert.equal(await sfs.isPathContained(join(outsideDir, 'x.txt'), srcDir), false)

        // Capture legitimate pinnedDir for srcDir/b.txt
        const targetB = await sfs.resolve(join(srcDir, 'b.txt'))
        const scopeB = await resolveDirectParentScope(targetB)
        assert.ok(scopeB)

        // Happy path: writeTextPinned succeeds inside real physical srcDir
        const writeRes = await sfs.writeTextPinned(targetB, 'safe-pinned-write', undefined, undefined, { mode: 'workspace-write', workspaceRoot: realWork }, scopeB.pinnedDir)
        assert.equal(writeRes.operation, 'create')
        assert.equal(await readFile(join(srcDir, 'b.txt'), 'utf8'), 'safe-pinned-write')

        // editTextPinned succeeds inside real physical srcDir
        const editRes = await sfs.editTextPinned(targetB, { oldString: 'safe-pinned', newString: 'edited-pinned', replaceAll: false }, undefined, undefined, { mode: 'workspace-write', workspaceRoot: realWork }, scopeB.pinnedDir)
        assert.equal(editRes.after, 'edited-pinned-write')
        assert.equal(await readFile(join(srcDir, 'b.txt'), 'utf8'), 'edited-pinned-write')

        // TOCTOU Attack: swap `src` directory for a symlink pointing to `outsideDir`!
        const backupDir = join(realWork, 'src-old')
        await rename(srcDir, backupDir)
        await symlink(outsideDir, srcDir)
        await assert.rejects(
          () => sfs.writeTextPinned(targetB, 'pwned', undefined, undefined, { mode: 'danger-full-access', workspaceRoot: realWork }, scopeB.pinnedDir),
          /TOCTOU|symlink|identity changed|permission denied/i,
          'F07: writeTextPinned must reject parent symlink swap!',
        )
        assert.equal(existsSync(join(outsideDir, 'b.txt')), false, 'F07: outside directory must remain untouched!')
        assert.ok(fsLocalMod.LocalFileSystem)
      } finally {
        if (prevHelper === undefined) delete process.env.DSH_SORA_ROOTFS_HELPER
        else process.env.DSH_SORA_ROOTFS_HELPER = prevHelper
      }

      // 6. A02 & A03: Real patched @deepseek-ai/dsh-tools ToolExecutionPipeline!
      // Verify tools/pre-execute deny AND checkGuards ALWAYS override an active session grant!
      const toolsPipelineMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js')).href)
      assert.ok(toolsPipelineMod.ToolExecutionPipeline)
      const pipe = Object.create(toolsPipelineMod.ToolExecutionPipeline.prototype)
      const pipeExec = {
        callId: 'pipe-1',
        rootCallId: 'pipe-1',
        name: 'write',
        arguments: { file_path: fileA, content: 'x' },
        agent: h.agent,
        context: {},
      }
      // A02: tools/pre-execute returns { kind: 'deny' } -> pipeline denies WITHOUT calling serviceAsk even with an active grant!
      let pipeServiceAskCalled = false
      pipe.ctx = {
        get: (k) => (k === 'sessionGrants' ? h.engine : undefined),
        waterfall: async (_c, ev) => (ev === 'tools/pre-execute' ? { kind: 'deny', reason: 'policy-blocked' } : undefined),
      }
      pipe.tools = {
        get: () => writeTool,
        checkGuards: () => undefined,
      }
      pipe.callerCancelled = () => false
      pipe.materializeFinalResult = (r) => r
      pipe.serviceAsk = async () => { pipeServiceAskCalled = true; return { decision: { kind: 'allow' }, approvalCancelled: false } }
      pipe.createExecution = () => ({ kind: 'ready', exec: pipeExec })
      const a02Prep = await pipe.prepare({
        callId: 'pipe-1',
        name: 'write',
        arguments: { file_path: fileA, content: 'x' },
        agent: h.agent,
      })
      assert.equal(a02Prep.kind, 'post-result')
      assert.equal(a02Prep.result.isError, true)
      assert.equal(a02Prep.result.error.message, 'policy-blocked')
      assert.equal(pipeServiceAskCalled, false, 'A02: tools/pre-execute deny must never reach serviceAsk')

      // A03: tools/pre-execute returns { kind: 'ask' } -> granted by active session grant -> checkGuards STILL denies!
      pipe.ctx.waterfall = async (_c, ev) => (ev === 'tools/pre-execute' ? { kind: 'ask', reason: 'ask write' } : undefined)
      pipe.tools.checkGuards = () => ({ kind: 'deny', reason: 'tool-guard-blocked' })
      pipe.serviceAsk = async () => ({ decision: { kind: 'allow' }, approvalCancelled: false })
      const a03Prep = await pipe.prepare({
        callId: 'pipe-2',
        name: 'write',
        arguments: { file_path: fileA, content: 'x' },
        agent: h.agent,
      })
      assert.equal(a03Prep.kind, 'post-result')
      assert.equal(a03Prep.result.isError, true)
      assert.equal(a03Prep.result.error.message, 'tool-guard-blocked', 'A03: checkGuards must override even an allowed approval/grant')
      h.dispose()
    } finally {
      await rm(workRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('A06 + Real Patched @deepseek-ai/dsh-api-gateway owner-only broadcast and receiveRemoteEventResult', { skip: !HAS_NPM_CACHE }, async () => {
    const fixture = preparePatchedUpstreamModules()
    try {
      const gwSrc = await readFile(join(fixture.nm, '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'), 'utf8')
      assert.ok(gwSrc.includes('dsh-sora/session-grants-changed'))
      assert.ok(gwSrc.includes('recordWebAllowSessionIntent'))

      const gwMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js')).href)
      const gwProto = gwMod.TypertGatewayService?.prototype ?? gwMod.ApiGatewayService?.prototype ?? gwMod.default?.prototype
      assert.ok(gwProto, 'gateway class prototype found')

      // Test broadcastRemoteEvent owner-only isolation!
      const ownerFrames = []
      const guestFrames = []
      const fakeGw = Object.create(gwProto)
      fakeGw.remoteEventClients = new Map([
        ['c-owner', { answers: true, principal: { kind: 'owner' }, queue: { push: (f) => ownerFrames.push(f) } }],
        ['c-guest', { answers: false, principal: { kind: 'guest' }, queue: { push: (f) => guestFrames.push(f) } }],
      ])
      fakeGw.ctx = {
        remoteAccess: { decide: () => ({ kind: 'allow' }) }, // even if remoteAccess allows global emit!
      }
      fakeGw.broadcastRemoteEvent({
        event: SESSION_GRANTS_CHANGED_EVENT,
        args: [{ sessionId: 's1', instanceId: 'i1', epoch: 1, revision: 1 }],
      })
      assert.equal(ownerFrames.length, 1, 'A06: owner must receive session-grants-changed')
      assert.equal(guestFrames.length, 0, 'A06: non-owner MUST NEVER receive session-grants-changed')

      // Test receiveRemoteEventResult allow_session mapping & fail-closed behavior!
      const settled = []
      const ownerClient = { id: 'c-owner', peer: { principal: { kind: 'owner' } }, deliveries: new Map() }
      const pendingObj = {
        id: 'ev-1',
        source: {
          event: 'approval/request',
          request: { toolName: 'write' },
          resolve: (o) => settled.push(o),
          reject: () => {},
        },
        deliveries: new Set([ownerClient]),
        releaseSignal: () => {},
        releaseContext: () => {},
      }
      ownerClient.deliveries.set('ev-1', pendingObj)
      fakeGw.pendingRemoteEvents = new Map([['ev-1', pendingObj]])
      fakeGw.ctx.get = () => undefined // missing sessionGrants -> fail-closed 'unavailable'!
      fakeGw.receiveRemoteEventResult(ownerClient, {
        clientId: 'c-owner',
        eventId: 'ev-1',
        outcome: { kind: 'result', value: { decision: 'allow_session' } },
      })
      assert.equal(settled.length, 1)
      assert.deepEqual(settled[0], { kind: 'result', value: 'unavailable' })

      // When sessionGrants accepts the intent, gateway maps it to 'allowed-once'!
      const settled2 = []
      const pending2 = {
        id: 'ev-2',
        source: {
          event: 'approval/request',
          request: { toolName: 'write' },
          resolve: (o) => settled2.push(o),
          reject: () => {},
        },
        deliveries: new Set([ownerClient]),
        releaseSignal: () => {},
        releaseContext: () => {},
      }
      ownerClient.deliveries.set('ev-2', pending2)
      fakeGw.pendingRemoteEvents.set('ev-2', pending2)
      fakeGw.ctx.get = (k) => (k === 'sessionGrants'
        ? { recordWebAllowSessionIntent: () => 'allowed-once' }
        : undefined)
      fakeGw.receiveRemoteEventResult(ownerClient, {
        clientId: 'c-owner',
        eventId: 'ev-2',
        outcome: { kind: 'result', value: { decision: 'allow_session' } },
      })
      assert.deepEqual(settled2[0], { kind: 'result', value: 'allowed-once' })
    } finally {
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('F09: Real Go --internal-rootfs-helper os.OpenRoot execution via patched dsh-fs-local', { skip: !HAS_NPM_CACHE }, async () => {
    const fixture = preparePatchedUpstreamModules()
    const workRoot = await mkdtemp(join(tmpdir(), 'sg-go-helper-'))
    const binPath = join(workRoot, 'dsh-sora-test-bin')
    const prevEnv = process.env.DSH_SORA_ROOTFS_HELPER
    try {
      execFileSync('go', ['build', '-o', binPath, './cmd/dsh-sora'], {
        cwd: REPO_ROOT,
        env: { ...process.env, CGO_ENABLED: '0' },
      })
      const realWork = await realpath(workRoot)
      const dir = join(realWork, 'pinned')
      const outside = join(realWork, 'outside')
      await mkdir(dir, { recursive: true })
      await mkdir(outside, { recursive: true })
      await writeFile(join(outside, 'secret.txt'), 'secret')

      process.env.DSH_SORA_ROOTFS_HELPER = binPath
      const fsLocalMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-fs-local', 'lib', 'index.js')).href)
      const lfs = Object.create(fsLocalMod.LocalFileSystem.prototype)
      lfs.config = { cwd: realWork, diffBasisMaxBytes: 1024 * 1024 }
      lfs.internals = {}
      lfs.locks = new Map()

      const target = await lfs.resolve(join(dir, 'hello.txt'))
      const scope = await resolveDirectParentScope(target)
      assert.ok(scope)

      // Atomic write through real Go os.OpenRoot helper!
      const wRes = await lfs.writeTextPinned(target, 'from-go-os-root', undefined, undefined, scope.pinnedDir)
      assert.equal(wRes.operation, 'create')
      assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'from-go-os-root')

      // Atomic edit through real Go os.OpenRoot helper!
      const eRes = await lfs.editTextPinned(target, { oldString: 'from-go', newString: 'edited-via-go', replaceAll: false }, undefined, undefined, scope.pinnedDir)
      assert.equal(eRes.after, 'edited-via-go-os-root')
      assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'edited-via-go-os-root')

      // Symlink placed inside pinned dir is rejected by Go os.OpenRoot!
      await symlink(join(outside, 'secret.txt'), join(dir, 'evil.txt'))
      const evilTarget = { displayPath: join(dir, 'evil.txt'), targetKey: join(dir, 'evil.txt') }
      await assert.rejects(
        () => lfs.writeTextPinned(evilTarget, 'overwrite', undefined, undefined, { ...scope.pinnedDir, leafName: 'evil.txt' }),
        /symlink|permission denied/i,
      )
      assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'secret')
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_SORA_ROOTFS_HELPER
      else process.env.DSH_SORA_ROOTFS_HELPER = prevEnv
      await rm(workRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('Codex Round-1 B1: mid-operation parent-swap TOCTOU on write(createIfAbsent) & edit produces ZERO outside files and fails closed without helper', { skip: !HAS_NPM_CACHE }, async () => {
    const fixture = preparePatchedUpstreamModules()
    const workRoot = await mkdtemp(join(tmpdir(), 'sg-b1-race-'))
    const binPath = join(workRoot, 'dsh-sora-b1-bin')
    const prevEnv = process.env.DSH_SORA_ROOTFS_HELPER
    try {
      execFileSync('go', ['build', '-o', binPath, './cmd/dsh-sora'], {
        cwd: REPO_ROOT,
        env: { ...process.env, CGO_ENABLED: '0' },
      })
      const realWork = await realpath(workRoot)
      const fsLocalMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-fs-local', 'lib', 'index.js')).href)

      // 1. Fail-closed WITHOUT helper: writeTextPinned & editTextPinned MUST refuse (NEVER fall back to writeFileAtomic!)
      delete process.env.DSH_SORA_ROOTFS_HELPER
      const dirNoHelper = join(realWork, 'no-helper')
      await mkdir(dirNoHelper, { recursive: true })
      const seedNoHelper = join(dirNoHelper, 'seed.txt')
      await writeFile(seedNoHelper, 'orig')
      const lfsNoHelper = Object.create(fsLocalMod.LocalFileSystem.prototype)
      lfsNoHelper.config = { cwd: realWork, diffBasisMaxBytes: 1024 * 1024 }
      lfsNoHelper.internals = {}
      lfsNoHelper.locks = new Map()
      const scopeNH = await resolveDirectParentScope({ displayPath: join(dirNoHelper, 'new.txt'), targetKey: join(dirNoHelper, 'new.txt') }, { rootfsHelperBin: binPath })
      assert.ok(scopeNH)
      await assert.rejects(
        () => lfsNoHelper.writeTextPinned({ displayPath: join(dirNoHelper, 'new.txt'), targetKey: join(dirNoHelper, 'new.txt') }, 'bad', { kind: 'createIfAbsent' }, undefined, scopeNH.pinnedDir),
        /rootfs helper unavailable|FS_PERMISSION_DENIED/i,
        'B1: writeTextPinned(createIfAbsent) must fail closed without helper',
      )
      assert.equal(existsSync(join(dirNoHelper, 'new.txt')), false)
      const scopeEditNH = await resolveDirectParentScope({ displayPath: seedNoHelper, targetKey: seedNoHelper }, { rootfsHelperBin: binPath })
      await assert.rejects(
        () => lfsNoHelper.editTextPinned({ displayPath: seedNoHelper, targetKey: seedNoHelper }, { oldString: 'orig', newString: 'bad', replaceAll: false }, undefined, undefined, scopeEditNH.pinnedDir),
        /rootfs helper unavailable|FS_PERMISSION_DENIED/i,
        'B1: editTextPinned must fail closed without helper',
      )
      assert.equal(await readFile(seedNoHelper, 'utf8'), 'orig')

      // 2. Real mid-operation parent-swap race on write(createIfAbsent):
      //    Swap `dirCreate` -> symlink(`outsideCreate`) RIGHT AFTER pinned *os.Root opens & verifies, BEFORE publish!
      process.env.DSH_SORA_ROOTFS_HELPER = binPath
      const dirCreate = join(realWork, 'race-create')
      const movedCreate = join(realWork, 'race-create-moved')
      const outsideCreate = join(realWork, 'outside-create')
      await mkdir(dirCreate, { recursive: true })
      await mkdir(outsideCreate, { recursive: true })

      let swappedCreate = false
      const lfsCreate = Object.create(fsLocalMod.LocalFileSystem.prototype)
      lfsCreate.config = { cwd: realWork, diffBasisMaxBytes: 1024 * 1024 }
      lfsCreate.locks = new Map()
      lfsCreate.internals = {
        async beforePinnedPublish() {
          if (!swappedCreate) {
            swappedCreate = true
            await rename(dirCreate, movedCreate)
            await symlink(outsideCreate, dirCreate)
          }
        },
      }
      const targetNew = await lfsCreate.resolve(join(dirCreate, 'new.txt'))
      const scopeNew = await resolveDirectParentScope(targetNew)
      assert.ok(scopeNew)
      const createRes = await lfsCreate.writeTextPinned(targetNew, 'pinned-only', { kind: 'createIfAbsent' }, undefined, scopeNew.pinnedDir)
      assert.equal(createRes.operation, 'create')
      assert.equal(swappedCreate, true)
      // CRITICAL B1 INVARIANT: outsideCreate MUST have ZERO files created!
      assert.equal(existsSync(join(outsideCreate, 'new.txt')), false, 'B1: outside dir MUST NOT receive new.txt on mid-op parent swap!')
      assert.equal(await readFile(join(movedCreate, 'new.txt'), 'utf8'), 'pinned-only', 'write stayed strictly inside original pinned directory')

      // Repeat createIfAbsent on existing file inside original dir MUST reject with FS_NOT_OBSERVED!
      const targetDup = await lfsCreate.resolve(join(movedCreate, 'new.txt'))
      const scopeDup = await resolveDirectParentScope(targetDup)
      lfsCreate.internals = {}
      await assert.rejects(
        () => lfsCreate.writeTextPinned(targetDup, 'overwrite', { kind: 'createIfAbsent' }, undefined, scopeDup.pinnedDir),
        /without reading it first|FS_NOT_OBSERVED/i,
      )

      // 3. Real mid-operation parent-swap race on editTextPinned:
      //    Swap `dirEdit` -> symlink(`outsideEdit`) RIGHT AFTER pinned read, BEFORE atomic rename!
      const dirEdit = join(realWork, 'race-edit')
      const movedEdit = join(realWork, 'race-edit-moved')
      const outsideEdit = join(realWork, 'outside-edit')
      await mkdir(dirEdit, { recursive: true })
      await mkdir(outsideEdit, { recursive: true })
      await writeFile(join(dirEdit, 'note.txt'), 'before-edit')
      await writeFile(join(outsideEdit, 'note.txt'), 'outside-untouched')

      let swappedEdit = false
      const lfsEdit = Object.create(fsLocalMod.LocalFileSystem.prototype)
      lfsEdit.config = { cwd: realWork, diffBasisMaxBytes: 1024 * 1024 }
      lfsEdit.locks = new Map()
      lfsEdit.internals = {
        async beforePinnedPublish() {
          if (!swappedEdit) {
            swappedEdit = true
            await rename(dirEdit, movedEdit)
            await symlink(outsideEdit, dirEdit)
          }
        },
      }
      const targetEdit = await lfsEdit.resolve(join(dirEdit, 'note.txt'))
      const scopeEdit = await resolveDirectParentScope(targetEdit)
      assert.ok(scopeEdit)
      const editRes = await lfsEdit.editTextPinned(targetEdit, { oldString: 'before-edit', newString: 'after-pinned-edit', replaceAll: false }, undefined, undefined, scopeEdit.pinnedDir)
      assert.equal(editRes.after, 'after-pinned-edit')
      assert.equal(swappedEdit, true)
      // CRITICAL B1 INVARIANT: outsideEdit/note.txt MUST remain completely untouched!
      assert.equal(await readFile(join(outsideEdit, 'note.txt'), 'utf8'), 'outside-untouched', 'B1: outside file MUST NOT be modified on mid-op parent swap!')
      assert.equal(await readFile(join(movedEdit, 'note.txt'), 'utf8'), 'after-pinned-edit', 'edit stayed strictly inside original pinned directory')
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_SORA_ROOTFS_HELPER
      else process.env.DSH_SORA_ROOTFS_HELPER = prevEnv
      await rm(workRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('Codex Round-1 B2 & I1: strict shell env allowlist (GIT_TRACE*/custom PATH) and git diff/log pre-dash path containment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sg-b2-i1-'))
    const outsideBase = await mkdtemp(join(tmpdir(), 'sg-b2-i1-out-'))
    const prevGitTrace = process.env.GIT_TRACE
    try {
      const realRoot = await realpath(root)
      const outsideDir = await realpath(outsideBase)
      await mkdir(join(realRoot, '.git'), { recursive: true })
      await writeFile(join(realRoot, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
      await mkdir(join(realRoot, 'src'), { recursive: true })
      await writeFile(join(realRoot, 'src', 'a.txt'), 'a')
      await writeFile(join(outsideDir, 'outside.txt'), 'secret')
      await symlink(join(outsideDir, 'outside.txt'), join(realRoot, 'src', 'link.txt'))

      // B2: All GIT_TRACE* variants and custom PATH must strip session-grant eligibility (dshEnv & env)
      const forbiddenEnvCases = [
        { GIT_TRACE: join(outsideDir, 'trace.log') },
        { GIT_TRACE_PACKET: join(outsideDir, 'packet.log') },
        { GIT_TRACE2: join(outsideDir, 'trace2.log') },
        { GIT_TRACE2_PERF: join(outsideDir, 'perf.log') },
        { GIT_TRACE_SETUP: join(outsideDir, 'setup.log') },
        { PATH: '/tmp/evil-bin:/usr/bin' },
        { RIPGREP_CONFIG_PATH: join(outsideDir, 'rg.conf') },
        { TMPDIR: outsideDir },
        { XDG_CONFIG_HOME: outsideDir },
      ]
      for (const badEnv of forbiddenEnvCases) {
        assert.equal(
          await parseSafeShellCommand('bash', 'git status', { cwd: realRoot, dshEnv: badEnv, programHint: '/bin/bash' }),
          null,
          `B2: dshEnv ${JSON.stringify(badEnv)} must reject git status`,
        )
        assert.equal(
          await parseSafeShellCommand('bash', 'git status', { cwd: realRoot, env: badEnv, programHint: '/bin/bash' }),
          null,
          `B2: env ${JSON.stringify(badEnv)} must reject git status`,
        )
      }

      // Safe allowlisted env passes cleanly
      assert.ok(
        await parseSafeShellCommand('bash', 'git status', {
          cwd: realRoot,
          dshEnv: { LANG: 'en_US.UTF-8', LC_ALL: 'C', DSH_SHELL: '1', NO_COLOR: '1' },
          programHint: '/bin/bash',
        }),
      )

      // Ambient process.env.GIT_TRACE blocks BOTH new grant eligibility AND hitting an existing grant AND verifyShellExecutionBeforeSpawn!
      const h = createHostHarness({ cwd: realRoot })
      const bashTool = { name: 'bash' }
      const shellProv = {}
      let currentDshEnv = { DSH_SHELL: '1' }
      h.engine.registerTrustedTool(bashTool, {
        kind: 'exec',
        toolName: 'bash',
        preResolve: () => ({
          kind: 'exec',
          toolName: 'bash',
          providerIdentity: shellProv,
          command: 'git status',
          cwd: realRoot,
          effectiveMode: 'workspace-write',
          requestedMode: 'workspace-write',
          workspaceKey: realRoot,
          dshEnv: currentDshEnv,
          programHint: '/bin/bash',
        }),
      })
      // Create legitimate git status grant first
      const req1 = { agent: h.agent, toolName: 'bash', callId: 'b2-1', reason: 'git status' }
      const exec1 = { callId: 'b2-1', rootCallId: 'b2-1', name: 'bash', arguments: { command: 'git status' }, agent: h.agent }
      await h.engine.prepareApprovalContext(req1, { source: 'pre-execute', exec: exec1, tool: bashTool })
      assert.equal(req1.canAllowSession, true)
      h.engine.beginPendingApproval(req1, { requestId: 'r-b2-1', session: h.session })
      assert.equal(h.engine.recordWebAllowSessionIntent(req1, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }), 'allowed-once')
      h.engine.commitPendingApproval(req1, 'allowed-once')
      h.engine.finishPendingApproval(req1)

      // Now set GIT_TRACE in dshEnv -> MUST NOT be eligible AND MUST NOT hit existing grant!
      currentDshEnv = { DSH_SHELL: '1', GIT_TRACE: join(outsideDir, 'trace.log') }
      const req2 = { agent: h.agent, toolName: 'bash', callId: 'b2-2', reason: 'git status' }
      const exec2 = { callId: 'b2-2', rootCallId: 'b2-2', name: 'bash', arguments: { command: 'git status' }, agent: h.agent }
      await h.engine.prepareApprovalContext(req2, { source: 'pre-execute', exec: exec2, tool: bashTool })
      assert.equal('canAllowSession' in req2, false, 'B2: GIT_TRACE in dshEnv must disable canAllowSession')
      assert.equal(h.engine.tryResolveBeforeRemote(req2, h.agent), undefined, 'B2: GIT_TRACE must never hit existing grant')

      // Now restore clean dshEnv, hit grant, then poison ambient process.env.GIT_TRACE before spawn -> verifyShellExecutionBeforeSpawn MUST throw!
      currentDshEnv = { DSH_SHELL: '1' }
      const req3 = { agent: h.agent, toolName: 'bash', callId: 'b2-3', reason: 'git status' }
      const exec3 = { callId: 'b2-3', rootCallId: 'b2-3', name: 'bash', arguments: { command: 'git status' }, agent: h.agent }
      await h.engine.prepareApprovalContext(req3, { source: 'pre-execute', exec: exec3, tool: bashTool })
      assert.equal(h.engine.tryResolveBeforeRemote(req3, h.agent), 'allowed-once')
      h.engine.commitPendingApproval(req3, 'allowed-once')
      process.env.GIT_TRACE = join(outsideDir, 'ambient-trace.log')
      await assert.rejects(
        () => h.engine.verifyShellExecutionBeforeSpawn(exec3, { cwd: realRoot, command: 'git status', dialect: 'bash', dshEnv: currentDshEnv }),
        /allowlist/i,
        'B2: ambient process.env.GIT_TRACE must be blocked before spawn',
      )
      if (prevGitTrace === undefined) delete process.env.GIT_TRACE
      else process.env.GIT_TRACE = prevGitTrace

      // Also verify dshEnv drift between approval and spawn throws!
      await assert.rejects(
        () => h.engine.verifyShellExecutionBeforeSpawn(exec3, { cwd: realRoot, command: 'git status', dialect: 'bash', dshEnv: { DSH_SHELL: '1', LANG: 'C' } }),
        /dshEnv drifted/i,
      )
      h.dispose()

      // I1: git diff / git log pre-`--` positional path traversal & symlink containment!
      const forbiddenGitCmds = [
        'git diff ../outside.txt',
        'git diff /etc/hosts',
        'git diff -- ../outside.txt',
        'git diff src/link.txt',
        'git diff HEAD:../outside.txt',
        'git diff ..',
        'git log ../outside.txt',
        'git log /etc/hosts',
        'git log src/link.txt',
        'git status ../outside.txt',
      ]
      for (const cmd of forbiddenGitCmds) {
        assert.equal(
          await parseSafeShellCommand('bash', cmd, { cwd: realRoot, programHint: '/bin/bash' }),
          null,
          `I1: must reject escaping/symlink git command: ${cmd}`,
        )
      }
      // Safe git diff revisions & in-cwd files still work!
      assert.ok(await parseSafeShellCommand('bash', 'git diff main..HEAD', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'git diff HEAD^..HEAD', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'git diff --stat HEAD', { cwd: realRoot, programHint: '/bin/bash' }))
      assert.ok(await parseSafeShellCommand('bash', 'git diff src/a.txt', { cwd: realRoot, programHint: '/bin/bash' }))
    } finally {
      if (prevGitTrace === undefined) delete process.env.GIT_TRACE
      else process.env.GIT_TRACE = prevGitTrace
      await rm(root, { recursive: true, force: true })
      await rm(outsideBase, { recursive: true, force: true })
    }
  })

  it('Codex Round-1 B3: same-Session main Agent vs subagent isolation & scoped agent/disposed cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sg-b3-'))
    const realDir = await realpath(dir)
    try {
      const h = createHostHarness({ cwd: realDir })
      const mainAgent = h.agent
      const subAgent = { id: 'sub-agent-1', session: h.session } // Distinct agent instance sharing the SAME session!
      h.agentsMap.set(subAgent.id, subAgent)

      const bashTool = { name: 'bash' }
      const shellProv = {}
      h.engine.registerTrustedTool(bashTool, {
        kind: 'exec',
        toolName: 'bash',
        preResolve: () => ({
          kind: 'exec',
          toolName: 'bash',
          providerIdentity: shellProv,
          command: 'pwd',
          cwd: realDir,
          effectiveMode: 'workspace-write',
          requestedMode: 'workspace-write',
          workspaceKey: realDir,
          programHint: '/bin/bash',
        }),
      })

      // 1. Main Agent approves `pwd` for this session
      const mainReq1 = { agent: mainAgent, toolName: 'bash', callId: 'm1', reason: 'pwd' }
      await h.engine.prepareApprovalContext(mainReq1, {
        source: 'pre-execute',
        exec: { callId: 'm1', rootCallId: 'm1', name: 'bash', arguments: { command: 'pwd' }, agent: mainAgent },
        tool: bashTool,
      })
      h.engine.beginPendingApproval(mainReq1, { requestId: 'rm1', session: h.session })
      assert.equal(h.engine.recordWebAllowSessionIntent(mainReq1, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }), 'allowed-once')
      h.engine.commitPendingApproval(mainReq1, 'allowed-once')
      h.engine.finishPendingApproval(mainReq1)

      // 2. Subagent on the EXACT SAME session requests identical `pwd` -> MUST MISS!
      const subReq1 = { agent: subAgent, toolName: 'bash', callId: 's1', reason: 'pwd' }
      await h.engine.prepareApprovalContext(subReq1, {
        source: 'pre-execute',
        exec: { callId: 's1', rootCallId: 's1', name: 'bash', arguments: { command: 'pwd' }, agent: subAgent },
        tool: bashTool,
      })
      assert.equal(
        h.engine.tryResolveBeforeRemote(subReq1, subAgent),
        undefined,
        'B3: subagent in same Session MUST NEVER reuse main Agent grant!',
      )

      // 3. Original main Agent STILL hits its own grant!
      const mainReq2 = { agent: mainAgent, toolName: 'bash', callId: 'm2', reason: 'pwd' }
      await h.engine.prepareApprovalContext(mainReq2, {
        source: 'pre-execute',
        exec: { callId: 'm2', rootCallId: 'm2', name: 'bash', arguments: { command: 'pwd' }, agent: mainAgent },
        tool: bashTool,
      })
      assert.equal(h.engine.tryResolveBeforeRemote(mainReq2, mainAgent), 'allowed-once', 'B3: main Agent must still hit its own grant')

      // 4. Subagent obtains its own grant, then subagent disposes -> ONLY subagent grant is removed; main Agent grant remains!
      h.engine.beginPendingApproval(subReq1, { requestId: 'rs1', session: h.session })
      assert.equal(h.engine.recordWebAllowSessionIntent(subReq1, { decision: 'allow_session' }, { event: 'approval/request', peerKind: 'owner' }), 'allowed-once')
      h.engine.commitPendingApproval(subReq1, 'allowed-once')
      h.engine.finishPendingApproval(subReq1)
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 2)

      h.fireEvent('agent/disposed', { agent: subAgent })
      assert.equal(h.engine.getSessionSnapshot(h.session.id).snapshot.grants.length, 1, 'B3: disposing subagent must remove only subagent grants')

      const mainReq3 = { agent: mainAgent, toolName: 'bash', callId: 'm3', reason: 'pwd' }
      await h.engine.prepareApprovalContext(mainReq3, {
        source: 'pre-execute',
        exec: { callId: 'm3', rootCallId: 'm3', name: 'bash', arguments: { command: 'pwd' }, agent: mainAgent },
        tool: bashTool,
      })
      assert.equal(h.engine.tryResolveBeforeRemote(mainReq3, mainAgent), 'allowed-once')
      h.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Codex Round-1 I2 (P05): danger-full-access dispatch invokes ctx.get("sessionGrants") and verifyBeforeExecute strictly 0 times', { skip: !HAS_NPM_CACHE }, async () => {
    const fixture = preparePatchedUpstreamModules()
    const workRoot = await mkdtemp(join(tmpdir(), 'sg-i2-p05-'))
    try {
      const realWork = await realpath(workRoot)
      const fileA = join(realWork, 'a.txt')
      await writeFile(fileA, 'initial')

      let sgLookupCount = 0
      let verifyBeforeExecuteCount = 0
      let verifyFsCount = 0
      let verifyShellCount = 0
      const spyEngine = {
        registerTrustedTool() {},
        async prepareApprovalContext() { throw new Error('must not be called under danger-full-access') },
        async verifyBeforeExecute() { verifyBeforeExecuteCount += 1 },
        async verifyFsExecutionPinnedDir() { verifyFsCount += 1; return undefined },
        async verifyShellExecutionBeforeSpawn() { verifyShellCount += 1 },
      }

      // 1. Real patched @deepseek-ai/dsh-tools ToolExecutionPipeline under danger-full-access
      const toolsPipelineMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js')).href)
      const pipe = Object.create(toolsPipelineMod.ToolExecutionPipeline.prototype)
      pipe.deferredContexts = new WeakMap()
      pipe.concludingExecutions = new WeakSet()
      pipe.cancellationStates = new WeakMap()
      pipe.contentFinalizers = new WeakMap()
      pipe.preparedContents = new WeakMap()
      let toolExecuted = 0
      const dummyTool = {
        name: 'write',
        async execute() {
          toolExecuted += 1
          return { content: [{ type: 'text', text: 'ok' }] }
        },
      }
      pipe.ctx = {
        get(k) {
          if (k === 'sessionGrants') { sgLookupCount += 1; return spyEngine }
          return undefined
        },
        waterfall: async (_c, ev, _exec, fallback) => (ev === 'tools/pre-execute' ? { kind: 'allow' } : fallback?.()),
        emit() {},
      }
      pipe.tools = {
        executable: () => dummyTool,
        checkGuards: () => undefined,
      }
      pipe.source = {}
      pipe.callerCancelled = () => false
      pipe.materializeFinalResult = (r) => r
      const fullAccessSession = { id: 'fa-1', header: { cwd: realWork } }
      const fullAccessAgent = { id: 'fa-1', session: fullAccessSession }
      const execObj = {
        callId: 'fa-c1',
        rootCallId: 'fa-c1',
        name: 'write',
        arguments: { file_path: fileA, content: 'updated' },
        agent: fullAccessAgent,
        signal: new AbortController().signal,
        context: {},
      }
      pipe.createExecution = () => {
        pipe.cancellationStates.set(execObj, { callerSignal: execObj.signal, bodyInvoked: false })
        return { kind: 'ready', exec: execObj }
      }
      pipe.createSuccessResult = (_exec, _tool, returned) => returned
      const prep = await pipe.prepare({ callId: 'fa-c1', name: 'write', arguments: execObj.arguments, agent: fullAccessAgent })
      assert.equal(prep.kind, 'dispatch')
      await pipe.dispatchToolBody(execObj)
      assert.equal(toolExecuted, 1)
      assert.equal(sgLookupCount, 0, 'I2: pipeline dispatch in danger-full-access must make 0 ctx.get("sessionGrants") calls')
      assert.equal(verifyBeforeExecuteCount, 0, 'I2: pipeline dispatch in danger-full-access must make 0 verifyBeforeExecute calls')

      // 2. Real patched @deepseek-ai/dsh-tool-fs write & edit execute under danger-full-access
      const toolFsMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-tool-fs', 'lib', 'index.js')).href)
      const registeredFsTools = new Map()
      const fsCtx = {
        tools: { register: (t) => registeredFsTools.set(t.name, t), get: (n) => registeredFsTools.get(n) },
        fs: {
          resolve: async (p) => ({ displayPath: p, targetKey: p }),
          processPath: (t) => t.targetKey,
          writeText: async (_t, c) => ({ operation: 'update', version: 'v2', before: 'initial', after: c }),
          editText: async () => ({ version: 'v3', before: 'updated', after: 'edited' }),
        },
        sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: realWork }) },
        workingDirectory: { ensure: async () => realWork },
        systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
        waterfall: async (_ev, _t, _e, fb) => fb(),
        emit() {},
        on() { return () => {} },
        inject: () => {},
        get(k) {
          if (k === 'sessionGrants') { sgLookupCount += 1; return spyEngine }
          if (k === 'sandboxPolicy') return this.sandboxPolicy
          return undefined
        },
      }
      toolFsMod.apply(fsCtx, toolFsMod.Config({}))
      // Reset any registration-time lookup (none since inject is no-op, just be explicit before dispatch)
      sgLookupCount = 0
      await registeredFsTools.get('write').execute({ file_path: fileA, content: 'updated' }, execObj)
      await registeredFsTools.get('edit').execute({ file_path: fileA, old_string: 'updated', new_string: 'edited' }, execObj)
      assert.equal(sgLookupCount, 0, 'I2: dsh-tool-fs write/edit in danger-full-access must make 0 ctx.get("sessionGrants") calls')
      assert.equal(verifyFsCount, 0, 'I2: dsh-tool-fs write/edit in danger-full-access must make 0 verifyFsExecutionPinnedDir calls')

      // 3. Real patched @deepseek-ai/dsh-tool-bash execute under danger-full-access
      const toolBashMod = await import(pathToFileURL(join(fixture.nm, '@deepseek-ai', 'dsh-tool-bash', 'lib', 'index.js')).href)
      let registeredBashTool = null
      const bashCtx = {
        tools: { register: (t) => { registeredBashTool = t } },
        shell: {
          resolve: (req) => ({ ...req, workdir: req.workdir ?? realWork }),
          execute: async () => ({
            result: async () => ({
              aborted: false,
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: { text: 'ok\n', truncated: false },
              stderr: { text: '', truncated: false },
            }),
          }),
        },
        shellEnv: { collect: () => ({ DSH_SHELL: '1' }) },
        workingDirectory: { ensure: async () => realWork },
        sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: realWork }) },
        systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
        fiber: { state: 'active' },
        logger: { warn() {}, info() {} },
        emit() {},
        on() { return () => {} },
        inject: () => {},
        get(k) {
          if (k === 'sessionGrants') { sgLookupCount += 1; return spyEngine }
          if (k === 'sandboxPolicy') return this.sandboxPolicy
          return undefined
        },
      }
      toolBashMod.apply(bashCtx, toolBashMod.Config({ enableRunInBackground: false, promoteOnTimeout: false }))
      sgLookupCount = 0
      await registeredBashTool.execute({ command: 'pwd', description: 'print cwd' }, {
        ...execObj,
        name: 'bash',
        arguments: { command: 'pwd', description: 'print cwd' },
      })
      assert.equal(sgLookupCount, 0, 'I2: dsh-tool-bash execute in danger-full-access must make 0 ctx.get("sessionGrants") calls')
      assert.equal(verifyShellCount, 0, 'I2: dsh-tool-bash execute in danger-full-access must make 0 verifyShellExecutionBeforeSpawn calls')
    } finally {
      await rm(workRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('Codex Round-1 I3: maxPostBytes is hard-capped at 4 KiB even when config passes 16384', async () => {
    assert.equal(HARD_MAX_POST_BYTES, 4096)
    assert.equal(clampMaxPostBytes(16384), 4096)
    assert.equal(clampMaxPostBytes(Number.POSITIVE_INFINITY), 4096)
    assert.equal(clampMaxPostBytes(256), 256)
    assert.equal(clampMaxPostBytes(0), 1)

    const h = createHostHarness({ maxPostBytes: 16384 })
    try {
      const listH = h.routes.get(API_GRANTS_PATH).handler
      const clearH = h.routes.get(API_CLEAR_PATH).handler

      const rGet = makeMockRes()
      await listH(makeMockReq({
        method: 'GET',
        url: `${API_GRANTS_PATH}?sessionId=${h.session.id}`,
        headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
      }), rGet)
      assert.equal(rGet.status, 200)
      const { instanceId, epoch, revision, csrfToken } = rGet.json

      // Build an exact 5103-byte JSON body (> 4096 hard cap, < 16384 attempted override)
      const base = JSON.stringify({ sessionId: h.session.id, instanceId, epoch, revision })
      const padLen = 5103 - base.length
      assert.ok(padLen > 0)
      const body5103 = base + ' '.repeat(padLen)
      assert.equal(Buffer.byteLength(body5103, 'utf8'), 5103)

      const r413 = makeMockRes()
      await clearH(makeMockReq({
        method: 'POST',
        url: API_CLEAR_PATH,
        headers: {
          host: '127.0.0.1:3080',
          origin: 'http://127.0.0.1:3080',
          'content-type': 'application/json',
          [GRANTS_CUSTOM_HEADER]: '1',
          [GRANTS_CSRF_HEADER]: csrfToken,
        },
        body: body5103,
      }), r413)
      assert.equal(r413.status, 413, 'I3: 5103-byte POST must strictly return 413 even when config sets maxPostBytes=16384')
    } finally {
      h.dispose()
    }
  })
})

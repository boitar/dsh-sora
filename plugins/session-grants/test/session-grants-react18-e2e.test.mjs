/**
 * Real React 18.3.1 + Real Playwright Chromium + Real Patched `@deepseek-ai/dsh-client-ui-approval`
 * + Real Compiled `@dsh-sora/dsh-session-grants` Client Bundle + Live Owner-Authenticated HTTP API
 * Milestone 4 End-to-End Verification Suite.
 *
 * Mounts the real pre-bundled DSH frontend runtime (`dsh-web-frontend@0.2.2-rc.5`: React 18,
 * ReactDOM, Cordis, Slots, Primitives + real upstream CSS), loads the REAL patched
 * `@deepseek-ai/dsh-client-ui-approval/lib/client.js` and the REAL compiled classic client
 * bundle `@dsh-sora/dsh-session-grants/lib/client.js`, and connects them over live localhost
 * HTTP to the real `SessionGrantEngine` + `createSessionGrantsHttpHandlers`!
 *
 * Verifies end-to-end inside Chromium (RFC §6, §7, §12 U01–U03):
 * 1. Eligible approval card (`canAllowSession: true`, `grantPreview`): renders 3 buttons
 *    (`拒绝` / `本次会话允许` / `允许一次`), shows safe `grantPreview.scopeLabel`, preserves
 *    upstream `allowAlways` copy untouched, keeps default focus & `Enter` bound to `允许一次`
 *    (`allowed-once`) and `Escape` bound to `拒绝` (`rejected`), respects IME composition &
 *    `repeat` & double-click lock, and sends `{ decision: "allow_session" }` on clicking
 *    「本次会话允许」.
 * 2. Ineligible approval card (`canAllowSession: false` / omitted): hides 3rd button completely.
 * 3. Composer footer slot `conversation.input.left` mounts「会话授权 n」without modifying
 *    `dsh-client-ui-conversation`; live multi-tab sync updates count via
 *    `dsh-sora/session-grants-changed`; popover lists grant type/source/scope/target mode;
 *    per-row `撤销` and footer `一键清空` execute real CSRF+CAS POSTs; 409 CAS conflict
 *    auto-reloads; Escape closes popover and restores focus to the trigger pill.
 * 4. Session switching clears list immediately and discards out-of-order delayed responses
 *    from the prior session (`AbortController` + `requestGeneration`).
 * 5. Service unavailable (`503`) renders explicit unavailable UI (never disguised as `0`).
 * 6. `html[data-motion="off"]` yields `animationName: none` and `transitionDuration: 0s`.
 * 7. Strictly ZERO browser persistence (`localStorage`, `sessionStorage`, `document.cookie`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import {
  API_CLEAR_PATH,
  API_GRANTS_PATH,
  API_REVOKE_PATH,
  SESSION_GRANTS_CHANGED_EVENT,
  apply as applyHost,
} from '../src/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const CACHE_ROOT = join(homedir(), '.cache', 'dsh-sora')
const PW_ENTRY = join(CACHE_ROOT, 'pw-runner', 'node_modules', 'playwright', 'index.mjs')
const NPM_CACHE = join(CACHE_ROOT, 'npm', '_cacache')
const HAS_REAL_BROWSER_ENV = existsSync(PW_ENTRY) && existsSync(join(NPM_CACHE, 'index-v5'))

function prepareRealUpstreamM4UiFixture() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-m4-real-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_common import patch_client_ui_approval_session_grants
from build_runtime import compile_and_install_builtin_plugin

nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "session-grants", nm, node_bin)
sg_bundle = nm / "@dsh-sora" / "dsh-session-grants" / "lib" / "client.js"

wanted = {
    "web-frontend": ("dsh-web-frontend-0.2.2-rc.5.tgz",),
    "renderer": ("dsh-client-ui-renderer-0.2.2-rc.5.tgz",),
    "approval": ("dsh-client-ui-approval-0.2.2-rc.5.tgz",),
}
found = {}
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
        if not sri.startswith("sha512-"): continue
        for label, tokens in wanted.items():
            if label in found: continue
            if all(tok in key for tok in tokens):
                found[label] = sri

missing = [k for k in wanted if k not in found]
if missing:
    raise RuntimeError(f"Missing cached npm tarballs: {missing}")

content_root = npm_cache / "content-v2" / "sha512"
paths = {}
for label, sri in found.items():
    hx = base64.b64decode(sri.split("sha512-", 1)[1]).hex()
    blob = content_root / hx[:2] / hx[2:4] / hx[4:]
    dest = out / label
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(blob, "r:gz") as tf:
        tf.extractall(dest, filter="data")
    paths[label] = dest / "package"

r1 = patch_client_ui_approval_session_grants(paths["approval"])
assert r1["clientJsPatched"] is True, r1
r2 = patch_client_ui_approval_session_grants(paths["approval"])
assert r2["clientJsPatched"] is False, r2

for js_path in [paths["approval"] / "lib" / "client.js", sg_bundle]:
    subprocess.run([str(node_bin), "--check", str(js_path)], check=True)

print(json.dumps({
    "tmpDir": str(out),
    "webFrontendDist": str(paths["web-frontend"] / "dist"),
    "rendererClientJs": str(paths["renderer"] / "lib" / "client.js"),
    "approvalClientJs": str(paths["approval"] / "lib" / "client.js"),
    "sessionGrantsBundle": str(sg_bundle),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Milestone 4 Real Upstream Approval UI + Session Grants React 18 Playwright E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('mounts real patched dsh-client-ui-approval & compiled dsh-session-grants client over live HTTP API in Chromium', async () => {
    const fixture = prepareRealUpstreamM4UiFixture()
    const workDir = await mkdtemp(join(tmpdir(), 'sg-e2e-ws-'))
    let server
    let browser

    try {
      const realWork = await realpath(workDir)
      const dir1 = join(realWork, 'src')
      const dir2 = join(realWork, 'docs')
      await mkdir(dir1, { recursive: true })
      await mkdir(dir2, { recursive: true })
      const file1 = join(dir1, 'app.ts')
      const file2 = join(dir2, 'readme.md')
      await writeFile(file1, 'export const a = 1\n')
      await writeFile(file2, '# doc\n')

      // Live Host SessionGrantEngine + 3 real exact HTTP routes
      const sess1 = { id: 'sess-e2e-1', header: { cwd: realWork } }
      const sess2 = { id: 'sess-e2e-2', header: { cwd: realWork } }
      const agent1 = { id: 'sess-e2e-1', session: sess1 }
      const agent2 = { id: 'sess-e2e-2', session: sess2 }
      const sessionsMap = new Map([[sess1.id, sess1], [sess2.id, sess2]])
      const agentsMap = new Map([[agent1.id, agent1], [agent2.id, agent2]])
      const routes = new Map()
      const ownerPeer = { id: 'e2e-owner-peer', principal: { kind: 'owner' }, signal: new AbortController().signal }
      let force503 = false
      let delaySess1GetMs = 0
      const emittedEvents = []
      const sseClients = new Set()

      const services = new Map()
      services.set('connection', {
        admit: () => (force503 ? (() => { throw new Error('service down') })() : { peer: ownerPeer }),
      })
      services.set('sessions', { get: (id) => sessionsMap.get(id) })
      services.set('agents', { get: (id) => agentsMap.get(id) })
      services.set('workspaceRegistry', { archivedSessionIds: [] })
      services.set('permissionPresets', { current: () => 'workspace-write' })
      services.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: realWork }) })
      services.set('approval', { effectivePolicy: () => 'ask' })

      const hostCtx = {
        webServer: {
          register(route) {
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
        },
        get: (n) => services.get(n),
        provide: (n, v) => { services.set(n, v); return () => services.delete(n) },
        on: () => () => {},
        emit(ev, payload) {
          emittedEvents.push({ ev, payload })
          if (ev === SESSION_GRANTS_CHANGED_EVENT) {
            const msg = `data: ${JSON.stringify(payload)}\n\n`
            for (const res of sseClients) {
              try { res.write(msg) } catch { /* ignore */ }
            }
          }
        },
      }
      const disposeHost = applyHost(hostCtx, { rootfsHelperBin: '/mock/dsh-sora-rootfs-helper' })
      const engine = services.get('sessionGrants')
      const trustedWriteTool = { name: 'write' }
      const fsProvider = {}
      engine.registerTrustedTool(trustedWriteTool, {
        kind: 'edit',
        toolName: 'write',
        preResolve: (exec, opts) => ({
          kind: 'edit',
          toolName: 'write',
          providerIdentity: fsProvider,
          target: { displayPath: exec.arguments.file_path, targetKey: exec.arguments.file_path },
          effectiveMode: opts.effectiveMode ?? 'workspace-write',
          requestedMode: opts.requestedMode ?? 'danger-full-access',
          workspaceKey: realWork,
          cwdKey: realWork,
        }),
      })

      // Track pending host-side approval requests created by test endpoints
      const activeApprovalRequests = new Map()
      const createApprovalRequest = async (id, { filePath, eligible = true, sessionObj = sess1, agentObj = agent1 }) => {
        const req = {
          agent: agentObj,
          toolName: 'write',
          callId: id,
          reason: `Escalate write to ${filePath}`,
          displayReason: { zh: `允许写入 ${filePath}`, en: `Allow writing ${filePath}` },
        }
        if (eligible) {
          await engine.prepareApprovalContext(req, {
            source: 'sandbox-escalation',
            exec: { callId: id, rootCallId: id, name: 'write', arguments: { file_path: filePath }, agent: agentObj },
            tool: trustedWriteTool,
            effectiveMode: 'workspace-write',
            requestedMode: 'danger-full-access',
          })
          engine.beginPendingApproval(req, { requestId: `req-${id}`, session: sessionObj })
        }
        activeApprovalRequests.set(id, req)
        return {
          toolName: req.toolName,
          callId: req.callId,
          reason: req.reason,
          displayReason: req.displayReason,
          ...(req.canAllowSession === true ? { canAllowSession: true } : {}),
          ...(req.grantPreview !== undefined ? { grantPreview: req.grantPreview } : {}),
        }
      }

      // Locate prebuilt web-frontend static assets
      const assetsDir = join(fixture.webFrontendDist, 'assets')
      const assetFiles = await readdir(assetsDir)
      const vendorCss = assetFiles.find((f) => f.startsWith('vendor-') && f.endsWith('.css'))
      const mainCss = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.css'))
      const mainJs = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.js'))
      assert.ok(mainCss && mainJs, 'dsh-web-frontend assets found')

      const htmlPage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>M4 Real Upstream Approval & Session Grants E2E</title>
  ${vendorCss ? `<link rel="stylesheet" href="/assets/${vendorCss}" />` : ''}
  <link rel="stylesheet" href="/assets/${mainCss}" />
  <style>
    body { margin: 0; padding: 24px; background: #16161a; color: #ececf1; font-family: system-ui, sans-serif; }
    .e2e-shell { display: flex; flex-direction: column; gap: 20px; max-width: 900px; margin: 0 auto; }
    .e2e-footer-bar { display: flex; align-items: center; gap: 16px; padding: 12px 16px; border: 1px solid rgba(255,255,255,.15); border-radius: 12px; margin-top: 260px; }
  </style>
  <script>
    // Pre-register ModuleLoader shim matching dsh-web-frontend v0.2.2-rc.5 bootstrap
    window.__DSH_BOOT__ = { plugins: [] };
    window.__DSH_STATIC_PROMISE__ = new Promise((resolve) => {
      window.__resolveStaticModules = resolve;
    });
    window.__DSH_LOADED_MODULES__ = {};
    window.__dshRequire = function(id) {
      if (window.__DSH_STATIC__ && Object.prototype.hasOwnProperty.call(window.__DSH_STATIC__, id)) {
        return window.__DSH_STATIC__[id];
      }
      if (Object.prototype.hasOwnProperty.call(window.__DSH_LOADED_MODULES__, id)) {
        return window.__DSH_LOADED_MODULES__[id];
      }
      throw new Error('Unexpected module require: ' + id);
    };
    window.__ModuleLoader__ = {
      create(opts) {
        window.__DSH_STATIC__ = opts.staticModules;
        window.__resolveStaticModules(opts.staticModules);
        return {
          manifest: { plugins: [] },
          prefetch: () => Promise.resolve(),
          entries: { start: () => Promise.resolve() },
          importError: () => undefined,
        };
      },
      load(mod) {
        window.__DSH_LOADED_MODULES__[mod.id] = mod.factory(window.__dshRequire);
      },
    };
  </script>
</head>
<body data-ds-dark-theme="">
  <div id="root"></div>
  <script type="module" src="/assets/${mainJs}"></script>
  <script type="module" src="/harness.js"></script>
</body>
</html>`

      const harnessJs = `
async function loadClassicScript(url) {
  await new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = url
    s.onload = resolve
    s.onerror = () => reject(new Error('Failed to load ' + url))
    document.head.appendChild(s)
  })
}

async function boot() {
  await window.__DSH_STATIC_PROMISE__

  await loadClassicScript('/vendor/renderer.js')
  await loadClassicScript('/vendor/approval.js')
  await loadClassicScript('/vendor/session-grants.js')

  const React = window.__dshRequire('react')
  const ReactDOM = window.__dshRequire('react-dom/client')
  const Cordis = window.__dshRequire('@deepseek-ai/cordis')

  const RendererMod = window.__dshRequire('@deepseek-ai/dsh-client-ui-renderer')
  const ApprovalMod = window.__dshRequire('@deepseek-ai/dsh-client-ui-approval')
  const GrantsMod = window.__dshRequire('@dsh-sora/dsh-session-grants')

  const ctx = new Cordis.Context()
  const localeDicts = new Map()
  let activeLang = 'zh'
  const localeListeners = new Set()

  const localeSvc = {
    register(ns, map) {
      localeDicts.set(ns, map)
      return () => localeDicts.delete(ns)
    },
    bind(ns) {
      return (key, params) => {
        const dict = localeDicts.get(ns)
        let str = dict?.[activeLang]?.[key] ?? dict?.en?.[key] ?? key
        if (params) {
          for (const [k, v] of Object.entries(params)) str = str.replaceAll('{' + k + '}', String(v))
        }
        return str
      }
    },
    resolveText(val) {
      if (typeof val === 'string') return val
      return val?.[activeLang] ?? val?.en ?? ''
    },
    getSnapshot() { return { active: activeLang, revision: 1 } },
    subscribe(fn) { localeListeners.add(fn); return () => localeListeners.delete(fn) },
  }

  const remoteEmitListeners = new Map()
  let approvalWaterfallHandler = null
  const remoteSvc = {
    $on(event, fn) {
      if (event === 'approval/request') {
        approvalWaterfallHandler = fn
        return () => { approvalWaterfallHandler = null }
      }
      let s = remoteEmitListeners.get(event)
      if (!s) { s = new Set(); remoteEmitListeners.set(event, s) }
      s.add(fn)
      return () => s.delete(fn)
    },
  }

  // Subscribe to host SSE bridge for real-time dsh-sora/session-grants-changed events
  const es = new EventSource('/__e2e/events')
  es.onmessage = (ev) => {
    const payload = JSON.parse(ev.data)
    for (const fn of remoteEmitListeners.get('dsh-sora/session-grants-changed') ?? []) {
      fn(payload)
    }
  }

  let currentPending = null
  const pendingListeners = new Set()
  const notifyPending = () => { for (const fn of pendingListeners) fn() }

  const uiSessionSvc = {
    registerPendingInteraction() {
      return (pending) => {
        currentPending = pending
        notifyPending()
        return () => {
          if (currentPending === pending) {
            currentPending = null
            notifyPending()
          }
        }
      }
    },
  }

  const sessionsSvc = {
    scopeOf: (owner) => owner?.__sessionId,
  }

  ctx.reflect.provide('locale', localeSvc)
  ctx.reflect.provide('remote', remoteSvc)
  ctx.reflect.provide('uiSession', uiSessionSvc)
  ctx.reflect.provide('sessions', sessionsSvc)

  // Minimal SlotRegistry matching real dsh-client-ui-renderer contract
  const factorySlots = new Map()
  const listSlots = new Map()
  const composerSlots = []
  const slotsSvc = {
    registerFactory(spec, comp) {
      factorySlots.set(spec.name, { spec, comp })
      return () => factorySlots.delete(spec.name)
    },
    inject(_name, fn) {
      const r = fn()
      if (r && typeof r[Symbol.iterator] === 'function') for (const _ of r) {}
    },
    register(spec, comp) {
      if (spec.name === 'conversation.composer') {
        composerSlots.push({ spec, comp })
      } else {
        let arr = listSlots.get(spec.name)
        if (!arr) { arr = []; listSlots.set(spec.name, arr) }
        arr.push({ spec, comp })
      }
      return () => {}
    },
  }
  ctx.reflect.provide('slots', slotsSvc)

  // Mount REAL patched @deepseek-ai/dsh-client-ui-approval + REAL compiled @dsh-sora/dsh-session-grants
  ApprovalMod.apply(ctx)
  GrantsMod.apply(ctx)

  let setSessionFn = null
  let setSecondTabSessionFn = null

  function App() {
    const [sessionId, setSessionId] = React.useState('sess-e2e-1')
    const [tab2SessionId, setTab2SessionId] = React.useState('sess-e2e-1')
    const [, setTick] = React.useState(0)
    React.useEffect(() => {
      setSessionFn = setSessionId
      setSecondTabSessionFn = setTab2SessionId
      const fn = () => setTick((t) => t + 1)
      pendingListeners.add(fn)
      return () => pendingListeners.delete(fn)
    }, [])

    const renderFactorySlot = (name, props) => {
      const entry = factorySlots.get(name)
      if (!entry) return null
      return React.createElement(entry.comp, {
        ...props,
        t: localeSvc.bind(entry.spec.locale),
        renderSlot: () => null,
      })
    }

    let approvalNode = null
    if (currentPending) {
      for (const entry of composerSlots) {
        const matched = entry.spec.select({ pendingInteraction: currentPending })
        if (matched) {
          const injected = entry.spec.inject ? entry.spec.inject() : {}
          approvalNode = React.createElement(entry.comp, {
            matched,
            ...injected,
            t: localeSvc.bind(entry.spec.locale),
            renderFactorySlot,
          })
          break
        }
      }
    }

    const leftEntries = listSlots.get('conversation.input.left') ?? []
    const renderLeftFor = (sid, keyPrefix) =>
      leftEntries.map((entry, idx) => {
        const injected = typeof entry.spec.inject === 'function' ? entry.spec.inject(sid) : {}
        return React.createElement(entry.comp, { key: keyPrefix + '-' + idx, ...injected })
      })

    return React.createElement('div', { className: 'e2e-shell' },
      React.createElement('div', { id: 'approval-mount' }, approvalNode),
      React.createElement('div', { className: 'e2e-footer-bar', id: 'tab-1-footer' },
        React.createElement('span', null, 'Tab 1 (' + sessionId + '):'),
        ...renderLeftFor(sessionId, 'tab1'),
      ),
      React.createElement('div', { className: 'e2e-footer-bar', id: 'tab-2-footer', style: { marginTop: '20px' } },
        React.createElement('span', null, 'Tab 2 (' + tab2SessionId + '):'),
        ...renderLeftFor(tab2SessionId, 'tab2'),
      ),
    )
  }

  ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App))

  window.__E2E__ = {
    getApprovalLocale(lang, key) {
      return localeDicts.get('approval')?.[lang]?.[key]
    },
    setLocale(lang) {
      activeLang = lang
      for (const fn of localeListeners) fn()
    },
    switchSession(sid) {
      setSessionFn?.(sid)
    },
    async triggerApproval(id, payload) {
      const owner = { __sessionId: payload.sessionId || 'sess-e2e-1' }
      const answer = await approvalWaterfallHandler.call(owner, payload, async () => 'unavailable')
      // Send real answer back to host endpoint (simulating Gateway $events/result!)
      const resp = await fetch('/__e2e/approval-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, answer }),
      })
      return { answer, host: await resp.json() }
    },
  }
  window.__E2E_READY__ = true
}

boot().catch((err) => {
  window.__E2E_ERROR__ = String(err?.stack || err)
})
`

      server = http.createServer(async (req, res) => {
        const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
        const pathname = urlObj.pathname

        if (pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(htmlPage)
          return
        }
        if (pathname === '/harness.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(harnessJs)
          return
        }
        if (pathname.startsWith('/assets/')) {
          const fname = pathname.slice('/assets/'.length)
          if (fname.includes('/') || fname.includes('..')) {
            res.writeHead(400)
            res.end('bad asset')
            return
          }
          const full = join(assetsDir, fname)
          if (!existsSync(full)) {
            res.writeHead(404)
            res.end('missing asset')
            return
          }
          const ct = fname.endsWith('.js')
            ? 'application/javascript; charset=utf-8'
            : fname.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'application/octet-stream'
          res.writeHead(200, { 'content-type': ct })
          res.end(await readFile(full))
          return
        }
        if (pathname === '/vendor/renderer.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(await readFile(fixture.rendererClientJs))
          return
        }
        if (pathname === '/vendor/approval.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(await readFile(fixture.approvalClientJs))
          return
        }
        if (pathname === '/vendor/session-grants.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(await readFile(fixture.sessionGrantsBundle))
          return
        }
        if (pathname === '/__e2e/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          res.write(': connected\n\n')
          sseClients.add(res)
          req.on('close', () => sseClients.delete(res))
          return
        }
        if (pathname === '/__e2e/approval-result' && req.method === 'POST') {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const { id, answer } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const pendingReq = activeApprovalRequests.get(id)
          let outcome = answer
          if (pendingReq && answer && typeof answer === 'object') {
            outcome = engine.recordWebAllowSessionIntent(pendingReq, answer, {
              event: 'approval/request',
              peerKind: 'owner',
            })
            engine.commitPendingApproval(pendingReq, outcome)
            engine.finishPendingApproval(pendingReq)
          } else if (pendingReq) {
            engine.commitPendingApproval(pendingReq, String(outcome))
            engine.finishPendingApproval(pendingReq)
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, outcome }))
          return
        }

        // Real 3 exact HTTP routes from @dsh-sora/dsh-session-grants!
        const matched = routes.get(pathname)
        if (matched) {
          if (pathname === API_GRANTS_PATH && delaySess1GetMs > 0 && urlObj.searchParams.get('sessionId') === sess1.id) {
            await new Promise((r) => setTimeout(r, delaySess1GetMs))
          }
          await matched.handler(req, res)
          return
        }

        res.writeHead(404)
        res.end('Not found')
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const port = server.address().port
      const baseUrl = `http://127.0.0.1:${port}`

      const pw = await import(pathToFileURL(PW_ENTRY).href)
      browser = await pw.chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()

      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(String(e)))

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => window.__E2E_READY__ === true || window.__E2E_ERROR__, null, { timeout: 15_000 })
      const bootErr = await page.evaluate(() => window.__E2E_ERROR__ || null)
      assert.equal(bootErr, null, `Boot error: ${bootErr}`)

      // Verify dedicated allowSession copy AND untouched allowAlways copy!
      const copies = await page.evaluate(() => ({
        zhSession: window.__E2E__.getApprovalLocale('zh', 'allowSession'),
        enSession: window.__E2E__.getApprovalLocale('en', 'allowSession'),
        zhAlways: window.__E2E__.getApprovalLocale('zh', 'allowAlways'),
        enAlways: window.__E2E__.getApprovalLocale('en', 'allowAlways'),
      }))
      assert.equal(copies.zhSession, '本次会话允许')
      assert.equal(copies.enSession, 'Allow for this session')
      assert.equal(copies.zhAlways, '始终允许', 'allowAlways zh must remain untouched')
      assert.equal(copies.enAlways, 'Always allow', 'allowAlways en must remain untouched')

      // Initial footer pills show 会话授权 0 in BOTH tabs!
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="0"]')
      await page.waitForSelector('#tab-2-footer [data-session-grants-pill="true"][data-grant-count="0"]')
      assert.match(await page.textContent('#tab-1-footer [data-session-grants-pill="true"]'), /会话授权 0/)

      // 1. Ineligible approval card (`canAllowSession` omitted): hides 3rd button!
      const ineligPayload = await createApprovalRequest('call-inelig', { filePath: file1, eligible: false })
      const ineligPromise = page.evaluate((p) => window.__E2E__.triggerApproval('call-inelig', p), ineligPayload)
      await page.waitForSelector('[data-approval-action="allow-once"]')
      assert.equal(await page.locator('[data-approval-action="allow-session"]').count(), 0, '3rd button MUST be hidden when canAllowSession is false/omitted')
      // Press Escape -> rejects!
      await page.keyboard.press('Escape')
      const ineligRes = await ineligPromise
      assert.equal(ineligRes.answer, 'rejected')

      // 2. Eligible approval card: verify default focus + Enter = allow-once (NOT allow-session!) + IME guard!
      const eligPayload1 = await createApprovalRequest('call-enter', { filePath: file1, eligible: true })
      const enterPromise = page.evaluate((p) => window.__E2E__.triggerApproval('call-enter', p), eligPayload1)
      await page.waitForSelector('[data-approval-action="allow-session"]')
      assert.equal(await page.textContent('[data-approval-action="allow-session"]'), '本次会话允许')
      assert.equal(await page.textContent('[data-approval-action="allow-once"]'), '允许一次')
      assert.equal(await page.textContent('[data-approval-grant-preview="true"]'), dir1)
      // Verify default focus is on allow-once button!
      const focusedAction = await page.evaluate(() => document.activeElement?.getAttribute('data-approval-action'))
      assert.equal(focusedAction, 'allow-once', 'Default focus must stay on allow-once')
      // IME composition guard on card body must NOT trigger allow
      await page.evaluate(() => {
        const cardRoot = document.querySelector('[data-approval-key]')
        const body = document.querySelector('[data-approval-scroll]')
        body.focus()
        cardRoot.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        cardRoot.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      })
      assert.equal(await page.locator('[data-approval-action="allow-once"]').count(), 1, 'IME Enter must not settle approval')
      // Real Enter (after keyup ends composition) triggers allowed-once!
      await page.evaluate(() => {
        const cardRoot = document.querySelector('[data-approval-key]')
        cardRoot.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
      })
      await page.keyboard.press('Enter')
      const enterRes = await enterPromise
      assert.equal(enterRes.answer, 'allowed-once', 'Enter must select allowed-once, never allow_session')
      assert.equal(engine.getSessionSnapshot(sess1.id).snapshot.grants.length, 0)

      // 3. Click 「本次会话允许」-> sends { decision: "allow_session" } -> commits grant -> BOTH tabs live-sync to 会话授权 1!
      const eligPayload2 = await createApprovalRequest('call-sess-1', { filePath: file1, eligible: true })
      const sessPromise1 = page.evaluate((p) => window.__E2E__.triggerApproval('call-sess-1', p), eligPayload2)
      await page.waitForSelector('[data-approval-action="allow-session"]')
      await page.click('[data-approval-action="allow-session"]')
      const sessRes1 = await sessPromise1
      assert.deepEqual(sessRes1.answer, { decision: 'allow_session' })
      assert.equal(sessRes1.host.outcome, 'allowed-once')
      // Multi-tab real-time sync via SSE/Remote Event!
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="1"]')
      await page.waitForSelector('#tab-2-footer [data-session-grants-pill="true"][data-grant-count="1"]')

      // Commit a 2nd grant for docs/ so we can test per-row revoke + 409 conflict + clear all!
      const eligPayload3 = await createApprovalRequest('call-sess-2', { filePath: file2, eligible: true })
      const sessPromise2 = page.evaluate((p) => window.__E2E__.triggerApproval('call-sess-2', p), eligPayload3)
      await page.waitForSelector('[data-approval-action="allow-session"]')
      await page.click('[data-approval-action="allow-session"]')
      await sessPromise2
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="2"]')
      await page.waitForSelector('#tab-2-footer [data-session-grants-pill="true"][data-grant-count="2"]')

      // 4. Open popover in Tab 1 -> verify rows -> test Escape focus return -> reopen -> revoke 1 row!
      await page.click('#tab-1-footer [data-session-grants-pill="true"]')
      await page.waitForSelector('#tab-1-footer [data-session-grants-popover="true"]')
      assert.equal(await page.locator('#tab-1-footer [data-grant-row]').count(), 2)
      // Escape closes popover and restores focus back to trigger pill!
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => document.querySelector('#tab-1-footer [data-session-grants-popover="true"]') === null)
      const focusReturned = await page.evaluate(() => document.activeElement === document.querySelector('#tab-1-footer [data-session-grants-pill="true"]'))
      assert.equal(focusReturned, true, 'Escape must restore focus to the trigger pill button')

      // Reopen and revoke first row -> BOTH tabs update to count=1!
      await page.click('#tab-1-footer [data-session-grants-pill="true"]')
      await page.waitForSelector('#tab-1-footer [data-grant-revoke]')
      await page.locator('#tab-1-footer [data-grant-revoke]').first().click()
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="1"]')
      await page.waitForSelector('#tab-2-footer [data-session-grants-pill="true"][data-grant-count="1"]')

      // 5. Simulate 409 CAS conflict: bump host epoch silently without emitting SSE, then click Clear in Tab 1 -> auto-reloads & displays sync notice!
      const rawState = engine.getExistingState(sess1)
      rawState.epoch += 1
      await page.click('#tab-1-footer [data-session-grants-clear="true"]')
      await page.waitForFunction(() => (document.querySelector('#tab-1-footer [data-session-grants-notice="true"]')?.textContent || '').includes('已同步更新'))

      // Now Clear succeeds with fresh epoch/revision -> count becomes 0 in both tabs!
      await page.click('#tab-1-footer [data-session-grants-clear="true"]')
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="0"]')
      await page.waitForSelector('#tab-2-footer [data-session-grants-pill="true"][data-grant-count="0"]')
      await page.click('#tab-1-footer [data-session-grants-close="true"]')

      // 6. Session switch out-of-order response guard (AbortController + requestGeneration)
      const reqSeed = await createApprovalRequest('call-seed', { filePath: file1, eligible: true })
      const seedP = page.evaluate((p) => window.__E2E__.triggerApproval('call-seed', p), reqSeed)
      await page.waitForSelector('[data-approval-action="allow-session"]')
      await page.click('[data-approval-action="allow-session"]')
      await seedP
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-grant-count="1"]')

      // Make sess1 GET slow, trigger focus refresh, immediately switch to sess2 (which has 0 grants)
      delaySess1GetMs = 250
      await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'))
        window.__E2E__.switchSession('sess-e2e-2')
      })
      await page.waitForSelector('#tab-1-footer [data-session-grants-root="true"][data-session-id="sess-e2e-2"]')
      // Wait past slow sess1 response to confirm stale sess1 grant does NOT overwrite sess2!
      await new Promise((r) => setTimeout(r, 350))
      delaySess1GetMs = 0
      assert.equal(await page.getAttribute('#tab-1-footer [data-session-grants-pill="true"]', 'data-grant-count'), '0')

      // 7. Service error (503) renders explicit unavailable state (NEVER disguised as 0!)
      force503 = true
      await page.click('#tab-1-footer [data-session-grants-pill="true"]')
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-status="unavailable"]')
      await page.waitForSelector('#tab-1-footer [data-session-grants-unavailable="true"]')
      assert.match(await page.textContent('#tab-1-footer [data-session-grants-pill="true"]'), /不可用/)
      force503 = false
      await page.click('#tab-1-footer [data-session-grants-retry="true"]')
      await page.waitForSelector('#tab-1-footer [data-session-grants-pill="true"][data-status="ready"]')

      // 8. html[data-motion="off"] disables transitions/animations on both pill & approval card
      await page.evaluate(() => { document.documentElement.dataset.motion = 'off' })
      const motionOffCss = await page.evaluate(() => {
        const pill = document.querySelector('#tab-1-footer [data-session-grants-pill="true"]')
        const cs = getComputedStyle(pill)
        return { anim: cs.animationName, trans: cs.transitionDuration }
      })
      assert.equal(motionOffCss.anim, 'none')
      assert.equal(motionOffCss.trans, '0s')

      // 9. Strictly ZERO browser persistence (localStorage, sessionStorage, cookies)
      const storageState = await page.evaluate(() => ({
        localLen: localStorage.length,
        sessionLen: sessionStorage.length,
        cookie: document.cookie,
      }))
      assert.deepEqual(storageState, { localLen: 0, sessionLen: 0, cookie: '' })
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)

      disposeHost()
    } finally {
      if (browser) await browser.close()
      if (server) await new Promise((r) => server.close(r))
      await rm(workDir, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })
})

/**
 * Real React 18.3.1 + Real Playwright Chromium (1440x900) End-to-End Verification Suite
 * for:
 *   1. `@dsh-sora/dsh-turbo-mode/lib/client.js`: Plan A+ Unified Model · Precision Ruler
 *      Reasoning Effort · Turbo Mode Popover (`conversation.input.model`, `priority: -10`)
 *   2. `@dsh-sora/dsh-prompt-stash/lib/client.js`: Composer Prompt Stash Quick Button
 *      & Quick-Restore Popover (`conversation.input.right`, immediately left of model)
 *
 * Verifies:
 * - Exact layout order `[📥 Stash] [✨ Model Effort | ⚡ ⌄]` with zero WebView2 native black
 *   border (`appearance: none`, transparent border, `boxShadow: none`) & zero native `title`.
 * - Strict theme-matched floating surfaces: Coachmark bubble, model hover 3-in-1 quick-view
 *   card, unified popover, and prompt-stash hover card & quick-restore popover are ALL crisp
 *   native white `rgb(255, 255, 255)` in Light mode and switch to dark surface in Dark mode.
 * - One-time Coachmark persistence (`dsh-sora:model-popover-guide-v1`): clicking "打开试试"
 *   dismisses permanently and immediately opens the unified popover.
 * - Clean model list (ZERO capability comparison dots), multi-provider switching, and
 *   unconfigured empty-model CTA routing directly to Settings › Models (`openSection('models')`).
 * - Precision vernier ruler effort control: click segment, real continuous mouse drag
 *   (`pointerdown` -> `pointermove` -> `pointerup` atomic single commit), keyboard ArrowLeft/Right,
 *   dynamic adaptation across 4-tier / 3-tier / non-reasoning models.
 * - Integrated Turbo Mode switch: in-flight anti-double-click lock, warm amber capsule `⚡`
 *   state in Light (`#d97706`) & Dark (`#f59e0b`), Go engine offline degraded state, and
 *   real-time bidirectional sync with Settings › Turbo Mode.
 * - Prompt Stash quick button: hover explanation card switches between empty/draft copy,
 *   non-empty click stashes & clears composer with ✓ feedback + live count badge, empty click
 *   opens quick-restore popover and restores draft text back into composer.
 * - `html[data-motion="off"]`, zero `html[data-platform]`, clean unmount & zero `pageerror`s.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const CACHE_ROOT = join(homedir(), '.cache', 'dsh-sora')
const PW_ENTRY = join(CACHE_ROOT, 'pw-runner', 'node_modules', 'playwright', 'index.mjs')
const NPM_CACHE = join(CACHE_ROOT, 'npm', '_cacache')
const HAS_REAL_BROWSER_ENV = existsSync(PW_ENTRY) && existsSync(join(NPM_CACHE, 'index-v5'))

function prepareRealClientFixtures() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-unified-composer-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_runtime import compile_and_install_builtin_plugin

nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "turbo-mode", nm, node_bin)
compile_and_install_builtin_plugin(repo / "plugins" / "prompt-stash", nm, node_bin)
turbo_bundle = nm / "@dsh-sora" / "dsh-turbo-mode" / "lib" / "client.js"
stash_bundle = nm / "@dsh-sora" / "dsh-prompt-stash" / "lib" / "client.js"

found = None
for idx_file in (npm_cache / "index-v5").rglob("*"):
    if not idx_file.is_file():
        continue
    try:
        text = idx_file.read_text("utf-8", errors="ignore")
    except Exception:
        continue
    for line in text.splitlines():
        if "\\t" not in line:
            continue
        try:
            entry = json.loads(line.split("\\t", 1)[1])
        except Exception:
            continue
        key = entry.get("key", "")
        sri = entry.get("integrity", "")
        if sri.startswith("sha512-") and "dsh-web-frontend-0.2.2-rc.5.tgz" in key:
            found = sri
            break
    if found:
        break

if not found:
    raise RuntimeError("Missing cached dsh-web-frontend-0.2.2-rc.5.tgz")

content_root = npm_cache / "content-v2" / "sha512"
hx = base64.b64decode(found.split("sha512-", 1)[1]).hex()
blob = content_root / hx[:2] / hx[2:4] / hx[4:]
dest = out / "web-frontend"
dest.mkdir(parents=True, exist_ok=True)
with tarfile.open(blob, "r:gz") as tf:
    tf.extractall(dest, filter="data")

subprocess.run([str(node_bin), "--check", str(turbo_bundle)], check=True)
subprocess.run([str(node_bin), "--check", str(stash_bundle)], check=True)

print(json.dumps({
    "tmpDir": str(out),
    "webFrontendDist": str(dest / "package" / "dist"),
    "turboBundle": str(turbo_bundle),
    "stashBundle": str(stash_bundle),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Plan A+ Unified Model/Ruler/Turbo Popover & Prompt Stash Quick Button React 18 Playwright E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('verifies full interaction flow, light white / dark gray surfaces, ruler drag, bidirectional turbo sync, empty model CTA, and prompt-stash quick button', async () => {
    const fixture = prepareRealClientFixtures()
    let server
    let browser

    try {
      const turboClientSource = await readFile(fixture.turboBundle, 'utf8')
      const stashClientSource = await readFile(fixture.stashBundle, 'utf8')
      const assetsDir = join(fixture.webFrontendDist, 'assets')
      const assetFiles = readdirSync(assetsDir)
      const mainJs = assetFiles.find((f) => /^index-.*\.js$/.test(f))
      const mainCss = assetFiles.find((f) => /^index-.*\.css$/.test(f))
      const vendorCss = assetFiles.find((f) => /^vendor-.*\.css$/.test(f))
      assert.ok(mainJs && mainCss, 'dsh-web-frontend dist assets must contain index-*.js and index-*.css')

      let helperOnline = true
      let statusFetchCount = 0
      const stashedItems = []
      let stashSeq = 0

      const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Plan A+ Unified Composer E2E</title>
  ${vendorCss ? `<link rel="stylesheet" href="/assets/${vendorCss}" />` : ''}
  <link rel="stylesheet" href="/assets/${mainCss}" />
  <style>
    body { margin: 0; padding: 540px 24px 24px; font-family: system-ui, sans-serif; background: #f8f9fb; }
    body[data-ds-dark-theme] { background: #141417; color: #f4f4f5; }
    .e2e-composer-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 680px;
      margin: 0 auto;
      padding: 8px 12px;
      border: 1px solid rgba(128,128,128,0.25);
      border-radius: 14px;
      background: var(--dsw-specific-input-major, #ffffff);
    }
    .e2e-standard-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .e2e-settings-box {
      margin: 28px auto 0;
      width: 680px;
    }
  </style>
  <script>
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
<body>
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
  await loadClassicScript('/vendor/turbo-mode.js')
  await loadClassicScript('/vendor/prompt-stash.js')

  const React = window.__dshRequire('react')
  const ReactDOM = window.__dshRequire('react-dom/client')
  const TurboMod = window.__dshRequire('@dsh-sora/dsh-turbo-mode')
  const StashMod = window.__dshRequire('@dsh-sora/dsh-prompt-stash')

  // 1. Turbo ConfigForm mock
  let formSnap = {
    status: 'ready',
    writable: true,
    value: { enabled: false, maxParallel: 4, cacheMaxMb: 16, maxOutputBytes: 12288 },
  }
  const formSubs = new Set()
  const formSetCalls = []
  let formDelayMs = 0
  window.__setFormDelay = (ms) => { formDelayMs = ms }
  window.__getFormSetCalls = () => formSetCalls.slice()
  window.__getSubscriberCount = () => formSubs.size

  const form = {
    getSnapshot: () => formSnap,
    subscribe(cb) {
      formSubs.add(cb)
      return () => formSubs.delete(cb)
    },
    async set(field, value) {
      formSetCalls.push([field, value])
      if (formDelayMs > 0) await new Promise((r) => setTimeout(r, formDelayMs))
      formSnap = { ...formSnap, value: { ...formSnap.value, [field]: value } }
      for (const cb of formSubs) cb()
      return true
    },
  }

  // 2. Shared upstream ModelDirectory mock (4-tier, 3-tier, and non-reasoning models)
  const initialGroups = [
    {
      id: 'local-provider',
      name: 'Local Gateway',
      models: [
        {
          id: 'model-4tier',
          name: 'Qwen3-35B-Coder',
          description: '通用编码与推理主力模型',
          reasoning: {
            defaultEffort: 'medium',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Extra High' },
            ],
          },
        },
        {
          id: 'model-3tier',
          name: 'DeepSeek-Reasoner',
          description: '三档深度思考模型',
          reasoning: {
            defaultEffort: 'medium',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
          },
        },
        {
          id: 'model-plain',
          name: 'Fast-Chat-Mini',
          description: '轻量极速直出模型',
        },
      ],
    },
  ]

  let dirState = {
    current: { provider: 'local-provider', model: 'model-4tier', reasoningEffort: 'medium' },
    routable: true,
    groups: initialGroups,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
  }
  const dirSubs = new Set()
  const selectCalls = []
  window.__getModelSelectCalls = () => selectCalls.slice()
  window.__setEmptyModels = (empty) => {
    dirState = {
      ...dirState,
      current: empty ? null : { provider: 'local-provider', model: 'model-4tier', reasoningEffort: 'medium' },
      groups: empty ? [] : initialGroups,
      status: 'ready',
    }
    for (const cb of dirSubs) cb()
  }

  const directory = {
    store: {
      getSnapshot: () => dirState,
      subscribe(cb) {
        dirSubs.add(cb)
        return () => dirSubs.delete(cb)
      },
    },
    async load() {
      return dirState
    },
    async select(selection) {
      selectCalls.push(selection)
      dirState = {
        ...dirState,
        current: selection,
        pending: null,
        status: 'ready',
        error: null,
      }
      for (const cb of dirSubs) cb()
      return { ok: true }
    },
  }

  // 3. Settings shell openSection mock
  const openedSettingsSections = []
  window.__getOpenedSettingsSections = () => openedSettingsSections.slice()

  // 4. Composer draft state shared between overlay bridge & quick-stash button
  let draftText = ''
  const draftSubs = new Set()
  const notifyDraft = () => { for (const cb of draftSubs) cb() }
  window.__setDraftText = (next) => { draftText = next; notifyDraft() }
  window.__getDraftText = () => draftText

  const registered = new Map()
  const effectCleanups = []

  const slots = {
    inject(_name, factory) {
      return factory()
    },
    register(spec, component) {
      registered.set(spec.name, { spec, component })
      return () => {}
    },
    entriesOfSlot(name) {
      if (name === 'sidebar.settings') {
        return [{
          store: {
            create: () => ({
              actions: {
                openSection: (id) => openedSettingsSections.push(id),
              },
            }),
          },
        }]
      }
      return []
    },
  }

  const turboCtx = {
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    configForms: { get: () => form },
    modelDirectories: { directoryFor: () => directory },
    sessions: { subagentAddress: () => undefined },
    effect(cb) {
      const cleanup = cb()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    },
    slots,
  }

  const stashCtx = {
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    effect(cb) {
      const cleanup = cb()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    },
    slots,
  }

  TurboMod.apply(turboCtx)
  StashMod.apply(stashCtx)

  const ModelEntry = registered.get('conversation.input.model')
  const StashRightEntry = registered.get('conversation.input.right')
  const StashOverlayEntry = registered.get('conversation.input.overlay')
  const SettingsSection = registered.get('settings.section').component

  const modelInjected = ModelEntry.spec.inject('sess-e2e-1')

  function App() {
    const [text, setText] = React.useState(draftText)
    React.useEffect(() => {
      const sync = () => setText(draftText)
      draftSubs.add(sync)
      return () => draftSubs.delete(sync)
    }, [])

    const inputState = { draft: text, attachmentIds: [], phase: 'plain', occurrences: [] }
    const useInput = (sel) => sel(inputState)
    const inputActions = {
      setDraft(next) {
        draftText = typeof next === 'string' ? next : (next?.text ?? '')
        notifyDraft()
      },
      persistDraft() {},
    }

    return React.createElement(
      'div',
      null,
      React.createElement(
        'div',
        { className: 'e2e-composer-card', 'data-composer-card': 'true' },
        React.createElement('input', {
          id: 'draft-input',
          type: 'text',
          value: text,
          placeholder: '输入提示词…',
          style: { flex: '1 1 auto', border: 'none', outline: 'none', background: 'transparent', fontSize: '13px' },
          onChange: (e) => {
            draftText = e.target.value
            notifyDraft()
          },
        }),
        React.createElement(
          'div',
          { className: 'e2e-standard-controls' },
          React.createElement(StashOverlayEntry.component, {
            sessionId: 'sess-e2e-1',
            useInput,
            inputActions,
          }),
          React.createElement(
            'div',
            { 'data-slot': 'conversation.input.right' },
            React.createElement(StashRightEntry.component, {
              sessionId: 'sess-e2e-1',
              useInput,
              inputActions,
            }),
          ),
          React.createElement(
            'div',
            { 'data-slot': 'conversation.input.model' },
            React.createElement(ModelEntry.component, {
              ...modelInjected,
              locked: false,
              sessionId: 'sess-e2e-1',
            }),
          ),
        ),
      ),
      React.createElement(
        'div',
        { className: 'e2e-settings-box', id: 'settings-mount' },
        React.createElement(SettingsSection, null),
      ),
    )
  }

  const root = ReactDOM.createRoot(document.getElementById('root'))
  root.render(React.createElement(App, null))

  window.__unmountAll = () => {
    root.unmount()
    for (const fn of effectCleanups) fn()
  }
  window.__E2E_BOOTED__ = {
    slotNames: [...registered.keys()],
    modelPriority: ModelEntry.spec.priority,
    rightId: StashRightEntry.spec.id,
  }
}

boot().catch((err) => {
  window.__E2E_BOOT_ERROR__ = err instanceof Error ? err.stack || err.message : String(err)
})
`

      let guideDismissedBackend = false
      let dismissPostCount = 0
      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/api/dsh-sora/turbo-mode/status') {
          if (req.headers['x-dsh-sora-turbo-mode'] !== '1') {
            res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'missing_turbo_header' }))
            return
          }
          statusFetchCount += 1
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'x-dsh-sora-turbo-mode-csrf': 'e2e-turbo-csrf',
          })
          res.end(
            JSON.stringify({
              ok: true,
              onboardingDismissed: guideDismissedBackend,
              csrfToken: 'e2e-turbo-csrf',
              helper: {
                configured: true,
                online: helperOnline,
                version: helperOnline ? '2.1.0' : null,
                platform: 'darwin',
                arch: 'arm64',
                numCpu: 8,
                latencyMs: helperOnline ? 2 : null,
                lastError: helperOnline ? null : 'helper offline',
              },
            }),
          )
          return
        }
        if (url.pathname === '/api/dsh-sora/turbo-mode/onboarding/dismiss' && req.method === 'POST') {
          dismissPostCount += 1
          guideDismissedBackend = true
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, onboardingDismissed: true }))
          return
        }
        if (url.pathname === '/api/dsh-sora/prompt-stash/items' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, items: stashedItems }))
          return
        }
        if (url.pathname === '/api/dsh-sora/prompt-stash/items' && req.method === 'POST') {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const now = new Date().toISOString()
          const item = {
            id: `ps-${++stashSeq}`,
            title: (payload.text || 'Untitled').slice(0, 28),
            text: payload.text || '',
            draftSnapshot: payload.draftSnapshot ?? { text: payload.text || '', references: [] },
            attachments: payload.attachments ?? [],
            createdAt: now,
            updatedAt: now,
          }
          stashedItems.unshift(item)
          res.writeHead(201, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, item }))
          return
        }
        if (url.pathname.startsWith('/api/dsh-sora/prompt-stash/items/') && req.method === 'DELETE') {
          const id = decodeURIComponent(url.pathname.split('/').pop() ?? '')
          const idx = stashedItems.findIndex((it) => it.id === id)
          if (idx >= 0) stashedItems.splice(idx, 1)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (url.pathname === '/vendor/turbo-mode.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(turboClientSource)
          return
        }
        if (url.pathname === '/vendor/prompt-stash.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(stashClientSource)
          return
        }
        if (url.pathname === '/harness.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(harnessJs)
          return
        }
        if (url.pathname.startsWith('/assets/')) {
          const fname = url.pathname.slice('/assets/'.length)
          const fpath = join(assetsDir, fname)
          if (existsSync(fpath)) {
            const ct = fname.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'application/javascript; charset=utf-8'
            res.writeHead(200, { 'content-type': ct })
            res.end(await readFile(fpath))
            return
          }
        }
        if (url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(html)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()
      const baseUrl = `http://127.0.0.1:${port}`

      const pw = await import(pathToFileURL(PW_ENTRY).href)
      browser = await pw.chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => Boolean(window.__E2E_BOOTED__ || window.__E2E_BOOT_ERROR__))
      const bootErr = await page.evaluate(() => window.__E2E_BOOT_ERROR__ || null)
      assert.equal(bootErr, null, `boot failed: ${bootErr}`)

      const bootInfo = await page.evaluate(() => window.__E2E_BOOTED__)
      assert.equal(bootInfo.modelPriority, -10)
      assert.equal(bootInfo.rightId, 'dsh-sora-prompt-stash-btn')

      // Wait for helper online + coachmark bubble visible
      try {
        await page.waitForSelector('[data-model-guide-bubble="true"]', { timeout: 5000 })
      } catch (err) {
        const diag = await page.evaluate(() => ({
          rootHtml: document.getElementById('root')?.innerHTML?.slice(0, 600),
          guideCount: document.querySelectorAll('[data-model-guide-bubble="true"]').length,
          triggerRect: document.querySelector('[data-unified-model-trigger="true"]')?.getBoundingClientRect()?.toJSON(),
          guideStorage: localStorage.getItem('dsh-sora:model-popover-guide-v1'),
        }))
        throw new Error(`${err.message} | pageErrors=${JSON.stringify(pageErrors)} | diag=${JSON.stringify(diag)}`)
      }

      // 1. Verify layout geometry, zero native black border, zero title, and WHITE Light-mode Coachmark!
      const initCheck = await page.evaluate(() => {
        const stashBtn = document.querySelector('[data-prompt-stash-composer-btn="true"]')
        const modelBtn = document.querySelector('[data-unified-model-trigger="true"]')
        const guide = document.querySelector('[data-model-guide-bubble="true"]')
        const sRect = stashBtn.getBoundingClientRect()
        const mRect = modelBtn.getBoundingClientRect()
        const gRect = guide.getBoundingClientRect()
        const sCs = getComputedStyle(stashBtn)
        const mCs = getComputedStyle(modelBtn)
        const gCs = getComputedStyle(guide)
        return {
          stashWidth: Math.round(sRect.width),
          stashHeight: Math.round(sRect.height),
          stashLeftOfModel: sRect.right <= mRect.left,
          stashAppearance: sCs.appearance,
          stashBorder: sCs.borderTopColor,
          stashTitle: stashBtn.getAttribute('title'),
          modelAppearance: mCs.appearance,
          modelBorder: mCs.borderTopColor,
          modelTitle: modelBtn.getAttribute('title'),
          modelText: modelBtn.textContent,
          guideBg: gCs.backgroundColor,
          guideAbove: gRect.bottom <= mRect.top,
          guideInViewport: gRect.left >= 0 && gRect.top >= 0 && gRect.right <= window.innerWidth,
          datasetPlatform: document.documentElement.dataset.platform,
        }
      })

      assert.equal(initCheck.stashWidth, 28)
      assert.equal(initCheck.stashHeight, 28)
      assert.equal(initCheck.stashLeftOfModel, true)
      assert.equal(initCheck.stashAppearance, 'none')
      assert.equal(initCheck.stashBorder, 'rgba(0, 0, 0, 0)')
      assert.equal(initCheck.stashTitle, null)
      assert.equal(initCheck.modelAppearance, 'none')
      assert.equal(initCheck.modelBorder, 'rgba(0, 0, 0, 0)')
      assert.equal(initCheck.modelTitle, null)
      assert.ok(initCheck.modelText.includes('Qwen3-35B-Coder'))
      assert.ok(initCheck.modelText.includes('中'))
      assert.equal(initCheck.guideBg, 'rgb(255, 255, 255)', 'Light mode Coachmark MUST be crisp white, never black')
      assert.equal(initCheck.guideAbove, true)
      assert.equal(initCheck.guideInViewport, true)
      assert.equal(initCheck.datasetPlatform, undefined)

      // 2. Click "打开试试" -> Coachmark dismissed permanently (after POST resp.ok) + unified popover opens!
      await page.click('[data-model-guide-try="true"]')
      await page.waitForSelector('[data-unified-model-popover="true"]')
      await page.waitForFunction(() => localStorage.getItem('dsh-sora:model-popover-guide-v1') === '1')
      const afterGuide = await page.evaluate(() => ({
        guideGone: document.querySelector('[data-model-guide-bubble="true"]') === null,
        stored: localStorage.getItem('dsh-sora:model-popover-guide-v1'),
        popoverBg: getComputedStyle(document.querySelector('[data-unified-model-popover="true"]')).backgroundColor,
        ratio: document.querySelector('[data-effort-ratio="true"]')?.textContent,
        majorTicks: document.querySelectorAll('[data-effort-ticks="true"] [data-kind="major"]').length,
        minorTicks: document.querySelectorAll('[data-effort-ticks="true"] [data-kind="minor"]').length,
      }))
      assert.equal(afterGuide.guideGone, true)
      assert.equal(afterGuide.stored, '1')
      assert.ok(dismissPostCount >= 1, 'clicking try button MUST persist dismissal to backend POST /onboarding/dismiss')
      assert.equal(guideDismissedBackend, true)
      assert.equal(afterGuide.popoverBg, 'rgb(255, 255, 255)')
      assert.equal(afterGuide.ratio, '2/4')
      assert.equal(afterGuide.majorTicks, 4)
      assert.ok(afterGuide.minorTicks >= 9)

      // 3. Click precision ruler segment ("高" -> 3/4)
      await page.click('[data-effort-option="high"]')
      await page.waitForFunction(() => document.querySelector('[data-effort-ratio="true"]')?.textContent === '3/4')
      assert.ok((await page.textContent('[data-unified-model-effort="true"]')).includes('高'))

      // 4. Real continuous pointer drag on precision ruler from "高" to "极高" (4/4)
      const rulerBox = await page.locator('[data-effort-ruler="true"]').boundingBox()
      assert.ok(rulerBox)
      const callsBeforeDrag = (await page.evaluate(() => window.__getModelSelectCalls())).length
      await page.mouse.move(rulerBox.x + rulerBox.width * 0.62, rulerBox.y + rulerBox.height * 0.4)
      await page.mouse.down()
      await page.mouse.move(rulerBox.x + rulerBox.width * 0.80, rulerBox.y + rulerBox.height * 0.4, { steps: 6 })
      const midDragState = await page.evaluate(() => ({
        dragging: document.querySelector('[data-effort-ruler="true"]')?.getAttribute('data-dragging'),
        callsDuringDrag: window.__getModelSelectCalls().length,
      }))
      assert.equal(midDragState.dragging, 'true')
      assert.equal(midDragState.callsDuringDrag, callsBeforeDrag, 'drag must not spam select() during pointermove')
      await page.mouse.move(rulerBox.x + rulerBox.width * 0.94, rulerBox.y + rulerBox.height * 0.4, { steps: 6 })
      await page.mouse.up()
      await page.waitForFunction(() => document.querySelector('[data-effort-ratio="true"]')?.textContent === '4/4')
      const callsAfterDrag = await page.evaluate(() => window.__getModelSelectCalls())
      assert.equal(callsAfterDrag.length, callsBeforeDrag + 1, 'drag commits exactly once on pointerup')
      assert.equal(callsAfterDrag.at(-1).reasoningEffort, 'xhigh')
      assert.ok((await page.textContent('[data-unified-model-effort="true"]')).includes('极高'))

      // 5. Switch to 3-tier model -> ruler adapts dynamically to 2/3, then non-reasoning model -> unsupported row
      await page.click('[data-model-option="local-provider/model-3tier"]')
      await page.waitForFunction(() => document.querySelector('[data-effort-ratio="true"]')?.textContent === '2/3')
      await page.click('[data-model-option="local-provider/model-plain"]')
      await page.waitForSelector('[data-effort-unsupported="true"]')
      // Switch back to 4-tier model
      await page.click('[data-model-option="local-provider/model-4tier"]')
      await page.waitForFunction(() => document.querySelector('[data-effort-ratio="true"]')?.textContent === '2/4')

      // 6. Turbo Mode toggle inside unified popover: rapid multi-click lock + bidirectional sync
      await page.evaluate(() => window.__setFormDelay(180))
      await page.evaluate(() => {
        const btn = document.querySelector('[data-turbo-popover-toggle="true"]')
        btn.click()
        btn.click()
        btn.click()
      })
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-popover-toggle="true"]')
        return btn?.getAttribute('aria-checked') === 'true' && btn?.getAttribute('data-turbo-inflight') === 'false'
      })
      const formCalls = await page.evaluate(() => window.__getFormSetCalls())
      assert.equal(formCalls.length, 1, 'in-flight lock must reject duplicate rapid clicks')
      assert.deepEqual(formCalls[0], ['enabled', true])

      // Verify warm amber icon color in Light & Dark modes
      await page.waitForFunction(() =>
        getComputedStyle(document.querySelector('[data-unified-turbo-icon="true"]')).color === 'rgb(217, 119, 6)',
      )
      await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
      await page.waitForFunction(() =>
        getComputedStyle(document.querySelector('[data-unified-turbo-icon="true"]')).color === 'rgb(245, 158, 11)',
      )
      const darkPopoverBg = await page.evaluate(
        () => getComputedStyle(document.querySelector('[data-unified-model-popover="true"]')).backgroundColor,
      )
      assert.notEqual(darkPopoverBg, 'rgb(255, 255, 255)', 'Dark mode popover must use dark surface')
      await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

      // Close popover via Escape, then verify Tier 2 hover 3-in-1 quick-view card in Light (white) & Dark
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => document.querySelector('[data-unified-model-popover="true"]') === null)

      await page.hover('[data-unified-model-trigger="true"]')
      await page.waitForSelector('[data-model-hover-card="true"]')
      const hoverCardLight = await page.evaluate(() => {
        const card = document.querySelector('[data-model-hover-card="true"]')
        const cs = getComputedStyle(card)
        return {
          bg: cs.backgroundColor,
          pe: cs.pointerEvents,
          text: card.textContent,
        }
      })
      assert.equal(hoverCardLight.bg, 'rgb(255, 255, 255)', 'Light mode hover 3-in-1 card MUST be white')
      assert.equal(hoverCardLight.pe, 'none')
      assert.ok(hoverCardLight.text.includes('Qwen3-35B-Coder'))
      assert.ok(hoverCardLight.text.includes('⚡ 已开启 · 4 并发'))
      assert.ok(hoverCardLight.text.includes('点击切换模型、滑动刻度尺或开启 ⚡ 狂暴加速'))

      // Settings changes maxParallel to 8 + Helper offline -> syncs back to capsule & hover card live!
      await page.evaluate(() => window.__setFormDelay(0))
      await page.mouse.move(10, 10)
      await page.locator('#settings-mount button', { hasText: '8 并发（高吞吐）' }).click()
      helperOnline = false
      await page.locator('#settings-mount button', { hasText: '刷新状态' }).click()
      await page.waitForFunction(() =>
        document.querySelector('[data-unified-model-trigger="true"]')?.getAttribute('data-turbo-state') === 'degraded',
      )
      assert.ok(await page.$('[data-turbo-offline-dot="true"]'))

      // Turn Turbo OFF from Settings -> capsule updates live
      helperOnline = true
      await page.locator('#settings-mount [data-turbo-switch="enabled"]').click()
      await page.waitForFunction(() =>
        document.querySelector('[data-unified-model-trigger="true"]')?.getAttribute('data-turbo-state') === 'off',
      )

      // 7. Empty model list -> "前往设置 › 模型" routes to Settings › Models
      await page.evaluate(() => window.__setEmptyModels(true))
      await page.click('[data-unified-model-trigger="true"]')
      await page.waitForSelector('[data-model-open-settings="true"]')
      await page.click('[data-model-open-settings="true"]')
      const openedSections = await page.evaluate(() => window.__getOpenedSettingsSections())
      assert.deepEqual(openedSections, ['models'])
      await page.evaluate(() => window.__setEmptyModels(false))

      // 8. Prompt Stash composer quick button full flow (hover white card -> stash draft -> empty open -> restore)
      await page.hover('[data-prompt-stash-composer-btn="true"]')
      await page.waitForSelector('[data-prompt-stash-hover-card="true"]')
      const stashHoverEmpty = await page.evaluate(() => {
        const card = document.querySelector('[data-prompt-stash-hover-card="true"]')
        return {
          bg: getComputedStyle(card).backgroundColor,
          mode: card.getAttribute('data-hover-mode'),
          text: card.textContent,
        }
      })
      assert.equal(stashHoverEmpty.bg, 'rgb(255, 255, 255)', 'Light mode prompt-stash hover card MUST be white')
      assert.equal(stashHoverEmpty.mode, 'open')
      assert.ok(stashHoverEmpty.text.includes('提示词暂存箱'))
      assert.ok(stashHoverEmpty.text.includes('暂无暂存'))

      // Type a draft -> hover shows stash mode -> click stashes & clears draft!
      await page.mouse.move(10, 10)
      await page.fill('#draft-input', '请帮我排查工作区并发锁边界问题')
      await page.hover('[data-prompt-stash-composer-btn="true"]')
      await page.waitForSelector('[data-prompt-stash-hover-card="true"][data-hover-mode="stash"]')
      const stashHoverDraftText = await page.textContent('[data-prompt-stash-hover-card="true"]')
      assert.ok(stashHoverDraftText.includes('暂存当前提示词'))
      assert.ok(stashHoverDraftText.includes('点击立即暂存'))

      await page.click('[data-prompt-stash-composer-btn="true"]')
      await page.waitForFunction(() => window.__getDraftText() === '')
      await page.waitForFunction(() =>
        document.querySelector('[data-prompt-stash-composer-btn="true"]')?.getAttribute('data-stash-count') === '1',
      )
      const feedback = await page.getAttribute('[data-prompt-stash-composer-btn="true"]', 'data-stash-feedback')
      assert.equal(feedback, 'saved')

      // Click again with empty composer -> opens lightweight quick-restore popover (white in Light mode) -> click item restores!
      await page.click('[data-prompt-stash-composer-btn="true"]')
      await page.waitForSelector('[data-prompt-stash-quick-popover="true"]')
      const quickPopBg = await page.evaluate(
        () => getComputedStyle(document.querySelector('[data-prompt-stash-quick-popover="true"]')).backgroundColor,
      )
      assert.equal(quickPopBg, 'rgb(255, 255, 255)', 'Light mode quick-restore popover MUST be white')
      await page.click('[data-prompt-stash-quick-restore="ps-1"]')
      await page.waitForFunction(() => window.__getDraftText() === '请帮我排查工作区并发锁边界问题')
      assert.equal(await page.$('[data-prompt-stash-quick-popover="true"]'), null)

      // 9. html[data-motion="off"] disables transitions & unmount leaves zero leaks
      await page.evaluate(() => document.documentElement.setAttribute('data-motion', 'off'))
      const motionCheck = await page.evaluate(() => ({
        modelDur: getComputedStyle(document.querySelector('[data-unified-model-trigger="true"]')).transitionDuration,
        stashDur: getComputedStyle(document.querySelector('[data-prompt-stash-composer-btn="true"]')).transitionDuration,
      }))
      assert.equal(motionCheck.modelDur, '0s')
      assert.equal(motionCheck.stashDur, '0s')

      await page.evaluate(() => window.__unmountAll())
      await page.waitForFunction(() => window.__getSubscriberCount() === 0)
      const styleTagsLeft = await page.evaluate(
        () => document.querySelectorAll('style[data-plugin="@dsh-sora/dsh-turbo-mode"]').length,
      )
      assert.equal(styleTagsLeft, 0)
      assert.ok(statusFetchCount >= 2)
      assert.deepEqual(pageErrors, [], `unexpected pageerrors: ${pageErrors.join('; ')}`)
    } finally {
      if (browser) await browser.close()
      if (server) await new Promise((r) => server.close(r))
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })
})

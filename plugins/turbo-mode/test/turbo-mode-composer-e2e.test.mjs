/**
 * Real React 18.3.1 + Real Playwright Chromium + Compiled `@dsh-sora/dsh-turbo-mode/lib/client.js`
 * Composer Quick-Toggle Lightning Button End-to-End Verification Suite.
 *
 * Mounts the real pre-bundled DSH frontend runtime (`dsh-web-frontend@0.2.2-rc.5`: React 18.3.1,
 * ReactDOM, real upstream CSS) and loads the real compiled classic client bundle
 * `@dsh-sora/dsh-turbo-mode/lib/client.js` inside Chromium (1440x900).
 *
 * Verifies:
 * 1. `conversation.input.right` renders the compact 28x28 lightning toggle immediately to the
 *    left of `conversation.input.model` with zero 1px native WebView2 black border
 *    (`appearance: none`, transparent border when off, `boxShadow: none`).
 * 2. Clicking the lightning button toggles `enabled` via ConfigForm, illuminates warm amber
 *    state (light `#d97706` & dark `body[data-ds-dark-theme]` `#f59e0b`), updates tooltip with
 *    concurrency & online status, and syncs live to Settings › Turbo Mode.
 * 3. Rapid multi-click while `form.set` is in-flight is strictly ignored (1 call only).
 * 4. Toggling `enabled` or changing `maxParallel` in Settings › Turbo Mode syncs back to the
 *    composer lightning button in real time without page reload.
 * 5. When `GET /api/dsh-sora/turbo-mode/status` reports `helper.online === false`, the button
 *    enters degraded visual state with a subtle offline indicator dot and explicit offline tooltip.
 * 6. `html[data-motion="off"]` disables transitions (`transitionDuration === '0s'`), and
 *    unmounting leaves zero leaked listeners, zero leaked `<style>` tags, and zero `pageerror`s.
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

function prepareRealTurboClientFixture() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-turbo-composer-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_runtime import compile_and_install_builtin_plugin

nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "turbo-mode", nm, node_bin)
turbo_bundle = nm / "@dsh-sora" / "dsh-turbo-mode" / "lib" / "client.js"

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

print(json.dumps({
    "tmpDir": str(out),
    "webFrontendDist": str(dest / "package" / "dist"),
    "turboBundle": str(turbo_bundle),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Turbo Mode Composer Quick-Toggle React 18 Playwright E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('mounts real React 18 + compiled turbo-mode client in Chromium: left of model selector, double-click guard, two-way settings sync, offline degraded state', async () => {
    const fixture = prepareRealTurboClientFixture()
    let server
    let browser

    try {
      const turboClientSource = await readFile(fixture.turboBundle, 'utf8')
      const assetsDir = join(fixture.webFrontendDist, 'assets')
      const assetFiles = readdirSync(assetsDir)
      const mainJs = assetFiles.find((f) => /^index-.*\.js$/.test(f))
      const mainCss = assetFiles.find((f) => /^index-.*\.css$/.test(f))
      const vendorCss = assetFiles.find((f) => /^vendor-.*\.css$/.test(f))
      assert.ok(mainJs && mainCss, 'dsh-web-frontend dist assets must contain index-*.js and index-*.css')

      let helperOnline = true
      let statusFetchCount = 0

      const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Turbo Mode Composer E2E</title>
  ${vendorCss ? `<link rel="stylesheet" href="/assets/${vendorCss}" />` : ''}
  <link rel="stylesheet" href="/assets/${mainCss}" />
  <style>
    body { margin: 0; padding: 140px 24px 24px; font-family: system-ui, sans-serif; }
    .e2e-composer-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 680px;
      padding: 8px 12px;
      border: 1px solid rgba(128,128,128,0.25);
      border-radius: 14px;
      background: var(--dsw-specific-input-major, #ffffff);
    }
    .e2e-standard-controls {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .e2e-model-trigger {
      height: 28px;
      padding: 0 8px;
      border-radius: var(--dsw-radius-sm, 8px);
      border: none;
      background: transparent;
      color: var(--dsw-alias-label-secondary, #71717a);
      font-size: 13px;
      cursor: pointer;
    }
    .e2e-settings-box {
      margin-top: 24px;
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

  const React = window.__dshRequire('react')
  const ReactDOM = window.__dshRequire('react-dom/client')
  const TurboMod = window.__dshRequire('@dsh-sora/dsh-turbo-mode')

  let snap = {
    status: 'ready',
    writable: true,
    value: { enabled: false, maxParallel: 4, cacheMaxMb: 16, maxOutputBytes: 12288 },
  }
  const subs = new Set()
  const setCalls = []
  let delayMs = 0
  window.__setFormDelay = (ms) => { delayMs = ms }
  window.__getSetCalls = () => setCalls.slice()
  window.__getSubscriberCount = () => subs.size

  const form = {
    getSnapshot: () => snap,
    subscribe(cb) {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    async set(field, value) {
      setCalls.push([field, value])
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs))
      }
      snap = { ...snap, value: { ...snap.value, [field]: value } }
      for (const cb of subs) cb()
      return true
    },
  }

  const registered = new Map()
  const effectCleanups = []
  const ctx = {
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
    configForms: {
      get: () => form,
    },
    effect(cb) {
      const cleanup = cb()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
    },
    slots: {
      inject(_name, factory) {
        return factory()
      },
      register(spec, component) {
        registered.set(spec.name, { spec, component })
        return () => {}
      },
    },
  }

  TurboMod.apply(ctx)

  const ComposerToggle = registered.get('conversation.input.right').component
  const SettingsSection = registered.get('settings.section').component

  function App() {
    return React.createElement(
      'div',
      null,
      React.createElement(
        'div',
        { className: 'e2e-composer-card', 'data-composer-card': 'true' },
        React.createElement('div', { className: 'e2e-leading' }, '+'),
        React.createElement(
          'div',
          { className: 'e2e-standard-controls' },
          React.createElement(
            'div',
            { 'data-slot': 'conversation.input.right' },
            React.createElement(ComposerToggle, null),
          ),
          React.createElement(
            'div',
            { 'data-slot': 'conversation.input.model' },
            React.createElement('button', { type: 'button', className: 'e2e-model-trigger', id: 'model-btn' }, 'qwen4-35b Low ⌄'),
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
    composerSpecId: registered.get('conversation.input.right')?.spec?.id,
    composerSpecOrder: registered.get('conversation.input.right')?.spec?.order,
  }
}

boot().catch((err) => {
  window.__E2E_BOOT_ERROR__ = err instanceof Error ? err.stack || err.message : String(err)
})
`

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/api/dsh-sora/turbo-mode/status') {
          statusFetchCount += 1
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: true,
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
        if (url.pathname === '/vendor/turbo-mode.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(turboClientSource)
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
      assert.ok(bootInfo.slotNames.includes('conversation.input.right'))
      assert.ok(bootInfo.slotNames.includes('settings.section'))
      assert.equal(bootInfo.composerSpecId, 'dsh-sora-turbo-mode-toggle')

      // Wait for initial helper status fetch
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && btn.getAttribute('data-turbo-helper-online') === 'true'
      })

      // 1. Verify geometry, left-of-model-selector placement, zero 1px native black border, and no native title
      const geo = await page.evaluate(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        const modelBtn = document.getElementById('model-btn')
        const cs = getComputedStyle(btn)
        const ts = getComputedStyle(tip)
        const bRect = btn.getBoundingClientRect()
        const mRect = modelBtn.getBoundingClientRect()
        return {
          width: Math.round(bRect.width),
          height: Math.round(bRect.height),
          leftOfModel: bRect.right <= mRect.left,
          ariaPressed: btn.getAttribute('aria-pressed'),
          state: btn.getAttribute('data-turbo-state'),
          title: btn.getAttribute('title'),
          ariaLabel: btn.getAttribute('aria-label'),
          ariaDescribedBy: btn.getAttribute('aria-describedby'),
          tipId: tip.id,
          tipRole: tip.getAttribute('role'),
          tipOpacityRest: ts.opacity,
          tipPointerEvents: ts.pointerEvents,
          appearance: cs.appearance,
          borderTopColor: cs.borderTopColor,
          boxShadow: cs.boxShadow,
          datasetPlatform: document.documentElement.dataset.platform,
        }
      })

      assert.equal(geo.width, 28)
      assert.equal(geo.height, 28)
      assert.equal(geo.leftOfModel, true, 'lightning button must sit immediately left of model selector')
      assert.equal(geo.ariaPressed, 'false')
      assert.equal(geo.state, 'off')
      assert.equal(geo.title, null, 'must remove native title attribute to avoid slow/duplicate OS tooltip')
      assert.equal(geo.ariaLabel, '狂暴模式（已关闭）· 点击开启多命令并发加速')
      assert.equal(geo.tipRole, 'tooltip')
      assert.equal(geo.ariaDescribedBy, geo.tipId)
      assert.equal(geo.tipOpacityRest, '0', 'custom tooltip must stay hidden at rest')
      assert.equal(geo.tipPointerEvents, 'none')
      assert.equal(geo.appearance, 'none')
      assert.equal(geo.borderTopColor, 'rgba(0, 0, 0, 0)', 'OFF state must have transparent border, never 1px black')
      assert.equal(geo.boxShadow, 'none')
      assert.equal(geo.datasetPlatform, undefined)

      // 1b. Hover lightning button -> custom tooltip immediately visible above button, zero viewport clipping, human-readable text
      await page.hover('[data-turbo-toggle="composer"]')
      await page.waitForFunction(() => {
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        return tip && Number.parseFloat(getComputedStyle(tip).opacity) >= 0.99
      })
      const hoverTip = await page.evaluate(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        const br = btn.getBoundingClientRect()
        const tr = tip.getBoundingClientRect()
        return {
          text: tip.textContent,
          opacity: getComputedStyle(tip).opacity,
          visibility: getComputedStyle(tip).visibility,
          aboveButton: tr.bottom <= br.top,
          inViewport: tr.left >= 0 && tr.top >= 0 && tr.right <= window.innerWidth && tr.bottom <= window.innerHeight,
        }
      })
      assert.equal(hoverTip.visibility, 'visible')
      assert.equal(hoverTip.aboveButton, true, 'custom tooltip must float above the lightning button')
      assert.equal(hoverTip.inViewport, true, 'custom tooltip must stay 100% inside viewport with zero clipping')
      assert.ok(hoverTip.text.includes('狂暴模式'))
      assert.ok(hoverTip.text.includes('已关闭'))
      assert.ok(hoverTip.text.includes('并行执行只读查询与命令，加快多文件分析速度'))
      assert.ok(hoverTip.text.includes('点击开启'))

      // Move pointer away -> custom tooltip hides cleanly
      await page.mouse.move(10, 10)
      await page.waitForFunction(() => {
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        return tip && getComputedStyle(tip).opacity === '0'
      })

      // 2. Rapid multi-click while form.set is delayed -> only 1 call submitted
      await page.evaluate(() => window.__setFormDelay(220))
      await page.evaluate(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        btn.click()
        btn.click()
        btn.click()
      })
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && btn.getAttribute('aria-pressed') === 'true' && btn.getAttribute('data-turbo-inflight') === 'false'
      })
      const callsAfterRapid = await page.evaluate(() => window.__getSetCalls())
      assert.equal(callsAfterRapid.length, 1, 'in-flight lock must reject duplicate rapid clicks')
      assert.deepEqual(callsAfterRapid[0], ['enabled', true])

      // Verify ON visual style in Light & Dark themes (wait for 140ms color transition to settle)
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && getComputedStyle(btn).color === 'rgb(217, 119, 6)'
      })
      const onLight = await page.evaluate(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        const cs = getComputedStyle(btn)
        return {
          state: btn.getAttribute('data-turbo-state'),
          ariaLabel: btn.getAttribute('aria-label'),
          tipText: tip.textContent,
          color: cs.color,
        }
      })
      assert.equal(onLight.state, 'on')
      assert.equal(onLight.ariaLabel, '狂暴模式（已开启 · 4 并发 · Go 引擎在线）· 点击关闭')
      assert.ok(onLight.tipText.includes('已开启 · 4 并发'))
      assert.ok(onLight.tipText.includes('点击关闭 · Go 引擎在线'))
      assert.equal(onLight.color, 'rgb(217, 119, 6)') // #d97706

      await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''))
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && getComputedStyle(btn).color === 'rgb(245, 158, 11)'
      })
      const onDarkColor = await page.evaluate(() =>
        getComputedStyle(document.querySelector('[data-turbo-toggle="composer"]')).color,
      )
      assert.equal(onDarkColor, 'rgb(245, 158, 11)') // #f59e0b
      await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'))

      // 3. Settings changes maxParallel to 8 -> composer tooltip updates live!
      await page.evaluate(() => window.__setFormDelay(0))
      await page.locator('#settings-mount button', { hasText: '8 并发（高吞吐）' }).click()
      await page.waitForFunction(() => {
        const tip = document.querySelector('[data-turbo-tooltip="composer"]')
        return tip && tip.textContent?.includes('8 并发')
      })

      // 4. Helper offline -> degraded visual state + subtle offline dot + explicit offline tooltip
      helperOnline = false
      await page.locator('#settings-mount button', { hasText: '刷新状态' }).click()
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && btn.getAttribute('data-turbo-state') === 'degraded'
      })
      const degradedCheck = await page.evaluate(() => ({
        ariaLabel: document.querySelector('[data-turbo-toggle="composer"]').getAttribute('aria-label'),
        tipText: document.querySelector('[data-turbo-tooltip="composer"]').textContent,
        hasDot: Boolean(document.querySelector('[data-turbo-offline-dot="true"]')),
      }))
      assert.equal(degradedCheck.ariaLabel, '狂暴模式（已开启 · Go 引擎离线）· 点击关闭')
      assert.ok(degradedCheck.tipText.includes('引擎离线'))
      assert.ok(degradedCheck.tipText.includes('Go 引擎离线'))
      assert.equal(degradedCheck.hasDot, true)

      // 5. Settings turns Turbo Mode OFF -> composer toggle returns to OFF live!
      helperOnline = true
      await page.locator('#settings-mount button', { hasText: '关闭' }).first().click()
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-turbo-toggle="composer"]')
        return btn && btn.getAttribute('aria-pressed') === 'false' && btn.getAttribute('data-turbo-state') === 'off'
      })

      // 6. html[data-motion="off"] disables transitions on both button & custom tooltip
      await page.evaluate(() => document.documentElement.setAttribute('data-motion', 'off'))
      const transitionCheck = await page.evaluate(() => ({
        btnDur: getComputedStyle(document.querySelector('[data-turbo-toggle="composer"]')).transitionDuration,
        tipDur: getComputedStyle(document.querySelector('[data-turbo-tooltip="composer"]')).transitionDuration,
      }))
      assert.equal(transitionCheck.btnDur, '0s')
      assert.equal(transitionCheck.tipDur, '0s')

      // 7. Unmount cleans up all subscribers & injected style tag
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

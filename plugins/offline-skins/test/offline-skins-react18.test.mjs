/**
 * Real React 18 + real Chromium + real upstream DSH v0.2.2-rc.5 regression tests (I10).
 *
 * Covers end-to-end browser & React 18 invariants for Codex review items:
 * - B1 (unreadable custom palette save blocked in real React UI + Host rejection)
 * - B2 (empty localStorage + Host local-my + delayed GET + rapid motion toggle race)
 * - B3 (real patched Boot HTML first-frame motion=off, real patched AnimatedRows WAAPI=0,
 *       peek modal transitionDuration=0s under data-motion="off")
 * - I1 (flagship unmodified save disabled; importing flagship preserves flagship ID & hand-tuned tokens)
 * - I2 (restart on local-my + catalog reconcile syncs editor; quick accent preserves local-my base)
 * - I3 (queued preview rAF cancelled & dropped when switching to a preset theme)
 * - I4 (invalid hex disables save; HTTP 403/500 never shows "saved", preserves retryable draft)
 * - I5 (real React 18 focus preservation during 20x picker drag + React.memo isolation)
 * - I6 (hold-to-peek Pointer Capture & zero leaked listeners across Escape/blur/visibilitychange/
 *       pointercancel/lostpointercapture/unmount + unsaved draft auto-revert)
 * - I7 (real upstream @deepseek-ai/dsh-client-ui-attachment spinners & drop-mask animations = none)
 * - I8 (760px axis pads primary chat scroller 28px while nested [data-step-process-body] stays 0px)
 * - I9 (darwin + dark + custom background CSS cascade: 78% vs 98% computed alpha truly effective)
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import {
  CUSTOM_BACKGROUND_CSS,
  MINIMAL_SHELL_CSS,
  getBuiltinThemeById,
  renderPaletteVariablesCss,
} from '../src/themes.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const CACHE_ROOT = join(homedir(), '.cache', 'dsh-sora')
const PW_ENTRY = join(CACHE_ROOT, 'pw-runner', 'node_modules', 'playwright', 'index.mjs')
const NPM_CACHE = join(CACHE_ROOT, 'npm', '_cacache')

const HAS_REAL_BROWSER_ENV = existsSync(PW_ENTRY) && existsSync(join(NPM_CACHE, 'index-v5'))

/**
 * Extract cached npm tarballs (react, react-dom, upstream DSH 0.2.2-rc.5 packages)
 * into an isolated temporary directory outside the repository, build the real
 * DSH classic client bundle for `plugins/offline-skins`, and apply all real
 * `scripts/build_common.py` runtime patches to the extracted upstream packages.
 */
function prepareTempFixture() {
  const py = `
import base64, json, os, pathlib, shutil, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-react18-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_common import (
    patch_primitives_animated_rows_motion,
    patch_primitives_fence_line_numbers,
    patch_web_frontend_animated_rows_motion,
    patch_web_frontend_boot_motion,
    patch_web_frontend_fence_line_numbers,
)
from build_runtime import compile_and_install_builtin_plugin

# 1. Compile real DSH classic client bundle for plugins/offline-skins
nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "offline-skins", nm, node_bin)
client_bundle = nm / "@dsh-sora" / "dsh-offline-skins" / "lib" / "client.js"

# 2. Locate tarballs from local npm cache index (pinned exact React 18.3.1 & DSH 0.2.2-rc.5)
wanted = {
    "react": ("/react-18.3.1.tgz",),
    "react-dom": ("/react-dom-18.3.1.tgz",),
    "web-frontend": ("dsh-web-frontend-0.2.2-rc.5.tgz",),
    "primitives": ("dsh-client-ui-primitives-0.2.2-rc.5.tgz",),
    "attachment": ("dsh-client-ui-attachment-0.2.2-rc.5.tgz",),
}
found = {}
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
        _, payload = line.split("\\t", 1)
        try:
            entry = json.loads(payload)
        except Exception:
            continue
        key = entry.get("key", "")
        sri = entry.get("integrity", "")
        if not sri.startswith("sha512-"):
            continue
        for label, tokens in wanted.items():
            if label in found:
                continue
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

# 3. Apply real build_common patches (first hit + idempotency check)
wf_dir = paths["web-frontend"]
prim_dir = paths["primitives"]
assert patch_web_frontend_boot_motion(wf_dir) == {"indexHtmlPatched": True}
assert patch_web_frontend_boot_motion(wf_dir) == {"indexHtmlPatched": False}
assert patch_web_frontend_fence_line_numbers(wf_dir) == {"webFrontendPatched": True}
assert patch_web_frontend_fence_line_numbers(wf_dir) == {"webFrontendPatched": False}
assert patch_web_frontend_animated_rows_motion(wf_dir) == {"webFrontendPatched": True}
assert patch_web_frontend_animated_rows_motion(wf_dir) == {"webFrontendPatched": False}
assert patch_primitives_fence_line_numbers(prim_dir) == {"indexJsPatched": True}
assert patch_primitives_fence_line_numbers(prim_dir) == {"indexJsPatched": False}
assert patch_primitives_animated_rows_motion(prim_dir) == {"indexJsPatched": True}
assert patch_primitives_animated_rows_motion(prim_dir) == {"indexJsPatched": False}

print(json.dumps({
    "tmpDir": str(out),
    "clientBundle": str(client_bundle),
    "reactUmd": str(paths["react"] / "umd" / "react.development.js"),
    "reactDomUmd": str(paths["react-dom"] / "umd" / "react-dom.development.js"),
    "webFrontendDir": str(wf_dir),
    "primitivesDir": str(prim_dir),
    "attachmentDir": str(paths["attachment"]),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Real React 18 + Chromium + upstream v0.2.2-rc.5 E2E regressions (I10)', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('verifies B1, B2, B3, I1-I9 inside real Chromium with React 18.3.1 and real patched upstream bundles', async () => {
    const fixture = prepareTempFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null
    let staticServer = null

    try {
      const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.clientBundle, 'utf8'),
      ])
      const [attFileCardCss, attMsgImgCss, attDropCss] = await Promise.all([
        readFile(join(fixture.attachmentDir, 'src', 'FileCard.module.css'), 'utf8'),
        readFile(join(fixture.attachmentDir, 'src', 'MessageImage.module.css'), 'utf8'),
        readFile(join(fixture.attachmentDir, 'src', 'DropOverlay.module.css'), 'utf8'),
      ])
      const wfDist = join(fixture.webFrontendDir, 'dist')
      const wfAssets = await readdir(join(wfDist, 'assets'))
      const wfCssFile = wfAssets.find((f) => f.startsWith('index-') && f.endsWith('.css'))
      assert.ok(wfCssFile, 'expected real upstream index-*.css')

      // Lightweight local HTTP server for serving patched Boot HTML & harness pages
      staticServer = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
          return
        }
        if (url.pathname === '/api/dsh-sora/offline-skins/background/current') {
          // Minimal valid 1x1 transparent PNG so <img class="dsh-os-bg-thumb"> loads cleanly in Chromium
          const png1x1 = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
            'base64',
          )
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(png1x1)
          return
        }
        if (url.pathname === '/boot/index.html') {
          const html = await readFile(join(wfDist, 'index.html'), 'utf8')
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(html)
          return
        }
        if (url.pathname.startsWith('/boot/assets/')) {
          const fileName = url.pathname.slice('/boot/assets/'.length)
          const full = join(wfDist, 'assets', fileName)
          if (existsSync(full)) {
            const buf = await readFile(full)
            const contentType = fileName.endsWith('.js')
              ? 'application/javascript; charset=utf-8'
              : fileName.endsWith('.css')
                ? 'text/css; charset=utf-8'
                : 'application/octet-stream'
            res.writeHead(200, { 'content-type': contentType })
            res.end(buf)
            return
          }
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => staticServer.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${staticServer.address().port}`

      browser = await chromium.launch({ headless: true })

      // ────────────────────────────────────────────────────────────────────────
      // Part A: Real React 18 mount tests (B1, I1, I2, I3, I4, I5, I6)
      // ────────────────────────────────────────────────────────────────────────
      {
        const context = await browser.newContext()
        const page = await context.newPage()
        await page.goto(`${baseUrl}/harness.html`)
        await page.addScriptTag({ content: reactCode })
        await page.addScriptTag({ content: reactDomCode })

        const resA = await page.evaluate(async (bundleSrc) => {
          // Spy on window/document event listeners for zero-leak verification (I6)
          const activeListeners = { win: 0, doc: 0 }
          const winAdd = window.addEventListener.bind(window)
          const winRem = window.removeEventListener.bind(window)
          const docAdd = document.addEventListener.bind(document)
          const docRem = document.removeEventListener.bind(document)
          const trackedTypes = new Set(['pointerup', 'pointercancel', 'blur', 'keydown', 'visibilitychange'])
          window.addEventListener = (t, fn, opts) => {
            if (trackedTypes.has(t)) activeListeners.win += 1
            return winAdd(t, fn, opts)
          }
          window.removeEventListener = (t, fn, opts) => {
            if (trackedTypes.has(t)) activeListeners.win -= 1
            return winRem(t, fn, opts)
          }
          document.addEventListener = (t, fn, opts) => {
            if (trackedTypes.has(t)) activeListeners.doc += 1
            return docAdd(t, fn, opts)
          }
          document.removeEventListener = (t, fn, opts) => {
            if (trackedTypes.has(t)) activeListeners.doc -= 1
            return docRem(t, fn, opts)
          }

          // Spy on React.memo child renders to verify I5 isolation during rapid dragging
          const memoRenderCounts = {}
          const origMemo = window.React.memo
          window.React.memo = (comp) => {
            const name = comp.name || 'anon'
            memoRenderCounts[name] = 0
            const wrapped = function (...args) {
              memoRenderCounts[name] += 1
              return comp.apply(this, args)
            }
            return origMemo(wrapped)
          }

          // Load compiled DSH classic client bundle
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          // Controlled Host mock
          let hostMode = 'ok' // 'ok' | '403' | '500' | 'offline'
          let hostState = {
            version: 2,
            activeThemeId: 'dark-default',
            customPalette: null,
            background: null,
            motion: 'standard',
          }
          const putHistory = []
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              return new Response(
                JSON.stringify({ localThemes: [], skippedFiles: [], truncated: false }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              putHistory.push({ mode: hostMode, body })
              if (hostMode === 'offline') throw new TypeError('NetworkError')
              if (hostMode === '403') return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
              if (hostMode === '500') return new Response(JSON.stringify({ error: 'Boom' }), { status: 500 })
              hostState = {
                ...hostState,
                ...(body.activeThemeId !== undefined ? { activeThemeId: body.activeThemeId } : {}),
                ...(body.customPalette !== undefined ? { customPalette: body.customPalette } : {}),
                ...(body.motion !== undefined ? { motion: body.motion } : {}),
              }
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_name, fn) {
                fn()
              },
              register(spec, comp) {
                registered.push({ spec, comp })
              },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })

          const AppearanceSection = registered.find(
            (r) => r.spec.name === 'settings.section' && r.spec.id === 'dsh-sora-offline-skins',
          ).comp

          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          const flush = async (ms = 30) => new Promise((r) => setTimeout(r, ms))
          root.render(window.React.createElement(AppearanceSection))
          await flush(60)

          const setNativeValue = (el, val) => {
            const proto = Object.getPrototypeOf(el)
            const desc = Object.getOwnPropertyDescriptor(proto, 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          // I1: Unmodified flagship starts with Save disabled
          const saveBtn = () => document.querySelector('[data-save-palette="true"]')
          const initialSaveDisabled = saveBtn().disabled

          // I5: Focus color picker & drag 20 times -> focus never lost, same DOM node, sibling memo renders = 0 after first dirty flip
          const picker = document.querySelector('[data-color-picker="accent"]')
          picker.focus()
          const focusedBefore = document.activeElement === picker
          setNativeValue(picker, '#88a8ff') // triggers first dirty flip
          await flush(20)
          const baselineSiblingRenders = {
            FlagshipCards: memoRenderCounts.FlagshipCards,
            ClassicPresetsCollapsible: memoRenderCounts.ClassicPresetsCollapsible,
            BackgroundImageCard: memoRenderCounts.BackgroundImageCard,
            LocalThemesSection: memoRenderCounts.LocalThemesSection,
          }
          for (let i = 0; i < 20; i += 1) {
            const hex = `#${(0x70 + i).toString(16).padStart(2, '0')}a8ff`
            setNativeValue(picker, hex)
          }
          await flush(30)
          const pickerNodePreserved = document.querySelector('[data-color-picker="accent"]') === picker
          const focusPreserved = document.activeElement === picker
          const siblingDelta = {
            FlagshipCards: memoRenderCounts.FlagshipCards - baselineSiblingRenders.FlagshipCards,
            ClassicPresetsCollapsible:
              memoRenderCounts.ClassicPresetsCollapsible - baselineSiblingRenders.ClassicPresetsCollapsible,
            BackgroundImageCard: memoRenderCounts.BackgroundImageCard - baselineSiblingRenders.BackgroundImageCard,
            LocalThemesSection: memoRenderCounts.LocalThemesSection - baselineSiblingRenders.LocalThemesSection,
          }

          // B1: Set unreadable white-on-dark fg === bg -> Save button MUST disable
          const fgHex = document.querySelector('[data-hex-input="fg"]')
          setNativeValue(fgHex, '#161618')
          await flush(20)
          const unreadableSaveDisabled = saveBtn().disabled

          // Restore valid fg, then test I4 invalid hex -> red border & Save disabled
          setNativeValue(fgHex, '#ececee')
          await flush(15)
          const bgHex = document.querySelector('[data-hex-input="bg"]')
          setNativeValue(bgHex, '#zzzzzz')
          await flush(20)
          const invalidHexMarked = bgHex.getAttribute('data-invalid') === 'true'
          const invalidHexSaveDisabled = saveBtn().disabled

          // Restore valid bg, test I4 HTTP 403 & 500 & offline never say "saved", keep draft retryable
          setNativeValue(bgHex, '#141820')
          await flush(20)
          const validCustomSaveEnabled = saveBtn().disabled === false

          hostMode = '403'
          saveBtn().click()
          await flush(30)
          const statusAfter403 = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableAfter403 = saveBtn().disabled === false

          hostMode = '500'
          saveBtn().click()
          await flush(30)
          const statusAfter500 = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableAfter500 = saveBtn().disabled === false

          hostMode = 'offline'
          saveBtn().click()
          await flush(30)
          const statusAfterOffline = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableAfterOffline = saveBtn().disabled === false

          hostMode = 'ok'
          saveBtn().click()
          await flush(30)
          const statusAfterOk = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const savedCustomHostId = hostState.activeThemeId

          // I1: Import flagship light-default into draft and Save -> preserves activeThemeId='light-default' & hand-tuned tokens
          const importSelect = document.querySelector('.dsh-os-select')
          setNativeValue(importSelect, 'light-default')
          await flush(20)
          saveBtn().click()
          await flush(30)
          const savedFlagshipHostId = hostState.activeThemeId
          const flagshipCssText = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''

          // I3: Queue a live preview rAF, immediately click dark-default preset, then fire stale queued rAF
          const queuedRafs = []
          const origRaf = window.requestAnimationFrame
          const origCancelRaf = window.cancelAnimationFrame
          let rafIdSeq = 0
          window.requestAnimationFrame = (cb) => {
            const id = ++rafIdSeq
            queuedRafs.push({ id, cb, cancelled: false })
            return id
          }
          window.cancelAnimationFrame = (id) => {
            const item = queuedRafs.find((x) => x.id === id)
            if (item) item.cancelled = true
          }
          setNativeValue(document.querySelector('[data-color-picker="accent"]'), '#c0392f')
          await flush(15)
          const queuedBeforeSwitch = queuedRafs.length
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await flush(30)
          // Force-invoke any queued rAF callback (even ignoring cancelled flag) to verify sequence guard too
          for (const item of queuedRafs) item.cb(performance.now())
          const themeAfterStaleRaf = document.documentElement.getAttribute('data-dsh-theme')
          const cssAfterStaleRaf = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''
          window.requestAnimationFrame = origRaf
          window.cancelAnimationFrame = origCancelRaf

          // I6: Hold-to-peek zero listener leaks across Escape / blur / visibilitychange / pointercancel / lostpointercapture / unmount
          const peekBtn = document.querySelector('[data-peek-hold="true"]')
          const peekResults = {}
          const triggerDown = () => {
            peekBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7 }))
          }

          triggerDown()
          peekResults.activeOnDown = document.documentElement.getAttribute('data-dsh-peek-shell')
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
          peekResults.afterEscape = [document.documentElement.getAttribute('data-dsh-peek-shell'), activeListeners.win, activeListeners.doc]

          triggerDown()
          window.dispatchEvent(new Event('blur'))
          peekResults.afterBlur = [document.documentElement.getAttribute('data-dsh-peek-shell'), activeListeners.win, activeListeners.doc]

          triggerDown()
          document.dispatchEvent(new Event('visibilitychange'))
          peekResults.afterVisibility = [document.documentElement.getAttribute('data-dsh-peek-shell'), activeListeners.win, activeListeners.doc]

          triggerDown()
          window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 7 }))
          peekResults.afterCancel = [document.documentElement.getAttribute('data-dsh-peek-shell'), activeListeners.win, activeListeners.doc]

          triggerDown()
          peekBtn.dispatchEvent(new Event('lostpointercapture'))
          peekResults.afterLostCapture = [document.documentElement.getAttribute('data-dsh-peek-shell'), activeListeners.win, activeListeners.doc]

          // Keep root mounted so Playwright can run a real page.mouse Pointer Capture drag test next
          window.__PART_A_STATE__ = { root, activeListeners, setNativeValue, flush, triggerDown }

          return {
            initialSaveDisabled,
            focusedBefore,
            pickerNodePreserved,
            focusPreserved,
            siblingDelta,
            unreadableSaveDisabled,
            invalidHexMarked,
            invalidHexSaveDisabled,
            validCustomSaveEnabled,
            statusAfter403,
            retryableAfter403,
            statusAfter500,
            retryableAfter500,
            statusAfterOffline,
            retryableAfterOffline,
            statusAfterOk,
            savedCustomHostId,
            savedFlagshipHostId,
            flagshipHasPaperBg: flagshipCssText.includes('--bg: #fbfbf9;') && flagshipCssText.includes('--line: #e6e4df;'),
            queuedBeforeSwitch,
            themeAfterStaleRaf,
            staleRafKeptGraphite: cssAfterStaleRaf.includes('--bg: #161618;') && cssAfterStaleRaf.includes('--accent: #8aa6ff;'),
            peekResults,
          }
        }, clientBundleCode)

        // R2-I5: Real Playwright page.mouse drag outside button verifies true browser Pointer Capture
        const peekLoc = page.locator('[data-peek-hold="true"]')
        await peekLoc.scrollIntoViewIfNeeded()
        const peekBox = await peekLoc.boundingBox()
        assert.ok(peekBox && peekBox.width > 0 && peekBox.height > 0, 'peek button must have visible layout box')
        await page.mouse.move(peekBox.x + peekBox.width / 2, peekBox.y + peekBox.height / 2)
        await page.mouse.down()
        const peekDuringMouseDown = await page.evaluate(() => document.documentElement.getAttribute('data-dsh-peek-shell'))
        assert.equal(peekDuringMouseDown, 'true', 'real mouse down on peek button activates peek mode')
        await page.mouse.move(peekBox.x + peekBox.width + 180, peekBox.y + peekBox.height + 120)
        const peekDuringOutsideDrag = await page.evaluate(() => document.documentElement.getAttribute('data-dsh-peek-shell'))
        assert.equal(peekDuringOutsideDrag, 'true', 'dragging mouse outside peek button keeps peek active via Pointer Capture')
        await page.mouse.up()
        const afterRealMouseUp = await page.evaluate(() => [
          document.documentElement.getAttribute('data-dsh-peek-shell'),
          window.__PART_A_STATE__.activeListeners.win,
          window.__PART_A_STATE__.activeListeners.doc,
        ])
        assert.deepEqual(
          afterRealMouseUp,
          [null, 0, 0],
          'real mouse up outside button releases peek mode with 0 leaked listeners',
        )

        // Hold peek + make dirty draft + unmount -> clears peek, 0 listeners, reverts DOM + shows toast
        const afterUnmount = await page.evaluate(async () => {
          const { root, activeListeners, setNativeValue, flush, triggerDown } = window.__PART_A_STATE__
          setNativeValue(document.querySelector('[data-color-picker="accent"]'), '#30a46c')
          await flush(20)
          triggerDown()
          root.unmount()
          await flush(20)
          return [
            document.documentElement.getAttribute('data-dsh-peek-shell'),
            activeListeners.win,
            activeListeners.doc,
            document.documentElement.getAttribute('data-dsh-theme'),
            Boolean(document.querySelector('[role="status"]')),
          ]
        })
        resA.peekResults.afterUnmount = afterUnmount

        assert.equal(resA.initialSaveDisabled, true, 'I1: unmodified flagship Save button must be disabled')
        assert.equal(resA.focusedBefore, true)
        assert.equal(resA.pickerNodePreserved, true, 'I5: color picker DOM node must never be recreated while dragging')
        assert.equal(resA.focusPreserved, true, 'I5: color picker must never lose focus while dragging')
        assert.deepEqual(
          resA.siblingDelta,
          { FlagshipCards: 0, ClassicPresetsCollapsible: 0, BackgroundImageCard: 0, LocalThemesSection: 0 },
          'I5: 20 rapid color drags must trigger 0 sibling memo re-renders',
        )
        assert.equal(resA.unreadableSaveDisabled, true, 'B1: unreadable contrast must disable Save in real React UI')
        assert.equal(resA.invalidHexMarked, true, 'I4: invalid hex must set data-invalid="true"')
        assert.equal(resA.invalidHexSaveDisabled, true, 'I4: invalid hex must disable Save')
        assert.equal(resA.validCustomSaveEnabled, true)
        assert.equal(resA.statusAfter403, 'error', 'I4: 403 must show error, never saved')
        assert.equal(resA.retryableAfter403, true, 'I4: 403 must preserve retryable draft')
        assert.equal(resA.statusAfter500, 'error', 'I4: 500 must show error, never saved')
        assert.equal(resA.retryableAfter500, true)
        assert.equal(resA.statusAfterOffline, 'local-only', 'I4: offline failure must show local-only, never saved')
        assert.equal(resA.retryableAfterOffline, true)
        assert.equal(resA.statusAfterOk, 'saved', 'I4: 200 OK with valid JSON shows saved')
        assert.equal(resA.savedCustomHostId, 'custom')
        assert.equal(resA.savedFlagshipHostId, 'light-default', 'I1: saving flagship palette must preserve flagship ID')
        assert.equal(resA.flagshipHasPaperBg, true, 'I1: flagship save must preserve hand-tuned tokens')
        assert.ok(resA.queuedBeforeSwitch >= 1)
        assert.equal(resA.themeAfterStaleRaf, 'dark-default', 'I3: stale preview rAF must not overwrite preset switch')
        assert.equal(resA.staleRafKeptGraphite, true, 'I3: stale preview rAF must not overwrite flagship tokens')
        assert.equal(resA.peekResults.activeOnDown, 'true')
        assert.deepEqual(resA.peekResults.afterEscape, [null, 0, 0], 'I6: Escape clears peek with 0 leaked listeners')
        assert.deepEqual(resA.peekResults.afterBlur, [null, 0, 0], 'I6: blur clears peek with 0 leaked listeners')
        assert.deepEqual(resA.peekResults.afterVisibility, [null, 0, 0], 'I6: visibilitychange clears peek with 0 leaked listeners')
        assert.deepEqual(resA.peekResults.afterCancel, [null, 0, 0], 'I6: pointercancel clears peek with 0 leaked listeners')
        assert.deepEqual(resA.peekResults.afterLostCapture, [null, 0, 0], 'I6: lostpointercapture clears peek with 0 leaked listeners')
        assert.deepEqual(
          resA.peekResults.afterUnmount,
          [null, 0, 0, 'dark-default', true],
          'I6: unmount clears peek, leaks 0 listeners, reverts unsaved draft, and shows toast',
        )
        await context.close()
      }

      // ────────────────────────────────────────────────────────────────────────
      // Part B: Real React 18 I2 (local-my + quick accent) + B2 (delayed GET + rapid motion toggle)
      // ────────────────────────────────────────────────────────────────────────
      {
        const context = await browser.newContext()
        const page = await context.newPage()
        await page.goto(`${baseUrl}/harness.html`)
        await page.addScriptTag({ content: reactCode })
        await page.addScriptTag({ content: reactDomCode })

        const resB = await page.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          let hostState = {
            version: 2,
            activeThemeId: 'local-my',
            customPalette: null,
            background: {
              fileName: 'custom-bg-1122334455667788.png',
              mimeType: 'image/png',
              revision: '1122334455667788',
              opacity: 0.45,
              blurPx: 0,
              surfaceOpacity: 0.88,
            },
            motion: 'standard',
          }
          const localMy = {
            id: 'local-my',
            name: 'Local Ocean',
            fileName: 'ocean.json',
            appearance: 'dark',
            bg: '#102028',
            bgElevated: '#0a161c',
            fg: '#e6f3f8',
            accent: '#4ecdc4',
          }

          let releaseFirstGet = null
          let firstGetHeld = false
          const statePuts = []
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              return new Response(
                JSON.stringify({ localThemes: [localMy], skippedFiles: [], truncated: false }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            }
            if (u.includes('/background/current')) {
              return new Response(null, { status: 200 })
            }
            if (u.endsWith('/state') && method === 'GET') {
              if (!firstGetHeld) {
                firstGetHeld = true
                const staleSnapshot = JSON.stringify(hostState)
                await new Promise((resolve) => {
                  releaseFirstGet = resolve
                })
                return new Response(staleSnapshot, {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              }
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              statePuts.push(body)
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              if (body.motion !== undefined) hostState.motion = body.motion
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_name, fn) {
                fn()
              },
              register(spec, comp) {
                registered.push({ spec, comp })
              },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })

          const MotionRow = registered.find((r) => r.spec.id === 'dsh-sora-interface-motion').comp
          const AppearanceSection = registered.find(
            (r) => r.spec.name === 'settings.section' && r.spec.id === 'dsh-sora-offline-skins',
          ).comp

          const flush = async (ms = 30) => new Promise((r) => setTimeout(r, ms))
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(
            window.React.createElement(
              'div',
              null,
              window.React.createElement(MotionRow),
              window.React.createElement(AppearanceSection),
            ),
          )
          await flush(40)

          // While startup GET is still parked, toggle motion rapidly: off -> standard -> off
          const stdBtn = document.querySelector('[data-motion-option="standard"]')
          const offBtn = document.querySelector('[data-motion-option="off"]')
          offBtn.click()
          stdBtn.click()
          offBtn.click()
          await flush(50)

          const hostAfterMotion = structuredClone(hostState)

          // Release delayed stale GET (carried motion: 'standard')
          releaseFirstGet()
          await flush(60)

          const motionAfterDelayedGet = document.documentElement.dataset.motion
          const storedMotionAfterDelayedGet = localStorage.getItem('dsh-sora:motion-pref:v1')
          // I2: Editor hex input must now reflect local-my's #102028 after catalog+state reconcile
          const editorBgAfterReconcile = document.querySelector('[data-hex-input="bg"]').value

          // Click quick accent on local-my -> preserves local-my bg/bgElevated/fg, only changes accent, NEVER reverts motion!
          document.querySelector('[data-quick-accent="amber"]').click()
          await flush(50)

          const hostAfterQuickAccent = structuredClone(hostState)
          const quickAccentPut = statePuts.at(-1)
          root.unmount()
          return {
            motionPuts: statePuts.slice(0, 3),
            hostAfterMotion,
            hostAfterQuickAccent,
            quickAccentPut,
            motionAfterDelayedGet,
            storedMotionAfterDelayedGet,
            editorBgAfterReconcile,
            quickAccentPalette: hostState.customPalette,
            legacyOpacityPreserved: hostState.background.opacity,
          }
        }, clientBundleCode)

        assert.deepEqual(
          resB.motionPuts,
          [{ motion: 'off' }, { motion: 'standard' }, { motion: 'off' }],
          'B2: motion toggles must send incremental { motion } only',
        )
        assert.equal(resB.hostAfterMotion.activeThemeId, 'local-my', 'B2: motion toggle must not overwrite Host local-my')
        assert.equal(resB.hostAfterMotion.motion, 'off')
        assert.equal(resB.motionAfterDelayedGet, 'off', 'B2: delayed startup GET must not revert data-motion')
        assert.equal(resB.storedMotionAfterDelayedGet, 'off', 'B2: delayed startup GET must not revert localStorage motion')
        assert.equal(resB.editorBgAfterReconcile, '#102028', 'I2: editor must sync to local-my base after catalog+state load')
        assert.equal(resB.quickAccentPalette.bg, '#102028', 'I2: quick accent on local-my must keep local bg')
        assert.equal(resB.quickAccentPalette.bgElevated, '#0a161c', 'I2: quick accent on local-my must keep local bgElevated')
        assert.equal(resB.quickAccentPalette.fg, '#e6f3f8', 'I2: quick accent on local-my must keep local fg')
        assert.notEqual(resB.quickAccentPalette.accent, '#4ecdc4', 'I2: quick accent must update accent')
        assert.equal(resB.quickAccentPut.motion, undefined, 'B2 / R2-I5: quick accent PUT must omit motion field')
        assert.equal(
          resB.hostAfterQuickAccent.motion,
          'off',
          'B2 / R2-I5: clicking quick accent MUST keep Host motion === "off" (no false green)',
        )
        assert.equal(resB.legacyOpacityPreserved, 0.45, 'I9: legacy 0.45 opacity must stay intact across motion & accent writes')
        await context.close()
      }

      // ────────────────────────────────────────────────────────────────────────
      // Part C: Real Chromium computed-style & patched Boot HTML / WAAPI checks (B3, I7, I8, I9)
      // ────────────────────────────────────────────────────────────────────────
      {
        // B3.1 + B3.2 + FenceCodeBlock: Load REAL patched dsh-web-frontend/dist/index.html +
        // REAL patched dist/assets/index-*.js in Chromium with localStorage motion=off!
        const bootCtx = await browser.newContext()
        await bootCtx.addInitScript(() => {
          localStorage.setItem('dsh-sora:motion-pref:v1', 'off')
          window.__ModuleLoader__ = {
            create(opts) {
              window.__REAL_STATIC_MODULES__ = opts.staticModules
              // Keep the real Boot page mounted in "Loading plugins…" state while we inspect it
              return {
                manifest: { plugins: [{ id: 'demo', immediately: true }] },
                prefetch: () => new Promise(() => {}),
              }
            },
          }
        })
        const bootPage = await bootCtx.newPage()
        await bootPage.goto(`${baseUrl}/boot/index.html`)
        await bootPage.waitForFunction(() => Boolean(window.__REAL_STATIC_MODULES__), null, { timeout: 10000 })

        const realRuntimeCheck = await bootPage.evaluate(async () => {
          // 1. B3.1: Real Boot DOM created by upstream dsh-web-frontend BEFORE any plugin runs
          const motionAtBoot = document.documentElement.dataset.motion
          const realSpinner = document.querySelector('[data-dsh-boot-spinner]')
          const spinnerAnimName = realSpinner ? getComputedStyle(realSpinner).animationName : 'missing'

          // 2. B3.2: Mount REAL patched AnimatedRows from dsh-web-frontend's runtime bundle
          const mods = window.__REAL_STATIC_MODULES__
          const React = mods.react
          const ReactDOMClient = mods['react-dom/client']
          const Primitives = mods['@deepseek-ai/dsh-client-ui-primitives']

          let animateCalls = 0
          const origAnimate = Element.prototype.animate
          Element.prototype.animate = function (...args) {
            animateCalls += 1
            return origAnimate.apply(this, args)
          }

          const mount = document.createElement('div')
          mount.style.position = 'fixed'
          mount.style.top = '0'
          mount.style.left = '0'
          mount.style.zIndex = '9999'
          mount.style.width = '300px'
          mount.style.height = '200px'
          document.body.appendChild(mount)
          const root = ReactDOMClient.createRoot(mount)
          const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

          const renderList = (keys) => {
            root.render(
              React.createElement(
                Primitives.AnimatedRows,
                { rowKeys: keys, resetKey: 'k1', ready: true, label: 'rows' },
                keys.map((k) =>
                  React.createElement(
                    'div',
                    { key: k, 'data-row-key': k, style: { height: '24px', width: '200px' } },
                    k,
                  ),
                ),
              ),
            )
          }

          renderList(['a', 'b', 'c'])
          await flush(40)
          // Arm AnimatedRows with a real pointerdown inside the list
          const listDiv = mount.querySelector('[aria-label="rows"]')
          listDiv.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          await flush(20)

          // Reorder & remove a row while data-motion="off" -> WAAPI animate() MUST be called 0 times!
          animateCalls = 0
          renderList(['c', 'a', 'd'])
          await flush(50)
          const animateCallsWhenOff = animateCalls

          // Switch to standard motion -> reordering & removing a row MUST start live WAAPI animations (> 0)
          document.documentElement.removeAttribute('data-motion')
          animateCalls = 0
          renderList(['d', 'a', 'e'])
          await flush(15)
          const animateCallsWhenStandard = animateCalls
          const runningBeforeMotionOff = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length

          // B3 (Round 2): Flipping data-motion="off" while WAAPI animations are ALREADY RUNNING
          // must immediately cancel every running animation & clear the exit overlay (0 running after 2 frames)!
          document.documentElement.dataset.motion = 'off'
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const runningAfterMotionOffViaAttr = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length
          const overlayChildrenAfterAttrOff = mount.querySelector('[aria-hidden="true"]')?.children.length ?? -1

          // Also verify stopping in-flight WAAPI animations via dsh-sora:motion-pref event
          document.documentElement.removeAttribute('data-motion')
          renderList(['e', 'd', 'f'])
          await flush(15)
          const runningBeforeEventOff = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length
          document.documentElement.dataset.motion = 'off'
          window.dispatchEvent(new CustomEvent('dsh-sora:motion-pref', { detail: { mode: 'off' } }))
          const runningImmediatelyAfterEventOff = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length
          const overlayChildrenAfterEventOff = mount.querySelector('[aria-hidden="true"]')?.children.length ?? -1

          // 3. Real patched FenceCodeBlock from dsh-web-frontend bundle: >=40px line numbers + clean pre.textContent
          const codeMount = document.createElement('div')
          document.body.appendChild(codeMount)
          const codeRoot = ReactDOMClient.createRoot(codeMount)
          const labels = {
            copyLabel: 'Copy',
            copiedLabel: 'Copied',
            toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap', unwrapLabel: 'Unwrap' },
          }
          codeRoot.render(
            React.createElement(
              'div',
              null,
              React.createElement(Primitives.FenceCodeBlock, {
                lang: 'ts',
                code: 'const x = 1;\nconst y = 2;',
                streaming: false,
                labels,
                diff: false,
              }),
              React.createElement(Primitives.FenceCodeBlock, {
                lang: 'diff',
                code: '-old\n+new',
                streaming: false,
                labels,
              }),
            ),
          )
          await flush(50)
          const blocks = codeMount.querySelectorAll('.md-code-block')
          const tsBlock = blocks[0]
          const diffBlock = blocks[1]
          const fenceCheck = {
            blockCount: blocks.length,
            tsHasLineNumbers: tsBlock?.hasAttribute('data-line-numbers') ?? false,
            tsWidthVar: tsBlock?.style.getPropertyValue('--dsl-code-block-line-number-width') ?? '',
            tsPreText: tsBlock?.querySelector('pre')?.textContent ?? '',
            diffHasLineNumbers: diffBlock?.hasAttribute('data-line-numbers') ?? false,
          }

          root.unmount()
          codeRoot.unmount()
          Element.prototype.animate = origAnimate
          return {
            motionAtBoot,
            hasRealSpinner: Boolean(realSpinner),
            spinnerAnimName,
            animateCallsWhenOff,
            animateCallsWhenStandard,
            runningBeforeMotionOff,
            runningAfterMotionOffViaAttr,
            overlayChildrenAfterAttrOff,
            runningBeforeEventOff,
            runningImmediatelyAfterEventOff,
            overlayChildrenAfterEventOff,
            fenceCheck,
          }
        })

        assert.equal(realRuntimeCheck.motionAtBoot, 'off', 'B3.1: Boot HTML sets dataset.motion="off" synchronously')
        assert.equal(realRuntimeCheck.hasRealSpinner, true, 'B3.1: real upstream Boot page created [data-dsh-boot-spinner]')
        assert.equal(realRuntimeCheck.spinnerAnimName, 'none', 'B3.1: real upstream Boot spinner animationName is none on frame 0')
        assert.equal(
          realRuntimeCheck.animateCallsWhenOff,
          0,
          'B3.2: real patched AnimatedRows must make 0 element.animate() calls when data-motion="off"',
        )
        assert.ok(
          realRuntimeCheck.animateCallsWhenStandard > 0,
          `B3.2: real AnimatedRows should animate normally when motion is standard (got ${realRuntimeCheck.animateCallsWhenStandard})`,
        )
        assert.ok(
          realRuntimeCheck.runningBeforeMotionOff >= 1,
          `B3 (Round 2): expected >=1 live running WAAPI animation in standard mode (got ${realRuntimeCheck.runningBeforeMotionOff})`,
        )
        assert.equal(
          realRuntimeCheck.runningAfterMotionOffViaAttr,
          0,
          'B3 (Round 2): flipping data-motion="off" must cancel all in-flight AnimatedRows WAAPI animations (0 running)',
        )
        assert.equal(
          realRuntimeCheck.overlayChildrenAfterAttrOff,
          0,
          'B3 (Round 2): flipping data-motion="off" must clear exit overlay clones',
        )
        assert.ok(realRuntimeCheck.runningBeforeEventOff >= 1)
        assert.equal(
          realRuntimeCheck.runningImmediatelyAfterEventOff,
          0,
          'B3 (Round 2): dsh-sora:motion-pref off event must synchronously stop all in-flight WAAPI animations',
        )
        assert.equal(realRuntimeCheck.overlayChildrenAfterEventOff, 0)
        assert.equal(realRuntimeCheck.fenceCheck.blockCount, 2)
        assert.equal(realRuntimeCheck.fenceCheck.tsHasLineNumbers, true, 'FenceCodeBlock enables data-line-numbers for non-diff code')
        assert.equal(realRuntimeCheck.fenceCheck.tsWidthVar, 'max(40px,2ch)')
        assert.equal(
          realRuntimeCheck.fenceCheck.tsPreText,
          'const x = 1;\nconst y = 2;',
          'FenceCodeBlock copied plain code text must NOT be polluted by line numbers',
        )
        assert.equal(realRuntimeCheck.fenceCheck.diffHasLineNumbers, false, 'diff fences must NOT enable line numbers')
        await bootCtx.close()

        // B3.2, B3.3, I7, I8, I9 in real Chromium computed styles
        const cssCtx = await browser.newContext()
        const cssPage = await cssCtx.newPage()
        await cssPage.goto(`${baseUrl}/harness.html`)

        const darkTokens = getBuiltinThemeById('dark-default').tokens
        const darkThemeCss = renderPaletteVariablesCss('dark-default', darkTokens)

        // Rewrite CSS module class names to simulate real hashed production classes (e.g. .xAb12_spinner, .zQ9k_mask)
        const hashedAttCss = [
          attFileCardCss.replace(/\.spinner\b/g, '.gSkjMW_spinner').replace(/file-card-spin/g, 'gSkjMW_file-card-spin'),
          attMsgImgCss.replace(/\.spinner\b/g, '.mImg99_spinner').replace(/spinner-rotate/g, 'mImg99_spinner-rotate'),
          attDropCss.replace(/\.mask\b/g, '.dRop77_mask').replace(/fade-in/g, 'dRop77_fade-in'),
        ].join('\n')

        const computed = await cssPage.evaluate(
          ({ shellCss, themeCss, bgOverrideCss, attCss }) => {
            const addStyle = (id, text) => {
              const s = document.createElement('style')
              s.id = id
              s.textContent = text
              document.head.appendChild(s)
            }
            addStyle('upstream-attachment', attCss)
            addStyle('dsh-sora-minimal-shell-css', shellCss)
            addStyle('dsh-sora-offline-theme-css', themeCss)
            addStyle('dsh-sora-custom-bg-override-css', bgOverrideCss)

            document.documentElement.setAttribute('data-platform', 'darwin')
            document.documentElement.setAttribute('data-dsh-theme', 'dark-default')
            document.body.setAttribute('data-ds-dark-theme', '')

            // I7: Attachment upload spinner, image loading spinner, and drop overlay mask under default VDI guardrails (motion standard)
            const fileSpinner = document.createElement('span')
            fileSpinner.className = 'gSkjMW_spinner'
            const imgSpinner = document.createElement('span')
            imgSpinner.className = 'mImg99_spinner'
            const dropMask = document.createElement('div')
            dropMask.className = 'dRop77_mask'
            dropMask.setAttribute('role', 'status')
            document.body.append(fileSpinner, imgSpinner, dropMask)
            const i7 = {
              fileSpinnerAnim: getComputedStyle(fileSpinner).animationName,
              imgSpinnerAnim: getComputedStyle(imgSpinner).animationName,
              dropMaskAnim: getComputedStyle(dropMask).animationName,
              dropMaskBackdrop: getComputedStyle(dropMask).backdropFilter,
            }

            // I8 + R2-N2: 760px chat scroller vs nested step-process-body & nested embeddedBody
            const conv = document.createElement('div')
            conv.setAttribute('data-conversation-content', '')
            conv.setAttribute('data-conversation-region', 'chat')
            conv.innerHTML = `
              <div class="primary-scroll" data-conversation-scroll="">
                <div class="chat-scroll-outer">
                  <div data-chat-flow="">
                    <div data-step-process-body="">
                      <div data-step-process-content="" data-chat-flow=""></div>
                    </div>
                    <div class="sub_embeddedBody">
                      <div class="embedded-scroll" data-conversation-scroll="">
                        <div class="embedded-inner">
                          <div data-chat-flow=""></div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            `
            document.body.appendChild(conv)
            const primaryScroll = conv.querySelector('.primary-scroll')
            const outerScroll = conv.querySelector('.chat-scroll-outer')
            const nestedStepBody = conv.querySelector('[data-step-process-body]')
            const embeddedScroll = conv.querySelector('.embedded-scroll')
            const embeddedInner = conv.querySelector('.embedded-inner')
            const i8 = {
              primaryGutter: getComputedStyle(primaryScroll).scrollbarGutter,
              outerPaddingLeft: getComputedStyle(outerScroll).paddingLeft,
              outerPaddingRight: getComputedStyle(outerScroll).paddingRight,
              nestedPaddingLeft: getComputedStyle(nestedStepBody).paddingLeft,
              nestedPaddingRight: getComputedStyle(nestedStepBody).paddingRight,
              embeddedGutter: getComputedStyle(embeddedScroll).scrollbarGutter,
              embeddedPaddingLeft: getComputedStyle(embeddedInner).paddingLeft,
              embeddedPaddingRight: getComputedStyle(embeddedInner).paddingRight,
            }

            // B3.3: Peek modal transition in standard vs data-motion="off"
            const modal = document.createElement('div')
            modal.setAttribute('data-shortcut-modal', 'settings')
            document.body.appendChild(modal)
            document.documentElement.setAttribute('data-dsh-peek-shell', 'true')
            const peekStandardTransition = getComputedStyle(modal).transitionDuration
            document.documentElement.setAttribute('data-motion', 'off')
            const peekMotionOffOpacity = getComputedStyle(modal).opacity
            const peekMotionOffTransition = getComputedStyle(modal).transitionDuration
            document.documentElement.removeAttribute('data-dsh-peek-shell')
            document.documentElement.removeAttribute('data-motion')

            // I9: Custom background surface translucency cascade on darwin + dark body (78% vs 98%)
            const baseProbe = document.createElement('div')
            baseProbe.style.backgroundColor = 'var(--dsw-alias-bg-base)'
            const sideProbe = document.createElement('div')
            sideProbe.style.backgroundColor = 'var(--dsw-specific-sidebar-fill)'
            document.body.append(baseProbe, sideProbe)

            const solidBaseBg = getComputedStyle(baseProbe).backgroundColor
            document.documentElement.setAttribute('data-dsh-bg', 'custom')
            document.documentElement.style.setProperty('--dsh-bg-surface-alpha', '0.78')
            const alpha78BaseBg = getComputedStyle(baseProbe).backgroundColor
            const alpha78SideBg = getComputedStyle(sideProbe).backgroundColor
            document.documentElement.style.setProperty('--dsh-bg-surface-alpha', '0.98')
            const alpha98BaseBg = getComputedStyle(baseProbe).backgroundColor
            const alpha98SideBg = getComputedStyle(sideProbe).backgroundColor

            return {
              i7,
              i8,
              b33: { peekStandardTransition, peekMotionOffOpacity, peekMotionOffTransition },
              i9: { solidBaseBg, alpha78BaseBg, alpha78SideBg, alpha98BaseBg, alpha98SideBg },
            }
          },
          {
            shellCss: MINIMAL_SHELL_CSS,
            themeCss: darkThemeCss,
            bgOverrideCss: CUSTOM_BACKGROUND_CSS,
            attCss: hashedAttCss,
          },
        )

        assert.equal(computed.i7.fileSpinnerAnim, 'none', 'I7: attachment upload spinner must be disabled by VDI guardrail')
        assert.equal(computed.i7.imgSpinnerAnim, 'none', 'I7: attachment image spinner must be disabled by VDI guardrail')
        assert.equal(computed.i7.dropMaskAnim, 'none', 'I7: drop overlay mask fade-in must be disabled by VDI guardrail')
        assert.equal(computed.i7.dropMaskBackdrop, 'none', 'I7: drop overlay backdrop-filter must be none')

        assert.equal(computed.i8.primaryGutter, 'stable both-edges', 'I8: primary chat scroller uses stable both-edges gutter')
        assert.equal(computed.i8.outerPaddingLeft, '28px', 'I8: primary chat scroller gets 28px horizontal clearance')
        assert.equal(computed.i8.outerPaddingRight, '28px')
        assert.equal(computed.i8.nestedPaddingLeft, '0px', 'I8: nested [data-step-process-body] must NOT lose 28px left')
        assert.equal(computed.i8.nestedPaddingRight, '0px', 'I8: nested [data-step-process-body] must NOT lose 28px right')
        assert.equal(computed.i8.embeddedGutter, 'auto', 'R2-N2: nested embeddedBody scroller must keep scrollbar-gutter: auto')
        assert.equal(computed.i8.embeddedPaddingLeft, '0px', 'R2-N2: nested embeddedBody scroller must keep padding-left: 0px')
        assert.equal(computed.i8.embeddedPaddingRight, '0px', 'R2-N2: nested embeddedBody scroller must keep padding-right: 0px')

        assert.equal(computed.b33.peekStandardTransition, '0.09s', 'B3.3: standard motion keeps 90ms peek transition')
        assert.equal(computed.b33.peekMotionOffOpacity, '0.06', 'B3.3: motion=off still dims settings modal to 0.06')
        assert.equal(computed.b33.peekMotionOffTransition, '0s', 'B3.3: motion=off disables peek transition completely')

        assert.equal(computed.i9.solidBaseBg, 'rgb(22, 22, 24)')
        assert.notEqual(
          computed.i9.alpha78BaseBg,
          computed.i9.solidBaseBg,
          'I9: custom background 78% surface opacity must not be overridden by solid darwin+dark theme var',
        )
        assert.notEqual(
          computed.i9.alpha78BaseBg,
          computed.i9.alpha98BaseBg,
          'I9: 78% vs 98% surface opacity must produce distinct computed --dsw-alias-bg-base colors',
        )
        assert.notEqual(
          computed.i9.alpha78SideBg,
          computed.i9.alpha98SideBg,
          'I9: 78% vs 98% surface opacity must produce distinct computed --dsw-specific-sidebar-fill colors',
        )

        await cssCtx.close()
      }

      // ────────────────────────────────────────────────────────────────────────
      // Part D: Round-2 Codex Review Regressions in Real React 18 + Chromium
      //   - D1: B1 (quick accent WCAG gate + switching theme preserves legacy customPalette) + R2-I4 (#999999 -> #704000)
      //   - D2: B2 Repro A (cross-section in-flight motion PUT + Appearance mount GET + quick accent)
      //   - D3: B2 Repro B (out-of-order theme PUTs) + Repro C (delayed theme PUT vs motion off) + Repro D (edits during in-flight Save)
      //   - D4: R2-I1 (local-* pending /catalog guard + snapshot cache) + R2-I2 (stale bg rAF after clear) + R2-I3 (invalid hex quick accent + fetch=undefined + offline close/reopen consistency)
      // ────────────────────────────────────────────────────────────────────────
      {
        const ctxD1 = await browser.newContext()
        const pageD1 = await ctxD1.newPage()
        await pageD1.goto(`${baseUrl}/harness.html`)
        await pageD1.addScriptTag({ content: reactCode })
        await pageD1.addScriptTag({ content: reactDomCode })

        const resD1 = await pageD1.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          const legacyUnreadable = {
            appearance: 'light',
            bg: '#ffffff',
            bgElevated: '#ffffff',
            fg: '#ffffff',
            accent: '#777777',
          }
          let hostState = {
            version: 2,
            activeThemeId: 'custom',
            customPalette: structuredClone(legacyUnreadable),
            background: null,
            motion: 'standard',
          }
          const putBodies = []
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              return new Response(JSON.stringify({ localThemes: [], skippedFiles: [], truncated: false }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              putBodies.push(body)
              // Mirror Host src/index.ts semantics: omit customPalette preserves existing on non-custom theme
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              if (body.motion !== undefined) hostState.motion = body.motion
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          root.render(window.React.createElement(AppearanceSection))
          await flush(50)

          // B1 repro 2: Switch to dark-default flagship -> MUST omit customPalette & preserve legacy disk customPalette
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await flush(45)
          const switchPutBody = putBodies.at(-1)
          const legacyAfterFlagshipSwitch = structuredClone(hostState.customPalette)

          // B1 repro 1: Set fg=#161618 (same as dark-default bg) -> quick accent cyan MUST be blocked!
          const putCountBeforeBadQuick = putBodies.length
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#161618')
          await flush(25)
          document.querySelector('[data-quick-accent="cyan"]').click()
          await flush(35)
          const putCountAfterBadQuick = putBodies.length
          const statusAfterBadQuick = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const storedAfterBadQuick = JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')

          // R2-I4: On dark appearance with bg=#999999 & fg=#111111, amber pill title & background must match submitted #704000
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#999999')
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#111111')
          await flush(25)
          const amberBtn = document.querySelector('[data-quick-accent="amber"]')
          const amberTitle = amberBtn.getAttribute('title') ?? ''
          const amberBgColor = getComputedStyle(amberBtn).backgroundColor
          amberBtn.click()
          await flush(45)
          const amberSubmittedAccent = putBodies.at(-1)?.customPalette?.accent ?? null

          root.unmount()
          return {
            switchPutBody,
            legacyAfterFlagshipSwitch,
            legacyUnreadable,
            badQuickSentPut: putCountAfterBadQuick - putCountBeforeBadQuick,
            statusAfterBadQuick,
            storedAfterBadQuick,
            amberTitle,
            amberBgColor,
            amberSubmittedAccent,
          }
        }, clientBundleCode)

        assert.equal(resD1.switchPutBody.activeThemeId, 'dark-default')
        assert.equal(
          resD1.switchPutBody.customPalette,
          undefined,
          'B1 repro 2: switching to dark-default must omit customPalette from PUT body',
        )
        assert.equal(resD1.switchPutBody.motion, undefined, 'B2: theme PUT must omit motion')
        assert.deepEqual(
          resD1.legacyAfterFlagshipSwitch,
          resD1.legacyUnreadable,
          'B1 repro 2: Host disk must retain original legacy customPalette intact',
        )
        assert.equal(resD1.badQuickSentPut, 0, 'B1 repro 1: unreadable draft must block quick accent PUT completely')
        assert.equal(resD1.statusAfterBadQuick, 'error', 'B1 repro 1: blocked quick accent must show contrast error')
        assert.notEqual(
          resD1.storedAfterBadQuick?.customPalette?.fg,
          '#161618',
          'B1 repro 1: blocked quick accent must NOT write unreadable palette into localStorage v2',
        )
        assert.ok(
          resD1.amberTitle.includes('#704000'),
          `R2-I4: amber pill title must reflect live #999999 dark base (#704000), got ${resD1.amberTitle}`,
        )
        assert.equal(resD1.amberBgColor, 'rgb(112, 64, 0)', 'R2-I4: amber pill visual swatch must equal #704000')
        assert.equal(resD1.amberSubmittedAccent, '#704000', 'R2-I4: clicking amber pill must submit exact displayed #704000')
        await ctxD1.close()
      }

      {
        // D2: B2 Repro A (cross-section in-flight motion PUT + Appearance mount GET + quick accent)
        const ctxD2 = await browser.newContext()
        const pageD2 = await ctxD2.newPage()
        await pageD2.goto(`${baseUrl}/harness.html`)
        await pageD2.addScriptTag({ content: reactCode })
        await pageD2.addScriptTag({ content: reactDomCode })

        const resD2 = await pageD2.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          let hostState = {
            version: 2,
            activeThemeId: 'local-my',
            customPalette: null,
            background: null,
            motion: 'standard',
          }
          const localMy = {
            id: 'local-my',
            name: 'Local Ocean',
            fileName: 'ocean.json',
            appearance: 'dark',
            bg: '#102028',
            bgElevated: '#0a161c',
            fg: '#e6f3f8',
            accent: '#4ecdc4',
          }
          let releaseMotionPut = null
          let motionPutParked = false
          const putHistory = []
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              return new Response(JSON.stringify({ localThemes: [localMy], skippedFiles: [], truncated: false }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              putHistory.push(body)
              if (body.motion === 'off' && !motionPutParked) {
                motionPutParked = true
                await new Promise((resolve) => { releaseMotionPut = resolve })
              }
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              if (body.motion !== undefined) hostState.motion = body.motion
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })
          const MotionRow = registered.find((r) => r.spec.id === 'dsh-sora-interface-motion').comp
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
          const waitFor = async (pred, timeoutMs = 2000) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return true
              await new Promise((r) => setTimeout(r, 15))
            }
            return pred()
          }

          // Step 1: Mount General Settings (MotionRow) and wait for startup GET to finish
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(MotionRow))
          await waitFor(() => Boolean(document.querySelector('[data-motion-option="off"]')))

          // Step 2: Click "off" -> motion PUT is parked in flight while Host still has motion: 'standard'
          document.querySelector('[data-motion-option="off"]').click()
          await waitFor(() => motionPutParked)

          // Step 3: Navigate to AppearanceSection while motion PUT is STILL IN FLIGHT!
          // AppearanceSection mounts and issues GET /state returning stale motion: 'standard'
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#102028')

          const domMotionAfterStaleAppearanceGet = document.documentElement.dataset.motion
          const prefMotionAfterStaleAppearanceGet = localStorage.getItem('dsh-sora:motion-pref:v1')
          const v2MotionAfterStaleAppearanceGet = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          ).motion

          // Step 4: Release parked motion PUT -> Host updates to motion: 'off'
          releaseMotionPut()
          await flush(45)
          const domMotionAfterPutDone = document.documentElement.dataset.motion
          const hostMotionAfterPutDone = hostState.motion

          // Step 5: Click quick amber accent -> PUT must omit motion & Host + DOM must remain 'off'!
          document.querySelector('[data-quick-accent="amber"]').click()
          await flush(45)

          root.unmount()
          return {
            motionPutParked,
            domMotionAfterStaleAppearanceGet,
            prefMotionAfterStaleAppearanceGet,
            v2MotionAfterStaleAppearanceGet,
            domMotionAfterPutDone,
            hostMotionAfterPutDone,
            lastPut: putHistory.at(-1),
            finalHostMotion: hostState.motion,
            finalDomMotion: document.documentElement.dataset.motion,
            finalPaletteBg: hostState.customPalette?.bg ?? null,
          }
        }, clientBundleCode)

        assert.equal(resD2.motionPutParked, true)
        assert.equal(resD2.domMotionAfterStaleAppearanceGet, 'off', 'B2-A: Appearance mount GET must NOT revert DOM data-motion')
        assert.equal(resD2.prefMotionAfterStaleAppearanceGet, 'off', 'B2-A: Appearance mount GET must NOT revert motion-pref key')
        assert.equal(resD2.v2MotionAfterStaleAppearanceGet, 'off', 'B2-A: Appearance mount GET must NOT revert v2 cache motion')
        assert.equal(resD2.domMotionAfterPutDone, 'off')
        assert.equal(resD2.hostMotionAfterPutDone, 'off')
        assert.equal(resD2.lastPut.motion, undefined, 'B2-A: quick accent PUT must omit motion')
        assert.equal(resD2.finalHostMotion, 'off', 'B2-A: Host motion must remain off after quick accent')
        assert.equal(resD2.finalDomMotion, 'off', 'B2-A: DOM motion must remain off after quick accent')
        assert.equal(resD2.finalPaletteBg, '#102028', 'B2-A: quick accent preserves local-my bg')
        await ctxD2.close()
      }

      {
        // D3: B2 Repro B (out-of-order theme PUTs) + Repro C (delayed theme PUT vs motion off) + Repro D (edits during in-flight Save)
        const ctxD3 = await browser.newContext()
        const pageD3 = await ctxD3.newPage()
        await pageD3.goto(`${baseUrl}/harness.html`)
        await pageD3.addScriptTag({ content: reactCode })
        await pageD3.addScriptTag({ content: reactDomCode })

        const resD3 = await pageD3.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          let hostState = {
            version: 2,
            activeThemeId: 'dark-default',
            customPalette: null,
            background: null,
            motion: 'standard',
          }
          const pendingPuts = []
          let holdNextThemePut = false
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              return new Response(JSON.stringify({ localThemes: [], skippedFiles: [], truncated: false }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              // Apply mutation on Host immediately, capture response snapshot at this instant, optionally hold response delivery
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              if (body.motion !== undefined) hostState.motion = body.motion
              const respSnapshot = JSON.stringify(hostState)
              if (holdNextThemePut && body.activeThemeId !== undefined) {
                holdNextThemePut = false
                await new Promise((resolve) => { pendingPuts.push(resolve) })
              }
              return new Response(respSnapshot, {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })
          const MotionRow = registered.find((r) => r.spec.id === 'dsh-sora-interface-motion').comp
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
          const waitFor = async (pred, timeoutMs = 2000) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return true
              await new Promise((r) => setTimeout(r, 15))
            }
            return pred()
          }
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(
            window.React.createElement(
              'div',
              null,
              window.React.createElement(MotionRow),
              window.React.createElement(AppearanceSection),
            ),
          )
          await waitFor(() => Boolean(document.querySelector('[data-flagship-card="light-default"]')))

          // Repro B: Click light-default (hold response #1), then click dark-default (resolves immediately), then release #1
          holdNextThemePut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => pendingPuts.length === 1)
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(() => hostState.activeThemeId === 'dark-default')
          await flush(25)
          const releaseReproB = pendingPuts.shift()
          releaseReproB()
          await flush(45)
          const reproB = {
            hostTheme: hostState.activeThemeId,
            domTheme: document.documentElement.getAttribute('data-dsh-theme'),
            editorBg: document.querySelector('[data-hex-input="bg"]').value,
            storedTheme: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').activeThemeId,
          }

          // Repro C: Click light-default (hold response carrying motion:'standard'), then turn motion 'off', then release delayed theme response
          holdNextThemePut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => pendingPuts.length === 1)
          document.querySelector('[data-motion-option="off"]').click()
          await waitFor(() => hostState.motion === 'off')
          const releaseReproC = pendingPuts.shift()
          releaseReproC()
          await flush(45)
          const reproC = {
            domMotion: document.documentElement.dataset.motion,
            prefMotion: localStorage.getItem('dsh-sora:motion-pref:v1'),
            v2Motion: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').motion,
            hostMotion: hostState.motion,
          }

          // Repro D: Switch to dark-default, edit bg to #131314, click Save (hold response), edit bg to #121315, release #131314 response
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#161618')
          const bgInput = document.querySelector('[data-hex-input="bg"]')
          const saveBtn = document.querySelector('[data-save-palette="true"]')
          setNativeValue(bgInput, '#131314')
          await waitFor(() => saveBtn.disabled === false)
          holdNextThemePut = true
          saveBtn.click()
          await waitFor(() => pendingPuts.length === 1)
          setNativeValue(bgInput, '#121315')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#121315')
          const releaseReproD = pendingPuts.shift()
          releaseReproD()
          await flush(45)
          const reproD = {
            editorBgAfterOldResolve: document.querySelector('[data-hex-input="bg"]').value,
            saveDisabledAfterOldResolve: document.querySelector('[data-save-palette="true"]').disabled,
          }

          root.unmount()
          return { reproB, reproC, reproD }
        }, clientBundleCode)

        assert.equal(resD3.reproB.hostTheme, 'dark-default')
        assert.equal(resD3.reproB.domTheme, 'dark-default', 'B2-B: out-of-order light-default response must NOT roll back DOM')
        assert.equal(resD3.reproB.editorBg, '#161618', 'B2-B: out-of-order response must NOT roll back editor')
        assert.equal(resD3.reproB.storedTheme, 'dark-default', 'B2-B: out-of-order response must NOT roll back localStorage')

        assert.equal(resD3.reproC.domMotion, 'off', 'B2-C: delayed theme response must NOT restore motion=standard in DOM')
        assert.equal(resD3.reproC.prefMotion, 'off', 'B2-C: delayed theme response must NOT overwrite motion-pref key')
        assert.equal(resD3.reproC.v2Motion, 'off', 'B2-C: delayed theme response must NOT overwrite v2 cache motion')
        assert.equal(resD3.reproC.hostMotion, 'off')

        assert.equal(
          resD3.reproD.editorBgAfterOldResolve,
          '#121315',
          'B2-D: edits made while Save PUT is in flight must NOT be clobbered when old PUT resolves',
        )
        assert.equal(
          resD3.reproD.saveDisabledAfterOldResolve,
          false,
          'B2-D: Save button must stay enabled so the newer #121315 edit can be saved',
        )
        await ctxD3.close()
      }

      {
        // D4: R2-I1 (local-* before /catalog) + R2-I2 (stale bg rAF after clear) + R2-I3 (invalid hex quick accent + fetch=undefined + offline close/reopen)
        const ctxD4 = await browser.newContext()
        const pageD4 = await ctxD4.newPage()
        await pageD4.goto(`${baseUrl}/harness.html`)
        await pageD4.addScriptTag({ content: reactCode })
        await pageD4.addScriptTag({ content: reactDomCode })

        const resD4 = await pageD4.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          let hostState = {
            version: 2,
            activeThemeId: 'local-my',
            customPalette: null,
            background: {
              fileName: 'custom-bg-aabbccddeeff0011.png',
              mimeType: 'image/png',
              revision: 'aabbccddeeff0011',
              opacity: 0.2,
              blurPx: 0,
              surfaceOpacity: 0.88,
            },
            motion: 'standard',
          }
          const localMy = {
            id: 'local-my',
            name: 'Local Ocean',
            fileName: 'ocean.json',
            appearance: 'dark',
            bg: '#102028',
            bgElevated: '#0a161c',
            fg: '#e6f3f8',
            accent: '#4ecdc4',
          }

          let releaseCatalog = null
          let catalogRequests = 0
          const catalogGate = new Promise((resolve) => { releaseCatalog = resolve })
          const putBodies = []
          const mockFetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              catalogRequests += 1
              await catalogGate
              return new Response(JSON.stringify({ localThemes: [localMy], skippedFiles: [], truncated: false }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.includes('/background/current')) {
              return new Response(null, { status: 200 })
            }
            if (u.endsWith('/background') && method === 'DELETE') {
              hostState.background = null
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && (method === 'PUT' || method === 'PATCH')) {
              const body = JSON.parse(String(init.body))
              putBodies.push(body)
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              if (body.background !== undefined && hostState.background) {
                hostState.background = { ...hostState.background, ...body.background }
              }
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }
          window.fetch = mockFetch

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          let root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          // Deterministically wait for AppearanceSection's /state fetch & React commit (while /catalog stays parked!)
          const waitForCondition = async (pred, timeoutMs = 2000) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return true
              await new Promise((r) => setTimeout(r, 15))
            }
            return pred()
          }
          await waitForCondition(
            () => Boolean(document.querySelector('[data-bg-opacity-slider="true"]')) && catalogRequests >= 1,
          )

          // R2-I1: /catalog is still held -> quick accent MUST be disabled & clicking must NOT write #161618
          const amberBeforeCatalog = document.querySelector('[data-quick-accent="amber"]')
          const quickDisabledBeforeCatalog = amberBeforeCatalog.disabled
          amberBeforeCatalog.click()
          await flush(25)
          const putsBeforeCatalog = putBodies.length

          // Release /catalog -> quick accent becomes enabled, snapshot cached in localStorage, click keeps #102028
          releaseCatalog()
          await waitForCondition(() => document.querySelector('[data-quick-accent="amber"]')?.disabled === false)
          const quickDisabledAfterCatalog = document.querySelector('[data-quick-accent="amber"]').disabled
          const cachedSnapshotAfterCatalog = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          ).localPaletteSnapshot
          document.querySelector('[data-quick-accent="amber"]').click()
          await waitForCondition(() => hostState.activeThemeId === 'custom')
          const bgAfterCatalogQuickAccent = hostState.customPalette?.bg ?? null

          // R2-I2: Hold rAF, change bg opacity slider (queues bg preview rAF), click Clear Background, flush stale rAFs -> data-dsh-bg MUST remain null!
          const queuedBgRafs = []
          const origRaf = window.requestAnimationFrame
          const origCancelRaf = window.cancelAnimationFrame
          let seq = 0
          window.requestAnimationFrame = (cb) => {
            const id = ++seq
            queuedBgRafs.push({ id, cb, cancelled: false })
            return id
          }
          window.cancelAnimationFrame = (id) => {
            const found = queuedBgRafs.find((x) => x.id === id)
            if (found) found.cancelled = true
          }
          const opacitySlider = document.querySelector('[data-bg-opacity-slider="true"]')
          setNativeValue(opacitySlider, '30')
          await flush(15)
          const queuedBgRafCount = queuedBgRafs.length
          document.querySelector('[data-bg-clear="true"]').click()
          await flush(40)
          // Force-invoke every queued rAF callback even ignoring cancelled flag to verify bgPreviewSeqRef guard too
          for (const item of queuedBgRafs) item.cb(performance.now())
          const bgAttrAfterStaleBgRaf = document.documentElement.getAttribute('data-dsh-bg')
          window.requestAnimationFrame = origRaf
          window.cancelAnimationFrame = origCancelRaf

          // R2-I3(a): Invalid hex (#zzzzzz) disables quick accent & preserves invalid input
          const bgHexInput = document.querySelector('[data-hex-input="bg"]')
          setNativeValue(bgHexInput, '#zzzzzz')
          await flush(20)
          const quickDisabledOnInvalidHex = document.querySelector('[data-quick-accent="cyan"]').disabled
          const putsBeforeInvalidQuick = putBodies.length
          document.querySelector('[data-quick-accent="cyan"]').click()
          await flush(20)
          const putsAfterInvalidQuick = putBodies.length
          const hexInputStillInvalid = document.querySelector('[data-hex-input="bg"]').value

          // R2-I3(b) & (c): Restore valid #141923, remove window.fetch -> Save shows 'local-only' (never 'saved'),
          // and unmount + remount keeps DOM & localStorage 100% consistent (#141923) with Save still retryable!
          setNativeValue(bgHexInput, '#141923')
          await flush(20)
          window.fetch = undefined
          document.querySelector('[data-save-palette="true"]').click()
          await flush(35)
          const statusWithoutFetch = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableWithoutFetch = document.querySelector('[data-save-palette="true"]').disabled === false

          // Unmount (close panel) & check DOM vs localStorage consistency
          root.unmount()
          await flush(25)
          const cssAfterOfflineClose = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''
          const storedAfterOfflineClose = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          )

          // Remount (reopen panel while still offline)
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await flush(35)
          const editorBgAfterOfflineReopen = document.querySelector('[data-hex-input="bg"]').value
          const saveRetryableAfterOfflineReopen = document.querySelector('[data-save-palette="true"]').disabled === false
          const cssAfterOfflineReopen = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''

          root.unmount()
          window.fetch = mockFetch
          return {
            catalogHeld: catalogRequests >= 1,
            quickDisabledBeforeCatalog,
            putsBeforeCatalog,
            quickDisabledAfterCatalog,
            cachedSnapshotAfterCatalog,
            bgAfterCatalogQuickAccent,
            queuedBgRafCount,
            bgAttrAfterStaleBgRaf,
            quickDisabledOnInvalidHex,
            invalidQuickSentPuts: putsAfterInvalidQuick - putsBeforeInvalidQuick,
            hexInputStillInvalid,
            statusWithoutFetch,
            retryableWithoutFetch,
            domHasStagedAfterClose: cssAfterOfflineClose.includes('--bg: #141923;'),
            storedBgAfterClose: storedAfterOfflineClose?.customPalette?.bg ?? null,
            editorBgAfterOfflineReopen,
            saveRetryableAfterOfflineReopen,
            domHasStagedAfterReopen: cssAfterOfflineReopen.includes('--bg: #141923;'),
          }
        }, clientBundleCode)

        assert.equal(resD4.catalogHeld, true)
        assert.equal(
          resD4.quickDisabledBeforeCatalog,
          true,
          `R2-I1: quick accent must be disabled until local-* /catalog resolves (got ${JSON.stringify(resD4)})`,
        )
        assert.equal(resD4.putsBeforeCatalog, 0, 'R2-I1: clicking quick accent before /catalog resolves must send 0 PUTs')
        assert.equal(resD4.quickDisabledAfterCatalog, false, 'R2-I1: quick accent re-enables once /catalog resolves')
        assert.equal(resD4.cachedSnapshotAfterCatalog?.palette?.bg, '#102028', 'R2-I1: validated local-* snapshot cached in localStorage')
        assert.equal(resD4.bgAfterCatalogQuickAccent, '#102028', 'R2-I1: quick accent preserves local-my #102028 base')

        assert.ok(resD4.queuedBgRafCount >= 1, 'R2-I2: expected queued background preview rAF')
        assert.equal(resD4.bgAttrAfterStaleBgRaf, null, 'R2-I2: stale background preview rAF must NOT re-apply cleared background')

        assert.equal(resD4.quickDisabledOnInvalidHex, true, 'R2-I3: invalid hex must disable quick accent buttons')
        assert.equal(resD4.invalidQuickSentPuts, 0, 'R2-I3: invalid hex must prevent quick accent submission')
        assert.equal(resD4.hexInputStillInvalid, '#zzzzzz', 'R2-I3: blocked quick accent must not clobber invalid hex input')
        assert.equal(resD4.statusWithoutFetch, 'local-only', 'R2-I3: missing window.fetch must report local-only, never saved')
        assert.equal(resD4.retryableWithoutFetch, true, 'R2-I3: missing window.fetch must keep Save retryable')
        assert.equal(resD4.domHasStagedAfterClose, true, 'R2-I3: closing panel after offline save must keep DOM on staged #141923')
        assert.equal(resD4.storedBgAfterClose, '#141923', 'R2-I3: localStorage must match DOM (#141923) after offline close')
        assert.equal(resD4.editorBgAfterOfflineReopen, '#141923', 'R2-I3: reopening panel offline must keep #141923 in editor')
        assert.equal(resD4.saveRetryableAfterOfflineReopen, true, 'R2-I3: reopening panel offline must keep Save retryable')
        assert.equal(resD4.domHasStagedAfterReopen, true, 'R2-I3: reopening panel offline must keep DOM on #141923')
        await ctxD4.close()
      }
    } finally {
      if (browser) await browser.close()
      if (staticServer) await new Promise((r) => staticServer.close(r))
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })
})

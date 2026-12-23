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
          let stateJsonDone = 0
          let catalogJsonDone = 0
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              const resp = new Response(
                JSON.stringify({ localThemes: [], skippedFiles: [], truncated: false }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
              const orig = resp.json.bind(resp)
              resp.json = async () => {
                const v = await orig()
                queueMicrotask(() => { catalogJsonDone += 1 })
                return v
              }
              return resp
            }
            if (u.endsWith('/state') && method === 'GET') {
              const resp = new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
              const orig = resp.json.bind(resp)
              resp.json = async () => {
                const v = await orig()
                queueMicrotask(() => { stateJsonDone += 1 })
                return v
              }
              return resp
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(
            () => Boolean(document.querySelector('[data-save-palette="true"]')) && stateJsonDone >= 2 && catalogJsonDone >= 1,
            'Part A mount & initial hydrate',
          )
          await nextFrame()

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
          await waitFor(() => saveBtn().disabled === false, 'Part A first dirty flip')
          const baselineSiblingRenders = {
            FlagshipCards: memoRenderCounts.FlagshipCards,
            ClassicPresetsCollapsible: memoRenderCounts.ClassicPresetsCollapsible,
            ReadingWidthCard: memoRenderCounts.ReadingWidthCard,
            BackgroundImageCard: memoRenderCounts.BackgroundImageCard,
            LocalThemesSection: memoRenderCounts.LocalThemesSection,
          }
          for (let i = 0; i < 20; i += 1) {
            const hex = `#${(0x70 + i).toString(16).padStart(2, '0')}a8ff`
            setNativeValue(picker, hex)
          }
          await waitFor(() => document.querySelector('[data-hex-input="accent"]')?.value === '#83a8ff', 'Part A 20 drags')
          await nextFrame()
          const pickerNodePreserved = document.querySelector('[data-color-picker="accent"]') === picker
          const focusPreserved = document.activeElement === picker
          const siblingDelta = {
            FlagshipCards: memoRenderCounts.FlagshipCards - baselineSiblingRenders.FlagshipCards,
            ClassicPresetsCollapsible:
              memoRenderCounts.ClassicPresetsCollapsible - baselineSiblingRenders.ClassicPresetsCollapsible,
            ReadingWidthCard: memoRenderCounts.ReadingWidthCard - baselineSiblingRenders.ReadingWidthCard,
            BackgroundImageCard: memoRenderCounts.BackgroundImageCard - baselineSiblingRenders.BackgroundImageCard,
            LocalThemesSection: memoRenderCounts.LocalThemesSection - baselineSiblingRenders.LocalThemesSection,
          }

          // B1: Set unreadable white-on-dark fg === bg -> Save button MUST disable
          const fgHex = document.querySelector('[data-hex-input="fg"]')
          setNativeValue(fgHex, '#161618')
          await waitFor(() => saveBtn().disabled === true, 'Part A unreadable fg disables save')
          const unreadableSaveDisabled = saveBtn().disabled

          // Restore valid fg, then test I4 invalid hex -> red border & Save disabled
          setNativeValue(fgHex, '#ececee')
          await waitFor(() => saveBtn().disabled === false, 'Part A restore valid fg')
          const bgHex = document.querySelector('[data-hex-input="bg"]')
          setNativeValue(bgHex, '#zzzzzz')
          await waitFor(() => bgHex.getAttribute('data-invalid') === 'true', 'Part A invalid hex marked')
          const invalidHexMarked = bgHex.getAttribute('data-invalid') === 'true'
          const invalidHexSaveDisabled = saveBtn().disabled

          // Restore valid bg, test I4 HTTP 403 & 500 & offline never say "saved", keep draft retryable
          setNativeValue(bgHex, '#141820')
          await waitFor(() => saveBtn().disabled === false, 'Part A valid custom save enabled')
          const validCustomSaveEnabled = saveBtn().disabled === false

          hostMode = '403'
          const putsBefore403 = putHistory.length
          saveBtn().click()
          await waitFor(
            () =>
              putHistory.length > putsBefore403 &&
              document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'error' &&
              saveBtn().disabled === false,
            'Part A 403 error status',
          )
          const statusAfter403 = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const msgAfter403 = document.querySelector('[data-save-status]')?.textContent ?? ''
          const retryableAfter403 = saveBtn().disabled === false

          hostMode = '500'
          const putsBefore500 = putHistory.length
          saveBtn().click()
          await waitFor(
            () =>
              putHistory.length > putsBefore500 &&
              document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'error' &&
              (document.querySelector('[data-save-status]')?.textContent ?? '') !== msgAfter403 &&
              saveBtn().disabled === false,
            'Part A 500 error status',
          )
          const statusAfter500 = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableAfter500 = saveBtn().disabled === false

          hostMode = 'offline'
          const putsBeforeOffline = putHistory.length
          saveBtn().click()
          await waitFor(
            () =>
              putHistory.length > putsBeforeOffline &&
              document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'local-only' &&
              saveBtn().disabled === false,
            'Part A offline local-only status',
          )
          const statusAfterOffline = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableAfterOffline = saveBtn().disabled === false

          hostMode = 'ok'
          saveBtn().click()
          await waitFor(
            () => hostState.activeThemeId === 'custom' && document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved',
            'Part A ok saved status',
          )
          const statusAfterOk = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const savedCustomHostId = hostState.activeThemeId

          // I1: Import flagship light-default into draft and Save -> preserves activeThemeId='light-default' & hand-tuned tokens
          const importSelect = document.querySelector('.dsh-os-select')
          setNativeValue(importSelect, 'light-default')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#fbfbf9', 'Part A import light-default')
          saveBtn().click()
          await waitFor(() => hostState.activeThemeId === 'light-default' && document.documentElement.getAttribute('data-dsh-theme') === 'light-default', 'Part A save flagship')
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
          await waitFor(() => queuedRafs.length >= 1, 'Part A queued preview rAF')
          const queuedBeforeSwitch = queuedRafs.length
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(() => hostState.activeThemeId === 'dark-default' && document.documentElement.getAttribute('data-dsh-theme') === 'dark-default', 'Part A switch dark-default')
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
          window.__PART_A_STATE__ = { root, activeListeners, setNativeValue, waitFor, nextFrame, triggerDown }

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
          const { root, activeListeners, setNativeValue, waitFor, nextFrame, triggerDown } = window.__PART_A_STATE__
          setNativeValue(document.querySelector('[data-color-picker="accent"]'), '#30a46c')
          await waitFor(() => document.querySelector('[data-save-palette="true"]')?.disabled === false, 'Part A dirty before unmount')
          triggerDown()
          root.unmount()
          await nextFrame()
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
          { FlagshipCards: 0, ClassicPresetsCollapsible: 0, ReadingWidthCard: 0, BackgroundImageCard: 0, LocalThemesSection: 0 },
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

          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

          // Follow upstream SettingsRoot.tsx:109 single-section switching:
          // mount General (MotionRow) first, toggle motion rapidly while startup GET is parked,
          // then switch to AppearanceSection (unmounting MotionRow cleanly).
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(MotionRow))
          await waitFor(() => firstGetHeld && Boolean(document.querySelector('[data-motion-option="off"]')), 'Part B MotionRow mount')

          const stdBtn = document.querySelector('[data-motion-option="standard"]')
          const offBtn = document.querySelector('[data-motion-option="off"]')
          offBtn.click()
          stdBtn.click()
          offBtn.click()
          await waitFor(() => statePuts.length === 3 && hostState.motion === 'off', 'Part B 3 rapid motion PUTs')
          await nextFrame()

          const hostAfterMotion = structuredClone(hostState)

          // Switch to AppearanceSection (real single-section switch) and release delayed stale startup GET
          root.render(window.React.createElement(AppearanceSection))
          releaseFirstGet()
          await waitFor(
            () => document.querySelector('[data-hex-input="bg"]')?.value === '#102028',
            'Part B Appearance reconcile local-my',
          )
          await nextFrame()

          const motionAfterDelayedGet = document.documentElement.dataset.motion
          const storedMotionAfterDelayedGet = localStorage.getItem('dsh-sora:motion-pref:v1')
          const editorBgAfterReconcile = document.querySelector('[data-hex-input="bg"]').value

          // Click quick accent on local-my -> preserves local-my bg/bgElevated/fg, only changes accent, NEVER reverts motion!
          document.querySelector('[data-quick-accent="amber"]').click()
          await waitFor(() => statePuts.length === 4 && hostState.activeThemeId === 'custom', 'Part B quick accent PUT')
          await nextFrame()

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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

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
          await waitFor(() => Boolean(mount.querySelector('[aria-label="rows"]')), 'Part C AnimatedRows mount')
          // Arm AnimatedRows with a real pointerdown inside the list
          const listDiv = mount.querySelector('[aria-label="rows"]')
          listDiv.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          await nextFrame()

          // Reorder & remove a row while data-motion="off" -> WAAPI animate() MUST be called 0 times!
          animateCalls = 0
          renderList(['c', 'a', 'd'])
          await waitFor(
            () => Array.from(mount.querySelectorAll('[data-row-key]')).map((n) => n.dataset.rowKey).join(',') === 'c,a,d',
            'Part C reorder while motion=off',
          )
          await nextFrame()
          const animateCallsWhenOff = animateCalls

          // Switch to standard motion -> reordering & removing a row MUST start live WAAPI animations (> 0)
          document.documentElement.removeAttribute('data-motion')
          animateCalls = 0
          renderList(['d', 'a', 'e'])
          await waitFor(
            () => mount.getAnimations({ subtree: true }).some((a) => a.playState === 'running'),
            'Part C live WAAPI animations start',
          )
          const animateCallsWhenStandard = animateCalls
          const runningBeforeMotionOff = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length

          // B3 (Round 2): Flipping data-motion="off" while WAAPI animations are ALREADY RUNNING
          // must immediately cancel every running animation & clear the exit overlay (0 running after 2 frames)!
          document.documentElement.dataset.motion = 'off'
          await nextFrame()
          const runningAfterMotionOffViaAttr = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length
          const overlayChildrenAfterAttrOff = mount.querySelector('[aria-hidden="true"]')?.children.length ?? -1

          // B3 (Round 3): Real string detail 'off' event (matching motion-pref.ts writeMotionPreference)
          // WITHOUT mutating dataset.motion first must synchronously cancel in-flight WAAPI animations & overlay!
          document.documentElement.removeAttribute('data-motion')
          renderList(['e', 'd', 'f'])
          await waitFor(
            () => mount.getAnimations({ subtree: true }).some((a) => a.playState === 'running'),
            'Part C second live WAAPI batch start',
          )
          const runningBeforeEventOff = mount
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running').length
          window.dispatchEvent(new CustomEvent('dsh-sora:motion-pref', { detail: 'off' }))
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
          await waitFor(() => codeMount.querySelectorAll('.md-code-block').length === 2, 'Part C FenceCodeBlock render')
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#ffffff', 'D1 mount legacy')

          // B1 repro 2: Switch to dark-default flagship -> MUST omit customPalette & preserve legacy disk customPalette
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(
            () => hostState.activeThemeId === 'dark-default' && document.querySelector('[data-hex-input="bg"]')?.value === '#161618',
            'D1 switch dark-default',
          )
          const switchPutBody = putBodies.at(-1)
          const legacyAfterFlagshipSwitch = structuredClone(hostState.customPalette)

          // B1 repro 1: Set fg=#161618 (same as dark-default bg) -> quick accent cyan MUST be blocked!
          const putCountBeforeBadQuick = putBodies.length
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#161618')
          await waitFor(() => document.querySelector('[data-save-palette="true"]')?.disabled === true, 'D1 unreadable fg')
          document.querySelector('[data-quick-accent="cyan"]').click()
          await waitFor(
            () => document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'error',
            'D1 blocked quick accent error',
          )
          const putCountAfterBadQuick = putBodies.length
          const statusAfterBadQuick = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const storedAfterBadQuick = JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')

          // R2-I4: On dark appearance with bg=#999999 & fg=#111111, amber pill title & background must match submitted #704000
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#999999')
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#111111')
          await waitFor(
            () => (document.querySelector('[data-quick-accent="amber"]')?.getAttribute('title') ?? '').includes('#704000'),
            'D1 R2-I4 amber title #704000',
          )
          const amberBtn = document.querySelector('[data-quick-accent="amber"]')
          const amberTitle = amberBtn.getAttribute('title') ?? ''
          const amberBgColor = getComputedStyle(amberBtn).backgroundColor
          const putsBeforeAmber = putBodies.length
          amberBtn.click()
          await waitFor(() => putBodies.length > putsBeforeAmber, 'D1 amber PUT')
          await nextFrame()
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

          // Step 1: Mount General Settings (MotionRow)
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(MotionRow))
          await waitFor(() => Boolean(document.querySelector('[data-motion-option="off"]')), 'D2 MotionRow mount')

          // Step 2: Click "off" -> motion PUT is parked in flight while Host still has motion: 'standard'
          document.querySelector('[data-motion-option="off"]').click()
          await waitFor(() => motionPutParked, 'D2 motion PUT parked')

          // Step 3: Real single-section switch (SettingsRoot.tsx:109) -> unmounts MotionRow, mounts AppearanceSection
          // AppearanceSection mounts and issues GET /state returning stale motion: 'standard'
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#102028', 'D2 Appearance local-my')
          await nextFrame()

          const domMotionAfterStaleAppearanceGet = document.documentElement.dataset.motion
          const prefMotionAfterStaleAppearanceGet = localStorage.getItem('dsh-sora:motion-pref:v1')
          const v2MotionAfterStaleAppearanceGet = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          ).motion

          // Step 4: Release parked motion PUT -> Host updates to motion: 'off'
          releaseMotionPut()
          await waitFor(() => hostState.motion === 'off', 'D2 Host motion=off')
          await nextFrame()
          const domMotionAfterPutDone = document.documentElement.dataset.motion
          const hostMotionAfterPutDone = hostState.motion

          // Step 5: Click quick amber accent -> PUT must omit motion & Host + DOM must remain 'off'!
          const putsBeforeQuick = putHistory.length
          document.querySelector('[data-quick-accent="amber"]').click()
          await waitFor(() => putHistory.length > putsBeforeQuick && hostState.activeThemeId === 'custom', 'D2 quick accent PUT')
          await nextFrame()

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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => Boolean(document.querySelector('[data-flagship-card="light-default"]')), 'D3 Appearance mount')

          // Repro B: Click light-default (hold response #1), then click dark-default (resolves immediately), then release #1
          holdNextThemePut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => pendingPuts.length === 1, 'D3 Repro B PUT #1 parked')
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(
            () =>
              hostState.activeThemeId === 'dark-default' &&
              document.documentElement.getAttribute('data-dsh-theme') === 'dark-default' &&
              JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').activeThemeId === 'dark-default',
            'D3 Repro B PUT #2 committed',
          )
          const releaseReproB = pendingPuts.shift()
          releaseReproB()
          await nextFrame()
          await nextFrame()
          const reproB = {
            hostTheme: hostState.activeThemeId,
            domTheme: document.documentElement.getAttribute('data-dsh-theme'),
            editorBg: document.querySelector('[data-hex-input="bg"]').value,
            storedTheme: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').activeThemeId,
          }

          // Repro C (real single-section switch): Click light-default (hold response carrying motion:'standard'),
          // switch to MotionRow and turn motion 'off', then release delayed theme response!
          holdNextThemePut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => pendingPuts.length === 1, 'D3 Repro C theme PUT parked')
          root.render(window.React.createElement(MotionRow))
          await waitFor(() => Boolean(document.querySelector('[data-motion-option="off"]')), 'D3 Repro C switch to MotionRow')
          document.querySelector('[data-motion-option="off"]').click()
          await waitFor(() => hostState.motion === 'off', 'D3 Repro C Host motion=off')
          const releaseReproC = pendingPuts.shift()
          releaseReproC()
          await nextFrame()
          await nextFrame()
          const reproC = {
            domMotion: document.documentElement.dataset.motion,
            prefMotion: localStorage.getItem('dsh-sora:motion-pref:v1'),
            v2Motion: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').motion,
            hostMotion: hostState.motion,
          }

          // Repro D: Switch back to AppearanceSection, click dark-default, edit bg to #131314, click Save (hold response),
          // edit bg to #121315, release #131314 response -> editor stays #121315 & Save stays enabled!
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => Boolean(document.querySelector('[data-flagship-card="dark-default"]')), 'D3 Repro D Appearance mount')
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#161618', 'D3 Repro D dark-default settled')
          const bgInput = document.querySelector('[data-hex-input="bg"]')
          const saveBtn = document.querySelector('[data-save-palette="true"]')
          setNativeValue(bgInput, '#131314')
          await waitFor(() => saveBtn.disabled === false, 'D3 Repro D save enabled')
          holdNextThemePut = true
          saveBtn.click()
          await waitFor(() => pendingPuts.length === 1, 'D3 Repro D save PUT parked')
          setNativeValue(bgInput, '#121315')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#121315', 'D3 Repro D bg edited to #121315')
          const releaseReproD = pendingPuts.shift()
          releaseReproD()
          await waitFor(() => document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved', 'D3 Repro D old save resolved')
          await nextFrame()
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
          const waitForCondition = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            throw new Error(`Timed out waiting for: ${label}`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          let root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitForCondition(
            () => Boolean(document.querySelector('[data-bg-opacity-slider="true"]')) && catalogRequests >= 1,
            'D4 initial /state hydrate while /catalog parked',
          )

          // R2-I1: /catalog is still held -> quick accent MUST be disabled & clicking must NOT write #161618
          const amberBeforeCatalog = document.querySelector('[data-quick-accent="amber"]')
          const quickDisabledBeforeCatalog = amberBeforeCatalog.disabled
          amberBeforeCatalog.click()
          await nextFrame()
          const putsBeforeCatalog = putBodies.length

          // Release /catalog -> quick accent becomes enabled, snapshot cached in localStorage, click keeps #102028
          releaseCatalog()
          await waitForCondition(
            () => document.querySelector('[data-quick-accent="amber"]')?.disabled === false,
            'D4 quick accent enabled after /catalog',
          )
          const quickDisabledAfterCatalog = document.querySelector('[data-quick-accent="amber"]').disabled
          const cachedSnapshotAfterCatalog = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          ).localPaletteSnapshot
          document.querySelector('[data-quick-accent="amber"]').click()
          await waitForCondition(() => hostState.activeThemeId === 'custom', 'D4 quick accent on local-my')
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
          await waitForCondition(() => queuedBgRafs.length >= 1, 'D4 queued bg preview rAF')
          const queuedBgRafCount = queuedBgRafs.length
          document.querySelector('[data-bg-clear="true"]').click()
          await waitForCondition(() => hostState.background === null && !document.querySelector('[data-bg-clear="true"]'), 'D4 bg cleared')
          // Force-invoke every queued rAF callback even ignoring cancelled flag to verify bgPreviewSeqRef guard too
          for (const item of queuedBgRafs) item.cb(performance.now())
          const bgAttrAfterStaleBgRaf = document.documentElement.getAttribute('data-dsh-bg')
          window.requestAnimationFrame = origRaf
          window.cancelAnimationFrame = origCancelRaf

          // R2-I3(a): Invalid hex (#zzzzzz) disables quick accent & preserves invalid input
          const bgHexInput = document.querySelector('[data-hex-input="bg"]')
          setNativeValue(bgHexInput, '#zzzzzz')
          await waitForCondition(() => document.querySelector('[data-quick-accent="cyan"]')?.disabled === true, 'D4 invalid hex disables quick accent')
          const quickDisabledOnInvalidHex = document.querySelector('[data-quick-accent="cyan"]').disabled
          const putsBeforeInvalidQuick = putBodies.length
          document.querySelector('[data-quick-accent="cyan"]').click()
          await nextFrame()
          const putsAfterInvalidQuick = putBodies.length
          const hexInputStillInvalid = document.querySelector('[data-hex-input="bg"]').value

          // R2-I3(b) & (c): Restore valid #141923, remove window.fetch -> Save shows 'local-only' (never 'saved'),
          // and unmount + remount keeps DOM & localStorage 100% consistent (#141923) with Save still retryable!
          setNativeValue(bgHexInput, '#141923')
          await waitForCondition(() => document.querySelector('[data-save-palette="true"]')?.disabled === false, 'D4 restore valid #141923')
          window.fetch = undefined
          document.querySelector('[data-save-palette="true"]').click()
          await waitForCondition(
            () => document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'local-only',
            'D4 fetch=undefined local-only',
          )
          const statusWithoutFetch = document.querySelector('[data-save-status]')?.getAttribute('data-save-status')
          const retryableWithoutFetch = document.querySelector('[data-save-palette="true"]').disabled === false

          // Unmount (close panel) & check DOM vs localStorage consistency
          root.unmount()
          await nextFrame()
          const cssAfterOfflineClose = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''
          const storedAfterOfflineClose = JSON.parse(
            localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}',
          )

          // Remount (reopen panel while still offline)
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitForCondition(() => document.querySelector('[data-hex-input="bg"]')?.value === '#141923', 'D4 offline reopen #141923')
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

      // ────────────────────────────────────────────────────────────────────────
      // Part E: Round-3 Codex Final-Audit Regressions (Real React 18.3.1 + Chromium)
      //   - E1: B2-01 (delayed GET spanning motion PUT lifecycle under single-section switching)
      //   - E2: B2-02 (edits during in-flight quick accent & flagship preset PUTs) + B2-03 (cross-remount saving never stuck)
      //   - E3: R2-I1a (editing fg before /catalog keeps quick accent disabled & blocked) + R2-I1b (stale startup /catalog never overwrites snapshot or resurrects cleared bg)
      //   - E4: R2-I2 (HEAD 404 + upload-during-slider stale rAF) + B2 (bg slider sync fetch throw + DELETE 403 recovery) + R2-I3 (offline local-my retry preserves local-my ID)
      // ────────────────────────────────────────────────────────────────────────
      {
        // E1: B2-01
        const ctxE1 = await browser.newContext()
        const pageE1 = await ctxE1.newPage()
        await pageE1.goto(`${baseUrl}/harness.html`)
        await pageE1.addScriptTag({ content: reactCode })
        await pageE1.addScriptTag({ content: reactDomCode })

        const resE1 = await pageE1.evaluate(async (bundleSrc) => {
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
          let holdMotionPut = true
          let releaseMotionPut = null
          let motionPutSettled = false
          let holdAppearanceGet = false
          let releaseAppearanceGet = null
          let appearanceGetConsumed = false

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
              const snapshot = JSON.stringify(hostState)
              if (holdAppearanceGet) {
                holdAppearanceGet = false
                await new Promise((resolve) => { releaseAppearanceGet = resolve })
                const resp = new Response(snapshot, {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
                const origJson = resp.json.bind(resp)
                resp.json = async () => {
                  const v = await origJson()
                  queueMicrotask(() => { appearanceGetConsumed = true })
                  return v
                }
                return resp
              }
              return new Response(snapshot, {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              if (body.motion === 'off' && holdMotionPut) {
                holdMotionPut = false
                await new Promise((resolve) => { releaseMotionPut = resolve })
              }
              if (body.motion !== undefined) hostState.motion = body.motion
              const resp = new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
              const origJson = resp.json.bind(resp)
              resp.json = async () => {
                const v = await origJson()
                queueMicrotask(() => { motionPutSettled = true })
                return v
              }
              return resp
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

          // 1. Mount General (MotionRow) & click off -> PUT parked in flight
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(MotionRow))
          await waitFor(() => Boolean(document.querySelector('[data-motion-option="off"]')), 'E1 MotionRow mount')
          document.querySelector('[data-motion-option="off"]').click()
          await waitFor(() => typeof releaseMotionPut === 'function', 'E1 motion PUT parked')

          // 2. Real single-section switch to Appearance -> GET captures stale motion:'standard' and parks
          holdAppearanceGet = true
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => typeof releaseAppearanceGet === 'function', 'E1 stale Appearance GET parked')

          // 3. Release motion PUT -> Host becomes 'off' and sharedMotionInFlight drops to 0!
          releaseMotionPut()
          await waitFor(() => motionPutSettled && hostState.motion === 'off', 'E1 motion PUT settled')
          await nextFrame()

          // 4. Now release stale Appearance GET (captured motion:'standard' while PUT was in flight!)
          releaseAppearanceGet()
          await waitFor(() => appearanceGetConsumed, 'E1 stale GET json consumed')
          await nextFrame()

          root.unmount()
          return {
            domMotion: document.documentElement.dataset.motion,
            prefMotion: localStorage.getItem('dsh-sora:motion-pref:v1'),
            v2Motion: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}').motion,
            hostMotion: hostState.motion,
          }
        }, clientBundleCode)

        assert.equal(resE1.domMotion, 'off', 'B2-01: delayed GET spanning motion PUT lifecycle must NOT revert DOM data-motion')
        assert.equal(resE1.prefMotion, 'off', 'B2-01: delayed GET spanning motion PUT lifecycle must NOT revert motion-pref key')
        assert.equal(resE1.v2Motion, 'off', 'B2-01: delayed GET spanning motion PUT lifecycle must NOT revert v2 cache motion')
        assert.equal(resE1.hostMotion, 'off')
        await ctxE1.close()
      }

      {
        // E2: B2-02 (edits during in-flight quick accent & flagship preset PUTs) + B2-03 (cross-remount saving)
        const ctxE2 = await browser.newContext()
        const pageE2 = await ctxE2.newPage()
        await pageE2.goto(`${baseUrl}/harness.html`)
        await pageE2.addScriptTag({ content: reactCode })
        await pageE2.addScriptTag({ content: reactDomCode })

        const resE2 = await pageE2.evaluate(async (bundleSrc) => {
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
          let holdNextPut = false
          const heldPuts = []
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
              if (body.activeThemeId !== undefined) hostState.activeThemeId = body.activeThemeId
              if (body.customPalette !== undefined) hostState.customPalette = body.customPalette
              const snap = JSON.stringify(hostState)
              if (holdNextPut) {
                holdNextPut = false
                await new Promise((resolve) => { heldPuts.push(resolve) })
              }
              return new Response(snap, {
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          let root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => Boolean(document.querySelector('[data-hex-input="bg"]')), 'E2 mount')

          // B2-02 (a): Edit #131314 -> click quick amber accent (hold PUT) -> edit #121315 -> release PUT
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#131314')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#131314', 'E2 edit #131314')
          holdNextPut = true
          document.querySelector('[data-quick-accent="amber"]').click()
          await waitFor(() => heldPuts.length === 1, 'E2 quick accent PUT parked')
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#121315')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#121315', 'E2 edit #121315 during quick PUT')
          heldPuts.shift()()
          await waitFor(() => document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved', 'E2 quick PUT resolved')
          await nextFrame()
          const quickDuringEditBg = document.querySelector('[data-hex-input="bg"]').value
          const quickDuringEditSaveDisabled = document.querySelector('[data-save-palette="true"]').disabled

          // B2-02 (b): Edit #131314 -> click light-default flagship card (hold PUT) -> edit #121315 -> release PUT
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#131314')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#131314', 'E2 edit #131314 before preset')
          holdNextPut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => heldPuts.length === 1, 'E2 preset PUT parked')
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#121315')
          await waitFor(() => document.querySelector('[data-hex-input="bg"]')?.value === '#121315', 'E2 edit #121315 during preset PUT')
          heldPuts.shift()()
          await waitFor(() => document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved', 'E2 preset PUT resolved')
          await nextFrame()
          const presetDuringEditBg = document.querySelector('[data-hex-input="bg"]').value
          const presetDuringEditSaveDisabled = document.querySelector('[data-save-palette="true"]').disabled

          // B2-03: Click light-default (hold PUT #1) -> unmount & remount Appearance -> click dark-default (PUT #2 resolves)
          // -> release PUT #1 -> edit #121315 -> Save button on new instance MUST be enabled (not stuck in saving=true)!
          holdNextPut = true
          document.querySelector('[data-flagship-card="light-default"]').click()
          await waitFor(() => heldPuts.length === 1, 'E2 B2-03 PUT #1 parked')
          root.unmount()
          await nextFrame()

          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => Boolean(document.querySelector('[data-flagship-card="dark-default"]')), 'E2 B2-03 remount')
          document.querySelector('[data-flagship-card="dark-default"]').click()
          await waitFor(() => hostState.activeThemeId === 'dark-default' && document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved', 'E2 B2-03 PUT #2 resolved')
          // Release old PUT #1 from unmounted instance -> sharedThemeInFlight drops from 1 to 0 & notifies new instance!
          heldPuts.shift()()
          await nextFrame()
          setNativeValue(document.querySelector('[data-hex-input="bg"]'), '#121315')
          await waitFor(() => document.querySelector('[data-save-palette="true"]')?.disabled === false, 'E2 B2-03 save enabled after cross-remount settle')
          const saveDisabledAfterRemountSettle = document.querySelector('[data-save-palette="true"]').disabled

          root.unmount()
          return {
            quickDuringEditBg,
            quickDuringEditSaveDisabled,
            presetDuringEditBg,
            presetDuringEditSaveDisabled,
            saveDisabledAfterRemountSettle,
          }
        }, clientBundleCode)

        assert.equal(resE2.quickDuringEditBg, '#121315', 'B2-02: quick accent PUT must NOT clobber newer #121315 edit')
        assert.equal(resE2.quickDuringEditSaveDisabled, false, 'B2-02: Save must remain enabled after quick accent PUT resolves')
        assert.equal(resE2.presetDuringEditBg, '#121315', 'B2-02: flagship preset PUT must NOT clobber newer #121315 edit')
        assert.equal(resE2.presetDuringEditSaveDisabled, false, 'B2-02: Save must remain enabled after flagship preset PUT resolves')
        assert.equal(resE2.saveDisabledAfterRemountSettle, false, 'B2-03: cross-remount PUT settlement must NOT leave saving stuck true')
        await ctxE2.close()
      }

      {
        // E3: R2-I1a (edit fg before /catalog keeps quick accent disabled & blocked) + R2-I1b (stale startup /catalog)
        const ctxE3 = await browser.newContext()
        const pageE3 = await ctxE3.newPage()
        await pageE3.goto(`${baseUrl}/harness.html`)
        await pageE3.addScriptTag({ content: reactCode })
        await pageE3.addScriptTag({ content: reactDomCode })

        const resE3 = await pageE3.evaluate(async (bundleSrc) => {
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
              fileName: 'custom-bg-1111222233334444.png',
              mimeType: 'image/png',
              revision: '1111222233334444',
              opacity: 0.2,
              blurPx: 0,
              surfaceOpacity: 0.88,
            },
            motion: 'standard',
          }
          const oldLocalMy = {
            id: 'local-my',
            name: 'Local Ocean',
            fileName: 'ocean.json',
            appearance: 'dark',
            bg: '#102028',
            bgElevated: '#0a161c',
            fg: '#e6f3f8',
            accent: '#4ecdc4',
          }
          const freshLocalMy = {
            ...oldLocalMy,
            bg: '#142630',
          }

          let catalogCallIndex = 0
          let releaseStartupCatalog = null
          let startupCatalogConsumed = false
          let releaseAppearanceCatalog = null
          const putBodies = []
          window.fetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (u.endsWith('/catalog')) {
              catalogCallIndex += 1
              if (catalogCallIndex === 1) {
                // Startup apply() /catalog -> held returning OLD #102028
                await new Promise((resolve) => { releaseStartupCatalog = resolve })
                const resp = new Response(
                  JSON.stringify({ localThemes: [oldLocalMy], skippedFiles: [], truncated: false }),
                  { status: 200, headers: { 'content-type': 'application/json' } },
                )
                const origJson = resp.json.bind(resp)
                resp.json = async () => {
                  const v = await origJson()
                  queueMicrotask(() => { startupCatalogConsumed = true })
                  return v
                }
                return resp
              }
              // AppearanceSection /catalog -> held initially for R2-I1a, then resolves with FRESH #142630
              await new Promise((resolve) => { releaseAppearanceCatalog = resolve })
              return new Response(
                JSON.stringify({ localThemes: [freshLocalMy], skippedFiles: [], truncated: false }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )
            }
            if (u.includes('/background/current')) {
              return new Response(null, { status: 200 })
            }
            if (u.endsWith('/background') && method === 'DELETE') {
              hostState.background = null
              return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              putBodies.push(JSON.parse(String(init.body)))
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
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          // Wait for startup apply() /catalog to park first
          await waitFor(() => typeof releaseStartupCatalog === 'function', 'E3 startup /catalog parked')

          // Mount AppearanceSection (its /catalog #2 also parks initially)
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(
            () => typeof releaseAppearanceCatalog === 'function' && document.querySelector('[data-quick-accent="amber"]')?.disabled === true,
            'E3 Appearance hydrated unresolved local-my',
          )

          // R2-I1a: Edit fg to #ffffff while local-my is STILL UNRESOLVED -> quick accent MUST STAY disabled & blocked!
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#ffffff')
          await waitFor(() => document.querySelector('[data-hex-input="fg"]')?.value === '#ffffff', 'E3 R2-I1a fg edited')
          const quickDisabledAfterFgEdit = document.querySelector('[data-quick-accent="amber"]').disabled
          document.querySelector('[data-quick-accent="amber"]').click()
          await nextFrame()
          const putsAfterBlockedDirtyQuick = putBodies.length

          // Restore fg so draft is clean, then release AppearanceSection's FRESH /catalog (#142630) & clear background!
          setNativeValue(document.querySelector('[data-hex-input="fg"]'), '#ececee')
          await waitFor(() => document.querySelector('[data-hex-input="fg"]')?.value === '#ececee', 'E3 restore fg')
          releaseAppearanceCatalog()
          await waitFor(
            () => JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.localPaletteSnapshot?.palette?.bg === '#142630',
            'E3 fresh #142630 snapshot cached',
          )
          document.querySelector('[data-bg-clear="true"]').click()
          await waitFor(() => hostState.background === null && document.documentElement.getAttribute('data-dsh-bg') === null, 'E3 bg cleared')

          // R2-I1b: Now release the delayed STALE startup /catalog (old #102028 + pre-clear bg)!
          releaseStartupCatalog()
          await waitFor(() => startupCatalogConsumed, 'E3 stale startup /catalog consumed')
          await nextFrame()

          const finalSnapshotBg = JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.localPaletteSnapshot?.palette?.bg ?? null
          const finalStoredBg = JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.background ?? null
          const finalDomBgAttr = document.documentElement.getAttribute('data-dsh-bg')
          const finalCss = document.getElementById('dsh-sora-offline-theme-css')?.textContent ?? ''

          root.unmount()
          return {
            quickDisabledAfterFgEdit,
            putsAfterBlockedDirtyQuick,
            finalSnapshotBg,
            finalStoredBg,
            finalDomBgAttr,
            finalCssHasFresh: finalCss.includes('--bg: #142630;'),
          }
        }, clientBundleCode)

        assert.equal(resE3.quickDisabledAfterFgEdit, true, 'R2-I1a: editing fg on unresolved local-* must keep quick accents disabled')
        assert.equal(resE3.putsAfterBlockedDirtyQuick, 0, 'R2-I1a: quick accent click on dirty unresolved local-* must send 0 PUTs')
        assert.equal(resE3.finalSnapshotBg, '#142630', 'R2-I1b: stale startup /catalog must NOT overwrite newer #142630 snapshot')
        assert.equal(resE3.finalStoredBg, null, 'R2-I1b: stale startup /catalog must NOT resurrect cleared background in localStorage')
        assert.equal(resE3.finalDomBgAttr, null, 'R2-I1b: stale startup /catalog must NOT resurrect cleared background in DOM')
        assert.equal(resE3.finalCssHasFresh, true, 'R2-I1b: DOM theme CSS must stay on fresh #142630')
        await ctxE3.close()
      }

      {
        // E4: R2-I2 (HEAD 404 + upload-during-slider stale rAF) + B2 (bg slider sync throw + DELETE 403 recovery) + R2-I3 (offline local-my retry preserves local-my ID)
        const ctxE4 = await browser.newContext()
        const pageE4 = await ctxE4.newPage()
        await pageE4.goto(`${baseUrl}/harness.html`)
        await pageE4.addScriptTag({ content: reactCode })
        await pageE4.addScriptTag({ content: reactDomCode })

        const resE4 = await pageE4.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          const bgRev1 = {
            fileName: 'custom-bg-1111111111111111.png',
            mimeType: 'image/png',
            revision: '1111111111111111',
            opacity: 0.2,
            blurPx: 0,
            surfaceOpacity: 0.88,
          }
          const bgRev2 = {
            fileName: 'custom-bg-2222222222222222.png',
            mimeType: 'image/png',
            revision: '2222222222222222',
            opacity: 0.2,
            blurPx: 0,
            surfaceOpacity: 0.88,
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

          let hostState = {
            version: 2,
            activeThemeId: 'dark-default',
            customPalette: null,
            background: structuredClone(bgRev1),
            motion: 'standard',
          }
          let headStatus = 200
          let holdHead404 = false
          let releaseHead404 = null
          let holdUpload = false
          let releaseUpload = null
          let deleteStatus = 200
          let offlineMode = false
          const statePuts = []

          // Seed localStorage with bgRev1 BEFORE mount so slider exists while HEAD 404 is parked!
          localStorage.setItem(
            'dsh-sora:offline-skins:state:v2',
            JSON.stringify({
              version: 2,
              activeThemeId: 'dark-default',
              customPalette: null,
              background: bgRev1,
              motion: 'standard',
            }),
          )

          const normalFetch = async (url, init) => {
            const u = String(url)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (offlineMode) throw new TypeError('Offline')
            if (u.endsWith('/catalog')) {
              return new Response(JSON.stringify({ localThemes: [localMy], skippedFiles: [], truncated: false }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.includes('/background/current')) {
              if (holdHead404) {
                holdHead404 = false
                await new Promise((resolve) => { releaseHead404 = resolve })
              }
              return new Response(null, { status: headStatus })
            }
            if (u.endsWith('/background') && method === 'PUT') {
              if (holdUpload) {
                holdUpload = false
                await new Promise((resolve) => { releaseUpload = resolve })
              }
              hostState.background = structuredClone(bgRev2)
              return new Response(JSON.stringify({ background: hostState.background }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/background') && method === 'DELETE') {
              if (deleteStatus !== 200) {
                return new Response(JSON.stringify({ error: 'Forbidden' }), { status: deleteStatus })
              }
              hostState.background = null
              return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
            if (u.endsWith('/state') && method === 'GET') {
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && (method === 'PUT' || method === 'PATCH')) {
              const body = JSON.parse(String(init.body))
              statePuts.push(body)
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
          window.fetch = normalFetch

          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          })
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 10))
            }
            const dbg = {
              bg: document.querySelector('[data-hex-input="bg"]')?.value,
              fg: document.querySelector('[data-hex-input="fg"]')?.value,
              accent: document.querySelector('[data-hex-input="accent"]')?.value,
              saveDis: document.querySelector('[data-save-palette="true"]')?.disabled,
              status: document.querySelector('[data-save-status]')?.getAttribute('data-save-status'),
            }
            throw new Error(`Timed out waiting for: ${label} (${JSON.stringify(dbg)})`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
          const setNativeValue = (el, val) => {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
            desc.set.call(el, val)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
          }

          // Wait for startup apply() GET to settle before starting R2-I2(a)
          await nextFrame()

          // R2-I2(a): Mount Appearance with HEAD 404 held -> queue rev1 bg preview rAF -> release HEAD 404 -> flush stale rAF -> data-dsh-bg MUST remain null!
          headStatus = 404
          holdHead404 = true
          let root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(
            () => typeof releaseHead404 === 'function' && Boolean(document.querySelector('[data-bg-opacity-slider="true"]')),
            'E4 R2-I2(a) HEAD 404 parked',
          )

          const origRaf = window.requestAnimationFrame
          const origCancelRaf = window.cancelAnimationFrame
          let queued404Rafs = []
          let seq404 = 0
          window.requestAnimationFrame = (cb) => {
            const id = ++seq404
            queued404Rafs.push({ id, cb })
            return id
          }
          window.cancelAnimationFrame = () => {}
          setNativeValue(document.querySelector('[data-bg-opacity-slider="true"]'), '28')
          await waitFor(() => queued404Rafs.length >= 1, 'E4 R2-I2(a) queued rev1 rAF')
          releaseHead404()
          await waitFor(() => !document.querySelector('[data-bg-clear="true"]'), 'E4 R2-I2(a) HEAD 404 cleared bg')
          for (const item of queued404Rafs) item.cb(performance.now())
          const bgAfterHead404StaleRaf = document.documentElement.getAttribute('data-dsh-bg')
          window.requestAnimationFrame = origRaf
          window.cancelAnimationFrame = origCancelRaf
          root.unmount()
          await nextFrame()

          // R2-I2(b): Upload new image (bgRev2) while dragging slider on bgRev1 -> flush stale rev1 rAF -> DOM MUST keep bgRev2 URL!
          headStatus = 200
          hostState.background = structuredClone(bgRev1)
          localStorage.setItem(
            'dsh-sora:offline-skins:state:v2',
            JSON.stringify({ version: 2, activeThemeId: 'dark-default', customPalette: null, background: bgRev1, motion: 'standard' }),
          )
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => Boolean(document.querySelector('[data-bg-opacity-slider="true"]')), 'E4 R2-I2(b) mount with rev1')

          holdUpload = true
          const fileInput = document.querySelector('[data-offline-bg-card] input[type="file"]')
          const dt = new DataTransfer()
          dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'new.png', { type: 'image/png' }))
          Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true })
          fileInput.dispatchEvent(new Event('change', { bubbles: true }))
          await waitFor(() => typeof releaseUpload === 'function', 'E4 R2-I2(b) upload parked')

          let queuedUploadRafs = []
          let seqUp = 0
          window.requestAnimationFrame = (cb) => {
            const id = ++seqUp
            queuedUploadRafs.push({ id, cb })
            return id
          }
          window.cancelAnimationFrame = () => {}
          setNativeValue(document.querySelector('[data-bg-opacity-slider="true"]'), '32')
          await waitFor(() => queuedUploadRafs.length >= 1, 'E4 R2-I2(b) slider rAF queued during upload')

          releaseUpload()
          await waitFor(
            () => document.documentElement.style.getPropertyValue('--dsh-custom-bg-image').includes('2222222222222222'),
            'E4 R2-I2(b) rev2 applied',
          )
          for (const item of queuedUploadRafs) item.cb(performance.now())
          const bgImgAfterUploadStaleRaf = document.documentElement.style.getPropertyValue('--dsh-custom-bg-image')
          window.requestAnimationFrame = origRaf
          window.cancelAnimationFrame = origCancelRaf

          // B2 Exception Recovery (a): Synchronous fetch throw during background slider save MUST NOT
          // latch sharedBgOfflinePending or leak sharedBgInFlight — WITHOUT any extra successful slider
          // save, reopening Appearance with Host GET 200 (opacity 0.22) MUST directly restore UI slider,
          // DOM CSS variable, and v2 localStorage cache to 0.22!
          window.fetch = () => {
            throw new TypeError('sync fetch boom')
          }
          const slider = document.querySelector('[data-bg-opacity-slider="true"]')
          setNativeValue(slider, '26')
          slider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
          await waitFor(() => Boolean(document.querySelector('.dsh-os-bg-error')), 'E4 sync throw surfaces bg error')
          const bgErrorShownOnSyncThrow = Boolean(document.querySelector('.dsh-os-bg-error'))

          // Restore normal fetch, update server opacity directly to 0.22 (NO intermediate slider save!),
          // unmount & remount -> GET /state 200 MUST immediately reconcile slider, DOM CSS var, and v2 storage!
          window.fetch = normalFetch
          hostState.background = { ...bgRev2, opacity: 0.22 }
          root.unmount()
          await nextFrame()
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(
            () =>
              document.querySelector('[data-bg-opacity-slider="true"]')?.value === '22' &&
              document.documentElement.style.getPropertyValue('--dsh-custom-bg-opacity') === '0.22' &&
              JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.background?.opacity === 0.22,
            'E4 direct GET 200 recovery after sync fetch throw (without intermediate save)',
          )
          const directRecoveryAfterSyncThrow = {
            sliderVal: document.querySelector('[data-bg-opacity-slider="true"]').value,
            cssOpacity: document.documentElement.style.getPropertyValue('--dsh-custom-bg-opacity'),
            storedOpacity: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.background?.opacity ?? null,
          }

          // Also verify non-thenable fetch return does not latch sharedBgOfflinePending, AND normal retry save still works!
          window.fetch = () => null
          const sliderAfterReopen = document.querySelector('[data-bg-opacity-slider="true"]')
          setNativeValue(sliderAfterReopen, '28')
          sliderAfterReopen.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
          await waitFor(() => Boolean(document.querySelector('.dsh-os-bg-error')), 'E4 non-thenable fetch surfaces bg error')
          window.fetch = normalFetch
          hostState.background = { ...bgRev2, opacity: 0.19 }
          root.unmount()
          await nextFrame()
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => document.querySelector('[data-bg-opacity-slider="true"]')?.value === '19', 'E4 direct GET 200 recovery after non-thenable fetch')
          const opacityAfterNonThenableRecovery = document.querySelector('[data-bg-opacity-slider="true"]').value

          // Confirm normal online slider save still persists cleanly after recovery
          const sliderForRetry = document.querySelector('[data-bg-opacity-slider="true"]')
          setNativeValue(sliderForRetry, '34')
          sliderForRetry.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
          await waitFor(() => hostState.background?.opacity === 0.34, 'E4 normal slider save succeeded after recovery')
          const hostOpacityAfterRetrySave = hostState.background?.opacity ?? null

          // B2 Exception Recovery (b): DELETE /background HTTP 403 MUST NOT stick sharedBgOfflinePending!
          deleteStatus = 403
          document.querySelector('[data-bg-clear="true"]').click()
          await waitFor(
            () => Boolean(document.querySelector('.dsh-os-bg-error')) && Boolean(document.querySelector('[data-bg-opacity-slider="true"]')),
            'E4 DELETE 403 shows error & restores bg',
          )
          // Server updates opacity to 0.16; remount Appearance -> GET 200 MUST reconcile to 0.16!
          deleteStatus = 200
          hostState.background = { ...bgRev2, opacity: 0.16 }
          root.unmount()
          await nextFrame()
          root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(() => document.querySelector('[data-bg-opacity-slider="true"]')?.value === '16', 'E4 GET 200 reconciled after DELETE 403')
          const opacityAfterDelete403Recovery = document.querySelector('[data-bg-opacity-slider="true"]').value

          // B2 Exception Recovery (c): Reentrant Clear Background inside a pure synchronous (non-async)
          // window.fetch during background slider PUT /state, followed immediately by (1) sync throw TypeError
          // and (2) sync return null. Stale slider failure branch MUST check reqBgSeq === sharedBgRequestSeq
          // and MUST NOT resurrect the cleared background in DOM, slider UI, or v2 localStorage!
          const runReentrantSyncClearProbe = async (revHex, mode) => {
            const bgSpec = {
              fileName: `custom-bg-${revHex}.png`,
              mimeType: 'image/png',
              revision: revHex,
              opacity: 0.25,
              blurPx: 0,
              surfaceOpacity: 0.85,
            }
            hostState.background = structuredClone(bgSpec)
            localStorage.setItem(
              'dsh-sora:offline-skins:state:v2',
              JSON.stringify({
                version: 2,
                activeThemeId: hostState.activeThemeId,
                customPalette: hostState.customPalette,
                background: bgSpec,
                motion: 'standard',
              }),
            )
            root.unmount()
            await nextFrame()
            root = window.ReactDOM.createRoot(document.getElementById('app'))
            root.render(window.React.createElement(AppearanceSection))
            await waitFor(
              () =>
                Boolean(document.querySelector('[data-bg-opacity-slider="true"]')) &&
                Boolean(document.querySelector('[data-bg-clear="true"]')) &&
                document.documentElement.style.getPropertyValue('--dsh-custom-bg-image').includes(revHex),
              `E4 reentrant (${mode}) mounted with ${revHex}`,
            )

            let triggered = false
            // Pure synchronous (non-async) window.fetch wrapper
            window.fetch = function reentrantSyncFetch(url, init) {
              const u = String(url)
              const method = (init?.method ?? 'GET').toUpperCase()
              if (!triggered && u.endsWith('/state') && method === 'PUT') {
                triggered = true
                window.fetch = normalFetch
                const clearBtn = document.querySelector('[data-bg-clear="true"]')
                if (clearBtn) clearBtn.click()
                if (mode === 'throw') {
                  throw new TypeError('reentrant sync fetch throw after clear')
                }
                return null
              }
              return normalFetch(url, init)
            }

            const s = document.querySelector('[data-bg-opacity-slider="true"]')
            setNativeValue(s, mode === 'throw' ? '29' : '31')
            s.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))

            await waitFor(
              () => triggered && hostState.background === null && !document.querySelector('[data-bg-opacity-slider="true"]'),
              `E4 reentrant (${mode}) cleared bg settled`,
            )
            await nextFrame()
            const afterClear = {
              triggered,
              cssBgImage: document.documentElement.style.getPropertyValue('--dsh-custom-bg-image'),
              dataDshBg: document.documentElement.getAttribute('data-dsh-bg'),
              sliderPresent: Boolean(document.querySelector('[data-bg-opacity-slider="true"]')),
              storedBackground: JSON.parse(localStorage.getItem('dsh-sora:offline-skins:state:v2') ?? '{}')?.background ?? null,
              bgErrorShown: Boolean(document.querySelector('.dsh-os-bg-error')),
            }
            // Remount once more to verify GET /state 200 stays clean and never resurrects cleared bg
            root.unmount()
            await nextFrame()
            root = window.ReactDOM.createRoot(document.getElementById('app'))
            root.render(window.React.createElement(AppearanceSection))
            await nextFrame()
            return {
              ...afterClear,
              cssBgImageAfterRemount: document.documentElement.style.getPropertyValue('--dsh-custom-bg-image'),
              sliderPresentAfterRemount: Boolean(document.querySelector('[data-bg-opacity-slider="true"]')),
            }
          }

          const reentrantClearThrow = await runReentrantSyncClearProbe('aaaaaaaaaaaaaaaa', 'throw')
          const reentrantClearNull = await runReentrantSyncClearProbe('bbbbbbbbbbbbbbbb', 'null')

          // R2-I3: Offline click local-my card -> restore online -> click Save/Retry -> PUT body MUST preserve activeThemeId='local-my' (NOT 'custom')!
          await waitFor(() => Boolean(document.querySelector('[data-local-theme="local-my"]')), 'E4 local-my card rendered')
          offlineMode = true
          document.querySelector('[data-local-theme="local-my"]').click()
          await waitFor(
            () =>
              document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'local-only' &&
              document.querySelector('[data-save-palette="true"]')?.disabled === false,
            'E4 offline local-my staged',
          )
          offlineMode = false
          const putsBeforeRetry = statePuts.length
          document.querySelector('[data-save-palette="true"]').click()
          await waitFor(
            () => statePuts.length > putsBeforeRetry && document.querySelector('[data-save-status]')?.getAttribute('data-save-status') === 'saved',
            'E4 online retry local-my saved',
          )
          const retryLocalMyPut = statePuts.at(-1)

          root.unmount()
          return {
            bgAfterHead404StaleRaf,
            bgImgAfterUploadStaleRaf,
            bgErrorShownOnSyncThrow,
            directRecoveryAfterSyncThrow,
            opacityAfterNonThenableRecovery,
            hostOpacityAfterRetrySave,
            opacityAfterDelete403Recovery,
            reentrantClearThrow,
            reentrantClearNull,
            retryLocalMyPut,
            finalHostThemeId: hostState.activeThemeId,
          }
        }, clientBundleCode)

        assert.equal(resE4.bgAfterHead404StaleRaf, null, 'R2-I2(a): HEAD 404 clear must reject stale queued bg rAF')
        assert.ok(
          resE4.bgImgAfterUploadStaleRaf.includes('2222222222222222'),
          `R2-I2(b): upload-during-slider stale old-revision rAF must NOT overwrite rev2 URL (got ${resE4.bgImgAfterUploadStaleRaf})`,
        )
        assert.equal(resE4.bgErrorShownOnSyncThrow, true, 'B2 recovery: sync fetch throw must display perceptible bg error')
        assert.deepEqual(
          resE4.directRecoveryAfterSyncThrow,
          { sliderVal: '22', cssOpacity: '0.22', storedOpacity: 0.22 },
          'B2 recovery: reopening panel after sync fetch throw (with NO intermediate slider save) must recover slider, DOM CSS var, and v2 storage from Host GET 200',
        )
        assert.equal(
          resE4.opacityAfterNonThenableRecovery,
          '19',
          'B2 recovery: non-thenable fetch return must not latch sharedBgOfflinePending or block GET 200 recovery',
        )
        assert.equal(
          resE4.hostOpacityAfterRetrySave,
          0.34,
          'B2 recovery: subsequent normal online slider save must continue working after sync-throw recovery',
        )
        assert.equal(resE4.opacityAfterDelete403Recovery, '16', 'B2 recovery: DELETE 403 must not permanently block GET 200 reconciliation')
        assert.deepEqual(
          resE4.reentrantClearThrow,
          {
            triggered: true,
            cssBgImage: '',
            dataDshBg: null,
            sliderPresent: false,
            storedBackground: null,
            bgErrorShown: false,
            cssBgImageAfterRemount: '',
            sliderPresentAfterRemount: false,
          },
          'B2 recovery: reentrant Clear Background inside sync-throwing slider PUT fetch must NOT resurrect cleared bg in DOM/UI/storage',
        )
        assert.deepEqual(
          resE4.reentrantClearNull,
          {
            triggered: true,
            cssBgImage: '',
            dataDshBg: null,
            sliderPresent: false,
            storedBackground: null,
            bgErrorShown: false,
            cssBgImageAfterRemount: '',
            sliderPresentAfterRemount: false,
          },
          'B2 recovery: reentrant Clear Background inside null-returning sync slider PUT fetch must NOT resurrect cleared bg in DOM/UI/storage',
        )
        assert.equal(
          resE4.retryLocalMyPut.activeThemeId,
          'local-my',
          'R2-I3: retrying offline-staged local-my must send activeThemeId="local-my" (not "custom")',
        )
        assert.equal(
          resE4.retryLocalMyPut.customPalette,
          undefined,
          'R2-I3: retrying offline-staged local-my must omit customPalette',
        )
        assert.equal(resE4.finalHostThemeId, 'local-my')
        await ctxE4.close()
      }

      // ────────────────────────────────────────────────────────────────────────
      // Part F (v0.2.6): Wide Markdown table breakout, 3-tier readingWidth UI +
      // delayed GET race guard, and ⤢ Expand Table Modal in real Chromium (1440×900)
      // ────────────────────────────────────────────────────────────────────────
      {
        const ctxF = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const pageF = await ctxF.newPage()
        await pageF.goto(`${baseUrl}/harness.html`)
        await pageF.addScriptTag({ content: reactCode })
        await pageF.addScriptTag({ content: reactDomCode })
        const wfCssText = await readFile(join(wfDist, 'assets', wfCssFile), 'utf8')
        await pageF.addStyleTag({ content: wfCssText })

        const resF = await pageF.evaluate(async (bundleSrc) => {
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
            readingWidth: 'standard',
            readingWidthPx: null,
          }
          let releaseDelayedGet = null
          let delayedGetHeld = false
          const rwPutBodies = []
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
              if (!delayedGetHeld) {
                delayedGetHeld = true
                const stale = JSON.stringify(hostState)
                await new Promise((resolve) => { releaseDelayedGet = resolve })
                return new Response(stale, { status: 200, headers: { 'content-type': 'application/json' } })
              }
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (u.endsWith('/state') && method === 'PUT') {
              const body = JSON.parse(String(init.body))
              rwPutBodies.push(body)
              if (body.readingWidth !== undefined) hostState.readingWidth = body.readingWidth
              if (body.readingWidthPx !== undefined) hostState.readingWidthPx = body.readingWidthPx
              return new Response(JSON.stringify(hostState), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            return new Response('{}', { status: 404 })
          }

          const cleanups = []
          const registered = []
          loadedModule.apply({
            slots: {
              inject(_n, fn) { fn() },
              register(spec, comp) { registered.push({ spec, comp }) },
            },
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
            effect(cb) {
              const c = cb()
              if (typeof c === 'function') cleanups.push(c)
            },
          })

          // Build realistic 3-pane workbench DOM matching upstream ChatView + MarkdownText classes
          const shell = document.createElement('div')
          shell.id = 'v026-workbench'
          shell.style.cssText = 'display:flex;width:100vw;height:620px;overflow:hidden;'
          shell.innerHTML = `
            <aside id="left-sidebar" style="width:240px;flex:none;background:#111;"></aside>
            <main id="center-pane" style="flex:1 1 auto;min-width:0;display:flex;flex-direction:column;">
              <div data-conversation-content="" data-conversation-region="chat" class="wSkVaW_body" style="flex:1;min-height:0;display:flex;flex-direction:column;">
                <div data-conversation-scroll="" class="wSkVaW_scrollBody" style="flex:1;overflow-y:auto;">
                  <div class="chat_scroll" style="overflow-x:clip;padding:16px 28px;container-type:inline-size;">
                    <div class="chat_column" data-chat-flow="" style="position:relative;max-width:var(--dsh-chat-content-width);width:100%;margin:0 auto;display:flex;flex-direction:column;">
                      <div class="hWmORq_body">
                        <div class="_markdown_13jw0_5">
                          <p id="prose-para">标准阅读轴段落用于对照宽度基准。</p>
                          <div id="wrap-3col" class="_tableScroll_13jw0_199 _tableFill_13jw0_252">
                            <table id="tbl-3col">
                              <thead><tr><th>模块</th><th>文件路径</th><th>变更与验证说明</th></tr></thead>
                              <tbody>
                                <tr>
                                  <td>宽表格</td>
                                  <td><code>plugins/offline-skins/src/client/table-expand.ts</code></td>
                                  <td>标准模式下宽表格突破 760px 阅读轴向外居中扩展至 min(1160px, 100%)，完整展示长字段说明并自然换行，绝不溢出中栏或遮挡侧栏，同时支持一键放大查看与复制 TSV。<a href="javascript:alert(1)">bad</a><a href="https://example.org/docs">docs</a><script>window.__XSS_RAN__=true;</script></td>
                                </tr>
                                <tr>
                                  <td>阅读宽度</td>
                                  <td><code>plugins/offline-skins/src/themes.ts</code></td>
                                  <td>外观设置新增标准 (760px) / 宽屏 (1040px) / 铺满三档实时切换，兼容 10 套明暗主题与零动画模式。</td>
                                </tr>
                              </tbody>
                            </table>
                          </div>
                          <div id="wrap-narrow" class="_tableScroll_13jw0_199 _tableFill_13jw0_252">
                            <table id="tbl-narrow">
                              <thead><tr><th>键</th><th>值</th></tr></thead>
                              <tbody><tr><td>port</td><td>8080</td></tr></tbody>
                            </table>
                          </div>
                          <div id="wrap-12col" class="_tableScroll_13jw0_199 md-table-wide" tabindex="0">
                            <table id="tbl-12col">
                              <thead><tr>${Array.from({ length: 12 }, (_, i) => `<th>列${i + 1}</th>`).join('')}</tr></thead>
                              <tbody><tr>${Array.from({ length: 12 }, (_, i) => `<td>单元格内容_${i + 1}_较长文本字段</td>`).join('')}</tr></tbody>
                            </table>
                          </div>
                        </div>
                        <div class="_markdown_13jw0_5 _compact_13jw0_331">
                          <div id="wrap-compact" class="_tableScroll_13jw0_199 _tableFill_13jw0_252">
                            <table id="tbl-compact"><thead><tr><th>K</th><th>V</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </main>
            <aside id="right-sidebar" style="width:0px;flex:none;background:#111;"></aside>
          `
          document.body.prepend(shell)
          // Inject malicious onclick attribute on a td to verify sanitizer strips event handlers
          document.querySelector('#tbl-3col tbody td').setAttribute('onclick', 'window.__ONCLICK_RAN__=true')

          const waitFor = async (pred, label, timeoutMs = 2500) => {
            const start = performance.now()
            while (performance.now() - start < timeoutMs) {
              if (pred()) return
              await new Promise((r) => setTimeout(r, 15))
            }
            throw new Error(`Timed out waiting for: ${label}`)
          }
          const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

          // Wait for MutationObserver to wire conversation tables (and skip compact table)
          await waitFor(
            () =>
              document.getElementById('wrap-3col')?.getAttribute('data-dsh-table-expand-wired') === 'true' &&
              document.getElementById('wrap-12col')?.getAttribute('data-dsh-table-expand-wired') === 'true',
            'Part F table-expand wired',
          )
          await nextFrame()

          const measureLayout = () => {
            const centerRect = document.getElementById('center-pane').getBoundingClientRect()
            const leftRect = document.getElementById('left-sidebar').getBoundingClientRect()
            const rightRect = document.getElementById('right-sidebar').getBoundingClientRect()
            const proseRect = document.getElementById('prose-para').getBoundingClientRect()
            const wrap3 = document.getElementById('wrap-3col')
            const tbl3 = document.getElementById('tbl-3col')
            const wrap3Rect = wrap3.getBoundingClientRect()
            const tbl3Rect = tbl3.getBoundingClientRect()
            const tblNarrowRect = document.getElementById('tbl-narrow').getBoundingClientRect()
            const wrap12 = document.getElementById('wrap-12col')
            const wrap12Rect = wrap12.getBoundingClientRect()
            return {
              readingWidthAttr: document.documentElement.getAttribute('data-reading-width'),
              proseWidth: Math.round(proseRect.width),
              tbl3Width: Math.round(tbl3Rect.width),
              wrap3Width: Math.round(wrap3Rect.width),
              wrap3ScrollOverflow: wrap3.scrollWidth - wrap3.clientWidth,
              tbl3WithinCenter: tbl3Rect.left >= centerRect.left - 1 && tbl3Rect.right <= centerRect.right + 1,
              tbl3OverlapsLeft: tbl3Rect.left < leftRect.right - 1,
              tbl3OverlapsRight: rightRect.width > 0 && tbl3Rect.right > rightRect.left + 1,
              tblNarrowWidth: Math.round(tblNarrowRect.width),
              wrap12WithinCenter: wrap12Rect.left >= centerRect.left - 1 && wrap12Rect.right <= centerRect.right + 1,
              wrap12HasInternalScroll: wrap12.scrollWidth > wrap12.clientWidth,
              docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            }
          }

          const stdMetrics = measureLayout()

          // Simulate opening 360px right sidebar in standard mode -> wide table must shrink smoothly with zero overlap
          document.getElementById('right-sidebar').style.width = '360px'
          await nextFrame()
          const rightOpenMetrics = measureLayout()
          document.getElementById('right-sidebar').style.width = '0px'
          await nextFrame()

          // Test ⤢ button geometry, modal open, sanitizer, sticky thead, Copy TSV, motion=off, Esc close & focus restore
          const expandBtn = document.querySelector('#wrap-3col [data-dsh-table-expand-btn="true"]')
          const btnStyle = getComputedStyle(expandBtn)
          const btnBorderless = btnStyle.borderTopWidth === '0px' && btnStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
          const compactWired = document.getElementById('wrap-compact').getAttribute('data-dsh-table-expand-wired')

          let copiedTsv = ''
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              async writeText(txt) {
                copiedTsv = txt
              },
            },
          })

          expandBtn.focus()
          expandBtn.click()
          await waitFor(() => Boolean(document.querySelector('[data-dsh-table-modal="true"]')), 'Part F modal open')
          const modal = document.querySelector('[data-dsh-table-modal="true"]')
          const modalDims = modal.querySelector('[data-dsh-table-modal-dims="true"]')?.textContent ?? ''
          const modalTh = modal.querySelector('thead th')
          const modalTd = modal.querySelector('tbody td')
          const modalHasScript = Boolean(modal.querySelector('script'))
          const modalHasOnclick = Boolean(modal.querySelector('[onclick]'))
          const modalBadLinkHref = modal.querySelector('a')?.getAttribute('href') ?? null
          const modalGoodLink = Array.from(modal.querySelectorAll('a')).find((a) => a.getAttribute('href')?.startsWith('https://'))
          const modalCheck = {
            dims: modalDims,
            width: Math.round(modal.getBoundingClientRect().width),
            thPosition: getComputedStyle(modalTh).position,
            thTop: getComputedStyle(modalTh).top,
            tdUserSelect: getComputedStyle(modalTd).userSelect,
            hasScript: modalHasScript,
            hasOnclick: modalHasOnclick,
            badLinkHref: modalBadLinkHref,
            goodLinkHref: modalGoodLink?.getAttribute('href') ?? null,
            goodLinkRel: modalGoodLink?.getAttribute('rel') ?? null,
            xssRan: Boolean(window.__XSS_RAN__),
          }

          // Click Copy TSV
          modal.querySelector('[data-dsh-table-copy-tsv="true"]').click()
          await waitFor(
            () => modal.querySelector('[data-dsh-table-copy-tsv="true"]')?.getAttribute('data-copied') === 'true',
            'Part F TSV copied',
          )

          // Verify data-motion="off" forces 0s transitions / none animation on modal
          document.documentElement.setAttribute('data-motion', 'off')
          const modalMotionOff = {
            anim: getComputedStyle(modal).animationName,
            trans: getComputedStyle(modal).transitionDuration,
          }
          document.documentElement.removeAttribute('data-motion')

          // Press Escape -> closes modal and restores focus to trigger button
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          await waitFor(() => !document.querySelector('[data-dsh-table-modal="true"]'), 'Part F modal Esc close')
          const focusRestoredAfterEsc = document.activeElement === expandBtn

          // Open again and click backdrop -> closes cleanly
          expandBtn.click()
          await waitFor(() => Boolean(document.querySelector('[data-dsh-table-modal-backdrop="true"]')), 'Part F modal reopen')
          const backdrop = document.querySelector('[data-dsh-table-modal-backdrop="true"]')
          backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          await waitFor(() => !document.querySelector('[data-dsh-table-modal="true"]'), 'Part F modal backdrop close')

          // Mount AppearanceSettingsSection & test 3-way readingWidth switching + delayed startup GET race guard!
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          root.render(window.React.createElement(AppearanceSection))
          await waitFor(
            () => Boolean(document.querySelector('[data-reading-width-option="wide"]')) && typeof releaseDelayedGet === 'function',
            'Part F Appearance readingWidth mounted',
          )

          // Switch to wide (while startup GET carrying 'standard' is still parked!)
          document.querySelector('[data-reading-width-option="wide"]').click()
          await waitFor(() => hostState.readingWidth === 'wide', 'Part F readingWidth wide persisted')
          await nextFrame()
          const wideMetrics = measureLayout()

          // Switch to full
          document.querySelector('[data-reading-width-option="full"]').click()
          await waitFor(() => hostState.readingWidth === 'full', 'Part F readingWidth full persisted')
          await nextFrame()
          const fullMetrics = measureLayout()

          // Release delayed stale startup GET (carrying readingWidth='standard') -> MUST NOT revert 'full'!
          releaseDelayedGet()
          await nextFrame()
          await new Promise((r) => setTimeout(r, 40))
          const attrAfterStaleGet = document.documentElement.getAttribute('data-reading-width')
          const storedAfterStaleGet = localStorage.getItem('dsh-sora:reading-width:v1')

          // Cleanly teardown observer & React root
          root.unmount()
          for (const c of cleanups) c()
          const remainingWiredAfterDispose = document.querySelectorAll('[data-dsh-table-expand-wired="true"]').length
          const remainingBarsAfterDispose = document.querySelectorAll('[data-dsh-table-expand-bar="true"]').length

          return {
            stdMetrics,
            rightOpenMetrics,
            btnBorderless,
            compactWired,
            modalCheck,
            copiedTsv,
            modalMotionOff,
            focusRestoredAfterEsc,
            wideMetrics,
            fullMetrics,
            rwPutBodies,
            attrAfterStaleGet,
            storedAfterStaleGet,
            remainingWiredAfterDispose,
            remainingBarsAfterDispose,
          }
        }, clientBundleCode)

        // Standard mode assertions
        assert.equal(resF.stdMetrics.readingWidthAttr, 'standard')
        assert.equal(resF.stdMetrics.proseWidth, 760, 'Standard mode prose stays at 760px')
        assert.ok(
          resF.stdMetrics.tbl3Width > 900 && resF.stdMetrics.tbl3Width <= 1160,
          `Standard mode 3-col long table should break out past 760px up to 1160px (got ${resF.stdMetrics.tbl3Width}px)`,
        )
        assert.equal(resF.stdMetrics.wrap3ScrollOverflow, 0, '3-col long table should render with 0 horizontal truncation')
        assert.equal(resF.stdMetrics.tbl3WithinCenter, true, '3-col table must remain strictly within middle column')
        assert.equal(resF.stdMetrics.tbl3OverlapsLeft, false, '3-col table must never overlap left sidebar')
        assert.equal(resF.stdMetrics.tblNarrowWidth, 760, 'Narrow 2-col table stays aligned to 760px prose axis')
        assert.equal(resF.stdMetrics.wrap12WithinCenter, true, '12-col table wrapper stays inside middle column')
        assert.equal(resF.stdMetrics.wrap12HasInternalScroll, true, '12-col ultra-wide table keeps clean internal horizontal scroll')
        assert.equal(resF.stdMetrics.docOverflowX, 0, 'Zero whole-page horizontal scrollbar')

        // Right sidebar open (360px) shrinks smoothly with zero overlap
        assert.equal(resF.rightOpenMetrics.tbl3WithinCenter, true, 'With rightbar open, table stays strictly inside middle column')
        assert.equal(resF.rightOpenMetrics.tbl3OverlapsRight, false, 'With rightbar open, table must never overlap rightbar')
        assert.ok(resF.rightOpenMetrics.tbl3Width < resF.stdMetrics.tbl3Width, 'Table shrinks smoothly when rightbar opens')

        // Wide & Full modes
        assert.equal(resF.wideMetrics.readingWidthAttr, 'wide')
        assert.equal(resF.wideMetrics.proseWidth, 1040, 'Wide mode prose widens to 1040px')
        assert.equal(resF.fullMetrics.readingWidthAttr, 'full')
        assert.ok(resF.fullMetrics.proseWidth > 1080, `Full mode prose fills workspace width (got ${resF.fullMetrics.proseWidth}px)`)

        // Delayed GET race guard
        assert.deepEqual(resF.rwPutBodies, [
          { readingWidth: 'wide', readingWidthPx: null },
          { readingWidth: 'full', readingWidthPx: null },
        ])
        assert.equal(resF.attrAfterStaleGet, 'full', 'Delayed stale GET must not revert newer readingWidth="full"')
        assert.equal(resF.storedAfterStaleGet, 'full')

        // ⤢ button & modal contracts
        assert.equal(resF.btnBorderless, true, '⤢ button must be borderless with transparent background')
        assert.equal(resF.compactWired, null, 'Compact tables must not be wired with expand modal button')
        assert.equal(resF.modalCheck.dims, '2 行 × 3 列')
        assert.ok(resF.modalCheck.width > 900 && resF.modalCheck.width <= 1480)
        assert.equal(resF.modalCheck.thPosition, 'sticky')
        assert.equal(resF.modalCheck.thTop, '0px')
        assert.equal(resF.modalCheck.tdUserSelect, 'text')
        assert.equal(resF.modalCheck.hasScript, false, 'Modal sanitizer must strip <script>')
        assert.equal(resF.modalCheck.hasOnclick, false, 'Modal sanitizer must strip onclick attributes')
        assert.equal(resF.modalCheck.badLinkHref, null, 'Modal sanitizer must strip javascript: href')
        assert.equal(resF.modalCheck.goodLinkHref, 'https://example.org/docs')
        assert.equal(resF.modalCheck.goodLinkRel, 'noopener noreferrer')
        assert.equal(resF.modalCheck.xssRan, false)
        assert.ok(resF.copiedTsv.startsWith('模块\t文件路径\t变更与验证说明\n宽表格\tplugins/offline-skins/src/client/table-expand.ts\t'))
        assert.equal(resF.modalMotionOff.anim, 'none')
        assert.equal(resF.modalMotionOff.trans, '0s')
        assert.equal(resF.focusRestoredAfterEsc, true, 'Escape must restore focus to trigger button')
        assert.equal(resF.remainingWiredAfterDispose, 0, 'dispose() must clean up wired markers')
        assert.equal(resF.remainingBarsAfterDispose, 0, 'dispose() must clean up injected expand buttons')

        await ctxF.close()
      }

      // ────────────────────────────────────────────────────────────────────────
      // Part G: Kettu-style invisible edge reading-width drag rails + bidirectional
      // Appearance Settings sync in real Chromium (1440×900)
      // ────────────────────────────────────────────────────────────────────────
      {
        const ctxG = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const pageG = await ctxG.newPage()
        await pageG.goto(`${baseUrl}/harness.html`)
        await pageG.addScriptTag({ content: reactCode })
        await pageG.addScriptTag({ content: reactDomCode })
        const wfCssText = await readFile(join(wfDist, 'assets', wfCssFile), 'utf8')
        await pageG.addStyleTag({ content: wfCssText })

        await pageG.evaluate(async (bundleSrc) => {
          localStorage.clear()
          let loadedModule = null
          window.__ModuleLoader__ = {
            load(reg) {
              loadedModule = reg.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleSrc)(window)

          const hostState = {
            version: 2,
            activeThemeId: 'dark-default',
            customPalette: null,
            background: null,
            motion: 'standard',
            readingWidth: 'standard',
            readingWidthPx: null,
          }
          const putBodies = []
          window.__PART_G__ = { hostState, putBodies, cleanups: [], root: null }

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
              if (body.readingWidth !== undefined) hostState.readingWidth = body.readingWidth
              if (body.readingWidthPx !== undefined) hostState.readingWidthPx = body.readingWidthPx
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
            effect(cb) {
              const c = cb()
              if (typeof c === 'function') window.__PART_G__.cleanups.push(c)
            },
          })

          // Build realistic 3-pane workbench with header, prose + wide table, and sticky composer card
          const shell = document.createElement('div')
          shell.id = 'partg-workbench'
          shell.style.cssText = 'display:flex;width:100vw;height:520px;overflow:hidden;'
          shell.innerHTML = `
            <aside id="g-left-sidebar" style="width:240px;flex:none;background:#111;"></aside>
            <main id="g-center-pane" style="flex:1 1 auto;min-width:0;display:flex;flex-direction:column;">
              <header id="g-header" data-window-drag="" style="height:48px;flex:none;border-bottom:1px solid #333;"></header>
              <div id="g-conv-body" data-conversation-content="" data-conversation-region="chat" data-content-phase="active" class="wSkVaW_body" style="position:relative;flex:1;min-height:0;display:flex;flex-direction:column;">
                <div data-conversation-scroll="" class="wSkVaW_scrollBody" style="flex:1;overflow-y:auto;display:flex;flex-direction:column;">
                  <div class="chat_scroll" style="overflow-x:clip;padding:16px 28px;container-type:inline-size;flex:1 0 auto;">
                    <div id="g-chat-flow" class="chat_column" data-chat-flow="" style="position:relative;max-width:var(--dsh-chat-content-width);width:100%;margin:0 auto;display:flex;flex-direction:column;">
                      <div class="_markdown_13jw0_5">
                        <p id="g-prose">用于实测边缘拖拽对称调宽与设置页双向同步的正文阅读列。</p>
                        <div id="g-wrap-3col" class="_tableScroll_13jw0_199 _tableFill_13jw0_252">
                          <table id="g-tbl-3col">
                            <thead><tr><th>模块</th><th>文件路径</th><th>宽表格跟随说明</th></tr></thead>
                            <tbody>
                              <tr>
                                <td>拖拽调宽</td>
                                <td><code>plugins/offline-skins/src/client/reading-width-rail.ts</code></td>
                                <td>当阅读列宽小于 1160px 时宽表格继续自动向外扩展至 min(1160px, 100cqw)，拖得更宽时自然跟随铺开且绝不溢出中栏。</td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div data-composer-seat="" style="position:sticky;bottom:0;padding:0 var(--dsh-composer-side-clearance, 28px) 8px;display:flex;justify-content:center;">
                    <div id="g-composer-card" data-composer-card="" style="box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width);height:64px;border-radius:14px;background:#222;"></div>
                  </div>
                </div>
              </div>
            </main>
            <aside id="g-right-sidebar" style="width:0px;flex:none;background:#111;"></aside>
          `
          document.body.prepend(shell)

          // Mount AppearanceSettingsSection in #app below the conversation shell for live bidirectional sync verification
          const AppearanceSection = registered.find((r) => r.spec.id === 'dsh-sora-offline-skins').comp
          const root = window.ReactDOM.createRoot(document.getElementById('app'))
          window.__PART_G__.root = root
          root.render(window.React.createElement(AppearanceSection))
        }, clientBundleCode)

        // Wait for rails and AppearanceSettingsSection to mount
        await pageG.waitForFunction(
          () =>
            Boolean(document.querySelector('[data-dsh-reading-rail="right"]')) &&
            Boolean(document.querySelector('[data-dsh-reading-rail="left"]')) &&
            Boolean(document.querySelector('[data-reading-width-option="wide"]')),
        )

        const idleCheck = await pageG.evaluate(() => {
          const headerRect = document.getElementById('g-header').getBoundingClientRect()
          const bodyRect = document.getElementById('g-conv-body').getBoundingClientRect()
          const rightRail = document.querySelector('[data-dsh-reading-rail="right"]')
          const leftRail = document.querySelector('[data-dsh-reading-rail="left"]')
          const pill = rightRail.querySelector('.dsh-rwr-pill')
          const line = rightRail.querySelector('.dsh-rwr-line')
          const rr = rightRail.getBoundingClientRect()
          const lr = leftRail.getBoundingClientRect()
          const rs = getComputedStyle(rightRail)
          const ps = getComputedStyle(pill)
          const ls = getComputedStyle(line)
          return {
            rightOpacity: rs.opacity,
            leftOpacity: getComputedStyle(leftRail).opacity,
            cursor: rs.cursor,
            railWidth: Math.round(rr.width),
            railTopBelowHeader: rr.top >= headerRect.bottom - 1,
            railBottomMatchesBody: Math.abs(rr.bottom - bodyRect.bottom) <= 1,
            pillWidth: Math.round(Number.parseFloat(ps.width)),
            pillHeight: Math.round(Number.parseFloat(ps.height)),
            lineWidth: Math.round(Number.parseFloat(ls.width)),
            proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
            composerWidth: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
            rightCenterX: rr.left + rr.width / 2,
            rightCenterY: rr.top + rr.height / 2,
            leftCenterX: lr.left + lr.width / 2,
            leftCenterY: lr.top + lr.height / 2,
          }
        })
        assert.equal(idleCheck.rightOpacity, '0', 'Right drag rail must be completely invisible (opacity=0) at rest')
        assert.equal(idleCheck.leftOpacity, '0', 'Left drag rail must be completely invisible (opacity=0) at rest')
        assert.equal(idleCheck.cursor, 'col-resize')
        assert.equal(idleCheck.railWidth, 16)
        assert.equal(idleCheck.railTopBelowHeader, true, 'Rail must start strictly below conversation header')
        assert.equal(idleCheck.railBottomMatchesBody, true, 'Rail must extend down to bottom composer edge')
        assert.equal(idleCheck.pillWidth, 4)
        assert.equal(idleCheck.pillHeight, 36)
        assert.equal(idleCheck.lineWidth, 1)
        assert.equal(idleCheck.proseWidth, 760)
        assert.equal(idleCheck.composerWidth, 760)

        // Hover right edge -> rail smoothly becomes visible (opacity === '1')
        await pageG.mouse.move(idleCheck.rightCenterX, idleCheck.rightCenterY)
        await pageG.waitForFunction(
          () => getComputedStyle(document.querySelector('[data-dsh-reading-rail="right"]')).opacity === '1',
        )

        // Real drag right rail by +80px -> GPU dual preview rails glide symmetrically (0 mid-drag prose reflow, 0 mid-drag commit),
        // then atomic commit on pointerup applies 920px to BOTH prose & composer!
        const beforeDragSnapshot = await pageG.evaluate(() => ({
          putCount: window.__PART_G__.putBodies.length,
          storedPx: localStorage.getItem('dsh-sora:reading-width-px:v1'),
        }))
        await pageG.mouse.down()
        await pageG.mouse.move(idleCheck.rightCenterX + 80, idleCheck.rightCenterY, { steps: 6 })
        await pageG.waitForFunction(
          () => document.querySelector('[data-dsh-reading-rail-badge="right"]')?.textContent === '920px',
        )

        const duringDrag = await pageG.evaluate(() => {
          const convBody = document.getElementById('g-conv-body')
          const rightRail = document.querySelector('[data-dsh-reading-rail="right"]')
          const leftRail = document.querySelector('[data-dsh-reading-rail="left"]')
          const badge = rightRail.querySelector('[data-dsh-reading-rail-badge="right"]')
          const rr = rightRail.getBoundingClientRect()
          const lr = leftRail.getBoundingClientRect()
          return {
            htmlDraggingAttr: document.documentElement.getAttribute('data-reading-width-dragging'),
            containerDraggingAttr: convBody.getAttribute('data-reading-width-dragging'),
            badgeText: badge.textContent,
            badgeOpacity: getComputedStyle(badge).opacity,
            leftRailOpacity: getComputedStyle(leftRail).opacity,
            rightRailOpacity: getComputedStyle(rightRail).opacity,
            rightRailTransform: rightRail.style.transform,
            leftRailTransform: leftRail.style.transform,
            rightCenterX: rr.left + rr.width / 2,
            leftCenterX: lr.left + lr.width / 2,
            proseWidthDuringDrag: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
            composerWidthDuringDrag: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
            putCountDuringDrag: window.__PART_G__.putBodies.length,
            storedPxDuringDrag: localStorage.getItem('dsh-sora:reading-width-px:v1'),
          }
        })
        assert.equal(duringDrag.htmlDraggingAttr, 'true')
        assert.equal(duringDrag.containerDraggingAttr, 'true')
        assert.equal(duringDrag.badgeText, '920px')
        assert.equal(duringDrag.leftRailOpacity, '1', 'Both symmetric preview guide rails must illuminate during drag')
        assert.equal(duringDrag.rightRailOpacity, '1')
        assert.ok(duringDrag.rightRailTransform.startsWith('translate3d('), 'Right rail must move via GPU translate3d')
        assert.ok(duringDrag.leftRailTransform.startsWith('translate3d('), 'Left rail must move via GPU translate3d')
        assert.ok(
          Math.abs((duringDrag.rightCenterX - idleCheck.rightCenterX) - 80) <= 2,
          'Right GPU guide rail must track pointer +80px',
        )
        assert.ok(
          Math.abs((idleCheck.leftCenterX - duringDrag.leftCenterX) - 80) <= 2,
          'Left GPU guide rail must mirror -80px symmetrically',
        )
        assert.equal(duringDrag.proseWidthDuringDrag, 760, 'Zero prose reflow allowed during GPU drag preview')
        assert.equal(duringDrag.composerWidthDuringDrag, 760, 'Zero composer reflow allowed during GPU drag preview')
        assert.equal(duringDrag.putCountDuringDrag, beforeDragSnapshot.putCount, 'Zero HTTP PUT calls allowed during drag')
        assert.equal(duringDrag.storedPxDuringDrag, beforeDragSnapshot.storedPx, 'Zero localStorage writes allowed during drag')

        await pageG.mouse.up()
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidthPx === 920 &&
            document.querySelector('[data-reading-width-custom-badge="true"]')?.textContent === '自定义 920px',
        )

        const afterDrag = await pageG.evaluate(() => {
          const convBody = document.getElementById('g-conv-body')
          const rightRail = document.querySelector('[data-dsh-reading-rail="right"]')
          const badge = rightRail.querySelector('[data-dsh-reading-rail-badge="right"]')
          const customBadge = document.querySelector('[data-reading-width-custom-badge="true"]')
          const slider = document.querySelector('[data-reading-width-slider="true"]')
          const activePresets = Array.from(document.querySelectorAll('[data-reading-width-option][data-active="true"]')).length
          return {
            draggingAttr: document.documentElement.getAttribute('data-reading-width-dragging'),
            containerDraggingAttr: convBody.getAttribute('data-reading-width-dragging'),
            badgeOpacity: getComputedStyle(badge).opacity,
            customBadgeText: customBadge?.textContent ?? null,
            sliderVal: slider?.value ?? null,
            activePresets,
            putBodies: [...window.__PART_G__.putBodies],
            storedPx: localStorage.getItem('dsh-sora:reading-width-px:v1'),
            rightRailLeftAfter920: Math.round(rightRail.getBoundingClientRect().left),
            proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
            composerWidth: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
            tbl3Width: Math.round(document.getElementById('g-tbl-3col').getBoundingClientRect().width),
          }
        })
        assert.equal(afterDrag.draggingAttr, null)
        assert.equal(afterDrag.containerDraggingAttr, null)
        assert.equal(afterDrag.proseWidth, 920, 'Atomic pointerup commit must widen prose to 920px')
        assert.equal(afterDrag.composerWidth, 920, 'Bottom composer card must stay dead-aligned with prose at 920px')
        assert.ok(
          afterDrag.tbl3Width > 920 && afterDrag.tbl3Width <= 1160,
          `Wide table must still break out past 920px up to min(1160px, 100cqw) (got ${afterDrag.tbl3Width}px)`,
        )
        assert.equal(afterDrag.customBadgeText, '自定义 920px', 'Appearance Settings must live-sync custom width badge')
        assert.equal(afterDrag.sliderVal, '920')
        assert.equal(afterDrag.activePresets, 0, 'No preset radio should stay active while in custom px width')
        assert.equal(afterDrag.storedPx, '920')
        assert.deepEqual(afterDrag.putBodies.at(-1), { readingWidth: 'standard', readingWidthPx: 920 })

        // Escape cancels drag cleanly: zero commit, zero prose width change, dragging attrs cleared, rails snap back
        const escStart = await pageG.evaluate(() => {
          const r = document.querySelector('[data-dsh-reading-rail="right"]').getBoundingClientRect()
          return {
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
            putCount: window.__PART_G__.putBodies.length,
          }
        })
        await pageG.mouse.move(escStart.x, escStart.y)
        await pageG.mouse.down()
        await pageG.mouse.move(escStart.x + 60, escStart.y, { steps: 4 })
        await pageG.waitForFunction(
          () => document.querySelector('[data-dsh-reading-rail-badge="right"]')?.textContent === '宽屏 1040px',
        )
        await pageG.keyboard.press('Escape')
        await pageG.mouse.up()
        const afterEsc = await pageG.evaluate(() => ({
          htmlDragging: document.documentElement.getAttribute('data-reading-width-dragging'),
          containerDragging: document.getElementById('g-conv-body').getAttribute('data-reading-width-dragging'),
          proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
          putCount: window.__PART_G__.putBodies.length,
          railLeft: Math.round(document.querySelector('[data-dsh-reading-rail="right"]').getBoundingClientRect().left),
        }))
        assert.equal(afterEsc.htmlDragging, null)
        assert.equal(afterEsc.containerDragging, null)
        assert.equal(afterEsc.proseWidth, 920, 'Esc cancel must preserve previous 920px width')
        assert.equal(afterEsc.putCount, escStart.putCount, 'Esc cancel must send zero PUT requests')
        assert.equal(afterEsc.railLeft, afterDrag.rightRailLeftAfter920, 'Esc cancel must snap rail back to 920px')

        // Bidirectional sync: click 宽屏 (1040px) in Appearance Settings -> clears custom px & repositions rail!
        await pageG.click('[data-reading-width-option="wide"]')
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidth === 'wide' &&
            window.__PART_G__.hostState.readingWidthPx === null &&
            !document.querySelector('[data-reading-width-custom-badge="true"]'),
        )
        const afterWidePreset = await pageG.evaluate(() => ({
          proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
          composerWidth: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
          rightRailLeft: Math.round(document.querySelector('[data-dsh-reading-rail="right"]').getBoundingClientRect().left),
          rightRailHidden: document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden'),
        }))
        assert.equal(afterWidePreset.proseWidth, 1040)
        assert.equal(afterWidePreset.composerWidth, 1040)
        assert.equal(afterWidePreset.rightRailHidden, null)
        assert.ok(
          afterWidePreset.rightRailLeft > afterDrag.rightRailLeftAfter920 + 50,
          'Right rail must automatically move outward when switching from 920px to wide (1040px)',
        )

        // Click 铺满 -> prose & composer expand full width and rails hide cleanly
        await pageG.click('[data-reading-width-option="full"]')
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidth === 'full' &&
            document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden') === 'true',
        )

        // Click 标准 (760px) -> rails reappear at 760px edges
        await pageG.click('[data-reading-width-option="standard"]')
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidth === 'standard' &&
            document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden') === null,
        )

        // Drag left rail outward (-60px -> +120px width = 880px), then double-click rail to reset to 760px!
        const leftBox = await pageG.evaluate(() => {
          window.scrollTo(0, 0)
          const r = document.querySelector('[data-dsh-reading-rail="left"]').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })
        await pageG.mouse.move(leftBox.x, leftBox.y)
        await pageG.mouse.down()
        await pageG.mouse.move(leftBox.x - 60, leftBox.y, { steps: 5 })
        await pageG.mouse.up()
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidthPx === 880 &&
            document.querySelector('[data-reading-width-custom-badge="true"]')?.textContent === '自定义 880px',
        )

        const afterLeftDrag = await pageG.evaluate(() => ({
          proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
          composerWidth: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
          badgeText: document.querySelector('[data-reading-width-custom-badge="true"]')?.textContent ?? null,
        }))
        assert.equal(afterLeftDrag.proseWidth, 880)
        assert.equal(afterLeftDrag.composerWidth, 880)
        assert.equal(afterLeftDrag.badgeText, '自定义 880px')

        // Double-click right rail -> resets immediately back to 760px standard preset
        const rightBox880 = await pageG.evaluate(() => {
          window.scrollTo(0, 0)
          const r = document.querySelector('[data-dsh-reading-rail="right"]').getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })
        await pageG.mouse.dblclick(rightBox880.x, rightBox880.y)
        await pageG.waitForFunction(
          () =>
            window.__PART_G__.hostState.readingWidth === 'standard' &&
            window.__PART_G__.hostState.readingWidthPx === null &&
            document.querySelector('[data-reading-width-option="standard"]')?.getAttribute('data-active') === 'true',
        )
        const afterDblClick = await pageG.evaluate(() => ({
          proseWidth: Math.round(document.getElementById('g-prose').getBoundingClientRect().width),
          composerWidth: Math.round(document.getElementById('g-composer-card').getBoundingClientRect().width),
        }))
        assert.equal(afterDblClick.proseWidth, 760, 'Double-click rail must reset prose to 760px')
        assert.equal(afterDblClick.composerWidth, 760, 'Double-click rail must reset composer to 760px')

        // Settings dialog open -> rails auto-hide; dialog close -> rails reappear
        await pageG.evaluate(() => {
          const dlg = document.createElement('div')
          dlg.id = 'g-fake-settings-dialog'
          dlg.setAttribute('role', 'dialog')
          dlg.setAttribute('aria-modal', 'true')
          dlg.setAttribute('data-shortcut-modal', 'settings')
          document.body.appendChild(dlg)
        })
        await pageG.waitForFunction(
          () => document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden') === 'true',
        )
        await pageG.evaluate(() => {
          document.getElementById('g-fake-settings-dialog')?.remove()
        })
        await pageG.waitForFunction(
          () => document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden') === null,
        )

        // Narrow center column (opening 420px right sidebar leaves < 44px margin per side) -> auto-hide rails!
        await pageG.evaluate(() => {
          document.getElementById('g-right-sidebar').style.width = '420px'
        })
        await pageG.waitForFunction(
          () => document.querySelector('[data-dsh-reading-rail="right"]').getAttribute('data-hidden') === 'true',
        )
        const narrowRailStyle = await pageG.evaluate(() => {
          const s = getComputedStyle(document.querySelector('[data-dsh-reading-rail="right"]'))
          return { visibility: s.visibility, pointerEvents: s.pointerEvents, opacity: s.opacity }
        })
        assert.equal(narrowRailStyle.visibility, 'hidden')
        assert.equal(narrowRailStyle.pointerEvents, 'none')
        assert.equal(narrowRailStyle.opacity, '0')

        // Teardown removes all rails, wired attributes, and injected rail stylesheet
        const afterDispose = await pageG.evaluate(() => {
          window.__PART_G__.root?.unmount()
          for (const c of window.__PART_G__.cleanups) c()
          return {
            rails: document.querySelectorAll('[data-dsh-reading-rail]').length,
            wired: document.querySelectorAll('[data-dsh-reading-rail-wired]').length,
            styleEl: Boolean(document.getElementById('dsh-sora-reading-width-rail-css')),
          }
        })
        assert.equal(afterDispose.rails, 0)
        assert.equal(afterDispose.wired, 0)
        assert.equal(afterDispose.styleEl, false)

        await ctxG.close()

        // ── Part H: Heavy-load (60 rich messages + code blocks + wide tables) drag perf gate (1x <= 8ms p95, 6x <= 16ms p95)
        const ctxH = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
        const pageH = await ctxH.newPage()
        const cdpH = await ctxH.newCDPSession(pageH)
        await cdpH.send('Performance.enable')
        pageH.on('pageerror', (err) => pageErrors.push(`pageH: ${err.message}`))

        await pageH.goto(`${baseUrl}/harness.html`)
        await pageH.addScriptTag({ content: reactCode })
        await pageH.addStyleTag({ content: wfCssText })
        await pageH.evaluate((bundleCode) => {
          localStorage.clear()
          window.__PART_H__ = { commits: 0, stateEvents: 0, storageWrites: 0 }
          const origSetItem = Storage.prototype.setItem
          Storage.prototype.setItem = function (...args) {
            window.__PART_H__.storageWrites += 1
            return origSetItem.apply(this, args)
          }
          window.addEventListener('dsh-sora:reading-width-state', () => {
            window.__PART_H__.stateEvents += 1
          })
          let mod = null
          window.__ModuleLoader__ = {
            load(def) {
              mod = def.factory((spec) => (spec === 'react' ? window.React : {}))
            },
          }
          new Function('window', bundleCode)(window)
          mod.applyBuiltinTheme(document, 'dark-default')
          mod.applyReadingWidthToDocument(document, 'standard', null)

          const msgParts = []
          for (let i = 0; i < 60; i++) {
            if (i % 2 === 0) {
              msgParts.push(
                `<div data-chat-flow-kind="user"><div data-message-bubble="true" style="padding:10px 14px;max-width:70%;margin-left:auto;">用户提问 #${i + 1}：分析拖拽调宽在重负载富文本与宽表格下的布局性能。</div></div>`,
              )
            } else {
              const codeLines = Array.from(
                { length: 14 },
                (_, l) => `<span class="line">const step_${i}_${l} = measureFrame(${l * 16});</span>`,
              ).join('\n')
              const tableRows = Array.from(
                { length: 5 },
                (_, r) => `<tr><td>Phase ${i}-${r}</td><td><code>layout/paint</code></td><td>Long rich markdown table cell text</td><td>${r + 1}ms</td><td>${(r + 1) * 4}ms</td></tr>`,
              ).join('')
              msgParts.push(`
                <div data-chat-flow-kind="assistant">
                  <div class="markdown_body">
                    <p>助手回复 #${i + 1}：包含段落、<code>inline-code</code>、多行代码块与宽表格的真实对话负载。</p>
                    <div class="md-code-block" data-line-numbers="true"><div data-code-block-banner="true">ts</div><pre class="shiki css-variables"><code>${codeLines}</code></pre></div>
                    <div class="markdown_tableScroll md-table-wide"><table><thead><tr><th>阶段</th><th>管线</th><th>说明</th><th>1x</th><th>6x</th></tr></thead><tbody>${tableRows}</tbody></table></div>
                  </div>
                </div>`)
            }
          }

          const shell = document.createElement('div')
          shell.style.cssText = 'display:flex;width:1440px;height:840px;'
          shell.innerHTML = `
            <aside style="width:240px;flex:none;background:var(--dsh-side);"></aside>
            <main data-phase="active" style="flex:1;min-width:0;display:flex;flex-direction:column;">
              <div id="h-conv-body" data-conversation-content="true" data-conversation-region="chat" style="position:relative;flex:1;min-height:0;display:flex;flex-direction:column;">
                <div data-conversation-scroll="true" style="flex:1;overflow-y:auto;display:flex;flex-direction:column;">
                  <div style="padding:16px 28px;container-type:inline-size;">
                    <div id="h-prose" data-chat-flow="true" style="width:100%;max-width:var(--dsh-chat-content-width,760px);margin:0 auto;display:flex;flex-direction:column;gap:12px;">
                      ${msgParts.join('')}
                    </div>
                  </div>
                  <div data-composer-seat="true" data-conversation-region="composer" style="position:sticky;bottom:0;margin-top:auto;padding:8px 28px;display:flex;justify-content:center;background:var(--dsh-bg);">
                    <div id="h-composer" data-composer-card="true" style="width:100%;max-width:var(--dsh-composer-card-max-width,760px);height:72px;"></div>
                  </div>
                </div>
              </div>
            </main>`
          document.body.prepend(shell)

          window.__PART_H__.ctrl = mod.mountReadingWidthRailObserver(document, {
            getLocale: () => 'zh',
            getState: () => mod.readReadingWidthState(),
            subscribeState: (cb) => mod.subscribeReadingWidthState(cb),
            onCommit: (next) => {
              window.__PART_H__.commits += 1
              mod.writeReadingWidthState(next)
              mod.applyReadingWidthToDocument(document, next.readingWidth, next.readingWidthPx)
            },
          })
        }, clientBundleCode)

        const measureDragPerf = async (throttleRate) => {
          await cdpH.send('Emulation.setCPUThrottlingRate', { rate: throttleRate })
          await pageH.waitForTimeout(50)
          return await pageH.evaluate(async () => {
            // Reset to standard 760px
            document.documentElement.setAttribute('data-reading-width', 'standard')
            document.documentElement.removeAttribute('data-reading-width-custom')
            document.documentElement.style.removeProperty('--dsh-reading-axis-px')
            window.dispatchEvent(new CustomEvent('dsh-sora:reading-width-state', {
              detail: { readingWidth: 'standard', readingWidthPx: null },
            }))
            await new Promise((r) => requestAnimationFrame(r))
            window.__PART_H__.commits = 0
            window.__PART_H__.stateEvents = 0
            window.__PART_H__.storageWrites = 0

            const rail = document.querySelector('[data-dsh-reading-rail="right"]')
            const rect = rail.getBoundingClientRect()
            const sx = rect.left + rect.width / 2
            const sy = rect.top + rect.height / 2
            const busyCosts = []
            let midCommits = 0
            let midEvents = 0
            let midWrites = 0

            rail.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: sx, clientY: sy,
            }))
            for (let i = 1; i <= 42; i++) {
              const offset = i <= 21 ? i * 6 : (42 - i) * 6
              const cx = sx + offset
              await new Promise((r) => requestAnimationFrame(r))
              window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: cx - 1, clientY: sy }))
              window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: cx, clientY: sy }))
              const ms = await new Promise((resolve) => {
                requestAnimationFrame(() => {
                  const t0 = performance.now()
                  const ch = new MessageChannel()
                  ch.port1.onmessage = () => resolve(performance.now() - t0)
                  ch.port2.postMessage(null)
                })
              })
              busyCosts.push(ms)
              if (i === 21) {
                midCommits = window.__PART_H__.commits
                midEvents = window.__PART_H__.stateEvents
                midWrites = window.__PART_H__.storageWrites
              }
            }
            window.dispatchEvent(new PointerEvent('pointerup', {
              bubbles: true, pointerId: 1, clientX: sx + 80, clientY: sy,
            }))
            await new Promise((r) => requestAnimationFrame(r))
            busyCosts.sort((a, b) => a - b)
            const p95 = busyCosts[Math.min(busyCosts.length - 1, Math.ceil(0.95 * busyCosts.length) - 1)]
            return {
              p95,
              midCommits,
              midEvents,
              midWrites,
              finalCommits: window.__PART_H__.commits,
              finalProseWidth: Math.round(document.getElementById('h-prose').getBoundingClientRect().width),
            }
          })
        }

        const perf1x = await measureDragPerf(1)
        assert.equal(perf1x.midCommits, 0, '1x drag must emit 0 commits mid-drag')
        assert.equal(perf1x.midEvents, 0, '1x drag must emit 0 reading-width state events mid-drag')
        assert.equal(perf1x.midWrites, 0, '1x drag must perform 0 localStorage writes mid-drag')
        assert.equal(perf1x.finalCommits, 1, '1x drag must commit exactly once on pointerup')
        assert.equal(perf1x.finalProseWidth, 920)
        assert.ok(perf1x.p95 <= 8, `1x CPU 60-msg drag p95 must be <= 8ms (got ${perf1x.p95.toFixed(2)}ms)`)

        const perf6x = await measureDragPerf(6)
        assert.equal(perf6x.midCommits, 0, '6x drag must emit 0 commits mid-drag')
        assert.equal(perf6x.midEvents, 0, '6x drag must emit 0 reading-width state events mid-drag')
        assert.equal(perf6x.midWrites, 0, '6x drag must perform 0 localStorage writes mid-drag')
        assert.equal(perf6x.finalCommits, 1, '6x drag must commit exactly once on pointerup')
        assert.equal(perf6x.finalProseWidth, 920)
        assert.ok(perf6x.p95 <= 16, `6x CPU VDI 60-msg drag p95 must be <= 16ms (got ${perf6x.p95.toFixed(2)}ms)`)

        await pageH.evaluate(() => window.__PART_H__.ctrl?.dispose())
        await ctxH.close()
      }
    } finally {
      if (browser) await browser.close()
      if (staticServer) await new Promise((r) => staticServer.close(r))
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })
})

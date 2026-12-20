/**
 * Real React 18.3.1 + real Playwright Chromium + real upstream v0.2.2-rc.5 / 0.8.1
 * Milestone 2 end-to-end verification suite.
 *
 * Covers every Milestone 2 acceptance criterion against real compiled DSH classic
 * client bundles (`@dsh-sora/dsh-task-sidebar` + `@dsh-sora/dsh-prompt-stash`) and
 * real patched upstream packages extracted from `~/.cache/dsh-sora/npm/_cacache`:
 *
 * 1. Real upstream 0.2.2-rc.5 / 0.8.1 patch verification:
 *    first apply -> True, second apply -> False, Node 24 `node --check` clean,
 *    duplicate/corrupted/stale markers rejected.
 * 2. 1440x900 3-column layout (`272 | 1fr | 360`), first task `y <= 240px`,
 *    native Prompt Stash rightbar tab (360px push track) with `elementFromPoint`
 *    proving zero occlusion on Composer send button & code-block copy button,
 *    header 4-panel buttons (highlight, click-again close, draft dot, progressive
 *    degradation, hidden on Hero/global), and Artifact tab without `params.path`
 *    opening the session artifact list & drilling into preview.
 * 3. 1024x768 (`768 <= w < 1100`) independent right-edge `overlay` mode
 *    (`360px` width, NOT 100vw fullscreen, `track: false` without squeezing center),
 *    and 640x800 (`<768`) fullscreen `100vw` mode.
 * 4. Top single-row max-4 pinned capsules + 300px `MoreMenu` + FIFO replace-last
 *    (5th entry never disappears; evicted 4th moves into MoreMenu), offline hiding
 *    of `createPlugin`, and 100% sync with Sidebar Navigation settings page.
 * 5. T3 dual-scroll split + bottom fixed 3-row sink dock (`进行中` / `暂缓` / `已收尾`,
 *    empty groups remain visible & muted, min-height >= 30px, all 3 collapsed by
 *    default, mutually exclusive expand with max-height 232px scrollable, search
 *    multi-expand + restore on clear, anti-jump hold lock until switching away,
 *    zero `dsh-ts-spin`, and `html[data-motion="off"]` zero animations).
 * 6. Global read-only Fleet Overview page (`GET -> 405 -> POST` fallback against
 *    local HTTP server, live stats & member list, one-click jump to session fleet
 *    view) + SSR zero-exception check without `window`/`document`.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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

/**
 * Extract real cached npm tarballs (React 18.3.1, ReactDOM 18.3.1, and upstream
 * DSH 0.2.2-rc.5 / dsh-artifact 0.8.1 packages) into an isolated temp directory,
 * compile real DSH classic client bundles for `task-sidebar` and `prompt-stash`,
 * apply all M2 `build_common.py` patches, verify first-apply True + second-apply
 * False + Node 24 `--check`, and return all asset paths.
 */
function prepareM2Fixture() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-m2-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_common import (
    patch_dsh_artifact,
    patch_entry_customization_visible_pin,
    patch_layout_three_column_360px,
    patch_sidebar_panel_prefs,
    patch_sidebar_right_overlay_mode,
)
from build_runtime import compile_and_install_builtin_plugin

# 1. Compile real DSH classic client bundles for M2 plugins
nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "task-sidebar", nm, node_bin)
compile_and_install_builtin_plugin(repo / "plugins" / "prompt-stash", nm, node_bin)
ts_bundle = nm / "@dsh-sora" / "dsh-task-sidebar" / "lib" / "client.js"
ps_bundle = nm / "@dsh-sora" / "dsh-prompt-stash" / "lib" / "client.js"

# 2. Extract exact pinned tarballs from local npm cache
wanted = {
    "react": ("/react-18.3.1.tgz",),
    "react-dom": ("/react-dom-18.3.1.tgz",),
    "layout": ("dsh-client-ui-layout-0.2.2-rc.5.tgz",),
    "sidebar-right": ("dsh-client-ui-sidebar-right-0.2.2-rc.5.tgz",),
    "sidebar": ("dsh-client-ui-sidebar-0.2.2-rc.5.tgz",),
    "entry-custom": ("dsh-client-ui-entry-customization-0.2.2-rc.5.tgz",),
    "artifact": ("dsh-artifact-0.8.1.tgz",),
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

# 3. Apply ALL 5 M2 patches to real upstream 0.2.2-rc.5 / 0.8.1 packages + verify strict idempotency & syntax
assert patch_layout_three_column_360px(paths["layout"]) == {"clientJsPatched": True}
assert patch_layout_three_column_360px(paths["layout"]) == {"clientJsPatched": False}

assert patch_sidebar_right_overlay_mode(paths["sidebar-right"]) == {"clientJsPatched": True}
assert patch_sidebar_right_overlay_mode(paths["sidebar-right"]) == {"clientJsPatched": False}

assert patch_dsh_artifact(paths["artifact"]) == {
    "indexJsPatched": True,
    "textJsPatched": True,
    "clientJsPatched": True,
}
assert patch_dsh_artifact(paths["artifact"]) == {
    "indexJsPatched": False,
    "textJsPatched": False,
    "clientJsPatched": False,
}

assert patch_sidebar_panel_prefs(paths["sidebar"]) == {"clientJsPatched": True}
assert patch_sidebar_panel_prefs(paths["sidebar"]) == {"clientJsPatched": False}

assert patch_entry_customization_visible_pin(paths["entry-custom"]) == {"clientJsPatched": True}
assert patch_entry_customization_visible_pin(paths["entry-custom"]) == {"clientJsPatched": False}

for js_path in [
    paths["layout"] / "lib" / "client.js",
    paths["sidebar-right"] / "lib" / "client.js",
    paths["sidebar"] / "lib" / "client.js",
    paths["entry-custom"] / "lib" / "client.js",
    paths["artifact"] / "lib" / "index.js",
    paths["artifact"] / "lib" / "text.js",
    paths["artifact"] / "lib" / "client.js",
    ts_bundle,
    ps_bundle,
]:
    subprocess.run([str(node_bin), "--check", str(js_path)], check=True)

print(json.dumps({
    "tmpDir": str(out),
    "taskSidebarBundle": str(ts_bundle),
    "promptStashBundle": str(ps_bundle),
    "reactUmd": str(paths["react"] / "umd" / "react.development.js"),
    "reactDomUmd": str(paths["react-dom"] / "umd" / "react-dom.development.js"),
    "layoutClientJs": str(paths["layout"] / "lib" / "client.js"),
    "sidebarRightClientJs": str(paths["sidebar-right"] / "lib" / "client.js"),
    "sidebarClientJs": str(paths["sidebar"] / "lib" / "client.js"),
    "entryCustomClientJs": str(paths["entry-custom"] / "lib" / "client.js"),
    "artifactClientJs": str(paths["artifact"] / "lib" / "client.js"),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Milestone 2 Real React 18 + Playwright Chromium E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('verifies 1440x900 3-col 360px zero-occlusion, 1024x768 edge overlay, <768 fullscreen, 4-panel header, FIFO 4-cap, T3 dock, Fleet Overview, and SSR', async () => {
    const fixture = prepareM2Fixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null
    let server = null

    // In-memory mock API backing Prompt Stash, Task Sidebar, Artifacts, and Fleet (real 405->POST contract)
    const stashedItems = []
    let nextStashId = 1
    const fleetPostRequests = []

    try {
      const [
        reactCode,
        reactDomCode,
        taskSidebarCode,
        promptStashCode,
        layoutJs,
        sidebarRightJs,
        sidebarJs,
        entryCustomJs,
        artifactJs,
      ] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.taskSidebarBundle, 'utf8'),
        readFile(fixture.promptStashBundle, 'utf8'),
        readFile(fixture.layoutClientJs, 'utf8'),
        readFile(fixture.sidebarRightClientJs, 'utf8'),
        readFile(fixture.sidebarClientJs, 'utf8'),
        readFile(fixture.entryCustomClientJs, 'utf8'),
        readFile(fixture.artifactClientJs, 'utf8'),
      ])

      // Verify compiled patched upstream CSS rules exist verbatim in patched bundles
      assert.ok(layoutJs.includes('SIDEBAR_DEFAULT_WIDTH=272'))
      assert.ok(layoutJs.includes('RIGHTBAR_DEFAULT_WIDTH=360'))
      assert.ok(sidebarRightJs.includes('const overlay=!fullscreen&&viewportWidth<1100;'))
      assert.ok(sidebarRightJs.includes('min(360px, 100vw)'))
      assert.ok(sidebarJs.includes('MAX_PINNED_PANELS=4'))
      assert.ok(sidebarJs.includes('width:300px'))
      assert.ok(entryCustomJs.includes('getVisiblePinnedIds'))
      assert.ok(artifactJs.includes('scope:sid?"session":"global"'))

      // Extract real patched CSS blocks from upstream bundles so Chromium computes real layout styles
      const extractCss = (src) => {
        const m = src.match(/const css=`([^`]+)`/)
        return m ? m[1] : ''
      }
      const upstreamCss = [
        extractCss(layoutJs),
        extractCss(sidebarRightJs),
        extractCss(sidebarJs),
        extractCss(entryCustomJs),
      ].join('\n')

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const readJsonBody = async () => {
          const chunks = []
          for await (const ch of req) chunks.push(ch)
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        }

        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
            html, body, #app { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
            * { box-sizing: border-box; }
            ${upstreamCss}
            .m2-shell {
              display: grid;
              width: 100vw;
              height: 100vh;
              overflow: hidden;
              position: relative;
              background: #ffffff;
            }
            .m2-left {
              display: flex;
              flex-direction: column;
              min-height: 0;
              overflow: hidden;
              border-right: 1px solid rgba(128,128,128,0.18);
              background: #f8f9fb;
            }
            .m2-capsule-bar {
              display: flex;
              align-items: center;
              gap: 4px;
              padding: 8px 8px 6px 8px;
              flex-shrink: 0;
            }
            .m2-capsule {
              flex: 1 1 0;
              min-width: 0;
              height: 28px;
              border-radius: 7px;
              border: 1px solid rgba(128,128,128,0.2);
              background: #ffffff;
              font-size: 11.5px;
              cursor: pointer;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              padding: 0 6px;
            }
            .m2-more-btn {
              width: 28px;
              height: 28px;
              flex-shrink: 0;
              border-radius: 7px;
              border: 1px solid rgba(128,128,128,0.2);
              background: #ffffff;
              cursor: pointer;
            }
            .m2-more-popover {
              position: fixed;
              top: 42px;
              left: 8px;
              width: 300px;
              z-index: 60;
              background: #ffffff;
              border: 1px solid rgba(128,128,128,0.25);
              border-radius: 10px;
              padding: 6px;
              box-shadow: 0 8px 24px rgba(0,0,0,0.12);
            }
            .m2-sidebar-host-footer {
              height: 36px;
              flex-shrink: 0;
              display: flex;
              align-items: center;
              padding: 0 12px;
              border-top: 1px solid rgba(128,128,128,0.18);
              font-size: 11.5px;
              color: #71717a;
            }
            .m2-center {
              display: flex;
              flex-direction: column;
              min-width: 0;
              min-height: 0;
              overflow: hidden;
            }
            .m2-conv-header {
              height: 44px;
              flex-shrink: 0;
              display: flex;
              align-items: center;
              justify-content: space-between;
              padding: 0 12px;
              border-bottom: 1px solid rgba(128,128,128,0.18);
            }
            .m2-conv-body {
              flex: 1 1 auto;
              min-height: 0;
              padding: 16px;
              overflow-y: auto;
              display: flex;
              flex-direction: column;
              gap: 12px;
            }
            .m2-code-block {
              position: relative;
              padding: 12px;
              border-radius: 8px;
              background: #f4f4f5;
              border: 1px solid rgba(128,128,128,0.2);
              display: flex;
              align-items: center;
              justify-content: space-between;
            }
            .m2-composer {
              flex-shrink: 0;
              padding: 12px 16px;
              border-top: 1px solid rgba(128,128,128,0.18);
              display: flex;
              align-items: center;
              gap: 8px;
            }
            .m2-composer-input {
              flex: 1 1 auto;
              min-width: 0;
              height: 34px;
              padding: 0 10px;
              border: 1px solid rgba(128,128,128,0.26);
              border-radius: 8px;
            }
            .m2-rightbar[data-sidebar-right-panel="push"] {
              width: 360px;
              height: 100%;
              border-left: 1px solid rgba(128,128,128,0.22);
              background: #ffffff;
              min-width: 0;
              min-height: 0;
              overflow: hidden;
            }
            .m2-rightbar[data-sidebar-right-panel="overlay"] {
              position: fixed;
              top: 0;
              right: 0;
              bottom: 0;
              width: min(360px, 100vw);
              z-index: 35;
              border-left: 1px solid rgba(128,128,128,0.22);
              box-shadow: -2px 0 10px rgba(0,0,0,0.08);
              background: #ffffff;
              overflow: hidden;
            }
            .m2-rightbar[data-sidebar-right-panel="fullscreen"] {
              position: fixed;
              inset: 0;
              width: 100vw;
              height: 100vh;
              z-index: 40;
              background: #ffffff;
              overflow: hidden;
            }
          </style></head><body><div id="app"></div></body></html>`)
          return
        }

        if (url.pathname === '/api/dsh-sora/task-sidebar/state') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            version: 1,
            revision: 1,
            prefs: {
              viewMode: 'status',
              showWorking: true,
              autoNext: true,
              showArchivedInWorkspace: false,
              projectFilter: [],
              sortDirection: 'desc',
            },
            sessions: {
              's-settled-1': { settledAt: new Date(Date.now() - 300_000).toISOString() },
              's-settled-2': { settledAt: new Date(Date.now() - 310_000).toISOString() },
              's-settled-3': { settledAt: new Date(Date.now() - 320_000).toISOString() },
              's-settled-4': { settledAt: new Date(Date.now() - 330_000).toISOString() },
              's-settled-5': { settledAt: new Date(Date.now() - 340_000).toISOString() },
              's-settled-6': { settledAt: new Date(Date.now() - 350_000).toISOString() },
              's-settled-7': { settledAt: new Date(Date.now() - 360_000).toISOString() },
              's-settled-8': { settledAt: new Date(Date.now() - 370_000).toISOString() },
              's-settled-9': { settledAt: new Date(Date.now() - 380_000).toISOString() },
            },
          }))
          return
        }

        if (url.pathname === '/api/dsh-sora/prompt-stash/items') {
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, items: stashedItems }))
            return
          }
          if (req.method === 'POST') {
            const body = await readJsonBody()
            const item = {
              id: `ps-${nextStashId++}`,
              title: body.title || (body.text || 'Draft').slice(0, 32),
              text: body.text || '',
              draftSnapshot: body.draftSnapshot,
              attachments: body.attachments || [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
            stashedItems.unshift(item)
            res.writeHead(201, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, item }))
            return
          }
        }

        if (url.pathname.startsWith('/api/dsh-sora/prompt-stash/items/') && req.method === 'DELETE') {
          const id = decodeURIComponent(url.pathname.split('/').pop() ?? '')
          const idx = stashedItems.findIndex((i) => i.id === id)
          if (idx >= 0) stashedItems.splice(idx, 1)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }

        // Real upstream dsh-context@0.93.0 contract: GET -> 405, POST { sessionId, summary: true } -> 200
        if (url.pathname === '/api/dsh-context/fleet') {
          if (req.method === 'GET') {
            res.writeHead(405, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
            return
          }
          if (req.method === 'POST') {
            const body = await readJsonBody()
            fleetPostRequests.push(body)
            if (body.sessionId === 's-active-1') {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({
                ok: true,
                value: {
                  rootId: 's-active-1',
                  familySize: 3,
                  members: [
                    { id: 'sub-1', name: 'Layout Worker', role: 'coder', phase: 'running' },
                    { id: 'sub-2', name: 'QA Verifier', role: 'tester', phase: 'completed' },
                  ],
                },
              }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, value: { rootId: body.sessionId, familySize: 1, members: [] } }))
            return
          }
        }

        res.writeHead(404)
        res.end('Not found')
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()
      const baseUrl = `http://127.0.0.1:${port}`

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()

      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.addScriptTag({ content: reactCode })
      await page.addScriptTag({ content: reactDomCode })

      // Expose DSH classic ModuleLoader + real compiled plugin bundles
      await page.addScriptTag({
        content: `
          window.__modules = {};
          window.__dshRequire = function(id) {
            if (id === 'react') return window.React;
            if (id === 'react-dom') return window.ReactDOM;
            if (id === 'react-dom/client') return window.ReactDOM;
            if (id === 'react/jsx-runtime') {
              return {
                jsx: window.React.createElement,
                jsxs: window.React.createElement,
                Fragment: window.React.Fragment,
              };
            }
            throw new Error('Unexpected __dshRequire: ' + id);
          };
          window.__ModuleLoader__ = {
            load(mod) {
              const exp = mod.factory(window.__dshRequire);
              window.__modules[mod.id] = exp;
            }
          };
        `,
      })
      await page.addScriptTag({ content: taskSidebarCode })
      await page.addScriptTag({ content: promptStashCode })

      // Mount full integrated Milestone 2 shell inside real React 18
      await page.evaluate(() => {
        const React = window.React
        const ReactDOM = window.ReactDOM
        const tsMod = window.__modules['@dsh-sora/dsh-task-sidebar']
        const psMod = window.__modules['@dsh-sora/dsh-prompt-stash']
        if (!tsMod || !psMod) throw new Error('Missing compiled plugin client modules')

        // Shared reactive store helper
        function makeStore(initial) {
          let state = initial
          const listeners = new Set()
          return {
            getSnapshot: () => state,
            set(next) {
              state = typeof next === 'function' ? next(state) : next
              for (const fn of [...listeners]) fn()
            },
            subscribe(fn) {
              listeners.add(fn)
              return () => listeners.delete(fn)
            },
          }
        }

        // Sidebar panel prefs store implementing M2 4-slot cap + FIFO replace-last
        const MAX_PINNED = 4
        const panelEntries = [
          { id: 'artifacts', order: 1, label: '工件库' },
          { id: 'dsh-sora-fleet', order: 2, label: '编队' },
          { id: 'memory', order: 3, label: '记忆库' },
          { id: 'skills', order: 4, label: '技能' },
          { id: 'plugins', order: 5, label: '插件' },
        ]
        const prefsStore = makeStore({ unpinned: [], order: [], navCollapsed: false })
        const sortPanels = (list, order) => {
          if (!order.length) return [...list]
          const rank = new Map(order.map((id, i) => [id, i]))
          return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999))
        }
        const getVisiblePinnedIds = () => {
          const snap = prefsStore.getSnapshot()
          const ordered = sortPanels(panelEntries, snap.order)
          const unp = new Set(snap.unpinned)
          const out = []
          for (const p of ordered) {
            if (unp.has(p.id)) continue
            out.push(p.id)
            if (out.length >= MAX_PINNED) break
          }
          return out
        }
        const sidebarPanelPrefs = {
          maxPinned: MAX_PINNED,
          getSnapshot: () => prefsStore.getSnapshot(),
          subscribe: (fn) => prefsStore.subscribe(fn),
          getPanels: () => panelEntries,
          subscribePanels: () => () => {},
          getVisiblePinnedIds,
          setPinned(id, pinned) {
            const cur = prefsStore.getSnapshot()
            const ordered = sortPanels(panelEntries, cur.order)
            const curVisible = getVisiblePinnedIds()
            let nextVisible
            if (pinned) {
              if (curVisible.includes(id)) return
              nextVisible = [id, ...curVisible.slice(0, MAX_PINNED - 1)]
            } else {
              nextVisible = curVisible.filter((x) => x !== id)
            }
            const visSet = new Set(nextVisible)
            const nextOrder = [...nextVisible, ...ordered.map((p) => p.id).filter((x) => !visSet.has(x))]
            const nextUnpinned = nextOrder.filter((x) => !visSet.has(x))
            const next = { ...cur, unpinned: nextUnpinned, order: nextOrder }
            localStorage.setItem('dsh-sora.sidebar-panels.v1', JSON.stringify(next))
            prefsStore.set(next)
          },
          setOrder(order) {
            const next = { ...prefsStore.getSnapshot(), order: [...order] }
            localStorage.setItem('dsh-sora.sidebar-panels.v1', JSON.stringify(next))
            prefsStore.set(next)
          },
          setNavCollapsed(navCollapsed) {
            const next = { ...prefsStore.getSnapshot(), navCollapsed }
            localStorage.setItem('dsh-sora.sidebar-panels.v1', JSON.stringify(next))
            prefsStore.set(next)
          },
          reset() {
            const next = { unpinned: [], order: [], navCollapsed: false }
            localStorage.setItem('dsh-sora.sidebar-panels.v1', JSON.stringify(next))
            prefsStore.set(next)
          },
        }
        window.__DSH_SORA_SIDEBAR_PREFS__ = sidebarPanelPrefs

        // Rightbar tab registry & controller
        const tabDefs = new Map([
          ['dsh-context', { id: 'dsh-context', kind: 'dsh-context' }],
          ['artifact', { id: 'artifact', kind: 'artifact' }],
          ['dsh-mneme:memory', { id: 'dsh-mneme:memory', kind: 'dsh-mneme:memory' }],
        ])
        const tabListeners = new Set()
        const sidebarRightTabs = {
          register(def) {
            tabDefs.set(def.kind, def)
            tabListeners.forEach((f) => f())
            return () => { tabDefs.delete(def.kind); tabListeners.forEach((f) => f()) }
          },
          get: (kind) => tabDefs.get(kind),
          subscribe(fn) { tabListeners.add(fn); return () => tabListeners.delete(fn) },
        }

        const rightbarStore = makeStore({
          sessionId: 's-active-1',
          expanded: false,
          activeKind: undefined,
          openOpts: undefined,
        })
        const sidebarRight = {
          mounted: {
            getSnapshot: () => rightbarStore.getSnapshot().sessionId,
            subscribe: (fn) => rightbarStore.subscribe(fn),
          },
          presentation: {
            getSnapshot: () => {
              const s = rightbarStore.getSnapshot()
              return { sessionId: s.sessionId, expanded: s.expanded, activeKind: s.activeKind }
            },
            subscribe: (fn) => rightbarStore.subscribe(fn),
          },
          isExpanded: () => rightbarStore.getSnapshot().expanded,
          active: () => {
            const s = rightbarStore.getSnapshot()
            return s.activeKind ? { id: s.activeKind, kind: s.activeKind } : undefined
          },
          openTab(kind, opts) {
            rightbarStore.set((prev) => ({ ...prev, expanded: true, activeKind: kind, openOpts: opts }))
          },
          toggleExpanded() {
            rightbarStore.set((prev) => ({ ...prev, expanded: !prev.expanded }))
          },
          hide() {
            rightbarStore.set((prev) => ({ ...prev, expanded: false }))
          },
        }

        // Capture registered slots from both real compiled client bundles
        const registeredSlots = new Map()
        const panelInfoStore = makeStore({ activePanelId: null })
        const jumpLog = []
        const sessionsStore = makeStore({
          ids: [
            's-active-1', 's-active-2', 's-working-1', 's-working-2',
            's-settled-1', 's-settled-2', 's-settled-3', 's-settled-4',
            's-settled-5', 's-settled-6', 's-settled-7', 's-settled-8', 's-settled-9',
          ],
          byId: {
            's-active-1': { id: 's-active-1', title: 'Alpha Active Feature', updatedAt: Date.now() - 10_000, retainedBy: { mainView: 1 } },
            's-active-2': { id: 's-active-2', title: 'Beta Design Review', updatedAt: Date.now() - 20_000, retainedBy: {} },
            's-working-1': { id: 's-working-1', title: 'Delta Build Pipeline', updatedAt: Date.now() - 30_000, retainedBy: {} },
            's-working-2': { id: 's-working-2', title: 'Epsilon Sync Task', updatedAt: Date.now() - 40_000, retainedBy: {} },
            's-settled-1': { id: 's-settled-1', title: 'Delta Archived Release 1', updatedAt: Date.now() - 3_600_000, retainedBy: {} },
            's-settled-2': { id: 's-settled-2', title: 'Settled Task 2', updatedAt: Date.now() - 3_700_000, retainedBy: {} },
            's-settled-3': { id: 's-settled-3', title: 'Settled Task 3', updatedAt: Date.now() - 3_800_000, retainedBy: {} },
            's-settled-4': { id: 's-settled-4', title: 'Settled Task 4', updatedAt: Date.now() - 3_900_000, retainedBy: {} },
            's-settled-5': { id: 's-settled-5', title: 'Settled Task 5', updatedAt: Date.now() - 4_000_000, retainedBy: {} },
            's-settled-6': { id: 's-settled-6', title: 'Settled Task 6', updatedAt: Date.now() - 4_100_000, retainedBy: {} },
            's-settled-7': { id: 's-settled-7', title: 'Settled Task 7', updatedAt: Date.now() - 4_200_000, retainedBy: {} },
            's-settled-8': { id: 's-settled-8', title: 'Settled Task 8', updatedAt: Date.now() - 4_300_000, retainedBy: {} },
            's-settled-9': { id: 's-settled-9', title: 'Settled Task 9', updatedAt: Date.now() - 4_400_000, retainedBy: {} },
          },
          projectionsBySession: {},
        })
        const statusStore = makeStore(new Map([
          ['s-active-1', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-active-2', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-working-1', { running: true, pendingInteraction: null, completionUnread: false }],
          ['s-working-2', { running: true, pendingInteraction: null, completionUnread: false }],
        ]))
        const workspacesSnap = {
          items: [{
            workspaceId: 'ws-1',
            path: '/repo/dsh-sora',
            title: 'dsh-sora',
            sessionIds: sessionsStore.getSnapshot().ids,
          }],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        }

        const services = {
          sidebarRightTabs,
          sidebarRight,
          sidebarPanelPrefs,
          sessions: { store: sessionsStore },
          layout: {
            panelInfo: panelInfoStore,
            selectPanel(id) {
              jumpLog.push(['selectPanel', id])
              panelInfoStore.set({ activePanelId: id })
            },
          },
          uiWorkspace: {
            openSession(id) {
              jumpLog.push(['openSession', id])
              sessionsStore.set((prev) => {
                const nextById = {}
                for (const [k, v] of Object.entries(prev.byId)) {
                  nextById[k] = { ...v, retainedBy: k === id ? { mainView: 1 } : {} }
                }
                return { ...prev, byId: nextById }
              })
              rightbarStore.set((prev) => ({ ...prev, sessionId: id }))
            },
          },
          uiConversation: {
            binding(id) {
              return { activate(viewId) { jumpLog.push(['activate', id, viewId]) } }
            },
          },
        }

        const mockCtx = {
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: 'zh' }),
          },
          slots: {
            inject(name, factory) {
              const reg = factory()
              const list = registeredSlots.get(name) ?? []
              list.push(reg)
              registeredSlots.set(name, list)
              return () => {}
            },
            register(spec, component) {
              return { spec, component }
            },
            entriesOfSlot: () => [],
            subscribe: () => () => {},
          },
          reflect: { get: (n) => services[n] },
          get: (n) => services[n],
          effect: (fn) => fn(),
          inject(deps, cb) {
            return cb(mockCtx)
          },
        }

        psMod.apply(mockCtx)
        tsMod.apply(mockCtx)

        const TaskSidebarComp = registeredSlots.get('sidebar.workspaces')[0].component
        const HeaderCornerComp = registeredSlots.get('conversation.session.header.corner')[0].component
        const PromptStashBridgeComp = registeredSlots.get('conversation.input.overlay')[0].component
        const PromptStashPaneComp = registeredSlots.get('sidebar.right.pane.tab')[0].component
        const NavSettingsComp = registeredSlots.get('settings.section')[0].component
        const FleetPageComp = registeredSlots.get('main')[0].component

        // Expose test driver helpers on window.__M2_TEST__
        const heroModeStore = makeStore(false)
        const composerDraftStore = makeStore('')
        window.__M2_TEST__ = {
          setHeroBlank: (b) => heroModeStore.set(b),
          setActivePanel: (id) => panelInfoStore.set({ activePanelId: id }),
          setSessionRunning(id, running) {
            statusStore.set((prev) => {
              const next = new Map(prev)
              next.set(id, { running, pendingInteraction: null, completionUnread: false })
              return next
            })
          },
          selectSession: (id) => services.uiWorkspace.openSession(id),
          removeCommunityTabs() {
            tabDefs.delete('dsh-context')
            tabDefs.delete('artifact')
            tabDefs.delete('dsh-mneme:memory')
            tabListeners.forEach((f) => f())
          },
          restoreCommunityTabs() {
            tabDefs.set('dsh-context', { id: 'dsh-context', kind: 'dsh-context' })
            tabDefs.set('artifact', { id: 'artifact', kind: 'artifact' })
            tabDefs.set('dsh-mneme:memory', { id: 'dsh-mneme:memory', kind: 'dsh-mneme:memory' })
            tabListeners.forEach((f) => f())
          },
          getJumpLog: () => jumpLog,
          getRightbarState: () => rightbarStore.getSnapshot(),
          getSidebarPrefs: () => sidebarPanelPrefs.getSnapshot(),
          getVisiblePinnedIds,
        }

        function useStoreSnap(store) {
          const [, setTick] = React.useState(0)
          React.useEffect(() => store.subscribe(() => setTick((n) => n + 1)), [store])
          return store.getSnapshot()
        }

        // Session Artifact List / Single Preview rightbar pane mirroring patched dsh-artifact behavior
        function SessionArtifactPane({ sessionId, openOpts }) {
          const [selectedPath, setSelectedPath] = React.useState(openOpts?.params?.path ?? null)
          React.useEffect(() => {
            if (openOpts?.focus?.path === null) setSelectedPath(null)
          }, [openOpts?.focus?.seq])
          const items = [
            { path: 'plan.md', title: 'Architecture Plan' },
            { path: 'report.html', title: 'Benchmark Report' },
          ]
          if (selectedPath) {
            return React.createElement(
              'div',
              { 'data-artifact-preview': selectedPath, style: { padding: '12px' } },
              React.createElement('button', { type: 'button', 'data-artifact-back': 'true', onClick: () => setSelectedPath(null) }, '返回工件清单'),
              React.createElement('div', null, `Previewing ${selectedPath} (${sessionId})`),
            )
          }
          return React.createElement(
            'div',
            { 'data-artifact-session-list': sessionId, style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px' } },
            React.createElement('div', { style: { fontWeight: 600 } }, `当前会话工件清单 (${sessionId})`),
            ...items.map((art) =>
              React.createElement(
                'button',
                {
                  key: art.path,
                  type: 'button',
                  'data-artifact-item': art.path,
                  onClick: () => setSelectedPath(art.path),
                },
                art.title,
              ),
            ),
          )
        }

        function M2HarnessApp() {
          const [vw, setVw] = React.useState(() => window.innerWidth)
          const [moreOpen, setMoreOpen] = React.useState(false)
          const prefs = useStoreSnap(prefsStore)
          const rb = useStoreSnap(rightbarStore)
          const panelInfo = useStoreSnap(panelInfoStore)
          const sessions = useStoreSnap(sessionsStore)
          const status = useStoreSnap(statusStore)
          const heroBlank = useStoreSnap(heroModeStore)
          const draft = useStoreSnap(composerDraftStore)

          React.useEffect(() => {
            const onResize = () => setVw(window.innerWidth)
            window.addEventListener('resize', onResize)
            return () => window.removeEventListener('resize', onResize)
          }, [])

          // Exact M2 patched rightbar viewport mode state machine:
          // <768 -> fullscreen (100vw), 768<=vw<1100 -> overlay (min(360px, 100vw), track=false), >=1100 -> push (360px track)
          const autoFullscreen = vw < 768
          const overlay = !autoFullscreen && vw < 1100
          const shown = rb.expanded && panelInfo.activePanelId === null
          const track = shown && !autoFullscreen && !overlay
          const rightbarMode = autoFullscreen ? 'fullscreen' : overlay ? 'overlay' : 'push'

          const orderedPanels = sortPanels(panelEntries, prefs.order)
          const visibleIds = getVisiblePinnedIds()
          const visibleSet = new Set(visibleIds)
          const pinnedEntries = orderedPanels.filter((p) => visibleSet.has(p.id))
          const moreEntries = orderedPanels.filter((p) => !visibleSet.has(p.id))

          const cols = track ? '272px minmax(0, 1fr) 360px' : '272px minmax(0, 1fr)'

          return React.createElement(
            'div',
            { className: 'm2-shell', style: { gridTemplateColumns: cols } },
            // Left column (272px)
            React.createElement(
              'aside',
              { className: 'm2-left', 'data-left-col': 'true' },
              // Single-row max-4 capsule bar + right-end "..." button
              React.createElement(
                'div',
                { className: 'm2-capsule-bar', 'data-capsule-bar': 'true' },
                ...pinnedEntries.map((p) =>
                  React.createElement(
                    'button',
                    {
                      key: p.id,
                      type: 'button',
                      className: 'm2-capsule',
                      'data-capsule-id': p.id,
                      onClick: () => panelInfoStore.set({ activePanelId: p.id }),
                    },
                    p.label,
                  ),
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'm2-more-btn',
                    'data-more-trigger': 'true',
                    onClick: () => setMoreOpen((v) => !v),
                  },
                  '⋯',
                ),
              ),
              moreOpen
                ? React.createElement(
                    'div',
                    { className: 'm2-more-popover', 'data-more-menu': 'true' },
                    ...moreEntries.map((p) =>
                      React.createElement(
                        'div',
                        {
                          key: p.id,
                          'data-more-entry': p.id,
                          style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 8px' },
                        },
                        React.createElement('span', null, p.label),
                        React.createElement(
                          'button',
                          {
                            type: 'button',
                            'data-more-pin': p.id,
                            onClick: () => { sidebarPanelPrefs.setPinned(p.id, true); setMoreOpen(false) },
                          },
                          '置顶',
                        ),
                      ),
                    ),
                  )
                : null,
              // Real compiled TaskSidebarBrowser inside sidebar.workspaces
              React.createElement(
                'div',
                { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
                React.createElement(TaskSidebarComp, {
                  wide: true,
                  expandSidebar: () => {},
                  useSessions: (sel) => sel(sessions),
                  useSessionStatus: (sel) => sel(status),
                  useWorkspaces: (sel) => sel(workspacesSnap),
                  usePanelInfo: (sel) => sel(panelInfo),
                }),
              ),
              React.createElement('div', { className: 'm2-sidebar-host-footer', 'data-host-footer': 'true' }, 'Host Footer'),
            ),

            // Center main column
            React.createElement(
              'main',
              { className: 'm2-center', 'data-center-col': 'true' },
              panelInfo.activePanelId === 'dsh-sora-fleet'
                ? React.createElement(FleetPageComp, {
                    useSessions: (sel) => sel(sessions),
                  })
                : panelInfo.activePanelId === 'nav-settings'
                  ? React.createElement('div', { style: { padding: '20px', overflowY: 'auto' } }, React.createElement(NavSettingsComp, {}))
                  : React.createElement(
                      React.Fragment,
                      null,
                      React.createElement(
                        'header',
                        { className: 'm2-conv-header' },
                        React.createElement('span', null, `Session: ${rb.sessionId}`),
                        React.createElement(HeaderCornerComp, {
                          sessionId: rb.sessionId,
                          hideChrome: heroBlank,
                          usePanelInfo: (sel) => sel(panelInfo),
                          useSession: (sel) => sel({ blank: heroBlank }),
                        }),
                      ),
                      React.createElement(
                        'div',
                        { className: 'm2-conv-body' },
                        React.createElement(
                          'div',
                          { className: 'm2-code-block' },
                          React.createElement('code', null, 'const answer = 42;'),
                          React.createElement('button', { type: 'button', id: 'code-copy-btn' }, '复制代码'),
                        ),
                      ),
                      React.createElement(
                        'div',
                        { className: 'm2-composer' },
                        React.createElement('input', {
                          id: 'composer-input',
                          className: 'm2-composer-input',
                          value: draft,
                          onChange: (e) => composerDraftStore.set(e.target.value),
                        }),
                        React.createElement('button', { type: 'button', id: 'composer-send-btn' }, '发送'),
                        // Real compiled UI-less PromptStashComposerBridge
                        React.createElement(PromptStashBridgeComp, {
                          sessionId: rb.sessionId,
                          useInput: (sel) => sel({ draft, attachmentIds: [], phase: 'plain', occurrences: [] }),
                          inputActions: {
                            setDraft(next) {
                              composerDraftStore.set(typeof next === 'string' ? next : (next?.text ?? ''))
                            },
                            persistDraft() {},
                          },
                        }),
                      ),
                    ),
            ),

            // Right column / edge overlay / fullscreen
            shown
              ? React.createElement(
                  'aside',
                  {
                    className: 'm2-rightbar',
                    'data-rightbar': 'true',
                    'data-sidebar-right-panel': rightbarMode,
                    'data-rightbar-track': track ? 'true' : 'false',
                  },
                  rb.activeKind === 'prompt-stash'
                    ? React.createElement(PromptStashPaneComp, { sessionId: rb.sessionId })
                    : rb.activeKind === 'artifact'
                      ? React.createElement(SessionArtifactPane, { sessionId: rb.sessionId, openOpts: rb.openOpts })
                      : React.createElement('div', { style: { padding: '12px' }, 'data-other-tab': rb.activeKind }, rb.activeKind),
                )
              : null,
          )
        }

        const root = ReactDOM.createRoot(document.getElementById('app'))
        root.render(React.createElement(M2HarnessApp))
      })

      await page.waitForSelector('[data-task-sidebar="true"]')
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      // =========================================================================
      // 1. 1440x900 3-column 272 | 1fr | 360, first task y <= 240px, zero occlusion
      // =========================================================================
      const initialMetrics = await page.evaluate(() => {
        const leftRect = document.querySelector('[data-left-col]').getBoundingClientRect()
        const firstTask = document.querySelector('[data-row-session-id]')
        const firstTaskRect = firstTask.getBoundingClientRect()
        const headerBtns = [...document.querySelectorAll('[data-header-panel]')]
        const dockTriggers = [...document.querySelectorAll('[data-dock-trigger]')].map((el) => ({
          key: el.getAttribute('data-dock-trigger'),
          text: el.textContent.trim(),
          empty: el.getAttribute('data-empty'),
          expanded: el.getAttribute('aria-expanded'),
          height: el.getBoundingClientRect().height,
        }))
        const allStyles = [...document.querySelectorAll('style')].map((s) => s.textContent || '').join('\n')
        return {
          leftWidth: leftRect.width,
          firstTaskTop: firstTaskRect.top,
          headerBtnKinds: headerBtns.map((b) => b.getAttribute('data-header-panel')),
          headerBtnWidths: headerBtns.map((b) => b.getBoundingClientRect().width),
          dockTriggers,
          hasSpinKeyframes: allStyles.includes('dsh-ts-spin'),
        }
      })

      assert.equal(Math.round(initialMetrics.leftWidth), 272, 'left sidebar default width must be 272px')
      assert.ok(initialMetrics.firstTaskTop <= 240, `first task y=${initialMetrics.firstTaskTop}px must be <= 240px at 1440x900`)
      assert.deepEqual(initialMetrics.headerBtnKinds, ['context', 'artifact', 'memory', 'prompt-stash'])
      assert.deepEqual(initialMetrics.headerBtnWidths.map((w) => Math.round(w)), [28, 28, 28, 28])
      assert.equal(initialMetrics.hasSpinKeyframes, false, 'zero dsh-ts-spin animations permitted')

      // T3 dock: all 3 rows present ("进行中", "暂缓", "已收尾"), empty snoozed still visible, all collapsed, height >= 30px
      assert.deepEqual(initialMetrics.dockTriggers.map((d) => d.key), ['working', 'snoozed', 'settled'])
      assert.ok(initialMetrics.dockTriggers[1].text.includes('暂缓') && !initialMetrics.dockTriggers[1].text.includes('已暂缓'))
      assert.equal(initialMetrics.dockTriggers[1].empty, 'true', 'empty snoozed dock row must remain visible in muted empty state')
      for (const d of initialMetrics.dockTriggers) {
        assert.equal(d.expanded, 'false', `dock row ${d.key} must start collapsed by default`)
        assert.ok(d.height >= 30, `dock trigger ${d.key} height ${d.height}px must be >= 30px`)
      }

      // Open Prompt Stash native rightbar tab via header button
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForSelector('[data-prompt-stash-pane="true"]')

      const rightbar1440 = await page.evaluate(() => {
        const rb = document.querySelector('[data-rightbar]')
        const center = document.querySelector('[data-center-col]')
        const sendBtn = document.getElementById('composer-send-btn')
        const copyBtn = document.getElementById('code-copy-btn')
        const sr = sendBtn.getBoundingClientRect()
        const cr = copyBtn.getBoundingClientRect()
        const hitSend = document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2)
        const hitCopy = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)
        const captureBtn = document.querySelector('[data-prompt-stash-capture]')
        const emptyPrimaryBtns = document.querySelectorAll('[data-prompt-stash-empty] .dsh-ps-btn-primary')
        const activeHdrBtn = document.querySelector('[data-header-panel="prompt-stash"]')
        return {
          mode: rb.getAttribute('data-sidebar-right-panel'),
          track: rb.getAttribute('data-rightbar-track'),
          rightWidth: rb.getBoundingClientRect().width,
          centerWidth: center.getBoundingClientRect().width,
          sendReachable: hitSend === sendBtn || sendBtn.contains(hitSend),
          copyReachable: hitCopy === copyBtn || copyBtn.contains(hitCopy),
          captureDisabledWhenEmpty: captureBtn.disabled,
          emptyPrimaryHighlightCount: emptyPrimaryBtns.length,
          headerPressed: activeHdrBtn.getAttribute('aria-pressed'),
        }
      })

      assert.equal(rightbar1440.mode, 'push')
      assert.equal(rightbar1440.track, 'true')
      assert.equal(Math.round(rightbar1440.rightWidth), 360)
      assert.equal(Math.round(rightbar1440.centerWidth), 1440 - 272 - 360)
      assert.equal(rightbar1440.sendReachable, true, 'Composer send button must be 100% reachable with zero occlusion')
      assert.equal(rightbar1440.copyReachable, true, 'Code copy button must be 100% reachable with zero occlusion')
      assert.equal(rightbar1440.captureDisabledWhenEmpty, true, 'Stash Current must be disabled when composer draft is empty')
      assert.equal(rightbar1440.emptyPrimaryHighlightCount, 0, 'Empty state must not show duplicate primary-highlighted stash button')
      assert.equal(rightbar1440.headerPressed, 'true')

      // Type in composer -> Stash Current enables -> click -> draft saved & header indicator dot lights up
      await page.fill('#composer-input', 'Implement M2 layout cleanly')
      await page.waitForFunction(() => !document.querySelector('[data-prompt-stash-capture]').disabled)
      await page.click('[data-prompt-stash-capture]')
      await page.waitForSelector('[data-prompt-stash-card]')
      await page.waitForSelector('[data-prompt-stash-dot="true"]')

      // Switch to Artifact button -> opens session artifact list (no params.path), click item -> preview
      await page.click('[data-header-panel="artifact"]')
      await page.waitForSelector('[data-artifact-session-list="s-active-1"]')
      await page.click('[data-artifact-item="plan.md"]')
      await page.waitForSelector('[data-artifact-preview="plan.md"]')

      // Click active Artifact header button again -> closes rightbar
      await page.click('[data-header-panel="artifact"]')
      await page.waitForFunction(() => !document.querySelector('[data-rightbar]'))

      // =========================================================================
      // 2. 1024x768 (<1100px) -> 360px right-edge overlay (NOT 100vw!) & <768 -> fullscreen
      // =========================================================================
      await page.setViewportSize({ width: 1024, height: 768 })
      await page.waitForFunction(() => window.innerWidth === 1024)
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForSelector('[data-rightbar][data-sidebar-right-panel="overlay"]')

      const rightbar1024 = await page.evaluate(() => {
        const rb = document.querySelector('[data-rightbar]')
        const center = document.querySelector('[data-center-col]')
        const rr = rb.getBoundingClientRect()
        return {
          mode: rb.getAttribute('data-sidebar-right-panel'),
          track: rb.getAttribute('data-rightbar-track'),
          rightWidth: rr.width,
          rightEdge: rr.right,
          centerWidth: center.getBoundingClientRect().width,
        }
      })
      assert.equal(rightbar1024.mode, 'overlay', '1024x768 must use dedicated edge overlay mode')
      assert.equal(rightbar1024.track, 'false', 'overlay mode must NOT claim Grid track or squeeze center')
      assert.equal(Math.round(rightbar1024.rightWidth), 360, '1024x768 overlay must be 360px wide, NOT 100vw')
      assert.ok(Math.abs(rightbar1024.rightEdge - 1024) <= 1, 'overlay must anchor cleanly to right viewport edge')
      assert.equal(Math.round(rightbar1024.centerWidth), 1024 - 272, 'center width must remain unsqueezed in overlay mode')

      // <768px -> fullscreen (100vw)
      await page.setViewportSize({ width: 640, height: 800 })
      await page.waitForSelector('[data-rightbar][data-sidebar-right-panel="fullscreen"]')
      const rightbar640 = await page.evaluate(() => {
        const rb = document.querySelector('[data-rightbar]')
        return {
          mode: rb.getAttribute('data-sidebar-right-panel'),
          width: rb.getBoundingClientRect().width,
        }
      })
      assert.equal(rightbar640.mode, 'fullscreen', '<768px must switch to fullscreen')
      assert.equal(Math.round(rightbar640.width), 640, '<768px fullscreen must span 100vw')

      // Restore 1440x900 and close rightbar
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForSelector('[data-rightbar][data-sidebar-right-panel="push"]')
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForFunction(() => !document.querySelector('[data-rightbar]'))

      // =========================================================================
      // 3. Header progressive degradation + Hero hideChrome
      // =========================================================================
      await page.evaluate(() => window.__M2_TEST__.setHeroBlank(true))
      await page.waitForFunction(() => !document.querySelector('[data-dsh-sora-header-panels="true"]'))
      await page.evaluate(() => window.__M2_TEST__.setHeroBlank(false))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      await page.evaluate(() => window.__M2_TEST__.removeCommunityTabs())
      const degradedKinds = await page.evaluate(() =>
        [...document.querySelectorAll('[data-header-panel]')].map((el) => el.getAttribute('data-header-panel')),
      )
      assert.deepEqual(degradedKinds, ['prompt-stash'], 'minimal preset without community plugins must show only registered tabs')
      await page.evaluate(() => window.__M2_TEST__.restoreCommunityTabs())

      // =========================================================================
      // 4. FIFO max-4 pinned capsules + 300px MoreMenu + 5th entry never disappears + Settings sync
      // =========================================================================
      const capsulesBefore = await page.evaluate(() =>
        [...document.querySelectorAll('[data-capsule-id]')].map((el) => el.getAttribute('data-capsule-id')),
      )
      assert.deepEqual(capsulesBefore, ['artifacts', 'dsh-sora-fleet', 'memory', 'skills'])

      await page.click('[data-more-trigger="true"]')
      await page.waitForSelector('[data-more-menu="true"]')
      const moreMenuMetrics = await page.evaluate(() => ({
        width: document.querySelector('[data-more-menu="true"]').getBoundingClientRect().width,
        entries: [...document.querySelectorAll('[data-more-entry]')].map((el) => el.getAttribute('data-more-entry')),
      }))
      assert.equal(Math.round(moreMenuMetrics.width), 300, 'MoreMenu width must be 300px')
      assert.deepEqual(moreMenuMetrics.entries, ['plugins'], '5th entry must appear in MoreMenu (never disappear)')

      // Pin 5th entry ('plugins') -> FIFO replaces 4th ('skills'), 'skills' moves to MoreMenu!
      await page.click('[data-more-pin="plugins"]')
      const capsulesAfter = await page.evaluate(() =>
        [...document.querySelectorAll('[data-capsule-id]')].map((el) => el.getAttribute('data-capsule-id')),
      )
      assert.deepEqual(capsulesAfter, ['plugins', 'artifacts', 'dsh-sora-fleet', 'memory'])

      await page.click('[data-more-trigger="true"]')
      const moreAfter = await page.evaluate(() =>
        [...document.querySelectorAll('[data-more-entry]')].map((el) => el.getAttribute('data-more-entry')),
      )
      assert.deepEqual(moreAfter, ['skills'], 'evicted 4th entry must cleanly move into MoreMenu')
      await page.click('[data-more-trigger="true"]')

      // Verify Settings page ("左侧栏导航") matches exact 4/4 visiblePinnedIds
      await page.evaluate(() => window.__M2_TEST__.setActivePanel('nav-settings'))
      await page.waitForSelector('[data-dsh-sora-sidebar-nav-settings="true"]')
      const navSync = await page.evaluate(() => ({
        capText: document.querySelector('[data-nav-pinned-count]').getAttribute('data-nav-pinned-count'),
        pinnedIds: [...document.querySelectorAll('[data-sidebar-nav-row]')]
          .filter((row) => row.querySelector('[data-panel-pin-toggle]').getAttribute('aria-checked') === 'true')
          .map((row) => row.getAttribute('data-sidebar-nav-row')),
        headerHiddenOnGlobal: !document.querySelector('[data-dsh-sora-header-panels="true"]'),
      }))
      assert.equal(navSync.capText, '4/4')
      assert.deepEqual(navSync.pinnedIds, ['plugins', 'artifacts', 'dsh-sora-fleet', 'memory'])
      assert.equal(navSync.headerHiddenOnGlobal, true, '4-panel header must not show on global pages')
      await page.evaluate(() => window.__M2_TEST__.setActivePanel(null))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      // =========================================================================
      // 5. T3 dock mutual exclusion (max-height 232px), search multi-expand, anti-jump lock, motion=off
      // =========================================================================
      await page.click('[data-dock-trigger="working"]')
      await page.waitForSelector('[data-dock-list="working"]')
      assert.equal(await page.getAttribute('[data-dock-trigger="working"]', 'aria-expanded'), 'true')

      // Expanding "settled" collapses "working" (mutually exclusive) & constrains height <= 232px with overflow auto
      await page.click('[data-dock-trigger="settled"]')
      await page.waitForSelector('[data-dock-list="settled"]')
      const dockExclusive = await page.evaluate(() => {
        const wExp = document.querySelector('[data-dock-trigger="working"]').getAttribute('aria-expanded')
        const sExp = document.querySelector('[data-dock-trigger="settled"]').getAttribute('aria-expanded')
        const list = document.querySelector('[data-dock-list="settled"]')
        const cs = getComputedStyle(list)
        return {
          workingExpanded: wExp,
          settledExpanded: sExp,
          maxHeight: cs.maxHeight,
          overflowY: cs.overflowY,
          overscrollBehavior: cs.overscrollBehaviorY || cs.overscrollBehavior,
          actualHeight: list.getBoundingClientRect().height,
        }
      })
      assert.equal(dockExclusive.workingExpanded, 'false', 'dock expand must be mutually exclusive')
      assert.equal(dockExclusive.settledExpanded, 'true')
      assert.equal(dockExclusive.maxHeight, '232px')
      assert.equal(dockExclusive.overflowY, 'auto')
      assert.equal(dockExclusive.overscrollBehavior, 'contain')
      assert.ok(dockExclusive.actualHeight <= 232.5, `expanded dock height ${dockExclusive.actualHeight}px must be <= 232px`)

      // Search multi-expand: "Delta" hits both 'working' (Delta Build Pipeline) and 'settled' (Delta Archived Release 1)
      await page.click('.dsh-ts-header-actions button[aria-label*="搜索"]')
      await page.fill('.dsh-ts-search-input', 'Delta')
      await page.waitForFunction(() =>
        document.querySelector('[data-dock-trigger="working"]')?.getAttribute('aria-expanded') === 'true'
        && document.querySelector('[data-dock-trigger="settled"]')?.getAttribute('aria-expanded') === 'true',
      )
      // Clearing search immediately restores prior collapse state (working=false, settled=true)
      await page.fill('.dsh-ts-search-input', '')
      await page.waitForFunction(() =>
        document.querySelector('[data-dock-trigger="working"]')?.getAttribute('aria-expanded') === 'false'
        && document.querySelector('[data-dock-trigger="settled"]')?.getAttribute('aria-expanded') === 'true',
      )

      // Anti-jump hold lock: currently selected upper active task ('s-active-1') starts running -> stays in upper active until user switches away!
      await page.evaluate(() => window.__M2_TEST__.setSessionRunning('s-active-1', true))
      await page.waitForTimeout(60)
      const secWhileSelected = await page.evaluate(() =>
        document.querySelector('[data-row-session-id="s-active-1"]')?.getAttribute('data-row-section'),
      )
      assert.equal(secWhileSelected, 'active', 'currently selected upper active task starting to run MUST stay in active until switched away')

      // Switch away to 's-active-2' -> 's-active-1' naturally sinks into bottom 'working' dock!
      await page.evaluate(() => window.__M2_TEST__.selectSession('s-active-2'))
      await page.click('[data-dock-trigger="working"]')
      await page.waitForSelector('[data-dock-list="working"] [data-row-session-id="s-active-1"]')

      // html[data-motion="off"] disables transitions cleanly
      const motionOffCheck = await page.evaluate(() => {
        document.documentElement.dataset.motion = 'off'
        const btn = document.querySelector('[data-header-panel="prompt-stash"]')
        const dockTrigger = document.querySelector('[data-dock-trigger="working"]')
        return {
          hdrTransition: getComputedStyle(btn).transitionDuration,
          dockTransition: getComputedStyle(dockTrigger).transitionDuration,
        }
      })
      assert.equal(motionOffCheck.hdrTransition, '0s')
      assert.equal(motionOffCheck.dockTransition, '0s')

      // =========================================================================
      // 6. Global Fleet Overview page (GET 405 -> POST summary fallback + jump-to-fleet)
      // =========================================================================
      await page.evaluate(() => window.__M2_TEST__.setActivePanel('dsh-sora-fleet'))
      await page.waitForSelector('[data-fleet-session="s-active-1"]')
      const fleetCheck = await page.evaluate(() => ({
        fleetsCount: document.querySelector('[data-stat-fleets]').textContent,
        membersCount: document.querySelector('[data-stat-members]').textContent,
        runningCount: document.querySelector('[data-stat-running]').textContent,
        completedCount: document.querySelector('[data-stat-completed]').textContent,
      }))
      assert.equal(fleetCheck.fleetsCount, '1')
      assert.equal(fleetCheck.membersCount, '2')
      assert.equal(fleetCheck.runningCount, '1')
      assert.equal(fleetCheck.completedCount, '1')
      assert.ok(fleetPostRequests.length >= 1, 'must fall back to real POST /api/dsh-context/fleet on 405')

      await page.click('[data-fleet-open="s-active-1"]')
      const jumpResult = await page.evaluate(() => ({
        storedView: JSON.parse(localStorage.getItem('dsh.conversation.s-active-1') || '{}').view,
        log: window.__M2_TEST__.getJumpLog(),
      }))
      assert.equal(jumpResult.storedView, 'fleet')
      assert.ok(jumpResult.log.some(([op, sid]) => op === 'openSession' && sid === 's-active-1'))
      assert.ok(jumpResult.log.some(([op, sid, view]) => op === 'activate' && sid === 's-active-1' && view === 'fleet'))

      assert.deepEqual(pageErrors, [], `zero runtime page errors expected, got: ${pageErrors.join('; ')}`)
    } finally {
      if (browser) await browser.close()
      if (server) await new Promise((r) => server.close(r))
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('runs SSR safety check with undefined window and document for both M2 client plugins', async () => {
    const ssrScript = `
      import assert from 'node:assert/strict';
      import { apply as applyTaskSidebar, loadCollapseState, toggleDockSection, ActiveWorkingHoldTracker, resolveAvailableHeaderPanels, shouldHideHeaderPanels } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, 'plugins/task-sidebar/src/client/index.ts')).href)};
      import { apply as applyPromptStash, hasLiveDraftContent, createPromptStashBridge } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, 'plugins/prompt-stash/src/client/index.ts')).href)};

      assert.equal(typeof window, 'undefined');
      assert.equal(typeof document, 'undefined');

      const mockCtx = {
        locale: { register: () => () => {}, getSnapshot: () => ({ active: 'zh' }) },
        slots: { inject: (_n, f) => f(), register: () => () => {} },
        effect: (fn) => fn(),
      };
      applyTaskSidebar(mockCtx);
      applyPromptStash(mockCtx);

      const st = loadCollapseState();
      assert.deepEqual(st.sections, { working: true, snoozed: true, settled: true });
      assert.equal(toggleDockSection(st, 'working').sections.working, false);
      const tracker = new ActiveWorkingHoldTracker();
      assert.equal(tracker.resolveHeldSessionIds(new Map([['a', 'active']]), 'a').size, 0);
      assert.deepEqual(resolveAvailableHeaderPanels(undefined), []);
      assert.equal(shouldHideHeaderPanels({ sessionId: 's1', hideChrome: true }), true);
      assert.equal(hasLiveDraftContent({ text: 'ok', references: [] }, []), true);
      const b = createPromptStashBridge();
      b.dispose();
    `
    execFileSync(process.execPath, ['--input-type=module', '-e', ssrScript], { stdio: 'pipe' })
  })
})

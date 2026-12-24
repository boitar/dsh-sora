/**
 * Real React 18.3.1 + real Playwright Chromium + ALL 5 REAL PATCHED UPSTREAM
 * v0.2.2-rc.5 / 0.8.1 client runtimes Milestone 2 end-to-end verification suite.
 *
 * Unlike mocked UI harnesses, this test boots the real pre-bundled DSH frontend
 * static modules (`dsh-web-frontend@0.2.2-rc.5`: React 18, ReactDOM, Cordis,
 * Zod, Store, Slots, Primitives, Dockkit + real upstream CSS), mounts the real
 * `dsh-client-ui-renderer` (`SlotRegistry` + `uiRenderer`) and
 * `dsh-client-ui-context-menu`, and loads & executes ALL 5 real patched upstream
 * client runtimes plus both real compiled M2 built-in plugins inside Chromium:
 *
 *   1. `@deepseek-ai/dsh-client-ui-layout` (patched by `patch_layout_three_column_360px`)
 *   2. `@deepseek-ai/dsh-client-ui-sidebar-right` (patched by `patch_sidebar_right_overlay_mode`)
 *   3. `@deepseek-ai/dsh-client-ui-sidebar` (patched by `patch_sidebar_panel_prefs`)
 *   4. `@deepseek-ai/dsh-client-ui-entry-customization` (patched by `patch_entry_customization_visible_pin`)
 *   5. `dsh-artifact` (patched by `patch_dsh_artifact`)
 *   6. `@dsh-sora/dsh-task-sidebar` (compiled classic client bundle)
 *   7. `@dsh-sora/dsh-prompt-stash` (compiled classic client bundle)
 *
 * Verifies end-to-end inside Chromium:
 * - Real `layout` 272px left / 360px right defaults & DragHandle resizing/clamping;
 * - Real `sidebar-right` at 1440x900 (`push`, 360px track, `elementFromPoint` zero
 *   occlusion on Composer send & code copy), 1024x768 (`overlay`, `track: false`,
 *   360px edge overlay NOT 100vw), 640x800 (`fullscreen`, 100vw), and real
 *   `controller.presentation` driving `HeaderPanelButtons`;
 * - Real `sidebar` + `entry-customization` 4-capsule cap, FIFO replace-last into
 *   300px `MoreMenu`, offline hiding of `createPlugin`, and 100% sync with
 *   `SidebarNavSettingsSection`;
 * - Real `dsh-artifact` session list without `params.path`, click-into-preview,
 *   reset back to list via `focus: { path: null }`, real session switching with
 *   out-of-order RPC protection (zero stale list/preview), empty state, and RPC
 *   error state;
 * - Real `TaskSidebarBrowser` T3 3-row dock, `FleetOverviewPage` (`405 -> POST`),
 *   `html[data-motion="off"]`, and SSR safety.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import { BUILTIN_THEMES, renderAllBuiltinThemesCss } from '../../offline-skins/src/index.ts'
import {
  API_STATE_PATH,
  API_WORKSPACE_ADDITIONAL_DIRS_PATH,
  TaskSidebarStateStore,
  WorkspaceAdditionalDirsRuntime,
  WorkspaceAdditionalDirsStore,
  createTaskSidebarStateHandler,
  createWorkspaceAdditionalDirsHandler,
  readBoundedJsonBody,
  resolveDefaultWorkspaceId,
} from '../src/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const CACHE_ROOT = join(homedir(), '.cache', 'dsh-sora')
const PW_ENTRY = join(CACHE_ROOT, 'pw-runner', 'node_modules', 'playwright', 'index.mjs')
const NPM_CACHE = join(CACHE_ROOT, 'npm', '_cacache')

const HAS_REAL_BROWSER_ENV = existsSync(PW_ENTRY) && existsSync(join(NPM_CACHE, 'index-v5'))

/**
 * Extract real cached upstream packages (`dsh-web-frontend`, `dsh-client-ui-renderer`,
 * `dsh-client-ui-context-menu`, and all 5 M2 patched packages), apply all 5 M2
 * `build_common.py` patches with strict first-apply/idempotency/syntax checks, and
 * compile real DSH classic client bundles for `task-sidebar` and `prompt-stash`.
 */
function prepareRealUpstreamM2Fixture() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-m2-real-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_common import (
    patch_dsh_artifact,
    patch_entry_customization_visible_pin,
    patch_layout_three_column_360px,
    patch_sidebar_panel_prefs,
    patch_sidebar_right_overlay_mode,
)
from build_runtime import compile_and_install_builtin_plugin

# 1. Compile real DSH classic client bundles for M2 built-in plugins
nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "task-sidebar", nm, node_bin)
compile_and_install_builtin_plugin(repo / "plugins" / "prompt-stash", nm, node_bin)
ts_bundle = nm / "@dsh-sora" / "dsh-task-sidebar" / "lib" / "client.js"
ps_bundle = nm / "@dsh-sora" / "dsh-prompt-stash" / "lib" / "client.js"

# 2. Extract exact pinned upstream v0.2.2-rc.5 & dsh-artifact 0.8.1 tarballs
wanted = {
    "web-frontend": ("dsh-web-frontend-0.2.2-rc.5.tgz",),
    "renderer": ("dsh-client-ui-renderer-0.2.2-rc.5.tgz",),
    "context-menu": ("dsh-client-ui-context-menu-0.2.2-rc.5.tgz",),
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

# 3. Apply ALL 5 M2 patches to real upstream packages & assert first=True / second=False / node --check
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
    "webFrontendDist": str(paths["web-frontend"] / "dist"),
    "rendererClientJs": str(paths["renderer"] / "lib" / "client.js"),
    "contextMenuClientJs": str(paths["context-menu"] / "lib" / "client.js"),
    "layoutClientJs": str(paths["layout"] / "lib" / "client.js"),
    "sidebarRightClientJs": str(paths["sidebar-right"] / "lib" / "client.js"),
    "sidebarClientJs": str(paths["sidebar"] / "lib" / "client.js"),
    "entryCustomClientJs": str(paths["entry-custom"] / "lib" / "client.js"),
    "artifactClientJs": str(paths["artifact"] / "lib" / "client.js"),
    "taskSidebarBundle": str(ts_bundle),
    "promptStashBundle": str(ps_bundle),
}))
`
  const stdout = execFileSync(
    'python3',
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Milestone 2 Real Upstream Runtime + React 18 + Playwright Chromium E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('mounts and executes all 5 real patched upstream runtimes + both M2 plugins end-to-end in Chromium', async () => {
    const fixture = prepareRealUpstreamM2Fixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null
    let server = null

    const stashedItems = []
    let nextStashId = 1
    const fleetPostRequests = []

    try {
      const assetsDir = join(fixture.webFrontendDist, 'assets')
      const assetFiles = await readdir(assetsDir)
      const indexJsName = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.js'))
      const vendorCssName = assetFiles.find((f) => f.startsWith('vendor-') && f.endsWith('.css'))
      const indexCssName = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.css'))
      assert.ok(indexJsName && vendorCssName && indexCssName, 'expected real dsh-web-frontend dist assets')

      const bundleSources = new Map([
        ['/bundles/renderer.js', await readFile(fixture.rendererClientJs, 'utf8')],
        ['/bundles/context-menu.js', await readFile(fixture.contextMenuClientJs, 'utf8')],
        ['/bundles/layout.js', await readFile(fixture.layoutClientJs, 'utf8')],
        ['/bundles/sidebar-right.js', await readFile(fixture.sidebarRightClientJs, 'utf8')],
        ['/bundles/sidebar.js', await readFile(fixture.sidebarClientJs, 'utf8')],
        ['/bundles/entry-custom.js', await readFile(fixture.entryCustomClientJs, 'utf8')],
        ['/bundles/artifact.js', await readFile(fixture.artifactClientJs, 'utf8')],
        ['/bundles/task-sidebar.js', await readFile(fixture.taskSidebarBundle, 'utf8')],
        ['/bundles/prompt-stash.js', await readFile(fixture.promptStashBundle, 'utf8')],
      ])

      const allThemesCss = renderAllBuiltinThemesCss()
      const builtinThemeIds = BUILTIN_THEMES.map((t) => ({ id: t.id, appearance: t.appearance }))

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const readJsonBody = async () => {
          const chunks = []
          for await (const ch of req) chunks.push(ch)
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        }

        if (url.pathname === '/harness.html') {
          const isMacInit = url.searchParams.get('platform') === 'darwin'
          const htmlAttrs = isMacInit
            ? 'lang="zh-CN" data-sora-mac-titlebar="true" data-dsh-theme="light-default" style="--mygo-titlebar-inset-left: 78px; --mygo-titlebar-height: 44px;"'
            : 'lang="zh-CN"'
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html>
<html ${htmlAttrs}>
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/assets/${vendorCssName}" />
  <link rel="stylesheet" href="/assets/${indexCssName}" />
  <style id="dsh-upstream-conversation-header-base">
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    .m2-conv-shell { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; background: var(--dsw-alias-bg-base, #fff); }
    .wSkVaW_header { box-sizing: border-box; border-bottom: .5px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.18)); flex: none; grid-template-columns: auto minmax(0,1fr); min-height: 76px; padding: 10px 28px 0 20px; display: grid; }
    .wSkVaW_header:where(:not(:has(.wSkVaW_tabs))) { min-height: 0; padding-bottom: 10px; }
    .wSkVaW_headerBlank { border-bottom: none; min-height: 0; padding-bottom: 0; }
    .wSkVaW_headerLeading { flex: none; grid-area: 1/1; align-items: center; gap: 8px; display: flex; }
    .wSkVaW_titleRow { min-height: 30px; grid-column: 2; align-items: center; gap: 0; padding-inline-start: max(0px, calc(var(--dsh-frame-leading-clearance,0px) - 20px)); display: flex; min-width: 0; }
    .wSkVaW_titleCluster { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; }
    .wSkVaW_crumbCurrent { color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; padding: 4px 8px; font-weight: 500; }
    .wSkVaW_headerUtilities { flex: none; align-items: center; gap: 8px; margin-left: 20px; display: flex; }
    .wSkVaW_headerUtilities:empty { display: none; }
    .wSkVaW_headerCorner { flex: none; align-items: center; margin-left: 8px; margin-right: -16px; display: flex; }
    .wSkVaW_headerCorner:empty { display: none; }
    .wSkVaW_tabs { z-index: 1; box-sizing: border-box; flex-wrap: wrap; grid-column: 1/-1; align-items: flex-start; gap: 16px 20px; width: 100%; min-width: 0; margin-top: 10px; padding-left: 8px; display: flex; position: relative; }
    .wSkVaW_viewTabs { flex-wrap: wrap; gap: 32px; min-width: 0; min-height: 25px; display: flex; }
    .wSkVaW_tab { --dsh-tab-hit-inline: 10px; box-sizing: border-box; min-height: 35px; margin: -10px calc(-1 * var(--dsh-tab-hit-inline)) 0; padding: 10px var(--dsh-tab-hit-inline) 9px; color: var(--dsw-alias-label-tertiary); cursor: pointer; background: 0 0; border: none; font-size: 13px; font-weight: 500; line-height: 16px; position: relative; }
    .m2-conv-body { flex: 1 1 auto; min-height: 0; padding: 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
    .m2-code-block { padding: 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #f4f4f5); border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2)); display: flex; align-items: center; justify-content: space-between; }
    .m2-composer { flex-shrink: 0; padding: 12px 16px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.18)); display: flex; align-items: center; gap: 8px; }
    .m2-composer-input { flex: 1 1 auto; min-width: 0; height: 34px; padding: 0 10px; border: 1px solid rgba(128,128,128,0.28); border-radius: 8px; }
  </style>
  <style id="dsh-sora-offline-themes-bundle">${allThemesCss}</style>
  <script>
    // Intercept real dsh-web-frontend staticModules without starting full WebSocket boot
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
        const exp = mod.factory(window.__dshRequire);
        window.__DSH_LOADED_MODULES__[mod.id] = exp;
      },
    };
  </script>
  <script type="module" src="/assets/${indexJsName}"></script>
</head>
<body>
  <div id="root"></div>
</body>
</html>`)
          return
        }

        if (url.pathname.startsWith('/assets/')) {
          const fname = url.pathname.slice('/assets/'.length)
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
          const content = await readFile(full)
          const ct = fname.endsWith('.js')
            ? 'application/javascript; charset=utf-8'
            : fname.endsWith('.css')
              ? 'text/css; charset=utf-8'
              : 'application/octet-stream'
          res.writeHead(200, { 'content-type': ct })
          res.end(content)
          return
        }

        if (bundleSources.has(url.pathname)) {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
          res.end(bundleSources.get(url.pathname))
          return
        }

        let sidebarServerState = {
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
        }
        if (url.pathname === '/api/dsh-sora/task-sidebar/state') {
          if (req.method === 'PATCH') {
            const patch = await readJsonBody()
            sidebarServerState = {
              ...sidebarServerState,
              revision: sidebarServerState.revision + 1,
              prefs: { ...sidebarServerState.prefs, ...(patch.prefs ?? {}) },
              sessions: { ...sidebarServerState.sessions, ...(patch.sessions ?? {}) },
            }
          }
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(sidebarServerState))
          return
        }

        if (url.pathname === '/api/dsh-sora/search/conversations') {
          const q = (url.searchParams.get('q') || '').trim().toLowerCase()
          const tokens = q.split(/\s+/).filter(Boolean)
          const mockMessages = [
            {
              sessionId: 's-active-2',
              title: 'Beta Design Review',
              cwd: '/repo/dsh-sora',
              role: 'assistant',
              snippet: 'Verified canary pipeline latency budget across desktop and webview frames.',
              updatedAt: Date.now() - 15_000,
              matchCount: 1,
            },
            {
              sessionId: 's-settled-1',
              title: 'Delta Archived Release 1',
              cwd: '/repo/dsh-sora',
              role: 'user',
              snippet: 'Delta release notes include canary verification and migration steps.',
              updatedAt: Date.now() - 3_600_000,
              matchCount: 2,
            },
          ]
          const matched = tokens.length === 0
            ? []
            : mockMessages.filter((m) => tokens.every((tok) => `${m.title} ${m.snippet}`.toLowerCase().includes(tok)))
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ query: q, items: matched, truncated: false }))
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
      const consoleErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          consoleErrors.push(`[${msg.type()}] ${msg.text()}`)
        }
      })

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => Boolean(window.__DSH_STATIC__))

      // Load ALL 9 real client bundles via real __ModuleLoader__.load
      for (const path of [
        '/bundles/renderer.js',
        '/bundles/context-menu.js',
        '/bundles/layout.js',
        '/bundles/sidebar-right.js',
        '/bundles/sidebar.js',
        '/bundles/entry-custom.js',
        '/bundles/artifact.js',
        '/bundles/task-sidebar.js',
        '/bundles/prompt-stash.js',
      ]) {
        await page.addScriptTag({ url: `${baseUrl}${path}` })
      }

      // Boot real Cordis Context with all 5 real patched upstream runtimes + both real M2 plugins
      await page.evaluate(async () => {
        const S = window.__DSH_STATIC__
        const M = window.__DSH_LOADED_MODULES__
        const React = S.react
        const { Context } = S['@deepseek-ai/cordis']
        const { createSnapshotStore } = S['@deepseek-ai/dsh-client-store']

        const ctx = new Context()

        // 1. Real Locale service (zh active, supports nested dicts, revision & interpolation)
        const dicts = new Map()
        const localeListeners = new Set()
        let localeRev = 0
        const localeService = {
          getSnapshot: () => ({ active: 'zh', locale: 'zh', revision: localeRev }),
          current: () => 'zh',
          locale: 'zh',
          subscribe(fn) {
            localeListeners.add(fn)
            return () => localeListeners.delete(fn)
          },
          register(ns, langOrMap, maybeDict) {
            if (!dicts.has(ns)) dicts.set(ns, { zh: {}, en: {} })
            const bucket = dicts.get(ns)
            if (typeof langOrMap === 'string' && maybeDict) {
              Object.assign(bucket[langOrMap] ?? (bucket[langOrMap] = {}), maybeDict)
            } else if (langOrMap && typeof langOrMap === 'object') {
              for (const [lang, entries] of Object.entries(langOrMap)) {
                Object.assign(bucket[lang] ?? (bucket[lang] = {}), entries)
              }
            }
            localeRev += 1
            localeListeners.forEach((f) => f())
            return () => {}
          },
          bind(ns) {
            return (key, params) => {
              const bucket = dicts.get(ns)
              let raw = bucket?.zh?.[key] ?? bucket?.en?.[key] ?? key
              if (params && typeof raw === 'string') {
                for (const [k, v] of Object.entries(params)) {
                  raw = raw.replaceAll(`{${k}}`, String(v)).replaceAll(`{{${k}}}`, String(v))
                }
              }
              return raw
            }
          },
        }
        ctx.reflect.provide('locale', localeService)

        // 2. Minimal Theme, Shortcuts, Resources, PluginNavigation services
        ctx.reflect.provide('theme', {
          getTheme: () => ({
            preference: 'light',
            active: { id: 'light', colorScheme: 'light', tokens: {} },
            fontSizes: { ui: 13, content: 14, code: 13, terminal: 13 },
            fontFamilies: { ui: '', content: '', code: '', terminal: '' },
          }),
        })
        const shortcutsCatalog = createSnapshotStore([])
        ctx.reflect.provide('shortcuts', {
          catalog: shortcutsCatalog,
          register: () => () => {},
          closeWindow: () => Promise.resolve(),
        })
        ctx.reflect.provide('resources', {
          pin: () => () => {},
        })
        const pluginNavEvents = []
        ctx.reflect.provide('pluginNavigation', {
          openList: () => pluginNavEvents.push('openList'),
          create: () => pluginNavEvents.push('create'),
        })

        // 3. Live Sessions, Status, Workspaces, uiWorkspace, uiConversation stores
        const now = Date.now()
        const sessionsListStore = createSnapshotStore({
          ids: [
            's-active-1', 's-active-2', 's-empty', 's-error',
            's-working-1', 's-working-2',
            's-settled-1', 's-settled-2', 's-settled-3', 's-settled-4',
            's-settled-5', 's-settled-6', 's-settled-7', 's-settled-8', 's-settled-9',
          ],
          byId: {
            's-active-1': { id: 's-active-1', title: 'Alpha Active Feature', updatedAt: now - 10_000, retainedBy: { mainView: 1 } },
            's-active-2': { id: 's-active-2', title: 'Beta Design Review', updatedAt: now - 20_000, retainedBy: {} },
            's-empty': { id: 's-empty', title: 'Gamma Empty Artifacts', updatedAt: now - 25_000, retainedBy: {} },
            's-error': { id: 's-error', title: 'Omega Error Artifacts', updatedAt: now - 28_000, retainedBy: {} },
            's-working-1': { id: 's-working-1', title: 'Delta Build Pipeline', updatedAt: now - 30_000, retainedBy: {} },
            's-working-2': { id: 's-working-2', title: 'Epsilon Sync Task', updatedAt: now - 40_000, retainedBy: {} },
            's-settled-1': { id: 's-settled-1', title: 'Delta Archived Release 1', updatedAt: now - 3_600_000, retainedBy: {} },
            's-settled-2': { id: 's-settled-2', title: 'Settled Task 2', updatedAt: now - 3_700_000, retainedBy: {} },
            's-settled-3': { id: 's-settled-3', title: 'Settled Task 3', updatedAt: now - 3_800_000, retainedBy: {} },
            's-settled-4': { id: 's-settled-4', title: 'Settled Task 4', updatedAt: now - 3_900_000, retainedBy: {} },
            's-settled-5': { id: 's-settled-5', title: 'Settled Task 5', updatedAt: now - 4_000_000, retainedBy: {} },
            's-settled-6': { id: 's-settled-6', title: 'Settled Task 6', updatedAt: now - 4_100_000, retainedBy: {} },
            's-settled-7': { id: 's-settled-7', title: 'Settled Task 7', updatedAt: now - 4_200_000, retainedBy: {} },
            's-settled-8': { id: 's-settled-8', title: 'Settled Task 8', updatedAt: now - 4_300_000, retainedBy: {} },
            's-settled-9': { id: 's-settled-9', title: 'Settled Task 9', updatedAt: now - 4_400_000, retainedBy: {} },
          },
          phase: 'ready',
          projectionsBySession: {},
        })
        const statusStore = createSnapshotStore(new Map([
          ['s-active-1', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-active-2', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-empty', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-error', { running: false, pendingInteraction: null, completionUnread: false }],
          ['s-working-1', { running: true, pendingInteraction: null, completionUnread: false }],
          ['s-working-2', { running: true, pendingInteraction: null, completionUnread: false }],
        ]))
        const workspacesStore = createSnapshotStore({
          items: [{
            workspaceId: 'ws-1',
            path: '/repo/dsh-sora',
            title: 'dsh-sora',
            sessionIds: sessionsListStore.getSnapshot().ids,
          }],
          archivedSessionIds: [],
          pinnedSessionIds: [],
          phase: 'ready',
        })
        const allowStore = createSnapshotStore(true)
        const heroBlankStore = createSnapshotStore(false)
        const composerDraftStore = createSnapshotStore('')

        // Per-session binding sources for real SlotRegistry session scope & real SidebarRight
        const sessionBindingSources = new Map()
        const getSessionBindingSource = (sid) => {
          if (!sessionBindingSources.has(sid)) {
            const perSessionStore = createSnapshotStore({ id: sid, blank: false, messageCount: 2 })
            const perConvStore = createSnapshotStore({ phase: 'active', turnCount: 2 })
            const b = createSnapshotStore({
              key: sid,
              ctx: {
                effect(fn) {
                  const clean = typeof fn === 'function' ? fn() : undefined
                  return typeof clean === 'function' ? clean : () => {}
                },
              },
              ready: true,
              props: { sessionId: sid },
              hooks: { session: perSessionStore, conversation: perConvStore },
              keyedHooks: {},
            })
            b._perSessionStore = perSessionStore
            b._perConvStore = perConvStore
            sessionBindingSources.set(sid, b)
          }
          return sessionBindingSources.get(sid)
        }

        let currentSid = 's-active-1'
        const currentBindingStore = createSnapshotStore(getSessionBindingSource(currentSid).getSnapshot())
        const jumpLog = []

        const sessionsService = {
          store: sessionsListStore,
          list: sessionsListStore,
          retain(sessionId) {
            return { sessionId, ready: Promise.resolve(), release() {} }
          },
          binding(sessionId) {
            return { session: getSessionBindingSource(sessionId)._perSessionStore }
          },
          scope(sessionId) { return sessionId },
        }
        ctx.reflect.provide('sessions', sessionsService)

        const uiSessionAdapter = {
          current: currentBindingStore,
          bindingSource(ref) {
            if (!ref || !ref.sessionId) return currentBindingStore
            return getSessionBindingSource(ref.sessionId)
          },
          renderArea: (_binding, props) => props.children,
        }
        ctx.reflect.provide('uiSession', { adapter: uiSessionAdapter })

        const switchSession = (nextSid) => {
          currentSid = nextSid
          const prev = sessionsListStore.getSnapshot()
          const nextById = {}
          for (const [k, v] of Object.entries(prev.byId)) {
            nextById[k] = { ...v, retainedBy: k === nextSid ? { mainView: 1 } : {} }
          }
          sessionsListStore.set({ ...prev, byId: nextById })
          currentBindingStore.set(getSessionBindingSource(nextSid).getSnapshot())
        }

        ctx.reflect.provide('uiWorkspace', {
          startSession: () => {},
          openSession(sid) {
            jumpLog.push(['openSession', sid])
            switchSession(sid)
          },
          selectSession(sid) {
            jumpLog.push(['openSession', sid])
            switchSession(sid)
          },
        })
        ctx.reflect.provide('uiConversation', {
          binding(sid) {
            return { activate(viewId) { jumpLog.push(['activate', sid, viewId]) } }
          },
        })

        // 4. Real `remote` & `remote.artifact` RPC backing real patched `dsh-artifact`!
        const artifactRpcCalls = []
        let delayS1Gate = null
        const artifactsBySession = {
          's-active-1': [
            { path: 'plan.md', title: 'Session 1 Plan', name: 'plan.md', kind: 'html', modified: now - 5_000 },
            { path: 'report.html', title: 'Session 1 Report', name: 'report.html', kind: 'html', modified: now - 15_000 },
          ],
          's-active-2': [
            { path: 's2-spec.md', title: 'Session 2 Spec', name: 's2-spec.md', kind: 'html', modified: now - 8_000 },
          ],
          's-empty': [],
        }
        const artifactContents = {
          'plan.md': { path: 'plan.md', title: 'Session 1 Plan', kind: 'html', content: '<h1>Plan Content for Session 1</h1>' },
          'report.html': { path: 'report.html', title: 'Session 1 Report', kind: 'html', content: '<h1>Report Content</h1>' },
          's2-spec.md': { path: 's2-spec.md', title: 'Session 2 Spec', kind: 'html', content: '<h1>Session 2 Spec Body</h1>' },
        }
        const artifactRemote = {
          async listArtifacts(req) {
            const sid = req?.sessionId ?? '__global__'
            artifactRpcCalls.push(['listArtifacts', sid])
            if (sid === 's-active-1' && delayS1Gate) {
              await delayS1Gate.promise
            }
            if (sid === 's-error') {
              return { ok: false, error: { message: 'Artifact store RPC timeout' } }
            }
            return {
              ok: true,
              value: {
                artifacts: artifactsBySession[sid] ?? [],
                root: '/tmp/artifacts',
                palette: null,
              },
            }
          },
          async readArtifact(req) {
            artifactRpcCalls.push(['readArtifact', req?.path])
            const found = artifactContents[req?.path]
            if (!found) return { ok: false, error: { message: 'Not found' } }
            return { ok: true, value: found }
          },
          async listArtifactVersions() {
            return { ok: true, value: { versions: [] } }
          },
          async readArtifactVersion() {
            return { ok: false, error: { message: 'No version' } }
          },
          async restoreArtifactVersion() {
            return { ok: false, error: { message: 'No version' } }
          },
          async deleteArtifact() {
            return { ok: true, value: {} }
          },
          async writeArtifact() {
            return { ok: true, value: {} }
          },
        }
        ctx.reflect.provide('remote.artifact', artifactRemote)
        ctx.reflect.provide('remote', {
          $mount: async () => async () => {},
          $on: () => () => {},
        })

        // 5. Boot REAL `dsh-client-ui-renderer` (`slots` + `uiRenderer`) & install root hooks + `session` scope
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-renderer'])
        await new Promise((r) => setTimeout(r, 20))
        const slots = ctx.get('slots') ?? ctx.slots
        if (!slots) throw new Error('slots service not ready after dsh-client-ui-renderer plugin; keys=' + Object.keys(M).join(','))
        slots.installLocale(localeService)
        slots.provideRoot({
          hooks: {
            sessions: sessionsListStore,
            sessionStatus: statusStore,
            workspaces: workspacesStore,
          },
          keyedHooks: {
            remoteAccess: () => allowStore,
          },
        })
        slots.installScope('session', uiSessionAdapter)

        // 6. Boot REAL `dsh-client-ui-context-menu` & ALL 5 REAL PATCHED UPSTREAM RUNTIMES!
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-context-menu'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-layout'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-sidebar'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-entry-customization'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-sidebar-right'])
        ctx.plugin(M['dsh-artifact'])
        await new Promise((r) => setTimeout(r, 60))

        // Register 2 additional realistic community rightbar tabs so all 4 header buttons are live
        const srTabs = ctx.get('sidebarRightTabs')
        if (!srTabs) throw new Error('sidebarRightTabs not provided; layout=' + Boolean(ctx.get('layout')) + ' contextMenus=' + Boolean(ctx.get('contextMenus')))
        const regExtraTab = (kind, titleText) => {
          srTabs.register({ id: kind, kind, priority: 'extension', title: () => titleText })
          slots.inject('sidebar.right.pane.tab', () =>
            slots.register({ name: 'sidebar.right.pane.tab', key: kind }, () =>
              React.createElement('div', { 'data-real-tab-body': kind, style: { padding: '12px' } }, titleText),
            ),
          )
        }
        const disposeContextTab = srTabs.register({ id: 'dsh-context', kind: 'dsh-context', priority: 'extension', title: () => '上下文' })
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-context' }, () =>
            React.createElement('div', { 'data-real-tab-body': 'dsh-context', style: { padding: '12px' } }, 'Context Panel'),
          ),
        )
        const disposeMemoryTab = srTabs.register({ id: 'dsh-mneme:memory', kind: 'dsh-mneme:memory', priority: 'extension', title: () => '记忆' })
        slots.inject('sidebar.right.pane.tab', () =>
          slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-mneme:memory' }, () =>
            React.createElement('div', { 'data-real-tab-body': 'dsh-mneme:memory', style: { padding: '12px' } }, 'Memory Panel'),
          ),
        )
        void regExtraTab

        // Register 3 extra sidebar.panellist entries alongside real `artifacts` (dsh-artifact) & `dsh-sora-fleet` (task-sidebar) = 5 total entries!
        for (const extra of [
          { id: 'memory', order: 20, label: '记忆知识库' },
          { id: 'skills', order: 30, label: '技能工具箱' },
          { id: 'plugins', order: 40, label: '扩展插件' },
        ]) {
          slots.inject('sidebar.panellist', () =>
            slots.register(
              { name: 'sidebar.panellist', id: extra.id, order: extra.order, label: () => extra.label },
              () => React.createElement('span', { 'aria-hidden': 'true' }, '•'),
            ),
          )
          slots.inject('main', () =>
            slots.register({ name: 'main', key: extra.id }, () =>
              React.createElement('div', { 'data-global-page': extra.id, style: { padding: '20px' } }, extra.label),
            ),
          )
        }

        // Register mock utilities mirroring standard runtime order:
        //   order 5:   HeaderPanelButtons ([context, artifact, memory, prompt-stash])
        //   order 20:  dsh-better-sidebar:context-diagnostics
        //   order 500: dsh-sora:session-header-more (⋯)
        //   order 990: dsh-better-sidebar:bottom-toggle (⬓) — immediately left of native corner ExpandButton (◨)!
        slots.inject('conversation.session.header.utilities', () =>
          slots.register(
            { name: 'conversation.session.header.utilities', id: 'mock-context-diagnostics', order: 20 },
            () =>
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-dsh-ctx-entry': 'session',
                  title: 'Context diagnostics',
                  style: { width: '28px', height: '28px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
                },
                React.createElement('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1 }),
              ),
          ),
        )
        slots.inject('conversation.session.header.utilities', () =>
          slots.register(
            { name: 'conversation.session.header.utilities', id: 'dsh-sora:session-header-more', order: 500 },
            () =>
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'wSkVaW_headerMenuButton',
                  'aria-label': 'More actions',
                  style: { width: '28px', height: '28px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
                },
                '⋯',
              ),
          ),
        )
        slots.inject('conversation.session.header.utilities', () =>
          slots.register(
            { name: 'conversation.session.header.utilities', id: 'dsh-better-sidebar:bottom-toggle', order: 990 },
            () =>
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-dsh-bottom-toggle': '',
                  'data-mock-bottom-bar-toggle': 'true',
                  title: 'Bottom bar toggle',
                  style: { width: '28px', height: '28px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'transparent' },
                },
                React.createElement(
                  'svg',
                  {
                    width: 15,
                    height: 15,
                    viewBox: '0 0 16 16',
                    fill: 'none',
                    strokeWidth: 1,
                    'data-dsh-sora-icon': 'panel-bottom-outline',
                  },
                  React.createElement('path', {
                    d: 'M13.5 1.5H2.5C1.94772 1.5 1.5 1.94772 1.5 2.5V13.5C1.5 14.0523 1.94772 14.5 2.5 14.5H13.5C14.0523 14.5 14.5 14.0523 14.5 13.5V2.5C14.5 1.94772 14.0523 1.5 13.5 1.5Z',
                    stroke: 'currentColor',
                  }),
                  React.createElement('path', { d: 'M1.5 10.5H14.5', stroke: 'currentColor' }),
                ),
              ),
          ),
        )

        // Register minimal Conversation main view hosting BOTH `conversation.session.header.utilities` & `conversation.session.header.corner` & `conversation.input.overlay`
        function useSub(store) {
          const [, setT] = React.useState(0)
          React.useEffect(() => store.subscribe(() => setT((n) => n + 1)), [store])
          return store.getSnapshot()
        }
        function ConversationSurface({ sessionId, renderSlot }) {
          const draft = useSub(composerDraftStore)
          const heroBlank = useSub(heroBlankStore)
          const activeSid = sessionId ?? useSub(currentBindingStore)?.key
          return React.createElement(
            'div',
            { className: 'm2-conv-shell', 'data-conv-session': activeSid },
            React.createElement(
              'header',
              {
                className: heroBlank ? 'm2-conv-header wSkVaW_header wSkVaW_headerBlank' : 'm2-conv-header wSkVaW_header',
                'data-window-drag': 'true',
              },
              React.createElement('div', { className: 'wSkVaW_headerLeading' }),
              React.createElement(
                'div',
                { className: 'wSkVaW_titleRow' },
                React.createElement(
                  'div',
                  { className: 'wSkVaW_titleCluster' },
                  heroBlank
                    ? null
                    : React.createElement('span', { className: 'wSkVaW_crumbCurrent' }, `Session: ${activeSid}`),
                ),
                React.createElement(
                  'div',
                  {
                    className: 'wSkVaW_headerUtilities',
                    'data-conversation-header-utilities': '',
                  },
                  renderSlot('conversation.session.header.utilities', { hideChrome: heroBlank }),
                ),
                React.createElement(
                  'div',
                  { className: 'wSkVaW_headerCorner', 'data-conversation-header-corner': '' },
                  renderSlot('conversation.session.header.corner', { hideChrome: heroBlank }),
                ),
              ),
              heroBlank
                ? null
                : React.createElement(
                    'div',
                    { className: 'wSkVaW_tabs' },
                    React.createElement(
                      'div',
                      { className: 'wSkVaW_viewTabs', role: 'tablist' },
                      React.createElement('button', { type: 'button', role: 'tab', 'aria-selected': 'true', className: 'wSkVaW_tab wSkVaW_tabActive' }, '对话'),
                      React.createElement('button', { type: 'button', role: 'tab', 'aria-selected': 'false', className: 'wSkVaW_tab' }, '轨迹'),
                    ),
                  ),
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
              { className: 'm2-composer', 'data-composer-card': 'true' },
              React.createElement('input', {
                id: 'composer-input',
                className: 'm2-composer-input',
                value: draft,
                onChange: (e) => composerDraftStore.set(e.target.value),
              }),
              React.createElement('button', { type: 'button', id: 'composer-send-btn' }, '发送'),
              renderSlot('conversation.input.overlay', {
                useInput: (sel) => sel({ draft, attachmentIds: [], phase: 'plain', occurrences: [] }),
                inputActions: {
                  setDraft(next) {
                    composerDraftStore.set(typeof next === 'string' ? next : (next?.text ?? ''))
                  },
                  persistDraft() {},
                },
              }),
            ),
          )
        }
        slots.inject('main', () =>
          slots.register(
            {
              name: 'main',
              key: 'conversation',
              scope: 'session',
              children: {
                'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
                'conversation.session.header.corner': { kind: 'single', scope: 'session' },
                'conversation.input.overlay': { kind: 'list', scope: 'session' },
              },
            },
            ConversationSurface,
          ),
        )

        // Register a Settings panel hosting real `settings.section` (`SidebarNavSettingsSection`)
        slots.inject('main', () =>
          slots.register(
            {
              name: 'main',
              key: 'nav-settings',
              children: {
                'settings.section': { kind: 'list', scope: 'root' },
                'settings.section.icon': { kind: 'list', scope: 'root' },
              },
            },
            ({ renderSlot }) =>
              React.createElement('div', { style: { padding: '20px', overflowY: 'auto', height: '100%' } }, renderSlot('settings.section', {})),
          ),
        )

        // 7. Boot BOTH REAL COMPILED M2 PLUGINS!
        ctx.plugin(M['@dsh-sora/dsh-prompt-stash'])
        ctx.plugin(M['@dsh-sora/dsh-task-sidebar'])

        // Wait for async plugin startups (e.g. dsh-artifact async apply)
        await new Promise((r) => setTimeout(r, 80))

        // Mount REAL `uiRenderer` onto `#root`!
        const unmount = ctx.get('uiRenderer').mount(document.getElementById('root'))

        // Expose minimal live test driver hooks for Playwright assertions
        let extraTabDisposers = [disposeContextTab, disposeMemoryTab]
        window.__REAL_M2__ = {
          ctx,
          unmount,
          setHeroBlank: (b) => heroBlankStore.set(b),
          selectPanel: (id) => ctx.get('layout').selectPanel(id),
          selectSession: (sid) => switchSession(sid),
          setSessionRunning(sid, running) {
            const prev = new Map(statusStore.getSnapshot())
            prev.set(sid, { running, pendingInteraction: null, completionUnread: false })
            statusStore.set(prev)
          },
          armSlowS1ArtifactList() {
            delayS1Gate = Promise.withResolvers()
          },
          releaseSlowS1ArtifactList() {
            delayS1Gate?.resolve()
            delayS1Gate = null
          },
          getArtifactRpcCalls: () => artifactRpcCalls,
          getJumpLog: () => jumpLog,
          removeExtraTabs() {
            for (const d of extraTabDisposers) { try { d() } catch {} }
            extraTabDisposers = []
          },
        }
      })

      try {
        await page.waitForSelector('[data-task-sidebar="true"]', { timeout: 6000 })
      } catch (waitErr) {
        const diag = await page.evaluate(() => ({
          rootHtml: document.getElementById('root')?.innerHTML?.slice(0, 1500) ?? '',
          slotsRoot: Boolean(window.__REAL_M2__?.ctx?.get('slots')?.entriesOfSlot?.('sidebar.workspaces')?.length),
          sidebarEntries: window.__REAL_M2__?.ctx?.get('slots')?.entriesOfSlot?.('sidebar')?.length ?? -1,
          rootEntries: window.__REAL_M2__?.ctx?.get('slots')?.entriesOfSlot?.('root')?.length ?? -1,
        }))
        throw new Error(`waitForSelector failed: ${waitErr.message}\ndiag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`)
      }
      try {
        await page.waitForSelector('[data-dsh-sora-header-panels="true"]', { timeout: 6000 })
      } catch (waitErr) {
        const diag = await page.evaluate(() => ({
          cornerHtml: document.querySelector('[data-conversation-header-corner]')?.innerHTML ?? '<missing-corner>',
          convHtml: document.querySelector('[data-conv-session]')?.innerHTML?.slice(0, 600) ?? '<missing-conv>',
          mainHtml: document.querySelector('[data-main-panel]')?.innerHTML?.slice(0, 600) ?? '<missing-main>',
          cornerEntries: window.__REAL_M2__.ctx.get('slots').entriesOfSlot('conversation.session.header.corner').map((e) => ({ prio: e.options.priority, loc: e.options.locale })),
          tabsKeys: ['dsh-context', 'artifact', 'dsh-mneme:memory', 'prompt-stash'].map((k) => [k, Boolean(window.__REAL_M2__.ctx.get('sidebarRightTabs')?.get?.(k))]),
        }))
        throw new Error(`header panels missing: ${waitErr.message}\ndiag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`)
      }

      // =========================================================================
      // 1. Real patched `dsh-client-ui-layout` (272 | 1fr | 360) + DragHandle clamping
      //    + real `TaskSidebarBrowser` y <= 240px + zero `dsh-ts-spin`
      // =========================================================================
      const initial1440 = await page.evaluate(() => {
        const leftCol = document.querySelector('.pI_x6G_sidebarCol')
        const firstTask = document.querySelector('[data-row-session-id]')
        const headerBtns = [...document.querySelectorAll('[data-header-panel]')]
        const inUtilities = Boolean(document.querySelector('[data-conversation-header-utilities] [data-dsh-sora-header-panels="true"]'))
        const bottomBarToggle = Boolean(document.querySelector('[data-conversation-header-utilities] [data-mock-bottom-bar-toggle="true"]'))
        const nativeCornerExpand = Boolean(document.querySelector('[data-conversation-header-corner] button'))
        const allTopRightButtons = [
          ...document.querySelectorAll('[data-conversation-header-utilities] button, [data-conversation-header-corner] button'),
        ].map((el) => {
          const r = el.getBoundingClientRect()
          const svg = el.querySelector('svg')
          const sr = svg?.getBoundingClientRect()
          return {
            key:
              el.getAttribute('data-header-panel')
              ?? (el.hasAttribute('data-dsh-ctx-entry') ? 'context-diagnostics' : null)
              ?? (el.classList.contains('wSkVaW_headerMenuButton') ? 'more' : null)
              ?? (el.hasAttribute('data-dsh-bottom-toggle') ? 'bottom-toggle' : null)
              ?? (el.closest('[data-conversation-header-corner]') ? 'right-sidebar-expand' : 'other'),
            x: Math.round(r.left),
            right: Math.round(r.right),
            width: Math.round(r.width),
            height: Math.round(r.height),
            svgWidth: sr ? Math.round(sr.width) : 0,
            svgHeight: sr ? Math.round(sr.height) : 0,
            svgViewBox: svg?.getAttribute('viewBox') ?? null,
            svgStrokeWidth: svg?.getAttribute('stroke-width') ?? null,
          }
        })
        const bottomToggleEl = document.querySelector('.wSkVaW_headerUtilities [data-dsh-bottom-toggle]')
        const bottomDividerCs = bottomToggleEl ? getComputedStyle(bottomToggleEl, '::before') : null
        const activeSectionTitle = document.querySelector('[data-task-section="active"] .dsh-ts-section-head-left')?.textContent?.trim() ?? ''
        const dockTriggers = [...document.querySelectorAll('[data-dock-trigger]')].map((el) => ({
          key: el.getAttribute('data-dock-trigger'),
          text: el.textContent.trim(),
          empty: el.getAttribute('data-empty'),
          expanded: el.getAttribute('aria-expanded'),
          height: el.getBoundingClientRect().height,
        }))
        const allStyles = [...document.querySelectorAll('style')].map((s) => s.textContent || '').join('\n')
        return {
          leftWidth: leftCol?.getBoundingClientRect().width ?? 0,
          firstTaskTop: firstTask?.getBoundingClientRect().top ?? 9999,
          headerBtnKinds: headerBtns.map((b) => b.getAttribute('data-header-panel')),
          headerBtnWidths: headerBtns.map((b) => Math.round(b.getBoundingClientRect().width)),
          allTopRightButtons,
          bottomDividerContent: bottomDividerCs?.content ?? 'none',
          bottomDividerWidth: bottomDividerCs?.width ?? '0px',
          bottomDividerHeight: bottomDividerCs?.height ?? '0px',
          inUtilities,
          bottomBarToggle,
          nativeCornerExpand,
          activeSectionTitle,
          dockTriggers,
          hasSpinKeyframes: allStyles.includes('dsh-ts-spin'),
          hasWhisperDivider: Boolean(document.querySelector('.dsh-sora-whisper-btn, .dsh-sora-whisper-wrap')),
        }
      })

      assert.equal(Math.round(initial1440.leftWidth), 272, 'real patched layout must default left sidebar to 272px')
      if (initial1440.firstTaskTop > 272) {
        const yDiag = await page.evaluate(() => {
          const left = document.querySelector('.pI_x6G_sidebarCol')
          const dump = (el, depth = 0) => {
            if (!el || depth > 5) return []
            const r = el.getBoundingClientRect()
            const cs = getComputedStyle(el)
            const cur = [`${'  '.repeat(depth)}<${el.tagName.toLowerCase()} class="${el.className}"> top=${Math.round(r.top)} h=${Math.round(r.height)} disp=${cs.display} flexDir=${cs.flexDirection}`]
            for (const ch of el.children) cur.push(...dump(ch, depth + 1))
            return cur
          }
          return dump(left).slice(0, 40)
        })
        assert.fail(`first task y=${initial1440.firstTaskTop}px > 272px!\n${yDiag.join('\n')}`)
      }
      assert.equal(initial1440.inUtilities, true, 'HeaderPanelButtons must mount in conversation.session.header.utilities')
      assert.equal(initial1440.bottomBarToggle, true, 'bottom-bar toggle must coexist in conversation.session.header.utilities')
      assert.equal(initial1440.nativeCornerExpand, true, 'native sidebar-right ExpandButton must remain mounted in conversation.session.header.corner')
      assert.equal(initial1440.activeSectionTitle, '待处理', 'section.active Chinese copy must be 待处理 (not 活跃)')
      assert.equal(initial1440.hasWhisperDivider, false, 'WhisperChevronDivider must be completely removed')
      assert.deepEqual(initial1440.headerBtnKinds, ['context', 'artifact', 'memory', 'prompt-stash'])
      assert.deepEqual(initial1440.headerBtnWidths, [28, 28, 28, 28])
      assert.deepEqual(
        initial1440.allTopRightButtons.map((b) => b.key),
        ['context', 'artifact', 'memory', 'prompt-stash', 'context-diagnostics', 'more', 'bottom-toggle', 'right-sidebar-expand'],
        'top-right header buttons must follow semantic order with bottom-toggle immediately left of right-sidebar-expand',
      )
      for (let i = 1; i < initial1440.allTopRightButtons.length; i += 1) {
        assert.ok(
          initial1440.allTopRightButtons[i].x > initial1440.allTopRightButtons[i - 1].x,
          `top-right button ${initial1440.allTopRightButtons[i].key} must have strictly increasing x coordinate`,
        )
      }
      for (const panelBtn of initial1440.allTopRightButtons.slice(0, 4)) {
        assert.equal(panelBtn.svgWidth, 15, `${panelBtn.key} SVG width must be 15px`)
        assert.equal(panelBtn.svgHeight, 15, `${panelBtn.key} SVG height must be 15px`)
        assert.equal(panelBtn.svgViewBox, '0 0 16 16', `${panelBtn.key} SVG must use 16x16 viewBox`)
        assert.equal(panelBtn.svgStrokeWidth, '1.15', `${panelBtn.key} SVG stroke-width must align to 1.15`)
      }
      const bottomBtnMeta = initial1440.allTopRightButtons.find((b) => b.key === 'bottom-toggle')
      assert.equal(bottomBtnMeta.svgWidth, 15)
      assert.equal(bottomBtnMeta.svgHeight, 15)
      assert.equal(bottomBtnMeta.svgViewBox, '0 0 16 16')
      assert.notEqual(initial1440.bottomDividerContent, 'none', 'hairline divider between ⋯ and ⬓ must render')
      assert.equal(initial1440.bottomDividerWidth, '1px')
      assert.equal(initial1440.bottomDividerHeight, '14px')
      assert.equal(initial1440.hasSpinKeyframes, false, 'zero dsh-ts-spin permitted')
      assert.deepEqual(initial1440.dockTriggers.map((d) => d.key), ['working', 'snoozed', 'settled'])
      assert.ok(initial1440.dockTriggers[1].text.includes('暂缓') && !initial1440.dockTriggers[1].text.includes('已暂缓'))
      assert.equal(initial1440.dockTriggers[1].empty, 'true')
      for (const d of initial1440.dockTriggers) {
        assert.equal(d.expanded, 'false')
        assert.ok(d.height >= 30, `dock trigger ${d.key} height ${d.height}px must be >= 30px`)
      }

      // Open REAL Prompt Stash native rightbar tab via REAL HeaderPanelButtons -> REAL SidebarRightController
      await page.click('[data-header-panel="prompt-stash"]')
      try {
        await page.waitForSelector('[data-prompt-stash-pane="true"]', { timeout: 4000 })
      } catch (err) {
        const diag = await page.evaluate(() => {
          const sr = window.__REAL_M2__.ctx.get('sidebarRight')
          return {
            mounted: sr?.mounted?.getSnapshot?.(),
            pres: sr?.presentation?.getSnapshot?.(),
            openTabs: sr?.openTabs?.getSnapshot?.(),
            rightHtml: document.querySelector('[data-rightbar-col]')?.innerHTML?.slice(0, 1000) ?? '<no-rightcol>',
            tabEntries: window.__REAL_M2__.ctx.get('slots').entriesOfSlot('sidebar.right.pane.tab').map((e) => e.options.key),
          }
        })
        throw new Error(`prompt-stash pane missing: ${err.message}\ndiag=${JSON.stringify(diag)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`)
      }
      await page.waitForSelector('[data-sidebar-right-panel="push"][data-sidebar-right-open="true"]')

      const push1440 = await page.evaluate(() => {
        const panel = document.querySelector('[data-sidebar-right-panel]')
        const rightCol = document.querySelector('[data-rightbar-col]')
        const mainCol = document.querySelector('[data-main-panel]') || document.querySelector('.m2-conv-shell')
        const sendBtn = document.getElementById('composer-send-btn')
        const copyBtn = document.getElementById('code-copy-btn')
        const sr = sendBtn.getBoundingClientRect()
        const cr = copyBtn.getBoundingClientRect()
        const hitSend = document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2)
        const hitCopy = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)
        const captureBtn = document.querySelector('[data-prompt-stash-capture]')
        const emptyPrimaryBtns = document.querySelectorAll('[data-prompt-stash-empty] .dsh-ps-btn-primary')
        const hdrBtn = document.querySelector('[data-header-panel="prompt-stash"]')
        const rightHandle = document.querySelector('[data-side="rightbar"]')
        return {
          mode: panel.getAttribute('data-sidebar-right-panel'),
          rightColWidth: Math.round(rightCol.getBoundingClientRect().width),
          centerWidth: Math.round(mainCol.getBoundingClientRect().width),
          sendReachable: hitSend === sendBtn || sendBtn.contains(hitSend),
          copyReachable: hitCopy === copyBtn || copyBtn.contains(hitCopy),
          captureDisabledWhenEmpty: captureBtn.disabled,
          emptyPrimaryHighlightCount: emptyPrimaryBtns.length,
          headerPressed: hdrBtn.getAttribute('aria-pressed'),
          rightDragHandlePresent: Boolean(rightHandle),
          presentation: window.__REAL_M2__.ctx.get('sidebarRight').presentation.getSnapshot(),
        }
      })

      assert.equal(push1440.mode, 'push')
      assert.equal(push1440.rightColWidth, 360, 'real patched layout must default rightbar to 360px')
      assert.equal(push1440.centerWidth, 1440 - 272 - 360, 'center column must reflow to 808px beside 272/360 tracks')
      assert.equal(push1440.sendReachable, true, 'Composer send button must have zero occlusion')
      assert.equal(push1440.copyReachable, true, 'Code copy button must have zero occlusion')
      assert.equal(push1440.captureDisabledWhenEmpty, true)
      assert.equal(push1440.emptyPrimaryHighlightCount, 0)
      assert.equal(push1440.headerPressed, 'true')
      assert.equal(push1440.rightDragHandlePresent, true, 'real rightbar DragHandle must mount in push track mode')
      assert.equal(push1440.presentation.expanded, true)
      assert.equal(push1440.presentation.activeKind, 'prompt-stash')

      // Verify real DragHandle drags rightbar width cleanly and clamps within bounds
      const rightHandleBox = await page.evaluate(() => {
        const rightH = document.querySelector('[data-side="rightbar"]')
        const r = rightH.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      await page.mouse.move(rightHandleBox.x, rightHandleBox.y)
      await page.mouse.down()
      await page.mouse.move(rightHandleBox.x - 60, rightHandleBox.y, { steps: 4 })
      await page.mouse.up()
      const afterDragWidth = await page.evaluate(() => Math.round(document.querySelector('[data-rightbar-col]').getBoundingClientRect().width))
      assert.ok(afterDragWidth >= 400 && afterDragWidth <= 440, `real DragHandle should resize rightbar from 360px to ~420px, got ${afterDragWidth}px`)
      // Drag back to 360px
      await page.mouse.move(rightHandleBox.x - 60, rightHandleBox.y)
      await page.mouse.down()
      await page.mouse.move(rightHandleBox.x, rightHandleBox.y, { steps: 4 })
      await page.mouse.up()

      // Capture draft in Prompt Stash -> dot appears on header button
      await page.fill('#composer-input', 'Real runtime prompt stash test')
      await page.waitForFunction(() => !document.querySelector('[data-prompt-stash-capture]').disabled)
      await page.click('[data-prompt-stash-capture]')
      await page.waitForSelector('[data-prompt-stash-card]')
      await page.waitForSelector('[data-prompt-stash-dot="true"]')

      // =========================================================================
      // 2. Real patched `dsh-artifact`: session list without params.path,
      //    click into preview, focus reset, real session switch + out-of-order RPC,
      //    empty state, and RPC error state!
      // =========================================================================
      await page.click('[data-header-panel="artifact"]')
      await page.waitForSelector('.dsh-artifact--list .dsh-artifact__row')

      const artS1List = await page.evaluate(() => ({
        heading: document.querySelector('.dsh-artifact__heading')?.textContent?.trim(),
        rows: [...document.querySelectorAll('.dsh-artifact__rowtitle')].map((el) => el.textContent.trim()),
        presentation: window.__REAL_M2__.ctx.get('sidebarRight').presentation.getSnapshot(),
      }))
      assert.deepEqual(artS1List.rows, ['Session 1 Plan', 'Session 1 Report'])
      assert.equal(artS1List.presentation.activeKind, 'artifact')

      // Click first artifact row -> enters real single-artifact preview!
      await page.click('.dsh-artifact__row')
      await page.waitForSelector('iframe.dsh-artifact__frame')
      const previewHeading = await page.evaluate(() => document.querySelector('.dsh-artifact__heading')?.textContent?.trim())
      assert.equal(previewHeading, 'Session 1 Plan')

      // Click active Artifact header button -> closes rightbar; click again -> resets back to session artifact list!
      await page.click('[data-header-panel="artifact"]')
      await page.waitForFunction(() =>
        !document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open="true"]'),
      )
      await page.click('[data-header-panel="artifact"]')
      await page.waitForSelector('.dsh-artifact--list .dsh-artifact__row')
      const backToListRows = await page.evaluate(() =>
        [...document.querySelectorAll('.dsh-artifact__rowtitle')].map((el) => el.textContent.trim()),
      )
      assert.deepEqual(backToListRows, ['Session 1 Plan', 'Session 1 Report'], 're-opening Artifact from header must reset to session list')

      // Real session switch with out-of-order slow RPC protection:
      // Arm slow listArtifacts for s-active-1, trigger refresh, immediately switch to s-active-2, then release slow s-active-1!
      await page.evaluate(() => {
        window.__REAL_M2__.armSlowS1ArtifactList()
        window.dispatchEvent(new CustomEvent('dsh-artifact:changed'))
      })
      await page.evaluate(() => window.__REAL_M2__.selectSession('s-active-2'))
      await page.click('[data-header-panel="artifact"]')
      await page.waitForFunction(() => {
        const titles = [...document.querySelectorAll('.dsh-artifact__rowtitle')].map((el) => el.textContent.trim())
        return titles.length === 1 && titles[0] === 'Session 2 Spec'
      })
      // Now let the stale slow s-active-1 listArtifacts response finish -> MUST NOT pollute s-active-2!
      await page.evaluate(() => window.__REAL_M2__.releaseSlowS1ArtifactList())
      await page.waitForTimeout(80)
      const afterStaleS1 = await page.evaluate(() =>
        [...document.querySelectorAll('.dsh-artifact__rowtitle')].map((el) => el.textContent.trim()),
      )
      assert.deepEqual(afterStaleS1, ['Session 2 Spec'], 'stale s-active-1 RPC must never pollute s-active-2 artifact list')

      // Switch to empty session (`s-empty`) -> real empty state with example hint, 0 stale rows!
      await page.evaluate(() => window.__REAL_M2__.selectSession('s-empty'))
      await page.click('[data-header-panel="artifact"]')
      await page.waitForSelector('.dsh-artifact__empty')
      const emptyArtState = await page.evaluate(() => ({
        rows: document.querySelectorAll('.dsh-artifact__row').length,
        hasExample: Boolean(document.querySelector('.dsh-artifact__emptyexample')),
      }))
      assert.equal(emptyArtState.rows, 0, 'empty session must show 0 rows (no stale rows from previous session)')
      assert.equal(emptyArtState.hasExample, true, 'empty state must show bilingual example hint')

      // Switch to RPC-error session (`s-error`) -> real error banner, 0 stale rows!
      await page.evaluate(() => window.__REAL_M2__.selectSession('s-error'))
      await page.click('[data-header-panel="artifact"]')
      await page.waitForSelector('.dsh-artifact__status')
      const errArtState = await page.evaluate(() => ({
        rows: document.querySelectorAll('.dsh-artifact__row').length,
        statusText: document.querySelector('.dsh-artifact__status')?.textContent ?? '',
      }))
      assert.equal(errArtState.rows, 0, 'RPC error must clear stale artifact rows')
      assert.ok(errArtState.statusText.includes('Artifact store RPC timeout'), `expected RPC error text, got: ${errArtState.statusText}`)

      // Return to s-active-1 and close rightbar cleanly before viewport tests
      await page.evaluate(() => window.__REAL_M2__.selectSession('s-active-1'))
      await page.click('[data-header-panel="artifact"]')
      await page.waitForFunction(() =>
        !document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open="true"]'),
      )

      // =========================================================================
      // 3. Real patched `dsh-client-ui-sidebar-right` at 1024x768 (<1100px overlay!)
      //    and 640x800 (<768px fullscreen!)
      // =========================================================================
      await page.setViewportSize({ width: 1024, height: 768 })
      await page.waitForFunction(() => window.innerWidth === 1024)
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-sidebar-right-panel="overlay"][data-sidebar-right-open="true"]'),
      )

      const overlay1024 = await page.evaluate(() => {
        const panel = document.querySelector('[data-sidebar-right-panel="overlay"]')
        const dock = panel.querySelector('[data-dockkit-host="dock"]')
        const mainCol = document.querySelector('.m2-conv-shell')
        const rightCol = document.querySelector('[data-rightbar-col]')
        const dockRect = dock.getBoundingClientRect()
        return {
          mode: panel.getAttribute('data-sidebar-right-panel'),
          dockWidth: Math.round(dockRect.width),
          dockRight: Math.round(dockRect.right),
          rightColWidth: Math.round(rightCol.getBoundingClientRect().width),
          centerWidth: Math.round(mainCol.getBoundingClientRect().width),
        }
      })
      assert.equal(overlay1024.mode, 'overlay', 'real sidebar-right at 1024x768 must enter overlay mode')
      assert.equal(overlay1024.rightColWidth, 0, 'real layout Grid rightbar track must be 0 in overlay mode (track=false)')
      assert.equal(overlay1024.dockWidth, 360, 'real overlay dock must be 360px wide, NOT 1024px 100vw fullscreen!')
      assert.ok(Math.abs(overlay1024.dockRight - 1024) <= 2, `overlay must anchor to right edge 1024, got ${overlay1024.dockRight}`)
      assert.equal(overlay1024.centerWidth, 1024 - 272, 'center width must NOT be squeezed in overlay mode')

      // <768px -> real fullscreen mode spanning 100vw (640px)
      await page.setViewportSize({ width: 640, height: 800 })
      await page.waitForFunction(() =>
        document.querySelector('[data-sidebar-right-panel="fullscreen"][data-sidebar-right-open="true"]'),
      )
      const full640 = await page.evaluate(() => {
        const panel = document.querySelector('[data-sidebar-right-panel="fullscreen"]')
        const dock = panel.querySelector('[data-dockkit-host="dock"]')
        return {
          mode: panel.getAttribute('data-sidebar-right-panel'),
          dockWidth: Math.round(dock.getBoundingClientRect().width),
        }
      })
      assert.equal(full640.mode, 'fullscreen', 'real sidebar-right at <768px must switch to fullscreen')
      assert.equal(full640.dockWidth, 640, 'fullscreen dock must span 100vw (640px)')

      // Restore 1440x900 and close rightbar
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForFunction(() =>
        document.querySelector('[data-sidebar-right-panel="push"][data-sidebar-right-open="true"]'),
      )
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForFunction(() =>
        !document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open="true"]'),
      )

      // =========================================================================
      // 4. Real patched `dsh-client-ui-sidebar` + `dsh-client-ui-entry-customization`:
      //    4-capsule 2x2 grid (zero Chinese text truncation), 300px MoreMenu, FIFO
      //    replace-last, offline hide createPlugin, Settings sync, collapsed rail safety
      // =========================================================================
      const initialCapsules = await page.evaluate(() => {
        const bar = document.querySelector('[data-sidebar-capsule-bar="true"]')
        const btns = [...bar.querySelectorAll('[data-sidebar-panel-capsule]')]
        const moreBtn = bar.querySelector('[data-sidebar-more-trigger="true"]')
        const barStyle = getComputedStyle(bar)
        return {
          ids: btns.map((b) => b.getAttribute('data-sidebar-panel-capsule')),
          barDisplay: barStyle.display,
          barMarginBottom: barStyle.marginBottom,
          barHeight: Math.round(bar.getBoundingClientRect().height),
          capsules: btns.map((b) => {
            const title = b.querySelector('.dsh-sora-capsule-title')
            const r = b.getBoundingClientRect()
            return {
              id: b.getAttribute('data-sidebar-panel-capsule'),
              text: title?.textContent?.trim() ?? '',
              top: Math.round(r.top),
              width: Math.round(r.width),
              scrollWidth: title?.scrollWidth ?? 0,
              clientWidth: title?.clientWidth ?? 0,
            }
          }),
          moreRect: moreBtn ? {
            width: Math.round(moreBtn.getBoundingClientRect().width),
            height: Math.round(moreBtn.getBoundingClientRect().height),
          } : null,
          visiblePinned: window.__DSH_SORA_SIDEBAR_PREFS__.getVisiblePinnedIds(),
        }
      })
      assert.equal(initialCapsules.ids.length, 4, 'real patched sidebar must display at most 4 top capsules')
      assert.equal(initialCapsules.barDisplay, 'grid', 'expanded 4-capsule bar must use CSS Grid')
      assert.equal(initialCapsules.barMarginBottom, '8px', '2x2 capsule bar must have clean 8px bottom margin')
      assert.ok(initialCapsules.barHeight >= 56 && initialCapsules.barHeight <= 68, `2x2 capsule bar height ${initialCapsules.barHeight}px must be ~60px`)
      assert.equal(initialCapsules.capsules[0].top, initialCapsules.capsules[1].top, 'first two capsules must share row 1')
      assert.equal(initialCapsules.capsules[2].top, initialCapsules.capsules[3].top, 'last two capsules must share row 2')
      assert.ok(initialCapsules.capsules[2].top > initialCapsules.capsules[0].top, 'row 2 must sit cleanly below row 1')
      for (const cap of initialCapsules.capsules) {
        assert.ok(
          cap.scrollWidth <= cap.clientWidth,
          `272px sidebar capsule ${cap.id} ("${cap.text}") truncated: scrollWidth=${cap.scrollWidth} > clientWidth=${cap.clientWidth}`,
        )
      }
      assert.ok(initialCapsules.moreRect, 'more button must exist')
      assert.equal(initialCapsules.moreRect.width, 26, 'more button must occupy 26px column 3')
      assert.ok(initialCapsules.moreRect.height >= 56, `more button must span 2 rows (~60px), got ${initialCapsules.moreRect.height}px`)
      assert.deepEqual(initialCapsules.ids, initialCapsules.visiblePinned)
      assert.deepEqual(initialCapsules.ids, ['artifacts', 'dsh-sora-fleet', 'memory', 'skills'])

      // Collapsed sidebar rail must revert capsule bar back to vertical flex column
      await page.evaluate(() => window.__REAL_M2__.ctx.get('layout').toggleSidebar())
      await page.waitForSelector('.hHd-Xa_collapsed [data-sidebar-capsule-bar="true"]')
      const collapsedBar = await page.evaluate(() => {
        const bar = document.querySelector('.hHd-Xa_collapsed [data-sidebar-capsule-bar="true"]')
        const cs = getComputedStyle(bar)
        return { display: cs.display, flexDirection: cs.flexDirection }
      })
      assert.equal(collapsedBar.display, 'flex')
      assert.equal(collapsedBar.flexDirection, 'column')
      await page.evaluate(() => window.__REAL_M2__.ctx.get('layout').toggleSidebar())
      await page.waitForFunction(() => !document.querySelector('.hHd-Xa_collapsed'))

      // Open real "..." MoreMenu -> verify width === 300px, 5th entry ('plugins') present, and `createPlugin` hidden!
      await page.click('[data-sidebar-more-trigger="true"]')
      await page.waitForSelector('.hHd-Xa_moreMenu')
      const moreMenuState = await page.evaluate(() => {
        const menu = document.querySelector('.hHd-Xa_moreMenu')
        const text = menu.textContent || ''
        const pinBtns = [...menu.querySelectorAll('.T3y5qq_pinButton')]
        return {
          width: Math.round(menu.getBoundingClientRect().width),
          hasPluginsEntry: text.includes('扩展插件'),
          hasCreatePlugin: text.includes('创建插件') || text.includes('Create plugin'),
          pinBtnCount: pinBtns.length,
        }
      })
      assert.equal(moreMenuState.width, 300, 'real patched MoreMenu must be 300px wide')
      assert.equal(moreMenuState.hasPluginsEntry, true, '5th entry must appear in real MoreMenu (never lost)')
      assert.equal(moreMenuState.hasCreatePlugin, false, 'offline patch must hide createPlugin in real EntryMenuContent')
      assert.equal(moreMenuState.pinBtnCount, 1)

      // Click real pin button on 5th entry ('plugins') -> FIFO replaces 4th ('skills'), 'skills' moves into MoreMenu!
      await page.click('.hHd-Xa_moreMenu .T3y5qq_pinButton')
      await page.waitForFunction(() => {
        const ids = [...document.querySelectorAll('[data-sidebar-panel-capsule]')].map((b) => b.getAttribute('data-sidebar-panel-capsule'))
        return ids[0] === 'plugins'
      })
      const afterFifo = await page.evaluate(() => ({
        capsuleIds: [...document.querySelectorAll('[data-sidebar-panel-capsule]')].map((b) => b.getAttribute('data-sidebar-panel-capsule')),
        stored: JSON.parse(localStorage.getItem('dsh-sora.sidebar-panels.v1') || '{}'),
      }))
      assert.deepEqual(afterFifo.capsuleIds, ['plugins', 'artifacts', 'dsh-sora-fleet', 'memory'])
      assert.ok(afterFifo.stored.unpinned.includes('skills'), 'evicted 4th entry must persist in unpinned')

      // Re-open real MoreMenu -> evicted 4th ('skills') is now listed in MoreMenu + collapse/expand quick links toggle works without locking user out!
      await page.click('[data-sidebar-more-trigger="true"]')
      await page.waitForSelector('.hHd-Xa_moreMenu')
      const evictedAndToggleInMore = await page.evaluate(() => ({
        hasEvicted: (document.querySelector('.hHd-Xa_moreMenu')?.textContent || '').includes('技能工具箱'),
        hasToggleItem: Boolean(document.querySelector('.hHd-Xa_moreMenu [data-sidebar-nav-toggle-item="true"]')),
        toggleText: document.querySelector('.hHd-Xa_moreMenu [data-sidebar-nav-toggle-item="true"]')?.textContent?.trim() ?? '',
      }))
      assert.equal(evictedAndToggleInMore.hasEvicted, true, 'evicted 4th entry must be visible in real MoreMenu')
      assert.equal(evictedAndToggleInMore.hasToggleItem, true, 'MoreMenu must contain collapse/expand quick links item')
      assert.equal(evictedAndToggleInMore.toggleText, '收起快捷入口')
      await page.click('.hHd-Xa_moreMenu [data-sidebar-nav-toggle-item="true"]')
      await page.waitForSelector('[data-sidebar-nav-collapsed-row="true"]')
      const collapsedRecovery = await page.evaluate(() => ({
        hasExpandBtn: Boolean(document.querySelector('[data-sidebar-nav-expand="true"]')),
        hasMoreBtn: Boolean(document.querySelector('[data-sidebar-nav-collapsed-row="true"] [data-sidebar-more-trigger="true"]')),
        hasCapsules: Boolean(document.querySelector('[data-sidebar-capsule-bar="true"]')),
      }))
      assert.equal(collapsedRecovery.hasExpandBtn, true, 'collapsed quick links must keep one-click restore button visible')
      assert.equal(collapsedRecovery.hasMoreBtn, true, 'collapsed quick links must keep ⋯ trigger visible')
      assert.equal(collapsedRecovery.hasCapsules, false)
      await page.click('[data-sidebar-nav-expand="true"]')
      await page.waitForSelector('[data-sidebar-capsule-bar="true"]')

      // Open real Settings page (`nav-settings`) -> SidebarNavSettingsSection matches 4/4 visiblePinnedIds & hides 4-panel header
      await page.evaluate(() => window.__REAL_M2__.selectPanel('nav-settings'))
      await page.waitForSelector('[data-dsh-sora-sidebar-nav-settings="true"]')
      const settingsSync = await page.evaluate(() => ({
        cap: document.querySelector('[data-nav-pinned-count]')?.getAttribute('data-nav-pinned-count'),
        pinnedRows: [...document.querySelectorAll('[data-sidebar-nav-row]')]
          .filter((r) => r.querySelector('[data-panel-pin-toggle]').getAttribute('aria-checked') === 'true')
          .map((r) => r.getAttribute('data-sidebar-nav-row')),
        headerHidden: !document.querySelector('[data-dsh-sora-header-panels="true"]'),
      }))
      assert.equal(settingsSync.cap, '4/4')
      assert.deepEqual(settingsSync.pinnedRows, ['plugins', 'artifacts', 'dsh-sora-fleet', 'memory'])
      assert.equal(settingsSync.headerHidden, true)
      await page.evaluate(() => window.__REAL_M2__.selectPanel(null))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      // =========================================================================
      // 5. Real `TaskSidebarBrowser` T3 dock (mutual exclusion 232px, real-time
      //    working bucket + auto-expand for selected running session, showWorking=false
      //    hides working dock, Kettu+T3 Cmd/Ctrl+K Command Search overlay)
      // =========================================================================
      await page.click('[data-dock-trigger="working"]')
      await page.waitForSelector('[data-dock-list="working"]')
      await page.click('[data-dock-trigger="settled"]')
      await page.waitForSelector('[data-dock-list="settled"]')

      const dockCheck = await page.evaluate(() => {
        const list = document.querySelector('[data-dock-list="settled"]')
        const cs = getComputedStyle(list)
        return {
          workingExp: document.querySelector('[data-dock-trigger="working"]').getAttribute('aria-expanded'),
          settledExp: document.querySelector('[data-dock-trigger="settled"]').getAttribute('aria-expanded'),
          maxHeight: cs.maxHeight,
          overflowY: cs.overflowY,
          overscroll: cs.overscrollBehaviorY || cs.overscrollBehavior,
          height: list.getBoundingClientRect().height,
        }
      })
      assert.equal(dockCheck.workingExp, 'false')
      assert.equal(dockCheck.settledExp, 'true')
      assert.equal(dockCheck.maxHeight, '232px')
      assert.equal(dockCheck.overflowY, 'auto')
      assert.equal(dockCheck.overscroll, 'contain')
      assert.ok(dockCheck.height <= 232.5)

      // Real-time `working` bucket + auto-expand: currently selected s-active-1 becomes running ->
      // immediately enters `working` dock (+1 count) AND auto-expands `working` dock so it stays visible!
      const workingCountBefore = await page.evaluate(() =>
        Number(document.querySelector('[data-dock-trigger="working"] .dsh-ts-count')?.textContent?.trim() ?? '0'),
      )
      await page.evaluate(() => window.__REAL_M2__.setSessionRunning('s-active-1', true))
      await page.waitForSelector('[data-dock-list="working"] [data-row-session-id="s-active-1"]')
      const afterRunning = await page.evaluate(() => ({
        workingCount: Number(document.querySelector('[data-dock-trigger="working"] .dsh-ts-count')?.textContent?.trim() ?? '0'),
        workingExpanded: document.querySelector('[data-dock-trigger="working"]')?.getAttribute('aria-expanded'),
        rowSection: document.querySelector('[data-row-session-id="s-active-1"]')?.getAttribute('data-row-section'),
      }))
      assert.equal(afterRunning.workingCount, workingCountBefore + 1, 'running session must increment 进行中 count immediately')
      assert.equal(afterRunning.workingExpanded, 'true', 'working dock must auto-expand when selected session starts running')
      assert.equal(afterRunning.rowSection, 'working')

      // Manual collapse of working dock while s-active-1 is still running must be respected!
      await page.click('[data-dock-trigger="working"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-dock-trigger="working"]')?.getAttribute('aria-expanded') === 'false',
      )

      // showWorking === false must remove `working` dock row completely (no phantom `进行中 0`)
      await page.click('.dsh-ts-header-actions button[aria-label*="视图选项"]')
      await page.waitForSelector('[data-dsh-ts-popover="true"]')
      await page.click('[data-dsh-ts-popover="true"] button:has-text("单独显示「进行中」分区")')
      await page.waitForFunction(() => !document.querySelector('[data-dock-trigger="working"]'))
      const dockKeysWhenHidden = await page.evaluate(() =>
        [...document.querySelectorAll('[data-dock-trigger]')].map((el) => el.getAttribute('data-dock-trigger')),
      )
      assert.deepEqual(dockKeysWhenHidden, ['snoozed', 'settled'])
      // Restore showWorking === true
      await page.click('[data-dsh-ts-popover="true"] button:has-text("单独显示「进行中」分区")')
      await page.waitForSelector('[data-dock-trigger="working"]')
      await page.keyboard.press('Escape')

      // Kettu + T3 centered Command Search overlay: click `🔍` trigger (no cramped inline sidebar input!)
      await page.click('[data-command-search-trigger="true"]')
      await page.waitForSelector('[data-command-search-dialog="true"]')
      const cmdEmptyState = await page.evaluate(() => {
        const dialog = document.querySelector('[data-command-search-dialog="true"]')
        const rect = dialog.getBoundingClientRect()
        return {
          hasInlineSidebarSearch: Boolean(document.querySelector('.dsh-ts-search-input')),
          dialogWidth: Math.round(rect.width),
          hasRecentGroup: Boolean(dialog.querySelector('[data-cmd-group="recent"]')),
          hasActionsGroup: Boolean(dialog.querySelector('[data-cmd-group="actions"]')),
          recentCount: dialog.querySelectorAll('[data-cmd-group="recent"] [data-cmd-item-kind="session"]').length,
        }
      })
      assert.equal(cmdEmptyState.hasInlineSidebarSearch, false, 'narrow sidebar must no longer render inline search bar')
      assert.ok(cmdEmptyState.dialogWidth >= 560 && cmdEmptyState.dialogWidth <= 640, `centered command search width ${cmdEmptyState.dialogWidth}px should be ~620px`)
      assert.equal(cmdEmptyState.hasRecentGroup, true, 'empty search must immediately display Recent Sessions')
      assert.equal(cmdEmptyState.hasActionsGroup, true, 'empty search must immediately display Quick Actions')
      assert.equal(cmdEmptyState.recentCount, 6)

      // Escape closes Command Search cleanly
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-command-search-dialog="true"]'))

      // Cmd/Ctrl+K opens Command Search, supports Tab scope switching, multi-word <mark> highlights, full-text API hit + Arrow/Enter jump!
      await page.keyboard.press('Control+k')
      await page.waitForSelector('[data-command-search-dialog="true"]')
      await page.fill('[data-command-search-input="true"]', 'canary latency')
      await page.waitForSelector('[data-cmd-group="messages"] [data-cmd-item-kind="message"]', { timeout: 3000 })
      const cmdSearchHitState = await page.evaluate(() => {
        const dialog = document.querySelector('[data-command-search-dialog="true"]')
        const marks = [...dialog.querySelectorAll('[data-cmd-group="messages"] mark.dsh-cmd-mark')].map((m) => m.textContent.toLowerCase())
        const msgCount = dialog.querySelector('[data-cmd-scope-count="messages"]')?.textContent?.trim()
        return { marks, msgCount }
      })
      assert.ok(cmdSearchHitState.marks.includes('canary') && cmdSearchHitState.marks.includes('latency'), `multi-word <mark> highlights missing: ${JSON.stringify(cmdSearchHitState.marks)}`)
      assert.equal(cmdSearchHitState.msgCount, '1')

      // Tab cycles scope to `sessions`, then `messages`
      await page.keyboard.press('Tab')
      await page.waitForFunction(() => document.querySelector('[data-cmd-scope="sessions"]')?.getAttribute('data-active') === 'true')
      await page.keyboard.press('Tab')
      await page.waitForFunction(() => document.querySelector('[data-cmd-scope="messages"]')?.getAttribute('data-active') === 'true')
      // Press Enter on the highlighted message hit (`s-active-2`) -> closes dialog & jumps to `s-active-2`!
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => !document.querySelector('[data-command-search-dialog="true"]'))
      await page.waitForSelector('[data-conv-session="s-active-2"]')
      // Switch back to s-active-1 and expand working dock so downstream contrast check sees working row too
      await page.evaluate(() => window.__REAL_M2__.selectSession('s-active-1'))
      await page.waitForSelector('[data-conv-session="s-active-1"]')

      // Hero hideChrome + motion=off
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(true))
      await page.waitForFunction(() => !document.querySelector('[data-dsh-sora-header-panels="true"]'))
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(false))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      const motionOff = await page.evaluate(() => {
        document.documentElement.dataset.motion = 'off'
        return {
          hdr: getComputedStyle(document.querySelector('[data-header-panel="prompt-stash"]')).transitionDuration,
          dock: getComputedStyle(document.querySelector('[data-dock-trigger="working"]')).transitionDuration,
        }
      })
      assert.equal(motionOff.hdr, '0s')
      assert.equal(motionOff.dock, '0s')

      // =========================================================================
      // 6. Real `FleetOverviewPage` via top capsule click (`dsh-sora-fleet`)
      //    + Important #4 live sessionSignature refresh on title update
      // =========================================================================
      await page.click('[data-sidebar-panel-capsule="dsh-sora-fleet"]')
      await page.waitForSelector('[data-fleet-session="s-active-1"]')
      const fleetStats = await page.evaluate(() => ({
        fleets: document.querySelector('[data-stat-fleets]').textContent,
        members: document.querySelector('[data-stat-members]').textContent,
        running: document.querySelector('[data-stat-running]').textContent,
        completed: document.querySelector('[data-stat-completed]').textContent,
        title: document.querySelector('[data-fleet-session="s-active-1"] .dsh-fleet-card-title')?.textContent?.trim(),
      }))
      assert.deepEqual(fleetStats, {
        fleets: '1',
        members: '2',
        running: '1',
        completed: '1',
        title: 'Alpha Active Feature',
      })
      const postCountBeforeRename = fleetPostRequests.length
      assert.ok(postCountBeforeRename >= 1)

      // Important #4 live verification: renaming session title updates sessionSignature & re-fetches live
      await page.evaluate(() => {
        const s = window.__REAL_M2__.ctx.get('sessions').store
        const prev = s.getSnapshot()
        s.set({
          ...prev,
          byId: {
            ...prev.byId,
            's-active-1': { ...prev.byId['s-active-1'], title: 'Alpha Fleet Renamed' },
          },
        })
      })
      await page.waitForFunction(() =>
        document.querySelector('[data-fleet-session="s-active-1"] .dsh-fleet-card-title')?.textContent?.trim() === 'Alpha Fleet Renamed',
      )
      assert.ok(fleetPostRequests.length > postCountBeforeRename, 'title change must trigger FleetOverview re-fetch via sessionSignature')

      await page.click('[data-fleet-open="s-active-1"]')
      await page.waitForSelector('[data-conv-session="s-active-1"]', { timeout: 3000 })
      const jumpRes = await page.evaluate(() => ({
        storedView: JSON.parse(localStorage.getItem('dsh.conversation.s-active-1') || '{}').view,
        log: window.__REAL_M2__.getJumpLog(),
      }))
      assert.equal(jumpRes.storedView, 'fleet')
      assert.ok(jumpRes.log.some(([op, sid, view]) => op === 'activate' && sid === 's-active-1' && view === 'fleet'))

      // Progressive degradation when extra community tabs unregister
      await page.evaluate(() => window.__REAL_M2__.removeExtraTabs())
      await page.waitForFunction(() => document.querySelectorAll('[data-header-panel]').length === 2, null, { timeout: 3000 })
      const remainingBtns = await page.evaluate(() =>
        [...document.querySelectorAll('[data-header-panel]')].map((el) => el.getAttribute('data-header-panel')),
      )
      assert.deepEqual(remainingBtns, ['artifact', 'prompt-stash'])

      // =========================================================================
      // 7. Pixel-level verification of T3 dock readability across all 10 themes,
      //    blank Hero borderless header, and Windows frameless title bar layout
      // =========================================================================
      const contrastChecks = await page.evaluate((themes) => {
        const parseRgb = (cssColor) => {
          const m = String(cssColor).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
          if (!m) return null
          return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 }
        }
        const relLum = ({ r, g, b }) => {
          const chan = (c) => {
            const s = c / 255
            return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
          }
          return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
        }
        const ratio = (c1, c2) => {
          const l1 = relLum(c1)
          const l2 = relLum(c2)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }
        const results = []
        for (const t of themes) {
          document.documentElement.setAttribute('data-dsh-theme', t.id)
          document.body.toggleAttribute('data-ds-dark-theme', t.appearance === 'dark')
          const sidebarEl = document.querySelector('.pI_x6G_sidebarCol')
          const emptyTrigger = document.querySelector('[data-dock-trigger="snoozed"][data-empty="true"]')
          const countEl = emptyTrigger?.querySelector('.dsh-ts-count')
          const workingRow = document.querySelector('[data-dock-list="working"] [data-working="true"]')
          const sideBg = parseRgb(getComputedStyle(sidebarEl).backgroundColor)
          const triggerCs = getComputedStyle(emptyTrigger)
          const countCs = getComputedStyle(countEl)
          const workingCs = workingRow ? getComputedStyle(workingRow) : null
          results.push({
            id: t.id,
            triggerOpacity: triggerCs.opacity,
            countOpacity: countCs.opacity,
            workingOpacity: workingCs?.opacity ?? '1',
            triggerContrast: ratio(parseRgb(triggerCs.color), sideBg),
            countContrast: ratio(parseRgb(countCs.color), sideBg),
          })
        }
        document.documentElement.setAttribute('data-dsh-theme', 'light-default')
        document.body.toggleAttribute('data-ds-dark-theme', false)
        return results
      }, builtinThemeIds)

      for (const r of contrastChecks) {
        assert.equal(r.triggerOpacity, '1', `${r.id} empty dock trigger opacity must be 1`)
        assert.equal(r.countOpacity, '1', `${r.id} dock count opacity must be 1`)
        assert.equal(r.workingOpacity, '1', `${r.id} working row opacity must be 1`)
        assert.ok(r.triggerContrast >= 3.0, `${r.id} empty dock trigger contrast ${r.triggerContrast.toFixed(2)} < 3.0`)
        assert.ok(r.countContrast >= 3.0, `${r.id} dock count contrast ${r.countContrast.toFixed(2)} < 3.0`)
      }

      // Blank Hero header must have zero bottom border while keeping transparent drag region
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(true))
      await page.waitForSelector('header.wSkVaW_headerBlank')
      const blankHeroBorder = await page.evaluate(() => {
        const hdr = document.querySelector('header.wSkVaW_headerBlank')
        const cs = getComputedStyle(hdr)
        return { borderBottomWidth: cs.borderBottomWidth, backgroundColor: cs.backgroundColor }
      })
      assert.equal(blankHeroBorder.borderBottomWidth, '0px', 'blank Hero header must not render bottom hairline')
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(false))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      // Windows frameless hidden title bar (`data-sora-win-titlebar="true"`, strictly without `data-platform`) verification
      const winCollapsedCheck = await page.evaluate(() => {
        const root = document.documentElement
        delete root.dataset.platform
        root.dataset.soraWinTitlebar = 'true'
        root.style.setProperty('--mygo-titlebar-inset-right', '138px')
        root.style.setProperty('--mygo-titlebar-height', '48px')
        const hdr = document.querySelector('header[data-window-drag]')
        const titleRow = document.querySelector('.wSkVaW_titleRow')
        const logoRow = document.querySelector('.hHd-Xa_logoRow')
        const sidebarToggle = logoRow?.querySelector('[data-sidebar-toggle]')
        const btn = document.querySelector('[data-header-panel="artifact"]')
        const panelBtns = [...document.querySelectorAll('[data-header-panel]')]
        const panels = document.querySelector('.dsh-hdr-panels')
        const corner = document.querySelector('.wSkVaW_headerCorner')
        const cornerAfterCs = getComputedStyle(corner, '::after')
        const panelsAfterCs = getComputedStyle(panels, '::after')
        const cy = (el) => {
          const r = el.getBoundingClientRect()
          return Number(((r.top + r.bottom) / 2).toFixed(2))
        }
        return {
          hasDataPlatform: root.hasAttribute('data-platform'),
          hdrPadRight: getComputedStyle(hdr).paddingRight,
          hdrRegion: getComputedStyle(hdr).getPropertyValue('--app-region').trim(),
          hdrBottom: Number(hdr.getBoundingClientRect().bottom.toFixed(2)),
          titleRowCenterY: cy(titleRow),
          logoRowHeight: Number(logoRow.getBoundingClientRect().height.toFixed(2)),
          logoRowCenterY: cy(logoRow),
          sidebarToggleTop: Number(sidebarToggle.getBoundingClientRect().top.toFixed(2)),
          sidebarToggleCenterY: cy(sidebarToggle),
          panelBtnCenterYs: panelBtns.map(cy),
          btnRegion: getComputedStyle(btn).getPropertyValue('--app-region').trim(),
          cornerAfterContent: cornerAfterCs.content,
          cornerAfterWidth: cornerAfterCs.width,
          cornerAfterHeight: cornerAfterCs.height,
          panelsAfterContent: panelsAfterCs.content,
        }
      })
      assert.equal(winCollapsedCheck.hasDataPlatform, false, 'Windows mygo shell must never set data-platform')
      assert.equal(winCollapsedCheck.hdrPadRight, '154px', 'Windows collapsed rightbar header must clear 138px + 16px')
      assert.equal(winCollapsedCheck.hdrRegion, 'drag')
      assert.equal(winCollapsedCheck.btnRegion, 'no-drag')
      assert.ok(Math.abs(winCollapsedCheck.hdrBottom - 76) <= 1, `Windows header bottom=${winCollapsedCheck.hdrBottom}px must be 76±1px`)
      assert.ok(Math.abs(winCollapsedCheck.titleRowCenterY - 24) <= 1, `Windows titleRow centerY=${winCollapsedCheck.titleRowCenterY}px must align to 24±1px`)
      assert.ok(Math.abs(winCollapsedCheck.logoRowHeight - 48) <= 1, `Windows expanded logoRow height=${winCollapsedCheck.logoRowHeight}px must be 48±1px`)
      assert.ok(Math.abs(winCollapsedCheck.logoRowCenterY - 24) <= 1, `Windows logoRow centerY=${winCollapsedCheck.logoRowCenterY}px must align to 24±1px`)
      assert.ok(winCollapsedCheck.sidebarToggleTop >= 8, `Windows sidebar toggle top=${winCollapsedCheck.sidebarToggleTop}px must clear 8px top resize strip`)
      assert.ok(Math.abs(winCollapsedCheck.sidebarToggleCenterY - 24) <= 1, `Windows sidebar toggle centerY=${winCollapsedCheck.sidebarToggleCenterY}px must align to 24±1px`)
      for (const btnCy of winCollapsedCheck.panelBtnCenterYs) {
        assert.ok(Math.abs(btnCy - 24) <= 1, `Windows header panel button centerY=${btnCy}px must align to 24±1px`)
      }
      assert.notEqual(winCollapsedCheck.cornerAfterContent, 'none', 'Windows .wSkVaW_headerCorner::after divider must render when rightbar is collapsed')
      assert.equal(winCollapsedCheck.cornerAfterWidth, '1px')
      assert.equal(winCollapsedCheck.cornerAfterHeight, '16px')
      assert.equal(winCollapsedCheck.panelsAfterContent, 'none', 'legacy .dsh-hdr-panels::after must be removed so divider never sits in the middle')

      // Windows collapsed sidebar toggle clears 8px top resize strip & remains clickable
      await page.click('.hHd-Xa_logoRow [data-sidebar-toggle]')
      await page.waitForSelector('.hHd-Xa_root.hHd-Xa_collapsed')
      const winCollapsedRail = await page.evaluate(() => {
        const toggleBtn = document.querySelector('.hHd-Xa_root.hHd-Xa_collapsed [data-sidebar-toggle]')
        return {
          top: Number(toggleBtn.getBoundingClientRect().top.toFixed(2)),
          region: getComputedStyle(toggleBtn).getPropertyValue('--app-region').trim(),
        }
      })
      assert.ok(winCollapsedRail.top >= 8, `Windows collapsed rail toggle top=${winCollapsedRail.top}px must clear 8px top resize strip`)
      assert.equal(winCollapsedRail.region, 'no-drag')
      await page.click('.hHd-Xa_root.hHd-Xa_collapsed [data-sidebar-toggle]')
      await page.waitForSelector('.hHd-Xa_root:not(.hHd-Xa_collapsed)')

      // Windows blank Hero keeps 48px min-height without hairline; global panel clears top drag bar & right controls
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(true))
      await page.waitForSelector('header.wSkVaW_headerBlank')
      const winBlankHero = await page.evaluate(() => {
        const hdr = document.querySelector('header.wSkVaW_headerBlank')
        const cs = getComputedStyle(hdr)
        return { minHeight: cs.minHeight, borderBottomWidth: cs.borderBottomWidth, region: cs.getPropertyValue('--app-region').trim() }
      })
      assert.equal(winBlankHero.minHeight, '48px', 'Windows blank Hero header must reserve 48px drag height')
      assert.equal(winBlankHero.borderBottomWidth, '0px')
      assert.equal(winBlankHero.region, 'drag')
      await page.evaluate(() => window.__REAL_M2__.setHeroBlank(false))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      await page.click('[data-sidebar-panel-capsule="dsh-sora-fleet"]')
      await page.waitForSelector('.pI_x6G_mainPanel[data-global-panel] .dsh-fleet-header')
      const winGlobalCheck = await page.evaluate(() => {
        const panel = document.querySelector('.pI_x6G_mainPanel[data-global-panel]')
        const fleetHdr = panel.querySelector('.dsh-fleet-header')
        const btn = panel.querySelector('button')
        return {
          panelPadTop: getComputedStyle(panel).paddingTop,
          panelRegion: getComputedStyle(panel).getPropertyValue('--app-region').trim(),
          fleetHdrPadRight: getComputedStyle(fleetHdr).paddingRight,
          btnRegion: btn ? getComputedStyle(btn).getPropertyValue('--app-region').trim() : 'no-drag',
        }
      })
      assert.equal(winGlobalCheck.panelPadTop, '48px', 'Windows global panel must reserve 48px top drag strip')
      assert.equal(winGlobalCheck.panelRegion, 'drag')
      assert.equal(winGlobalCheck.fleetHdrPadRight, '154px', 'Windows global panel header must clear 138px + 16px')
      assert.equal(winGlobalCheck.btnRegion, 'no-drag')
      await page.evaluate(() => window.__REAL_M2__.selectPanel(null))
      await page.waitForSelector('[data-dsh-sora-header-panels="true"]')

      // Expand rightbar in push mode -> main header does NOT reserve 138px gap, ::after hides, dockkit strip clears 138+8px,
      // strip height is strictly 38px (centerY 24px), Prompt Stash header aligns bottom to 76px & buttons stay at y >= 48px
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForSelector('[data-sidebar-right-panel="push"][data-sidebar-right-open="true"] .dsh-ps-header')
      const winPushCheck = await page.evaluate(() => {
        const hdr = document.querySelector('header[data-window-drag]')
        const corner = document.querySelector('.wSkVaW_headerCorner')
        const strip = document.querySelector('[data-dockkit-strip]')
        const stripTabs = strip?.querySelector('[data-dockkit-strip-tabs]')
        const tabEl = stripTabs?.querySelector('[role="tab"]') ?? stripTabs?.firstElementChild
        const psHeader = document.querySelector('.dsh-ps-header')
        const psBtns = [...(psHeader?.querySelectorAll('button') ?? [])]
        const cy = (el) => {
          const r = el.getBoundingClientRect()
          return Number(((r.top + r.bottom) / 2).toFixed(2))
        }
        return {
          hdrPadRight: parseFloat(getComputedStyle(hdr).paddingRight),
          hdrBottom: Number(hdr.getBoundingClientRect().bottom.toFixed(2)),
          afterContent: getComputedStyle(corner, '::after').content,
          stripPadRight: getComputedStyle(strip).paddingRight,
          stripHeight: Number(strip.getBoundingClientRect().height.toFixed(2)),
          stripTabCenterY: tabEl ? cy(tabEl) : -1,
          psHeaderBottom: Number(psHeader.getBoundingClientRect().bottom.toFixed(2)),
          psButtons: psBtns.map((b) => {
            const r = b.getBoundingClientRect()
            return {
              top: Number(r.top.toFixed(2)),
              rightDist: Number((window.innerWidth - r.right).toFixed(2)),
            }
          }),
          stripRegion: getComputedStyle(strip).getPropertyValue('--app-region').trim(),
          tabsRegion: stripTabs ? getComputedStyle(stripTabs).getPropertyValue('--app-region').trim() : '',
        }
      })
      assert.ok(winPushCheck.hdrPadRight < 40, `push mode main header must not waste 138px whitespace, got ${winPushCheck.hdrPadRight}px`)
      assert.equal(winPushCheck.afterContent, 'none', '::after divider must hide while rightbar occupies push track')
      assert.equal(winPushCheck.stripPadRight, '146px', 'rightbar dockkit strip must clear 138px + 8px')
      assert.ok(Math.abs(winPushCheck.stripHeight - 38) <= 1, `Windows dockkit strip height=${winPushCheck.stripHeight}px must be 38±1px`)
      assert.ok(Math.abs(winPushCheck.stripTabCenterY - 24) <= 1, `Windows dockkit tab centerY=${winPushCheck.stripTabCenterY}px must align to 24±1px`)
      assert.ok(Math.abs(winPushCheck.psHeaderBottom - 76) <= 1, `Windows rightbar strip+header bottom=${winPushCheck.psHeaderBottom}px must be 76±1px`)
      assert.ok(Math.abs(winPushCheck.psHeaderBottom - winPushCheck.hdrBottom) <= 1, `Windows rightbar bottom (${winPushCheck.psHeaderBottom}) must align with main header (${winPushCheck.hdrBottom})`)
      assert.ok(winPushCheck.psButtons.length > 0, 'Windows Prompt Stash header must render action buttons')
      for (const b of winPushCheck.psButtons) {
        const invadesCaption = b.top < 48 && b.rightDist < 138
        assert.equal(invadesCaption, false, `Windows Prompt Stash button (top=${b.top}, rightDist=${b.rightDist}) must not invade MyGoCaption (y<48 && right<138)`)
        assert.ok(b.top >= 48, `Windows Prompt Stash button top=${b.top}px must stay at y >= 48px`)
      }
      assert.equal(winPushCheck.stripRegion, 'drag')
      if (winPushCheck.tabsRegion) {
        assert.equal(winPushCheck.tabsRegion, 'no-drag')
      }

      // Close rightbar & verify Windows fullscreen resets clearance to 0 / 16px and hides ::after divider
      await page.click('[data-header-panel="prompt-stash"]')
      await page.waitForFunction(() => !document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open="true"]'))
      const winFullscreenCheck = await page.evaluate(() => {
        const root = document.documentElement
        root.toggleAttribute('data-fullscreen', true)
        root.style.setProperty('--mygo-titlebar-inset-right', '0px')
        root.style.setProperty('--mygo-titlebar-height', '0px')
        const hdr = document.querySelector('header[data-window-drag]')
        const corner = document.querySelector('.wSkVaW_headerCorner')
        return {
          hdrPadRight: getComputedStyle(hdr).paddingRight,
          afterContent: getComputedStyle(corner, '::after').content,
        }
      })
      assert.equal(winFullscreenCheck.hdrPadRight, '16px', 'Windows fullscreen must reset header right padding')
      assert.equal(winFullscreenCheck.afterContent, 'none', 'Windows fullscreen must hide ::after divider')

      // =========================================================================
      // 8. macOS frameless hidden title bar (`data-sora-mac-titlebar="true"`)
      //    in a fresh page initialized with darwin platform at document start
      // =========================================================================
      const macPage = await context.newPage()
      macPage.on('pageerror', (err) => pageErrors.push(`[mac] ${err.message}`))
      await macPage.goto(`${baseUrl}/harness.html?platform=darwin`, { waitUntil: 'domcontentloaded' })
      await macPage.waitForFunction(() => Boolean(window.__DSH_STATIC__))
      for (const path of [
        '/bundles/renderer.js',
        '/bundles/context-menu.js',
        '/bundles/layout.js',
        '/bundles/sidebar-right.js',
        '/bundles/sidebar.js',
        '/bundles/entry-custom.js',
        '/bundles/artifact.js',
        '/bundles/task-sidebar.js',
        '/bundles/prompt-stash.js',
      ]) {
        await macPage.addScriptTag({ url: `${baseUrl}${path}` })
      }
      await macPage.evaluate(async () => {
        const S = window.__DSH_STATIC__
        const M = window.__DSH_LOADED_MODULES__
        const React = S.react
        const { Context } = S['@deepseek-ai/cordis']
        const { createSnapshotStore } = S['@deepseek-ai/dsh-client-store']
        const ctx = new Context()
        const localeService = {
          getSnapshot: () => ({ active: 'zh', locale: 'zh', revision: 1 }),
          current: () => 'zh',
          locale: 'zh',
          subscribe: () => () => {},
          register: () => () => {},
          bind: () => (k) => k,
        }
        ctx.reflect.provide('locale', localeService)
        ctx.reflect.provide('theme', {
          getTheme: () => ({
            preference: 'light',
            active: { id: 'light', colorScheme: 'light', tokens: {} },
            fontSizes: { ui: 13, content: 14, code: 13, terminal: 13 },
            fontFamilies: { ui: '', content: '', code: '', terminal: '' },
          }),
        })
        ctx.reflect.provide('shortcuts', { catalog: createSnapshotStore([]), register: () => () => {}, closeWindow: () => Promise.resolve() })
        ctx.reflect.provide('resources', { pin: () => () => {} })
        ctx.reflect.provide('pluginNavigation', { openList: () => {}, create: () => {} })
        const sessionsStore = createSnapshotStore({
          ids: ['s-mac-1'],
          byId: { 's-mac-1': { id: 's-mac-1', title: 'Mac Session', updatedAt: Date.now(), retainedBy: { mainView: 1 } } },
          phase: 'ready',
          projectionsBySession: {},
        })
        const statusStore = createSnapshotStore(new Map([['s-mac-1', { running: false, pendingInteraction: null, completionUnread: false }]]))
        const wsStore = createSnapshotStore({
          items: [{ workspaceId: 'ws-1', path: '/repo/dsh-sora', title: 'dsh-sora', sessionIds: ['s-mac-1'] }],
          archivedSessionIds: [],
          pinnedSessionIds: [],
          phase: 'ready',
        })
        const allowStore = createSnapshotStore(true)
        const macSessionSnapStore = createSnapshotStore({ id: 's-mac-1', blank: true, messageCount: 0 })
        const macConvSnapStore = createSnapshotStore({ phase: 'blank', turnCount: 0 })
        const macBinding = createSnapshotStore({
          key: 's-mac-1',
          ctx: { effect: () => () => {} },
          ready: true,
          props: { sessionId: 's-mac-1' },
          hooks: {
            session: macSessionSnapStore,
            conversation: macConvSnapStore,
          },
          keyedHooks: {},
        })
        ctx.reflect.provide('sessions', {
          store: sessionsStore,
          list: sessionsStore,
          retain: (id) => ({ sessionId: id, ready: Promise.resolve(), release() {} }),
          binding: () => ({ session: macSessionSnapStore }),
          scope: (id) => id,
        })
        ctx.reflect.provide('uiSession', {
          adapter: { current: macBinding, bindingSource: () => macBinding, renderArea: (_b, p) => p.children },
        })
        ctx.reflect.provide('uiWorkspace', { startSession: () => {}, openSession: () => {}, selectSession: () => {} })
        ctx.reflect.provide('uiConversation', { binding: () => ({ activate: () => {} }) })
        ctx.reflect.provide('remote.artifact', {
          listArtifacts: async () => ({ ok: true, value: { artifacts: [], root: '/tmp', palette: null } }),
          readArtifact: async () => ({ ok: false, error: { message: 'none' } }),
          listArtifactVersions: async () => ({ ok: true, value: { versions: [] } }),
          readArtifactVersion: async () => ({ ok: false, error: { message: 'none' } }),
          restoreArtifactVersion: async () => ({ ok: false, error: { message: 'none' } }),
          deleteArtifact: async () => ({ ok: true, value: {} }),
          writeArtifact: async () => ({ ok: true, value: {} }),
        })
        ctx.reflect.provide('remote', { $mount: async () => async () => {}, $on: () => () => {} })
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-renderer'])
        await new Promise((r) => setTimeout(r, 20))
        const slots = ctx.get('slots')
        slots.installLocale(localeService)
        slots.provideRoot({
          hooks: { sessions: sessionsStore, sessionStatus: statusStore, workspaces: wsStore },
          keyedHooks: { remoteAccess: () => allowStore },
        })
        slots.installScope('session', { current: macBinding, bindingSource: () => macBinding, renderArea: (_b, p) => p.children })
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-context-menu'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-layout'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-sidebar'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-entry-customization'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-sidebar-right'])
        ctx.plugin(M['dsh-artifact'])
        const macHeroBlankStore = createSnapshotStore(true)
        function MacConversationSurface({ renderSlot }) {
          const [, setTick] = React.useState(0)
          React.useEffect(() => macHeroBlankStore.subscribe(() => setTick((n) => n + 1)), [])
          const heroBlank = macHeroBlankStore.getSnapshot()
          return React.createElement(
            'div',
            { className: 'm2-conv-shell' },
            React.createElement(
              'header',
              {
                className: heroBlank ? 'wSkVaW_header wSkVaW_headerBlank' : 'wSkVaW_header',
                'data-window-drag': 'true',
              },
              React.createElement('div', { className: 'wSkVaW_headerLeading' }),
              React.createElement(
                'div',
                { className: 'wSkVaW_titleRow' },
                React.createElement(
                  'div',
                  { className: 'wSkVaW_titleCluster' },
                  heroBlank ? null : React.createElement('span', { className: 'wSkVaW_crumbCurrent' }, 'Mac Session'),
                ),
                React.createElement(
                  'div',
                  { className: 'wSkVaW_headerUtilities', 'data-conversation-header-utilities': '' },
                  renderSlot('conversation.session.header.utilities', { hideChrome: heroBlank }),
                ),
                React.createElement(
                  'div',
                  { className: 'wSkVaW_headerCorner', 'data-conversation-header-corner': '' },
                  renderSlot('conversation.session.header.corner', { hideChrome: heroBlank }),
                ),
              ),
              heroBlank
                ? null
                : React.createElement(
                    'div',
                    { className: 'wSkVaW_tabs' },
                    React.createElement(
                      'div',
                      { className: 'wSkVaW_viewTabs', role: 'tablist' },
                      React.createElement('button', { type: 'button', role: 'tab', 'aria-selected': 'true', className: 'wSkVaW_tab wSkVaW_tabActive' }, '对话'),
                      React.createElement('button', { type: 'button', role: 'tab', 'aria-selected': 'false', className: 'wSkVaW_tab' }, '轨迹'),
                    ),
                  ),
            ),
          )
        }
        slots.inject('main', () =>
          slots.register(
            {
              name: 'main',
              key: 'conversation',
              scope: 'session',
              children: {
                'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
                'conversation.session.header.corner': { kind: 'single', scope: 'session' },
              },
            },
            MacConversationSurface,
          ),
        )
        ctx.plugin(M['@dsh-sora/dsh-prompt-stash'])
        ctx.plugin(M['@dsh-sora/dsh-task-sidebar'])
        await new Promise((r) => setTimeout(r, 80))
        ctx.get('uiRenderer').mount(document.getElementById('root'))
        window.__MAC_CTX__ = ctx
        window.__MAC_SET_HERO_BLANK__ = (b) => {
          macSessionSnapStore.set({ id: 's-mac-1', blank: b, messageCount: b ? 0 : 2 })
          macConvSnapStore.set({ phase: b ? 'blank' : 'active', turnCount: b ? 0 : 1 })
          macHeroBlankStore.set(b)
        }
      })

      await macPage.waitForSelector('.hHd-Xa_logoRow [data-sidebar-toggle]')
      const macCheck = await macPage.evaluate(() => {
        const isOpaque = (cssColor) => {
          const m = String(cssColor).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
          if (!m) return false
          return m[4] === undefined ? true : Number(m[4]) === 1
        }
        const logoRow = document.querySelector('.hHd-Xa_logoRow')
        const brandEl = logoRow?.querySelector('.hHd-Xa_brand')
        const topStrip = document.querySelector('.hHd-Xa_topStrip')
        const toggleBtn = logoRow?.querySelector('[data-sidebar-toggle]')
        const toggleRect = toggleBtn?.getBoundingClientRect()
        const frame = document.querySelector('.pI_x6G_frame')
        const sidebarCol = document.querySelector('.pI_x6G_sidebarCol')
        const sidebarRoot = document.querySelector('.hHd-Xa_root')
        const newSessionBtn = document.querySelector('.hHd-Xa_newSession')
        const blankHeader = document.querySelector('header.wSkVaW_headerBlank')
        return {
          hasDataPlatform: document.documentElement.hasAttribute('data-platform'),
          hasTopStrip: Boolean(topStrip),
          logoRowDisplay: getComputedStyle(logoRow).display,
          logoRowHeight: Math.round(logoRow.getBoundingClientRect().height),
          logoRowPadLeft: getComputedStyle(logoRow).paddingLeft,
          logoRowRegion: getComputedStyle(logoRow).getPropertyValue('--app-region').trim(),
          brandDisplay: brandEl ? getComputedStyle(brandEl).display : 'missing',
          toggleVisible: Boolean(toggleRect && toggleRect.width > 0 && toggleRect.height > 0),
          toggleLeft: toggleRect ? Math.round(toggleRect.left) : -1,
          toggleRegion: toggleBtn ? getComputedStyle(toggleBtn).getPropertyValue('--app-region').trim() : '',
          htmlOpaque: isOpaque(getComputedStyle(document.documentElement).backgroundColor),
          bodyOpaque: isOpaque(getComputedStyle(document.body).backgroundColor),
          frameOpaque: isOpaque(getComputedStyle(frame).backgroundColor),
          sidebarColOpaque: isOpaque(getComputedStyle(sidebarCol).backgroundColor),
          sidebarRootOpaque: isOpaque(getComputedStyle(sidebarRoot).backgroundColor),
          newSessionOpaque: newSessionBtn ? isOpaque(getComputedStyle(newSessionBtn).backgroundColor) : false,
          blankHeaderMinHeight: getComputedStyle(blankHeader).minHeight,
          blankHeaderBorderBottom: getComputedStyle(blankHeader).borderBottomWidth,
          blankHeaderRegion: getComputedStyle(blankHeader).getPropertyValue('--app-region').trim(),
        }
      })
      assert.equal(macCheck.hasDataPlatform, false, 'macOS mygo shell must never set data-platform')
      assert.equal(macCheck.hasTopStrip, false, 'non-Electron macOS sidebar renders .hHd-Xa_logoRow instead of Electron .hHd-Xa_topStrip')
      assert.notEqual(macCheck.logoRowDisplay, 'none', 'macOS must keep .hHd-Xa_logoRow container visible for sidebar toggle')
      assert.equal(macCheck.logoRowHeight, 44, 'macOS expanded .hHd-Xa_logoRow must be compact 44px single row')
      assert.equal(macCheck.logoRowPadLeft, '86px', 'macOS expanded .hHd-Xa_logoRow must clear traffic lights (78px + 8px)')
      assert.equal(macCheck.logoRowRegion, 'drag')
      assert.equal(macCheck.brandDisplay, 'none', 'macOS must hide duplicate .hHd-Xa_brand inside .hHd-Xa_logoRow')
      assert.equal(macCheck.toggleVisible, true, 'macOS sidebar collapse toggle must remain visible')
      assert.ok(macCheck.toggleLeft >= 78, `macOS sidebar collapse toggle left=${macCheck.toggleLeft}px must not overlap traffic lights`)
      assert.equal(macCheck.toggleRegion, 'no-drag')
      assert.equal(macCheck.htmlOpaque, true, 'macOS html background must be opaque solid skin color')
      assert.equal(macCheck.bodyOpaque, true, 'macOS body background must be opaque solid skin color')
      assert.equal(macCheck.frameOpaque, true, 'macOS .pI_x6G_frame background must be opaque solid skin color')
      assert.equal(macCheck.sidebarColOpaque, true, 'macOS .pI_x6G_sidebarCol must be opaque solid skin color')
      assert.equal(macCheck.sidebarRootOpaque, true, 'macOS .hHd-Xa_root must be opaque solid skin color')
      assert.equal(macCheck.newSessionOpaque, true, 'macOS .hHd-Xa_newSession must be opaque elevated button color')
      assert.equal(macCheck.blankHeaderMinHeight, '44px')
      assert.equal(macCheck.blankHeaderBorderBottom, '0px')
      assert.equal(macCheck.blankHeaderRegion, 'drag')

      // Switch macOS view to active conversation with tabs + expanded Prompt Stash rightbar ->
      // verify logoRow, titleRow, panel buttons & dockkit tab all share centerY = 22±1px and 76±1px bottom rule
      await macPage.evaluate(() => window.__MAC_SET_HERO_BLANK__(false))
      await macPage.waitForSelector('[data-header-panel="prompt-stash"]')
      await macPage.click('[data-header-panel="prompt-stash"]')
      await macPage.waitForSelector('[data-sidebar-right-panel="push"][data-sidebar-right-open="true"] .dsh-ps-header')
      const macGeometry = await macPage.evaluate(() => {
        const cy = (el) => {
          const r = el.getBoundingClientRect()
          return Number(((r.top + r.bottom) / 2).toFixed(2))
        }
        const logoRow = document.querySelector('.hHd-Xa_logoRow')
        const hdr = document.querySelector('header.wSkVaW_header')
        const titleRow = document.querySelector('.wSkVaW_titleRow')
        const panelBtns = [...document.querySelectorAll('[data-header-panel]')]
        const strip = document.querySelector('[data-dockkit-strip]')
        const stripTabs = strip?.querySelector('[data-dockkit-strip-tabs]')
        const tabEl = stripTabs?.querySelector('[role="tab"]') ?? stripTabs?.firstElementChild
        const psHeader = document.querySelector('.dsh-ps-header')
        return {
          logoRowCenterY: cy(logoRow),
          titleRowCenterY: cy(titleRow),
          panelBtnCenterYs: panelBtns.map(cy),
          hdrBottom: Number(hdr.getBoundingClientRect().bottom.toFixed(2)),
          stripHeight: Number(strip.getBoundingClientRect().height.toFixed(2)),
          stripTabCenterY: tabEl ? cy(tabEl) : -1,
          psHeaderBottom: Number(psHeader.getBoundingClientRect().bottom.toFixed(2)),
        }
      })
      assert.ok(Math.abs(macGeometry.logoRowCenterY - 22) <= 1, `macOS logoRow centerY=${macGeometry.logoRowCenterY}px must align to 22±1px`)
      assert.ok(Math.abs(macGeometry.titleRowCenterY - 22) <= 1, `macOS titleRow centerY=${macGeometry.titleRowCenterY}px must align to 22±1px`)
      for (const btnCy of macGeometry.panelBtnCenterYs) {
        assert.ok(Math.abs(btnCy - 22) <= 1, `macOS header panel button centerY=${btnCy}px must align to 22±1px`)
      }
      assert.ok(Math.abs(macGeometry.hdrBottom - 76) <= 1, `macOS header bottom=${macGeometry.hdrBottom}px must be 76±1px`)
      assert.ok(Math.abs(macGeometry.stripHeight - 38) <= 1, `macOS dockkit strip height=${macGeometry.stripHeight}px must be 38±1px`)
      assert.ok(Math.abs(macGeometry.stripTabCenterY - 22) <= 1, `macOS dockkit tab centerY=${macGeometry.stripTabCenterY}px must align to 22±1px`)
      assert.ok(Math.abs(macGeometry.psHeaderBottom - 76) <= 1, `macOS rightbar strip+header bottom=${macGeometry.psHeaderBottom}px must be 76±1px`)
      assert.ok(Math.abs(macGeometry.psHeaderBottom - macGeometry.hdrBottom) <= 1, `macOS rightbar bottom (${macGeometry.psHeaderBottom}) must align with main header (${macGeometry.hdrBottom})`)
      await macPage.click('[data-header-panel="prompt-stash"]')
      await macPage.waitForFunction(() => !document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open="true"]'))

      // Collapse sidebar in macOS non-Electron mode -> 56px narrow rail clears traffic lights (>= 44px top)
      // and automatically restores standard padding in native fullscreen
      await macPage.click('.hHd-Xa_logoRow [data-sidebar-toggle]')
      await macPage.waitForSelector('.hHd-Xa_root.hHd-Xa_collapsed')
      const macRailCheck = await macPage.evaluate(() => {
        const rootEl = document.querySelector('.hHd-Xa_root.hHd-Xa_collapsed')
        const colEl = document.querySelector('.pI_x6G_sidebarCol')
        const toggleBtn = rootEl?.querySelector('[data-sidebar-toggle]')
        const beforeCs = getComputedStyle(rootEl, '::before')
        const normal = {
          colWidth: Math.round(colEl.getBoundingClientRect().width),
          railPadTop: getComputedStyle(rootEl).paddingTop,
          toggleTop: Math.round(toggleBtn.getBoundingClientRect().top),
          toggleRegion: getComputedStyle(toggleBtn).getPropertyValue('--app-region').trim(),
          beforeHeight: beforeCs.height,
          beforeRegion: beforeCs.getPropertyValue('--app-region').trim(),
        }
        document.documentElement.toggleAttribute('data-fullscreen', true)
        document.documentElement.style.setProperty('--mygo-titlebar-inset-left', '0px')
        document.documentElement.style.setProperty('--mygo-titlebar-height', '0px')
        const fullscreen = {
          railPadTop: getComputedStyle(rootEl).paddingTop,
          beforeContent: getComputedStyle(rootEl, '::before').content,
        }
        return { normal, fullscreen }
      })
      assert.equal(macRailCheck.normal.colWidth, 56, 'non-Electron macOS collapsed sidebar must render 56px icon rail')
      assert.equal(macRailCheck.normal.railPadTop, '44px', 'macOS collapsed 56px rail must reserve 44px top clearance')
      assert.ok(macRailCheck.normal.toggleTop >= 44, `macOS collapsed rail top icon top=${macRailCheck.normal.toggleTop}px must stay below 44px traffic-light zone`)
      assert.equal(macRailCheck.normal.toggleRegion, 'no-drag')
      assert.equal(macRailCheck.normal.beforeHeight, '44px')
      assert.equal(macRailCheck.normal.beforeRegion, 'drag')
      assert.equal(macRailCheck.fullscreen.railPadTop, '18px', 'macOS fullscreen collapsed rail must remove extra 44px top clearance')
      assert.equal(macRailCheck.fullscreen.beforeContent, 'none', 'macOS fullscreen collapsed rail must remove top drag strip')

      // Narrow drawer mode (< 768px) -> .pI_x6G_leadingSeat clears traffic lights (78 + 12 = 90px) & resets to 12px in fullscreen
      await macPage.evaluate(() => {
        document.documentElement.toggleAttribute('data-fullscreen', false)
        document.documentElement.style.setProperty('--mygo-titlebar-inset-left', '78px')
        document.documentElement.style.setProperty('--mygo-titlebar-height', '44px')
      })
      await macPage.setViewportSize({ width: 700, height: 800 })
      await macPage.waitForSelector('.pI_x6G_leadingSeat')
      const macLeadingCheck = await macPage.evaluate(() => {
        const seat = document.querySelector('.pI_x6G_leadingSeat')
        const seatRect = seat.getBoundingClientRect()
        const normal = {
          left: getComputedStyle(seat).left,
          top: getComputedStyle(seat).top,
          centerY: Number(((seatRect.top + seatRect.bottom) / 2).toFixed(2)),
          region: getComputedStyle(seat).getPropertyValue('--app-region').trim(),
        }
        document.documentElement.toggleAttribute('data-fullscreen', true)
        document.documentElement.style.setProperty('--mygo-titlebar-inset-left', '0px')
        document.documentElement.style.setProperty('--mygo-titlebar-height', '0px')
        const fullscreen = {
          left: getComputedStyle(seat).left,
        }
        return { normal, fullscreen }
      })
      assert.equal(macLeadingCheck.normal.left, '90px', 'macOS drawer .pI_x6G_leadingSeat must clear traffic lights (78px + 12px)')
      assert.equal(macLeadingCheck.normal.top, '8px', 'macOS .pI_x6G_leadingSeat must center vertically in 44px strip')
      assert.ok(Math.abs(macLeadingCheck.normal.centerY - 22) <= 1, `macOS .pI_x6G_leadingSeat centerY=${macLeadingCheck.normal.centerY}px must align to 22±1px`)
      assert.equal(macLeadingCheck.normal.region, 'no-drag')
      assert.equal(macLeadingCheck.fullscreen.left, '12px', 'macOS fullscreen .pI_x6G_leadingSeat must flush back to 12px')
      await macPage.close()

      assert.deepEqual(pageErrors, [], `zero runtime page errors expected, got: ${pageErrors.join('; ')}`)
    } finally {
      if (browser) await browser.close()
      if (server) await new Promise((r) => server.close(r))
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('verifies all 6 Mode A workspace enhancements + real contextMenu ellipsis zero-border computed styles end-to-end in Chromium', async () => {
    const fixture = prepareRealUpstreamM2Fixture()
    const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-sora-mode-a-e2e-'))
    const dshHome = join(tempRoot, 'dsh-home')
    const wsDefaultDir = join(tempRoot, 'default-workspace')
    const wsAlphaDir = join(tempRoot, 'alpha-proj')
    const wsBetaDir = join(tempRoot, 'beta-proj')
    const wsGammaDir = join(tempRoot, 'gamma-proj')
    const extraPickedDir = join(tempRoot, 'extra-picked')
    const extraManualDir = join(tempRoot, 'extra-manual')
    for (const d of [dshHome, wsDefaultDir, wsAlphaDir, wsBetaDir, wsGammaDir, extraPickedDir, extraManualDir]) {
      await mkdir(d, { recursive: true })
    }
    const canonDefault = await realpath(wsDefaultDir)
    const canonAlpha = await realpath(wsAlphaDir)
    const canonBeta = await realpath(wsBetaDir)
    const canonGamma = await realpath(wsGammaDir)
    const canonExtraPicked = await realpath(extraPickedDir)
    const canonExtraManual = await realpath(extraManualDir)

    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)

    const assetsDir = join(fixture.webFrontendDist, 'assets')
    const assetFiles = await readdir(assetsDir)
    const frontendEntry = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.js'))
    const vendorCss = assetFiles.find((f) => f.startsWith('vendor-') && f.endsWith('.css'))
    const frontendCss = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.css'))
    assert.ok(frontendEntry && vendorCss && frontendCss, 'Expected dsh-web-frontend dist assets')

    const staticFiles = new Map([
      ['/bundles/renderer.js', await readFile(fixture.rendererClientJs, 'utf8')],
      ['/bundles/context-menu.js', await readFile(fixture.contextMenuClientJs, 'utf8')],
      ['/bundles/layout.js', await readFile(fixture.layoutClientJs, 'utf8')],
      ['/bundles/sidebar.js', await readFile(fixture.sidebarClientJs, 'utf8')],
      ['/bundles/task-sidebar.js', await readFile(fixture.taskSidebarBundle, 'utf8')],
    ])
    for (const f of assetFiles) {
      if (f.endsWith('.js') || f.endsWith('.css')) {
        staticFiles.set('/assets/' + f, await readFile(join(assetsDir, f), 'utf8'))
      }
    }

    const ownerConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
    const registryWorkspaces = [
      { id: 'ws-alpha', path: canonAlpha, title: 'Alpha', sessionIds: ['s-a1'] },
      { id: 'ws-gamma', path: canonGamma, title: 'Gamma', sessionIds: [] },
      { id: 'ws-default', path: canonDefault, title: 'Default Workspace', sessionIds: ['s-d1'] },
      { id: 'ws-beta', path: canonBeta, title: 'Beta', sessionIds: ['s-b1'] },
    ]
    const hostRegistry = {
      state: { defaultWorkspaceId: 'ws-default' },
      get: (id) => registryWorkspaces.find((w) => w.id === id),
      list: () => registryWorkspaces,
    }
    const stateStore = new TaskSidebarStateStore(dshHome, 'workspace')
    const additionalDirsStore = new WorkspaceAdditionalDirsStore(dshHome)
    const additionalDirsRuntime = new WorkspaceAdditionalDirsRuntime(additionalDirsStore, {
      getSessions: () => ({ list: () => [] }),
      getWorkspaceRegistry: () => hostRegistry,
      getSandboxPolicy: () => undefined,
      getSessionGrants: () => undefined,
    })

    const stateHandler = createTaskSidebarStateHandler(stateStore, () => ownerConn, {
      getDefaultWorkspaceId: () => resolveDefaultWorkspaceId(hostRegistry),
    })
    const additionalDirsHandler = createWorkspaceAdditionalDirsHandler({
      store: additionalDirsStore,
      runtime: additionalDirsRuntime,
      checkOwnerAdmission: () => null,
      readBoundedJsonBody,
      getWorkspaceRegistry: () => hostRegistry,
    })

    const bridgeCsrf = 'mode-a-e2e-csrf-token'
    let bridgePickCalls = 0

    let server
    let browser
    try {
      server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        if (url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/assets/${vendorCss}" />
  <link rel="stylesheet" href="/assets/${frontendCss}" />
  <style>html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }</style>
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
        const exp = mod.factory(window.__dshRequire);
        window.__DSH_LOADED_MODULES__[mod.id] = exp;
      },
    };
  </script>
  <script type="module" src="/assets/${frontendEntry}"></script>
</head>
<body>
  <div id="root"></div>
</body>
</html>`)
          return
        }
        if (staticFiles.has(url.pathname)) {
          const isCss = url.pathname.endsWith('.css')
          res.writeHead(200, {
            'content-type': isCss ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
          })
          res.end(staticFiles.get(url.pathname))
          return
        }
        if (url.pathname === API_STATE_PATH) {
          await stateHandler(req, res)
          return
        }
        if (url.pathname === API_WORKSPACE_ADDITIONAL_DIRS_PATH) {
          await additionalDirsHandler(req, res)
          return
        }
        if (url.pathname === '/__dsh_sora/api/bridge-config') {
          if (req.headers['x-dsh-sora-bridge'] !== '1') {
            res.writeHead(403, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            csrfToken: bridgeCsrf,
            capabilities: { pickDirectory: true, pickFile: false },
          }))
          return
        }
        if (url.pathname === '/__dsh_sora/api/pick-directory') {
          if (
            req.headers['x-dsh-sora-bridge'] !== '1'
            || req.headers['x-dsh-sora-csrf'] !== bridgeCsrf
          ) {
            res.writeHead(403, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'Missing bridge CSRF' }))
            return
          }
          bridgePickCalls += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, canceled: false, path: extraPickedDir }))
          return
        }
        res.writeHead(404)
        res.end('not found')
      })

      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()
      const baseUrl = `http://127.0.0.1:${port}`

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 840 } })
      const page = await context.newPage()
      page.setDefaultTimeout(10_000)
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => Boolean(window.__DSH_STATIC__))

      for (const u of [
        '/bundles/renderer.js',
        '/bundles/context-menu.js',
        '/bundles/layout.js',
        '/bundles/sidebar.js',
        '/bundles/task-sidebar.js',
      ]) {
        await page.addScriptTag({ url: `${baseUrl}${u}` })
      }

      const now = Date.now()
      await page.evaluate(async ({ paths, nowTs }) => {
        const req = window.__dshRequire
        const React = req('react')
        const { Context } = req('@deepseek-ai/cordis')
        const { createSnapshotStore } = req('@deepseek-ai/dsh-client-store')

        const M = window.__DSH_LOADED_MODULES__
        const ctx = new Context()
        const dicts = new Map()
        const localeListeners = new Set()
        let localeRev = 0
        const localeService = {
          getSnapshot: () => ({ active: 'zh', locale: 'zh', revision: localeRev }),
          current: () => 'zh',
          locale: 'zh',
          subscribe(fn) {
            localeListeners.add(fn)
            return () => localeListeners.delete(fn)
          },
          register(ns, langOrDicts, maybeDict) {
            if (!dicts.has(ns)) dicts.set(ns, { zh: {}, en: {} })
            const bucket = dicts.get(ns)
            if (typeof langOrDicts === 'string' && maybeDict) {
              Object.assign(bucket[langOrDicts] ?? (bucket[langOrDicts] = {}), maybeDict)
            } else if (langOrDicts && typeof langOrDicts === 'object') {
              for (const [lang, entries] of Object.entries(langOrDicts)) {
                Object.assign(bucket[lang] ?? (bucket[lang] = {}), entries)
              }
            }
            localeRev += 1
            localeListeners.forEach((f) => f())
            return () => {}
          },
          bind(ns) {
            return (key, params) => {
              const bucket = dicts.get(ns)
              let text = bucket?.zh?.[key] ?? bucket?.en?.[key] ?? key
              if (params && typeof text === 'string') {
                for (const [k, v] of Object.entries(params)) {
                  text = text.replaceAll(`{${k}}`, String(v)).replaceAll(`{{${k}}}`, String(v))
                }
              }
              return text
            }
          },
        }
        ctx.reflect.provide('locale', localeService)
        ctx.reflect.provide('theme', {
          getTheme: () => ({
            preference: 'light',
            active: { id: 'light', colorScheme: 'light', tokens: {} },
            fontSizes: { ui: 13, content: 14, code: 13, terminal: 13 },
            fontFamilies: { ui: '', content: '', code: '', terminal: '' },
          }),
        })
        ctx.reflect.provide('shortcuts', {
          register: () => () => {},
          bind: () => () => {},
          closeWindow: () => Promise.resolve(),
          catalog: createSnapshotStore([]),
        })
        ctx.reflect.provide('resources', { pin: () => () => {} })
        ctx.reflect.provide('pluginNavigation', { openList: () => {}, create: () => {} })
        ctx.reflect.provide('remoteAccess', {
          source: () => createSnapshotStore(true),
        })

        // Manual array order intentionally differs from completion-time (`none`), name, and created orders!
        // All 3 non-pinned projects have distinct names, createdAt, and latest session completion times:
        //   - Beta:  latest completion (now - 5s),  createdAt 2026-02-01
        //   - Alpha: middle completion (now - 60s), createdAt 2026-01-01
        //   - Gamma: oldest completion (now - 120s), createdAt 2026-03-01
        const sessionsListStore = createSnapshotStore({
          ids: ['s-a1', 's-d1', 's-b1', 's-g1'],
          byId: {
            's-a1': { id: 's-a1', title: 'Alpha Task', updatedAt: nowTs - 60_000, retainedBy: { mainView: 1 } },
            's-d1': { id: 's-d1', title: 'Default Task', updatedAt: nowTs - 30_000, retainedBy: {} },
            's-b1': { id: 's-b1', title: 'Beta Latest Task', updatedAt: nowTs - 5_000, retainedBy: {} },
            's-g1': { id: 's-g1', title: 'Gamma Earliest Task', updatedAt: nowTs - 120_000, retainedBy: {} },
          },
          phase: 'ready',
          projectionsBySession: {},
        })
        const statusStore = createSnapshotStore(new Map())
        const workspacesStore = createSnapshotStore({
          items: [
            {
              workspaceId: 'ws-alpha',
              path: paths.alpha,
              title: 'Alpha',
              sessionIds: ['s-a1'],
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              workspaceId: 'ws-gamma',
              path: paths.gamma,
              title: 'Gamma',
              sessionIds: ['s-g1'],
              createdAt: '2026-03-01T00:00:00.000Z',
              updatedAt: '2026-03-01T00:00:00.000Z',
            },
            {
              workspaceId: 'ws-default',
              path: paths.def,
              title: 'Default Workspace',
              sessionIds: ['s-d1'],
              createdAt: '2025-12-01T00:00:00.000Z',
              updatedAt: '2025-12-01T00:00:00.000Z',
            },
            {
              workspaceId: 'ws-beta',
              path: paths.beta,
              title: 'Beta',
              sessionIds: ['s-b1'],
              createdAt: '2026-02-01T00:00:00.000Z',
              updatedAt: '2026-02-01T00:00:00.000Z',
            },
          ],
          archivedSessionIds: [],
          pinnedSessionIds: [],
          phase: 'ready',
        })
        const allowStore = createSnapshotStore(true)
        ctx.reflect.provide('sessions', { store: sessionsListStore, list: sessionsListStore })
        ctx.reflect.provide('uiWorkspace', {
          startSession: () => {},
          openSession: () => {},
        })
        ctx.reflect.provide('remote', { $on: () => () => {} })

        ctx.plugin(M['@deepseek-ai/dsh-client-ui-renderer'])
        await new Promise((r) => setTimeout(r, 20))
        const slots = ctx.get('slots') ?? ctx.slots
        slots.installLocale(localeService)
        const sessionBinding = createSnapshotStore({
          key: 's-a1',
          ctx: { effect: (fn) => (typeof fn === 'function' ? (fn() || (() => {})) : () => {}) },
          ready: true,
          props: { sessionId: 's-a1' },
          hooks: {
            session: createSnapshotStore({ id: 's-a1', blank: false, messageCount: 2 }),
            conversation: createSnapshotStore({ phase: 'active', turnCount: 2 }),
          },
          keyedHooks: {},
        })
        const uiSessionAdapter = {
          current: sessionBinding,
          bindingSource: () => sessionBinding,
          renderArea: (_binding, props) => props.children,
        }
        ctx.reflect.provide('uiSession', { adapter: uiSessionAdapter })
        slots.provideRoot({
          hooks: {
            sessions: sessionsListStore,
            sessionStatus: statusStore,
            workspaces: workspacesStore,
          },
          keyedHooks: {
            remoteAccess: () => allowStore,
          },
        })
        slots.installScope('session', uiSessionAdapter)

        ctx.plugin(M['@deepseek-ai/dsh-client-ui-context-menu'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-layout'])
        ctx.plugin(M['@deepseek-ai/dsh-client-ui-sidebar'])
        await new Promise((r) => setTimeout(r, 40))

        // Register a session context menu item so session rows render real ContextMenuButton too
        ctx.get('contextMenus').register({
          id: 'test.session.inspect',
          target: 'session',
          order: 10,
          resolve: () => [{ id: 'inspect', label: '查看详情', run: () => {} }],
        })

        ctx.plugin(M['@dsh-sora/dsh-task-sidebar'])
        await new Promise((r) => setTimeout(r, 60))

        // Render SidebarNavSettingsSection directly in the default `conversation` main panel via real settings.section slot
        slots.inject('main', () =>
          slots.register(
            {
              name: 'main',
              key: 'conversation',
              children: {
                'settings.section': { kind: 'list', scope: 'root' },
              },
            },
            ({ renderSlot }) =>
              React.createElement(
                'div',
                { style: { padding: '20px', overflowY: 'auto', height: '100%' } },
                renderSlot('settings.section'),
              ),
          ),
        )

        await new Promise((r) => setTimeout(r, 60))
        ctx.get('uiRenderer').mount(document.getElementById('root'))
      }, {
        paths: { def: canonDefault, alpha: canonAlpha, beta: canonBeta, gamma: canonGamma },
        nowTs: now,
      })

      try {
        await page.waitForSelector('[data-task-sidebar="true"][data-view-mode="workspace"]')
      } catch (err) {
        const diag = await page.evaluate(() => ({
          html: document.getElementById('root')?.innerHTML?.slice(0, 1000) ?? '',
          modeAttr: document.querySelector('[data-task-sidebar="true"]')?.getAttribute('data-view-mode') ?? null,
        }))
        throw new Error(`${err.message} | pageErrors=${JSON.stringify(pageErrors)} | diag=${JSON.stringify(diag)}`)
      }
      await page.waitForSelector('[data-ws-id="ws-default"]')
      await page.waitForSelector('[data-pin-default-workspace-top-toggle="true"]')

      const readWorkspaceOrder = () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll('.dsh-ts-ws-header')).map((el) => el.getAttribute('data-ws-id')),
        )

      // 1. Default sorting (item 5) + default workspace pinned at top (item 3):
      //    Default first, then Beta (5s ago) > Alpha (60s ago) > Gamma (no sessions, Mar 1 fallback)
      assert.deepEqual(
        await readWorkspaceOrder(),
        ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'],
        'Default Mode A order must place default workspace at top and sort remaining by recent session activity desc',
      )

      // 2. Item 6: Real Chromium computed styles for BOTH session row & workspace row `⋯` buttons
      const ellipsisStyles = await page.evaluate(() => {
        const readBtn = (selector) => {
          const btn = document.querySelector(selector)
          if (!btn) return null
          const cs = getComputedStyle(btn)
          return {
            hasActionClass: btn.classList.contains('dsh-ts-row-action-btn'),
            borderTopWidth: cs.borderTopWidth,
            borderRightWidth: cs.borderRightWidth,
            borderBottomWidth: cs.borderBottomWidth,
            borderLeftWidth: cs.borderLeftWidth,
            backgroundColor: cs.backgroundColor,
          }
        }
        return {
          sessionBtn: readBtn('.dsh-ts-row-actions-overlay button[data-context-menu-trigger]'),
          workspaceBtn: readBtn('.dsh-ts-ws-actions button[data-context-menu-trigger]'),
        }
      })
      assert.ok(ellipsisStyles.sessionBtn, 'Session row must render real ContextMenuButton')
      assert.ok(ellipsisStyles.workspaceBtn, 'Workspace row must render real ContextMenuButton')
      for (const [label, info] of Object.entries(ellipsisStyles)) {
        assert.equal(info.hasActionClass, true, `${label} must carry class dsh-ts-row-action-btn`)
        assert.equal(info.borderTopWidth, '0px', `${label} borderTopWidth must be 0px`)
        assert.equal(info.borderRightWidth, '0px', `${label} borderRightWidth must be 0px`)
        assert.equal(info.borderBottomWidth, '0px', `${label} borderBottomWidth must be 0px`)
        assert.equal(info.borderLeftWidth, '0px', `${label} borderLeftWidth must be 0px`)
        assert.equal(info.backgroundColor, 'rgba(0, 0, 0, 0)', `${label} resting background must be transparent`)
      }

      // 3. Item 1: Pin `ws-gamma` via hover button -> jumps directly below Default, ahead of Beta & Alpha
      await page.hover('[data-ws-id="ws-gamma"]')
      await page.click('[data-ws-pin-toggle="ws-gamma"]')
      await page.waitForSelector('[data-ws-pinned-indicator="ws-gamma"]')
      assert.deepEqual(
        await readWorkspaceOrder(),
        ['ws-default', 'ws-gamma', 'ws-beta', 'ws-alpha'],
        'Pinned workspace must stay below default workspace and above unpinned workspaces',
      )

      // Unpin `ws-gamma` via real `⋯` context menu (`取消置顶`)
      await page.hover('[data-ws-id="ws-gamma"]')
      await page.click('[data-ws-id="ws-gamma"] .dsh-ts-ws-actions button[data-context-menu-trigger]')
      const unpinItem = page.locator('[role="menuitem"]', { hasText: '取消置顶' })
      await unpinItem.waitFor({ state: 'visible' })
      await unpinItem.click()
      await page.waitForFunction(() => !document.querySelector('[data-ws-pinned-indicator="ws-gamma"]'))
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])

      // 4. Item 3: Toggle `pinDefaultWorkspaceTop` OFF in Settings -> Default drops into natural recent order!
      await page.click('[data-pin-default-workspace-top-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-pin-default-workspace-top-toggle="true"]')?.getAttribute('aria-checked') === 'false',
      )
      assert.deepEqual(
        await readWorkspaceOrder(),
        ['ws-beta', 'ws-default', 'ws-alpha', 'ws-gamma'],
        'Turning off pinDefaultWorkspaceTop must sort default workspace naturally by recent activity',
      )
      // Toggle back ON -> Default returns to very top!
      await page.click('[data-pin-default-workspace-top-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-pin-default-workspace-top-toggle="true"]')?.getAttribute('aria-checked') === 'true',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])

      // 5. Item 5: Default `none` (completion time) + real direction click reversal +
      //    `name` / `created` / `manual` + persistence verification without snapback!
      assert.equal(
        await page.getAttribute('[data-ws-sort-trigger="true"]', 'data-ws-sort-by'),
        'none',
        'Default Mode A workspaceSortBy must be "none"',
      )
      assert.equal(
        await page.getAttribute('[data-ws-sort-direction-toggle="true"]', 'data-ws-sort-direction'),
        'desc',
        'Default Mode A workspaceSortDirection must be "desc"',
      )
      assert.equal(
        (await page.locator('[data-ws-sort-trigger="true"]').textContent())?.trim(),
        '默认',
        'Default trigger pill must display concise "默认" label',
      )

      // Open sort menu and verify exact 4 options (none/name/created/manual, no duplicate recent)
      await page.click('[data-ws-sort-trigger="true"]')
      const sortOptionSnapshot = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-ws-sort-option]')).map((el) => ({
          id: el.getAttribute('data-ws-sort-option'),
          text: el.querySelector('span')?.textContent?.trim(),
        })),
      )
      assert.deepEqual(sortOptionSnapshot, [
        { id: 'none', text: '默认（按完成时间）' },
        { id: 'name', text: '按名称' },
        { id: 'created', text: '按创建时间' },
        { id: 'manual', text: '手动排序' },
      ])
      // Close menu by clicking outside (or selecting current option)
      await page.click('[data-ws-sort-option="none"]')

      // Real click direction toggle under `none` (completion time): desc -> asc -> desc!
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'asc',
      )
      assert.deepEqual(
        await readWorkspaceOrder(),
        ['ws-default', 'ws-gamma', 'ws-alpha', 'ws-beta'],
        'Clicking direction toggle in default (none) sort must strictly reverse the 3 non-pinned projects',
      )
      // Verify backend persisted `none` + `asc` and did not snap back
      const stateAfterNoneAsc = await page.evaluate(async () => (await fetch('/api/dsh-sora/task-sidebar/state')).json())
      assert.equal(stateAfterNoneAsc.prefs.workspaceSortBy, 'none')
      assert.equal(stateAfterNoneAsc.prefs.workspaceSortDirection, 'asc')

      // Click direction toggle again -> restores desc order
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'desc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])

      // Sort by Name (defaults to asc) + real direction click flip to desc + backend check
      await page.click('[data-ws-sort-trigger="true"]')
      await page.click('[data-ws-sort-option="name"]')
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-alpha', 'ws-beta', 'ws-gamma'])
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'desc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-gamma', 'ws-beta', 'ws-alpha'])
      const stateAfterNameDesc = await page.evaluate(async () => (await fetch('/api/dsh-sora/task-sidebar/state')).json())
      assert.equal(stateAfterNameDesc.prefs.workspaceSortBy, 'name')
      assert.equal(stateAfterNameDesc.prefs.workspaceSortDirection, 'desc')

      // Sort by Created (defaults to desc) + real direction click flip to asc + backend check
      await page.click('[data-ws-sort-trigger="true"]')
      await page.click('[data-ws-sort-option="created"]')
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-gamma', 'ws-beta', 'ws-alpha'])
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'asc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-alpha', 'ws-beta', 'ws-gamma'])
      const stateAfterCreatedAsc = await page.evaluate(async () => (await fetch('/api/dsh-sora/task-sidebar/state')).json())
      assert.equal(stateAfterCreatedAsc.prefs.workspaceSortBy, 'created')
      assert.equal(stateAfterCreatedAsc.prefs.workspaceSortDirection, 'asc')

      // Sort by Manual -> direction toggle must be disabled with clear tooltip
      await page.click('[data-ws-sort-trigger="true"]')
      await page.click('[data-ws-sort-option="manual"]')
      const manualDirState = await page.evaluate(() => {
        const btn = document.querySelector('[data-ws-sort-direction-toggle="true"]')
        return { disabled: btn?.disabled, title: btn?.getAttribute('title') }
      })
      assert.equal(manualDirState.disabled, true, 'Direction toggle must be disabled in manual mode')
      assert.ok(manualDirState.title && manualDirState.title.includes('手动'), 'Manual mode tooltip must explain why toggle is disabled')

      // Switch back to `none` -> flip to `asc` -> verify backend state + no snapback after settling -> flip back to `desc`
      await page.click('[data-ws-sort-trigger="true"]')
      await page.click('[data-ws-sort-option="none"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-trigger="true"]')?.getAttribute('data-ws-sort-by') === 'none'
        && document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'desc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'asc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-gamma', 'ws-alpha', 'ws-beta'])
      await page.waitForTimeout(150)
      const persistedNoneAsc = await stateStore.getState()
      assert.equal(persistedNoneAsc.prefs.workspaceSortBy, 'none')
      assert.equal(persistedNoneAsc.prefs.workspaceSortDirection, 'asc')
      assert.deepEqual(
        await readWorkspaceOrder(),
        ['ws-default', 'ws-gamma', 'ws-alpha', 'ws-beta'],
        'Reversed DOM order under none+asc must remain stable with zero snapback after backend persistence',
      )
      await page.click('[data-ws-sort-direction-toggle="true"]')
      await page.waitForFunction(() =>
        document.querySelector('[data-ws-sort-direction-toggle="true"]')?.getAttribute('data-ws-sort-direction') === 'desc',
      )
      assert.deepEqual(await readWorkspaceOrder(), ['ws-default', 'ws-beta', 'ws-alpha', 'ws-gamma'])

      // 6. Item 2: One-click Collapse All -> single project toggle -> Collapse All -> Expand All
      await page.click('[data-ws-collapse-all-toggle="true"]')
      const allCollapsed = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.dsh-ts-ws-header')).every(
          (el) => el.getAttribute('aria-expanded') === 'false',
        ),
      )
      assert.equal(allCollapsed, true, 'Collapse All must collapse every workspace')

      // Expand just ws-beta independently
      await page.click('[data-ws-id="ws-beta"]')
      const singleExpanded = await page.evaluate(() => ({
        beta: document.querySelector('[data-ws-id="ws-beta"]')?.getAttribute('aria-expanded'),
        alpha: document.querySelector('[data-ws-id="ws-alpha"]')?.getAttribute('aria-expanded'),
      }))
      assert.deepEqual(singleExpanded, { beta: 'true', alpha: 'false' })

      // Collapse All again (since 1 is expanded), then Expand All!
      await page.click('[data-ws-collapse-all-toggle="true"]')
      await page.click('[data-ws-collapse-all-toggle="true"]')
      const allExpanded = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.dsh-ts-ws-header')).every(
          (el) => el.getAttribute('aria-expanded') === 'true',
        ),
      )
      assert.equal(allExpanded, true, 'Expand All must expand every workspace')

      // 7. Mode A workspace header zero-jitter hover & selected session row overlay bg match
      await page.mouse.move(1, 1)
      await page.waitForTimeout(80)
      const beforeWsHover = await page.evaluate(() => {
        const header = document.querySelector('[data-ws-id="ws-beta"]')
        const nameEl = header.querySelector('.dsh-ts-ws-name')
        const countEl = header.querySelector('.dsh-ts-count')
        const actionsEl = header.querySelector('.dsh-ts-ws-actions')
        const firstChildRow = header.parentElement.querySelector('.dsh-ts-ws-children .dsh-ts-row')
        return {
          headerHeight: header.getBoundingClientRect().height,
          nameLeft: nameEl.getBoundingClientRect().left,
          firstChildTop: firstChildRow.getBoundingClientRect().top,
          countOpacity: getComputedStyle(countEl).opacity,
          actionsOpacity: getComputedStyle(actionsEl).opacity,
          actionsPosition: getComputedStyle(actionsEl).position,
        }
      })
      assert.equal(beforeWsHover.actionsPosition, 'absolute', 'Workspace actions must be absolute overlay, never flex flow')
      assert.equal(beforeWsHover.countOpacity, '1')
      assert.equal(beforeWsHover.actionsOpacity, '0')

      await page.hover('[data-ws-id="ws-beta"]')
      await page.waitForFunction(() => {
        const actionsEl = document.querySelector('[data-ws-id="ws-beta"] .dsh-ts-ws-actions')
        const countEl = document.querySelector('[data-ws-id="ws-beta"] > .dsh-ts-count')
        return (
          actionsEl &&
          countEl &&
          Number.parseFloat(getComputedStyle(actionsEl).opacity) >= 0.99 &&
          getComputedStyle(countEl).opacity === '0'
        )
      })
      const afterWsHover = await page.evaluate(() => {
        const header = document.querySelector('[data-ws-id="ws-beta"]')
        const nameEl = header.querySelector('.dsh-ts-ws-name')
        const countEl = header.querySelector('.dsh-ts-count')
        const actionsEl = header.querySelector('.dsh-ts-ws-actions')
        const firstChildRow = header.parentElement.querySelector('.dsh-ts-ws-children .dsh-ts-row')
        return {
          headerHeight: header.getBoundingClientRect().height,
          nameLeft: nameEl.getBoundingClientRect().left,
          firstChildTop: firstChildRow.getBoundingClientRect().top,
          countOpacity: getComputedStyle(countEl).opacity,
          actionsOpacity: getComputedStyle(actionsEl).opacity,
        }
      })
      assert.equal(
        afterWsHover.headerHeight - beforeWsHover.headerHeight,
        0,
        'Workspace header height must not jump by even 1px on hover',
      )
      assert.equal(
        afterWsHover.firstChildTop - beforeWsHover.firstChildTop,
        0,
        'First session row top coordinate must not shift on workspace header hover',
      )
      assert.equal(
        afterWsHover.nameLeft - beforeWsHover.nameLeft,
        0,
        'Workspace name left coordinate must not shift on hover',
      )
      assert.equal(afterWsHover.countOpacity, '0', 'Workspace count badge must fade out in place on hover')

      // Verify selected session row overlay background matches selected row background (no white patch)
      const selectedRowCheck = await page.evaluate(() => {
        const firstRow = document.querySelector('.dsh-ts-ws-children .dsh-ts-row')
        firstRow.setAttribute('aria-selected', 'true')
        const rowBg = getComputedStyle(firstRow).backgroundColor
        const overlayBgImage = getComputedStyle(firstRow.querySelector('.dsh-ts-row-actions-overlay')).backgroundImage
        const rowVar = getComputedStyle(firstRow).getPropertyValue('--dsh-ts-row-bg').trim()
        return { rowBg, overlayBgImage, rowVar }
      })
      assert.ok(selectedRowCheck.rowVar.length > 0, 'Selected row must publish --dsh-ts-row-bg')
      assert.ok(
        selectedRowCheck.overlayBgImage.includes(selectedRowCheck.rowBg),
        `Selected row overlay gradient (${selectedRowCheck.overlayBgImage}) must match selected row bg (${selectedRowCheck.rowBg})`,
      )

      // 8. Item 4: Open Manage Additional Folders via real `⋯` menu, pick via Go CSRF bridge,
      //    add manually, remove, Esc close, and reopen via `+N` badge!
      await page.hover('[data-ws-id="ws-beta"]')
      await page.click('[data-ws-id="ws-beta"] .dsh-ts-ws-actions button[data-context-menu-trigger]')
      const manageDirsItem = page.locator('[role="menuitem"]', { hasText: '管理附加文件夹…' })
      await manageDirsItem.waitFor({ state: 'visible' })
      await manageDirsItem.click()

      await page.waitForSelector('[data-additional-dirs-modal="true"][data-workspace-id="ws-beta"]')
      assert.ok(await page.locator('[data-additional-dirs-primary="true"]').textContent())

      // Click native folder picker button -> calls bridge-config + pick-directory with CSRF -> adds canonExtraPicked
      await page.click('[data-additional-dir-pick="true"]')
      await page.waitForSelector(`[data-additional-dir-item="${canonExtraPicked}"]`)
      assert.equal(bridgePickCalls, 1, 'Choose folder must invoke POST /__dsh_sora/api/pick-directory with CSRF')
      assert.equal(
        await page.locator('[data-ws-extra-badge="ws-beta"]').textContent(),
        '+1',
        'Workspace header must show +1 badge after adding first folder',
      )

      // Add second directory via manual absolute path input
      await page.fill('[data-additional-dir-input="true"]', extraManualDir)
      await page.click('[data-additional-dir-add="true"]')
      await page.waitForSelector(`[data-additional-dir-item="${canonExtraManual}"]`)
      assert.equal(await page.locator('[data-ws-extra-badge="ws-beta"]').textContent(), '+2')

      // Remove first directory -> badge updates to +1
      await page.click(`[data-additional-dir-remove="${canonExtraPicked}"]`)
      await page.waitForFunction(
        (p) => !document.querySelector(`[data-additional-dir-item="${CSS.escape(p)}"]`),
        canonExtraPicked,
      )
      assert.equal(await page.locator('[data-ws-extra-badge="ws-beta"]').textContent(), '+1')

      // Press Esc -> closes modal cleanly
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-additional-dirs-modal="true"]'))

      // Click +1 badge -> reopens modal directly!
      await page.click('[data-ws-extra-badge="ws-beta"]')
      await page.waitForSelector('[data-additional-dirs-modal="true"][data-workspace-id="ws-beta"]')
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => !document.querySelector('[data-additional-dirs-modal="true"]'))

      assert.deepEqual(pageErrors, [], `zero runtime page errors expected, got: ${pageErrors.join('; ')}`)
    } finally {
      additionalDirsRuntime.dispose()
      if (browser) await browser.close()
      if (server) await new Promise((r) => server.close(r))
      await rm(tempRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('runs SSR safety check with undefined window and document for both M2 client plugins', async () => {
    const ssrScript = `
      import assert from 'node:assert/strict';
      import { apply as applyTaskSidebar, loadCollapseState, toggleDockSection, WorkingAutoExpandTracker, getVisibleDockSections, tokenizeSearchQuery, resolveAvailableHeaderPanels, shouldHideHeaderPanels, computeFleetSessionSignature } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, 'plugins/task-sidebar/src/client/index.ts')).href)};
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
      assert.deepEqual(getVisibleDockSections(false), ['snoozed', 'settled']);
      const tracker = new WorkingAutoExpandTracker();
      assert.equal(tracker.shouldAutoExpand(new Set(['a']), 'a'), true);
      assert.deepEqual(tokenizeSearchQuery('Alpha Beta'), ['alpha', 'beta']);
      assert.deepEqual(resolveAvailableHeaderPanels(undefined), []);
      assert.equal(shouldHideHeaderPanels({ sessionId: 's1', hideChrome: true }), true);
      assert.ok(computeFleetSessionSignature([{ id: 's1', title: 'T' }]).length > 0);
      assert.equal(hasLiveDraftContent({ text: 'ok', references: [] }, []), true);
      const b = createPromptStashBridge();
      b.dispose();
    `
    execFileSync(process.execPath, ['--input-type=module', '-e', ssrScript], { stdio: 'pipe' })
  })
})

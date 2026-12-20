/**
 * Real React 18.3.1 + real Playwright Chromium end-to-end verification suite
 * for `@dsh-sora/dsh-session-import` v3 (Milestone 3).
 *
 * Compiles the real DSH v0.2.2-rc.5 classic client bundle (`lib/client.js`)
 * via `scripts/build_runtime.py#compile_and_install_builtin_plugin` and mounts
 * it inside headless Chromium with React 18.3.1 + ReactDOM 18.3.1 to verify:
 *
 * 1. Three-stage flow ("Sources -> Policy -> Results") & result-driven visibility
 *    (zero premature disabled action buttons / filters / sticky bar before scan).
 * 2. Last-row 3-state in-place custom path adder (`idle -> editing -> saving`):
 *    - Real-time inline validation (device paths, traversal, `.json` required)
 *    - Native Go bridge `pickDirectory` & `pickFile(purpose: "mcp-json")` with
 *      strict dual `X-DSH-Sora-Bridge: 1` + `X-DSH-Sora-CSRF` header enforcement
 *    - `自定义` badge rendering, removal + inline `撤销` (Undo) restoration
 * 3. Streaming scan progress strip + `取消扫描` + monotonic `scanSeq` epoch
 *    preventing delayed/stale responses and tab-switch races from overwriting UI.
 * 4. Side-by-side 2-column Policy segments with instant placement preview,
 *    per-row manual override taking priority over batch policy + `还原默认`,
 *    missing-dir dashed micro-badge, worktree merged badge, and pagination.
 * 5. Skills & MCP `×n` cross-source duplicate merge disclosure & default conflict skip.
 * 6. VDI guardrails (`html[data-motion="off"]` -> zero transitions/animations,
 *    zero `@keyframes` / zero wide blurred `box-shadow`).
 * 7. SSR zero-DOM rendering safety (Node without `window`/`document`/`fetch`).
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import {
  apply as applyClient,
  DesktopShellBridge,
  validateCustomSourcePathClient,
} from '../src/client/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const CACHE_ROOT = join(homedir(), '.cache', 'dsh-sora')
const PW_ENTRY = join(CACHE_ROOT, 'pw-runner', 'node_modules', 'playwright', 'index.mjs')
const NPM_CACHE = join(CACHE_ROOT, 'npm', '_cacache')
const HAS_REAL_BROWSER_ENV = existsSync(PW_ENTRY) && existsSync(join(NPM_CACHE, 'index-v5'))

function resolvePythonBin() {
  if (process.env.DSH_SORA_PYTHON && existsSync(process.env.DSH_SORA_PYTHON)) {
    return process.env.DSH_SORA_PYTHON
  }
  const pyenv313 = '/Users/miyuu/.pyenv/versions/3.13.1/bin/python3'
  if (existsSync(pyenv313)) return pyenv313
  return 'python3'
}

function prepareRealSessionImportFixture() {
  const py = `
import base64, json, pathlib, subprocess, sys, tarfile, tempfile

repo = pathlib.Path(sys.argv[1])
npm_cache = pathlib.Path(sys.argv[2])
node_bin = pathlib.Path(sys.argv[3])
out = pathlib.Path(tempfile.mkdtemp(prefix="dsh-sora-m3-react18-e2e-"))

sys.path.insert(0, str(repo / "scripts"))
from build_runtime import compile_and_install_builtin_plugin

nm = out / "node_modules"
compile_and_install_builtin_plugin(repo / "plugins" / "session-import", nm, node_bin)
client_bundle = nm / "@dsh-sora" / "dsh-session-import" / "lib" / "client.js"
subprocess.run([str(node_bin), "--check", str(client_bundle)], check=True)

wanted = {
    "react": ("/react-18.3.1.tgz",),
    "react-dom": ("/react-dom-18.3.1.tgz",),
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

print(json.dumps({
    "tmpDir": str(out),
    "clientBundle": str(client_bundle),
    "reactUmd": str(paths["react"] / "umd" / "react.development.js"),
    "reactDomUmd": str(paths["react-dom"] / "umd" / "react-dom.development.js"),
}))
`
  const stdout = execFileSync(
    resolvePythonBin(),
    ['-B', '-c', py, REPO_ROOT, NPM_CACHE, process.execPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  )
  return JSON.parse(stdout.trim())
}

describe('Session Import v3 SSR safety (zero window/document/fetch)', () => {
  it('renders cleanly in pure Node SSR with zero DOM globals', async () => {
    assert.equal(typeof globalThis.window, 'undefined')
    assert.equal(typeof globalThis.document, 'undefined')

    const prevFetch = globalThis.fetch
    const prevReact = globalThis.__DSH_TEST_REACT__
    try {
      // Simulate strict SSR runtime where fetch is unavailable
      // @ts-ignore test override
      globalThis.fetch = undefined

      const ssrBridge = new DesktopShellBridge()
      const probe = await ssrBridge.probe()
      assert.deepEqual(probe, { available: false, pickDirectory: false, pickFile: false, fixedDrives: [] })
      assert.equal(validateCustomSourcePathClient('/srv/data', 'directory').valid, true)

      let Panel = null
      let Icon = null
      applyClient({
        locale: { locale: 'zh', register() {} },
        slots: {
          inject(_name, factory) { factory() },
          register(spec, comp) {
            if (spec.name === 'settings.section') Panel = comp
            if (spec.name === 'settings.section.icon') Icon = comp
          },
        },
      })
      assert.ok(Panel && Icon)

      globalThis.__DSH_TEST_REACT__ = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useMemo: (fn) => fn(),
        useRef: (init) => ({ current: init }),
        useEffect: () => {},
      }
      const outer = Panel()
      const inner = outer.props.renderChild(0).type()
      assert.equal(inner.props['data-import-ui-version'], '3')
      const iconTree = Icon({ size: 16, active: true })
      assert.equal(iconTree.type, 'svg')
    } finally {
      globalThis.fetch = prevFetch
      if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
      else globalThis.__DSH_TEST_REACT__ = prevReact
    }
  })
})

describe('Session Import v3 Real React 18 + Playwright Chromium E2E', { skip: !HAS_REAL_BROWSER_ENV }, () => {
  it('verifies full v3 3-stage flow, 3-state adder + Undo, streaming cancel/race guard, policy preview, ×n merge/skip, and motion=off in real Chromium', async () => {
    const fixture = prepareRealSessionImportFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null
    let server = null

    const CSRF = 'csrf-m3-e2e-token'
    let customSources = []
    let preferences = {}
    let scanMode = 'slow-cancellable'
    let slowScanResolve = null
    let slowScanStartedResolve = null
    let slowScanStarted = new Promise((res) => { slowScanStartedResolve = res })
    const cancelledScanIds = []
    const pickFilePayloads = []
    const importPayloads = []
    const skillImportPayloads = []
    const mcpImportPayloads = []
    const mcpProbePayloads = []
    let skillScanCalls = 0
    let mcpScanCalls = 0

    const nowMs = Date.now()
    const DAY = 86_400_000
    const build25Sessions = () => {
      const items = []
      // 10 recent (within 2 days) + 14 old (15..28 days) + 1 already imported = 25 total
      for (let i = 0; i < 25; i += 1) {
        const isImported = i === 24
        const isRecent = i < 10
        const updatedAt = isRecent ? nowMs - (i + 1) * 3_600_000 : nowMs - (15 + i) * DAY
        const ws =
          i === 0
            ? { status: 'matched', workspaceId: 'ws-main', workspaceTitle: 'Repo Alpha', resolvedCwd: '/work/alpha', mergedFromWorktree: true }
            : i === 1
              ? { status: 'missing', originalCwd: '/deleted/legacy', projectLabel: 'legacy-missing' }
              : { status: 'matched', workspaceId: 'ws-main', workspaceTitle: 'Repo Alpha', resolvedCwd: '/work/alpha' }
        items.push({
          key: `codex:s-${i}`,
          source: i % 2 === 0 ? 'codex' : 'claude-code',
          sourceSessionId: `s-${i}`,
          title: `Session Task #${i + 1}`,
          cwd: i === 1 ? '/deleted/legacy' : '/work/alpha',
          createdAt: updatedAt - 60_000,
          updatedAt,
          messageCount: 4 + (i % 5),
          existingCount: isImported ? 4 : 0,
          status: isImported ? 'imported' : 'new',
          ...(isImported ? { targetSessionId: 'target-s-24' } : {}),
          sourcePaths: [`/mock/s-${i}.jsonl`],
          workspace: ws,
        })
      }
      return {
        ok: true,
        scanId: 'snap-e2e-25',
        items,
        warnings: [],
        countsBySource: {
          pi: 0,
          omp: 0,
          'pi-desktop': 0,
          opencode: 0,
          'claude-code': 12,
          codex: 13,
          dsh: 0,
        },
        countsByStatus: { new: 24, appendable: 0, imported: 1 },
        discoveredRoots: [],
        truncated: false,
      }
    }

    try {
      const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.clientBundle, 'utf8'),
      ])

      const readJsonBody = async (req) => {
        const chunks = []
        for await (const ch of req) chunks.push(ch)
        return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      }

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, data) => {
          if (res.writableEnded) return
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(data))
        }

        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;padding:16px;font-family:system-ui,sans-serif;}</style></head><body><div id="app"></div></body></html>')
          return
        }

        if (url.pathname === '/__dsh_sora/api/bridge-config') {
          if (req.headers['x-dsh-sora-bridge'] !== '1') {
            send(403, { ok: false, error: 'missing bridge header' })
            return
          }
          send(200, {
            ok: true,
            csrfToken: CSRF,
            capabilities: { pickDirectory: true, pickFile: true },
            fixedDrives: ['D:\\'],
          })
          return
        }

        if (url.pathname === '/__dsh_sora/api/pick-directory') {
          if (req.headers['x-dsh-sora-bridge'] !== '1' || req.headers['x-dsh-sora-csrf'] !== CSRF) {
            send(403, { ok: false, error: 'forbidden' })
            return
          }
          send(200, { ok: true, cancelled: false, canceled: false, path: '/tmp/custom-work-dir' })
          return
        }

        if (url.pathname === '/__dsh_sora/api/pick-file') {
          if (req.headers['x-dsh-sora-bridge'] !== '1' || req.headers['x-dsh-sora-csrf'] !== CSRF) {
            send(403, { ok: false, error: 'forbidden' })
            return
          }
          const body = await readJsonBody(req)
          pickFilePayloads.push(body)
          if (body.purpose !== 'mcp-json') {
            send(400, { ok: false, error: 'unsupported purpose' })
            return
          }
          send(200, { ok: true, cancelled: false, canceled: false, path: '/tmp/team-mcp.json' })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/config') {
          if (req.method === 'GET') {
            send(200, {
              ok: true,
              schemaVersion: 1,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences,
            })
            return
          }
          const body = await readJsonBody(req)
          if (body.action === 'add-source') {
            const kind = body.kind === 'mcp-file' ? 'mcp-file' : 'directory'
            const entry = {
              id: `src-${customSources.length + 1}`,
              kind,
              displayPath: body.path,
              canonicalPath: body.path,
              path: body.path,
              addedAt: Date.now(),
              enabled: body.enabled !== false,
              ...(String(body.path).startsWith('\\\\') || String(body.path).startsWith('//') ? { isNetworkPath: true } : {}),
            }
            customSources = [...customSources.filter((s) => !(s.kind === kind && s.displayPath === body.path)), entry]
            send(200, {
              ok: true,
              entry,
              schemaVersion: 1,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences,
            })
            return
          }
          if (body.action === 'remove-source') {
            const removed = customSources.find((s) => s.displayPath === body.path && (!body.kind || s.kind === body.kind))
            customSources = customSources.filter((s) => s !== removed)
            send(200, {
              ok: true,
              ...(removed ? { removed } : {}),
              schemaVersion: 1,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences,
            })
            return
          }
          if (body.action === 'toggle-source') {
            customSources = customSources.map((s) =>
              s.displayPath === body.path && (!body.kind || s.kind === body.kind) ? { ...s, enabled: body.enabled !== false } : s,
            )
            send(200, {
              ok: true,
              schemaVersion: 1,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences,
            })
            return
          }
          if (body.action === 'update-preferences') {
            preferences = { ...preferences, ...(body.preferences ?? {}) }
            send(200, {
              ok: true,
              schemaVersion: 1,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences,
            })
            return
          }
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan/progress') {
          const scanId = url.searchParams.get('scanId') || 'slow'
          send(200, {
            ok: true,
            progress: {
              scanId,
              phase: 'parsing',
              scannedFiles: 12,
              totalFiles: 40,
              discoveredSessions: 7,
              startedAt: Date.now() - 300,
              updatedAt: Date.now(),
            },
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan/cancel') {
          const body = await readJsonBody(req)
          if (body.scanId) cancelledScanIds.push(body.scanId)
          send(200, { ok: true, cancelled: true })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan') {
          await readJsonBody(req)
          if (scanMode === 'slow-cancellable') {
            slowScanStartedResolve()
            const delayedPayload = await new Promise((resolveSlow) => {
              slowScanResolve = resolveSlow
            })
            send(200, delayedPayload)
            return
          }
          send(200, build25Sessions())
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/import') {
          const body = await readJsonBody(req)
          importPayloads.push(body)
          const results = (body.keys ?? []).map((key) => ({
            key,
            source: 'codex',
            sourceSessionId: key.split(':')[1] ?? key,
            targetSessionId: `imp-${key}`,
            action: 'imported',
            addedMessages: 4,
            totalMessages: 4,
          }))
          send(200, {
            ok: true,
            results,
            summary: { imported: results.length, appended: 0, skipped: 0, failed: 0 },
            settledCount: (body.settleTargets ?? []).length,
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/skills/scan') {
          await readJsonBody(req)
          skillScanCalls += 1
          send(200, {
            ok: true,
            scanId: `sk-scan-${skillScanCalls}`,
            items: [
              {
                itemId: 'sk-dup-1',
                source: 'claude-code',
                sourceDir: '/home/u/.claude/skills/code-review',
                rawName: 'code-review',
                targetName: 'code-review',
                description: 'Automated code review workflow',
                status: 'conflict',
                migratedKeys: [],
                fileCount: 3,
                totalBytes: 2048,
                duplicateCount: 3,
                mergedSources: [
                  { itemId: 'sk-dup-1', source: 'claude-code', sourceDir: '/home/u/.claude/skills/code-review', status: 'conflict', fileCount: 3, totalBytes: 2048, description: 'Claude' },
                  { itemId: 'sk-dup-2', source: 'codex', sourceDir: '/home/u/.codex/skills/code-review', status: 'conflict', fileCount: 3, totalBytes: 2048, description: 'Codex' },
                  { itemId: 'sk-dup-3', source: 'cursor', sourceDir: '/home/u/.cursor/skills/code-review', status: 'conflict', fileCount: 3, totalBytes: 2048, description: 'Cursor' },
                ],
              },
              {
                itemId: 'sk-new-1',
                source: 'codex',
                sourceDir: '/home/u/.codex/skills/release-notes',
                rawName: 'release-notes',
                targetName: 'release-notes',
                description: 'Generate structured release notes',
                status: 'new',
                migratedKeys: ['modelInvocable'],
                fileCount: 2,
                totalBytes: 1024,
                duplicateCount: 1,
                mergedSources: [
                  { itemId: 'sk-new-1', source: 'codex', sourceDir: '/home/u/.codex/skills/release-notes', status: 'new', fileCount: 2, totalBytes: 1024, description: 'Release' },
                ],
              },
            ],
            warnings: [],
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/skills/import') {
          const body = await readJsonBody(req)
          skillImportPayloads.push(body)
          let imported = 0
          let skipped = 0
          for (const sel of body.selections ?? []) {
            if (sel.itemId === 'sk-dup-1' && (sel.conflictAction ?? 'skip') === 'skip') skipped += 1
            else imported += 1
          }
          send(200, {
            ok: true,
            results: [],
            summary: { imported, overwritten: 0, renamed: 0, skipped, failed: 0 },
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/mcp/scan') {
          await readJsonBody(req)
          mcpScanCalls += 1
          send(200, {
            ok: true,
            scanId: `mcp-scan-${mcpScanCalls}`,
            items: [
              {
                itemId: 'mcp-dup-1',
                source: 'custom',
                sourceFile: '/tmp/team-mcp.json',
                rawName: 'github',
                targetName: 'github',
                transport: 'streamable-http',
                legacySse: false,
                defaultSelected: false,
                defaultEnabled: true,
                sourceDisabled: false,
                status: 'conflict',
                missingEnvVars: [],
                unsupportedTemplates: [],
                credentialRefs: ['MCP_GITHUB_ABCD_AUTH'],
                duplicateCount: 2,
                mergedSources: [
                  { itemId: 'mcp-dup-1', source: 'custom', sourceFile: '/tmp/team-mcp.json', rawName: 'github', transport: 'streamable-http', status: 'conflict', sourceDisabled: false },
                  { itemId: 'mcp-dup-2', source: 'claude-code', sourceFile: '/home/u/.claude.json', rawName: 'github', transport: 'stdio', status: 'conflict', sourceDisabled: false },
                ],
                preview: { url: 'https://mcp.github.example/v1', headers: { Authorization: 'Bearer ${credential:MCP_GITHUB_ABCD_AUTH}' } },
              },
              {
                itemId: 'mcp-new-1',
                source: 'custom',
                sourceFile: '/tmp/team-mcp.json',
                rawName: 'docs-search',
                targetName: 'docs-search',
                transport: 'stdio',
                legacySse: false,
                defaultSelected: true,
                defaultEnabled: false,
                sourceDisabled: false,
                status: 'new',
                missingEnvVars: [],
                unsupportedTemplates: [],
                credentialRefs: [],
                duplicateCount: 1,
                mergedSources: [
                  { itemId: 'mcp-new-1', source: 'custom', sourceFile: '/tmp/team-mcp.json', rawName: 'docs-search', transport: 'stdio', status: 'new', sourceDisabled: false },
                ],
                preview: { command: 'npx', args: ['-y', '@example/docs-mcp'], env: {} },
              },
            ],
            warnings: [],
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/mcp/import') {
          const body = await readJsonBody(req)
          mcpImportPayloads.push(body)
          send(200, {
            ok: true,
            results: [
              { itemId: 'mcp-new-1', source: 'custom', targetName: 'docs-search', transport: 'stdio', enabled: false, action: 'imported', createdCredentials: [] },
              { itemId: 'mcp-dup-1', source: 'custom', targetName: 'github', transport: 'streamable-http', enabled: false, action: 'skipped', createdCredentials: [] },
            ],
            summary: { imported: 1, overwritten: 0, renamed: 0, skipped: 1, failed: 0 },
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/mcp/probe') {
          const body = await readJsonBody(req)
          mcpProbePayloads.push(body)
          send(200, { ok: true, serverName: body.serverName, probe: { ok: true }, enabled: true })
          return
        }

        send(404, { ok: false, error: `Not found: ${url.pathname}` })
      })

      await new Promise((res) => server.listen(0, '127.0.0.1', res))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()

      const pageErrors = []
      const consoleErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.addScriptTag({ content: reactCode })
      await page.addScriptTag({ content: reactDomCode })

      // Mount real compiled classic client bundle into React 18 root
      await page.evaluate((bundleSrc) => {
        const React = window.React
        const ReactDOM = window.ReactDOM
        window.__dshRequire = (id) => {
          if (id === 'react') return React
          throw new Error('Unexpected require: ' + id)
        }
        let loadedMod = null
        window.__ModuleLoader__ = {
          load(mod) {
            loadedMod = mod.factory(window.__dshRequire)
          },
        }
        const fn = new Function(bundleSrc)
        fn()
        if (!loadedMod || typeof loadedMod.apply !== 'function') {
          throw new Error('Failed to load compiled @dsh-sora/dsh-session-import client bundle')
        }
        let Panel = null
        loadedMod.apply({
          locale: {
            getSnapshot: () => ({ active: 'zh' }),
            register() {},
          },
          slots: {
            inject(_name, factory) { factory() },
            register(spec, comp) {
              if (spec.name === 'settings.section') Panel = comp
            },
          },
          sessions: { refresh: async () => {} },
          workspaces: { refresh: async () => {} },
        })
        const root = ReactDOM.createRoot(document.getElementById('app'))
        window.__TEST_ROOT__ = root
        root.render(React.createElement(Panel))
      }, clientBundleCode)

      await page.waitForSelector('[data-import-ui-version="3"]')

      // 1. Verify 3-stage flow, 7 built-in sources, 2-column Policy grid, & result-driven zero-clutter pre-scan state
      const initialCheck = await page.evaluate(() => {
        const stages = [...document.querySelectorAll('[data-import-stage]')].map((el) => el.getAttribute('data-import-stage'))
        const builtins = [...document.querySelectorAll('[data-builtin-source]')].map((el) => el.getAttribute('data-builtin-source'))
        const policyGrid = document.querySelector('.dsh-si-policy-grid')
        const cols = policyGrid ? getComputedStyle(policyGrid).gridTemplateColumns.split(' ').filter(Boolean).length : 0
        const hasFiltersBeforeScan = Boolean(document.querySelector('[data-result-filters="true"]'))
        const hasExecBarBeforeScan = Boolean(document.querySelector('[data-import-exec-bar="true"]'))
        const hasEmptyState = Boolean(document.querySelector('[data-results-empty="true"]'))
        const styleEl = document.getElementById('dsh-sora-session-import-ui-styles')
        const cssText = styleEl ? styleEl.textContent || '' : ''
        return {
          stages,
          builtins,
          cols,
          hasFiltersBeforeScan,
          hasExecBarBeforeScan,
          hasEmptyState,
          hasKeyframes: cssText.includes('@keyframes'),
          hasBoxShadow: cssText.includes('box-shadow'),
        }
      })
      assert.deepEqual(initialCheck.stages, ['sources', 'policy', 'results'])
      assert.equal(initialCheck.builtins.length, 7, 'must show all 7 read-only session sources')
      assert.equal(initialCheck.cols, 2, 'policy segments must render side-by-side in 2 columns')
      assert.equal(initialCheck.hasFiltersBeforeScan, false, 'zero filter clutter before scan')
      assert.equal(initialCheck.hasExecBarBeforeScan, false, 'zero disabled sticky bar before scan')
      assert.equal(initialCheck.hasEmptyState, true)
      assert.equal(initialCheck.hasKeyframes, false, 'VDI guardrail: zero spinning/keyframe animations')
      assert.equal(initialCheck.hasBoxShadow, false, 'VDI guardrail: zero wide blurred shadows')

      // 2. Last-row 3-state in-place custom path adder + inline validation + 自定义 badge + Undo removal
      assert.equal(await page.getAttribute('[data-custom-adder="true"]', 'data-adder-state'), 'idle')
      await page.click('[data-custom-adder-open="directory"]')
      assert.equal(await page.getAttribute('[data-custom-adder="true"]', 'data-adder-state'), 'editing')

      // Invalid device path -> immediate inline error + disabled Save
      await page.fill('[data-custom-path-input="true"]', '\\\\?\\C:\\Windows\\System32')
      const errDevice = await page.textContent('[data-inline-validation-error="true"]')
      assert.ok(errDevice && errDevice.includes('设备命名空间'))
      assert.equal(await page.isDisabled('[data-custom-save-btn="true"]'), true)

      // Invalid traversal -> inline error + disabled Save
      await page.fill('[data-custom-path-input="true"]', '/tmp/a/../secret')
      const errTrav = await page.textContent('[data-inline-validation-error="true"]')
      assert.ok(errTrav && errTrav.includes('..'))
      assert.equal(await page.isDisabled('[data-custom-save-btn="true"]'), true)

      // Native directory picker fills path -> clears error -> Save transitions back to idle & shows 自定义 badge
      await page.click('[data-custom-pick-btn="directory"]')
      await page.waitForFunction(() => document.querySelector('[data-custom-path-input="true"]')?.value === '/tmp/custom-work-dir')
      assert.equal(await page.isDisabled('[data-custom-save-btn="true"]'), false)
      await page.click('[data-custom-save-btn="true"]')
      await page.waitForSelector('[data-custom-source-row="/tmp/custom-work-dir"]')
      assert.equal(await page.getAttribute('[data-custom-adder="true"]', 'data-adder-state'), 'idle')
      assert.equal(await page.textContent('[data-custom-source-row="/tmp/custom-work-dir"] [data-custom-source-badge="true"]'), '自定义')

      // Remove custom source -> Undo bar appears -> clicking Undo restores it!
      await page.click('[data-custom-source-remove="/tmp/custom-work-dir"]')
      await page.waitForSelector('[data-custom-source-undo="true"]')
      assert.equal(await page.locator('[data-custom-source-row="/tmp/custom-work-dir"]').count(), 0)
      await page.click('[data-custom-undo-btn="true"]')
      await page.waitForSelector('[data-custom-source-row="/tmp/custom-work-dir"]')

      // 3. Streaming scan progress + Cancel + Out-of-order stale response protection
      await page.click('[data-scan-trigger="true"]')
      await slowScanStarted
      await page.waitForSelector('[data-scan-progress="true"]')
      // Wait for at least one progress poll showing chunked progress
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-scan-progress="true"]')
        return Boolean(el && el.textContent && el.textContent.includes('12/40'))
      }, { timeout: 3000 })
      await page.click('[data-scan-cancel="true"]')
      await page.waitForSelector('[data-scan-cancelled="true"]')
      assert.ok(cancelledScanIds.length >= 1, 'cancelling must invoke /scan/cancel')

      // Resolve delayed stale response from cancelled scan -> MUST NOT overwrite results!
      slowScanResolve({
        ok: true,
        scanId: 'stale-cancelled-snap',
        items: [{ key: 'codex:stale', source: 'codex', sourceSessionId: 'stale', title: 'STALE_SHOULD_NOT_APPEAR', createdAt: nowMs, updatedAt: nowMs, messageCount: 1, existingCount: 0, status: 'new', sourcePaths: [] }],
        warnings: [],
        countsBySource: { pi: 0, omp: 0, 'pi-desktop': 0, opencode: 0, 'claude-code': 0, codex: 1, dsh: 0 },
        countsByStatus: { new: 1, appendable: 0, imported: 0 },
      })
      await page.waitForTimeout(80)
      assert.equal(await page.locator('text=STALE_SHOULD_NOT_APPEAR').count(), 0, 'cancelled stale scan must never render')

      // 3b. Tab-switch scanSeq race protection: start slow Sessions scan -> switch to Skills -> resolve stale Sessions scan -> switch back to Sessions -> must stay clean!
      slowScanStarted = new Promise((res) => { slowScanStartedResolve = res })
      await page.click('[data-scan-retry="true"]')
      await slowScanStarted
      await page.click('[data-import-tab="skills"]')
      await page.waitForSelector('[data-import-tab-panel="skills"]')
      slowScanResolve({
        ok: true,
        scanId: 'stale-tab-switch-snap',
        items: [{ key: 'codex:stale-tab', source: 'codex', sourceSessionId: 'stale-tab', title: 'STALE_TAB_RACE_ITEM', createdAt: nowMs, updatedAt: nowMs, messageCount: 1, existingCount: 0, status: 'new', sourcePaths: [] }],
        warnings: [],
        countsBySource: { pi: 0, omp: 0, 'pi-desktop': 0, opencode: 0, 'claude-code': 0, codex: 1, dsh: 0 },
        countsByStatus: { new: 1, appendable: 0, imported: 0 },
      })
      await page.waitForTimeout(60)
      await page.click('[data-import-tab="sessions"]')
      await page.waitForSelector('[data-import-tab-panel="sessions"]')
      assert.equal(await page.locator('text=STALE_TAB_RACE_ITEM').count(), 0, 'stale scan from prior tab must never land')

      // 4. Full 25-session scan: live policy preview, per-row manual override, dashed missing badge, worktree badge, pagination & import
      scanMode = 'fast-25'
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('[data-import-exec-bar="true"]')

      // Check dashed border on missing-dir badge & worktree badge
      const badgeStyles = await page.evaluate(() => {
        const missing = document.querySelector('.dsh-si-badge[data-tone="missing"]')
        const worktree = document.querySelector('.dsh-si-badge[data-tone="worktree"]')
        return {
          missingBorderStyle: missing ? getComputedStyle(missing).borderStyle : '',
          worktreeText: worktree ? worktree.textContent : '',
        }
      })
      assert.equal(badgeStyles.missingBorderStyle, 'dashed', 'missing original dir must render dashed micro-badge')
      assert.equal(badgeStyles.worktreeText, '已归并主仓')

      // Default 7d policy: 10 recent active + 14 old settled = 24 actionable selected
      assert.equal(await page.textContent('[data-settle-policy-stats="true"]'), '将放入活跃 10 条 · 已收尾 14 条')

      // Switch to all-active -> 24 active / 0 settled; then back to 7d -> 10 / 14
      await page.click('[data-settle-preset="all-active"]')
      assert.equal(await page.textContent('[data-settle-policy-stats="true"]'), '将放入活跃 24 条 · 已收尾 0 条')
      await page.click('[data-settle-preset="7d"]')
      assert.equal(await page.textContent('[data-settle-policy-stats="true"]'), '将放入活跃 10 条 · 已收尾 14 条')

      // Per-row manual override on first row (`codex:s-0`, active -> settled): overrides batch policy!
      await page.click('[data-settle-toggle="codex:s-0"]')
      assert.equal(await page.textContent('[data-settle-policy-stats="true"]'), '将放入活跃 9 条 · 已收尾 15 条')
      assert.ok(await page.locator('[data-settle-override-summary="true"]').isVisible())
      await page.click('[data-settle-reset-overrides="true"]')
      assert.equal(await page.textContent('[data-settle-policy-stats="true"]'), '将放入活跃 10 条 · 已收尾 14 条')

      // Grouped pagination: 24 items in Repo Alpha -> initially 20 rows in Repo Alpha + 1 in legacy-missing = 21 rows; expand shows all 25
      assert.equal(await page.locator('tbody tr').count(), 21)
      await page.click('button:has-text("展开全部")')
      assert.equal(await page.locator('tbody tr').count(), 25)

      // Execute import
      await page.click('[data-import-submit="true"]')
      await page.waitForSelector('[data-sessions-import-result="true"]')
      assert.equal(importPayloads.length, 1)
      assert.equal(importPayloads[0].scanId, 'snap-e2e-25')
      assert.equal(importPayloads[0].keys.length, 24)
      assert.equal(importPayloads[0].settleTargets.length, 14)

      // 5. Skills tab: ×3 duplicate merge disclosure + default conflict skip
      await page.click('[data-import-tab="skills"]')
      await page.waitForSelector('[data-import-tab-panel="skills"]')
      // Result-driven: no import button before scan
      assert.equal(await page.locator('[data-skills-import-submit="true"]').count(), 0)
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('[data-duplicate-badge="code-review"]')
      assert.equal(await page.textContent('[data-duplicate-badge="code-review"]'), '×3')
      await page.click('[data-duplicate-badge="code-review"]')
      await page.waitForSelector('[data-duplicate-details="code-review"]')
      const dupText = await page.textContent('[data-duplicate-details="code-review"]')
      assert.ok(dupText.includes('Claude Code') && dupText.includes('Codex CLI') && dupText.includes('Cursor'))

      // Select the conflicting skill too -> default conflict policy is skip! (N3: directly assert HTTP payload)
      await page.locator('[data-import-tab-panel="skills"] tbody tr').first().locator('input[type="checkbox"]').check()
      await page.click('[data-skills-import-submit="true"]')
      await page.waitForSelector('[data-skills-import-result="true"]')
      const skillSummaryText = await page.textContent('[data-skills-import-result="true"]')
      assert.ok(skillSummaryText.includes('导入 1') && skillSummaryText.includes('冲突跳过 1'))
      assert.equal(skillImportPayloads.length, 1)
      assert.deepEqual(
        skillImportPayloads[0].selections.find((s) => s.itemId === 'sk-dup-1'),
        { itemId: 'sk-dup-1', conflictAction: 'skip' },
        'Skills import HTTP body must explicitly send default conflictAction: skip',
      )

      // 6. MCP tab: single-file .json picker (`pickFile(purpose: "mcp-json")`) + ×2 duplicate merge + conflict skip + probe
      await page.click('[data-import-tab="mcp"]')
      await page.waitForSelector('[data-import-tab-panel="mcp"]')
      await page.click('[data-custom-adder-open="mcp-file"]')
      // Non-.json fails inline validation
      await page.fill('[data-custom-path-input="true"]', '/tmp/not-json.yaml')
      const errJson = await page.textContent('[data-inline-validation-error="true"]')
      assert.ok(errJson && errJson.includes('.json'))
      assert.equal(await page.isDisabled('[data-custom-save-btn="true"]'), true)
      // Native pickFile(purpose: "mcp-json") fills .json path & saves with 自定义 + MCP .json badges
      await page.click('[data-custom-pick-btn="file"]')
      await page.waitForFunction(() => document.querySelector('[data-custom-path-input="true"]')?.value === '/tmp/team-mcp.json')
      assert.deepEqual(pickFilePayloads, [{ purpose: 'mcp-json' }])
      await page.click('[data-custom-save-btn="true"]')
      await page.waitForSelector('[data-custom-source-row="/tmp/team-mcp.json"]')

      // Scan MCP -> ×2 badge expands merged sources; import executes default conflict skip
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('[data-duplicate-badge="github"]')
      assert.equal(await page.textContent('[data-duplicate-badge="github"]'), '×2')
      await page.click('[data-duplicate-badge="github"]')
      await page.waitForSelector('[data-duplicate-details="github"]')
      await page.locator('[data-import-tab-panel="mcp"] tbody tr').first().locator('input[type="checkbox"]').check()
      await page.click('[data-mcp-import-submit="true"]')
      await page.waitForSelector('[data-mcp-import-result="true"]')
      const mcpSummaryText = await page.textContent('[data-mcp-import-result="true"]')
      assert.ok(mcpSummaryText.includes('导入 1') && mcpSummaryText.includes('冲突跳过 1'))
      assert.equal(mcpImportPayloads.length, 1)
      assert.deepEqual(
        mcpImportPayloads[0].selections.find((s) => s.itemId === 'mcp-dup-1'),
        { itemId: 'mcp-dup-1', conflictAction: 'skip' },
        'MCP import HTTP body must explicitly send default conflictAction: skip',
      )
      await page.click('button:has-text("测试连通并启用: docs-search")')
      await page.waitForSelector('text=连通成功，已启用 docs-search')
      assert.equal(mcpProbePayloads.length, 1)

      // 7. VDI motion=off guardrail: zero transition duration & zero animation across entire panel
      const motionCheck = await page.evaluate(() => {
        document.documentElement.setAttribute('data-motion', 'off')
        const els = [document.querySelector('.dsh-si-wrap'), ...document.querySelectorAll('.dsh-si-wrap *')].filter(Boolean)
        const offenders = []
        for (const el of els) {
          const cs = getComputedStyle(el)
          if (cs.transitionDuration !== '0s' || cs.animationName !== 'none') {
            offenders.push({ tag: el.tagName, cls: el.className, td: cs.transitionDuration, anim: cs.animationName })
          }
        }
        return offenders
      })
      assert.deepEqual(motionCheck, [], 'data-motion="off" must enforce 0s transition & none animation everywhere')

      // Unmount cleanly without errors
      await page.evaluate(() => { window.__TEST_ROOT__.unmount() })
      await page.waitForTimeout(30)

      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
      assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`)
    } finally {
      if (browser) await browser.close()
      if (server) {
        server.closeAllConnections?.()
        await new Promise((r) => server.close(r))
      }
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('verifies M3-R1 regressions in real Chromium: B5 manual conflict override preservation, I6 per-tab scan isolation, I7 serialized removal/retryable Undo, I8 custom days debounce cancel, and N2 monotonic progress', async () => {
    const fixture = prepareRealSessionImportFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null
    let server = null

    let configRevision = 1
    let customSources = [
      { id: 'src-a', kind: 'directory', displayPath: '/tmp/dir-a', canonicalPath: '/tmp/dir-a', path: '/tmp/dir-a', addedAt: 1, enabled: true },
      { id: 'src-b', kind: 'directory', displayPath: '/tmp/dir-b', canonicalPath: '/tmp/dir-b', path: '/tmp/dir-b', addedAt: 2, enabled: true },
    ]
    let failNextUndoOnce = true
    const prefPayloads = []
    const skillImportPayloads = []
    const mcpImportPayloads = []

    // I6 coordination gates: delay POST /skills/import until user switches to MCP and starts slow MCP scan,
    // then let /skills/import resolve so its post-import runSkillsScan runs while MCP scan is in flight!
    let skillRescanCallCount = 0
    let resolveSkillImport = null
    let skillImportStartedResolve = null
    const skillImportStarted = new Promise((r) => { skillImportStartedResolve = r })
    let resolveDelayedSkillRescan = null
    let delayedSkillRescanStartedResolve = null
    const delayedSkillRescanStarted = new Promise((r) => { delayedSkillRescanStartedResolve = r })
    let mcpSlowScanResolve = null
    let mcpSlowScanStartedResolve = null
    const mcpSlowScanStarted = new Promise((r) => { mcpSlowScanStartedResolve = r })
    let mcpScanAbortedOnServer = false

    // N2 out-of-order progress polling gates
    let progressPollCount = 0
    let resolveStalePoll1 = null
    let poll2DoneResolve = null
    const poll2Done = new Promise((r) => { poll2DoneResolve = r })
    let resolveSessionScan = null
    let sessionScanStartedResolve = null
    const sessionScanStarted = new Promise((r) => { sessionScanStartedResolve = r })

    try {
      const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.clientBundle, 'utf8'),
      ])

      const readJsonBody = async (req) => {
        const chunks = []
        for await (const ch of req) chunks.push(ch)
        return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      }

      server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, data) => {
          if (res.writableEnded) return
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(data))
        }

        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
          return
        }

        if (url.pathname === '/__dsh_sora/api/bridge-config') {
          send(200, { ok: true, csrfToken: 'csrf-r1', capabilities: { pickDirectory: true, pickFile: true }, fixedDrives: [] })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/config') {
          if (req.method === 'GET') {
            send(200, {
              ok: true,
              schemaVersion: 1,
              revision: configRevision,
              sources: customSources,
              dirs: customSources.filter((s) => s.kind === 'directory'),
              preferences: {},
            })
            return
          }
          const body = await readJsonBody(req)
          if (body.action === 'remove-source') {
            // Artificial delay on first removal to verify FIFO serialization (I7)
            if (body.path === '/tmp/dir-a') await new Promise((r) => setTimeout(r, 40))
            const removed = customSources.find((s) => s.displayPath === body.path)
            customSources = customSources.filter((s) => s.displayPath !== body.path)
            configRevision += 1
            send(200, {
              ok: true,
              revision: configRevision,
              ...(removed ? { removed } : {}),
              sources: customSources,
              dirs: customSources,
              preferences: {},
            })
            return
          }
          if (body.action === 'add-source') {
            if (failNextUndoOnce) {
              failNextUndoOnce = false
              send(500, { ok: false, error: 'Transient disk lock error' })
              return
            }
            configRevision += 1
            const entry = {
              id: `src-restored-${configRevision}`,
              kind: body.kind === 'mcp-file' ? 'mcp-file' : 'directory',
              displayPath: body.path,
              canonicalPath: body.path,
              path: body.path,
              addedAt: Date.now(),
              enabled: body.enabled !== false,
            }
            customSources = [...customSources.filter((s) => s.displayPath !== body.path), entry]
            send(200, { ok: true, revision: configRevision, entry, sources: customSources, dirs: customSources, preferences: {} })
            return
          }
          if (body.action === 'update-preferences') {
            configRevision += 1
            prefPayloads.push(body.preferences ?? {})
            send(200, { ok: true, revision: configRevision, sources: customSources, dirs: customSources, preferences: body.preferences ?? {} })
            return
          }
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan/progress') {
          const scanId = url.searchParams.get('scanId') || 's'
          progressPollCount += 1
          const myPoll = progressPollCount
          if (myPoll === 1) {
            // Delay poll #1 so poll #2 returns first (N2 out-of-order test)
            await new Promise((r) => { resolveStalePoll1 = r })
            send(200, {
              ok: true,
              progress: { scanId, phase: 'parsing', scannedFiles: 1, totalFiles: 40, discoveredSessions: 1, startedAt: 900, updatedAt: 1000 },
            })
            return
          }
          send(200, {
            ok: true,
            progress: { scanId, phase: 'parsing', scannedFiles: 15, totalFiles: 40, discoveredSessions: 6, startedAt: 900, updatedAt: 2000 },
          })
          if (myPoll === 2) poll2DoneResolve()
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan') {
          await readJsonBody(req)
          sessionScanStartedResolve()
          await new Promise((r) => { resolveSessionScan = r })
          send(200, {
            ok: true,
            scanId: 'snap-n2',
            items: [],
            warnings: [],
            countsBySource: { pi: 0, omp: 0, 'pi-desktop': 0, opencode: 0, 'claude-code': 0, codex: 0, dsh: 0 },
            countsByStatus: { new: 0, appendable: 0, imported: 0 },
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/scan/cancel') {
          await readJsonBody(req)
          send(200, { ok: true, cancelled: true })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/skills/scan') {
          await readJsonBody(req)
          skillRescanCallCount += 1
          if (skillRescanCallCount === 2) {
            // Post-import background rescan (delayed for I6)
            delayedSkillRescanStartedResolve()
            await new Promise((r) => { resolveDelayedSkillRescan = r })
          }
          send(200, {
            ok: true,
            scanId: `sk-r1-${skillRescanCallCount}`,
            items: [
              {
                itemId: 'sk-a',
                source: 'claude-code',
                sourceDir: '/a/skill-a',
                rawName: 'skill-a',
                targetName: 'skill-a',
                description: 'Skill A',
                status: 'conflict',
                migratedKeys: [],
                fileCount: 1,
                totalBytes: 100,
                duplicateCount: 1,
                mergedSources: [{ itemId: 'sk-a', source: 'claude-code', sourceDir: '/a/skill-a', status: 'conflict', fileCount: 1, totalBytes: 100 }],
              },
              {
                itemId: 'sk-b',
                source: 'codex',
                sourceDir: '/b/skill-b',
                rawName: 'skill-b',
                targetName: 'skill-b',
                description: 'Skill B',
                status: 'conflict',
                migratedKeys: [],
                fileCount: 1,
                totalBytes: 100,
                duplicateCount: 1,
                mergedSources: [{ itemId: 'sk-b', source: 'codex', sourceDir: '/b/skill-b', status: 'conflict', fileCount: 1, totalBytes: 100 }],
              },
            ],
            warnings: [],
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/skills/import') {
          const body = await readJsonBody(req)
          skillImportPayloads.push(body)
          skillImportStartedResolve()
          await new Promise((r) => { resolveSkillImport = r })
          send(200, { ok: true, results: [], summary: { imported: 0, overwritten: 1, renamed: 1, skipped: 0, failed: 0 } })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/mcp/scan') {
          await readJsonBody(req)
          req.on('close', () => {
            if (!res.writableEnded) mcpScanAbortedOnServer = true
          })
          if (!mcpSlowScanResolve) {
            mcpSlowScanStartedResolve()
            await new Promise((r) => { mcpSlowScanResolve = r })
          }
          send(200, {
            ok: true,
            scanId: 'mcp-r1-1',
            items: [
              {
                itemId: 'mcp-a',
                source: 'claude-code',
                sourceFile: '/a/.claude.json',
                rawName: 'srv-a',
                targetName: 'srv-a',
                transport: 'stdio',
                legacySse: false,
                defaultSelected: false,
                defaultEnabled: false,
                sourceDisabled: false,
                status: 'conflict',
                missingEnvVars: [],
                unsupportedTemplates: [],
                credentialRefs: [],
                duplicateCount: 1,
                mergedSources: [{ itemId: 'mcp-a', source: 'claude-code', sourceFile: '/a/.claude.json', rawName: 'srv-a', transport: 'stdio', status: 'conflict', sourceDisabled: false }],
                preview: { command: 'node', args: ['a.js'], env: {} },
              },
              {
                itemId: 'mcp-b',
                source: 'cursor',
                sourceFile: '/b/mcp.json',
                rawName: 'srv-b',
                targetName: 'srv-b',
                transport: 'stdio',
                legacySse: false,
                defaultSelected: false,
                defaultEnabled: false,
                sourceDisabled: false,
                status: 'conflict',
                missingEnvVars: [],
                unsupportedTemplates: [],
                credentialRefs: [],
                duplicateCount: 1,
                mergedSources: [{ itemId: 'mcp-b', source: 'cursor', sourceFile: '/b/mcp.json', rawName: 'srv-b', transport: 'stdio', status: 'conflict', sourceDisabled: false }],
                preview: { command: 'node', args: ['b.js'], env: {} },
              },
              {
                itemId: 'mcp-res',
                source: 'codex',
                sourceFile: '/c/config.toml',
                rawName: 'builtin-srv',
                targetName: 'builtin-srv',
                transport: 'stdio',
                legacySse: false,
                defaultSelected: false,
                defaultEnabled: false,
                sourceDisabled: false,
                status: 'reserved',
                missingEnvVars: [],
                unsupportedTemplates: [],
                credentialRefs: [],
                duplicateCount: 1,
                mergedSources: [{ itemId: 'mcp-res', source: 'codex', sourceFile: '/c/config.toml', rawName: 'builtin-srv', transport: 'stdio', status: 'reserved', sourceDisabled: false }],
                preview: { command: 'node', args: ['c.js'], env: {} },
              },
            ],
            warnings: [],
          })
          return
        }

        if (url.pathname === '/api/dsh-sora/session-import/mcp/import') {
          const body = await readJsonBody(req)
          mcpImportPayloads.push(body)
          send(200, { ok: true, results: [], summary: { imported: 0, overwritten: 1, renamed: 1, skipped: 1, failed: 0 } })
          return
        }

        send(404, { ok: false, error: 'not found' })
      })

      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      browser = await chromium.launch({ headless: true })
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(e.message))

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.addScriptTag({ content: reactCode })
      await page.addScriptTag({ content: reactDomCode })
      await page.evaluate((bundleSrc) => {
        const React = window.React
        const ReactDOM = window.ReactDOM
        window.__dshRequire = (id) => {
          if (id === 'react') return React
          throw new Error('Unexpected require: ' + id)
        }
        let loadedMod = null
        window.__ModuleLoader__ = { load(mod) { loadedMod = mod.factory(window.__dshRequire) } }
        new Function(bundleSrc)()
        let Panel = null
        loadedMod.apply({
          locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          slots: {
            inject(_n, f) { f() },
            register(spec, comp) { if (spec.name === 'settings.section') Panel = comp },
          },
          sessions: { refresh: async () => {} },
          workspaces: { refresh: async () => {} },
        })
        const root = ReactDOM.createRoot(document.getElementById('app'))
        window.__TEST_ROOT__ = root
        root.render(React.createElement(Panel))
      }, clientBundleCode)

      await page.waitForSelector('[data-custom-source-row="/tmp/dir-a"]')
      await page.waitForSelector('[data-custom-source-row="/tmp/dir-b"]')

      // ── I7: Rapidly click remove on dir-a and dir-b + fail Undo once (retryable) -> succeed on retry ──
      await page.click('[data-custom-source-remove="/tmp/dir-a"]')
      await page.click('[data-custom-source-remove="/tmp/dir-b"]')
      await page.waitForFunction(() =>
        document.querySelectorAll('[data-custom-source-row]').length === 0,
      )
      // Undo latest confirmed removal (dir-b): first attempt returns 500 -> Undo stays visible with inline error!
      await page.waitForSelector('[data-custom-source-undo="true"]')
      await page.click('[data-custom-undo-btn="true"]')
      await page.waitForSelector('[data-custom-undo-error="true"]')
      assert.equal(await page.locator('[data-custom-undo-btn="true"]').isVisible(), true, 'Undo button must remain retryable after failure')
      // Retry Undo -> succeeds and restores dir-b without resurrecting dir-a!
      await page.click('[data-custom-undo-btn="true"]')
      await page.waitForSelector('[data-custom-source-row="/tmp/dir-b"]')
      assert.equal(await page.locator('[data-custom-source-row="/tmp/dir-a"]').count(), 0)

      // ── I8: Custom days debounce must NEVER overwrite subsequently chosen preset ──
      await page.click('[data-settle-preset="custom"]')
      await page.fill('input[placeholder="1-365"]', '42')
      // Immediately switch to 30d BEFORE 180ms debounce completes
      await page.click('[data-settle-preset="30d"]')
      await page.waitForTimeout(260)
      assert.equal(await page.getAttribute('[data-settle-preset="30d"]', 'data-active'), 'true', '30d preset must stay active')
      assert.equal(await page.getAttribute('[data-settle-preset="custom"]', 'data-active'), null)
      assert.ok(prefPayloads.length >= 1)
      assert.equal(prefPayloads[prefPayloads.length - 1].settlePreset, '30d', 'stale custom-days debounce must never persist custom after switching to 30d')

      // ── N2: Out-of-order scan progress polling never regresses displayed count ──
      await page.click('[data-scan-trigger="true"]')
      await sessionScanStarted
      await poll2Done
      await page.waitForFunction(() => (document.querySelector('[data-scan-progress="true"]')?.textContent ?? '').includes('15/40'))
      // Now resolve stale poll #1 (`1/40`, older updatedAt) -> display MUST stay at `15/40`!
      resolveStalePoll1()
      await page.waitForTimeout(80)
      const progressTextAfterStale = await page.textContent('[data-scan-progress="true"]')
      assert.ok(progressTextAfterStale.includes('15/40'), `Progress regressed on stale poll: ${progressTextAfterStale}`)
      assert.ok(!progressTextAfterStale.includes('1/40'))
      resolveSessionScan()
      await page.waitForFunction(() => !document.querySelector('[data-scan-progress="true"]'))

      // ── B5 + I6 + N3: Skills manual conflict override preserved across batch policy toggle + post-import rescan isolation ──
      await page.click('[data-import-tab="skills"]')
      await page.waitForSelector('[data-import-tab-panel="skills"]')
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('[data-skill-conflict-select="skill-a"]')

      // Manually set skill-a -> rename, then click batch conflict policy -> overwrite!
      await page.selectOption('[data-skill-conflict-select="skill-a"]', 'rename')
      await page.waitForSelector('[data-conflict-manual="skill-a"]')
      await page.click('[data-conflict-policy="overwrite"]')

      // skill-a MUST keep manual `rename` while skill-b adopts batch `overwrite`!
      assert.equal(await page.inputValue('[data-skill-conflict-select="skill-a"]'), 'rename')
      assert.equal(await page.inputValue('[data-skill-conflict-select="skill-b"]'), 'overwrite')

      // Check both conflict skills & submit import (hold POST /skills/import until MCP scan starts!)
      const skillCheckboxes = page.locator('[data-import-tab-panel="skills"] tbody input[type="checkbox"]')
      await skillCheckboxes.nth(0).check()
      await skillCheckboxes.nth(1).check()
      await page.click('[data-skills-import-submit="true"]')
      await skillImportStarted

      assert.equal(skillImportPayloads.length, 1)
      const skSelMap = new Map(skillImportPayloads[0].selections.map((s) => [s.itemId, s.conflictAction]))
      assert.equal(skSelMap.get('sk-a'), 'rename', 'B5: manual override rename must survive batch overwrite toggle in HTTP body')
      assert.equal(skSelMap.get('sk-b'), 'overwrite', 'B5: non-overridden row must follow batch overwrite in HTTP body')

      // Immediately switch to MCP tab while Skills import is still in flight -> start slow MCP scan
      await page.click('[data-import-tab="mcp"]')
      await page.waitForSelector('[data-import-tab-panel="mcp"]')
      await page.click('[data-scan-trigger="true"]')
      await mcpSlowScanStarted

      // Now let Skills import resolve -> triggers post-import runSkillsScan() WHILE MCP scan is in flight (I6)!
      resolveSkillImport()
      await delayedSkillRescanStarted
      resolveDelayedSkillRescan()
      await page.waitForTimeout(80)
      assert.equal(mcpScanAbortedOnServer, false, 'I6: old-tab post-import rescan must NEVER cancel active MCP tab scan')

      // Finish MCP scan cleanly
      mcpSlowScanResolve()
      await page.waitForSelector('[data-mcp-conflict-select="srv-a"]')

      // Verify Skills tab is NOT stuck in busy state when switching back & forth
      await page.click('[data-import-tab="skills"]')
      await page.waitForSelector('[data-import-tab-panel="skills"]')
      assert.equal(await page.isDisabled('[data-scan-trigger="true"]'), false, 'I6: Skills tab must not be stuck busy')

      // ── B5 + N3 on MCP tab: manual override + reserved guardrail + reset defaults ──
      await page.click('[data-import-tab="mcp"]')
      await page.waitForSelector('[data-mcp-conflict-select="srv-a"]')
      await page.selectOption('[data-mcp-conflict-select="srv-a"]', 'rename')
      await page.waitForSelector('[data-conflict-manual="srv-a"]')
      await page.click('[data-conflict-policy="overwrite"]')

      assert.equal(await page.inputValue('[data-mcp-conflict-select="srv-a"]'), 'rename')
      assert.equal(await page.inputValue('[data-mcp-conflict-select="srv-b"]'), 'overwrite')
      assert.equal(await page.inputValue('[data-mcp-conflict-select="builtin-srv"]'), 'skip', 'reserved MCP item must never switch to overwrite')

      const mcpCheckboxes = page.locator('[data-import-tab-panel="mcp"] tbody input[type="checkbox"]')
      await mcpCheckboxes.nth(0).check()
      await mcpCheckboxes.nth(1).check()
      await mcpCheckboxes.nth(2).check()
      await page.click('[data-mcp-import-submit="true"]')
      await page.waitForSelector('[data-mcp-import-result="true"]')

      assert.equal(mcpImportPayloads.length, 1)
      const mcpSelMap = new Map(mcpImportPayloads[0].selections.map((s) => [s.itemId, s.conflictAction]))
      assert.equal(mcpSelMap.get('mcp-a'), 'rename', 'B5: MCP manual rename override must survive batch overwrite toggle')
      assert.equal(mcpSelMap.get('mcp-b'), 'overwrite', 'B5: MCP non-overridden row must follow batch overwrite')
      assert.equal(mcpSelMap.get('mcp-res'), 'skip', 'B5: reserved MCP item must stay skip')

      // Verify "Reset Defaults" clears manual override
      await page.selectOption('[data-mcp-conflict-select="srv-a"]', 'skip')
      await page.waitForSelector('[data-mcp-reset-overrides="true"]')
      await page.click('[data-mcp-reset-overrides="true"]')
      assert.equal(await page.inputValue('[data-mcp-conflict-select="srv-a"]'), 'overwrite')

      await page.evaluate(() => { window.__TEST_ROOT__.unmount() })
      await page.waitForTimeout(30)
      assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
    } finally {
      if (browser) await browser.close()
      if (server) {
        server.closeAllConnections?.()
        await new Promise((r) => server.close(r))
      }
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('verifies M3-R2 R2-01 in real Chromium: initial GET (rev 5, 2 sources, 30d) vs preference POST (rev 6, 3d) yields 2 sources + 3d in BOTH response orderings', async () => {
    const fixture = prepareRealSessionImportFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    let browser = null

    const runScenario = async (order) => {
      let server = null
      const initialSources = [
        { id: 'src-r2-1', kind: 'directory', displayPath: '/tmp/r2-src-1', canonicalPath: '/tmp/r2-src-1', path: '/tmp/r2-src-1', addedAt: 1, enabled: true },
        { id: 'src-r2-2', kind: 'directory', displayPath: '/tmp/r2-src-2', canonicalPath: '/tmp/r2-src-2', path: '/tmp/r2-src-2', addedAt: 2, enabled: true },
      ]
      let releaseGet = null
      let getArrivedResolve = null
      const getArrived = new Promise((r) => { getArrivedResolve = r })
      let releasePost = null
      let postArrivedResolve = null
      const postArrived = new Promise((r) => { postArrivedResolve = r })

      try {
        const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
          readFile(fixture.reactUmd, 'utf8'),
          readFile(fixture.reactDomUmd, 'utf8'),
          readFile(fixture.clientBundle, 'utf8'),
        ])

        const readJsonBody = async (req) => {
          const chunks = []
          for await (const ch of req) chunks.push(ch)
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        }

        server = http.createServer(async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, data) => {
            if (res.writableEnded) return
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(data))
          }
          if (url.pathname === '/harness.html') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
            return
          }
          if (url.pathname === '/__dsh_sora/api/bridge-config') {
            send(200, { ok: true, csrfToken: 'csrf-r2', capabilities: { pickDirectory: true, pickFile: true }, fixedDrives: [] })
            return
          }
          if (url.pathname === '/api/dsh-sora/session-import/config') {
            if (req.method === 'GET') {
              getArrivedResolve()
              await new Promise((r) => { releaseGet = r })
              send(200, {
                ok: true,
                schemaVersion: 1,
                revision: 5,
                sources: initialSources,
                dirs: initialSources,
                preferences: { settlePreset: '30d' },
              })
              return
            }
            const body = await readJsonBody(req)
            postArrivedResolve()
            await new Promise((r) => { releasePost = r })
            send(200, {
              ok: true,
              schemaVersion: 1,
              revision: 6,
              sources: initialSources,
              dirs: initialSources,
              preferences: { settlePreset: body.preferences?.settlePreset ?? '3d' },
            })
            return
          }
          send(404, { ok: false, error: 'not found' })
        })

        await new Promise((r) => server.listen(0, '127.0.0.1', r))
        const baseUrl = `http://127.0.0.1:${server.address().port}`
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
        const page = await context.newPage()
        const pageErrors = []
        page.on('pageerror', (e) => pageErrors.push(e.message))

        await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
        await page.addScriptTag({ content: reactCode })
        await page.addScriptTag({ content: reactDomCode })
        await page.evaluate((bundleSrc) => {
          const React = window.React
          const ReactDOM = window.ReactDOM
          window.__dshRequire = (id) => {
            if (id === 'react') return React
            throw new Error('Unexpected require: ' + id)
          }
          let loadedMod = null
          window.__ModuleLoader__ = { load(mod) { loadedMod = mod.factory(window.__dshRequire) } }
          new Function(bundleSrc)()
          let Panel = null
          loadedMod.apply({
            locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
            slots: {
              inject(_n, f) { f() },
              register(spec, comp) { if (spec.name === 'settings.section') Panel = comp },
            },
            sessions: { refresh: async () => {} },
            workspaces: { refresh: async () => {} },
          })
          const root = ReactDOM.createRoot(document.getElementById('app'))
          window.__TEST_ROOT__ = root
          root.render(React.createElement(Panel))
        }, clientBundleCode)

        await page.waitForSelector('[data-settle-preset="3d"]')
        await getArrived

        // User selects `3d` BEFORE initial GET (rev 5, 30d) resolves!
        await page.click('[data-settle-preset="3d"]')
        await postArrived

        if (order === 'post-first') {
          releasePost()
          await page.waitForSelector('[data-custom-source-row="/tmp/r2-src-1"]')
          releaseGet()
        } else {
          releaseGet()
          await page.waitForSelector('[data-custom-source-row="/tmp/r2-src-1"]')
          assert.equal(await page.getAttribute('[data-settle-preset="3d"]', 'data-active'), 'true', 'GET arriving before POST must not revert user-selected 3d to 30d')
          releasePost()
        }

        await page.waitForTimeout(80)
        assert.equal(await page.locator('[data-custom-source-row]').count(), 2, `[${order}] must render both custom sources`)
        assert.equal(await page.getAttribute('[data-settle-preset="3d"]', 'data-active'), 'true', `[${order}] must keep 3d active`)
        assert.equal(await page.getAttribute('[data-settle-preset="30d"]', 'data-active'), null, `[${order}] must not revert to 30d`)

        await page.evaluate(() => { window.__TEST_ROOT__.unmount() })
        await context.close()
        assert.deepEqual(pageErrors, [], `[${order}] unexpected page errors: ${pageErrors.join('; ')}`)
      } finally {
        if (server) {
          server.closeAllConnections?.()
          await new Promise((r) => server.close(r))
        }
      }
    }

    try {
      browser = await chromium.launch({ headless: true })
      await runScenario('post-first')
      await runScenario('get-first')
    } finally {
      if (browser) await browser.close()
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('M3-R3 B3 Chromium E2E: MCP command substitution $(...) & backticks render as blocked/redacted with zero plaintext leak', async () => {
    const fixture = prepareRealSessionImportFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    const scanRoot = await mkdtemp(join(tmpdir(), 'dsh-m3-r3-b3-e2e-'))
    const dshHome = join(scanRoot, 'dsh-home')
    await mkdir(dshHome, { recursive: true })
    const mcpFile = join(scanRoot, 'cmd-subst-e2e.json')
    await writeFile(mcpFile, JSON.stringify({
      mcpServers: {
        shell_blocked: {
          command: 'node',
          args: ['$(echo fixtureTextE2E)', '`echo fixtureBacktickE2E`'],
        },
      },
    }), 'utf8')

    const { McpImportManager } = await import('../src/core/mcp-import.ts')
    const realScan = await new McpImportManager().scan({ dshHome, customFile: mcpFile, env: {} })

    let server = null
    let browser = null
    try {
      const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.clientBundle, 'utf8'),
      ])
      server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, data) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(data))
        }
        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
          return
        }
        if (url.pathname === '/__dsh_sora/api/bridge-config') {
          send(200, { ok: true, csrfToken: 'csrf-b3', capabilities: { pickDirectory: true, pickFile: true }, fixedDrives: [] })
          return
        }
        if (url.pathname === '/api/dsh-sora/session-import/config') {
          send(200, { ok: true, schemaVersion: 1, revision: 1, sources: [], dirs: [], preferences: {} })
          return
        }
        if (url.pathname === '/api/dsh-sora/session-import/mcp/scan') {
          send(200, { ok: true, ...realScan })
          return
        }
        send(404, { ok: false, error: 'not found' })
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${server.address().port}`
      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(e.message))

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.addScriptTag({ content: reactCode })
      await page.addScriptTag({ content: reactDomCode })
      await page.evaluate((bundleSrc) => {
        const React = window.React
        const ReactDOM = window.ReactDOM
        window.__dshRequire = (id) => {
          if (id === 'react') return React
          throw new Error('Unexpected require: ' + id)
        }
        let loadedMod = null
        window.__ModuleLoader__ = { load(mod) { loadedMod = mod.factory(window.__dshRequire) } }
        new Function(bundleSrc)()
        let Panel = null
        loadedMod.apply({
          locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          slots: {
            inject(_n, f) { f() },
            register(spec, comp) { if (spec.name === 'settings.section') Panel = comp },
          },
          sessions: { refresh: async () => {} },
          workspaces: { refresh: async () => {} },
        })
        const root = ReactDOM.createRoot(document.getElementById('app'))
        window.__TEST_ROOT__ = root
        root.render(React.createElement(Panel))
      }, clientBundleCode)

      await page.waitForSelector('[data-import-tab="mcp"]')
      await page.click('[data-import-tab="mcp"]')
      await page.waitForSelector('[data-import-tab-panel="mcp"]')
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('text=shell_blocked')

      const domText = await page.evaluate(() => document.body.textContent || '')
      assert.ok(domText.includes('$(<redacted>)'), 'Chromium MCP table must display redacted $(<redacted>)')
      assert.ok(domText.includes('`<redacted>`'), 'Chromium MCP table must display redacted `<redacted>`')
      assert.equal(domText.includes('fixtureTextE2E'), false, 'Chromium DOM must NEVER leak command substitution plaintext')
      assert.equal(domText.includes('fixtureBacktickE2E'), false, 'Chromium DOM must NEVER leak backtick plaintext')

      await page.evaluate(() => { window.__TEST_ROOT__.unmount() })
      await context.close()
      assert.deepEqual(pageErrors, [])
    } finally {
      if (browser) await browser.close()
      if (server) {
        server.closeAllConnections?.()
        await new Promise((r) => server.close(r))
      }
      await rm(scanRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })

  it('M3-R4 B3 Chromium E2E: nested-quoted $(...), env_http_headers, bearer_token_env_var & tainted map keys render blocked with zero plaintext leak', async () => {
    const fixture = prepareRealSessionImportFixture()
    const { chromium } = await import(pathToFileURL(PW_ENTRY).href)
    const scanRoot = await mkdtemp(join(tmpdir(), 'dsh-m3-r4-b3-e2e-'))
    const dshHome = join(scanRoot, 'dsh-home')
    await mkdir(dshHome, { recursive: true })
    const mcpFile = join(scanRoot, 'nested-special-e2e.json')
    await writeFile(mcpFile, JSON.stringify({
      mcpServers: {
        nested_e2e: {
          command: 'node',
          args: ['$(echo "$(echo fixtureNestedE2E)")'],
          env: { '$(echo fixtureKeyE2E)': 'plain' },
        },
        bearer_e2e: {
          type: 'http',
          url: 'https://example.com/mcp',
          env_http_headers: { 'X-Auth': '$(echo fixtureEnvHdrE2E)' },
          bearer_token_env_var: '$(echo fixtureBearerE2E)',
        },
      },
    }), 'utf8')

    const { McpImportManager } = await import('../src/core/mcp-import.ts')
    const realScan = await new McpImportManager().scan({ dshHome, customFile: mcpFile, env: {} })

    let server = null
    let browser = null
    try {
      const [reactCode, reactDomCode, clientBundleCode] = await Promise.all([
        readFile(fixture.reactUmd, 'utf8'),
        readFile(fixture.reactDomUmd, 'utf8'),
        readFile(fixture.clientBundle, 'utf8'),
      ])
      server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, data) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(data))
        }
        if (url.pathname === '/harness.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>')
          return
        }
        if (url.pathname === '/__dsh_sora/api/bridge-config') {
          send(200, { ok: true, csrfToken: 'csrf-r4-b3', capabilities: { pickDirectory: true, pickFile: true }, fixedDrives: [] })
          return
        }
        if (url.pathname === '/api/dsh-sora/session-import/config') {
          send(200, { ok: true, schemaVersion: 1, revision: 1, sources: [], dirs: [], preferences: {} })
          return
        }
        if (url.pathname === '/api/dsh-sora/session-import/mcp/scan') {
          send(200, { ok: true, ...realScan })
          return
        }
        send(404, { ok: false, error: 'not found' })
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const baseUrl = `http://127.0.0.1:${server.address().port}`
      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(e.message))

      await page.goto(`${baseUrl}/harness.html`, { waitUntil: 'domcontentloaded' })
      await page.addScriptTag({ content: reactCode })
      await page.addScriptTag({ content: reactDomCode })
      await page.evaluate((bundleSrc) => {
        const React = window.React
        const ReactDOM = window.ReactDOM
        window.__dshRequire = (id) => {
          if (id === 'react') return React
          throw new Error('Unexpected require: ' + id)
        }
        let loadedMod = null
        window.__ModuleLoader__ = { load(mod) { loadedMod = mod.factory(window.__dshRequire) } }
        new Function(bundleSrc)()
        let Panel = null
        loadedMod.apply({
          locale: { getSnapshot: () => ({ active: 'zh' }), register() {} },
          slots: {
            inject(_n, f) { f() },
            register(spec, comp) { if (spec.name === 'settings.section') Panel = comp },
          },
          sessions: { refresh: async () => {} },
          workspaces: { refresh: async () => {} },
        })
        const root = ReactDOM.createRoot(document.getElementById('app'))
        window.__TEST_ROOT__ = root
        root.render(React.createElement(Panel))
      }, clientBundleCode)

      await page.waitForSelector('[data-import-tab="mcp"]')
      await page.click('[data-import-tab="mcp"]')
      await page.waitForSelector('[data-import-tab-panel="mcp"]')
      await page.click('[data-scan-trigger="true"]')
      await page.waitForSelector('text=nested_e2e')
      await page.waitForSelector('text=bearer_e2e')

      const domText = await page.evaluate(() => document.body.textContent || '')
      assert.ok(domText.includes('$(<redacted>)'), 'Chromium MCP table must display redacted $(<redacted>)')
      for (const marker of ['fixtureNestedE2E', 'fixtureKeyE2E', 'fixtureEnvHdrE2E', 'fixtureBearerE2E']) {
        assert.equal(domText.includes(marker), false, `Chromium DOM must NEVER leak ${marker}`)
      }

      await page.evaluate(() => { window.__TEST_ROOT__.unmount() })
      await context.close()
      assert.deepEqual(pageErrors, [])
    } finally {
      if (browser) await browser.close()
      if (server) {
        server.closeAllConnections?.()
        await new Promise((r) => server.close(r))
      }
      await rm(scanRoot, { recursive: true, force: true })
      await rm(fixture.tmpDir, { recursive: true, force: true })
    }
  })
})

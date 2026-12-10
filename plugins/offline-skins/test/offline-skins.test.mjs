import assert from 'node:assert/strict'
import { mkdtemp, open, rm, stat, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { describe, it } from 'node:test'

import {
  API_CATALOG_PATH,
  API_STATE_PATH,
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  MAX_LOCAL_JSON_SKIN_BYTES,
  MAX_LOCAL_SKIN_CANDIDATES,
  MAX_SKIPPED_FILES,
  MAX_STATE_BODY_BYTES,
  MINIMAL_SHELL_CSS,
  REMOVED_LEGACY_IMAGE_SKINS,
  STATE_FILENAME,
  apply as applyHost,
  contrastRatio,
  derivePaletteTokens,
  mixOklab,
  readBoundedHandle,
  readBoundedJsonBody,
  readBoundedSkinFile,
  relativeLuminance,
  renderAllBuiltinThemesCss,
  resolveMigratedThemeId,
  scanLocalJsonThemes,
} from '../src/index.ts'
import {
  LEGACY_STORAGE_KEY_V1,
  OFFLINE_SKINS_MESSAGES,
  SETTINGS_SECTION_ID,
  STORAGE_KEY_V2,
  apply as applyClient,
  applyBuiltinTheme,
  applyCustomPalette,
  readStoredAppearance,
} from '../src/client/index.ts'

function createMockDocument() {
  const attrs = new Map()
  const bodyAttrs = new Map()
  const elementsById = new Map()
  let themeMeta = null
  return {
    documentElement: {
      style: {},
      setAttribute(k, v) {
        attrs.set(k, String(v))
      },
      removeAttribute(k) {
        attrs.delete(k)
      },
      getAttribute(k) {
        return attrs.get(k) ?? null
      },
    },
    body: {
      toggleAttribute(k, force) {
        if (force) bodyAttrs.set(k, '')
        else bodyAttrs.delete(k)
        return Boolean(force)
      },
      setAttribute(k, v) {
        bodyAttrs.set(k, String(v))
      },
      removeAttribute(k) {
        bodyAttrs.delete(k)
      },
      hasAttribute(k) {
        return bodyAttrs.has(k)
      },
    },
    head: {
      appendChild(node) {
        if (node.id) elementsById.set(node.id, node)
        if (node.tag === 'meta' && node.attrs.get('name') === 'theme-color') {
          themeMeta = node
        }
        return node
      },
    },
    getElementById(id) {
      return elementsById.get(id) ?? null
    },
    querySelector(sel) {
      if (sel === 'meta[name="theme-color"]') return themeMeta
      return null
    },
    createElement(tag) {
      const nodeAttrs = new Map()
      return {
        tag,
        id: '',
        textContent: '',
        attrs: nodeAttrs,
        setAttribute(k, v) {
          nodeAttrs.set(k, String(v))
        },
        getAttribute(k) {
          return nodeAttrs.get(k) ?? null
        },
      }
    },
  }
}

describe('10 WCAG builtin pure-CSS themes & OKLab 9-token derivation', () => {
  it('provides exactly 10 benchmark themes (4 light + 6 dark) passing WCAG AA contrast', () => {
    assert.equal(BUILTIN_THEMES.length, 10)
    const lights = BUILTIN_THEMES.filter((t) => t.appearance === 'light')
    const darks = BUILTIN_THEMES.filter((t) => t.appearance === 'dark')
    assert.equal(lights.length, 4)
    assert.equal(darks.length, 6)

    const expectedIds = [
      'light-default',
      'latte',
      'solarized-light',
      'gruvbox-light',
      'dark-default',
      'mocha',
      'nord',
      'tokyo-night',
      'dracula',
      'oled',
    ]
    assert.deepEqual(
      BUILTIN_THEMES.map((t) => t.id),
      expectedIds,
    )

    for (const theme of BUILTIN_THEMES) {
      const fgBg = contrastRatio(theme.tokens.fg, theme.tokens.bg)
      const mutedBg = contrastRatio(theme.tokens.fgMuted, theme.tokens.bg)
      const accentBtn = contrastRatio(theme.tokens.accentFg, theme.tokens.accent)
      assert.ok(fgBg >= 4.5, `${theme.id} fg/bg contrast ${fgBg.toFixed(2)} < 4.5`)
      assert.ok(mutedBg >= 4.5, `${theme.id} fgMuted/bg contrast ${mutedBg.toFixed(2)} < 4.5`)
      assert.ok(accentBtn >= 4.5, `${theme.id} accentFg/accent contrast ${accentBtn.toFixed(2)} < 4.5`)
    }
  })

  it('protects OLED pure-black floor on border and codeBg derivation', () => {
    const oled = derivePaletteTokens({
      appearance: 'dark',
      bg: '#000000',
      bgElevated: '#0c0c0e',
      fg: '#ededed',
      accent: '#5e95ff',
    })
    assert.ok(relativeLuminance(oled.bg) < 0.005)
    assert.equal(oled.border, mixOklab('#0c0c0e', '#ededed', 0.13))
    assert.equal(oled.codeBg, mixOklab('#0c0c0e', '#ededed', 0.03))
    assert.notEqual(oled.codeBg, '#000000', 'OLED codeBg must remain visibly elevated above #000000')
    assert.ok(contrastRatio(oled.fgMuted, oled.bg) >= 4.55)

    // Non-OLED dark theme mixes bg toward #000000 by 0.22 for codeBg
    const mocha = derivePaletteTokens({
      appearance: 'dark',
      bg: '#1e1e2e',
      bgElevated: '#181825',
      fg: '#cdd6f4',
      accent: '#cba6f7',
    })
    assert.equal(mocha.codeBg, mixOklab('#1e1e2e', '#000000', 0.22))
    assert.equal(mocha.accentFg, '#111111')
  })

  it('protects native Composer model, reasoning_effort, and permission selectors in minimal shell CSS', () => {
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-slot="conversation.input.model"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-slot="conversation.input.permission"]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('[data-composer-card]'))
    assert.ok(MINIMAL_SHELL_CSS.includes('overflow: visible'))
    assert.ok(
      !MINIMAL_SHELL_CSS.includes('display: none'),
      'Minimal shell CSS must never hide native DSH controls',
    )
    const allCss = renderAllBuiltinThemesCss()
    assert.ok(allCss.length < 60_000, `All 10 themes + minimal shell CSS unexpectedly large: ${allCss.length}`)
  })
})

describe('legacy removed image-skin fallback migration', () => {
  it('migrates all 5 removed third-party image skins by original polarity', () => {
    assert.equal(Object.keys(REMOVED_LEGACY_IMAGE_SKINS).length, 5)

    const blue = resolveMigratedThemeId('blue-fantasy')
    assert.equal(blue.themeId, 'light-default')
    assert.equal(blue.migratedFromRemovedSkin, true)

    for (const darkId of ['whale-song', 'blueprint', 'crt-phosphor', 'maid-atelier']) {
      const migrated = resolveMigratedThemeId(darkId)
      assert.equal(migrated.themeId, 'dark-default', `${darkId} should migrate to dark-default`)
      assert.equal(migrated.migratedFromRemovedSkin, true)
    }

    // Legacy v1 localStorage skin selection triggers migration & records one-time notice
    const storeMap = new Map([
      [
        LEGACY_STORAGE_KEY_V1,
        JSON.stringify({ kind: 'skin', id: 'maid-atelier', appearance: 'dark' }),
      ],
    ])
    const mockStorage = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => storeMap.set(k, v),
    }
    const migrated = readStoredAppearance(mockStorage)
    assert.equal(migrated.activeThemeId, 'dark-default')
    assert.deepEqual(migrated.migrationNotice, { fromId: 'maid-atelier', toId: 'dark-default' })
    assert.ok(storeMap.has(STORAGE_KEY_V2), 'v2 storage written during migration')
  })
})

describe('local JSON-only $DSH_HOME/skins/ scanner', () => {
  it('loads valid JSON color extensions and skips malformed/invalid-hex/symlink files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-json-'))
    try {
      await writeFile(
        join(dir, 'forest.json'),
        JSON.stringify({
          name: 'Forest Night',
          appearance: 'dark',
          bg: '#101914',
          bgElevated: '#16231c',
          fg: '#e8f3ec',
          accent: '#4ade80',
        }),
      )
      await writeFile(
        join(dir, 'bad-hex.json'),
        JSON.stringify({
          name: 'Broken Hex',
          bg: 'rgb(0,0,0)',
          bgElevated: '#111111',
          fg: '#ffffff',
          accent: '#3b82f6',
        }),
      )
      await writeFile(join(dir, 'syntax-err.json'), '{ not valid json')
      await writeFile(join(dir, 'ignored.webp'), 'binary-not-loaded')
      await symlink(join(dir, 'forest.json'), join(dir, 'link.json'))

      const result = await scanLocalJsonThemes(dir)
      assert.equal(result.themes.length, 1)
      assert.equal(result.themes[0].id, 'local-forest')
      assert.equal(result.themes[0].name, 'Forest Night')
      assert.ok(result.themes[0].tokens.fgMuted.startsWith('#'))

      const skippedNames = result.skippedFiles.map((f) => f.fileName).sort()
      assert.deepEqual(skippedNames, ['bad-hex.json', 'link.json', 'syntax-err.json'])
      assert.equal(result.truncated, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('caps candidate JSON scanning and skippedFiles with truncated=true when directory exceeds limits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-cap-'))
    try {
      const totalInvalid = MAX_LOCAL_SKIN_CANDIDATES + 12
      for (let i = 0; i < totalInvalid; i += 1) {
        const idx = String(i).padStart(3, '0')
        await writeFile(join(dir, `invalid-${idx}.json`), '{broken-json', 'utf8')
      }

      const result = await scanLocalJsonThemes(dir)
      assert.equal(result.themes.length, 0)
      assert.equal(result.scannedCandidates, MAX_LOCAL_SKIN_CANDIDATES)
      assert.ok(result.skippedFiles.length <= MAX_SKIPPED_FILES)
      assert.equal(result.skippedFiles.length, MAX_SKIPPED_FILES)
      assert.equal(result.truncated, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks outside symlinks via O_NOFOLLOW, rejects oversized sparse files pre-read, and aborts read-phase growth', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-sec-'))
    const skinsDir = join(parent, 'skins')
    const outsideFile = join(parent, 'outside.json')
    try {
      const { mkdir, realpath } = await import('node:fs/promises')
      await mkdir(skinsDir, { recursive: true })
      await writeFile(
        outsideFile,
        JSON.stringify({
          name: 'Outside Theme',
          appearance: 'dark',
          bg: '#101010',
          bgElevated: '#1a1a1a',
          fg: '#f0f0f0',
          accent: '#60a5fa',
        }),
        'utf8',
      )

      // 1. Symlink pointing outside skinsDir -> rejected atomically
      const escapeLink = join(skinsDir, 'escape.json')
      await symlink(outsideFile, escapeLink)
      const realSkins = await realpath(skinsDir)
      await assert.rejects(
        () => readBoundedSkinFile(escapeLink, MAX_LOCAL_JSON_SKIN_BYTES, realSkins),
        /Symbolic links are not permitted|escapes skins directory/,
      )

      // 2. Oversized sparse file -> rejected at handle.stat() pre-read check with zero content read
      const sparsePath = join(skinsDir, 'sparse-huge.json')
      const fh = await open(sparsePath, 'w')
      try {
        await fh.truncate(MAX_LOCAL_JSON_SKIN_BYTES + 1024 * 1024)
      } finally {
        await fh.close()
      }
      await assert.rejects(
        () => readBoundedSkinFile(sparsePath, MAX_LOCAL_JSON_SKIN_BYTES, realSkins),
        /exceeds .* bytes limit/,
      )

      const scanned = await scanLocalJsonThemes(skinsDir)
      assert.equal(scanned.themes.length, 0)
      assert.deepEqual(
        scanned.skippedFiles.map((f) => f.fileName).sort(),
        ['escape.json', 'sparse-huge.json'],
      )

      // 3. Read-phase growth beyond maxBytes -> aborts immediately without further reads
      let readCalls = 0
      const growingHandle = {
        async stat() {
          return { isFile: () => true, size: 32 }
        },
        async read(buffer, offset, length) {
          readCalls += 1
          const chunkLen = Math.min(40, length)
          buffer.fill(0x61, offset, offset + chunkLen)
          return { bytesRead: chunkLen }
        },
      }
      await assert.rejects(
        () => readBoundedHandle(growingHandle, 64),
        /File exceeds 64 bytes limit/,
      )
      assert.equal(readCalls, 2, 'read loop must abort immediately once cumulative bytes exceed maxBytes')
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })

  it('rejects handle/path identity mismatch and post-open symlink swap on platforms without O_NOFOLLOW with 0 reads and handle closed', async () => {
    const fakeRoot = '/virtual/dsh/skins'
    const fakeFile = `${fakeRoot}/theme.json`
    const makeBigIntStat = ({ isFile = true, isSymlink = false, size = 32n, dev = 7n, ino = 1001n } = {}) => ({
      isFile: () => isFile,
      isSymbolicLink: () => isSymlink,
      size,
      dev,
      ino,
    })

    // Case 1: ino mismatch between opened handle and postLst (TOCTOU file replacement)
    {
      let lstatCount = 0
      let readCalls = 0
      let closed = false
      let sawBigIntFhStat = false
      let sawBigIntLstat = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async (_p, opts) => {
              lstatCount += 1
              if (opts?.bigint === true) sawBigIntLstat = true
              return makeBigIntStat({ dev: 7n, ino: lstatCount === 1 ? 1001n : 2002n })
            },
            open: async () => ({
              async stat(opts) {
                if (opts?.bigint === true) sawBigIntFhStat = true
                return makeBigIntStat({ dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File identity changed during open/,
      )
      assert.equal(sawBigIntFhStat, true, 'fh.stat must request bigint stats')
      assert.equal(sawBigIntLstat, true, 'lstat must request bigint stats')
      assert.equal(readCalls, 0, 'must perform 0 reads when handle/path ino differs')
      assert.equal(closed, true, 'must close handle in finally on ino mismatch')
    }

    // Case 2: dev mismatch between opened handle and postLst
    {
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => makeBigIntStat({ dev: 9n, ino: 1001n }),
            open: async () => ({
              async stat() {
                return makeBigIntStat({ dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File identity changed during open/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when handle/path dev differs')
      assert.equal(closed, true, 'must close handle in finally on dev mismatch')
    }

    // Case 3: postLst becomes a symlink between pre-check and post-open verification
    {
      let lstatCount = 0
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, MAX_LOCAL_JSON_SKIN_BYTES, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => {
              lstatCount += 1
              return lstatCount === 1
                ? makeBigIntStat({ isFile: true, isSymlink: false, dev: 7n, ino: 1001n })
                : makeBigIntStat({ isFile: false, isSymlink: true, dev: 7n, ino: 1001n })
            },
            open: async () => ({
              async stat() {
                return makeBigIntStat({ isFile: true, dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /Symbolic links are not permitted/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when postLst is a symlink')
      assert.equal(closed, true, 'must close handle in finally when postLst is a symlink')
    }

    // Case 4: oversized fhStat.size on no-O_NOFOLLOW path rejects pre-read with 0 reads & handle closed
    {
      let readCalls = 0
      let closed = false

      await assert.rejects(
        () =>
          readBoundedSkinFile(fakeFile, 64, fakeRoot, {
            noFollowFlag: 0,
            realpath: async (p) => p,
            lstat: async () => makeBigIntStat({ size: 65n, dev: 7n, ino: 1001n }),
            open: async () => ({
              async stat() {
                return makeBigIntStat({ size: 65n, dev: 7n, ino: 1001n })
              },
              async read() {
                readCalls += 1
                return { bytesRead: 0 }
              },
              async close() {
                closed = true
              },
            }),
          }),
        /File exceeds 64 bytes limit/,
      )
      assert.equal(readCalls, 0, 'must perform 0 reads when fhStat.size exceeds maxBytes')
      assert.equal(closed, true, 'must close handle in finally when fhStat.size exceeds maxBytes')
    }
  })
})

describe('Host routes single-arg Node HTTP contract, fail-closed owner admission & atomic state persistence', () => {
  it('enforces 503/401/403 on both catalog & state routes and persists custom palette atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-host-'))
    let server = null
    try {
      const routes = new Map()
      let currentConn = undefined
      const mockCtx = {
        reflect: {
          get(svc) {
            if (svc === 'webServer') {
              return {
                register(route) {
                  assert.equal(arguments.length, 1, 'webServer.register must be called with a single route object')
                  assert.equal(route.kind, 'exact')
                  assert.equal(typeof route.handler, 'function')
                  routes.set(route.path, route.handler)
                  return () => {}
                },
              }
            }
            if (svc === 'connection') return currentConn
            return undefined
          },
        },
        inject(_deps, cb) {
          cb(mockCtx)
        },
      }

      applyHost(mockCtx, { dshHome: dir })
      assert.equal(routes.has(API_CATALOG_PATH), true)
      assert.equal(routes.has(API_STATE_PATH), true)
      assert.equal(routes.size, 2, 'Legacy /assets route must be removed')

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()

      const invoke = async (path, method = 'GET', body, rawBody = undefined) => {
        const url = `http://127.0.0.1:${port}${path}`
        return fetch(url, {
          method,
          headers: (body !== undefined || rawBody !== undefined)
            ? { 'content-type': 'application/json' }
            : undefined,
          body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined),
        })
      }

      // Fail-closed checks: missing connection -> 503
      currentConn = undefined
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // Missing admit() -> 503
      currentConn = {}
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // admit() throws -> 503
      currentConn = {
        admit() {
          throw new Error('auth service error')
        },
      }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      // Numeric rejection 401 & 403
      currentConn = { admit: () => ({ rejection: 401 }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 401)
      assert.equal((await invoke(API_STATE_PATH)).status, 401)

      currentConn = { admit: () => ({ rejection: 403 }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 403)
      assert.equal((await invoke(API_STATE_PATH)).status, 403)

      // Non-owner principal -> 403
      currentConn = { admit: () => ({ peer: { principal: { kind: 'guest' } } }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 403)
      assert.equal((await invoke(API_STATE_PATH)).status, 403)

      // Owner allowed (assert IncomingMessage received)
      let sawIncomingMessage = false
      currentConn = {
        admit(req) {
          sawIncomingMessage = req instanceof http.IncomingMessage
          return { peer: { principal: { kind: 'owner' } } }
        },
      }
      const catRes = await invoke(API_CATALOG_PATH)
      assert.equal(catRes.status, 200)
      assert.equal(sawIncomingMessage, true, 'conn.admit must receive Node IncomingMessage')
      const cat = await catRes.json()
      assert.equal(cat.themes.length, 10)
      assert.equal(cat.defaultTheme, 'dark-default')

      // HEAD works on both routes
      assert.equal((await invoke(API_CATALOG_PATH, 'HEAD')).status, 200)
      assert.equal((await invoke(API_STATE_PATH, 'HEAD')).status, 200)

      // PUT custom palette
      const customPalette = {
        appearance: 'dark',
        bg: '#101218',
        bgElevated: '#171a23',
        fg: '#eff2f7',
        accent: '#60a5fa',
      }
      const putRes = await invoke(API_STATE_PATH, 'PUT', {
        activeThemeId: CUSTOM_THEME_ID,
        customPalette,
      })
      assert.equal(putRes.status, 200)

      if (process.platform !== 'win32') {
        const st = await stat(join(dir, STATE_FILENAME))
        assert.equal(st.mode & 0o777, 0o600)
      }

      // Malformed JSON -> 400
      assert.equal((await invoke(API_STATE_PATH, 'PUT', undefined, '{bad-json')).status, 400)

      // Invalid PUT rejected with 400
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'custom' })).status, 400)
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'maid-atelier' })).status, 400)

      // Oversized body (> 64 KiB) -> 413 + Connection: close
      const hugeLen = MAX_STATE_BODY_BYTES + 1024
      const oversizedRes = await new Promise((resolveReq, rejectReq) => {
        let socketClosed = false
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              'content-length': String(hugeLen),
            },
          },
          (resp) => {
            resp.socket?.once('close', () => {
              socketClosed = true
            })
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              setTimeout(() => {
                resolveReq({
                  status: resp.statusCode,
                  connection: resp.headers.connection,
                  body: raw,
                  socketClosed,
                })
              }, 20)
            })
          },
        )
        r.on('error', (err) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
        })
        r.flushHeaders()
      })
      assert.equal(oversizedRes.status, 413)
      assert.equal(oversizedRes.connection, 'close')
      assert.equal(oversizedRes.socketClosed, true)

      // Unsupported method -> 405
      assert.equal((await invoke(API_CATALOG_PATH, 'POST')).status, 405)
      assert.equal((await invoke(API_STATE_PATH, 'DELETE')).status, 405)

      // GET reads persisted state back
      const getRes = await invoke(API_STATE_PATH)
      assert.equal(getRes.status, 200)
      const saved = await getRes.json()
      assert.equal(saved.activeThemeId, CUSTOM_THEME_ID)
      assert.deepEqual(saved.customPalette, customPalette)
    } finally {
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('hard-stops streaming oversized PUT body with 413+close and enforces 408 timeout on stalled bodies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-http-limits-'))
    let server = null
    try {
      const routes = new Map()
      const mockCtx = {
        webServer: {
          register(route) {
            routes.set(route.path, route.handler)
            return () => {}
          },
        },
        connection: {
          admit: () => ({ peer: { principal: { kind: 'owner' } } }),
        },
      }
      applyHost(mockCtx, { dshHome: dir, bodyReadTimeoutMs: 70 })

      server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const handler = routes.get(pathname)
        if (handler) {
          void handler(req, res)
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const { port } = server.address()

      // 1. Streaming overflow (chunked, no Content-Length) -> 413 + Connection: close, stops reading immediately
      const streamRes = await new Promise((resolveReq, rejectReq) => {
        let chunksSent = 0
        let settled = false
        let interval = null
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
          },
          (resp) => {
            if (interval) clearInterval(interval)
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              if (!settled) {
                settled = true
                resolveReq({ status: resp.statusCode, connection: resp.headers.connection, body: raw, chunksSent })
              }
            })
          },
        )
        r.on('error', (err) => {
          if (interval) clearInterval(interval)
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET' && !settled) {
            settled = true
            rejectReq(err)
          }
        })
        const chunk = Buffer.alloc(16 * 1024, 0x78)
        interval = setInterval(() => {
          if (r.destroyed || settled) {
            clearInterval(interval)
            return
          }
          chunksSent += 1
          r.write(chunk)
          if (chunksSent >= 20) clearInterval(interval)
        }, 5)
      })
      assert.equal(streamRes.status, 413)
      assert.equal(streamRes.connection, 'close')
      assert.ok(streamRes.chunksSent < 10, `expected early abort, sent ${streamRes.chunksSent} chunks`)

      // Verify readBoundedJsonBody detaches listeners immediately on overflow
      const fakeReq = new Readable({ read() {} })
      fakeReq.headers = {}
      const bodyPromise = readBoundedJsonBody(fakeReq, 32, 500)
      fakeReq.push(Buffer.alloc(20, 0x61))
      fakeReq.push(Buffer.alloc(20, 0x62))
      const boundedRes = await bodyPromise
      assert.equal(boundedRes.ok, false)
      assert.equal(boundedRes.status, 413)
      assert.equal(fakeReq.listenerCount('data'), 0)
      assert.equal(fakeReq.listenerCount('end'), 0)

      // 2. Slow/stalled request body -> 408 Request Timeout + Connection: close
      const timeoutRes = await new Promise((resolveReq, rejectReq) => {
        let socketClosed = false
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: API_STATE_PATH,
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              'content-length': '64',
            },
          },
          (resp) => {
            resp.socket?.once('close', () => {
              socketClosed = true
            })
            let raw = ''
            resp.on('data', (c) => {
              raw += c
            })
            resp.on('end', () => {
              setTimeout(() => {
                resolveReq({
                  status: resp.statusCode,
                  connection: resp.headers.connection,
                  body: raw,
                  socketClosed,
                })
              }, 20)
            })
          },
        )
        r.on('error', (err) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') rejectReq(err)
        })
        r.write('{"activeThemeId":')
        // Intentionally stall and never send remaining bytes
      })
      assert.equal(timeoutRes.status, 408)
      assert.equal(timeoutRes.connection, 'close')
      assert.equal(timeoutRes.socketClosed, true)
    } finally {
      if (server) {
        await new Promise((r) => server.close(r))
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('client plugin withdraws from sidebar, registers settings.section + settings.section.icon, and syncs DOM/theme-color', () => {
  const registered = []
  applyClient({
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(spec, comp) {
        registered.push({ spec, comp })
      },
    },
    locale: {
      register() {},
    },
  })

  const names = registered.map((r) => r.spec.name)
  assert.deepEqual(names, ['settings.section', 'settings.section.icon'])
  assert.ok(!names.includes('sidebar.footer.action'), 'Must not register in left sidebar')
  assert.equal(registered[0].spec.id, SETTINGS_SECTION_ID)
  assert.equal(registered[0].spec.order, 220)
  assert.equal(registered[1].spec.id, SETTINGS_SECTION_ID)

  // DOM theme + theme-color sync
  const doc = createMockDocument()
  applyBuiltinTheme(doc, 'oled')
  assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), 'oled')
  assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(doc.querySelector('meta[name="theme-color"]').getAttribute('content'), '#0c0c0e')

  applyCustomPalette(doc, {
    appearance: 'light',
    bg: '#ffffff',
    bgElevated: '#f4f4f6',
    fg: '#18181b',
    accent: '#2563eb',
  })
  assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), CUSTOM_THEME_ID)
  assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(doc.querySelector('meta[name="theme-color"]').getAttribute('content'), '#f4f4f6')

  // Bilingual key alignment
  assert.deepEqual(
    Object.keys(OFFLINE_SKINS_MESSAGES.zh).sort(),
    Object.keys(OFFLINE_SKINS_MESSAGES.en).sort(),
  )
})

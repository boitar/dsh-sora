import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  BUILTIN_THEMES,
  apply as applyHost,
  isBlockedMarketUrl,
  loadOfflineSkin,
  pickSkinThemeColor,
  renderAllBuiltinThemesCss,
  rewriteSkinCssAssetUrls,
  sanitizeOfflineCss,
  scanOfflineSkins,
} from '../src/index.ts'
import {
  OFFLINE_SKINS_MESSAGES,
  SKIN_STYLE_ELEMENT_ID,
  THEME_STYLE_ELEMENT_ID,
  apply as applyClient,
  applyBuiltinTheme,
  applyOfflineSkin,
  createOfflineSafeFetch,
  resolveLocale,
  t,
} from '../src/client/index.ts'

function createMockDocument() {
  const attrs = new Map()
  const bodyAttrs = new Map()
  const children = []
  return {
    attrs,
    bodyAttrs,
    children,
    documentElement: {
      style: {},
      setAttribute(k, v) { attrs.set(k, v) },
      removeAttribute(k) { attrs.delete(k) },
      getAttribute(k) { return attrs.get(k) ?? null },
    },
    body: {
      setAttribute(k, v) { bodyAttrs.set(k, v) },
      removeAttribute(k) { bodyAttrs.delete(k) },
      hasAttribute(k) { return bodyAttrs.has(k) },
    },
    head: {
      querySelector(sel) {
        if (sel === 'meta[name="theme-color"]') {
          return children.find((c) => c.tag === 'meta' && c.attrs.get('name') === 'theme-color') ?? null
        }
        const m = /^style#(.+)$/.exec(sel)
        if (m) {
          return children.find((c) => c.tag === 'style' && c.id === m[1]) ?? null
        }
        return null
      },
      appendChild(node) { children.push(node) },
    },
    createElement(tag) {
      const elAttrs = new Map()
      return {
        tag,
        id: '',
        content: '',
        textContent: '',
        attrs: elAttrs,
        setAttribute(k, v) { elAttrs.set(k, v) },
        getAttribute(k) { return elAttrs.get(k) ?? null },
      }
    },
  }
}

describe('@dsh-mygo/dsh-offline-skins', () => {
  it('provides 10 lightweight CSS token themes under 50 KB total and syncs meta theme-color', () => {
    assert.equal(BUILTIN_THEMES.length, 10)
    const allCss = renderAllBuiltinThemesCss()
    assert.ok(Buffer.byteLength(allCss, 'utf8') < 50 * 1024, 'all 10 themes CSS must stay under 50 KB')

    const doc = createMockDocument()
    const mocha = applyBuiltinTheme(doc, 'catppuccin-mocha')
    assert.equal(mocha.themeColor, '#1e1e2e')
    assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), 'catppuccin-mocha')
    assert.equal(doc.documentElement.style.colorScheme, 'dark')
    assert.equal(doc.head.querySelector('meta[name="theme-color"]').content, '#1e1e2e')

    const latte = applyBuiltinTheme(doc, 'catppuccin-latte')
    assert.equal(latte.themeColor, '#eff1f5')
    assert.equal(doc.documentElement.style.colorScheme, 'light')
    assert.equal(doc.head.querySelector('meta[name="theme-color"]').content, '#eff1f5')
  })

  it('loads local skin-center v2 skins, strips external CSS pings, blocks traversal, and syncs light/dark theme-color', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mygo-skins-'))
    try {
      const skinsDir = join(root, 'skins')
      const skinDir = join(skinsDir, 'blue-fantasy')
      await mkdir(join(skinDir, 'assets'), { recursive: true })
      await writeFile(join(skinDir, 'assets', 'bg.webp'), Buffer.from('fake-webp'))
      await writeFile(
        join(skinDir, 'skin.css'),
        `@import url("https://dsh-market.com/evil.css");\n:root { --dsh-bg: #12182b; background-image: url("https://dsh-market.com/track.png"); }\n`,
        'utf8',
      )
      await writeFile(
        join(skinDir, 'skin.json'),
        JSON.stringify({
          skinManifestVersion: 2,
          id: 'blue-fantasy',
          name: '蓝色幻想',
          nameEn: 'Blue Fantasy',
          accent: '#4a5fa8',
          version: '0.2.0',
          contributes: {
            stylesheet: 'skin.css',
            backgroundMedia: {
              dark: { type: 'image', src: 'assets/bg.webp' },
            },
          },
        }),
        'utf8',
      )

      // Also place a malicious skin attempting path traversal
      const evilDir = join(skinsDir, 'evil-traversal')
      await mkdir(evilDir, { recursive: true })
      await writeFile(
        join(evilDir, 'skin.json'),
        JSON.stringify({
          id: 'evil-traversal',
          name: 'Evil',
          contributes: { stylesheet: '../../etc/passwd' },
        }),
        'utf8',
      )

      const scanned = await scanOfflineSkins([skinsDir])
      assert.equal(scanned.skins.length, 1)
      assert.equal(scanned.errors.length, 1, 'traversal skin must be rejected')

      const loaded = await loadOfflineSkin(skinDir)
      assert.equal(loaded.id, 'blue-fantasy')
      assert.equal(loaded.cssText.includes('dsh-market.com'), false, 'remote CSS URLs must be stripped')
      assert.equal(pickSkinThemeColor(loaded, 'dark'), '#12182b')
      assert.ok(pickSkinThemeColor(loaded, 'light').startsWith('#'))

      const doc = createMockDocument()
      const appliedDark = applyOfflineSkin(doc, loaded, 'dark')
      assert.equal(appliedDark.themeColor, '#12182b')
      assert.equal(doc.head.querySelector('meta[name="theme-color"]').content, '#12182b')

      const appliedLight = applyOfflineSkin(doc, loaded, 'light')
      assert.notEqual(appliedLight.themeColor, '#12182b')
      assert.equal(doc.head.querySelector('meta[name="theme-color"]').content, appliedLight.themeColor)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('strictly blocks all dsh-market.com requests (zero outbound network assertions)', async () => {
    assert.equal(isBlockedMarketUrl('https://dsh-market.com/api/skins'), true)
    assert.equal(isBlockedMarketUrl('https://api.dsh-market.com/v1/catalog'), true)
    assert.equal(isBlockedMarketUrl('assets/whale-art.webp'), false)
    assert.equal(sanitizeOfflineCss(`body { background: url("https://dsh-market.com/x.png"); }`).includes('dsh-market.com'), false)

    let called = false
    const guardedFetch = createOfflineSafeFetch(async () => {
      called = true
      return new Response('ok')
    })

    await assert.rejects(() => guardedFetch('https://dsh-market.com/catalog.json'), /Offline mode blocked/)
    await assert.rejects(() => guardedFetch('https://cdn.dsh-market.com/a.webp'), /Offline mode blocked/)
    assert.equal(called, false, 'underlying fetch must never be invoked for dsh-market.com')
  })

  it('locks all 5 curated zhu1090093659/dsh-skins packs with SHA-256 digests in skins.lock.json', async () => {
    const lockPath = new URL('../skins.lock.json', import.meta.url)
    const lock = JSON.parse(await readFile(lockPath, 'utf8'))
    assert.equal(lock.schemaVersion, 1)
    assert.equal(lock.upstream.license, 'BSD-3-Clause')
    assert.match(lock.upstream.commit, /^[0-9a-f]{40}$/)

    const expectedIds = ['blue-fantasy', 'whale-song', 'blueprint', 'crt-phosphor', 'maid-atelier']
    assert.deepEqual(lock.skins.map((s) => s.id), expectedIds)
    for (const skin of lock.skins) {
      assert.ok(skin.files.length >= 4)
      assert.ok(skin.files.some((f) => f.path === 'skin.json'))
      for (const file of skin.files) {
        assert.match(file.sha256, /^[0-9a-f]{64}$/)
        assert.ok(file.size > 0)
      }
    }
  })

  it('satisfies client i18n rules (zh/en parity, zero bare JSX text, zero dsh-client-runtime)', async () => {
    assert.deepEqual(
      Object.keys(OFFLINE_SKINS_MESSAGES.zh).sort(),
      Object.keys(OFFLINE_SKINS_MESSAGES.en).sort(),
    )
    assert.equal(t('en', 'themeColor.label', { color: '#1e1e2e' }), 'Synced Titlebar Color: #1e1e2e')

    const tsxPath = new URL('../src/client/OfflineSkinsPanel.tsx', import.meta.url)
    const tsx = await readFile(tsxPath, 'utf8')
    assert.equal(tsx.includes('@deepseek-ai/dsh-client-runtime'), false)

    const jsxBody = tsx.slice(tsx.indexOf('return ('))
    const betweenTags = [...jsxBody.matchAll(/<(?:[a-zA-Z0-9]+)[^>]*>([^<>{}]+)<\/[a-zA-Z0-9]+>/g)]
      .map((m) => m[1].trim())
      .filter((s) => s.length > 0)
    assert.deepEqual(betweenTags, [], `Found bare JSX text literals: ${JSON.stringify(betweenTags)}`)
  })

  it('blocks protocol-relative //host, @import, CSS escape bypasses, and SVG data URIs while preserving safe local assets', () => {
    const hostileCss = [
      '@import "//evil.com/x.css";',
      '@import url(//evil.com/y.css);',
      '@\\69mport "https://evil.com/z.css";',
      '.a { background: url(//evil.com/a.png); }',
      '.b { background: url("\\68 ttp://evil.com/escaped.png"); }',
      '.c { background: url("\\2f\\2f evil.com/proto-rel.png"); }',
      '.d { background: \\75rl("https://evil.com/escaped-fn.png"); }',
      '.e { background: url("javascript:alert(1)"); }',
      '.f { background: url("data:image/svg+xml;base64,PHN2Zy8+"); }',
      '.g { background: url("../../etc/passwd"); }',
      '.safe-local { background: url("assets/whale-art.webp"); }',
      '.safe-data { background: url("data:image/png;base64,iVBORw0KGgo="); }',
    ].join('\n')

    const clean = sanitizeOfflineCss(hostileCss)
    assert.equal(clean.includes('evil.com'), false, `evil.com leaked in sanitized CSS:\n${clean}`)
    assert.equal(clean.includes('javascript:'), false, `javascript: leaked:\n${clean}`)
    assert.equal(clean.includes('svg+xml'), false, `svg+xml leaked:\n${clean}`)
    assert.equal(clean.includes('../../etc/passwd'), false, `path traversal leaked:\n${clean}`)
    assert.equal(clean.includes('assets/whale-art.webp'), true, 'safe local asset must be preserved')
    assert.equal(clean.includes('data:image/png;base64,iVBORw0KGgo='), true, 'safe raster data URI must be preserved')
  })

  it('clears previous built-in theme attribute and stylesheet when switching to an offline skin', () => {
    const doc = createMockDocument()
    applyBuiltinTheme(doc, 'catppuccin-mocha')
    assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), 'catppuccin-mocha')
    assert.ok(doc.head.querySelector(`style#${THEME_STYLE_ELEMENT_ID}`).textContent.includes('--dsh-bg: #1e1e2e'))

    applyOfflineSkin(
      doc,
      {
        id: 'whale-song',
        name: '鲸吟',
        nameEn: 'Whale Song',
        accent: '#4d8fd4',
        themeColorLight: '#eaf3fb',
        themeColorDark: '#0b162c',
        cssText: ':root[data-dsh-skin="whale-song"] { --dsh-bg: #0b162c; }',
      },
      'dark',
    )

    assert.equal(doc.documentElement.getAttribute('data-dsh-theme'), null, 'data-dsh-theme must be cleared')
    assert.equal(doc.documentElement.getAttribute('data-dsh-skin'), 'whale-song')
    assert.equal(doc.head.querySelector(`style#${THEME_STYLE_ELEMENT_ID}`).textContent, '', 'built-in theme style must be cleared')
    assert.ok(doc.head.querySelector(`style#${SKIN_STYLE_ELEMENT_ID}`).textContent.includes('whale-song'))
    assert.equal(doc.head.querySelector('meta[name="theme-color"]').content, '#0b162c')
  })

  it('syncs body[data-ds-dark-theme] and sidebar tokens for dark/light themes and rewrites skin asset URLs', () => {
    const doc = createMockDocument()
    applyBuiltinTheme(doc, 'dracula')
    assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), true, 'dark theme must set data-ds-dark-theme on body')
    const draculaCss = doc.head.querySelector(`style#${THEME_STYLE_ELEMENT_ID}`).textContent
    assert.ok(draculaCss.includes('--dsw-specific-sidebar-fill: #21222c;'))
    assert.ok(draculaCss.includes('body[data-ds-dark-theme]'))

    applyBuiltinTheme(doc, 'catppuccin-latte')
    assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), false, 'light theme must clear data-ds-dark-theme on body')

    // Asset URL rewriting: rewrites safe local relative URLs, blocks external & traversal URLs
    const rawCss = `
      body {
        --frame: url(assets/maid-composer-frame-v4.webp);
        --bg: url("./assets/scene dark.webp");
        --remote: url("https://dsh-market.com/evil.png");
        --trav: url("../../etc/passwd");
        --frag: url(#clip);
      }
    `
    const rewritten = rewriteSkinCssAssetUrls(rawCss, 'maid-atelier')
    assert.ok(rewritten.includes('url("/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/maid-composer-frame-v4.webp")'))
    assert.ok(rewritten.includes('url("/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/scene%20dark.webp")'))
    assert.ok(!rewritten.includes('dsh-market.com'))
    assert.ok(!rewritten.includes('etc/passwd'))
    assert.ok(rewritten.includes('url(#clip)'))

    // Non-zh/en locale falls back to 'en'
    assert.equal(resolveLocale('fr-FR'), 'en')
    assert.equal(resolveLocale('ja'), 'en')
    assert.equal(resolveLocale('zh-CN'), 'zh')
  })

  it('enforces fail-closed owner auth and canonical containment on catalog & static skin asset routes', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-mygo-skins-http-'))
    try {
      const outside = join(tmp, 'secret.webp')
      await writeFile(outside, Buffer.from('SECRET'))
      const skinsRoot = join(tmp, 'skins')
      const skinDir = join(skinsRoot, 'maid-atelier')
      await mkdir(join(skinDir, 'assets'), { recursive: true })
      await writeFile(
        join(skinDir, 'skin.json'),
        JSON.stringify({
          id: 'maid-atelier',
          name: '深海女仆工坊',
          nameEn: 'Abyssal Maid Atelier',
          accent: '#c5a468',
          contributes: {
            stylesheet: 'skin.css',
            backgroundMedia: {
              dark: { type: 'image', src: 'assets/bg.webp', scrim: 'linear-gradient(#0002, #0004)' },
            },
          },
        }),
        'utf8',
      )
      await writeFile(join(skinDir, 'skin.css'), ':root { --art: url(assets/frame.webp); }', 'utf8')
      const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
      await writeFile(join(skinDir, 'assets', 'frame.webp'), webpBytes)
      await writeFile(join(skinDir, 'assets', 'bg.webp'), webpBytes)
      await symlink(outside, join(skinDir, 'assets', 'escaped.webp'))

      const invoke = async (conn, urlPath) => {
        const routes = []
        const dispose = applyHost(
          {
            webServer: {
              register(r) {
                routes.push(r)
                return () => {}
              },
            },
            ...(conn !== undefined ? { connection: conn } : {}),
          },
          { dshHome: tmp, bundledSkinsDir: skinsRoot },
        )
        try {
          const matched = routes.find((r) =>
            r.kind === 'exact'
              ? r.path === urlPath
              : (urlPath === r.path || urlPath.startsWith(`${r.path}/`)),
          )
          assert.ok(matched, `no route matched ${urlPath}`)
          let status = 0
          let headers = {}
          let bodyBuf = Buffer.alloc(0)
          await matched.handler(
            { method: 'GET', url: urlPath, headers: { host: '127.0.0.1:3080' } },
            {
              writeHead(code, hdrs = {}) { status = code; headers = hdrs },
              end(chunk) {
                if (chunk) bodyBuf = Buffer.concat([bodyBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))])
              },
            },
          )
          return { status, headers, bodyBuf }
        } finally {
          dispose()
        }
      }

      const ownerConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      // 1. Missing connection -> 503 fail-closed
      assert.equal((await invoke(undefined, '/api/dsh-mygo/offline-skins/catalog')).status, 503)
      assert.equal((await invoke(undefined, '/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/frame.webp')).status, 503)
      // 2. Non-owner / undefined principal -> 403
      assert.equal((await invoke({ admit: () => ({ peer: { principal: {} } }) }, '/api/dsh-mygo/offline-skins/catalog')).status, 403)
      assert.equal((await invoke({ admit: () => ({ rejection: 401 }) }, '/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/frame.webp')).status, 401)

      // 3. Owner catalog returns rewritten asset URLs and backgroundMedia
      const cat = await invoke(ownerConn, '/api/dsh-mygo/offline-skins/catalog')
      assert.equal(cat.status, 200)
      const payload = JSON.parse(cat.bodyBuf.toString('utf8'))
      const maid = payload.skins.find((s) => s.id === 'maid-atelier')
      assert.ok(maid.cssText.includes('/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/frame.webp'))
      assert.equal(maid.backgroundMedia.dark.url, '/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/bg.webp')

      // 4. Owner asset fetch returns 200 image/webp with exact bytes
      const asset = await invoke(ownerConn, '/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/frame.webp')
      assert.equal(asset.status, 200)
      assert.equal(asset.headers['content-type'], 'image/webp')
      assert.deepEqual(asset.bodyBuf, webpBytes)

      // 5. Traversal & symlink escape blocked (403)
      assert.equal((await invoke(ownerConn, '/api/dsh-mygo/offline-skins/assets/maid-atelier/..%2Fsecret.webp')).status, 403)
      assert.equal((await invoke(ownerConn, '/api/dsh-mygo/offline-skins/assets/maid-atelier/assets/escaped.webp')).status, 403)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('restores previously persisted offline skin across page reload (P1-3)', async () => {
    const doc = createMockDocument()
    const origStorage = globalThis.localStorage
    const origFetch = globalThis.fetch
    const store = new Map()
    store.set('dsh-mygo:offline-skins:selection:v1', JSON.stringify({
      kind: 'skin',
      id: 'whale-song',
      appearance: 'dark',
    }))
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v) },
    }
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return {
          skins: [{
            id: 'whale-song',
            name: '鲸吟',
            nameEn: 'Whale Song',
            accent: '#4d8fd4',
            themeColorLight: '#eaf3fb',
            themeColorDark: '#0b162c',
            cssText: ':root { --whale: 1; }',
            backgroundMedia: {
              dark: { url: '/api/dsh-mygo/offline-skins/assets/whale-song/assets/whale-art.webp' },
            },
          }],
        }
      },
    })
    try {
      const dispose = applyClient({ document: doc })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(doc.documentElement.getAttribute('data-dsh-skin'), 'whale-song')
      assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), true)
      assert.ok(doc.head.querySelector(`style#${SKIN_STYLE_ELEMENT_ID}`).textContent.includes('whale-art.webp'))
      dispose()
    } finally {
      if (origStorage === undefined) delete globalThis.localStorage
      else globalThis.localStorage = origStorage
      if (origFetch === undefined) delete globalThis.fetch
      else globalThis.fetch = origFetch
    }
  })
})

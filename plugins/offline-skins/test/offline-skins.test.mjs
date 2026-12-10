import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  BUILTIN_THEMES,
  isBlockedMarketUrl,
  loadOfflineSkin,
  pickSkinThemeColor,
  renderAllBuiltinThemesCss,
  sanitizeOfflineCss,
  scanOfflineSkins,
} from '../src/index.ts'
import {
  OFFLINE_SKINS_MESSAGES,
  SKIN_STYLE_ELEMENT_ID,
  THEME_STYLE_ELEMENT_ID,
  applyBuiltinTheme,
  applyOfflineSkin,
  createOfflineSafeFetch,
  t,
} from '../src/client/index.ts'

function createMockDocument() {
  const attrs = new Map()
  const children = []
  return {
    attrs,
    children,
    documentElement: {
      style: {},
      setAttribute(k, v) { attrs.set(k, v) },
      removeAttribute(k) { attrs.delete(k) },
      getAttribute(k) { return attrs.get(k) ?? null },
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
})

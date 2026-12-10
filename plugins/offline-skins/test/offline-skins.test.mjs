import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe, it } from 'node:test'

import {
  API_CATALOG_PATH,
  API_STATE_PATH,
  BUILTIN_THEMES,
  CUSTOM_THEME_ID,
  MINIMAL_SHELL_CSS,
  REMOVED_LEGACY_IMAGE_SKINS,
  STATE_FILENAME,
  apply as applyHost,
  contrastRatio,
  derivePaletteTokens,
  mixOklab,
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
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Host routes fail-closed owner admission & atomic state persistence', () => {
  it('enforces 503/401/403 on both catalog & state routes and persists custom palette atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-offline-skins-host-'))
    try {
      const routes = new Map()
      let currentConn = undefined
      const mockCtx = {
        reflect: {
          get(svc) {
            if (svc === 'webServer') {
              return {
                register(spec, handler) {
                  assert.equal(spec.kind, 'exact')
                  routes.set(spec.path, handler)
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

      const invoke = async (path, method = 'GET', body) => {
        const url = new URL(`http://127.0.0.1:3080${path}`)
        const req = new Request(url, {
          method,
          headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        })
        return routes.get(path)(req, url)
      }

      // Fail-closed checks
      currentConn = undefined
      assert.equal((await invoke(API_CATALOG_PATH)).status, 503)
      assert.equal((await invoke(API_STATE_PATH)).status, 503)

      currentConn = { admit: async () => ({ rejection: new Response('no', { status: 401 }) }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 401)
      assert.equal((await invoke(API_STATE_PATH)).status, 401)

      currentConn = { admit: async () => ({ peer: { principal: { kind: 'guest' } } }) }
      assert.equal((await invoke(API_CATALOG_PATH)).status, 403)
      assert.equal((await invoke(API_STATE_PATH)).status, 403)

      // Owner allowed
      currentConn = { admit: async () => ({ peer: { principal: { kind: 'owner' } } }) }
      const catRes = await invoke(API_CATALOG_PATH)
      assert.equal(catRes.status, 200)
      const cat = await catRes.json()
      assert.equal(cat.themes.length, 10)
      assert.equal(cat.defaultTheme, 'dark-default')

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

      // Invalid PUT rejected with 400
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'custom' })).status, 400)
      assert.equal((await invoke(API_STATE_PATH, 'PUT', { activeThemeId: 'maid-atelier' })).status, 400)

      // GET reads persisted state back
      const getRes = await invoke(API_STATE_PATH)
      assert.equal(getRes.status, 200)
      const saved = await getRes.json()
      assert.equal(saved.activeThemeId, CUSTOM_THEME_ID)
      assert.deepEqual(saved.customPalette, customPalette)
    } finally {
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

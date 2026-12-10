import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_BRAND_NAME, DEFAULT_BRAND_SVG, FAVICON_ROUTE_PATH, apply as applyHost } from '../src/index.ts'
import {
  ABOUT_SECTION_ID,
  BRAND_ABOUT_MESSAGES,
  BrandMark,
  BrandName,
  apply as applyClient,
  inject,
  t,
} from '../src/client/index.ts'

describe('@dsh-mygo/dsh-brand', () => {
  it('host plugin injects brand global, favicon link, and serves static SVG route', () => {
    const routes = new Map()
    const listeners = new Map()
    const ctx = {
      webServer: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
      on(event, fn) {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
    }

    const dispose = applyHost(ctx, { brandName: 'Custom Brand' })
    assert.ok(routes.has(FAVICON_ROUTE_PATH))
    assert.ok(listeners.has('webserver/index-inject'))

    const table = []
    listeners.get('webserver/index-inject')(table)
    const globalRow = table.find((r) => r.kind === 'global' && r.name === '__DSH_MYGO_BRAND__')
    assert.ok(globalRow)
    assert.equal(globalRow.value.name, 'Custom Brand')
    assert.ok(globalRow.value.svgDataUri.startsWith('data:image/svg+xml'))
    assert.ok(table.some((r) => r.kind === 'html' && String(r.html).includes('rel="icon"')))

    let status = 0
    let headers = {}
    let body = ''
    routes.get(FAVICON_ROUTE_PATH).handler(
      { method: 'GET' },
      {
        writeHead(s, h) {
          status = s
          headers = h
        },
        end(b) {
          body = b ?? ''
        },
      },
    )
    assert.equal(status, 200)
    assert.match(headers['content-type'], /image\/svg\+xml/)
    assert.equal(body, DEFAULT_BRAND_SVG)

    dispose()
  })

  it('client plugin registers sidebar/hero brand slots and bilingual About settings section', () => {
    assert.deepEqual(inject, ['slots', 'locale'])
    assert.deepEqual(Object.keys(BRAND_ABOUT_MESSAGES.zh).sort(), Object.keys(BRAND_ABOUT_MESSAGES.en).sort())
    assert.equal(t('zh', 'about.versionValue'), 'v0.1.0')
    assert.equal(t('zh', 'about.authorValue'), 'Gemini 4 Neon')

    const registered = []
    const dicts = []
    const ctx = {
      locale: {
        register(ns, lang, map) {
          dicts.push({ ns, lang, keys: Object.keys(map).length })
          return () => {}
        },
        current: () => 'zh',
      },
      slots: {
        inject(_slot, fn) {
          const out = fn()
          if (out && typeof out[Symbol.iterator] === 'function') {
            for (const _item of out) { /* iterate generator */ }
          }
        },
        register(spec, component) {
          registered.push({ spec, component })
          return () => {}
        },
      },
    }

    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useEffect() {},
    }
    try {
      applyClient(ctx)
      assert.ok(registered.some((r) => r.spec.name === 'sidebar.brand.mark'))
      assert.ok(registered.some((r) => r.spec.name === 'sidebar.brand.name'))
      assert.ok(registered.some((r) => r.spec.name === 'conversation.hero.brand.mark'))

      const aboutEntry = registered.find((r) => r.spec.name === 'settings.section' && r.spec.id === ABOUT_SECTION_ID)
      assert.ok(aboutEntry)
      assert.equal(aboutEntry.spec.label(), '关于')
      assert.equal(dicts.length, 2)

      const aboutTree = aboutEntry.component()
      assert.equal(aboutTree.type, 'section')

      const markEl = BrandMark({ size: 24 })
      assert.equal(markEl.type, 'img')
      assert.equal(markEl.props.width, 24)
      assert.ok(markEl.props.src.startsWith('data:image/svg+xml'))

      const nameEl = BrandName()
      assert.equal(nameEl.type, 'span')
      assert.equal(nameEl.children[0], DEFAULT_BRAND_NAME)
    } finally {
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

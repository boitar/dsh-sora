import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  BRAND_RELEASE_VERSION,
  DEFAULT_BRAND_NAME,
  DEFAULT_BRAND_SVG,
  FAVICON_ROUTE_PATH,
  MAX_FEEDBACK_LENGTH,
  apply as applyHost,
  buildBrandHeadBootstrapScript,
  resolveFeedback,
  serializeJsonForInlineScript,
} from '../src/index.ts'
import {
  ABOUT_SECTION_ID,
  BRAND_ABOUT_MESSAGES,
  BrandMark,
  BrandName,
  apply as applyClient,
  inject,
  readBrandRuntime,
  resolveLocale,
  t,
} from '../src/client/index.ts'

describe('@dsh-sora/dsh-brand', () => {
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

    const dispose = applyHost(ctx, { brandName: 'Custom Brand', defaultLocale: 'zh' })
    assert.ok(routes.has(FAVICON_ROUTE_PATH))
    assert.ok(listeners.has('webserver/index-inject'))

    const table = []
    listeners.get('webserver/index-inject')(table)
    const globalRow = table.find((r) => r.kind === 'global' && r.name === '__DSH_SORA_BRAND__')
    assert.ok(globalRow)
    assert.equal(globalRow.value.name, 'Custom Brand')
    assert.equal(globalRow.value.version, 'v0.2.1')
    assert.equal(BRAND_RELEASE_VERSION, 'v0.2.1')
    assert.equal(globalRow.value.defaultLocale, 'zh')
    assert.equal('feedback' in globalRow.value, false)
    assert.ok(globalRow.value.svgDataUri.startsWith('data:image/svg+xml'))
    assert.ok(table.some((r) => r.kind === 'html' && String(r.html).includes('rel="icon"')))

    const scriptRow = table.find((r) => r.kind === 'script' && String(r.text).includes('__DSH_LOCALE__'))
    assert.ok(scriptRow)
    const brandHeadRow = table.find((r) => r.kind === 'script' && r.placement === 'head' && String(r.text).includes('__DSH_SORA_BRAND__'))
    assert.ok(brandHeadRow)
    assert.ok(String(brandHeadRow.text).includes('document.title='))
    // Execute injected bootstrap scripts in an isolated globalThis stub
    const prevBridge = globalThis.__DSH_LOCALE__
    const prevBrand = globalThis.__DSH_SORA_BRAND__
    const prevDoc = globalThis.document
    delete globalThis.__DSH_LOCALE__
    delete globalThis.__DSH_SORA_BRAND__
    globalThis.document = { title: 'DeepSeek Harness' }
    try {
      new Function(String(brandHeadRow.text))()
      assert.equal(globalThis.__DSH_SORA_BRAND__?.name, 'Custom Brand')
      assert.equal(globalThis.document.title, 'Custom Brand')
      new Function(String(scriptRow.text))()
      assert.ok(globalThis.__DSH_LOCALE__ && typeof globalThis.__DSH_LOCALE__.read === 'function')
    } finally {
      if (prevBridge === undefined) delete globalThis.__DSH_LOCALE__
      else globalThis.__DSH_LOCALE__ = prevBridge
      if (prevBrand === undefined) delete globalThis.__DSH_SORA_BRAND__
      else globalThis.__DSH_SORA_BRAND__ = prevBrand
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
    }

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
    assert.equal(t('zh', 'about.versionValue'), 'v0.2.1')
    assert.equal(t('en', 'about.versionValue'), 'v0.2.1')
    assert.equal(t('zh', 'about.authorValue'), 'Gemini 4 Neon')
    assert.equal(t('zh', 'about.feedbackLabel'), '问题反馈')
    assert.equal(t('en', 'about.feedbackLabel'), 'Feedback')
    assert.match(t('zh', 'about.highlight.1'), /Cordis/)
    assert.match(t('zh', 'about.highlight.2'), /左侧栏导航/)
    assert.match(t('zh', 'about.highlight.3'), /OKLab/)
    assert.match(t('zh', 'about.highlight.4'), /当前 DSH 版本/)
    assert.match(t('zh', 'about.highlight.5'), /Skill 导入.*MCP 导入/)
    assert.match(t('zh', 'about.highlight.6'), /Artifact.*dsh-ui/)

    const registered = []
    const dicts = []
    const ctx = {
      locale: {
        register(ns, lang, map) {
          dicts.push({ ns, lang, keys: Object.keys(map).length })
          return () => {}
        },
        getSnapshot: () => ({ active: 'zh', revision: 1 }),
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
      const metaGrid = aboutTree.children.find((c) => c?.props?.className === 'dsh-sora-about__meta')
      assert.ok(metaGrid)
      assert.equal(metaGrid.children.length, 5)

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

    assert.equal(resolveLocale('fr-FR'), 'en')
    assert.equal(resolveLocale('de'), 'en')
    assert.equal(resolveLocale('zh-CN'), 'zh')
  })

  it('serializeJsonForInlineScript escapes script-breakout and JS line separators', () => {
    const raw = '</script><img src=x>&\u2028\u2029'
    const encoded = serializeJsonForInlineScript(raw)
    assert.ok(!encoded.includes('<'))
    assert.ok(!encoded.includes('>'))
    assert.ok(!encoded.includes('&'))
    assert.ok(!encoded.includes('\u2028'))
    assert.ok(!encoded.includes('\u2029'))
    assert.equal(JSON.parse(encoded), raw)

    const headScript = buildBrandHeadBootstrapScript({
      name: raw,
      version: BRAND_RELEASE_VERSION,
      svgDataUri: 'data:image/svg+xml,<svg/>',
      faviconPath: FAVICON_ROUTE_PATH,
    })
    assert.ok(!headScript.includes('</script>'))
    assert.ok(!headScript.includes('\u2028'))
    assert.ok(!headScript.includes('\u2029'))
  })

  it('supports optional feedback field with trimming, 120-char clamp, and conditional 6th About card', () => {
    assert.equal(resolveFeedback(undefined), '')
    assert.equal(resolveFeedback('   '), '')
    assert.equal(resolveFeedback('  support@example.org  '), 'support@example.org')
    assert.equal(resolveFeedback('\x00  help\n\tdesk\x7f  '), 'helpdesk')
    const overlong = 'a'.repeat(MAX_FEEDBACK_LENGTH + 25)
    assert.equal(resolveFeedback(overlong).length, MAX_FEEDBACK_LENGTH)

    const listeners = new Map()
    const hostCtx = {
      on(event, fn) {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
    }
    const dispose = applyHost(hostCtx, {
      brandName: 'Custom Brand',
      feedback: '  support@example.org  ',
    })
    const table = []
    listeners.get('webserver/index-inject')(table)
    const globalRow = table.find((r) => r.kind === 'global' && r.name === '__DSH_SORA_BRAND__')
    assert.ok(globalRow)
    assert.equal(globalRow.value.feedback, 'support@example.org')
    dispose()

    const registered = []
    const makeCtx = (lang) => ({
      locale: {
        getSnapshot: () => ({ active: lang }),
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
    })

    const prevBrand = globalThis.__DSH_SORA_BRAND__
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useEffect() {},
    }
    try {
      globalThis.__DSH_SORA_BRAND__ = {
        name: 'Example Workspace',
        feedback: '  support@example.org  ',
      }
      assert.equal(readBrandRuntime().feedback, 'support@example.org')

      applyClient(makeCtx('zh'))
      const zhAbout = registered.find((r) => r.spec.name === 'settings.section' && r.spec.id === ABOUT_SECTION_ID)
      const zhTree = zhAbout.component()
      const zhMetaGrid = zhTree.children.find((c) => c?.props?.className === 'dsh-sora-about__meta')
      assert.equal(zhMetaGrid.children.length, 6)
      const licenseCard = zhMetaGrid.children[4]
      const feedbackCard = zhMetaGrid.children[5]
      assert.equal(licenseCard.props.key, 'about.licenseLabel')
      assert.equal(feedbackCard.props.key, 'about.feedbackLabel')
      assert.equal(feedbackCard.children[0].children[0], '问题反馈')
      assert.equal(feedbackCard.children[1].props.className, 'dsh-sora-about__meta-val')
      assert.equal(feedbackCard.children[1].props['data-selectable'], 'true')
      assert.equal(feedbackCard.children[1].children[0], 'support@example.org')

      registered.length = 0
      applyClient(makeCtx('en'))
      const enAbout = registered.find((r) => r.spec.name === 'settings.section' && r.spec.id === ABOUT_SECTION_ID)
      const enMetaGrid = enAbout.component().children.find((c) => c?.props?.className === 'dsh-sora-about__meta')
      assert.equal(enMetaGrid.children.length, 6)
      assert.equal(enMetaGrid.children[5].children[0].children[0], 'Feedback')

      globalThis.__DSH_SORA_BRAND__ = { name: 'Example Workspace', feedback: '   ' }
      assert.equal(readBrandRuntime().feedback, '')
      const emptyMetaGrid = enAbout.component().children.find((c) => c?.props?.className === 'dsh-sora-about__meta')
      assert.equal(emptyMetaGrid.children.length, 5)
    } finally {
      delete globalThis.__DSH_TEST_REACT__
      if (prevBrand === undefined) delete globalThis.__DSH_SORA_BRAND__
      else globalThis.__DSH_SORA_BRAND__ = prevBrand
    }
  })
})

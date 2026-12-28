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
  DATA_DIR_SETTING_ID,
  DATA_DIR_SETTING_ORDER,
  SidebarBrandMark,
  apply as applyClient,
  applyDshHome,
  copyTextWithFallback,
  fetchBridgeConfig,
  formatAboutCopyText,
  formatByteSize,
  inject,
  inspectDshHome,
  pickTargetDirectory,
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
    assert.equal(globalRow.value.version, 'v0.3.0')
    assert.equal(BRAND_RELEASE_VERSION, 'v0.3.0')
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

  it('client plugin mounts geometric SidebarBrandMark for sidebar/hero while restoring card-based About page (56px Hero, meta grid, highlights)', () => {
    assert.deepEqual(inject, ['slots', 'locale'])
    assert.deepEqual(Object.keys(BRAND_ABOUT_MESSAGES.zh).sort(), Object.keys(BRAND_ABOUT_MESSAGES.en).sort())
    assert.equal(t('zh', 'about.versionValue'), 'v0.3.0')
    assert.equal(t('en', 'about.versionValue'), 'v0.3.0')
    assert.equal(t('zh', 'about.feedbackLabel'), '问题反馈')
    assert.equal(t('en', 'about.feedbackLabel'), 'Feedback')
    assert.equal(t('zh', 'about.copyFeedbackPrefix'), '问题反馈')
    assert.equal(t('zh', 'about.copyButton'), '复制版本信息')
    assert.equal(t('en', 'about.copyButton'), 'Copy version info')
    // Must never contain legacy "反馈码" wording anywhere in locales
    assert.equal(JSON.stringify(BRAND_ABOUT_MESSAGES).includes('反馈码'), false)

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
        return { type, props: props ?? {}, children: children.flat() }
      },
      useState(init) {
        return [typeof init === 'function' ? init() : init, () => {}]
      },
      useEffect() {},
      useRef(init) {
        return { current: init }
      },
    }
    try {
      applyClient(ctx)
      const sidebarMarkEntry = registered.find((r) => r.spec.name === 'sidebar.brand.mark')
      const sidebarNameEntry = registered.find((r) => r.spec.name === 'sidebar.brand.name')
      const heroMarkEntry = registered.find((r) => r.spec.name === 'conversation.hero.brand.mark')
      assert.ok(sidebarMarkEntry)
      assert.ok(sidebarNameEntry)
      assert.ok(heroMarkEntry)
      assert.equal(sidebarMarkEntry.component, SidebarBrandMark, 'sidebar.brand.mark must use geometric SidebarBrandMark')
      assert.equal(heroMarkEntry.component, SidebarBrandMark, 'conversation.hero.brand.mark must use geometric SidebarBrandMark')

      // Verify geometric SidebarBrandMark uses --fg / --bg / --accent CSS variables cleanly at 18/22/32px
      for (const sz of [18, 22, 32]) {
        const geo = SidebarBrandMark({ size: sz })
        assert.equal(geo.type, 'svg')
        assert.equal(geo.props.width, sz)
        assert.equal(geo.props.height, sz)
        assert.equal(geo.props['data-brand-mark'], 'geometric')
        const flatGeo = JSON.stringify(geo)
        assert.ok(flatGeo.includes('var(--fg'))
        assert.ok(flatGeo.includes('var(--bg'))
        assert.ok(flatGeo.includes('var(--accent'))
      }

      const aboutEntry = registered.find((r) => r.spec.name === 'settings.section' && r.spec.id === ABOUT_SECTION_ID)
      assert.ok(aboutEntry)
      assert.equal(aboutEntry.spec.label(), '关于')
      assert.equal(dicts.length, 2)

      const aboutTree = aboutEntry.component()
      assert.equal(aboutTree.type, 'section')
      const hero = aboutTree.children.find((c) => c?.props?.className === 'dsh-sora-about__hero')
      assert.ok(hero, 'About page must render rounded .dsh-sora-about__hero card')
      const heroLeft = hero.children[0]
      assert.equal(heroLeft.children[0].type, BrandMark)
      assert.equal(heroLeft.children[0].props.size, 56)
      assert.equal(hero.children[1].props['data-about-copy'], 'true')
      assert.equal(JSON.stringify(hero).includes('dsh-sora-about__chip'), false, 'Hero must not stack legacy chip pills under title')

      // Responsive multi-column meta grid (5 base cards when feedback not set: version, upstream, shell, dataDir, license)
      const metaEl = aboutTree.children.find((c) => c?.props?.className === 'dsh-sora-about__meta')
      assert.ok(metaEl, 'About page must render .dsh-sora-about__meta grid')
      assert.equal(metaEl.children.length, 5)
      assert.equal(metaEl.children[0].props['data-copy-version'], 'true')

      // Independent v0.3.0 highlights card
      const highlightsEl = aboutTree.children.find((c) => c?.props?.['data-about-highlights'] === 'true')
      assert.ok(highlightsEl, 'About page must render .dsh-sora-about__card highlights section')
      assert.equal(highlightsEl.props.className, 'dsh-sora-about__card')
      const listEl = highlightsEl.children.find((c) => c?.type === 'ul')
      assert.ok(listEl)
      assert.equal(listEl.children.length, 6)
      assert.equal(JSON.stringify(aboutTree).includes('反馈码'), false)

      // BrandMark still renders brand.svgDataUri <img>
      const markEl = BrandMark({ size: 56 })
      assert.equal(markEl.type, 'img')
      assert.equal(markEl.props.width, 56)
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

  it('supports optional feedback field adjacent to version and one-click copy with clipboard fallback', async () => {
    assert.equal(resolveFeedback(undefined), '')
    assert.equal(resolveFeedback('   '), '')
    assert.equal(resolveFeedback('  support@example.org  '), 'support@example.org')
    assert.equal(resolveFeedback('\x00  help\n\tdesk\x7f  '), 'helpdesk')
    const overlong = 'a'.repeat(MAX_FEEDBACK_LENGTH + 25)
    assert.equal(resolveFeedback(overlong).length, MAX_FEEDBACK_LENGTH)

    // Verify exact copy formatting with & without feedback (uses "问题反馈", never "反馈码")
    assert.equal(
      formatAboutCopyText('Example Workspace', 'v0.3.0', 'FB-9001', 'zh'),
      'Example Workspace v0.3.0 · 问题反馈 FB-9001',
    )
    assert.equal(
      formatAboutCopyText('Example Workspace', 'v0.3.0', 'FB-9001', 'en'),
      'Example Workspace v0.3.0 · Feedback FB-9001',
    )
    assert.equal(
      formatAboutCopyText('Example Workspace', 'v0.3.0', '', 'zh'),
      'Example Workspace v0.3.0',
    )

    // Verify copyTextWithFallback primary navigator.clipboard path & execCommand fallback
    const copiedPrimary = []
    const okPrimary = await copyTextWithFallback('Example Workspace v0.3.0 · 问题反馈 FB-9001', {
      clipboard: {
        async writeText(txt) {
          copiedPrimary.push(txt)
        },
      },
      document: null,
    })
    assert.equal(okPrimary, true)
    assert.deepEqual(copiedPrimary, ['Example Workspace v0.3.0 · 问题反馈 FB-9001'])

    let createdTextarea = null
    let removed = false
    let execCalled = false
    const okFallback = await copyTextWithFallback('Fallback Copy Payload', {
      clipboard: {
        async writeText() {
          throw new Error('clipboard denied')
        },
      },
      document: {
        body: {
          appendChild(node) {
            createdTextarea = node
            return node
          },
          removeChild() {
            removed = true
          },
        },
        createElement() {
          return {
            value: '',
            style: {},
            setAttribute() {},
            focus() {},
            select() {},
            setSelectionRange() {},
            remove() {
              removed = true
            },
          }
        },
        execCommand(cmd) {
          execCalled = cmd === 'copy'
          return execCalled
        },
      },
    })
    assert.equal(okFallback, true)
    assert.equal(execCalled, true)
    assert.equal(createdTextarea.value, 'Fallback Copy Payload')
    assert.equal(removed, true)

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

    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null
      if (pred(node)) return node
      if (Array.isArray(node.children)) {
        for (const ch of node.children) {
          const found = findNode(ch, pred)
          if (found) return found
        }
      }
      return null
    }

    const prevBrand = globalThis.__DSH_SORA_BRAND__
    const prevNavigator = globalThis.navigator
    const stateSlots = []
    let stateIdx = 0
    const copiedByClick = []
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'zh-CN',
        clipboard: {
          async writeText(text) {
            copiedByClick.push(text)
          },
        },
      },
    })
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat() }
      },
      useState(init) {
        const idx = stateIdx++
        if (idx >= stateSlots.length) {
          stateSlots.push(typeof init === 'function' ? init() : init)
        }
        return [
          stateSlots[idx],
          (next) => {
            stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
          },
        ]
      },
      useEffect() {},
      useRef(init) {
        return { current: init }
      },
    }
    try {
      globalThis.__DSH_SORA_BRAND__ = {
        name: 'Example Workspace',
        version: 'v0.3.0',
        feedback: '  support@example.org  ',
      }
      assert.equal(readBrandRuntime().feedback, 'support@example.org')

      applyClient(makeCtx('zh'))
      const zhAbout = registered.find((r) => r.spec.name === 'settings.section' && r.spec.id === ABOUT_SECTION_ID)
      stateIdx = 0
      const zhTree = zhAbout.component()
      const heroEl = findNode(zhTree, (n) => n.props?.['data-about-hero'] === 'true')
      const metaEl = findNode(zhTree, (n) => n.props?.['data-about-meta'] === 'true')
      assert.ok(heroEl)
      assert.ok(metaEl)
      assert.equal(metaEl.children.length, 6, 'meta grid should include 6th 问题反馈 card when feedback is set')
      const versionCard = findNode(metaEl, (n) => n.props?.['data-copy-version'] === 'true')
      const feedbackCard = findNode(metaEl, (n) => n.props?.['data-about-feedback'] === 'true')
      const copyBtn = findNode(heroEl, (n) => n.props?.['data-about-copy'] === 'true')
      assert.ok(versionCard)
      assert.ok(feedbackCard)
      assert.ok(JSON.stringify(feedbackCard).includes('问题反馈'))
      assert.equal(JSON.stringify(feedbackCard).includes('反馈码'), false)
      assert.ok(copyBtn)
      assert.equal(copyBtn.props['data-copy-text'], 'Example Workspace v0.3.0 · 问题反馈 support@example.org')

      // Click one-click copy button and confirm state flips to "已复制"
      copyBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 10))
      assert.deepEqual(copiedByClick, ['Example Workspace v0.3.0 · 问题反馈 support@example.org'])
      stateIdx = 0
      const zhTreeCopied = zhAbout.component()
      const copiedBtn = findNode(zhTreeCopied, (n) => n.props?.['data-about-copy'] === 'true')
      assert.equal(copiedBtn.props['data-copied'], 'true')
      assert.equal(copiedBtn.children[0], '已复制')

      // When feedback is empty/blank, feedback card is hidden and copy text omits feedback prefix
      globalThis.__DSH_SORA_BRAND__ = { name: 'Example Workspace', version: 'v0.3.0', feedback: '   ' }
      assert.equal(readBrandRuntime().feedback, '')
      stateSlots.length = 0
      stateIdx = 0
      const noFeedbackTree = zhAbout.component()
      assert.equal(findNode(noFeedbackTree, (n) => n.props?.['data-about-feedback'] === 'true'), null)
      const noFbCopyBtn = findNode(noFeedbackTree, (n) => n.props?.['data-about-copy'] === 'true')
      assert.equal(noFbCopyBtn.props['data-copy-text'], 'Example Workspace v0.3.0')
    } finally {
      delete globalThis.__DSH_TEST_REACT__
      if (prevBrand === undefined) delete globalThis.__DSH_SORA_BRAND__
      else globalThis.__DSH_SORA_BRAND__ = prevBrand
      if (prevNavigator === undefined) delete globalThis.navigator
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator })
    }
  })

  it('registers Data Directory settings.general.item at order 80 and bridges inspect/apply cleanly', async () => {
    assert.equal(DATA_DIR_SETTING_ID, 'dsh-sora-data-dir')
    assert.equal(DATA_DIR_SETTING_ORDER, 80)
    assert.equal(formatByteSize(0), '0 B')
    assert.equal(formatByteSize(1536), '1.5 KB')
    assert.equal(formatByteSize(5 * 1024 * 1024), '5.0 MB')

    // 1. Bridge client tests (bridge-config, pick-directory, inspect, apply)
    const seenCalls = []
    const mockFetch = async (url, init) => {
      seenCalls.push({ url, method: init?.method, headers: init?.headers, body: init?.body })
      if (url === '/__dsh_sora/api/bridge-config') {
        return new Response(JSON.stringify({
          ok: true,
          csrfToken: 'csrf-123',
          dshHome: '/Users/demo/.dsh',
          dshHomeSource: 'default',
          defaultDshHome: '/Users/demo/.dsh',
          canChangeDshHome: true,
          capabilities: { pickDirectory: true, manageDshHome: true },
        }), { status: 200 })
      }
      if (url === '/__dsh_sora/api/pick-directory') {
        return new Response(JSON.stringify({ ok: true, canceled: false, path: '/data/new-dsh' }), { status: 200 })
      }
      if (url === '/__dsh_sora/api/dsh-home/inspect') {
        return new Response(JSON.stringify({
          ok: true,
          currentDir: '/Users/demo/.dsh',
          targetDir: '/data/new-dsh',
          canSwitch: true,
          canMigrate: true,
          targetExists: false,
          targetEmpty: true,
          targetEntryCount: 0,
          sourceFileCount: 12,
          sourceBytes: 4096,
          freeBytes: 1024 * 1024 * 1024,
          requiredBytes: 16 * 1024 * 1024 + 4915,
          hasEnoughSpace: true,
          writable: true,
        }), { status: 200 })
      }
      if (url === '/__dsh_sora/api/dsh-home/apply') {
        return new Response(JSON.stringify({ ok: true, accepted: true, targetDir: '/data/new-dsh', mode: 'migrate' }), { status: 202 })
      }
      return new Response('{}', { status: 404 })
    }

    const cfg = await fetchBridgeConfig(mockFetch)
    assert.equal(cfg.available, true)
    assert.equal(cfg.dshHome, '/Users/demo/.dsh')
    assert.equal(cfg.dshHomeSource, 'default')
    assert.equal(cfg.canChangeDshHome, true)
    assert.equal(cfg.manageDshHome, true)

    const picked = await pickTargetDirectory(cfg.csrfToken, 'Choose', mockFetch)
    assert.equal(picked.canceled, false)
    assert.equal(picked.path, '/data/new-dsh')

    const report = await inspectDshHome(cfg.csrfToken, picked.path, mockFetch)
    assert.equal(report.canMigrate, true)
    assert.equal(report.canSwitch, true)

    const applied = await applyDshHome(cfg.csrfToken, picked.path, 'migrate', mockFetch)
    assert.equal(applied.accepted, true)
    assert.equal(applied.mode, 'migrate')

    // Verify CSRF + Bridge headers were sent on inspect & apply
    const inspectCall = seenCalls.find((c) => c.url === '/__dsh_sora/api/dsh-home/inspect')
    assert.equal(inspectCall.headers['X-DSH-Sora-Bridge'], '1')
    assert.equal(inspectCall.headers['X-DSH-Sora-CSRF'], 'csrf-123')
    const applyCall = seenCalls.find((c) => c.url === '/__dsh_sora/api/dsh-home/apply')
    assert.equal(applyCall.headers['X-DSH-Sora-Bridge'], '1')
    assert.equal(applyCall.headers['X-DSH-Sora-CSRF'], 'csrf-123')

    // 2. Slot registration + component render with bridge state & copyable path
    const registered = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }) },
      slots: {
        inject(_slot, fn) {
          const out = fn()
          if (out && typeof out[Symbol.iterator] === 'function') {
            for (const _item of out) {}
          }
        },
        register(spec, component) {
          registered.push({ spec, component })
          return () => {}
        },
      },
    }

    const states = [cfg, false, false, report, 'migrate', true, false, null]
    let stateIdx = 0
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useState(init) {
        const idx = stateIdx++
        const val = idx < states.length ? states[idx] : (typeof init === 'function' ? init() : init)
        return [val, () => {}]
      },
      useEffect() {},
    }
    try {
      applyClient(ctx)
      const dataDirEntry = registered.find(
        (r) => r.spec.name === 'settings.general.item' && r.spec.id === DATA_DIR_SETTING_ID,
      )
      assert.ok(dataDirEntry)
      assert.equal(dataDirEntry.spec.order, 80)

      stateIdx = 0
      const tree = dataDirEntry.component()
      assert.equal(tree.props['data-dsh-home-setting'], 'true')
      const flat = JSON.stringify(tree)
      assert.ok(flat.includes('/Users/demo/.dsh'))
      assert.ok(flat.includes('"data-selectable":"true"'))
      assert.ok(flat.includes('data-dsh-home-overlay'))
      assert.ok(flat.includes('正在安全停止本地服务并迁移数据'))
    } finally {
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

it('surfaces failed directory transitions and tolerates restart disconnects', async () => {
  const { waitForDshHome } = await import('../src/client/dsh-home-bridge.ts')
  await assert.rejects(waitForDshHome('test', 'one', async url => {
    assert.match(url, /status\?opId=one$/)
    return Response.json({ status: 'failed', error: 'copy failed' })
  }), /copy failed/)
  await waitForDshHome('test', 'two', async () => { throw new Error('restart') })
})

it('keeps the restart lock on token rotation and unknown operation IDs', async () => {
  const { waitForDshHome } = await import('../src/client/dsh-home-bridge.ts')
  for (const status of [403, 404, 503]) {
    let requests = 0
    await waitForDshHome('old', 'op', async () => {
      requests++
      return Response.json({ error: 'unavailable' }, { status })
    })
    assert.equal(requests, 1)
  }
})

it('stops polling a running migration after one minute and aborts stalled fetches', async t => {
  const { waitForDshHome } = await import('../src/client/dsh-home-bridge.ts')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requests = 0
  const pending = waitForDshHome('test', 'op', async () => {
    requests++
    return Response.json({ status: 'running' })
  })
  for (let i = 0; i < 150; i++) {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(400)
  }
  await pending
  assert.equal(requests, 150)
  const stalled = waitForDshHome('test', 'op', (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  t.mock.timers.tick(60_000)
  await stalled
})

describe('@dsh-sora/dsh-brand: Settings › General Window Close Policy row & tray bridge', () => {
  it('registers Window Close Policy at settings.general.item order 70, renders desktop 3-way selector, and gracefully degrades in Web mode', async () => {
    const mod = await import('../src/client/index.ts')
    const {
      apply: applyClient,
      WINDOW_CLOSE_POLICY_SETTING_ID,
      WINDOW_CLOSE_POLICY_SETTING_ORDER,
      fetchTraySettings,
      updateTrayPolicy,
      syncTrayStatus,
    } = mod

    // 1. Pure Web mode (404 / unreachable) degrades with supported=false and zero errors
    const webState = await fetchTraySettings(async () => new Response('not found', { status: 404 }))
    assert.equal(webState.supported, false)
    assert.equal(webState.policy, 'auto')

    const netErrState = await fetchTraySettings(async () => { throw new Error('offline') })
    assert.equal(netErrState.supported, false)

    // 2. Desktop mode fetch + update + status sync with custom headers
    const calls = []
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body })
      if (url === '/__dsh_sora/api/tray-settings' && init?.method === 'GET') {
        return Response.json({
          ok: true,
          supported: true,
          policy: 'auto',
          status: { activeTasks: 1, pendingApprovals: 0, activeSchedules: 0, summary: '' },
        })
      }
      if (url === '/__dsh_sora/api/tray-settings' && init?.method === 'POST') {
        const parsed = JSON.parse(init.body)
        return Response.json({
          ok: true,
          supported: true,
          policy: parsed.policy,
          status: { activeTasks: 1, pendingApprovals: 0, activeSchedules: 0, summary: '' },
        })
      }
      if (url === '/__dsh_sora/api/tray-status' && init?.method === 'POST') {
        return Response.json({ ok: true, supported: true, policy: 'always', status: JSON.parse(init.body) })
      }
      return new Response('not found', { status: 404 })
    }

    const desktopState = await fetchTraySettings(mockFetch)
    assert.equal(desktopState.supported, true)
    assert.equal(desktopState.policy, 'auto')
    assert.equal(desktopState.status.activeTasks, 1)

    const updated = await updateTrayPolicy('csrf-tok-1', 'always', mockFetch)
    assert.equal(updated.policy, 'always')
    const postCall = calls.find((c) => c.url === '/__dsh_sora/api/tray-settings' && c.method === 'POST')
    assert.equal(postCall.headers['X-DSH-Sora-Bridge'], '1')
    assert.equal(postCall.headers['X-DSH-Sora-CSRF'], 'csrf-tok-1')

    const synced = await syncTrayStatus('csrf-tok-1', { activeTasks: 2, pendingApprovals: 1 }, mockFetch)
    assert.equal(synced, true)

    // 3. Slot registration and rendering in desktop vs pure Web mode
    const registered = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }) },
      slots: {
        inject(_slot, fn) {
          const out = fn()
          if (out && typeof out[Symbol.iterator] === 'function') {
            for (const _item of out) {}
          }
        },
        register(spec, component) {
          registered.push({ spec, component })
          return () => {}
        },
      },
    }

    let states = []
    let stateIdx = 0
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useState(init) {
        const idx = stateIdx++
        const val = idx < states.length ? states[idx] : (typeof init === 'function' ? init() : init)
        return [val, () => {}]
      },
      useEffect() {},
    }
    try {
      applyClient(ctx)
      const entry = registered.find(
        (r) => r.spec.name === 'settings.general.item' && r.spec.id === WINDOW_CLOSE_POLICY_SETTING_ID,
      )
      assert.ok(entry, 'must register window close policy row in settings.general.item')
      assert.equal(entry.spec.order, WINDOW_CLOSE_POLICY_SETTING_ORDER)

      // Pure Web mode -> friendly "仅桌面端生效" notice
      states = [true, false, '', 'auto', false, false, null]
      stateIdx = 0
      const webTree = entry.component()
      const webFlat = JSON.stringify(webTree)
      assert.ok(webFlat.includes('仅桌面端生效'))
      assert.ok(webFlat.includes('data-window-close-policy-desktop-only'))

      // Desktop mode -> 3 Chinese radio cards
      states = [true, true, 'csrf-tok-1', 'auto', false, false, null]
      stateIdx = 0
      const deskTree = entry.component()
      const deskFlat = JSON.stringify(deskTree)
      assert.ok(deskFlat.includes('智能常驻'))
      assert.ok(deskFlat.includes('始终最小化到系统托盘'))
      assert.ok(deskFlat.includes('直接退出'))
      assert.ok(deskFlat.includes('"data-policy-option":"auto"'))
      assert.ok(deskFlat.includes('"data-policy-option":"always"'))
      assert.ok(deskFlat.includes('"data-policy-option":"quit"'))
    } finally {
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('continuously syncs live running tasks, pending approvals, and active schedules to /__dsh_sora/api/tray-status and cleans up on dispose (Finding #6)', async () => {
    const mod = await import('../src/client/index.ts')
    const { apply: applyClient, computeTrayActivityStatus } = mod

    // Pure aggregator check
    const agg = computeTrayActivityStatus({
      sessionsSnapshot: { byId: { s1: { id: 's1', running: true }, s2: { id: 's2', running: false } } },
      sessionStatusSnapshot: new Map([
        ['s1', { running: true, pendingInteraction: null }],
        ['s2', { running: false, pendingInteraction: { kind: 'approval' } }],
      ]),
      schedulesSnapshot: [{ id: 'cron1', enabled: true }, { id: 'cron2', enabled: false }],
    })
    assert.deepEqual(agg, { activeTasks: 1, pendingApprovals: 1, activeSchedules: 1, summary: '' })

    // Reactive store mock
    function makeStore(initial) {
      let snap = initial
      const subs = new Set()
      return {
        getSnapshot: () => snap,
        subscribe: (fn) => {
          subs.add(fn)
          return () => subs.delete(fn)
        },
        set(next) {
          snap = next
          for (const fn of subs) fn()
        },
        listenerCount: () => subs.size,
      }
    }

    const sessionsStore = makeStore({ byId: {} })
    const statusStore = makeStore(new Map())
    const schedulesStore = makeStore([])

    const postedStatuses = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (url === '/__dsh_sora/api/bridge-config') {
        return Response.json({
          ok: true,
          csrfToken: 'csrf-live-99',
          dshHome: '/tmp/dsh',
          capabilities: { traySettings: true },
        })
      }
      if (url === '/__dsh_sora/api/tray-settings') {
        return Response.json({
          ok: true,
          supported: true,
          policy: 'auto',
          status: { activeTasks: 0, pendingApprovals: 0, activeSchedules: 0, summary: '' },
        })
      }
      if (url === '/__dsh_sora/api/tray-status' && init?.method === 'POST') {
        assert.equal(init.headers['X-DSH-Sora-Bridge'], '1')
        assert.equal(init.headers['X-DSH-Sora-CSRF'], 'csrf-live-99')
        postedStatuses.push(JSON.parse(init.body))
        return Response.json({ ok: true, supported: true, policy: 'auto', status: JSON.parse(init.body) })
      }
      return new Response('not found', { status: 404 })
    }

    const effects = []
    try {
      const ctx = {
        locale: { getSnapshot: () => ({ active: 'zh' }) },
        sessions: sessionsStore,
        sessionStatus: statusStore,
        schedules: schedulesStore,
        effect(fn) {
          const clean = fn()
          if (typeof clean === 'function') effects.push(clean)
        },
        slots: {
          inject(_slot, fn) {
            const out = fn()
            if (out && typeof out[Symbol.iterator] === 'function') {
              for (const _item of out) {}
            }
          },
          register() {
            return () => {}
          },
        },
      }

      applyClient(ctx)

      // 1. Wait for initial bootstrap sync
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(postedStatuses.length, 1)
      assert.deepEqual(postedStatuses[0], { activeTasks: 0, pendingApprovals: 0, activeSchedules: 0, summary: '' })
      assert.equal(statusStore.listenerCount(), 1)
      assert.equal(schedulesStore.listenerCount(), 1)

      // 2. Emit running task + pending approval + active schedule -> debounced sync fires
      statusStore.set(
        new Map([
          ['sess-1', { running: true, pendingInteraction: null }],
          ['sess-2', { running: false, pendingInteraction: { kind: 'approval' } }],
        ]),
      )
      schedulesStore.set([{ id: 'sch-1', enabled: true }])

      await new Promise((r) => setTimeout(r, 180))
      assert.equal(postedStatuses.length, 2)
      assert.deepEqual(postedStatuses[1], { activeTasks: 1, pendingApprovals: 1, activeSchedules: 1, summary: '' })

      // 3. Duplicate unchanged emission -> deduplicated (no extra POST)
      schedulesStore.set([{ id: 'sch-1', enabled: true }])
      await new Promise((r) => setTimeout(r, 180))
      assert.equal(postedStatuses.length, 2)

      // 4. Dispose plugin -> unsubscribes all listeners and suppresses future updates
      for (const clean of effects.reverse()) clean()
      assert.equal(statusStore.listenerCount(), 0)
      assert.equal(schedulesStore.listenerCount(), 0)

      statusStore.set(new Map([['sess-3', { running: true }]]))
      await new Promise((r) => setTimeout(r, 180))
      assert.equal(postedStatuses.length, 2)

      // 5. Pure Web mode degrades silently with zero tray-status POSTs
      const webStatusPosts = []
      globalThis.fetch = async (url) => {
        if (url === '/__dsh_sora/api/tray-status') webStatusPosts.push(url)
        return new Response('not found', { status: 404 })
      }
      const webEffects = []
      applyClient({
        ...ctx,
        effect(fn) {
          const clean = fn()
          if (typeof clean === 'function') webEffects.push(clean)
        },
      })
      await new Promise((r) => setTimeout(r, 40))
      statusStore.set(new Map([['sess-web', { running: true }]]))
      await new Promise((r) => setTimeout(r, 180))
      assert.equal(webStatusPosts.length, 0)
      for (const clean of webEffects.reverse()) clean()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('retries tray-status when POST fails with 503 without advancing dedup key until 2xx succeeds', async () => {
    const { createTrayStatusReporter } = await import('../src/client/tray-bridge.ts')

    let snap = new Map([['s1', { running: true }]])
    const listeners = new Set()
    const statusStore = {
      getSnapshot: () => snap,
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      emitSame() {
        for (const fn of listeners) fn()
      },
    }

    let postAttempt = 0
    const receivedBodies = []
    const mockFetch = async (url, init) => {
      if (url === '/__dsh_sora/api/bridge-config') {
        return Response.json({ ok: true, csrfToken: 'csrf-retry', dshHome: '/tmp/dsh', capabilities: { traySettings: true } })
      }
      if (url === '/__dsh_sora/api/tray-settings') {
        return Response.json({ ok: true, supported: true, policy: 'auto', status: { activeTasks: 0, pendingApprovals: 0, activeSchedules: 0, summary: '' } })
      }
      if (url === '/__dsh_sora/api/tray-status' && init?.method === 'POST') {
        postAttempt += 1
        receivedBodies.push(JSON.parse(init.body))
        // First attempt fails with 503; subsequent attempts succeed
        if (postAttempt === 1) {
          return new Response(JSON.stringify({ ok: false, error: 'temporary unavailable' }), { status: 503 })
        }
        return Response.json({ ok: true, supported: true, policy: 'auto', status: JSON.parse(init.body) })
      }
      return new Response('not found', { status: 404 })
    }

    const reporter = createTrayStatusReporter({ fetchImpl: mockFetch, debounceMs: 10, retryBaseMs: 0 })
    reporter.attachStore('sessionStatus', statusStore)
    await reporter.start()

    // First attempt failed (503) -> lastSentKey MUST NOT have been committed
    assert.equal(postAttempt, 1)
    assert.equal(receivedBodies[0].activeTasks, 1)

    // Re-emit identical activity counts -> MUST retry and send a 2nd POST
    statusStore.emitSame()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(postAttempt, 2)
    assert.equal(receivedBodies[1].activeTasks, 1)

    // Now that attempt #2 returned 200 OK, another identical emission MUST be deduplicated
    statusStore.emitSame()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(postAttempt, 2)

    reporter.dispose()
  })

  it('tracks real upstream remote.schedule.catalog() active schedules, refreshes on schedule/changed, and cleans up on dispose', async () => {
    const { apply: applyClient } = await import('../src/client/index.ts')

    let catalogCalls = 0
    let catalogRecords = [
      { id: 'sch-1', title: 'Morning Digest', status: 'active', scheduledAt: '2026-12-28T12:00:00Z', target: { kind: 'new' }, involvedSessionIds: [] },
      { id: 'sch-2', title: 'Paused Job', status: 'paused', scheduledAt: '2026-12-28T13:00:00Z', target: { kind: 'new' }, involvedSessionIds: [] },
      { id: 'sch-3', title: 'Ended Job', status: 'ended', scheduledAt: '2026-12-27T13:00:00Z', target: { kind: 'new' }, involvedSessionIds: [] },
    ]
    const remoteListeners = new Map()
    const resetListeners = new Set()

    const remoteSvc = {
      schedule: {
        async catalog() {
          catalogCalls += 1
          return { ok: true, value: [...catalogRecords] }
        },
      },
      $on(event, fn) {
        if (!remoteListeners.has(event)) remoteListeners.set(event, new Set())
        remoteListeners.get(event).add(fn)
        return () => remoteListeners.get(event)?.delete(fn)
      },
    }

    const posted = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (url === '/__dsh_sora/api/bridge-config') {
        return Response.json({ ok: true, csrfToken: 'csrf-sched', dshHome: '/tmp/dsh', capabilities: { traySettings: true } })
      }
      if (url === '/__dsh_sora/api/tray-settings') {
        return Response.json({ ok: true, supported: true, policy: 'auto', status: { activeTasks: 0, pendingApprovals: 0, activeSchedules: 0, summary: '' } })
      }
      if (url === '/__dsh_sora/api/tray-status' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        return Response.json({ ok: true, supported: true, policy: 'auto', status: body })
      }
      return new Response('not found', { status: 404 })
    }

    const effects = []
    try {
      applyClient({
        locale: { getSnapshot: () => ({ active: 'zh' }) },
        remote: remoteSvc,
        on(event, fn) {
          if (event === 'connection/reset') resetListeners.add(fn)
          return () => resetListeners.delete(fn)
        },
        effect(fn) {
          const off = fn()
          if (typeof off === 'function') effects.push(off)
        },
        slots: {
          inject(_slot, fn) {
            const out = fn()
            if (out && typeof out[Symbol.iterator] === 'function') {
              for (const _item of out) {}
            }
          },
          register() {
            return () => {}
          },
        },
      })

      // Initial catalog fetch counts ONLY `status === 'active'` (1 of 3)
      await new Promise((r) => setTimeout(r, 180))
      assert.ok(catalogCalls >= 1)
      assert.ok(posted.some((p) => p.activeSchedules === 1), `expected activeSchedules=1 in ${JSON.stringify(posted)}`)
      assert.equal(remoteListeners.get('schedule/changed')?.size, 1)
      assert.equal(resetListeners.size, 1)

      // Host emits `schedule/changed` after activating a 2nd schedule -> reports activeSchedules=2
      catalogRecords = [
        ...catalogRecords,
        { id: 'sch-4', title: 'Nightly Check', status: 'active', scheduledAt: '2026-12-28T23:00:00Z', target: { kind: 'new' }, involvedSessionIds: [] },
      ]
      for (const fn of remoteListeners.get('schedule/changed') ?? []) fn()
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(posted[posted.length - 1]?.activeSchedules, 2)

      // Dispose plugin -> unsubscribes schedule/changed & connection/reset and stops refreshing
      for (const off of effects.reverse()) off()
      assert.equal(remoteListeners.get('schedule/changed')?.size, 0)
      assert.equal(resetListeners.size, 0)

      const callsAfterDispose = catalogCalls
      const postsAfterDispose = posted.length
      for (const fn of remoteListeners.get('schedule/changed') ?? []) fn()
      await new Promise((r) => setTimeout(r, 180))
      assert.equal(catalogCalls, callsAfterDispose)
      assert.equal(posted.length, postsAfterDispose)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

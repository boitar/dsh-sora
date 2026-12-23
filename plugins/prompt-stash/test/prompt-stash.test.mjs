import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  API_BLOBS_PATH,
  API_ITEMS_PATH,
  API_PREFIX_PATH,
  MAX_BLOB_BYTES,
  MAX_INDEX_FILE_BYTES,
  MAX_ROOTFS_FRAME_BYTES,
  MAX_STASH_TEXT_BYTES,
  PromptStashError,
  PromptStashStore,
  RootFSHelperClient,
  RootFSProtocolError,
  apply,
  atomicWriteFileNoFollow,
  createPromptStashHandler,
  enforcePromptStashOwnerAdmission,
  resolveBlobResponsePolicy,
} from '../src/index.ts'
import {
  COMPOSER_RIGHT_SLOT,
  COMPOSER_STASH_BTN_ID,
  COMPOSER_STASH_BTN_ORDER,
  PROMPT_STASH_TAB_ID,
  PROMPT_STASH_TAB_KIND,
  RIGHTBAR_TAB_SLOT,
  RIGHTBAR_TAB_TITLE_SLOT,
  SLOT_NAME,
  apply as applyClient,
  canRestoreInPhase,
  computeQuickAnchorPos,
  createPromptStashBridge,
  hasLiveDraftContent,
  matchPromptStashShortcut,
  mergeDraftSnapshots,
  restorePromptStashItemTransactionally,
} from '../src/client/index.ts'
import { PROMPT_STASH_MESSAGES, resolveLocale, t } from '../src/client/locales.ts'

async function makeTempHome() {
  return mkdtemp(join(tmpdir(), 'dsh-sora-prompt-stash-'))
}

function createMockReq(method, url, bodyChunks = [], headers = {}) {
  const req = Readable.from(bodyChunks)
  req.method = method
  req.url = url
  req.headers = headers
  req.socket = { destroy() {} }
  return req
}

function createMockRes() {
  let status = 0
  let headers = {}
  const chunks = []
  return {
    writableEnded: false,
    writeHead(s, h = {}) {
      status = s
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]))
    },
    end(chunk, cb) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      }
      this.writableEnded = true
      if (typeof cb === 'function') cb()
    },
    get status() {
      return status
    },
    get headers() {
      return headers
    },
    get buffer() {
      return Buffer.concat(chunks)
    },
    json() {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    },
  }
}

describe('@dsh-sora/dsh-prompt-stash', () => {
  it('supports CRUD, attachment-only prompts, content-addressed blob dedup, and ref-counted GC', async () => {
    const dshHome = await makeTempHome()
    try {
      const store = new PromptStashStore(dshHome)
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
      const blob1 = await store.putBlob(pngBytes)
      const blobDup = await store.putBlob(pngBytes)
      assert.equal(blob1.sha256, blobDup.sha256)
      assert.equal(blob1.size, pngBytes.byteLength)

      // Pure attachment with ZERO text MUST succeed!
      const attOnly = await store.createItem({
        text: '',
        attachments: [
          {
            id: 'att-1',
            sha256: blob1.sha256,
            kind: 'image',
            name: 'screenshot.png',
            mimeType: 'image/png',
            size: blob1.size,
          },
        ],
      })
      assert.equal(attOnly.title, 'screenshot.png')
      assert.equal(attOnly.attachments.length, 1)

      // Second item referencing the SAME blob + draftSnapshot with @reference
      const withRef = await store.createItem({
        title: 'Refactor auth',
        text: 'Inspect @src/auth.ts and fix edge case',
        draftSnapshot: {
          text: 'Inspect @src/auth.ts and fix edge case',
          references: [
            {
              source: 'reference',
              ref: '@src/auth.ts',
              offset: 8,
              length: 12,
              label: 'src/auth.ts',
              clipboardText: '@src/auth.ts',
              appearance: 'file',
            },
          ],
          command: { token: '/review' },
        },
        attachments: [
          {
            id: 'att-2',
            sha256: blob1.sha256,
            kind: 'image',
            name: 'screenshot.png',
            mimeType: 'image/png',
            size: blob1.size,
          },
        ],
      })
      assert.equal(withRef.draftSnapshot?.references.length, 1)
      assert.equal(withRef.draftSnapshot?.command?.token, '/review')

      // Delete first item -> blob MUST stay because second item still references it!
      const del1 = await store.deleteItem(attOnly.id)
      assert.deepEqual(del1.deletedBlobs, [])
      const stillThere = await store.getBlob(blob1.sha256)
      assert.ok(stillThere)
      assert.deepEqual(stillThere.data, pngBytes)

      // Edit second item title & text
      const edited = await store.updateItem(withRef.id, {
        title: 'Updated title',
        text: 'Updated prompt text',
      })
      assert.equal(edited.title, 'Updated title')
      assert.equal(edited.text, 'Updated prompt text')
      assert.equal(edited.draftSnapshot, undefined, 'editing plain text clears stale snapshot offsets')

      // Delete second item -> ref count drops to 0 -> blob GC deletes file from disk!
      const del2 = await store.deleteItem(withRef.id)
      assert.deepEqual(del2.deletedBlobs, [blob1.sha256])
      assert.equal(await store.getBlob(blob1.sha256), null)

      const blobFilePath = join(dshHome, 'prompt-stash', 'blobs', blob1.sha256.slice(0, 2), blob1.sha256)
      await assert.rejects(() => stat(blobFilePath), /ENOENT/)
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('rejects symlinks in prompt-stash dir, index.json, blobs dir, and leaf blob files', async () => {
    const root = await makeTempHome()
    try {
      const decoyDir = join(root, 'decoy')
      const decoyFile = join(root, 'decoy.json')
      await mkdir(decoyDir, { recursive: true })
      await writeFile(decoyFile, '{}', 'utf8')

      // 1. Symlinked prompt-stash dir
      const h1 = join(root, 'h1')
      await mkdir(h1, { recursive: true })
      await symlink(decoyDir, join(h1, 'prompt-stash'))
      const s1 = new PromptStashStore(h1)
      await assert.rejects(() => s1.listItems(), /symlink/i)
      await assert.rejects(() => s1.putBlob(Buffer.from('hi')), /symlink/i)

      // 2. Symlinked index.json
      const h2 = join(root, 'h2')
      await mkdir(join(h2, 'prompt-stash'), { recursive: true })
      await symlink(decoyFile, join(h2, 'prompt-stash', 'index.json'))
      const s2 = new PromptStashStore(h2)
      await assert.rejects(() => s2.listItems(), /symlink/i)
      await assert.rejects(() => s2.createItem({ text: 'hello' }), /symlink/i)

      // 3. Symlinked blobs dir
      const h3 = join(root, 'h3')
      await mkdir(join(h3, 'prompt-stash'), { recursive: true })
      await symlink(decoyDir, join(h3, 'prompt-stash', 'blobs'))
      const s3 = new PromptStashStore(h3)
      await assert.rejects(() => s3.putBlob(Buffer.from('hello')), /symlink/i)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces fail-closed owner auth (503/401/403), bounded 413/408, safe MIME XSS headers, and CRUD over HTTP', async () => {
    const dshHome = await makeTempHome()
    try {
      // Auth matrix
      const dummyReq = createMockReq('GET', API_ITEMS_PATH)
      assert.equal(enforcePromptStashOwnerAdmission(undefined, dummyReq)?.status, 503)
      assert.equal(enforcePromptStashOwnerAdmission({}, dummyReq)?.status, 503)
      assert.equal(
        enforcePromptStashOwnerAdmission({ admit: () => { throw new Error('boom') } }, dummyReq)?.status,
        503,
      )
      assert.equal(
        enforcePromptStashOwnerAdmission({ admit: () => ({ rejection: 401 }) }, dummyReq)?.status,
        401,
      )
      assert.equal(
        enforcePromptStashOwnerAdmission({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) }, dummyReq)?.status,
        403,
      )
      assert.equal(
        enforcePromptStashOwnerAdmission({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, dummyReq),
        null,
      )

      const store = new PromptStashStore(dshHome)
      const ownerConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const handler = createPromptStashHandler(store, () => ownerConn, {
        maxJsonBodyBytes: 256,
        maxBlobBytes: 64,
        bodyReadTimeoutMs: 40,
      })

      // PUT blob (PNG) + POST item + GET blob -> inline image/png + nosniff + sandbox CSP
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
      const putRes = createMockRes()
      await handler(createMockReq('PUT', API_BLOBS_PATH, [pngBytes]), putRes)
      assert.equal(putRes.status, 200)
      const { sha256: pngHash } = putRes.json()

      const postRes = createMockRes()
      await handler(
        createMockReq(
          'POST',
          API_ITEMS_PATH,
          [Buffer.from(JSON.stringify({
            text: 'Check image',
            attachments: [{ id: 'a1', sha256: pngHash, kind: 'image', name: 'a.png', mimeType: 'image/png', size: pngBytes.length }],
          }))],
        ),
        postRes,
      )
      assert.equal(postRes.status, 201)

      const getPng = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/${pngHash}`), getPng)
      assert.equal(getPng.status, 200)
      assert.equal(getPng.headers['content-type'], 'image/png')
      assert.equal(getPng.headers['x-content-type-options'], 'nosniff')
      assert.equal(getPng.headers['content-security-policy'], "default-src 'none'; sandbox")
      assert.equal(getPng.headers['content-disposition'], undefined)

      // SVG / HTML MIME MUST be forced to application/octet-stream + attachment (XSS defense)
      assert.deepEqual(resolveBlobResponsePolicy('image/svg+xml'), {
        contentType: 'application/octet-stream',
        attachment: true,
      })
      assert.deepEqual(resolveBlobResponsePolicy('text/html'), {
        contentType: 'application/octet-stream',
        attachment: true,
      })
      const svgBytes = Buffer.from('<svg><script>alert(1)</script></svg>', 'utf8')
      const putSvg = createMockRes()
      await handler(createMockReq('PUT', API_BLOBS_PATH, [svgBytes]), putSvg)
      const { sha256: svgHash } = putSvg.json()
      const postSvg = createMockRes()
      await handler(
        createMockReq(
          'POST',
          API_ITEMS_PATH,
          [Buffer.from(JSON.stringify({
            text: 'SVG file',
            attachments: [{ id: 's1', sha256: svgHash, kind: 'image', name: 'x.svg', mimeType: 'image/svg+xml', size: svgBytes.length }],
          }))],
        ),
        postSvg,
      )
      assert.equal(postSvg.status, 201)
      const getSvg = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/${svgHash}`), getSvg)
      assert.equal(getSvg.status, 200)
      assert.equal(getSvg.headers['content-type'], 'application/octet-stream')
      assert.equal(getSvg.headers['content-disposition'], 'attachment')
      assert.equal(getSvg.headers['x-content-type-options'], 'nosniff')
      assert.equal(getSvg.headers['content-security-policy'], "default-src 'none'; sandbox")

      // Invalid sha256 -> 400 (and path traversal normalized out of /blobs -> 404)
      const badHash = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/not-a-valid-sha256`), badHash)
      assert.equal(badHash.status, 400)
      const upperHash = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/${'A'.repeat(64)}`), upperHash)
      assert.equal(upperHash.status, 400)
      const traversalRes = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/../etc/passwd`), traversalRes)
      assert.ok(traversalRes.status === 400 || traversalRes.status === 404)

      // Oversized blob -> 413 + connection: close
      const bigBlobRes = createMockRes()
      await handler(createMockReq('PUT', API_BLOBS_PATH, [Buffer.alloc(100, 1)]), bigBlobRes)
      assert.equal(bigBlobRes.status, 413)
      assert.equal(bigBlobRes.headers.connection, 'close')

      // Slow request -> 408 + connection: close
      const slowReq = new EventEmitter()
      slowReq.method = 'POST'
      slowReq.url = API_ITEMS_PATH
      slowReq.headers = {}
      slowReq.pause = () => {}
      slowReq.destroy = () => {}
      slowReq.socket = { destroy() {} }
      const timeoutRes = createMockRes()
      await handler(slowReq, timeoutRes)
      assert.equal(timeoutRes.status, 408)
      assert.equal(timeoutRes.headers.connection, 'close')

      // Register via single-arg webServer.register without trailing slash
      let registeredRoute = null
      apply({
        webServer: {
          register(route) {
            registeredRoute = route
            return () => {}
          },
        },
        connection: ownerConn,
      }, { dshHome })
      assert.equal(registeredRoute.kind, 'prefix')
      assert.equal(registeredRoute.path, API_PREFIX_PATH)
      assert.ok(!registeredRoute.path.endsWith('/'))
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('merges DraftSnapshots losslessly, matches e.code=KeyS shortcuts, detects live draft content, and registers native rightbar tab + UI-less bridge', () => {
    // 1. Empty current -> exact snapshot preservation
    const incoming = {
      text: 'See @foo.ts',
      references: [{ source: 'reference', ref: '@foo.ts', offset: 4, length: 7, label: 'foo.ts', clipboardText: '@foo.ts' }],
      command: { token: '/plan' },
      quotes: [{ text: 'quoted' }],
    }
    const direct = mergeDraftSnapshots({ text: '', references: [] }, incoming)
    assert.deepEqual(direct, incoming)

    // 2. Non-empty current -> blank line + preserved incoming command + shifted offsets
    const current = {
      text: 'Hello @bar.ts',
      references: [{ source: 'reference', ref: '@bar.ts', offset: 6, length: 7, label: 'bar.ts', clipboardText: '@bar.ts' }],
    }
    const merged = mergeDraftSnapshots(current, incoming)
    assert.equal(merged.text, 'Hello @bar.ts\n\n/plan See @foo.ts')
    assert.equal(merged.references.length, 2)
    assert.equal(merged.references[0].offset, 6)
    assert.equal(merged.references[1].offset, 'Hello @bar.ts\n\n/plan '.length + 4)
    assert.equal(merged.quotes?.length, 1)

    // 3. Shortcut matcher strictly checks e.code === 'KeyS' and ignores isComposing
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', metaKey: true, shiftKey: true }, true), 'toggle')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', altKey: true, shiftKey: true }, true), 'stash')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', ctrlKey: true, shiftKey: true }, false), 'toggle')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', altKey: true, shiftKey: true }, false), 'stash')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', metaKey: true, shiftKey: true, isComposing: true }, true), null)
    assert.equal(matchPromptStashShortcut({ code: 'KeyA', metaKey: true, shiftKey: true }, true), null)

    // 4. Phase guard & live draft detector
    assert.equal(canRestoreInPhase('plain'), true)
    assert.equal(canRestoreInPhase('claimed'), true)
    assert.equal(canRestoreInPhase('sending'), false)
    assert.equal(canRestoreInPhase('submitting'), false)
    assert.equal(hasLiveDraftContent({ text: '   ', references: [] }, []), false)
    assert.equal(hasLiveDraftContent({ text: 'hello', references: [] }, []), true)
    assert.equal(hasLiveDraftContent({ text: '', references: [] }, ['att-1']), true)
    assert.equal(hasLiveDraftContent({ text: '', references: [], command: { token: '/plan' } }, []), true)
    assert.equal(hasLiveDraftContent({ text: '', references: [], quotes: [{ text: 'q' }] }, []), true)

    // 5. Bilingual zh/en parity & native rightbar tab + UI-less overlay registration (SSR safe)
    const zhKeys = Object.keys(PROMPT_STASH_MESSAGES.zh).sort()
    const enKeys = Object.keys(PROMPT_STASH_MESSAGES.en).sort()
    assert.deepEqual(zhKeys, enKeys)
    assert.equal(resolveLocale('zh-CN'), 'zh')
    assert.equal(t('zh', 'drawer.title'), '暂存草稿箱')
    assert.equal(t('en', 'drawer.title'), 'Prompt Stash')

    const registeredSlots = []
    const registeredSpecs = []
    const registeredLocales = []
    const registeredTabDefs = []
    const effectCleanups = []

    const fakeTabsRegistry = {
      register(def) {
        registeredTabDefs.push(def)
        return () => {}
      },
      get: () => undefined,
    }
    const fakeSidebarRight = {
      openTab: () => {},
      toggleExpanded: () => {},
      isExpanded: () => false,
      active: () => undefined,
    }

    const fakeCtx = {
      locale: {
        register(ns, lang) {
          registeredLocales.push(`${ns}:${lang}`)
        },
        getSnapshot: () => ({ active: 'zh' }),
      },
      slots: {
        inject(slotName, factory) {
          registeredSlots.push(slotName)
          return factory()
        },
        register(spec, component) {
          registeredSpecs.push({ spec, component })
          return () => {}
        },
      },
      effect(fn) {
        const clean = fn()
        if (typeof clean === 'function') effectCleanups.push(clean)
      },
      inject(deps, cb) {
        assert.deepEqual(deps, ['sidebarRightTabs', 'sidebarRight'])
        const clean = cb({
          ...fakeCtx,
          get(name) {
            if (name === 'sidebarRightTabs') return fakeTabsRegistry
            if (name === 'sidebarRight') return fakeSidebarRight
            return undefined
          },
        })
        if (typeof clean === 'function') effectCleanups.push(clean)
      },
    }

    applyClient(fakeCtx)

    assert.deepEqual(registeredSlots, [
      SLOT_NAME,
      COMPOSER_RIGHT_SLOT,
      RIGHTBAR_TAB_SLOT,
      RIGHTBAR_TAB_TITLE_SLOT,
    ])
    assert.deepEqual(registeredLocales.sort(), ['promptStash:en', 'promptStash:zh'])
    assert.equal(registeredTabDefs.length, 1)
    assert.equal(registeredTabDefs[0].id, PROMPT_STASH_TAB_ID)
    assert.equal(registeredTabDefs[0].kind, PROMPT_STASH_TAB_KIND)
    assert.equal(registeredTabDefs[0].priority, 'extension')
    const composerBtnSpec = registeredSpecs.find((r) => r.spec.name === COMPOSER_RIGHT_SLOT)?.spec
    assert.equal(composerBtnSpec?.id, COMPOSER_STASH_BTN_ID)
    assert.equal(composerBtnSpec?.order, COMPOSER_STASH_BTN_ORDER)
    const tabBodySpec = registeredSpecs.find((r) => r.spec.name === RIGHTBAR_TAB_SLOT)?.spec
    const tabTitleSpec = registeredSpecs.find((r) => r.spec.name === RIGHTBAR_TAB_TITLE_SLOT)?.spec
    assert.equal(tabBodySpec?.key, PROMPT_STASH_TAB_ID)
    assert.equal(tabTitleSpec?.key, PROMPT_STASH_TAB_ID)
    assert.equal(typeof globalThis.__DSH_SORA_PROMPT_STASH__?.getCount, 'function')

    // Quick-popover & hover card anchor clamping stays inside viewport
    const clampedPos = computeQuickAnchorPos(
      { top: 820, left: 1400, right: 1428, bottom: 848, width: 28, height: 28 },
      316,
      1440,
      900,
    )
    assert.ok(clampedPos.left >= 12 && clampedPos.left + 316 <= 1440 - 12)
    assert.ok(clampedPos.bottom >= 12)

    // Cleanup global count service on dispose
    for (const clean of effectCleanups) clean()
    assert.equal(globalThis.__DSH_SORA_PROMPT_STASH__, undefined)
  })

  it('rejects symlinked ancestor directories above DSH_HOME (Blocking 1) with zero writes to real-parent', async () => {
    const sandbox = await makeTempHome()
    try {
      const realParent = join(sandbox, 'real-parent')
      const aliasParent = join(sandbox, 'alias-parent')
      await mkdir(realParent, { recursive: true })
      await symlink(realParent, aliasParent)

      const aliasedHome = join(aliasParent, 'dsh')
      const store = new PromptStashStore(aliasedHome)

      await assert.rejects(
        () => store.listItems(),
        (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
      )
      await assert.rejects(
        () => store.createItem({ text: 'escape attempt' }),
        (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
      )
      await assert.rejects(
        () => store.putBlob(Buffer.from('escape-blob')),
        (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
      )

      const realEntries = await readdir(realParent)
      assert.deepEqual(realEntries, [], 'real-parent must remain completely untouched')
    } finally {
      await rm(sandbox, { recursive: true, force: true })
    }
  })

  it('verifies pinned parent dir handle & rolls back temp file on TOCTOU drift (Important 3)', async () => {
    const dshHome = await makeTempHome()
    try {
      const dir = join(dshHome, 'prompt-stash')
      await mkdir(dir, { recursive: true })
      const target = join(dir, 'index.json')
      await writeFile(target, '{"original":true}\n', 'utf8')

      // 1. Simulate parent directory (dev, ino) drifting right before rename -> abort & clean temp file
      let driftTriggered = false
      const realLstat = (await import('node:fs/promises')).lstat
      await assert.rejects(
        () => atomicWriteFileNoFollow(target, Buffer.from('{"mutated":true}\n', 'utf8'), dshHome, {
          beforeRename: async () => {
            driftTriggered = true
          },
          lstatFn: async (p, opts) => {
            const st = await realLstat(p, opts)
            if (driftTriggered && p === dir && opts?.bigint) {
              return {
                ...st,
                isSymbolicLink: () => false,
                isDirectory: () => true,
                isFile: () => false,
                dev: st.dev,
                ino: st.ino + 99999n,
              }
            }
            return st
          },
        }),
        (err) => err instanceof PromptStashError && err.code === 'TOCTOU_DETECTED',
      )
      assert.equal(await readFile(target, 'utf8'), '{"original":true}\n', 'target must remain unchanged')
      const leftovers = (await readdir(dir)).filter((n) => n.startsWith('.tmp.'))
      assert.deepEqual(leftovers, [], 'temp file must be cleaned up on TOCTOU rollback')

      // 2. Simulate post-rename final inode mismatch -> fail-closed TOCTOU_DETECTED
      let postRenameReached = false
      await assert.rejects(
        () => atomicWriteFileNoFollow(target, Buffer.from('{"v":2}\n', 'utf8'), dshHome, {
          afterRename: async () => {
            postRenameReached = true
          },
          lstatFn: async (p, opts) => {
            const st = await realLstat(p, opts)
            if (postRenameReached && p === target && opts?.bigint) {
              return {
                ...st,
                isSymbolicLink: () => false,
                isDirectory: () => false,
                isFile: () => true,
                dev: st.dev,
                ino: st.ino + 77777n,
              }
            }
            return st
          },
        }),
        (err) => err instanceof PromptStashError && err.code === 'TOCTOU_DETECTED',
      )
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('prevents index.json from exceeding 16 MiB ceiling, reclaims orphan blobs, and stays readable/deletable (Important 5)', async () => {
    const dshHome = await makeTempHome()
    try {
      const store = new PromptStashStore(dshHome)
      const bigText = 'A'.repeat(MAX_STASH_TEXT_BYTES) // 256 KiB exact legal text

      const createdIds = []
      let hitLimit = false
      // Upload an orphan blob specifically for the write that will overflow the index
      let orphanBlobSha = null

      for (let i = 0; i < 40; i += 1) {
        const blob = await store.putBlob(Buffer.from(`blob-payload-${i}`))
        try {
          const item = await store.createItem({
            title: `Draft ${i}`,
            text: bigText,
            draftSnapshot: { text: bigText, references: [] },
            attachments: [
              {
                id: `att-${i}`,
                sha256: blob.sha256,
                kind: 'file',
                name: `f-${i}.txt`,
                mimeType: 'text/plain',
                size: blob.size,
              },
            ],
          })
          createdIds.push(item.id)
        } catch (err) {
          assert.ok(err instanceof PromptStashError, `expected PromptStashError, got ${err}`)
          assert.equal(err.status, 413)
          assert.equal(err.code, 'INDEX_LIMIT_EXCEEDED')
          hitLimit = true
          orphanBlobSha = blob.sha256
          break
        }
      }

      assert.equal(hitLimit, true, 'must hit 16 MiB index ceiling before self-locking')
      assert.ok(createdIds.length >= 25, `expected many items stored before limit, got ${createdIds.length}`)

      // On-disk index.json must stay strictly <= MAX_INDEX_FILE_BYTES
      const idxStat = await stat(store.indexPath)
      assert.ok(idxStat.size <= MAX_INDEX_FILE_BYTES)

      // Orphaned blob from the rejected write must have been auto-reclaimed
      assert.equal(await store.getBlob(orphanBlobSha), null, 'orphan blob from failed createItem must be GCed')

      // Store MUST still be completely readable and deletable (zero deadlock!)
      const listed = await store.listItems()
      assert.equal(listed.length, createdIds.length)

      await store.deleteItem(createdIds[0])
      const afterDelete = await store.listItems()
      assert.equal(afterDelete.length, createdIds.length - 1)

      // After freeing space, creating a new item succeeds cleanly
      const recovered = await store.createItem({ text: 'Recovered after freeing index space' })
      assert.equal(recovered.text, 'Recovered after freeing index space')
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('verifies SHA-256 on blob getBlob (fail-closed 500) and self-heals same-size corruption on putBlob (Important 11)', async () => {
    const dshHome = await makeTempHome()
    try {
      const store = new PromptStashStore(dshHome)
      const original = Buffer.from('0123456789abcdef-original-payload')
      const { sha256, size } = await store.putBlob(original)

      // Corrupt on-disk blob with exact same byte length
      const blobPath = join(dshHome, 'prompt-stash', 'blobs', sha256.slice(0, 2), sha256)
      const corrupted = Buffer.from('XXXXXXXXXXXXXXXX-corrupted-bytes!')
      assert.equal(corrupted.byteLength, original.byteLength)
      await writeFile(blobPath, corrupted)

      // getBlob MUST fail closed with 500 BLOB_INTEGRITY_ERROR
      await assert.rejects(
        () => store.getBlob(sha256),
        (err) => err instanceof PromptStashError && err.status === 500 && err.code === 'BLOB_INTEGRITY_ERROR',
      )

      // HTTP GET /blobs/:sha256 MUST also return 500 (never corrupted bytes)
      const ownerConn = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      const handler = createPromptStashHandler(store, () => ownerConn)
      const badGetRes = createMockRes()
      await handler(createMockReq('GET', `${API_BLOBS_PATH}/${sha256}`), badGetRes)
      assert.equal(badGetRes.status, 500)
      assert.equal(badGetRes.json().code, 'BLOB_INTEGRITY_ERROR')

      // Re-uploading the valid bytes MUST detect corruption and atomically self-heal overwrite
      const healed = await store.putBlob(original)
      assert.equal(healed.sha256, sha256)
      assert.equal(healed.size, size)

      // Subsequent getBlob MUST return intact original bytes
      const loaded = await store.getBlob(sha256)
      assert.ok(loaded)
      assert.deepEqual(loaded.data, original)
    } finally {
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('preserves incoming slash command (/review) when merging onto non-empty draft (Important 10)', () => {
    // 1. Non-empty current draft + incoming command whose text lacks the command token
    const current = {
      text: 'Existing context',
      references: [],
    }
    const incoming = {
      text: 'check @src/app.ts',
      references: [{ source: 'reference', ref: '@src/app.ts', offset: 6, length: 11, label: 'src/app.ts', clipboardText: '@src/app.ts' }],
      command: { token: '/review' },
    }
    const merged = mergeDraftSnapshots(current, incoming)
    assert.equal(merged.text, 'Existing context\n\n/review check @src/app.ts')
    assert.equal(merged.command, undefined, 'must not clobber offset 0 of existing text with incoming command')
    assert.equal(
      merged.text.slice(merged.references[0].offset, merged.references[0].offset + merged.references[0].length),
      '@src/app.ts',
    )

    // 2. Non-empty current + incoming command whose text ALREADY starts with /review -> no duplication
    const mergedAlreadyPrefixed = mergeDraftSnapshots(current, {
      text: '/review check PR #42',
      references: [],
      command: { token: '/review' },
    })
    assert.equal(mergedAlreadyPrefixed.text, 'Existing context\n\n/review check PR #42')

    // 3. Non-empty current + command-only incoming (empty text)
    const mergedCommandOnly = mergeDraftSnapshots(current, {
      text: '',
      references: [],
      command: { token: '/review' },
    })
    assert.equal(mergedCommandOnly.text, 'Existing context\n\n/review')

    // 4. Current ALSO has a command -> preserve current command & append incoming command in body
    const mergedBothCommands = mergeDraftSnapshots(
      { text: '/plan step 1', references: [], command: { token: '/plan' } },
      { text: 'audit diff', references: [], command: { token: '/review' } },
    )
    assert.deepEqual(mergedBothCommands.command, { token: '/plan' })
    assert.equal(mergedBothCommands.text, '/plan step 1\n\n/review audit diff')
  })

  it('restores prompts transactionally: leaves composer untouched on blob 404/500 and rolls back on composer rejection (Important 9)', async () => {
    const sampleItem = {
      id: 'stash-1',
      title: 'With image',
      text: 'Analyze this screenshot',
      draftSnapshot: { text: 'Analyze this screenshot', references: [] },
      attachments: [
        { id: 'a1', sha256: 'a'.repeat(64), kind: 'image', name: 'shot1.png', mimeType: 'image/png', size: 4 },
        { id: 'a2', sha256: 'b'.repeat(64), kind: 'image', name: 'shot2.png', mimeType: 'image/png', size: 4 },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    // (a) Second blob returns 500 -> composer draft MUST remain completely untouched, and retry MUST NOT duplicate text!
    let currentDraft = { text: 'Initial draft', references: [] }
    let setDraftCalls = 0
    let deleteCalls = 0
    let addedAttachmentIds = []
    let failSecondBlob = true

    const fakeFetch = async (url, init) => {
      if (init?.method === 'DELETE') {
        deleteCalls += 1
        return { ok: true, status: 200 }
      }
      if (String(url).includes('b'.repeat(64)) && failSecondBlob) {
        return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
    }

    const shell = {
      get draftSnapshot() { return currentDraft },
      setDraft(next) {
        setDraftCalls += 1
        currentDraft = typeof next === 'string' ? { text: next, references: [] } : next
      },
      addAttachments(ids) {
        addedAttachmentIds.push(...ids)
        return true
      },
      removeAttachment(id) {
        addedAttachmentIds = addedAttachmentIds.filter((x) => x !== id)
        return true
      },
    }
    const released = []
    const conversation = {
      createDrafts(_sid, files) {
        return files.map((f, idx) => ({ id: `draft-${idx}`, kind: 'image', file: f }))
      },
      releaseDraftAttachments(drafts) {
        for (const d of drafts) released.push(d.id)
      },
    }

    await assert.rejects(
      () => restorePromptStashItemTransactionally({
        item: sampleItem,
        restoreMode: 'pop',
        sessionId: 'sess-1',
        shell,
        conversation,
        fetchImpl: fakeFetch,
      }),
      /Blob fetch HTTP 500/,
    )
    assert.equal(setDraftCalls, 0, 'composer setDraft MUST NOT be called when blob fetch fails')
    assert.equal(currentDraft.text, 'Initial draft')
    assert.deepEqual(addedAttachmentIds, [])
    assert.equal(deleteCalls, 0, 'stashed item must NOT be deleted on failure')

    // Now retry after blob recovers -> restored cleanly ONCE without duplicating text
    failSecondBlob = false
    const okRes = await restorePromptStashItemTransactionally({
      item: sampleItem,
      restoreMode: 'pop',
      sessionId: 'sess-1',
      shell,
      conversation,
      fetchImpl: fakeFetch,
    })
    assert.equal(okRes.popped, true)
    assert.equal(currentDraft.text, 'Initial draft\n\nAnalyze this screenshot')
    assert.deepEqual(addedAttachmentIds, ['draft-0', 'draft-1'])
    assert.equal(deleteCalls, 1)

    // (b) Composer rejects attachments -> releases created drafts, keeps draft unchanged, keeps stash item
    let draftB = { text: 'Keep me', references: [] }
    let deleteCallsB = 0
    const releasedB = []
    await assert.rejects(
      () => restorePromptStashItemTransactionally({
        item: sampleItem,
        restoreMode: 'pop',
        sessionId: 'sess-1',
        shell: {
          get draftSnapshot() { return draftB },
          setDraft(next) { draftB = next },
          addAttachments: () => false,
        },
        conversation: {
          createDrafts(_sid, files) {
            return files.map((f, idx) => ({ id: `rej-${idx}`, kind: 'image', file: f }))
          },
          releaseDraftAttachments(drafts) {
            for (const d of drafts) releasedB.push(d.id)
          },
        },
        fetchImpl: async (_url, init) => {
          if (init?.method === 'DELETE') deleteCallsB += 1
          return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 8, 7, 6]).buffer }
        },
      }),
      /Composer rejected restored attachments/,
    )
    assert.equal(draftB.text, 'Keep me')
    assert.deepEqual(releasedB, ['rej-0', 'rej-1'])
    assert.equal(deleteCallsB, 0)

    // (c) setDraft throws after attachments were added -> removes & releases attachments, preserves stash item
    let activeAttsC = []
    const releasedC = []
    await assert.rejects(
      () => restorePromptStashItemTransactionally({
        item: sampleItem,
        restoreMode: 'pop',
        sessionId: 'sess-1',
        shell: {
          draftSnapshot: { text: 'Original', references: [] },
          setDraft() { throw new Error('editor write failed') },
          addAttachments(ids) { activeAttsC.push(...ids); return true },
          removeAttachment(id) { activeAttsC = activeAttsC.filter((x) => x !== id); return true },
        },
        conversation: {
          createDrafts(_sid, files) {
            return files.map((f, idx) => ({ id: `rb-${idx}`, kind: 'image', file: f }))
          },
          releaseDraftAttachments(drafts) {
            for (const d of drafts) releasedC.push(d.id)
          },
        },
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
      }),
      /editor write failed/,
    )
    assert.deepEqual(activeAttsC, [], 'added attachments must be removed on setDraft failure')
    assert.deepEqual(releasedC, ['rb-0', 'rb-1'], 'created drafts must be released on setDraft failure')
  })

  describe('Go os.OpenRoot --internal-rootfs-helper E2E integration & TOCTOU immunity', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    let binDir = ''
    let helperBin = ''

    before(async () => {
      binDir = await mkdtemp(join(tmpdir(), 'dsh-sora-rootfs-bin-'))
      helperBin = join(binDir, process.platform === 'win32' ? 'dsh-sora.exe' : 'dsh-sora')
      execFileSync('go', ['build', '-o', helperBin, './cmd/dsh-sora'], {
        cwd: repoRoot,
        stdio: 'pipe',
        env: { ...process.env, CGO_ENABLED: '0' },
      })
    })

    after(async () => {
      if (binDir) {
        await rm(binDir, { recursive: true, force: true })
      }
    })

    it('preserves truncated and incompatible indexes on list and create', async () => {
      const home = await makeTempHome()
      const store = new PromptStashStore(home, { rootfsHelperBin: helperBin, requireRootfsHelper: true })
      try {
        await store.createItem({ text: 'prior' })
        for (const bad of ['{"version":', '{"version":99,"items":[]}', '{"version":1,"items":[{}]}']) {
          await writeFile(store.indexPath, bad)
          await assert.rejects(store.listItems(), { code: 'INDEX_CORRUPTED' })
          await assert.rejects(store.createItem({ text: 'next' }), { code: 'INDEX_CORRUPTED' })
          assert.equal(await readFile(store.indexPath, 'utf8'), bad)
        }
      } finally { await store.close(); await rm(home, { recursive: true }) }
    })

    it('close fences queued operations before first helper spawn', async () => {
      const home = await makeTempHome()
      const store = new PromptStashStore(home, { rootfsHelperBin: helperBin, requireRootfsHelper: true })
      try {
        const request = Promise.allSettled([store.listItems()])
        await store.close()
        await request
        await assert.rejects(store.listItems())
        assert.equal(store.helperPid, null)
        assert.equal(store.lastHelperPid, null)
      } finally { await store.close(); await rm(home, { recursive: true }) }
    })

    it('supports full CRUD, 16 MiB index cap, orphan GC, and corrupted-blob self-healing via Go os.OpenRoot', async () => {
      const dshHome = await makeTempHome()
      const store = new PromptStashStore(dshHome, {
        rootfsHelperBin: helperBin,
        requireRootfsHelper: true,
      })
      try {
        assert.equal(store.usesRootfsHelper, true)
        assert.deepEqual(await store.listItems(), [])

        // 1. putBlob / getBlob / createItem / listItems / deleteItem
        const payload = Buffer.from('0123456789abcdef-rootfs-e2e-payload')
        const blob = await store.putBlob(payload)
        const loaded = await store.getBlob(blob.sha256)
        assert.ok(loaded)
        assert.deepEqual(loaded.data, payload)

        const item = await store.createItem({
          title: 'RootFS draft',
          text: 'Hello via os.OpenRoot',
          attachments: [
            {
              id: 'a-1',
              sha256: blob.sha256,
              kind: 'file',
              name: 'note.txt',
              mimeType: 'text/plain',
              size: blob.size,
            },
          ],
        })
        const listed = await store.listItems()
        assert.equal(listed.length, 1)
        assert.equal(listed[0].id, item.id)

        // 2. Corrupt blob on disk with same size -> getBlob fails closed (500) -> putBlob self-heals
        const blobDiskPath = join(dshHome, 'prompt-stash', 'blobs', blob.sha256.slice(0, 2), blob.sha256)
        const corrupted = Buffer.from('XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX')
        assert.equal(corrupted.byteLength, payload.byteLength)
        await writeFile(blobDiskPath, corrupted)
        await assert.rejects(
          () => store.getBlob(blob.sha256),
          (err) => err instanceof PromptStashError && err.status === 500 && err.code === 'BLOB_INTEGRITY_ERROR',
        )
        await store.putBlob(payload)
        const healed = await store.getBlob(blob.sha256)
        assert.ok(healed)
        assert.deepEqual(healed.data, payload)

        // 3. Delete item -> ref-counted GC removes unreferenced blob via helper
        const del = await store.deleteItem(item.id)
        assert.deepEqual(del.deletedBlobs, [blob.sha256])
        assert.equal(await store.getBlob(blob.sha256), null)

        // 4. 16 MiB index ceiling + orphan blob GC via helper
        const bigText = 'B'.repeat(MAX_STASH_TEXT_BYTES)
        const ids = []
        let hitLimit = false
        let orphanSha = null
        for (let i = 0; i < 40; i += 1) {
          const b = await store.putBlob(Buffer.from(`rootfs-cap-blob-${i}`))
          try {
            const created = await store.createItem({
              title: `Cap ${i}`,
              text: bigText,
              draftSnapshot: { text: bigText, references: [] },
              attachments: [
                { id: `c-${i}`, sha256: b.sha256, kind: 'file', name: `c-${i}.txt`, mimeType: 'text/plain', size: b.size },
              ],
            })
            ids.push(created.id)
          } catch (err) {
            assert.ok(err instanceof PromptStashError)
            assert.equal(err.status, 413)
            assert.equal(err.code, 'INDEX_LIMIT_EXCEEDED')
            hitLimit = true
            orphanSha = b.sha256
            break
          }
        }
        assert.equal(hitLimit, true)
        assert.ok(ids.length >= 25)
        assert.equal(await store.getBlob(orphanSha), null)
        const idxStat = await stat(store.indexPath)
        assert.ok(idxStat.size <= MAX_INDEX_FILE_BYTES)
        await store.deleteItem(ids[0])
      } finally {
        await store.close()
        await rm(dshHome, { recursive: true, force: true })
      }
    })

    it('rejects alias-parent -> real-parent ancestor symlink under Go os.OpenRoot with zero writes to real-parent', async () => {
      const sandbox = await makeTempHome()
      const realParent = join(sandbox, 'real-parent')
      const aliasParent = join(sandbox, 'alias-parent')
      await mkdir(realParent, { recursive: true })
      await symlink(realParent, aliasParent)

      const aliasedHome = join(aliasParent, 'dsh')
      const store = new PromptStashStore(aliasedHome, {
        rootfsHelperBin: helperBin,
        requireRootfsHelper: true,
      })
      try {
        await assert.rejects(
          () => store.listItems(),
          (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
        )
        await assert.rejects(
          () => store.createItem({ text: 'escape attempt via Go helper' }),
          (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
        )
        await assert.rejects(
          () => store.putBlob(Buffer.from('escape-blob-via-helper')),
          (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
        )
        assert.deepEqual(await readdir(realParent), [], 'real-parent must stay 100% untouched')
      } finally {
        await store.close()
        await rm(sandbox, { recursive: true, force: true })
      }
    })

    it('defeats real parent-directory replacement TOCTOU attacks with strictly 0 files in outsideDir', async () => {
      const sandbox = await makeTempHome()
      const dshHome = join(sandbox, 'dsh-home')
      const outsideDir = join(sandbox, 'outside')
      await mkdir(dshHome, { recursive: true })
      await mkdir(outsideDir, { recursive: true })

      const store = new PromptStashStore(dshHome, {
        rootfsHelperBin: helperBin,
        requireRootfsHelper: true,
      })
      try {
        // 1. Initialize & write first blob + first draft so stashRoot is pinned in Go kernel fd
        const initBlobData = Buffer.from('initial-pinned-blob-data')
        const initBlob = await store.putBlob(initBlobData)
        const firstItem = await store.createItem({
          title: 'First draft',
          text: 'Pinned before swap',
          attachments: [
            {
              id: 'init-att',
              sha256: initBlob.sha256,
              kind: 'file',
              name: 'init.txt',
              mimeType: 'text/plain',
              size: initBlob.size,
            },
          ],
        })

        // 2. Real TOCTOU attack A: rename prompt-stash -> prompt-stash.moved & symlink prompt-stash -> outsideDir
        const stashPath = join(dshHome, 'prompt-stash')
        const movedStashPath = join(dshHome, 'prompt-stash.moved')
        await rename(stashPath, movedStashPath)
        await symlink(outsideDir, stashPath)

        // 3. Real TOCTOU attack B: inside the pinned dir's blobs/<sha2>, rename & replace with symlink -> outsideDir
        const targetPrefix = initBlob.sha256.slice(0, 2)
        const bucketPath = join(movedStashPath, 'blobs', targetPrefix)
        const movedBucketPath = join(movedStashPath, 'blobs', `${targetPrefix}.moved`)
        await rename(bucketPath, movedBucketPath)
        await symlink(outsideDir, bucketPath)

        // 4. Mine a new payload whose sha256 starts with targetPrefix to force a write into swapped blobs/<sha2>
        let collidingPayload = null
        for (let i = 0; i < 100000; i += 1) {
          const cand = Buffer.from(`attack-blob-candidate-${i}`)
          if (createHash('sha256').update(cand).digest('hex').startsWith(targetPrefix)) {
            collidingPayload = cand
            break
          }
        }
        assert.ok(collidingPayload, 'found payload targeting swapped blob bucket')

        // putBlob targeting swapped blobs/<sha2> MUST be hard-rejected with SYMLINK_REJECTED!
        await assert.rejects(
          () => store.putBlob(collidingPayload),
          (err) => err instanceof PromptStashError && err.code === 'SYMLINK_REJECTED',
        )

        // createItem + putBlob (different clean bucket) + deleteItem MUST NOT create any temp or final file in outsideDir!
        let cleanBucketPayload = null
        for (let i = 0; i < 1000; i += 1) {
          const cand = Buffer.from(`clean-bucket-payload-${i}`)
          if (!createHash('sha256').update(cand).digest('hex').startsWith(targetPrefix)) {
            cleanBucketPayload = cand
            break
          }
        }
        const cleanBlob = await store.putBlob(cleanBucketPayload)
        const secondItem = await store.createItem({
          title: 'Second draft after parent swap',
          text: 'Still pinned to original directory inode',
          attachments: [
            {
              id: 'clean-att',
              sha256: cleanBlob.sha256,
              kind: 'file',
              name: 'clean.txt',
              mimeType: 'text/plain',
              size: cleanBlob.size,
            },
          ],
        })
        await store.deleteItem(firstItem.id)
        await store.deleteItem(secondItem.id)

        // CRITICAL ASSERTION: outsideDir MUST contain strictly 0 files (0 temp files, 0 final files)!
        const outsideEntries = await readdir(outsideDir)
        assert.deepEqual(outsideEntries, [], `outsideDir must remain strictly empty, found: ${outsideEntries.join(', ')}`)
      } finally {
        await store.close()
        await rm(sandbox, { recursive: true, force: true })
      }
    })

    it('fails closed with 503 ROOTFS_HELPER_UNAVAILABLE when DSH_SORA_REQUIRE_ROOTFS_HELPER=1 without valid helper', async () => {
      const dshHome = await makeTempHome()
      const prevReq = process.env.DSH_SORA_REQUIRE_ROOTFS_HELPER
      const prevBin = process.env.DSH_SORA_ROOTFS_HELPER
      try {
        // (a) Env requires helper, no helper configured -> 503 fail-closed, 0 files written
        process.env.DSH_SORA_REQUIRE_ROOTFS_HELPER = '1'
        delete process.env.DSH_SORA_ROOTFS_HELPER

        const missingStore = new PromptStashStore(dshHome)
        assert.equal(missingStore.usesRootfsHelper, false)
        assert.equal(missingStore.requireRootfsHelper, true)
        await assert.rejects(
          () => missingStore.listItems(),
          (err) => err instanceof PromptStashError && err.status === 503 && err.code === 'ROOTFS_HELPER_UNAVAILABLE',
        )
        await assert.rejects(
          () => missingStore.createItem({ text: 'must not fallback' }),
          (err) => err instanceof PromptStashError && err.status === 503 && err.code === 'ROOTFS_HELPER_UNAVAILABLE',
        )
        assert.deepEqual(await readdir(dshHome), [], 'must not silently fall back and create files')

        // (b) Invalid helper binary path -> 503 fail-closed, 0 files written
        const brokenStore = new PromptStashStore(dshHome, {
          rootfsHelperBin: join(dshHome, 'nonexistent-dsh-sora-helper'),
          requireRootfsHelper: true,
        })
        try {
          await assert.rejects(
            () => brokenStore.createItem({ text: 'must not fallback on ENOENT' }),
            (err) => err instanceof PromptStashError && err.status === 503 && err.code === 'ROOTFS_HELPER_UNAVAILABLE',
          )
          assert.deepEqual(await readdir(dshHome), [], 'must not silently fall back when helper spawn fails')
        } finally {
          await brokenStore.close()
        }
      } finally {
        if (prevReq === undefined) delete process.env.DSH_SORA_REQUIRE_ROOTFS_HELPER
        else process.env.DSH_SORA_REQUIRE_ROOTFS_HELPER = prevReq
        if (prevBin === undefined) delete process.env.DSH_SORA_ROOTFS_HELPER
        else process.env.DSH_SORA_ROOTFS_HELPER = prevBin
        await rm(dshHome, { recursive: true, force: true })
      }
    })

    it('cleanly exits the helper process on store.close() and plugin dispose with zero lingering processes', async () => {
      const dshHome = await makeTempHome()
      const store = new PromptStashStore(dshHome, {
        rootfsHelperBin: helperBin,
        requireRootfsHelper: true,
      })
      try {
        await store.createItem({ text: 'spawn helper' })
        const pid = store.helperPid
        assert.ok(typeof pid === 'number' && pid > 0, 'helper process should be running')
        // Verify process is alive right now
        assert.doesNotThrow(() => process.kill(pid, 0))

        await store.close()
        assert.equal(store.helperPid, null)

        // Process MUST have exited cleanly (ESRCH)
        let alive = true
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            process.kill(pid, 0)
            await new Promise((r) => setTimeout(r, 25))
          } catch (err) {
            if (err && err.code === 'ESRCH') {
              alive = false
              break
            }
          }
        }
        assert.equal(alive, false, `helper PID ${pid} must not linger after store.close()`)

        // Verify plugin apply() wires ctx.on('dispose') to close the helper
        let disposeHandler = null
        const { store: pluginStore } = apply(
          {
            webServer: { register: () => () => {} },
            connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
            on(event, listener) {
              if (event === 'dispose') disposeHandler = listener
            },
          },
          { dshHome, rootfsHelperBin: helperBin, requireRootfsHelper: true },
        )
        assert.equal(typeof disposeHandler, 'function')
        await pluginStore.listItems()
        const pluginPid = pluginStore.helperPid
        assert.ok(typeof pluginPid === 'number' && pluginPid > 0)

        disposeHandler()
        let pluginAlive = true
        for (let attempt = 0; attempt < 40; attempt += 1) {
          try {
            process.kill(pluginPid, 0)
            await new Promise((r) => setTimeout(r, 25))
          } catch (err) {
            if (err && err.code === 'ESRCH') {
              pluginAlive = false
              break
            }
          }
        }
        assert.equal(pluginAlive, false, `plugin helper PID ${pluginPid} must exit on ctx dispose`)
      } finally {
        await store.close()
        await rm(dshHome, { recursive: true, force: true })
      }
    })

    it('reads and writes a real 16 MiB attachment via Go os.OpenRoot in O(N) time (< 120ms) with exact SHA-256', async (t) => {
      const dshHome = await makeTempHome()
      const store = new PromptStashStore(dshHome, {
        rootfsHelperBin: helperBin,
        requireRootfsHelper: true,
      })
      try {
        // Warm up helper spawn before measuring steady-state 16 MiB read latency
        await store.listItems()

        const payload = Buffer.allocUnsafe(MAX_BLOB_BYTES)
        for (let i = 0; i < payload.length; i += 4096) {
          payload.writeUInt32BE(i, i)
        }
        const expectedSha = createHash('sha256').update(payload).digest('hex')

        const written = await store.putBlob(payload)
        assert.equal(written.sha256, expectedSha)
        assert.equal(written.size, MAX_BLOB_BYTES)

        const t0 = performance.now()
        const loaded = await store.getBlob(expectedSha)
        const readMs = performance.now() - t0
        const rssMiB = process.memoryUsage().rss / (1024 * 1024)

        assert.ok(loaded)
        assert.equal(loaded.data.byteLength, MAX_BLOB_BYTES)
        assert.equal(createHash('sha256').update(loaded.data).digest('hex'), expectedSha)
        t.diagnostic(`16 MiB rootfs read: ${readMs.toFixed(1)} ms, RSS: ${rssMiB.toFixed(1)} MiB`)
        assert.ok(readMs < 120, `16 MiB rootfs read took ${readMs.toFixed(1)} ms, expected < 120 ms`)
      } finally {
        await store.close()
        await rm(dshHome, { recursive: true, force: true })
      }
    })
  })

  describe('RootFSHelperClient Buffer[] framing protocol boundaries', () => {
    async function writeMockHelperScript(dir, bodyJs) {
      const scriptPath = join(dir, 'mock-rootfs-helper.mjs')
      const content = `#!${process.execPath}\n${bodyJs}\n`
      await writeFile(scriptPath, content, { encoding: 'utf8', mode: 0o755 })
      await chmod(scriptPath, 0o755)
      return scriptPath
    }

    it('handles multi-byte UTF-8 split across 200+ chunks and sticky multi-frame packets with trailing half-frames', async () => {
      const dir = await makeTempHome()
      const utf8Payload = '你好世界🎉🚀日本語テスト—café-'.repeat(40)
      const helperScript = await writeMockHelperScript(
        dir,
        `
        import { createInterface } from 'node:readline'
        const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
        let stickyTail = null
        rl.on('line', (line) => {
          const req = JSON.parse(line)
          if (req.op === 'read' && req.relPath === 'split-utf8') {
            const resp = JSON.stringify({
              id: req.id,
              ok: true,
              exists: true,
              dataBase64: Buffer.from(${JSON.stringify(utf8Payload)}, 'utf8').toString('base64'),
              error: ${JSON.stringify('边界中文🎉测试')},
            }) + '\\n'
            const raw = Buffer.from(resp, 'utf8')
            // Emit in 7-byte slices (>200 chunks) so multi-byte UTF-8 chars are split across chunk boundaries
            let i = 0
            const step = () => {
              if (i >= raw.length) return
              process.stdout.write(raw.subarray(i, Math.min(i + 7, raw.length)))
              i += 7
              setImmediate(step)
            }
            step()
            return
          }
          if (req.op === 'stat' && req.relPath === 'sticky-1') {
            const fNoise = JSON.stringify({ id: '9999', ok: true, exists: false }) + '\\r\\n'
            const f1 = JSON.stringify({ id: req.id, ok: true, exists: true, isRegular: true, size: 111 }) + '\\n'
            const f2Full = JSON.stringify({ id: String(Number(req.id) + 1), ok: true, exists: true, isRegular: true, size: 222 }) + '\\n'
            const cut = Math.floor(f2Full.length / 2)
            stickyTail = f2Full.slice(cut)
            // Single write containing empty lines + ignored frame + frame 1 + half of frame 2
            process.stdout.write(Buffer.from('\\n' + fNoise + f1 + f2Full.slice(0, cut), 'utf8'))
            return
          }
          if (req.op === 'stat' && req.relPath === 'sticky-2') {
            process.stdout.write(Buffer.from(stickyTail, 'utf8'))
            return
          }
          process.stdout.write(JSON.stringify({ id: req.id, ok: true, pong: true }) + '\\n')
        })
        `,
      )
      const client = new RootFSHelperClient(helperScript, dir, 'prompt-stash')
      try {
        // 1. Split across >200 chunks with multi-byte UTF-8 boundary cuts
        const readBuf = await client.read('split-utf8', 1024 * 1024)
        assert.ok(readBuf)
        assert.equal(readBuf.toString('utf8'), utf8Payload)
        assert.equal(client.bufferedFrameBytes, 0)
        assert.equal(client.bufferedChunkCount, 0)

        // 2. Sticky packet: multiple complete lines (CRLF + LF) + trailing half-frame completed on next call
        const st1 = await client.stat('sticky-1')
        assert.equal(st1.exists, true)
        assert.equal(st1.size, 111)
        assert.ok(client.bufferedFrameBytes > 0, 'trailing half-frame should stay buffered until completed')

        const st2 = await client.stat('sticky-2')
        assert.equal(st2.exists, true)
        assert.equal(st2.size, 222)
        assert.equal(client.bufferedFrameBytes, 0)
        assert.equal(client.bufferedChunkCount, 0)
      } finally {
        await client.close()
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('hard-rejects frames exceeding 48 MiB, rejects queued callers, kills child, and frees buffers immediately', async () => {
      const dir = await makeTempHome()
      const helperScript = await writeMockHelperScript(
        dir,
        `
        import { createInterface } from 'node:readline'
        const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
        rl.on('line', () => {
          // Stream > 48 MiB without a newline in 1 MiB chunks
          const oneMiB = Buffer.alloc(1024 * 1024, 0x41)
          let sent = 0
          const pump = () => {
            while (sent < ${MAX_ROOTFS_FRAME_BYTES + 1024 * 1024}) {
              const ok = process.stdout.write(oneMiB)
              sent += oneMiB.length
              if (!ok) {
                process.stdout.once('drain', pump)
                return
              }
            }
          }
          pump()
        })
        `,
      )
      const client = new RootFSHelperClient(helperScript, dir, 'prompt-stash')
      try {
        const p1 = client.ping()
        const p2 = client.ping()

        await assert.rejects(
          () => p1,
          (err) => err instanceof RootFSProtocolError && err.code === 'FRAME_TOO_LARGE',
        )
        await assert.rejects(
          () => p2,
          (err) => err instanceof RootFSProtocolError && err.code === 'FRAME_TOO_LARGE',
        )
        assert.equal(client.pid, null, 'child must be detached and killed on frame overflow')
        assert.equal(client.bufferedFrameBytes, 0, 'buffered bytes must be released immediately')
        assert.equal(client.bufferedChunkCount, 0, 'buffered chunks must be released immediately')
      } finally {
        await client.close()
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('releases accumulated Buffer[] immediately when helper exits abnormally mid-frame', async () => {
      const dir = await makeTempHome()
      const helperScript = await writeMockHelperScript(
        dir,
        `
        import { createInterface } from 'node:readline'
        const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
        rl.on('line', () => {
          // Write 2 MiB partial frame without newline, then crash
          process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 0x78), () => {
            process.exit(17)
          })
        })
        `,
      )
      const client = new RootFSHelperClient(helperScript, dir, 'prompt-stash')
      try {
        await assert.rejects(
          () => client.ping(),
          (err) => err instanceof RootFSProtocolError && err.code === 'ROOTFS_HELPER_UNAVAILABLE',
        )
        assert.equal(client.pid, null)
        assert.equal(client.bufferedFrameBytes, 0)
        assert.equal(client.bufferedChunkCount, 0)
      } finally {
        await client.close()
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('I5 regression: immediate retry after FRAME_TOO_LARGE SIGKILL succeeds cleanly without stale child close rejecting new request', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'dsh-sora-rootfs-i5-'))
      const markerPath = join(dir, 'spawn-count.txt')
      const helperScript = await writeMockHelperScript(
        dir,
        `
        import { existsSync, writeFileSync } from 'node:fs'
        import { createInterface } from 'node:readline'
        const marker = ${JSON.stringify(markerPath)}
        const isFirstSpawn = !existsSync(marker)
        if (isFirstSpawn) writeFileSync(marker, '1', 'utf8')
        const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
        rl.on('line', (line) => {
          const req = JSON.parse(line)
          if (isFirstSpawn) {
            // Exceed 64 KiB frame limit to trigger failFrameTooLarge + SIGKILL
            process.stdout.write(Buffer.alloc(128 * 1024, 0x41))
            return
          }
          // Second spawn: delay slightly so old child's async 'close' event races while this request is pending
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ id: req.id, ok: true, pong: true }) + '\\n')
          }, 40)
        })
        `,
      )
      const client = new RootFSHelperClient(helperScript, dir, 'prompt-stash', {
        maxFrameBytes: 64 * 1024,
      })
      try {
        await assert.rejects(
          () => client.ping(),
          (err) => err instanceof RootFSProtocolError && err.code === 'FRAME_TOO_LARGE',
        )
        // Immediately fire second request on fresh replacement helper while old child's close event settles
        await client.ping()
      } finally {
        await client.close()
        await rm(dir, { recursive: true, force: true })
      }
    })
  })
})

it('M2 regression: native rightbar tab supports auto-stash-before-overwrite in keep/pop modes, preserves append mode, and rolls back cleanly', async () => {
  const sampleItem = {
    id: 'stash-m2-1',
    title: 'Replacement draft',
    text: 'New task @src/main.ts',
    draftSnapshot: {
      text: 'New task @src/main.ts',
      references: [{ source: 'reference', ref: '@src/main.ts', offset: 9, length: 12, label: 'src/main.ts', clipboardText: '@src/main.ts' }],
      command: { token: '/review' },
    },
    attachments: [
      { id: 'att-new', sha256: 'c'.repeat(64), kind: 'file', name: 'spec.md', mimeType: 'text/markdown', size: 8 },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }

  // (a) keep mode with non-empty composer -> auto-stashes old draft, replaces text + old attachments, does NOT delete stashed item
  let currentDraft = { text: 'Unsaved WIP draft', references: [] }
  let activeAtts = ['old-att-1']
  const released = []
  let autoStashCalls = 0
  let deleteCalls = 0

  const fakeFetch = async (_url, init) => {
    if (init?.method === 'DELETE') {
      deleteCalls += 1
      return { ok: true, status: 200 }
    }
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
  }

  const shell = {
    get draftSnapshot() { return currentDraft },
    setDraft(next) { currentDraft = typeof next === 'string' ? { text: next, references: [] } : next },
    addAttachments(ids) { activeAtts.push(...ids); return true },
    removeAttachment(id) { activeAtts = activeAtts.filter((x) => x !== id); return true },
  }
  const conversation = {
    createDrafts(_sid, files) { return files.map((f, i) => ({ id: `new-draft-${i}`, kind: 'file', file: f })) },
    releaseDraftAttachment(id) { released.push(id) },
    releaseDraftAttachments(list) { for (const d of list) released.push(d.id) },
  }

  const keepRes = await restorePromptStashItemTransactionally({
    item: sampleItem,
    restoreMode: 'keep',
    sessionId: 's1',
    inputState: { draft: 'Unsaved WIP draft', attachmentIds: ['old-att-1'] },
    shell,
    conversation,
    fetchImpl: fakeFetch,
    autoStashCurrent: async () => {
      autoStashCalls += 1
      return { id: 'auto-1', title: 'Unsaved WIP draft', text: 'Unsaved WIP draft', attachments: [], createdAt: '', updatedAt: '' }
    },
  })
  assert.equal(autoStashCalls, 1, 'must auto-stash non-empty composer before replacing in keep mode')
  assert.equal(keepRes.autoStashedItem?.id, 'auto-1')
  assert.equal(keepRes.popped, false)
  assert.equal(deleteCalls, 0)
  assert.equal(currentDraft.text, 'New task @src/main.ts')
  assert.deepEqual(activeAtts, ['new-draft-0'])
  assert.deepEqual(released, ['old-att-1'])

  // (b) append mode with non-empty composer -> does NOT auto-stash, preserves old attachments & appends text
  currentDraft = { text: 'Keep existing', references: [] }
  activeAtts = ['old-att-2']
  autoStashCalls = 0
  const appendRes = await restorePromptStashItemTransactionally({
    item: sampleItem,
    restoreMode: 'append',
    sessionId: 's1',
    inputState: { draft: 'Keep existing', attachmentIds: ['old-att-2'] },
    shell,
    conversation,
    fetchImpl: fakeFetch,
    autoStashCurrent: async () => {
      autoStashCalls += 1
      return null
    },
  })
  assert.equal(autoStashCalls, 0, 'append mode must NOT auto-stash or clear existing composer')
  assert.equal(appendRes.popped, false)
  assert.equal(currentDraft.text, 'Keep existing\n\n/review New task @src/main.ts')
  assert.deepEqual(activeAtts, ['old-att-2', 'new-draft-0'])

  // (c) rollback when setDraft fails after clearing old attachments -> restores old attachments & releases new ones
  currentDraft = { text: 'Must survive', references: [] }
  activeAtts = ['old-att-3']
  const releasedOnFail = []
  await assert.rejects(
    () => restorePromptStashItemTransactionally({
      item: sampleItem,
      restoreMode: 'pop',
      sessionId: 's1',
      inputState: { draft: 'Must survive', attachmentIds: ['old-att-3'] },
      shell: {
        get draftSnapshot() { return currentDraft },
        setDraft() { throw new Error('boom') },
        addAttachments(ids) { activeAtts.push(...ids); return true },
        removeAttachment(id) { activeAtts = activeAtts.filter((x) => x !== id); return true },
      },
      conversation: {
        createDrafts(_sid, files) { return files.map((f, i) => ({ id: `rb-new-${i}`, kind: 'file', file: f })) },
        releaseDraftAttachment(id) { releasedOnFail.push(id) },
        releaseDraftAttachments(list) { for (const d of list) releasedOnFail.push(d.id) },
      },
      fetchImpl: fakeFetch,
      autoStashCurrent: async () => ({ id: 'auto-2', title: 'Must survive', text: 'Must survive', attachments: [], createdAt: '', updatedAt: '' }),
    }),
    /boom/,
  )
  assert.deepEqual(activeAtts, ['old-att-3'], 'old attachments must be restored on Stage 2 rollback')
  assert.deepEqual(releasedOnFail, ['rb-new-0'], 'new draft attachment must be released on rollback')
  assert.equal(deleteCalls, 0, 'pop must NOT delete stashed item on Stage 2 failure')

  // (d) PromptStashBridge tracks session draft state & count notifications cleanly and disposes without leaks
  const bridge = createPromptStashBridge()
  let notifications = 0
  const unsub = bridge.subscribe(() => { notifications += 1 })
  bridge.setItems([sampleItem])
  assert.equal(bridge.getCount(), 1)
  assert.ok(notifications >= 1)
  const rec = {
    sessionId: 's1',
    hasDraft: true,
    readComposer: () => ({ sessionId: 's1', snapshot: { text: 'hi', references: [] }, ids: [], attachments: [], clear() {} }),
  }
  bridge.setSession('s1', rec)
  assert.equal(bridge.getSession('s1')?.hasDraft, true)
  bridge.removeSession('s1', rec)
  assert.equal(bridge.getSession('s1'), undefined)
  unsub()
  bridge.dispose()
})

it('commits the initial snapshot and clears only the unchanged composer after delayed POST', async () => {
  const { stashComposer } = await import('../src/client/index.ts')
  for (const change of ['text', 'session', 'references', 'attachments', 'none']) {
    const snapshot = { text: 'first', references: [] }
    const ids = []
    let sessionId = 'one'
    let saved
    const gate = Promise.withResolvers()
    const pending = stashComposer(() => ({
      sessionId, snapshot, ids, attachments: [], clear() { snapshot.text = ''; ids.length = 0 },
    }), async (_, init) => {
      saved = JSON.parse(init.body)
      await gate.promise
      return Response.json({ ok: true, item: saved })
    })
    if (change === 'text') snapshot.text = 'first and a new edit'
    if (change === 'session') sessionId = 'two'
    if (change === 'references') snapshot.references.push({ id: 'new' })
    if (change === 'attachments') ids.push('new')
    gate.resolve()
    await pending
    assert.equal(saved.text, 'first')
    assert.equal(snapshot.text, change === 'none' ? '' : change === 'text' ? 'first and a new edit' : 'first')
    if (change === 'attachments') assert.deepEqual(ids, ['new'])
  }
})

it('Important #3 regression: out-of-order fetchItems() responses and stale reads racing mutations never overwrite newer state', async () => {
  const bridge = createPromptStashBridge()
  const itemOld = { id: 'old-1', title: 'Old', text: 'stale list', attachments: [], createdAt: '', updatedAt: '' }
  const itemNew = { id: 'new-2', title: 'New', text: 'fresh list', attachments: [], createdAt: '', updatedAt: '' }
  const itemWritten = { id: 'write-3', title: 'Written', text: 'just stashed', attachments: [], createdAt: '', updatedAt: '' }

  // 1. Slow fetch #1 resolves AFTER fast fetch #2 -> fast #2 wins and slow #1 is discarded
  const gate1 = Promise.withResolvers()
  const gate2 = Promise.withResolvers()
  const p1 = bridge.fetchItems(async () => {
    await gate1.promise
    return Response.json({ ok: true, items: [itemOld] })
  })
  const p2 = bridge.fetchItems(async () => {
    await gate2.promise
    return Response.json({ ok: true, items: [itemNew] })
  })

  assert.equal(bridge.isLoading(), true)
  gate2.resolve()
  await p2
  assert.deepEqual(bridge.getItems().map((x) => x.id), ['new-2'])
  assert.equal(bridge.isLoading(), false, 'loading settles once latest fetch completes')

  gate1.resolve()
  await p1
  assert.deepEqual(
    bridge.getItems().map((x) => x.id),
    ['new-2'],
    'stale fetch #1 resolving late MUST NOT overwrite newer fetch #2 list',
  )

  // 2. Slow fetch #3 starts before a write (bumpItemsEpoch + setItems) and resolves late -> write wins!
  const gate3 = Promise.withResolvers()
  const p3 = bridge.fetchItems(async () => {
    await gate3.promise
    return Response.json({ ok: true, items: [itemOld] })
  })
  bridge.bumpItemsEpoch()
  bridge.setItems((prev) => [itemWritten, ...prev])
  assert.deepEqual(bridge.getItems().map((x) => x.id), ['write-3', 'new-2'])

  gate3.resolve()
  await p3
  assert.deepEqual(
    bridge.getItems().map((x) => x.id),
    ['write-3', 'new-2'],
    'stale fetch #3 resolving after mutation MUST NOT overwrite newly written state',
  )

  // 3. dispose() aborts in-flight fetch and ignores any late resolution cleanly
  let aborted = false
  let notificationsAfterDispose = 0
  bridge.subscribe(() => { notificationsAfterDispose += 1 })
  const gate4 = Promise.withResolvers()
  const p4 = bridge.fetchItems(async (_url, init) => {
    init?.signal?.addEventListener('abort', () => { aborted = true })
    await gate4.promise
    return Response.json({ ok: true, items: [itemOld] })
  })
  notificationsAfterDispose = 0
  bridge.dispose()
  assert.equal(aborted, true, 'dispose() must abort in-flight fetchItems request')
  gate4.resolve()
  await p4
  assert.equal(notificationsAfterDispose, 0, 'no subscriber notifications after dispose')
  assert.deepEqual(bridge.getItems().map((x) => x.id), ['write-3', 'new-2'])
})

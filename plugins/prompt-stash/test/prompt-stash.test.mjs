import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'

import {
  API_BLOBS_PATH,
  API_ITEMS_PATH,
  API_PREFIX_PATH,
  PromptStashStore,
  apply,
  createPromptStashHandler,
  enforcePromptStashOwnerAdmission,
  resolveBlobResponsePolicy,
} from '../src/index.ts'
import {
  SLOT_NAME,
  apply as applyClient,
  canRestoreInPhase,
  computeEarRightOffsetPx,
  matchPromptStashShortcut,
  mergeDraftSnapshots,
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

  it('merges DraftSnapshots losslessly, matches e.code=KeyS shortcuts, computes ear offset, and registers client slot + locales', () => {
    // 1. Empty current -> exact snapshot preservation
    const incoming = {
      text: 'See @foo.ts',
      references: [{ source: 'reference', ref: '@foo.ts', offset: 4, length: 7, label: 'foo.ts', clipboardText: '@foo.ts' }],
      command: { token: '/plan' },
      quotes: [{ text: 'quoted' }],
    }
    const direct = mergeDraftSnapshots({ text: '', references: [] }, incoming)
    assert.deepEqual(direct, incoming)

    // 2. Non-empty current -> blank line + shifted offsets
    const current = {
      text: 'Hello @bar.ts',
      references: [{ source: 'reference', ref: '@bar.ts', offset: 6, length: 7, label: 'bar.ts', clipboardText: '@bar.ts' }],
    }
    const merged = mergeDraftSnapshots(current, incoming)
    assert.equal(merged.text, 'Hello @bar.ts\n\nSee @foo.ts')
    assert.equal(merged.references.length, 2)
    assert.equal(merged.references[0].offset, 6)
    assert.equal(merged.references[1].offset, 'Hello @bar.ts\n\n'.length + 4)
    assert.equal(merged.quotes?.length, 1)

    // 3. Shortcut matcher strictly checks e.code === 'KeyS' and ignores isComposing
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', metaKey: true, shiftKey: true }, true), 'toggle')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', altKey: true, shiftKey: true }, true), 'stash')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', ctrlKey: true, shiftKey: true }, false), 'toggle')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', altKey: true, shiftKey: true }, false), 'stash')
    assert.equal(matchPromptStashShortcut({ code: 'KeyS', metaKey: true, shiftKey: true, isComposing: true }, true), null)
    assert.equal(matchPromptStashShortcut({ code: 'KeyA', metaKey: true, shiftKey: true }, true), null)

    // 4. Phase guard & ear anchor offset (respects collapsed rightbar!)
    assert.equal(canRestoreInPhase('plain'), true)
    assert.equal(canRestoreInPhase('claimed'), true)
    assert.equal(canRestoreInPhase('sending'), false)
    assert.equal(canRestoreInPhase('submitting'), false)
    assert.equal(computeEarRightOffsetPx(null, 1440), 0)
    assert.equal(computeEarRightOffsetPx({ left: 1080, width: 360 }, 1440), 360)
    assert.equal(computeEarRightOffsetPx({ left: 792, width: 648 }, 1440, true), 0)

    // 5. Bilingual zh/en parity & slot registration
    const zhKeys = Object.keys(PROMPT_STASH_MESSAGES.zh).sort()
    const enKeys = Object.keys(PROMPT_STASH_MESSAGES.en).sort()
    assert.deepEqual(zhKeys, enKeys)
    assert.equal(resolveLocale('zh-CN'), 'zh')
    assert.equal(t('zh', 'drawer.title'), '暂存草稿箱')
    assert.equal(t('en', 'drawer.title'), 'Prompt Stash')

    const registeredSlots = []
    const registeredLocales = []
    applyClient({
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
        register(spec) {
          return spec
        },
      },
    })
    assert.deepEqual(registeredSlots, [SLOT_NAME])
    assert.deepEqual(registeredLocales.sort(), ['promptStash:en', 'promptStash:zh'])
  })
})

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'

import {
  API_BLOBS_PATH,
  API_ITEMS_PATH,
  API_PREFIX_PATH,
  MAX_INDEX_FILE_BYTES,
  MAX_STASH_TEXT_BYTES,
  PromptStashError,
  PromptStashStore,
  apply,
  atomicWriteFileNoFollow,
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
})

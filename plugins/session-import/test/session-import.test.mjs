import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import {
  SessionImportEngine,
  appendV4SessionMessages,
  apply,
  assertSafeSubpath,
  buildV4Events,
  buildV4Header,
  decodeV4Log,
  decompressZstdBounded,
  encodeV4Log,
  loadDedupIndex,
  persistNewV4Session,
  readV4SessionFile,
  sanitizeSessionDirName,
  withPathLock,
} from '../src/index.ts'
import { DesktopShellBridge } from '../src/client/bridge.ts'
import { SESSION_IMPORT_MESSAGES, resolveLocale, t } from '../src/client/locales.ts'

async function makeTempSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mygo-session-import-'))
  const homeDir = join(root, 'home')
  const dshHome = join(root, 'dsh-home')
  await mkdir(homeDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  return { root, homeDir, dshHome }
}

describe('@dsh-mygo/dsh-session-import', () => {
  it('parses all 6 providers from real JSONL, SQLite, and Zstd fixtures', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // 1. Pi v3 tree JSONL with a forked dead branch and toolCallId linkage
      const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--Users-alice-demo--')
      await mkdir(piDir, { recursive: true })
      const piLines = [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-tree-1', timestamp: 1735000000000, leafId: 'n4' }),
        JSON.stringify({ id: 'n1', parentId: null, type: 'message', timestamp: 1735000001000, message: { role: 'user', content: 'Check package version' } }),
        // Dead branch off n1 (must NOT be in active chain)
        JSON.stringify({ id: 'dead1', parentId: 'n1', type: 'message', timestamp: 1735000001500, message: { role: 'assistant', content: 'DEAD BRANCH DO NOT INCLUDE' } }),
        // Active branch
        JSON.stringify({
          id: 'n2',
          parentId: 'n1',
          type: 'message',
          timestamp: 1735000002000,
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Reading package.json' },
              { type: 'text', text: 'Let me check package.json.' },
              { type: 'toolCall', id: 'tc-1', name: 'read_file', arguments: { path: 'package.json' } },
            ],
          },
        }),
        JSON.stringify({ id: 'n3', parentId: 'n2', type: 'message', timestamp: 1735000003000, message: { role: 'toolResult', toolCallId: 'tc-1', content: '{"version":"1.2.3"}' } }),
        JSON.stringify({ id: 'n4', parentId: 'n3', type: 'message', timestamp: 1735000004000, message: { role: 'assistant', content: 'Version is 1.2.3.' } }),
      ]
      await writeFile(join(piDir, 'session-1.jsonl'), `${piLines.join('\n')}\n`, 'utf8')

      // 2. Pi Desktop SQLite (top-level main task vs filtered subagent_child)
      const piDesktopDir = join(homeDir, '.pi', 'desktop')
      await mkdir(piDesktopDir, { recursive: true })
      const piDbPath = join(piDesktopDir, 'desktop.db')
      const piDb = new DatabaseSync(piDbPath)
      piDb.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, task_type TEXT, created_at INTEGER, updated_at INTEGER);
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, role TEXT, content TEXT, created_at INTEGER);
        INSERT INTO sessions VALUES ('pd-main', 'Main Desktop Task', '/work/app', 'main', 1735000010000, 1735000020000);
        INSERT INTO sessions VALUES ('pd-child', 'Hidden Subagent', '/work/app', 'subagent_child', 1735000011000, 1735000012000);
        INSERT INTO messages VALUES ('m1', 'pd-main', 1, 'user', 'Build the app', 1735000010000);
        INSERT INTO messages VALUES ('m2', 'pd-main', 2, 'assistant', 'Build succeeded.', 1735000020000);
        INSERT INTO messages VALUES ('m3', 'pd-child', 1, 'user', 'Subagent internal prompt', 1735000011000);
      `)
      piDb.close()

      // 3. OpenCode SQLite (parent_id IS NULL, skip compaction & step-start/step-finish)
      const ocDir = join(homeDir, '.local', 'share', 'opencode')
      await mkdir(ocDir, { recursive: true })
      const ocDbPath = join(ocDir, 'opencode.db')
      const ocDb = new DatabaseSync(ocDbPath)
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('oc-root', NULL, 'Refactor Router', '/work/router', 1735000030000, 1735000039000);
        INSERT INTO session VALUES ('oc-sub', 'oc-root', 'Sub Session', '/work/router', 1735000031000, 1735000032000);
        INSERT INTO message VALUES ('om1', 'oc-root', 1735000030000, '{"role":"user"}');
        INSERT INTO message VALUES ('om-compact', 'oc-root', 1735000033000, '{"role":"user","type":"compaction","summary":true}');
        INSERT INTO message VALUES ('om2', 'oc-root', 1735000035000, '{"role":"assistant"}');
        INSERT INTO message VALUES ('om-sub', 'oc-sub', 1735000031000, '{"role":"user"}');
        INSERT INTO part VALUES ('p1', 'om1', 1735000030000, '{"type":"text","text":"Optimize route matching"}');
        INSERT INTO part VALUES ('p-c', 'om-compact', 1735000033000, '{"type":"compaction","text":"Synthetic compaction summary"}');
        INSERT INTO part VALUES ('p-s1', 'om2', 1735000034000, '{"type":"step-start"}');
        INSERT INTO part VALUES ('p2', 'om2', 1735000035000, '{"type":"reasoning","text":"Use radix tree"}');
        INSERT INTO part VALUES ('p3', 'om2', 1735000036000, '{"type":"text","text":"Switched to radix trie."}');
        INSERT INTO part VALUES ('p-s2', 'om2', 1735000037000, '{"type":"step-finish"}');
        INSERT INTO part VALUES ('p-sub', 'om-sub', 1735000031000, '{"type":"text","text":"Should not be imported"}');
      `)
      ocDb.close()

      // 4. Claude Code JSONL (encoded dir + first-message time-window dedup)
      const ccDir = join(homeDir, '.claude', 'projects', '-Users-alice-myrepo')
      await mkdir(ccDir, { recursive: true })
      const ccBase = [
        JSON.stringify({ type: 'user', sessionId: 'cc-full', timestamp: 1735000040000, message: { role: 'user', content: 'Explain Go mutexes' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'cc-full', timestamp: 1735000041000, message: { role: 'assistant', content: [{ type: 'text', text: 'Use sync.Mutex.' }] } }),
        JSON.stringify({ type: 'user', sessionId: 'cc-full', timestamp: 1735000042000, message: { role: 'user', content: 'Thanks!' } }),
      ]
      // Duplicate copy within 2 seconds (fewer messages -> must be deduplicated away!)
      const ccDup = [
        JSON.stringify({ type: 'user', sessionId: 'cc-dup', timestamp: 1735000041500, message: { role: 'user', content: 'Explain Go mutexes' } }),
      ]
      await writeFile(join(ccDir, 'cc-full.jsonl'), `${ccBase.join('\n')}\n`, 'utf8')
      await writeFile(join(ccDir, 'cc-dup.jsonl'), `${ccDup.join('\n')}\n`, 'utf8')

      // 5. Codex rollouts (root + child continuation merged by genealogy root)
      const codexDir = join(homeDir, '.codex', 'sessions', '2026', '05')
      await mkdir(codexDir, { recursive: true })
      const codexRoot = [
        JSON.stringify({ type: 'session_meta', timestamp: 1735000050000, payload: { id: 'cx-root', cwd: '/work/codex', title: 'Codex Merge Test' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735000051000, payload: { type: 'user_message', message: 'Step 1 request' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735000052000, payload: { type: 'agent_message', message: 'Step 1 reply' } }),
      ]
      const codexChild = [
        JSON.stringify({ type: 'session_meta', timestamp: 1735000053000, payload: { id: 'cx-turn2', parent_id: 'cx-root', cwd: '/work/codex' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735000054000, payload: { type: 'user_message', message: 'Step 2 follow-up' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735000055000, payload: { type: 'agent_message', message: 'Step 2 done' } }),
      ]
      await writeFile(join(codexDir, 'rollout-001.jsonl'), `${codexRoot.join('\n')}\n`, 'utf8')
      await writeFile(join(codexDir, 'rollout-002.jsonl'), `${codexChild.join('\n')}\n`, 'utf8')

      // 6. DSH backup (.jsonl.zstd) in custom backup dir + pre-existing target session collision check
      const dshBackupDir = join(root, 'dsh-backup')
      await mkdir(join(dshBackupDir, 'backup-s1'), { recursive: true })
      await mkdir(join(dshBackupDir, 'existing-s2'), { recursive: true })
      const fakeSession1 = {
        source: 'dsh',
        sourceSessionId: 'backup-s1',
        title: 'Zstd Backup Session',
        cwd: '/work/backup',
        createdAt: 1735000060000,
        updatedAt: 1735000062000,
        sourcePaths: [],
        messages: [
          { role: 'user', content: 'Hello from zstd backup', timestamp: 1735000060000 },
          { role: 'assistant', content: 'Restored cleanly!', timestamp: 1735000062000 },
        ],
      }
      const fakeSession2 = {
        ...fakeSession1,
        sourceSessionId: 'existing-s2',
        title: 'Already Mounted Session',
      }
      const h1 = buildV4Header('backup-s1', fakeSession1)
      const e1 = buildV4Events(fakeSession1.messages, { title: fakeSession1.title, includeTitle: true }).events
      await writeFile(join(dshBackupDir, 'backup-s1', 'session.v4.jsonl.zstd'), encodeV4Log(h1, e1, 'zstd'))

      const h2 = buildV4Header('existing-s2', fakeSession2)
      const e2 = buildV4Events(fakeSession2.messages, { title: fakeSession2.title, includeTitle: true }).events
      const zstd2 = encodeV4Log(h2, e2, 'zstd')
      await writeFile(join(dshBackupDir, 'existing-s2', 'session.v4.jsonl.zstd'), zstd2)
      // Pre-populate existing-s2 inside target $DSH_HOME/sessions/ so collision is detected!
      await mkdir(join(dshHome, 'sessions', 'existing-s2'), { recursive: true })
      await writeFile(join(dshHome, 'sessions', 'existing-s2', 'session.v4.jsonl.zstd'), zstd2)

      // Scan default 5 external sources first
      const engine = new SessionImportEngine()
      const scanRes = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['pi', 'pi-desktop', 'opencode', 'claude-code', 'codex'],
      })

      assert.equal(scanRes.countsBySource.pi, 1)
      assert.equal(scanRes.countsBySource['pi-desktop'], 1)
      assert.equal(scanRes.countsBySource.opencode, 1)
      assert.equal(scanRes.countsBySource['claude-code'], 1, 'duplicate within 5s window should be collapsed')
      assert.equal(scanRes.countsBySource.codex, 1, 'root + child rollout should merge into 1 session')
      assert.equal(scanRes.items.length, 5)

      const piItem = scanRes.items.find((i) => i.source === 'pi')
      assert.equal(piItem.messageCount, 4, 'dead branch excluded; user + assistant + tool + assistant = 4')
      assert.equal(piItem.cwd, '/Users/alice/demo')

      const ocItem = scanRes.items.find((i) => i.source === 'opencode')
      assert.equal(ocItem.messageCount, 2, 'compaction & step markers excluded')

      const codexItem = scanRes.items.find((i) => i.source === 'codex')
      assert.equal(codexItem.messageCount, 4, 'merged 2 turns across 2 rollouts')
      assert.equal(codexItem.sourcePaths.length, 2)

      // Import all 5 into v4 .jsonl.zstd and verify round-trip read-back!
      const imp1 = await engine.importSessions({ dshHome, compression: 'zstd' })
      assert.equal(imp1.summary.imported, 5)
      assert.equal(imp1.summary.failed, 0)

      for (const r of imp1.results) {
        assert.equal(r.action, 'imported')
        assert.ok(r.artifactPath.endsWith('session.v4.jsonl.zstd'))
        const roundtrip = await readV4SessionFile(r.artifactPath)
        assert.equal(roundtrip.header.version, 4)
        assert.equal(roundtrip.header.id, r.targetSessionId)
        assert.ok(roundtrip.events.length >= 4)
      }

      // Verify idempotent re-scan & re-import skips all 5
      const scanAgain = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['pi', 'pi-desktop', 'opencode', 'claude-code', 'codex'],
      })
      assert.equal(scanAgain.countsByStatus.imported, 5)
      const imp2 = await engine.importSessions({ dshHome, compression: 'zstd' })
      assert.equal(imp2.summary.skipped, 5)
      assert.equal(imp2.summary.imported, 0)

      // Test incremental append: add a new turn to Pi JSONL, re-scan -> appendable -> append!
      const appendedLine = JSON.stringify({
        id: 'n5',
        parentId: 'n4',
        type: 'message',
        timestamp: 1735000009000,
        message: { role: 'user', content: 'Now bump to 1.2.4' },
      })
      await writeFile(join(piDir, 'session-1.jsonl'), `${[...piLines, appendedLine].join('\n')}\n`, 'utf8')
      await writeFile(join(piDir, 'session-1.jsonl'), `${[
        JSON.stringify({ type: 'session', version: 3, id: 'pi-tree-1', timestamp: 1735000000000, leafId: 'n5' }),
        ...piLines.slice(1),
        appendedLine,
      ].join('\n')}\n`, 'utf8')

      const scanAppend = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['pi'],
      })
      assert.equal(scanAppend.items.length, 1)
      assert.equal(scanAppend.items[0].status, 'appendable')
      assert.equal(scanAppend.items[0].existingCount, 4)
      assert.equal(scanAppend.items[0].messageCount, 5)

      const impAppend = await engine.importSessions({ dshHome, compression: 'zstd' })
      assert.equal(impAppend.summary.appended, 1)
      assert.equal(impAppend.results[0].addedMessages, 1)
      const afterAppend = await readV4SessionFile(impAppend.results[0].artifactPath)
      const userEvents = afterAppend.events.filter((e) => e.type === 'user/message')
      assert.equal(userEvents.length, 2)
      assert.deepEqual(userEvents[1].data.content, [{ type: 'text', text: 'Now bump to 1.2.4' }])

      // Test DSH backup provider with target sessionId collision protection
      const scanDsh = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['dsh'],
        customDir: dshBackupDir,
      })
      assert.equal(scanDsh.items.length, 2)
      const existingItem = scanDsh.items.find((i) => i.sourceSessionId === 'existing-s2')
      const newBackupItem = scanDsh.items.find((i) => i.sourceSessionId === 'backup-s1')
      assert.equal(existingItem.status, 'imported', 'already-mounted target sessionId must not duplicate')
      assert.equal(newBackupItem.status, 'new')
      const impDsh = await engine.importSessions({ dshHome, compression: 'zstd' })
      assert.equal(impDsh.summary.imported, 1)
      assert.equal(impDsh.summary.skipped, 1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('delegates to host ctx.sessionPersistence and attachSession when running inside DSH', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--tmp-host--')
      await mkdir(piDir, { recursive: true })
      await writeFile(
        join(piDir, 's1.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 2, id: 'host-s1', timestamp: 1735001000000 }),
          JSON.stringify({ id: 'm1', parentId: null, type: 'message', timestamp: 1735001001000, message: { role: 'user', content: 'Ping host' } }),
        ].join('\n') + '\n',
        'utf8',
      )

      const created = []
      const attached = []
      const hostPersistence = {
        async createSession(header, events) {
          created.push({ header, events })
        },
        async attachSession(sessionId, meta) {
          attached.push({ sessionId, meta })
        },
      }

      const engine = new SessionImportEngine()
      await engine.scan({ homeDir, dshHome, env: {}, sources: ['pi'] })
      const res = await engine.importSessions({ dshHome, hostPersistence })

      assert.equal(res.summary.imported, 1)
      assert.equal(created.length, 1)
      assert.equal(created[0].header.version, 4)
      assert.equal(attached.length, 1)
      assert.equal(attached[0].sessionId, created[0].header.id)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces security guardrails: traversal, symlink escape, oversized files, empty/corrupt DBs', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // Path traversal & unsafe session ID checks
      await assert.rejects(() => assertSafeSubpath(homeDir, '../outside.jsonl'), { code: 'PATH_TRAVERSAL' })
      assert.throws(() => sanitizeSessionDirName('../evil'), { code: 'UNSAFE_SESSION_ID' })
      assert.throws(() => sanitizeSessionDirName('a/b'), { code: 'UNSAFE_SESSION_ID' })

      // Symlink escape inside Pi session dir must be ignored
      const outsideSecret = join(root, 'outside.jsonl')
      await writeFile(
        outsideSecret,
        `${JSON.stringify({ type: 'session', version: 2, id: 'secret-escape' })}\n${JSON.stringify({ id: '1', parentId: null, type: 'message', message: { role: 'user', content: 'SECRET' } })}\n`,
        'utf8',
      )
      const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--safe--')
      await mkdir(piDir, { recursive: true })
      await symlink(outsideSecret, join(piDir, 'escape.jsonl'))

      // Corrupt JSONL & oversized file
      await writeFile(join(piDir, 'corrupt.jsonl'), '{not valid json\n', 'utf8')
      await writeFile(join(piDir, 'huge.jsonl'), 'x'.repeat(2048), 'utf8')

      // Empty SQLite DB & non-SQLite garbage .db file
      const piDesktopDir = join(homeDir, '.pi', 'desktop')
      await mkdir(piDesktopDir, { recursive: true })
      const emptyDb = new DatabaseSync(join(piDesktopDir, 'empty.db'))
      emptyDb.close()
      await writeFile(join(piDesktopDir, 'not-a-db.db'), 'plain text not sqlite', 'utf8')

      const engine = new SessionImportEngine()
      const scanRes = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        maxFileBytes: 1024,
        sources: ['pi', 'pi-desktop', 'opencode'],
      })

      assert.equal(scanRes.items.length, 0, 'symlink escape, oversized, corrupt, and empty DBs must yield 0 items')
      assert.ok(scanRes.warnings.some((w) => w.message.includes('safety size limit')))
      assert.ok(scanRes.warnings.some((w) => w.message.includes('malformed JSONL')))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('DesktopShellBridge bootstraps CSRF token and degrades gracefully outside desktop shell', async () => {
    const calls = []
    const okBridge = new DesktopShellBridge(async (url, init) => {
      calls.push({ url, headers: init?.headers })
      if (url === '/__dsh_mygo/api/bridge-config') {
        assert.equal(init.headers['X-DSH-MyGo-Bridge'], '1')
        return new Response(JSON.stringify({ ok: true, csrfToken: 'tok-xyz', capabilities: { pickDirectory: true } }), { status: 200 })
      }
      if (url === '/__dsh_mygo/api/pick-directory') {
        assert.equal(init.headers['X-DSH-MyGo-CSRF'], 'tok-xyz')
        return new Response(JSON.stringify({ ok: true, canceled: false, path: '/tmp/picked' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const picked = await okBridge.pickDirectory('Choose')
    assert.equal(picked.supported, true)
    assert.equal(picked.canceled, false)
    assert.equal(picked.path, '/tmp/picked')
    assert.equal(calls.length, 2)

    // Non-desktop-shell fallback (404 on bridge-config)
    const webOnlyBridge = new DesktopShellBridge(async () => new Response('Not Found', { status: 404 }))
    const fallback = await webOnlyBridge.pickDirectory('Choose')
    assert.equal(fallback.supported, false)
  })

  it('satisfies client i18n rules (zh/en parity, zero bare JSX text, zero dsh-client-runtime)', async () => {
    const zhKeys = Object.keys(SESSION_IMPORT_MESSAGES.zh).sort()
    const enKeys = Object.keys(SESSION_IMPORT_MESSAGES.en).sort()
    assert.deepEqual(zhKeys, enKeys, 'zh and en locale keys must match exactly')
    assert.equal(t('en', 'actions.importSelected', { count: 3 }), 'Import Selected (3)')
    assert.equal(t('zh', 'actions.importSelected', { count: 3 }), '导入已勾选 (3)')

    const tsxPath = new URL('../src/client/SessionImportPanel.tsx', import.meta.url)
    const tsx = await readFile(tsxPath, 'utf8')
    assert.equal(tsx.includes('@deepseek-ai/dsh-client-runtime'), false)

    // Extract JSX return body and ensure zero bare human-readable text literals between tags
    const jsxBody = tsx.slice(tsx.indexOf('return ('))
    const betweenTags = [...jsxBody.matchAll(/<(?:[a-zA-Z0-9]+)[^>]*>([^<>{}]+)<\/[a-zA-Z0-9]+>/g)]
      .map((m) => m[1].trim())
      .filter((s) => s.length > 0)
    assert.deepEqual(betweenTags, [], `Found bare JSX text literals: ${JSON.stringify(betweenTags)}`)
  })

  it('rejects symlink target directory escapes during v4 session persistence', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const outsideDir = join(root, 'outside-target')
      await mkdir(outsideDir, { recursive: true })
      await mkdir(join(dshHome, 'sessions', '_no-cwd'), { recursive: true })
      await symlink(outsideDir, join(dshHome, 'sessions', '_no-cwd', 'hijacked-session'))

      const session = {
        source: 'pi',
        sourceSessionId: 'hijacked-session',
        title: 'Symlink Test',
        createdAt: 1735002000000,
        updatedAt: 1735002000000,
        sourcePaths: [],
        messages: [{ role: 'user', content: 'Should never write outside', timestamp: 1735002000000 }],
      }

      await assert.rejects(
        () => persistNewV4Session({
          dshHome,
          targetSessionId: 'hijacked-session',
          session,
          compression: 'zstd',
        }),
        { code: 'SYMLINK_ESCAPE' },
      )
      await assert.rejects(() => readFile(join(outsideDir, 'session.v4.jsonl.zstd')))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('serializes concurrent v4 appends and concurrent dedup index writes without lost updates', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const baseSession = {
        source: 'pi',
        sourceSessionId: 'concurrent-s1',
        title: 'Concurrent Session',
        createdAt: 1735003000000,
        updatedAt: 1735003000000,
        sourcePaths: [],
        messages: [{ role: 'user', content: 'initial-0', timestamp: 1735003000000 }],
      }
      const created = await persistNewV4Session({
        dshHome,
        targetSessionId: 'concurrent-s1',
        session: baseSession,
        compression: 'zstd',
      })

      // Fire 8 concurrent incremental appends to the same target v4 session
      const appendCount = 8
      await Promise.all(
        Array.from({ length: appendCount }, (_, i) =>
          appendV4SessionMessages({
            dshHome,
            targetSessionId: 'concurrent-s1',
            newMessages: [{ role: 'user', content: `concurrent-msg-${i}`, timestamp: 1735003001000 + i }],
            startSeq: created.lastSeq + 1,
            compression: 'zstd',
          }),
        ),
      )

      const finalLog = await readV4SessionFile(created.artifactPath)
      const userMsgs = finalLog.events
        .filter((e) => e.type === 'user/message')
        .map((e) => (Array.isArray(e.data.content) ? e.data.content[0]?.text : e.data.content))
      assert.equal(userMsgs.length, 1 + appendCount, `expected ${1 + appendCount} user messages, got ${userMsgs.length}`)
      for (let i = 0; i < appendCount; i += 1) {
        assert.ok(userMsgs.includes(`concurrent-msg-${i}`), `missing concurrent-msg-${i}`)
      }

      // Fire 10 concurrent engine imports of distinct sessions into the same $DSH_HOME index
      const distinctCount = 10
      await Promise.all(
        Array.from({ length: distinctCount }, (_, i) => {
          const eng = new SessionImportEngine()
          return eng.importSessions(
            { dshHome, compression: 'zstd' },
            [{
              source: 'claude-code',
              sourceSessionId: `par-sess-${i}`,
              title: `Parallel ${i}`,
              createdAt: 1735004000000 + i,
              updatedAt: 1735004000000 + i,
              sourcePaths: [],
              messages: [{ role: 'user', content: `hello-${i}`, timestamp: 1735004000000 + i }],
            }],
          )
        }),
      )

      const idx = await loadDedupIndex(dshHome)
      for (let i = 0; i < distinctCount; i += 1) {
        assert.ok(idx.entries[`claude-code:par-sess-${i}`], `lost dedup index entry par-sess-${i}`)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('blocks high-ratio zstd decompression bombs in both v4 decoder and dsh provider', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // 1 MiB highly compressible payload shrinks to ~50 bytes compressed
      const bomb = zstdCompressSync(Buffer.alloc(1024 * 1024, 0x41))
      assert.ok(bomb.length < 512, 'expected high compression ratio bomb fixture')

      assert.throws(() => decompressZstdBounded(bomb, 4096), { code: 'ZSTD_BOMB_LIMIT' })
      assert.throws(() => decodeV4Log(bomb, true, { maxOutputBytes: 4096 }), { code: 'ZSTD_BOMB_LIMIT' })

      const bombDir = join(root, 'bomb-backup', 'bomb-s1')
      await mkdir(bombDir, { recursive: true })
      await writeFile(join(bombDir, 'session.v4.jsonl.zstd'), bomb)

      const engine = new SessionImportEngine()
      const scanRes = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['dsh'],
        customDir: join(root, 'bomb-backup'),
        maxFileBytes: 4096,
      })
      assert.equal(scanRes.items.length, 0, 'zstd bomb must never be accepted as a session')
      assert.ok(
        scanRes.warnings.some((w) => w.message.includes('decompressed size limit')),
        `expected zstd bomb warning, got: ${JSON.stringify(scanRes.warnings)}`,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('withPathLock fails fast on re-entrancy or in-lock Promise.all forks while serializing external callers', async () => {
    const key = 'test-non-reentrant-lock-key'
    const events = []
    let activeCritical = 0
    let maxCritical = 0

    const outer = withPathLock(key, async () => {
      activeCritical += 1
      maxCritical = Math.max(maxCritical, activeCritical)
      events.push('outer-start')
      await new Promise((r) => setTimeout(r, 10))

      // (a) Direct nested re-entrancy must fail fast (no deadlock)
      await assert.rejects(
        () => withPathLock(key, async () => {
          events.push('should-never-run-direct')
        }),
        /Reentrant withPathLock is not allowed/,
      )

      // (b) Parallel Promise.all forks inside held lock must both fail fast (max concurrency === 1)
      const forkOutcomes = await Promise.allSettled([
        withPathLock(key, async () => {
          activeCritical += 1
          maxCritical = Math.max(maxCritical, activeCritical)
          events.push('should-never-run-fork-1')
        }),
        withPathLock(key, async () => {
          activeCritical += 1
          maxCritical = Math.max(maxCritical, activeCritical)
          events.push('should-never-run-fork-2')
        }),
      ])
      assert.equal(forkOutcomes[0].status, 'rejected')
      assert.equal(forkOutcomes[1].status, 'rejected')
      assert.match(forkOutcomes[0].reason.message, /Reentrant withPathLock is not allowed/)
      assert.match(forkOutcomes[1].reason.message, /Reentrant withPathLock is not allowed/)

      await new Promise((r) => setTimeout(r, 10))
      events.push('outer-end')
      activeCritical -= 1
      return 'outer-done'
    })

    // External queued waiter must wait until outer completes cleanly
    const waiter = withPathLock(key, async () => {
      activeCritical += 1
      maxCritical = Math.max(maxCritical, activeCritical)
      events.push('waiter-start')
      await new Promise((r) => setTimeout(r, 5))
      events.push('waiter-end')
      activeCritical -= 1
      return 'waiter-done'
    })

    const [r1, r2] = await Promise.all([outer, waiter])
    assert.equal(r1, 'outer-done')
    assert.equal(r2, 'waiter-done')
    assert.equal(maxCritical, 1, 'critical section concurrency must never exceed 1')
    assert.deepEqual(events, [
      'outer-start',
      'outer-end',
      'waiter-start',
      'waiter-end',
    ])

    // Verify outer lock releases cleanly even when throwing, unblocking queued waiter
    const errKey = 'test-release-on-throw-key'
    const failing = withPathLock(errKey, async () => {
      await new Promise((r) => setTimeout(r, 5))
      throw new Error('boom')
    })
    const afterFail = withPathLock(errKey, async () => 'recovered')
    await assert.rejects(() => failing, /boom/)
    assert.equal(await afterFail, 'recovered')

    // (c) Verify strict mutual exclusion across 6 concurrent independent tasks
    let inFlight = 0
    let maxInFlight = 0
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withPathLock('test-mutex-key', async () => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 5))
          inFlight -= 1
        }),
      ),
    )
    assert.equal(maxInFlight, 1, 'concurrent callers on same key must never overlap')
  })

  it('enforces strict fail-closed owner auth on Host HTTP routes across all 5 cases', async () => {
    const { Readable } = await import('node:stream')
    const { root, dshHome } = await makeTempSandbox()
    try {
      const invokeRoute = async (connectionSvc, method, path, bodyObj = {}) => {
        let registeredHandler = null
        const dispose = apply(
          {
            webServer: {
              register(route) {
                registeredHandler = route.handler
                return () => {}
              },
            },
            ...(connectionSvc !== undefined ? { connection: connectionSvc } : {}),
          },
          { dshHome },
        )
        try {
          assert.ok(registeredHandler, 'expected route handler to be registered')
          const rawBody = method === 'POST' ? JSON.stringify(bodyObj) : ''
          const req = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : [])
          req.method = method
          req.url = path
          req.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
          let statusCode = 0
          let responseBody = ''
          const res = {
            writeHead(code) { statusCode = code },
            end(chunk) { responseBody += chunk ? String(chunk) : '' },
          }
          await registeredHandler(req, res)
          return { statusCode, body: JSON.parse(responseBody) }
        } finally {
          dispose()
        }
      }

      // Case 1: missing connection service -> fail-closed 503
      const c1 = await invokeRoute(undefined, 'POST', '/api/dsh-mygo/session-import/scan', { sources: ['pi'] })
      assert.equal(c1.statusCode, 503)
      assert.equal(c1.body.ok, false)

      // Case 2: admit() rejects with 401 -> 401
      const c2 = await invokeRoute({ admit: () => ({ rejection: 401 }) }, 'POST', '/api/dsh-mygo/session-import/scan', { sources: ['pi'] })
      assert.equal(c2.statusCode, 401)

      // Case 3: admit() rejects with 403 -> 403
      const c3 = await invokeRoute({ admit: () => ({ rejection: 403 }) }, 'POST', '/api/dsh-mygo/session-import/import', {})
      assert.equal(c3.statusCode, 403)

      // Case 4a: principal.kind === 'guest' -> 403
      const c4a = await invokeRoute(
        { admit: () => ({ peer: { principal: { kind: 'guest' } } }) },
        'POST',
        '/api/dsh-mygo/session-import/import',
        {},
      )
      assert.equal(c4a.statusCode, 403)

      // Case 4b: principal.kind === undefined -> MUST be rejected 403 (no fail-open)
      const c4b = await invokeRoute(
        { admit: () => ({ peer: { principal: {} } }) },
        'POST',
        '/api/dsh-mygo/session-import/scan',
        { sources: ['pi'] },
      )
      assert.equal(c4b.statusCode, 403)

      // Case 5: principal.kind === 'owner' -> 200 OK
      const c5 = await invokeRoute(
        { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        'GET',
        '/api/dsh-mygo/session-import/health',
      )
      assert.equal(c5.statusCode, 200)
      assert.equal(c5.body.ok, true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('writes 3-tier project/session layout with independent Zstd header frame and attaches via WorkspaceRegistry', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const projPath = join(root, 'my-project')
      await mkdir(projPath, { recursive: true })
      const sess = {
        source: 'codex',
        sourceSessionId: 'cx-3tier-1',
        title: 'Build 3-tier layout',
        cwd: projPath,
        createdAt: 1735005000000,
        updatedAt: 1735005001000,
        sourcePaths: [],
        messages: [
          { role: 'user', content: 'Explain the layout', timestamp: 1735005000000 },
          { role: 'assistant', content: 'It uses 3 tiers.', reasoning: 'check format.ts', timestamp: 1735005001000 },
        ],
      }

      const persisted = await persistNewV4Session({
        dshHome,
        targetSessionId: 'imp-3tier-1',
        session: sess,
        compression: 'zstd',
      })
      assert.ok(persisted.artifactPath.includes(`${join('sessions', '--')}`), `expected 3-tier --project-- dir, got ${persisted.artifactPath}`)
      assert.ok(persisted.artifactPath.endsWith(join('imp-3tier-1', 'session.v4.jsonl.zstd')))

      // Verify raw bytes contain two concatenated Zstd magic headers (0x28 0xb5 0x2f 0xfd):
      // Frame 1 = standalone header line, Frame 2 = events.
      const rawBytes = await readFile(persisted.artifactPath)
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      const firstIdx = rawBytes.indexOf(magic)
      const secondIdx = rawBytes.indexOf(magic, firstIdx + 4)
      assert.equal(firstIdx, 0, 'first Zstd frame must start at offset 0')
      assert.ok(secondIdx > 4, 'second Zstd frame must follow independent header frame')

      const decoded = await readV4SessionFile(persisted.artifactPath)
      assert.equal(decoded.header.cwd, projPath)
      assert.equal(decoded.events[0].type, 'turn/start')
      assert.ok(decoded.events.some((e) => e.type === 'system/message' && e.surfaceOp === 'append'))
      assert.ok(decoded.events.some((e) => e.type === 'user/message' && e.surfaceOp === 'append'))
      assert.ok(decoded.events.some((e) => e.type === 'turn/end' && e.data?.reason?.kind === 'completed'))
      assert.ok(decoded.events.some((e) => e.type === 'session/title' && e.data?.source?.kind === 'user'))

      // Verify native DSH handle-based sessionPersistence + workspaceRegistry integration
      const createdHeaders = []
      const appendedBatches = []
      const attachedToWs = []
      let flushed = false
      let closed = false
      const { Readable } = await import('node:stream')
      const codexDir = join(root, 'custom-codex')
      await mkdir(codexDir, { recursive: true })
      await writeFile(
        join(codexDir, 'rollout-live.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', timestamp: 1735006000000, payload: { id: 'cx-live', cwd: projPath } }),
          JSON.stringify({ type: 'response_item', timestamp: 1735006001000, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp</cwd></environment_context>' }] } }),
          JSON.stringify({ type: 'response_item', timestamp: 1735006002000, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo\nFollow rules.' }] } }),
          JSON.stringify({ type: 'response_item', timestamp: 1735006003000, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Real human question about Go proxy' }] } }),
          JSON.stringify({ type: 'response_item', timestamp: 1735006004000, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Here is the explanation.' }] } }),
        ].join('\n') + '\n',
        'utf8',
      )

      let handler = null
      const dispose = apply(
        {
          webServer: { register(r) { handler = r.handler; return () => {} } },
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
          sessionPersistence: {
            async create(header) {
              createdHeaders.push(header)
              return {
                async append(evs) { appendedBatches.push(evs) },
                async flush() { flushed = true },
                async close() { closed = true },
              }
            },
            async stat() { return null },
          },
          workspaceRegistry: {
            list() { return [] },
            async resolveByPath() { return undefined },
            async create(p) {
              return {
                id: 'ws-1',
                path: p,
                async attachSession(sid) { attachedToWs.push({ path: p, sid }) },
              }
            },
          },
        },
        { dshHome },
      )

      const postJson = async (path, bodyObj) => {
        const req = Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')])
        req.method = 'POST'
        req.url = path
        req.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
        let code = 0
        let raw = ''
        await handler(req, { writeHead(c) { code = c }, end(ch) { raw += ch ? String(ch) : '' } })
        return { code, body: JSON.parse(raw) }
      }

      try {
        const scanResp = await postJson('/api/dsh-mygo/session-import/scan', { sources: ['codex'], customDir: codexDir })
        assert.equal(scanResp.code, 200)
        assert.equal(scanResp.body.items.length, 1)
        // P1-4: Codex title must skip <environment_context> & # AGENTS.md and use the real human prompt!
        assert.equal(scanResp.body.items[0].title, 'Real human question about Go proxy')

        const impResp = await postJson('/api/dsh-mygo/session-import/import', { keys: [scanResp.body.items[0].key] })
        assert.equal(impResp.code, 200)
        assert.equal(impResp.body.summary.imported, 1)
        assert.equal(createdHeaders.length, 1)
        assert.equal(appendedBatches.length, 1)
        assert.equal(flushed, true)
        assert.equal(closed, true)
        assert.equal(attachedToWs.length, 1)
        assert.equal(attachedToWs[0].sid, impResp.body.results[0].targetSessionId)
      } finally {
        dispose()
      }

      // P2: resolveLocale non-zh/en fallback to 'en'
      assert.equal(resolveLocale('fr-FR'), 'en')
      assert.equal(resolveLocale('de'), 'en')
      assert.equal(resolveLocale('zh-CN'), 'zh')
      assert.equal(resolveLocale('en-US'), 'en')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

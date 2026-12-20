import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import {
  API_IMPORT_PATH,
  API_MCP_IMPORT_PATH,
  API_MCP_PROBE_PATH,
  API_MCP_SCAN_PATH,
  API_SAVED_DIRS_PATH,
  API_SCAN_PATH,
  API_SKILLS_IMPORT_PATH,
  API_SKILLS_SCAN_PATH,
  McpImportManager,
  SessionImportEngine,
  SkillImportManager,
  appendV4SessionMessages,
  apply,
  assertMcpTemplateSyntax,
  assertSafeSubpath,
  buildMcpCredentialRef,
  buildV4Events,
  buildV4Header,
  classifyWorkspaceAssignment,
  computeRelativeAgeParts,
  computeSettleSelectionSummary,
  copyDirSafely,
  decodeV4Log,
  decompressZstdBounded,
  DEFAULT_SETTLE_DAYS,
  encodeV4Log,
  enforceOwnerAdmission,
  getEnvCaseInsensitive,
  isCrossPlatformAbsolutePath,
  loadDedupIndex,
  loadSavedDirs,
  MS_PER_DAY,
  normalizeMcpServerName,
  normalizeSkillFrontmatter,
  normalizeUserPath,
  parseCustomSettleDays,
  parseJsonc,
  parseTomlMcp,
  persistNewV4Session,
  persistSettleTargetsToTaskSidebarState,
  policyFromPreset,
  probeNonSystemFixedDrives,
  readFileBounded,
  readV4SessionFile,
  reconstructHyphenEncodedPath,
  removeSavedDir,
  resolveGitWorktreeMainRepo,
  resolveSessionSettleDisposition,
  resolveSettledAtIso,
  sanitizeNonSystemFixedDrives,
  sanitizeSessionDirName,
  sessionArtifactPath,
  setSavedDirEnabled,
  stripJsonc,
  toggleRowSettleOverride,
  upsertSavedDir,
  walkFilesSafelyWithMeta,
  withPathLock,
} from '../src/index.ts'
import { DesktopShellBridge } from '../src/client/bridge.ts'
import {
  SETTINGS_PANEL_ID,
  apply as applyClient,
  buildPostImportSettlementPlan,
  canExecuteSessionImport,
  evaluatePickDirectoryOutcome,
  getImportSectionErrorBoundary,
  isCustomDaysInputInvalid,
  safeTrim,
  settleImportedSessionsInTaskSidebar,
} from '../src/client/index.ts'
import { SESSION_IMPORT_MESSAGES, resolveLocale, t } from '../src/client/locales.ts'
import { TaskSidebarStateStore } from '../../task-sidebar/src/state-store.ts'

async function makeTempSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sora-session-import-'))
  const homeDir = join(root, 'home')
  const dshHome = join(root, 'dsh-home')
  await mkdir(homeDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  return { root, homeDir, dshHome }
}

describe('@dsh-sora/dsh-session-import', () => {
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
      if (url === '/__dsh_sora/api/bridge-config') {
        assert.equal(init.headers['X-DSH-Sora-Bridge'], '1')
        return new Response(JSON.stringify({ ok: true, csrfToken: 'tok-xyz', capabilities: { pickDirectory: true } }), { status: 200 })
      }
      if (url === '/__dsh_sora/api/pick-directory') {
        assert.equal(init.headers['X-DSH-Sora-CSRF'], 'tok-xyz')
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

  it('satisfies client i18n rules, withdraws from sidebar, and registers settings.section + icon', async () => {
    const zhKeys = Object.keys(SESSION_IMPORT_MESSAGES.zh).sort()
    const enKeys = Object.keys(SESSION_IMPORT_MESSAGES.en).sort()
    assert.deepEqual(zhKeys, enKeys, 'zh and en locale keys must match exactly')
    assert.equal(t('en', 'actions.importSelected', { count: 3 }), 'Import Selected (3)')
    assert.equal(t('zh', 'actions.importSelected', { count: 3 }), '导入已勾选 (3)')

    const clientSrc = await readFile(new URL('../src/client/index.ts', import.meta.url), 'utf8')
    assert.equal(clientSrc.includes('@deepseek-ai/dsh-client-runtime'), false)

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
    assert.deepEqual(
      registered.map((r) => r.spec.name),
      ['settings.section', 'settings.section.icon'],
      'must register only settings.section + settings.section.icon and NEVER sidebar.footer.action',
    )
    assert.equal(registered[0].spec.id, SETTINGS_PANEL_ID)
    assert.equal(registered[0].spec.order, 210)
    assert.equal(registered[1].spec.id, SETTINGS_PANEL_ID)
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
      const c1 = await invokeRoute(undefined, 'POST', '/api/dsh-sora/session-import/scan', { sources: ['pi'] })
      assert.equal(c1.statusCode, 503)
      assert.equal(c1.body.ok, false)

      // Case 2: admit() rejects with 401 -> 401
      const c2 = await invokeRoute({ admit: () => ({ rejection: 401 }) }, 'POST', '/api/dsh-sora/session-import/scan', { sources: ['pi'] })
      assert.equal(c2.statusCode, 401)

      // Case 3: admit() rejects with 403 -> 403
      const c3 = await invokeRoute({ admit: () => ({ rejection: 403 }) }, 'POST', '/api/dsh-sora/session-import/import', {})
      assert.equal(c3.statusCode, 403)

      // Case 4a: principal.kind === 'guest' -> 403
      const c4a = await invokeRoute(
        { admit: () => ({ peer: { principal: { kind: 'guest' } } }) },
        'POST',
        '/api/dsh-sora/session-import/import',
        {},
      )
      assert.equal(c4a.statusCode, 403)

      // Case 4b: principal.kind === undefined -> MUST be rejected 403 (no fail-open)
      const c4b = await invokeRoute(
        { admit: () => ({ peer: { principal: {} } }) },
        'POST',
        '/api/dsh-sora/session-import/scan',
        { sources: ['pi'] },
      )
      assert.equal(c4b.statusCode, 403)

      // Case 5: principal.kind === 'owner' -> 200 OK
      const c5 = await invokeRoute(
        { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
        'GET',
        '/api/dsh-sora/session-import/health',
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
            async stat(id) { return createdHeaders.find(h => h.id === id) },
            async open(id, access) {
              assert.equal(id, createdHeaders[0].id)
              assert.equal(access, 'write')
              return {
                async read() { return { events: appendedBatches.flat() } },
                async append(events) { appendedBatches.push(events) },
                async flush() {},
                async close() {},
              }
            },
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
        const scanResp = await postJson('/api/dsh-sora/session-import/scan', { sources: ['codex'], customDir: codexDir })
        assert.equal(scanResp.code, 200)
        assert.equal(scanResp.body.items.length, 1)
        // P1-4: Codex title must skip <environment_context> & # AGENTS.md and use the real human prompt!
        assert.equal(scanResp.body.items[0].title, 'Real human question about Go proxy')

        const impResp = await postJson('/api/dsh-sora/session-import/import', { keys: [scanResp.body.items[0].key] })
        assert.equal(impResp.code, 200)
        assert.equal(impResp.body.summary.imported, 1)
        assert.equal(createdHeaders.length, 1)
        assert.equal(appendedBatches.length, 1)
        assert.equal(flushed, true)
        assert.equal(closed, true)
        assert.equal(attachedToWs.length, 1)
        assert.equal(attachedToWs[0].sid, impResp.body.results[0].targetSessionId)
        // The title fixture above includes two additional user-role metadata
        // messages. Use a fresh one-turn source for the append regression.
        const single = (await readFile(join(codexDir, 'rollout-live.jsonl'), 'utf8'))
          .replace('cx-live', 'cx-turns').split('\n').filter((_, i) => i !== 1 && i !== 2).join('\n')
        await writeFile(join(codexDir, 'rollout-live.jsonl'), single)
        const oneTurn = await postJson(API_SCAN_PATH, { sources: ['codex'], customDir: codexDir })
        createdHeaders.length = appendedBatches.length = 0
        const key = oneTurn.body.items[0].key
        assert.equal((await postJson(API_IMPORT_PATH, { keys: [key] })).body.summary.imported, 1)
        appendedBatches.push([{ type: 'session/title', seq: 71, data: { title: 'local' } }])
        const extra = [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second turn' }] },
          { type: 'function_call', name: 'example', call_id: 'call-2', arguments: '{}' },
          { type: 'function_call_output', call_id: 'call-2', output: 'ok' },
        ].map((payload, i) => JSON.stringify({ type: 'response_item', timestamp: 1735006010000 + i, payload }))
        await writeFile(join(codexDir, 'rollout-live.jsonl'), extra.join('\n') + '\n', { flag: 'a' })
        await postJson(API_SCAN_PATH, { sources: ['codex'], customDir: codexDir })
        const appended = await postJson(API_IMPORT_PATH, { keys: [key] })
        assert.equal(appended.body.summary.appended, 1, JSON.stringify(appended.body))
        const log = appendedBatches.flat()
        assert.equal(appendedBatches[2][0].seq, 72)
        assert.deepEqual(log.filter(e => e.type === 'turn/start').map(e => e.data.turn), [1, 2])
        const call = log.find(e => e.type === 'tool/call')
        assert.deepEqual(log.find(e => e.type === 'tool/result').sourceEventSeqs, [call.seq])
        assert.equal((await loadDedupIndex(dshHome)).entries[key].lastSeq, log.at(-1).seq)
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

  it('parses OMP (oh-my-pi) tree JSONL with branch traceback & tool calls without modifying source dir', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const repoDir = join(root, 'code', 'dsh-sora')
      await mkdir(repoDir, { recursive: true })
      const ompDir = join(homeDir, '.omp', 'agent', 'sessions', '--tmp-omp-proj--')
      await mkdir(ompDir, { recursive: true })
      const ompFile = join(ompDir, 'omp-sess-1.jsonl')
      const content = [
        JSON.stringify({ type: 'session', version: 3, id: 'omp-1', cwd: repoDir, timestamp: 1735010000000 }),
        JSON.stringify({ id: 'n1', parentId: null, type: 'message', timestamp: 1735010001000, message: { role: 'user', content: 'Refactor task sidebar' } }),
        JSON.stringify({ id: 'dead', parentId: 'n1', type: 'message', timestamp: 1735010001500, message: { role: 'assistant', content: 'Abandoned branch' } }),
        JSON.stringify({
          id: 'n2',
          parentId: 'n1',
          type: 'message',
          timestamp: 1735010002000,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Inspecting files.' },
              { type: 'toolCall', id: 'tc-omp-1', name: 'read_file', arguments: { path: 'src/index.ts' } },
            ],
          },
        }),
        JSON.stringify({
          id: 'n3',
          parentId: 'n2',
          type: 'message',
          timestamp: 1735010003000,
          message: { role: 'toolResult', toolCallId: 'tc-omp-1', content: 'file ok' },
        }),
      ].join('\n') + '\n'
      await writeFile(ompFile, content, 'utf8')
      const beforeStat = await stat(ompFile)
      const beforeEntries = await readdir(ompDir)

      const engine = new SessionImportEngine()
      const scanned = await engine.scan({ homeDir, dshHome, sources: ['omp'] })
      assert.equal(scanned.countsBySource.omp, 1)
      assert.equal(scanned.items.length, 1)
      assert.equal(scanned.items[0].source, 'omp')
      assert.equal(scanned.items[0].cwd, repoDir)
      assert.equal(scanned.items[0].messageCount, 3, 'dead branch must be excluded')
      assert.equal(scanned.items[0].workspace.status, 'create')

      // Assert strict read-only guarantee on source directory
      const afterStat = await stat(ompFile)
      const afterEntries = await readdir(ompDir)
      assert.deepEqual(afterEntries, beforeEntries)
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs)
      assert.equal(await readFile(ompFile, 'utf8'), content)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves hyphenated directory names, folds Git worktrees to main repo, and never mis-assigns missing dirs', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // 1. Hyphenated directory name reconstruction (e.g. dsh-sora MUST NOT split into dsh/sora)
      const hyphenRepo = join(root, 'workspace-root', 'dsh-sora')
      await mkdir(hyphenRepo, { recursive: true })
      const realHyphenRepo = await realpath(hyphenRepo)
      const encodedSlug = realHyphenRepo.replace(/^\/+/, '').replace(/\//g, '-')
      const reconstructed = reconstructHyphenEncodedPath(encodedSlug)
      assert.equal(reconstructed, realHyphenRepo)

      // 2. Git worktree -> main repo folding
      const mainRepo = join(root, 'main-repo')
      const wtGitDir = join(mainRepo, '.git', 'worktrees', 'feat-ui')
      const wtDir = join(root, 'worktree-feat-ui')
      await mkdir(wtGitDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')

      const realMainRepo = await realpath(mainRepo)
      assert.equal(resolveGitWorktreeMainRepo(wtDir), realMainRepo)

      const matchedWt = classifyWorkspaceAssignment(wtDir, [
        { id: 'ws-main', path: realMainRepo, title: 'main-repo' },
      ])
      assert.equal(matchedWt.status, 'matched')
      assert.equal(matchedWt.workspaceId, 'ws-main')
      assert.equal(matchedWt.mergedFromWorktree, true)

      const createWt = classifyWorkspaceAssignment(wtDir, [])
      assert.equal(createWt.status, 'create')
      assert.equal(createWt.resolvedCwd, realMainRepo)
      assert.equal(createWt.mergedFromWorktree, true)

      // 3. Missing directory MUST NOT be attached to unrelated wsReg.list()[0]
      const unrelatedDir = join(root, 'unrelated-ws')
      await mkdir(unrelatedDir, { recursive: true })
      const unrelatedAttached = []
      const createdWorkspaces = []
      const createdHeaders = []

      const { Readable } = await import('node:stream')
      const missingCwd = '/nonexistent-host-dir/archive-2025/legacy-project'
      const claudeDir = join(root, 'claude-missing')
      await mkdir(claudeDir, { recursive: true })
      await writeFile(
        join(claudeDir, 'missing-cwd.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-miss-1',
            cwd: missingCwd,
            timestamp: 1735020000000,
            message: { role: 'user', content: 'Review missing machine repo' },
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'cc-miss-1',
            timestamp: 1735020001000,
            message: { role: 'assistant', content: 'Looks clean.' },
          }),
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
              return { async append() {}, async flush() {}, async close() {} }
            },
            async stat() { return null },
          },
          workspaceRegistry: {
            list() {
              return [{
                id: 'ws-unrelated',
                path: unrelatedDir,
                title: 'unrelated-ws',
                async attachSession(sid) { unrelatedAttached.push(sid) },
              }]
            },
            async resolveByPath() { return undefined },
            async create(p) {
              createdWorkspaces.push(p)
              return { id: 'ws-new', path: p, async attachSession() {} }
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
        const scanResp = await postJson('/api/dsh-sora/session-import/scan', {
          sources: ['claude-code'],
          customDir: claudeDir,
        })
        assert.equal(scanResp.code, 200)
        assert.equal(scanResp.body.items[0].workspace.status, 'missing')
        assert.equal(scanResp.body.items[0].workspace.projectLabel, 'legacy-project')

        const impResp = await postJson('/api/dsh-sora/session-import/import', {
          keys: [scanResp.body.items[0].key],
        })
        assert.equal(impResp.code, 200)
        assert.equal(impResp.body.summary.imported, 1)
        assert.equal(unrelatedAttached.length, 0, 'MUST NEVER attach missing-dir session to unrelated wsReg.list()[0]')
        assert.equal(createdWorkspaces.length, 0, 'MUST NOT fabricate workspace for missing directory')
        assert.equal(createdHeaders[0].cwd, missingCwd, 'Original cwd preserved in v4 header')
      } finally {
        dispose()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retains Windows C:\\... absolute paths on macOS/Linux and supports Codex turn_context + OpenCode project JOIN fallbacks', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // Cross-platform Windows path recognition on POSIX host
      const winPath = 'C:\\Users\\alice\\dsh-sora'
      assert.equal(isCrossPlatformAbsolutePath(winPath), true)
      const header = buildV4Header('win-sess-1', {
        source: 'codex',
        sourceSessionId: 'win-1',
        title: 'Windows history',
        cwd: winPath,
        createdAt: 1735030000000,
        updatedAt: 1735030001000,
        sourcePaths: [],
        messages: [],
      })
      assert.equal(header.cwd, winPath)
      const artPath = sessionArtifactPath(dshHome, 'win-sess-1', 'zstd', winPath)
      assert.ok(artPath.includes('--C-Users-alice-dsh-sora--'), `unexpected artifact path: ${artPath}`)
      assert.equal(artPath.includes('_no-cwd'), false)

      // Codex `turn_context.cwd` fallback when `session_meta.cwd` is absent
      const codexDir = join(homeDir, '.codex', 'sessions')
      await mkdir(codexDir, { recursive: true })
      await writeFile(
        join(codexDir, 'rollout-turnctx.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', timestamp: 1735031000000, payload: { id: 'cx-turnctx' } }),
          JSON.stringify({ type: 'turn_context', timestamp: 1735031000500, payload: { cwd: winPath } }),
          JSON.stringify({ type: 'event_msg', timestamp: 1735031001000, payload: { type: 'user_message', message: 'Check Windows cwd' } }),
          JSON.stringify({ type: 'event_msg', timestamp: 1735031002000, payload: { type: 'agent_message', message: 'Done.' } }),
        ].join('\n') + '\n',
        'utf8',
      )

      // OpenCode `LEFT JOIN project` worktree fallback when `session.directory` is empty
      const ocDir = join(homeDir, '.local', 'share', 'opencode')
      await mkdir(ocDir, { recursive: true })
      const ocDb = new DatabaseSync(join(ocDir, 'opencode.db'))
      ocDb.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, project_id TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, data TEXT, time_created INTEGER);
        INSERT INTO project VALUES ('proj-1', '/opt/work/opencode-repo');
        INSERT INTO session VALUES ('oc-join-1', 'Join test', '', 'proj-1', NULL, 1735032000000, 1735032005000);
        INSERT INTO message VALUES ('m1', 'oc-join-1', 'user', '{"text":"Verify project worktree join"}', 1735032001000);
        INSERT INTO message VALUES ('m2', 'oc-join-1', 'assistant', '{"text":"Verified"}', 1735032002000);
      `)
      ocDb.close()

      const engine = new SessionImportEngine()
      const scan = await engine.scan({ homeDir, dshHome, sources: ['codex', 'opencode'] })
      const cxItem = scan.items.find((i) => i.source === 'codex' && i.sourceSessionId === 'cx-turnctx')
      const ocItem = scan.items.find((i) => i.source === 'opencode' && i.sourceSessionId === 'oc-join-1')
      assert.ok(cxItem, 'codex turn_context item discovered')
      assert.equal(cxItem.cwd, winPath)
      assert.ok(ocItem, 'opencode project-joined item discovered')
      assert.equal(ocItem.cwd, '/opt/work/opencode-repo')

      // Client settleImportedSessionsInTaskSidebar batch PATCH with 409 retry
      let callSeq = 0
      const settled = await settleImportedSessionsInTaskSidebar(['s-a', 's-b'], async (_url, init) => {
        callSeq += 1
        if (init?.method === 'GET') {
          return new Response(JSON.stringify({ version: 1, revision: callSeq === 1 ? 1 : 2, prefs: {}, sessions: {} }), { status: 200 })
        }
        if (callSeq === 2) {
          return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })
        }
        const body = JSON.parse(String(init?.body))
        assert.equal(body.baseRevision, 2)
        assert.ok(body.sessions['s-a'].settledAt)
        assert.ok(body.sessions['s-b'].settledAt)
        return new Response(JSON.stringify({ version: 1, revision: 3 }), { status: 200 })
      })
      assert.equal(settled, 2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('readFileBounded rejects outside/leaf symlinks without TOCTOU and enforces strict size bounds', async () => {
    const { root, homeDir } = await makeTempSandbox()
    try {
      const outsideSecret = join(root, 'outside-secret.txt')
      await writeFile(outsideSecret, 'TOP-SECRET-CONTENT', 'utf8')

      const normalFile = join(homeDir, 'ok.jsonl')
      await writeFile(normalFile, '0123456789abcdef', 'utf8') // 16 bytes

      // 1. Symlink pointing outside allowedRoot -> SYMLINK_ESCAPE
      const escapeLink = join(homeDir, 'escape.jsonl')
      await symlink(outsideSecret, escapeLink)
      await assert.rejects(
        () => readFileBounded(escapeLink, 1024, homeDir),
        { code: 'SYMLINK_ESCAPE' },
      )

      // 2. Direct leaf symlink even without allowedRoot -> rejected atomically by O_NOFOLLOW
      await assert.rejects(
        () => readFileBounded(escapeLink, 1024),
        { code: 'SYMLINK_ESCAPE' },
      )

      // 3. Normal bounded read succeeds at exact maxBytes boundary
      const okBuf = await readFileBounded(normalFile, 16, homeDir)
      assert.equal(okBuf.toString('utf8'), '0123456789abcdef')

      // 4. Exceeding maxBytes by 1 byte -> FILE_TOO_LARGE
      await assert.rejects(
        () => readFileBounded(normalFile, 15, homeDir),
        { code: 'FILE_TOO_LARGE' },
      )

      // 5. Oversized sparse file rejected immediately via handle.stat() before allocation
      const sparseFile = join(homeDir, 'sparse.jsonl')
      const fh = await open(sparseFile, 'w')
      try {
        await fh.truncate(4 * 1024 * 1024)
      } finally {
        await fh.close()
      }
      await assert.rejects(
        () => readFileBounded(sparseFile, 64 * 1024, homeDir),
        { code: 'FILE_TOO_LARGE' },
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fixes P0 directory picker contract: 4-state outcome, probe fixedDrives, safeTrim, and local ErrorBoundary', async () => {
    // 1. DesktopShellBridge.probe returns { available, pickDirectory, csrfToken, fixedDrives }
    const bridge = new DesktopShellBridge(async (url, init) => {
      if (url === '/__dsh_sora/api/bridge-config') {
        assert.equal(init?.method, 'GET')
        return new Response(JSON.stringify({
          ok: true,
          csrfToken: 'tok-xyz',
          capabilities: { pickDirectory: true },
          fixedDrives: ['C:\\', 'D:\\', 'D:\\', ''],
        }), { status: 200 })
      }
      if (url === '/__dsh_sora/api/pick-directory') {
        return new Response(JSON.stringify({ ok: true, canceled: false, path: '  /tmp/my-dir  ' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const caps = await bridge.probe()
    assert.equal(caps.available, true)
    assert.equal(caps.pickDirectory, true)
    assert.equal(caps.csrfToken, 'tok-xyz')
    assert.deepEqual(caps.fixedDrives, ['C:\\', 'D:\\'])

    const picked = await bridge.pickDirectory('Pick')
    assert.deepEqual(picked, { supported: true, canceled: false, path: '/tmp/my-dir' })

    // 2. 4-state reducer guarantees PickDirectoryOutcome never leaks object into customDir
    assert.deepEqual(evaluatePickDirectoryOutcome({ supported: false, canceled: false }), { kind: 'unsupported' })
    assert.deepEqual(evaluatePickDirectoryOutcome({ supported: true, canceled: false, error: 'Dialog failed' }), { kind: 'error', error: 'Dialog failed' })
    assert.deepEqual(evaluatePickDirectoryOutcome({ supported: true, canceled: true }), { kind: 'canceled' })
    assert.deepEqual(evaluatePickDirectoryOutcome({ supported: true, canceled: false, path: '   ' }), { kind: 'canceled' })
    assert.deepEqual(evaluatePickDirectoryOutcome({ supported: true, canceled: false, path: ' /data/sessions ' }), { kind: 'selected', path: '/data/sessions' })
    assert.equal(safeTrim({ supported: true }), '')
    assert.equal(safeTrim('  /ok  '), '/ok')

    // 3. ImportSectionErrorBoundary catches render errors locally and resets cleanly
    class FakeComponent {
      constructor(props) {
        this.props = props
        this.state = {}
      }
      setState(next) {
        const patch = typeof next === 'function' ? next(this.state) : next
        this.state = { ...this.state, ...patch }
      }
      render() { return null }
    }
    const fakeReact = {
      Component: FakeComponent,
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useMemo: (f) => f(),
    }
    const BoundaryCtor = getImportSectionErrorBoundary(fakeReact)
    const inst = new BoundaryCtor({ locale: 'zh', renderChild: (k) => ({ okChild: k }) })
    assert.deepEqual(inst.render(), { okChild: 0 })

    // Simulate uncaught render error
    inst.setState(BoundaryCtor.getDerivedStateFromError(new Error('Simulated white-screen crash')))
    const errTree = inst.render()
    assert.equal(errTree.props['data-session-import-error-boundary'], 'true')
    const resetBtn = errTree.children[0].children.find((c) => c && c.type === 'button')
    assert.ok(resetBtn?.props?.onClick, 'ErrorBoundary must render Reset Panel button')
    resetBtn.props.onClick()
    assert.deepEqual(inst.render(), { okChild: 1 }, 'Reset button must clear error state and remount child')
  })

  it('hardens normalizeUserPath (UNC/device/bare-drive), getEnvCaseInsensitive, and walkFilesSafelyWithMeta budgets', async () => {
    assert.throws(() => normalizeUserPath('\\\\server\\share\\dir'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('//server/share/dir'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('\\\\?\\C:\\Users\\alice'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('\\\\.\\PhysicalDrive0'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('D:'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('D:relative\\path'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('bad\0path'), { code: 'INVALID_PATH' })
    assert.equal(normalizeUserPath('  D:\\sessions  '), 'D:\\sessions')
    assert.equal(normalizeUserPath('/tmp/sessions'), '/tmp/sessions')

    assert.equal(getEnvCaseInsensitive({ codex_home: ' /custom/codex ' }, 'CODEX_HOME'), '/custom/codex')
    assert.equal(getEnvCaseInsensitive({ Path: 'C:\\bin' }, 'PATH'), 'C:\\bin')
    assert.equal(getEnvCaseInsensitive({}, 'MISSING'), undefined)

    const { root, homeDir } = await makeTempSandbox()
    try {
      await mkdir(join(homeDir, 'node_modules', 'pkg'), { recursive: true })
      await mkdir(join(homeDir, '.git', 'objects'), { recursive: true })
      await mkdir(join(homeDir, '$RECYCLE.BIN'), { recursive: true })
      await mkdir(join(homeDir, 'AppData', 'Local', 'Temp'), { recursive: true })
      await mkdir(join(homeDir, 'valid'), { recursive: true })

      await writeFile(join(homeDir, 'node_modules', 'pkg', 'a.jsonl'), '{}', 'utf8')
      await writeFile(join(homeDir, '.git', 'objects', 'b.jsonl'), '{}', 'utf8')
      await writeFile(join(homeDir, '$RECYCLE.BIN', 'c.jsonl'), '{}', 'utf8')
      await writeFile(join(homeDir, 'AppData', 'Local', 'Temp', 'd.jsonl'), '{}', 'utf8')
      for (let i = 0; i < 8; i += 1) {
        await writeFile(join(homeDir, 'valid', `s-${i}.jsonl`), '{}', 'utf8')
      }

      const fullWalk = await walkFilesSafelyWithMeta(homeDir, (_f, n) => n.endsWith('.jsonl'))
      assert.equal(fullWalk.truncated, false)
      assert.equal(fullWalk.files.length, 8, 'blacklisted directories must be skipped completely')

      const cappedWalk = await walkFilesSafelyWithMeta(homeDir, (_f, n) => n.endsWith('.jsonl'), { maxFiles: 3 })
      assert.equal(cappedWalk.truncated, true)
      assert.equal(cappedWalk.files.length, 3, 'maxFiles budget must cap files and set truncated=true')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('supports 4-layer discovery (L1 env, L2 config pointers, L3 saved-dirs lock/blocklist, L4 O(1) non-C drive probe)', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // L1 + L2: Pi env agent dir + settings.json#sessionDir + default ~/.pi/agent/sessions union
      const piEnvAgent = join(root, 'pi-env-agent')
      const piSettingsTarget = join(root, 'pi-settings-sessions')
      const piDefaultSessions = join(homeDir, '.pi', 'agent', 'sessions', '--Users-alice-p1--')
      await mkdir(join(piEnvAgent, 'sessions'), { recursive: true })
      await mkdir(piSettingsTarget, { recursive: true })
      await mkdir(piDefaultSessions, { recursive: true })
      await writeFile(join(piEnvAgent, 'settings.json'), JSON.stringify({ sessionDir: piSettingsTarget }), 'utf8')
      const mkPi = (id, msg) => [
        JSON.stringify({ type: 'session', version: 3, id, timestamp: 1735100000000 }),
        JSON.stringify({ id: 'u1', parentId: null, type: 'message', timestamp: 1735100001000, message: { role: 'user', content: msg } }),
      ].join('\n') + '\n'
      await writeFile(join(piEnvAgent, 'sessions', 'env.jsonl'), mkPi('pi-env', 'From PI_CODING_AGENT_DIR'), 'utf8')
      await writeFile(join(piSettingsTarget, 'cfg.jsonl'), mkPi('pi-cfg', 'From settings.json'), 'utf8')
      await writeFile(join(piDefaultSessions, 'def.jsonl'), mkPi('pi-def', 'From default pi dir'), 'utf8')

      // L1 + L2: Codex CODEX_HOME union ~/.codex + archived_sessions + config.toml custom dir
      const codexCustomHome = join(root, 'codex-custom')
      const codexFromToml = join(root, 'codex-toml-sessions')
      await mkdir(join(codexCustomHome, 'archived_sessions'), { recursive: true })
      await mkdir(join(homeDir, '.codex', 'sessions'), { recursive: true })
      await mkdir(codexFromToml, { recursive: true })
      await writeFile(join(codexCustomHome, 'config.toml'), `sessions_dir = '${codexFromToml}'\n`, 'utf8')
      const mkCodex = (id, msg) => [
        JSON.stringify({ type: 'session_meta', timestamp: 1735100010000, payload: { id, cwd: '/work/cx' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735100011000, payload: { type: 'user_message', message: msg } }),
      ].join('\n') + '\n'
      await writeFile(join(codexCustomHome, 'archived_sessions', 'rollout-arch.jsonl'), mkCodex('cx-arch', 'Archived rollout'), 'utf8')
      await writeFile(join(homeDir, '.codex', 'sessions', 'rollout-def.jsonl'), mkCodex('cx-def', 'Default codex rollout'), 'utf8')
      await writeFile(join(codexFromToml, 'rollout-toml.jsonl'), mkCodex('cx-toml', 'Config toml rollout'), 'utf8')

      // L1 + L2: DSH auto-includes ~/.dsh/sessions when dshHome !== ~/.dsh
      const legacyDshDir = join(homeDir, '.dsh', 'sessions', 'legacy-dsh-1')
      await mkdir(legacyDshDir, { recursive: true })
      const fakeDsh = {
        source: 'dsh',
        sourceSessionId: 'legacy-dsh-1',
        title: 'Legacy ~/.dsh Session',
        createdAt: 1735100020000,
        updatedAt: 1735100021000,
        sourcePaths: [],
        messages: [{ role: 'user', content: 'Hello from ~/.dsh', timestamp: 1735100020000 }],
      }
      await writeFile(
        join(legacyDshDir, 'session.v4.jsonl.zstd'),
        encodeV4Log(buildV4Header('legacy-dsh-1', fakeDsh), buildV4Events(fakeDsh.messages).events, 'zstd'),
      )

      // L3: saved-dirs concurrent upsert + symlink rejection + remove
      const savedDir1 = join(root, 'saved-custom-1')
      await mkdir(savedDir1, { recursive: true })
      await Promise.all([
        upsertSavedDir(dshHome, { path: savedDir1, label: 'Work Backup' }),
        upsertSavedDir(dshHome, { path: savedDir1, label: 'Work Backup' }),
      ])
      const loadedSaved = await loadSavedDirs(dshHome)
      assert.equal(loadedSaved.dirs.length, 1, 'saved-dirs must deduplicate canonical paths')
      const savedReal = await realpath(savedDir1)
      assert.equal(loadedSaved.dirs[0].path, savedReal)

      // L4: sanitizeNonSystemFixedDrives rejects arbitrary paths & skips C:\
      assert.deepEqual(
        sanitizeNonSystemFixedDrives(['C:\\', 'd:\\', 'D:\\', 'E:\\evil\\path', '\\\\unc\\share', 'F:'], { SystemDrive: 'C:' }),
        ['D:\\'],
      )

      // L4: O(1) fixed-anchor probe on simulated D:\ drive + symlink escape rejection + L3 enabled:false suppression
      const fakeDriveD = join(root, 'drive-d')
      const dClaudeProjects = join(fakeDriveD, '.claude', 'projects', '-D-work-app')
      const dSymlinkEscape = join(fakeDriveD, '.codex')
      const outsideTarget = join(root, 'outside-codex')
      await mkdir(dClaudeProjects, { recursive: true })
      await mkdir(join(outsideTarget, 'sessions'), { recursive: true })
      await symlink(outsideTarget, dSymlinkEscape)
      await writeFile(
        join(dClaudeProjects, 'd-cc-1.jsonl'),
        JSON.stringify({ type: 'user', sessionId: 'd-cc-1', timestamp: 1735100030000, message: { role: 'user', content: 'Session on D drive' } }) + '\n',
        'utf8',
      )

      const engine = new SessionImportEngine()
      const scanRes = await engine.scan({
        homeDir,
        dshHome,
        env: { pi_coding_agent_dir: piEnvAgent, codex_home: codexCustomHome },
        fixedDrives: ['C:\\', 'D:\\'],
        driveRootMapper: (d) => (d === 'D:\\' ? fakeDriveD : undefined),
      })

      assert.equal(scanRes.countsBySource.pi, 3, 'Pi must union env + settings.json + default dir')
      assert.equal(scanRes.countsBySource.codex, 3, 'Codex must union CODEX_HOME/archived_sessions + ~/.codex/sessions + config.toml')
      assert.equal(scanRes.countsBySource.dsh, 1, 'DSH must auto-include ~/.dsh/sessions when dshHome differs')
      assert.equal(scanRes.countsBySource['claude-code'], 1, 'L4 must discover D:\\.claude\\projects')
      assert.ok(scanRes.discoveredRoots?.some((r) => r.layer === 'L4' && r.source === 'claude-code'))
      assert.ok(!scanRes.discoveredRoots?.some((r) => r.layer === 'L4' && r.source === 'codex'), 'L4 must reject symlinked D:\\.codex')

      // Disable the L4-discovered D:\.claude\projects via L3 saved-dirs (`enabled: false`) -> must suppress on next scan!
      const dClaudeReal = await realpath(join(fakeDriveD, '.claude', 'projects'))
      await setSavedDirEnabled(dshHome, dClaudeReal, false)
      const suppressedL4 = await probeNonSystemFixedDrives({
        fixedDrives: ['D:\\'],
        homeDir,
        env: {},
        disabledPathKeys: new Set([dClaudeReal.replace(/\\/g, '/')]),
        driveRootMapper: (d) => (d === 'D:\\' ? fakeDriveD : undefined),
      })
      assert.equal(suppressedL4.length, 0, 'enabled:false saved dir must suppress L4 auto-discovery')

      const scanAfterDisable = await engine.scan({
        homeDir,
        dshHome,
        env: {},
        sources: ['claude-code'],
        fixedDrives: ['D:\\'],
        driveRootMapper: (d) => (d === 'D:\\' ? fakeDriveD : undefined),
      })
      assert.equal(scanAfterDisable.countsBySource['claude-code'], 0, 'disabled L4 root must not be silently re-scanned')

      await removeSavedDir(dshHome, savedDir1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('parses JSONC (preserving URLs) and TOML MCP configs (quoted names, inline tables, Windows literal paths)', () => {
    const jsoncRaw = `\uFEFF{
      // Leading comment
      "mcp": {
        "docs": {
          "type": "remote",
          "url": "https://api.example.com/v1//mcp/*keep*/", // trailing comment
          "headers": {
            "X-Note": "a, b /* not comment */",
          },
        },
      },
    }`
    const parsedJsonc = parseJsonc(jsoncRaw)
    assert.equal(parsedJsonc.mcp.docs.url, 'https://api.example.com/v1//mcp/*keep*/')
    assert.equal(parsedJsonc.mcp.docs.headers['X-Note'], 'a, b /* not comment */')
    assert.ok(!stripJsonc(jsoncRaw).includes('// trailing comment'))

    const tomlRaw = `
# Global comment
[mcp_servers."my.dotted.server"]
command = 'C:\\Program Files\\MyTool\\bin\\mcp.exe' # literal Windows path
args = [
  "--mode=prod",
  "value#with#hash",
]
enabled = true

[mcp_servers."my.dotted.server".env]
API_ENDPOINT = "https://mcp.example.com/#frag"

[mcp_servers.remote_srv]
url = "https://remote.example.com/mcp"
bearer_token_env_var = "REMOTE_TOKEN"
http_headers = { "X-Client" = "codex", "X-Tag" = 'a#b' }
env_http_headers = { "X-Env-Auth" = "EXTRA_HDR_TOKEN" }
`
    const toml = parseTomlMcp(tomlRaw)
    const dotted = toml.mcp_servers['my.dotted.server']
    assert.equal(dotted.command, 'C:\\Program Files\\MyTool\\bin\\mcp.exe')
    assert.deepEqual(dotted.args, ['--mode=prod', 'value#with#hash'])
    assert.equal(dotted.env.API_ENDPOINT, 'https://mcp.example.com/#frag')
    const remote = toml.mcp_servers.remote_srv
    assert.equal(remote.bearer_token_env_var, 'REMOTE_TOKEN')
    assert.deepEqual(remote.http_headers, { 'X-Client': 'codex', 'X-Tag': 'a#b' })
    assert.deepEqual(remote.env_http_headers, { 'X-Env-Auth': 'EXTRA_HDR_TOKEN' })
  })

  it('scans & imports Skills safely: symlink/size/reserved-name guards, BOM+CRLF frontmatter migration, ~/.agents dedup, and rollback', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // 1. Frontmatter normalization unit test (BOM + CRLF + legacy camelCase migration + untouched body)
      const bodyPayload = '# Heading\r\n\r\nKeep `---` and code blocks byte-for-byte!\r\n'
      const rawMd = `\uFEFF---\r\nname: My_Cool Skill!\r\ndescription: Does useful work\r\ndisableModelInvocation: true\r\nuserInvocable: false\r\ncustom-tag: keep-me\r\n---\r\n${bodyPayload}`
      const norm = normalizeSkillFrontmatter(rawMd, 'fallback')
      assert.equal(norm.ok, true)
      assert.equal(norm.targetName, 'my-cool-skill')
      assert.deepEqual(norm.migratedKeys, ['disableModelInvocation', 'userInvocable'])
      assert.ok(norm.normalizedContent.includes('disable-model-invocation: true'))
      assert.ok(norm.normalizedContent.includes('user-invocable: false'))
      assert.ok(norm.normalizedContent.includes('custom-tag: keep-me'))
      assert.ok(!norm.normalizedContent.includes('disableModelInvocation'))
      assert.ok(norm.normalizedContent.endsWith(bodyPayload), 'Markdown body must stay byte-for-byte untouched')

      // Missing description -> invalid (never fabricated)
      const missingDesc = normalizeSkillFrontmatter('---\nname: no-desc\n---\nHello\n', 'no-desc')
      assert.equal(missingDesc.ok, false)
      assert.equal(missingDesc.invalidReason, 'missing_description')

      // 2. copyDirSafely refuses symlinks, Windows reserved device names, and oversized files
      const badSymlinkSkill = join(root, 'bad-symlink-skill')
      await mkdir(badSymlinkSkill, { recursive: true })
      await writeFile(join(badSymlinkSkill, 'SKILL.md'), '---\nname: bad\ndescription: bad\n---\n', 'utf8')
      await symlink(join(root, 'missing-or-outside'), join(badSymlinkSkill, 'link.txt'))
      await assert.rejects(
        () => copyDirSafely(badSymlinkSkill, join(root, 'out-1')),
        { code: 'SYMLINK_ESCAPE' },
      )

      const reservedNameSkill = join(root, 'reserved-name-skill')
      await mkdir(reservedNameSkill, { recursive: true })
      await writeFile(join(reservedNameSkill, 'NUL.txt'), 'nope', 'utf8')
      await assert.rejects(
        () => copyDirSafely(reservedNameSkill, join(root, 'out-2')),
        { code: 'UNSAFE_FILENAME' },
      )

      const bigFileSkill = join(root, 'big-file-skill')
      await mkdir(bigFileSkill, { recursive: true })
      await writeFile(join(bigFileSkill, 'blob.bin'), Buffer.alloc(2 * 1024 * 1024 + 10))
      await assert.rejects(
        () => copyDirSafely(bigFileSkill, join(root, 'out-3')),
        { code: 'FILE_TOO_LARGE' },
      )

      // 3. End-to-end SkillImportManager scan + ~/.agents/skills already_loaded + conflict overwrite rollback + rename
      const nativeSkillDir = join(homeDir, '.agents', 'skills', 'native-shared')
      await mkdir(nativeSkillDir, { recursive: true })
      await writeFile(join(nativeSkillDir, 'SKILL.md'), '---\nname: native-shared\ndescription: Already loaded by DSH\n---\nNative body\n', 'utf8')

      const claudeSkillDir = join(homeDir, '.claude', 'skills', 'CamelSkill')
      await mkdir(join(claudeSkillDir, 'scripts'), { recursive: true })
      await writeFile(
        join(claudeSkillDir, 'SKILL.md'),
        '---\nname: CamelSkill\ndescription: Imported from Claude\nmodelInvocable: false\n---\n# Guide\n',
        'utf8',
      )
      await writeFile(join(claudeSkillDir, 'scripts', 'helper.txt'), 'ok', 'utf8')

      // Existing skill in $DSH_HOME/skills/camel-skill to test conflict overwrite rollback & rename
      const existingTarget = join(dshHome, 'skills', 'camel-skill')
      await mkdir(existingTarget, { recursive: true })
      await writeFile(join(existingTarget, 'SKILL.md'), '---\nname: camel-skill\ndescription: Original version\n---\nORIGINAL\n', 'utf8')

      const mgr = new SkillImportManager()
      const scan = await mgr.scan({ homeDir, dshHome, env: {} })
      const nativeItem = scan.items.find((i) => i.targetName === 'native-shared')
      const claudeItem = scan.items.find((i) => i.targetName === 'camel-skill')
      assert.equal(nativeItem?.status, 'already_loaded')
      assert.equal(claudeItem?.status, 'conflict')
      assert.deepEqual(claudeItem?.migratedKeys, ['modelInvocable'])

      // Overwrite with simulated publish failure -> must rollback original skill intact!
      let renameCalls = 0
      const failRes = await mgr.importSkills({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: claudeItem.itemId, conflictAction: 'overwrite' }],
        renameImpl: async (from, to) => {
          renameCalls += 1
          if (renameCalls === 1) {
            const { rename: realRename } = await import('node:fs/promises')
            await realRename(from, to)
            return
          }
          throw new Error('Simulated cross-fs publish error')
        },
      })
      assert.equal(failRes.summary.failed, 1)
      const afterRollback = await readFile(join(existingTarget, 'SKILL.md'), 'utf8')
      assert.ok(afterRollback.includes('ORIGINAL'), 'overwrite failure must restore original target skill from backup')

      // Rename import succeeds & normalizes frontmatter cleanly without leaving staging inside $DSH_HOME/skills/
      const renameRes = await mgr.importSkills({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: claudeItem.itemId, conflictAction: 'rename' }],
      })
      assert.equal(renameRes.summary.renamed, 1)
      const renamedMd = await readFile(join(dshHome, 'skills', 'camel-skill-imported', 'SKILL.md'), 'utf8')
      assert.ok(renamedMd.includes('name: camel-skill-imported'))
      assert.ok(renamedMd.includes('disable-model-invocation: true'))
      assert.ok(!renamedMd.includes('modelInvocable'))
      const skillsEntries = await readdir(join(dshHome, 'skills'))
      assert.ok(!skillsEntries.some((n) => n.startsWith('.tmp')), 'staging dir must never live inside $DSH_HOME/skills/')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('scans & imports MCP across 7 sources with zero-plaintext redaction, collision guard, stdio/sse policies, 409 retry & rollback', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // Dynamically constructed dummy secrets (never literal secret patterns in source)
      const secretEnv = ['sk', 'envSecretToken987654321'].join('-')
      const secretHdr = ['ghp', 'HeaderSecretToken12345678'].join('_')
      const secretArg = ['sk', 'argSecretToken555555555'].join('-')
      const secretUrlPass = 'UrlPassSecret999!'
      const secretQuery = 'QueryApiSecret888888'
      const hostBearerVal = 'HostEnvBearerSecret777777'

      // 1. Claude Code (~/.claude.json with top-level + projects.*.mcpServers + stdio + legacy SSE)
      await writeFile(join(homeDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          'foo-bar': {
            command: 'npx',
            args: ['-y', '@example/mcp-tool', `--api-key=${secretArg}`, '--token', secretArg],
            env: { API_KEY: secretEnv, MODE: 'prod' },
          },
          'legacy-sse-srv': {
            type: 'sse',
            url: `https://user:${secretUrlPass}@sse.example.com/events?api_key=${secretQuery}`,
            headers: { Authorization: `Bearer ${secretHdr}` },
          },
        },
        projects: {
          '/work/demo': {
            mcpServers: {
              foo_bar: {
                command: 'node',
                args: ['server.js'],
                env: { API_KEY: secretEnv },
              },
            },
          },
        },
      }), 'utf8')

      // 2. Codex (~/.codex/config.toml with bearer_token_env_var & missing env var)
      await mkdir(join(homeDir, '.codex'), { recursive: true })
      await writeFile(join(homeDir, '.codex', 'config.toml'), `
[mcp_servers.codex_http]
url = "https://codex.example.com/mcp"
bearer_token_env_var = "CODEX_MCP_BEARER"

[mcp_servers.codex_missing]
url = "https://missing.example.com/mcp"
bearer_token_env_var = "MISSING_VAR_XYZ"
`, 'utf8')

      // 3. OpenCode (JSONC with type: local, command: string[], environment, unsupported ${workspaceFolder})
      await mkdir(join(homeDir, '.config', 'opencode'), { recursive: true })
      await writeFile(join(homeDir, '.config', 'opencode', 'opencode.jsonc'), `{
        // OpenCode MCP config
        "mcp": {
          "oc-local": {
            "type": "local",
            "command": ["uvx", "mcp-server-sqlite", "--db", "/tmp/a.db"],
            "environment": { "TOKEN": "\${env:CODEX_MCP_BEARER}" },
          },
          "oc-bad-tpl": {
            "type": "local",
            "command": ["node", "\${workspaceFolder}/srv.js"],
          },
        },
      }`, 'utf8')

      // 4. Antigravity (serverUrl) & Pi (disabledServers)
      await mkdir(join(homeDir, '.gemini', 'antigravity'), { recursive: true })
      await writeFile(join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({
        mcpServers: {
          'ag-remote': { serverUrl: 'https://ag.example.com/mcp' },
        },
      }), 'utf8')
      await mkdir(join(homeDir, '.pi', 'agent'), { recursive: true })
      await writeFile(join(homeDir, '.pi', 'agent', 'mcp.json'), JSON.stringify({
        mcpServers: { 'pi-disabled': { command: 'echo', args: ['hi'] } },
        disabledServers: ['pi-disabled'],
      }), 'utf8')

      // Mock DSH host services: settings (with revision), credentials (with pre-existing collision), mcpManager (with plugin-reserved name + probe)
      const storedCreds = new Map()
      const preExistingRef = buildMcpCredentialRef('claude-code', 'foo-bar', 'API_KEY')
      storedCreds.set(preExistingRef, 'PRE_EXISTING_UNRELATED_SECRET')

      // Collision protection check: foo-bar vs foo_bar have DIFFERENT hashes
      assert.notEqual(
        buildMcpCredentialRef('claude-code', 'foo-bar', 'API_KEY'),
        buildMcpCredentialRef('claude-code', 'foo_bar', 'API_KEY'),
      )
      assert.equal(normalizeMcpServerName('My Invalid.Name!!!'), 'My-Invalid-Name')
      assert.throws(() => assertMcpTemplateSyntax('${workspaceFolder}/x', 'servers.a.cwd'))

      let settingsRevision = 1
      let settingsServers = {}
      let conflictFailCount = 0
      let hardFailUpdate = false

      const hostServices = {
        settings: {
          describe: () => [{ ns: 'mcp-manager', value: { servers: { ...settingsServers } }, revision: settingsRevision }],
          update: async (_ns, patch, expectedRevision) => {
            if (hardFailUpdate) {
              throw new Error('Disk full while saving settings')
            }
            if (conflictFailCount > 0) {
              conflictFailCount -= 1
              settingsRevision += 1
              const err = new Error('conflict')
              err.code = 'SETTINGS_CONFLICT'
              throw err
            }
            assert.equal(expectedRevision, settingsRevision)
            settingsServers = { ...settingsServers, ...(patch.servers ?? {}) }
            settingsRevision += 1
          },
        },
        credentials: {
          describe: async (ref) => ({ configured: storedCreds.has(ref), writable: true }),
          set: async (ref, val) => { storedCreds.set(ref, val) },
          unset: async (ref) => { storedCreds.delete(ref) },
        },
        mcpManager: {
          list: () => [{ name: 'ag-remote', configured: false }],
          probe: async (name) => ({ ok: true, serverName: name, tools: ['ping'] }),
        },
      }

      const mcpMgr = new McpImportManager()
      const scan = await mcpMgr.scan({
        homeDir,
        dshHome,
        env: { CODEX_MCP_BEARER: hostBearerVal },
        hostServices,
      })

      // ZERO-PLAINTEXT REDACTION ASSERTION across entire serialized scan payload!
      const serializedScan = JSON.stringify(scan)
      for (const secret of [secretEnv, secretHdr, secretArg, secretUrlPass, secretQuery, hostBearerVal]) {
        assert.ok(!serializedScan.includes(secret), `Scan payload leaked plaintext secret!`)
      }

      const stdioItem = scan.items.find((i) => i.rawName === 'foo-bar')
      const sseItem = scan.items.find((i) => i.rawName === 'legacy-sse-srv')
      const codexOk = scan.items.find((i) => i.rawName === 'codex_http')
      const codexMissing = scan.items.find((i) => i.rawName === 'codex_missing')
      const ocBadTpl = scan.items.find((i) => i.rawName === 'oc-bad-tpl')
      const agReserved = scan.items.find((i) => i.rawName === 'ag-remote')

      assert.equal(stdioItem.defaultEnabled, false, 'stdio MCP must default to enabled: false')
      assert.equal(sseItem.legacySse, true)
      assert.equal(sseItem.defaultSelected, false, 'legacy SSE must be unchecked by default')
      assert.equal(codexOk.status, 'new')
      assert.equal(codexMissing.status, 'blocked')
      assert.equal(codexMissing.blockedReason, 'missing_env_var')
      assert.equal(ocBadTpl.status, 'blocked')
      assert.equal(ocBadTpl.blockedReason, 'unsupported_template')
      assert.equal(agReserved.status, 'reserved', 'plugin-registered server name must be flagged reserved')

      // Policy: plugin-reserved name refuses overwrite
      const reservedFail = await mcpMgr.importServers({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: agReserved.itemId, conflictAction: 'overwrite' }],
        hostServices,
      })
      assert.equal(reservedFail.summary.failed, 1)

      // Policy: legacy SSE skipped without opt-in
      const sseSkip = await mcpMgr.importServers({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: sseItem.itemId }],
        hostServices,
      })
      assert.equal(sseSkip.summary.skipped, 1)

      // Transactional rollback test: when settings.update fails, ALL newly created credentials are unset,
      // while pre-existing unrelated credential stays untouched!
      hardFailUpdate = true
      const rollbackRes = await mcpMgr.importServers({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: stdioItem.itemId }],
        hostServices,
      })
      assert.equal(rollbackRes.summary.failed, 1)
      assert.equal(storedCreds.size, 1, 'failed settings write must rollback all newly created credentials')
      assert.equal(storedCreds.get(preExistingRef), 'PRE_EXISTING_UNRELATED_SECRET')
      hardFailUpdate = false

      // 409 conflict retry test (1 conflict then succeeds) + stdio disabled + SSE opt-in + reserved rename + no overwrite of existing cred!
      conflictFailCount = 1
      const okImport = await mcpMgr.importServers({
        dshHome,
        scanId: scan.scanId,
        selections: [
          { itemId: stdioItem.itemId },
          { itemId: sseItem.itemId, allowLegacySseAsHttp: true },
          { itemId: codexOk.itemId },
          { itemId: agReserved.itemId, conflictAction: 'rename' },
        ],
        hostServices,
      })
      assert.equal(okImport.summary.imported, 3)
      assert.equal(okImport.summary.renamed, 1)
      assert.equal(okImport.summary.failed, 0)

      // Pre-existing unrelated credential MUST NOT be overwritten; stdio server allocated `_2`
      assert.equal(storedCreds.get(preExistingRef), 'PRE_EXISTING_UNRELATED_SECRET')
      assert.equal(storedCreds.get(`${preExistingRef}_2`), secretEnv)
      assert.equal(settingsServers['foo-bar']?.enabled, false, 'imported stdio MCP must be disabled by default')
      assert.equal(settingsServers['legacy-sse-srv']?.transport, 'streamable-http')
      assert.equal(settingsServers['legacy-sse-srv']?.enabled, false)
      assert.ok(settingsServers['ag-remote-imp'], 'reserved plugin server must be renamed cleanly')

      // Probe & enable imported stdio MCP server
      const probeRes = await mcpMgr.probeServer({
        dshHome,
        serverName: 'foo-bar',
        enableOnSuccess: true,
        hostServices,
      })
      assert.equal(probeRes.ok, true)
      assert.equal(probeRes.enabled, true)
      assert.equal(settingsServers['foo-bar']?.enabled, true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('exposes fail-closed owner-authenticated saved-dirs, skills, and MCP Host HTTP routes with 408 timeout', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const { EventEmitter } = await import('node:events')
      let registeredHandler
      const mockConn = {
        admit: (req) => {
          if (req.headers?.['x-throw'] === '1') throw new Error('auth backend down')
          if (req.headers?.['x-owner'] === '1') return { peer: { principal: { kind: 'owner' } } }
          return { rejection: 403 }
        },
      }
      apply({
        webServer: {
          register: (route) => {
            registeredHandler = route.handler
            return () => {}
          },
        },
        connection: mockConn,
      }, { dshHome, bodyReadTimeoutMs: 40 })

      assert.ok(registeredHandler)
      // Throwing connection.admit -> fail-closed 503
      const throwCheck = enforceOwnerAdmission(mockConn, { headers: { 'x-throw': '1' } })
      assert.equal(throwCheck?.status, 503)

      const invoke = async (method, url, bodyObj, headers = { 'x-owner': '1' }) => {
        const req = new EventEmitter()
        req.method = method
        req.url = url
        req.headers = headers
        req.destroy = () => {}
        let status = 0
        let rawBody = ''
        const res = {
          writableEnded: false,
          writeHead: (s) => { status = s },
          end: (chunk) => { rawBody = chunk ?? ''; res.writableEnded = true },
        }
        const p = registeredHandler(req, res)
        if (bodyObj !== undefined) {
          req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
        }
        req.emit('end')
        await p
        return { status, body: JSON.parse(rawBody) }
      }

      // 1. Saved-dirs GET/POST
      const sdAdd = await invoke('POST', API_SAVED_DIRS_PATH, { action: 'add', path: root, label: 'Root' })
      assert.equal(sdAdd.status, 200)
      assert.equal(sdAdd.body.dirs.length, 1)
      const sdGet = await invoke('GET', API_SAVED_DIRS_PATH)
      assert.equal(sdGet.status, 200)
      assert.equal(sdGet.body.dirs.length, 1)

      // 2. Skills scan + invalid scanId rejection
      const skScan = await invoke('POST', API_SKILLS_SCAN_PATH, { customDir: root })
      assert.equal(skScan.status, 200)
      assert.equal(skScan.body.ok, true)
      const skBadImport = await invoke('POST', API_SKILLS_IMPORT_PATH, { scanId: 'bogus-id', selections: [] })
      assert.equal(skBadImport.status, 400)

      // 3. MCP scan + invalid scanId + probe without mcpManager
      const mcpScan = await invoke('POST', API_MCP_SCAN_PATH, { customDir: root })
      assert.equal(mcpScan.status, 200)
      const mcpBadImport = await invoke('POST', API_MCP_IMPORT_PATH, { scanId: 'bogus-id', selections: [] })
      assert.equal(mcpBadImport.status, 400)
      const mcpProbe = await invoke('POST', API_MCP_PROBE_PATH, { serverName: 'demo-srv' })
      assert.equal(mcpProbe.status, 200)
      assert.equal(mcpProbe.body.ok, false)

      // 4. Slow request body timeout -> HTTP 408
      const slowReq = new EventEmitter()
      slowReq.method = 'POST'
      slowReq.url = API_SAVED_DIRS_PATH
      slowReq.headers = { 'x-owner': '1' }
      slowReq.destroy = () => {}
      let slowStatus = 0
      const slowRes = {
        writableEnded: false,
        writeHead: (s) => { slowStatus = s },
        end: () => { slowRes.writableEnded = true },
      }
      await registeredHandler(slowReq, slowRes)
      assert.equal(slowStatus, 408, 'stalled POST body must fail with HTTP 408 timeout')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('redacts MCP URL pathname and fragment secrets (including unparameterizable fallback) with zero plaintext leakage', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // Dynamically constructed dummy secrets (never literal secret patterns in source)
      const pathTok = ['sk', '1234567890abcdef'].join('-')
      const hashTok = ['ghp', 'secret_token'].join('_')
      const pathKvSecret = 'my_path_kv_secret_99'
      const fragKvSecret = 'my_frag_kv_secret_88'
      const unsafeRawSecret = 'secret_raw_unparam_77'

      await writeFile(join(homeDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          'url-path-hash': {
            type: 'http',
            url: `https://mcp.example/mcp/${pathTok}#${hashTok}`,
          },
          'url-kv-matrix': {
            type: 'http',
            url: `https://mcp.example/v1;api_key=${pathKvSecret}/mcp#access_token=${fragKvSecret}&state=ok`,
          },
          'url-unsafe-secret': {
            type: 'http',
            url: `https://mcp.example/mcp/token=%ZZ${unsafeRawSecret}#secret(${unsafeRawSecret})`,
          },
        },
      }), 'utf8')

      const mcpMgr = new McpImportManager()
      const scan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
      const serialized = JSON.stringify(scan)

      // Zero plaintext secrets anywhere in scan payload
      for (const secret of [pathTok, hashTok, pathKvSecret, fragKvSecret, unsafeRawSecret]) {
        assert.ok(!serialized.includes(secret), `Scan payload leaked secret: ${secret}`)
      }

      const pathHashItem = scan.items.find((i) => i.rawName === 'url-path-hash')
      assert.ok(pathHashItem, 'expected url-path-hash item')
      assert.equal(pathHashItem.status, 'new')
      assert.equal(pathHashItem.credentialRefs.length, 2)
      assert.ok(pathHashItem.preview.url.startsWith('https://mcp.example/mcp/${credential:'))
      assert.ok(pathHashItem.preview.url.includes('#${credential:'))

      const kvItem = scan.items.find((i) => i.rawName === 'url-kv-matrix')
      assert.ok(kvItem, 'expected url-kv-matrix item')
      assert.equal(kvItem.status, 'new')
      assert.equal(kvItem.credentialRefs.length, 2)
      assert.ok(kvItem.preview.url.includes('api_key=${credential:'))
      assert.ok(kvItem.preview.url.includes('access_token=${credential:'))
      assert.ok(kvItem.preview.url.includes('&state=ok'))

      const unsafeItem = scan.items.find((i) => i.rawName === 'url-unsafe-secret')
      assert.ok(unsafeItem, 'expected url-unsafe-secret item')
      assert.equal(unsafeItem.status, 'blocked')
      assert.equal(unsafeItem.blockedReason, 'invalid_config')
      assert.ok(unsafeItem.preview.url.includes('[REDACTED]'))
      assert.ok(scan.warnings.some((w) => w.message.includes('url-unsafe-secret')))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('redacts MCP --header=..., -H=..., and separate --header args with zero plaintext leakage', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      // Dynamically constructed dummy secrets (never literal secret patterns in source)
      const bearerEqSecret = ['sk', '1234567890abcdef'].join('-')
      const apiKeyEqSecret = 'custom-api-key-value-99'
      const cookieEqSecret = 'sess_cookie_secret_88'
      const customHdrSecret = ['ghp', 'header_token_777777'].join('_')
      const separateHdrSecret = ['sk', 'separate-arg-1234567890'].join('-')
      const inlineFlagSecret = ['ghp', 'inline_flag_secret_66'].join('_')

      await writeFile(join(homeDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          'header-args-srv': {
            command: 'npx',
            args: [
              '-y',
              'mcp-remote',
              `--header=Authorization: Bearer ${bearerEqSecret}`,
              `-H=X-API-Key: ${apiKeyEqSecret}`,
              `--header=Cookie: session=${cookieEqSecret}`,
              `--header=X-Trace: ${customHdrSecret}`,
              '--header',
              `Authorization: Bearer ${separateHdrSecret}`,
              `--extra=token ${inlineFlagSecret} end`,
              '--header=Accept: application/json',
            ],
          },
        },
      }), 'utf8')

      const mcpMgr = new McpImportManager()
      const scan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
      const serialized = JSON.stringify(scan)

      for (const secret of [
        bearerEqSecret,
        apiKeyEqSecret,
        cookieEqSecret,
        customHdrSecret,
        separateHdrSecret,
        inlineFlagSecret,
      ]) {
        assert.ok(!serialized.includes(secret), `preview.args leaked secret: ${secret}`)
      }

      const item = scan.items.find((i) => i.rawName === 'header-args-srv')
      assert.ok(item)
      assert.equal(item.status, 'new')
      assert.equal(item.credentialRefs.length, 6)
      assert.match(item.preview.args[2], /^--header=Authorization: Bearer \$\{credential:MCP_[A-Z0-9_]+\}$/)
      assert.match(item.preview.args[3], /^-H=X-API-Key: \$\{credential:MCP_[A-Z0-9_]+\}$/)
      assert.match(item.preview.args[4], /^--header=Cookie: \$\{credential:MCP_[A-Z0-9_]+\}$/)
      assert.match(item.preview.args[5], /^--header=X-Trace: \$\{credential:MCP_[A-Z0-9_]+\}$/)
      assert.equal(item.preview.args[6], '--header')
      assert.match(item.preview.args[7], /^Authorization: Bearer \$\{credential:MCP_[A-Z0-9_]+\}$/)
      assert.match(item.preview.args[8], /^--extra=token \$\{credential:MCP_[A-Z0-9_]+\} end$/)
      assert.equal(item.preview.args[9], '--header=Accept: application/json')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('re-plans conflict actions (skip/rename/reserved) on 409 retry without overwriting concurrently added MCP servers and cleans up dropped creds', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const alphaSecret = ['sk', 'alpha-secret-123456'].join('-')
      const betaSecret = ['sk', 'beta-secret-123456'].join('-')
      await writeFile(join(homeDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          alpha: {
            type: 'http',
            url: 'https://alpha.imported.example/mcp',
            headers: { Authorization: `Bearer ${alphaSecret}` },
          },
          beta: {
            type: 'http',
            url: 'https://beta.imported.example/mcp',
            headers: { Authorization: `Bearer ${betaSecret}` },
          },
        },
      }), 'utf8')

      // Case A: concurrent writer inserts `alpha` during 409; `alpha` has conflictAction='skip', `beta` imports cleanly
      {
        let settingsRevision = 1
        let settingsServers = {}
        let injectConflictOnce = true
        const storedCreds = new Map()
        const hostServices = {
          settings: {
            describe: () => [{ ns: 'mcp-manager', value: { servers: { ...settingsServers } }, revision: settingsRevision }],
            update: async (_ns, patch, expectedRevision) => {
              if (injectConflictOnce) {
                injectConflictOnce = false
                // Concurrent writer creates `alpha` before our retry!
                settingsServers = {
                  ...settingsServers,
                  alpha: { transport: 'streamable-http', url: 'https://concurrent.example/mcp', headers: {}, enabled: true },
                }
                settingsRevision += 1
                const err = new Error('conflict')
                err.code = 'SETTINGS_CONFLICT'
                throw err
              }
              assert.equal(expectedRevision, settingsRevision)
              settingsServers = { ...patch.servers }
              settingsRevision += 1
            },
          },
          credentials: {
            describe: async (ref) => ({ configured: storedCreds.has(ref), writable: true }),
            set: async (ref, val) => { storedCreds.set(ref, val) },
            unset: async (ref) => { storedCreds.delete(ref) },
          },
          mcpManager: { list: () => [] },
        }

        const mcpMgr = new McpImportManager()
        const scan = await mcpMgr.scan({ homeDir, dshHome, env: {}, hostServices })
        const alphaItem = scan.items.find((i) => i.rawName === 'alpha')
        const betaItem = scan.items.find((i) => i.rawName === 'beta')

        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [
            { itemId: alphaItem.itemId, conflictAction: 'skip' },
            { itemId: betaItem.itemId, conflictAction: 'skip' },
          ],
          hostServices,
        })
        assert.equal(res.summary.skipped, 1)
        assert.equal(res.summary.imported, 1)
        assert.equal(res.summary.failed, 0)
        assert.equal(settingsServers.alpha?.url, 'https://concurrent.example/mcp', '409 retry must NOT overwrite concurrently added server under skip')
        assert.equal(settingsServers.beta?.url, 'https://beta.imported.example/mcp')
        assert.equal(storedCreds.size, 1, 'credentials for retry-dropped alpha must be rolled back')
        assert.equal([...storedCreds.values()][0], betaSecret)
      }

      // Case B: concurrent writer inserts `alpha` during 409; `alpha` has conflictAction='rename' -> renamed to `alpha-imp`
      {
        let settingsRevision = 1
        let settingsServers = {}
        let injectConflictOnce = true
        const storedCreds = new Map()
        const hostServices = {
          settings: {
            describe: () => [{ ns: 'mcp-manager', value: { servers: { ...settingsServers } }, revision: settingsRevision }],
            update: async (_ns, patch, expectedRevision) => {
              if (injectConflictOnce) {
                injectConflictOnce = false
                settingsServers = {
                  ...settingsServers,
                  alpha: { transport: 'streamable-http', url: 'https://concurrent.example/mcp', headers: {}, enabled: true },
                }
                settingsRevision += 1
                const err = new Error('conflict')
                err.status = 409
                throw err
              }
              assert.equal(expectedRevision, settingsRevision)
              settingsServers = { ...patch.servers }
              settingsRevision += 1
            },
          },
          credentials: {
            describe: async (ref) => ({ configured: storedCreds.has(ref), writable: true }),
            set: async (ref, val) => { storedCreds.set(ref, val) },
            unset: async (ref) => { storedCreds.delete(ref) },
          },
          mcpManager: { list: () => [] },
        }

        const mcpMgr = new McpImportManager()
        const scan = await mcpMgr.scan({ homeDir, dshHome, env: {}, hostServices })
        const alphaItem = scan.items.find((i) => i.rawName === 'alpha')

        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [{ itemId: alphaItem.itemId, conflictAction: 'rename' }],
          hostServices,
        })
        assert.equal(res.summary.renamed, 1)
        assert.equal(settingsServers.alpha?.url, 'https://concurrent.example/mcp', 'concurrent alpha must stay intact')
        assert.equal(settingsServers['alpha-imp']?.url, 'https://alpha.imported.example/mcp', 'retry must rename to alpha-imp')
        assert.equal(storedCreds.size, 1)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('fails closed on missing, throwing, or indeterminate credentials.describe and prefers atomic setIfAbsent', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const firstSecret = ['sk', 'first-secret-123456'].join('-')
      const secondSecret = ['sk', 'second-secret-123456'].join('-')
      await writeFile(join(homeDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          first: {
            type: 'http',
            url: 'https://first.example/mcp',
            headers: { Authorization: `Bearer ${firstSecret}` },
          },
          second: {
            type: 'http',
            url: 'https://second.example/mcp',
            headers: { Authorization: `Bearer ${secondSecret}` },
          },
        },
      }), 'utf8')

      const mcpMgr = new McpImportManager()
      const scan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
      const firstItem = scan.items.find((i) => i.rawName === 'first')
      const secondItem = scan.items.find((i) => i.rawName === 'second')
      const firstRef = firstItem.credentialRefs[0]

      const makeSettings = () => {
        let rev = 1
        let servers = {}
        return {
          getServers: () => servers,
          service: {
            describe: () => [{ ns: 'mcp-manager', value: { servers: { ...servers } }, revision: rev }],
            update: async (_ns, patch) => { servers = { ...patch.servers }; rev += 1 },
          },
        }
      }

      // Case 1: credentials.describe is missing -> MUST fail closed and never call set()
      {
        const s = makeSettings()
        const stored = new Map([[firstRef, 'EXISTING_HOST_SECRET']])
        let setCalls = 0
        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [{ itemId: firstItem.itemId }],
          hostServices: {
            settings: s.service,
            credentials: {
              set: async (ref, val) => { setCalls += 1; stored.set(ref, val) },
              unset: async (ref) => { stored.delete(ref) },
            },
          },
        })
        assert.equal(res.summary.failed, 1)
        assert.equal(setCalls, 0, 'must not call credentials.set when describe is missing')
        assert.equal(stored.get(firstRef), 'EXISTING_HOST_SECRET')
        assert.equal(Object.keys(s.getServers()).length, 0)
      }

      // Case 2: credentials.describe throws on second item -> MUST fail closed AND rollback first item's created cred!
      {
        const s = makeSettings()
        const stored = new Map()
        let descCalls = 0
        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [{ itemId: firstItem.itemId }, { itemId: secondItem.itemId }],
          hostServices: {
            settings: s.service,
            credentials: {
              describe: async () => {
                descCalls += 1
                if (descCalls === 1) return { configured: false }
                throw new Error('Keychain locked')
              },
              set: async (ref, val) => { stored.set(ref, val) },
              unset: async (ref) => { stored.delete(ref) },
            },
          },
        })
        assert.equal(res.summary.failed, 2)
        assert.equal(stored.size, 0, 'throwing describe must rollback all previously written credentials')
        assert.equal(Object.keys(s.getServers()).length, 0)
      }

      // Case 3: credentials.describe returns indeterminate object (no boolean configured) -> MUST fail closed
      {
        const s = makeSettings()
        const stored = new Map([[firstRef, 'EXISTING_HOST_SECRET']])
        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [{ itemId: firstItem.itemId }],
          hostServices: {
            settings: s.service,
            credentials: {
              describe: async () => ({}),
              set: async (ref, val) => { stored.set(ref, val) },
              unset: async (ref) => { stored.delete(ref) },
            },
          },
        })
        assert.equal(res.summary.failed, 1)
        assert.equal(stored.get(firstRef), 'EXISTING_HOST_SECRET')
      }

      // Case 4: atomic setIfAbsent is preferred over describe and avoids overwriting existing ref
      {
        const s = makeSettings()
        const stored = new Map([[firstRef, 'EXISTING_HOST_SECRET']])
        let describeCalled = false
        let setCalled = false
        const res = await mcpMgr.importServers({
          dshHome,
          scanId: scan.scanId,
          selections: [{ itemId: firstItem.itemId }],
          hostServices: {
            settings: s.service,
            credentials: {
              describe: async () => { describeCalled = true; return { configured: false } },
              setIfAbsent: async (ref, val) => {
                if (stored.has(ref)) return false
                stored.set(ref, val)
                return true
              },
              set: async (ref, val) => { setCalled = true; stored.set(ref, val) },
              unset: async (ref) => { stored.delete(ref) },
            },
          },
        })
        assert.equal(res.summary.imported, 1)
        assert.equal(describeCalled, false, 'should use atomic setIfAbsent instead of describe')
        assert.equal(setCalled, false, 'should use atomic setIfAbsent instead of set')
        assert.equal(stored.get(firstRef), 'EXISTING_HOST_SECRET')
        assert.equal(stored.get(`${firstRef}_2`), firstSecret)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces fail-closed owner admission (503/401/403) and body size cap (413) on legacy ctx.web.registerRoute paths', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const mountLegacy = (connection) => {
        const routes = new Map()
        apply({
          ...(connection ? { connection } : {}),
          web: {
            registerRoute: (method, path, handler) => {
              routes.set(`${method} ${path}`, handler)
              return () => { routes.delete(`${method} ${path}`) }
            },
          },
        }, { dshHome })
        return routes
      }

      // 1. Missing connection -> 503 on both /scan and /import
      const noConnRoutes = mountLegacy(undefined)
      const scanNoConn = await noConnRoutes.get(`POST ${API_SCAN_PATH}`)({ body: {} })
      const importNoConn = await noConnRoutes.get(`POST ${API_IMPORT_PATH}`)({ body: {} })
      assert.equal(scanNoConn.status, 503)
      assert.equal(importNoConn.status, 503)

      // 2. admit() throws -> 503
      const throwConnRoutes = mountLegacy({ admit: () => { throw new Error('boom') } })
      const scanThrow = await throwConnRoutes.get(`POST ${API_SCAN_PATH}`)({ body: {} })
      assert.equal(scanThrow.status, 503)

      // 3. Unauthenticated (401) -> 401
      const unauthRoutes = mountLegacy({ admit: () => ({ rejection: 401 }) })
      const scan401 = await unauthRoutes.get(`POST ${API_SCAN_PATH}`)({ body: {} })
      const import401 = await unauthRoutes.get(`POST ${API_IMPORT_PATH}`)({ body: {} })
      assert.equal(scan401.status, 401)
      assert.equal(import401.status, 401)

      // 4. Non-owner principal -> 403
      const guestRoutes = mountLegacy({ admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
      const scan403 = await guestRoutes.get(`POST ${API_SCAN_PATH}`)({ body: {} })
      const import403 = await guestRoutes.get(`POST ${API_IMPORT_PATH}`)({ body: {} })
      assert.equal(scan403.status, 403)
      assert.equal(import403.status, 403)

      // 5. Authenticated owner -> 200 on valid request, 413 on oversized body (> 1 MiB)
      const ownerRoutes = mountLegacy({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
      const scanOk = await ownerRoutes.get(`POST ${API_SCAN_PATH}`)({ body: { customDir: root } })
      assert.equal(scanOk.status, 200)
      assert.equal(scanOk.body.ok, true)

      const oversized = await ownerRoutes.get(`POST ${API_SCAN_PATH}`)({
        body: { pad: 'x'.repeat(1024 * 1024 + 64) },
      })
      assert.equal(oversized.status, 413)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves backupDir intact on disk and reports backup path when skill overwrite publish and restore both fail', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const claudeSkillDir = join(homeDir, '.claude', 'skills', 'double-fail-skill')
      await mkdir(claudeSkillDir, { recursive: true })
      await writeFile(
        join(claudeSkillDir, 'SKILL.md'),
        '---\nname: double-fail-skill\ndescription: New version\n---\nNEW BODY\n',
        'utf8',
      )

      const existingTarget = join(dshHome, 'skills', 'double-fail-skill')
      await mkdir(existingTarget, { recursive: true })
      await writeFile(
        join(existingTarget, 'SKILL.md'),
        '---\nname: double-fail-skill\ndescription: Original version\n---\nORIGINAL PRECIOUS DATA\n',
        'utf8',
      )

      const mgr = new SkillImportManager()
      const scan = await mgr.scan({ homeDir, dshHome, env: {} })
      const item = scan.items.find((i) => i.targetName === 'double-fail-skill')
      assert.equal(item?.status, 'conflict')

      let capturedBackupDir = ''
      let renameCalls = 0
      const res = await mgr.importSkills({
        dshHome,
        scanId: scan.scanId,
        selections: [{ itemId: item.itemId, conflictAction: 'overwrite' }],
        renameImpl: async (from, to) => {
          renameCalls += 1
          if (renameCalls === 1) {
            capturedBackupDir = to
            const { rename: realRename } = await import('node:fs/promises')
            await realRename(from, to)
            return
          }
          throw new Error('Simulated publish failure')
        },
        rollbackRenameImpl: async () => {
          throw new Error('Simulated restore failure')
        },
      })

      assert.equal(res.summary.failed, 1)
      assert.ok(capturedBackupDir, 'expected backupDir to be created before publish')
      assert.ok(
        res.results[0].error.includes(capturedBackupDir),
        `error message must include preserved backup path: ${res.results[0].error}`,
      )

      // Sole backup MUST still exist intact on disk with original contents!
      const preservedMd = await readFile(join(capturedBackupDir, 'SKILL.md'), 'utf8')
      assert.ok(preservedMd.includes('ORIGINAL PRECIOUS DATA'), 'backupDir must be preserved intact when restore fails')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('#9: enforces 1/3/7/30d thresholds, custom day boundaries, per-row overrides, and D2 historical settledAt', async () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0)
    assert.equal(DEFAULT_SETTLE_DAYS, 7)

    // Exact threshold boundaries for 1d / 3d / 7d / 30d
    for (const [preset, days] of [
      ['1d', 1],
      ['3d', 3],
      ['7d', 7],
      ['30d', 30],
    ]) {
      const policy = policyFromPreset(preset)
      const exactBoundary = resolveSessionSettleDisposition(
        { key: 'k-exact', updatedAt: now - days * MS_PER_DAY },
        policy,
        {},
        now,
      )
      assert.equal(exactBoundary.disposition, 'active', `${preset} exact boundary stays active`)
      assert.equal(exactBoundary.overridden, false)

      const justPast = resolveSessionSettleDisposition(
        { key: 'k-past', updatedAt: now - days * MS_PER_DAY - 1 },
        policy,
        {},
        now,
      )
      assert.equal(justPast.disposition, 'settled', `${preset} 1ms past threshold auto-settles`)
    }

    // All-active / all-settled presets
    const oldItem = { key: 'old-1', updatedAt: now - 60 * MS_PER_DAY }
    const freshItem = { key: 'fresh-1', updatedAt: now - 1000 }
    assert.equal(resolveSessionSettleDisposition(oldItem, policyFromPreset('all-active'), {}, now).disposition, 'active')
    assert.equal(resolveSessionSettleDisposition(freshItem, policyFromPreset('all-settled'), {}, now).disposition, 'settled')

    // Missing timestamps default to settled under recent-days
    assert.equal(resolveSessionSettleDisposition({ key: 'no-ts' }, policyFromPreset('7d'), {}, now).disposition, 'settled')

    // Per-row override precedence & toggle back clears override cleanly
    const defaultPolicy = policyFromPreset('7d')
    let overrides = toggleRowSettleOverride({}, oldItem.key, 'settled', 'settled')
    assert.equal(overrides[oldItem.key], 'active')
    const overriddenDecision = resolveSessionSettleDisposition(oldItem, defaultPolicy, overrides, now)
    assert.equal(overriddenDecision.disposition, 'active')
    assert.equal(overriddenDecision.overridden, true)
    // Toggling back to default removes override entry
    overrides = toggleRowSettleOverride(overrides, oldItem.key, 'settled', 'active')
    assert.equal(overrides[oldItem.key], undefined)

    // Summary counts ONLY selected & actionable items (ignores imported & unchecked)
    const items = [
      { key: 'a', status: 'new', updatedAt: now - 2 * MS_PER_DAY },
      { key: 'b', status: 'new', updatedAt: now - 20 * MS_PER_DAY },
      { key: 'c', status: 'appendable', updatedAt: now - 40 * MS_PER_DAY },
      { key: 'd', status: 'imported', updatedAt: now - 1 * MS_PER_DAY },
    ]
    const summary = computeSettleSelectionSummary(
      items,
      new Set(['a', 'b', 'd']),
      defaultPolicy,
      { b: 'active' },
      now,
    )
    assert.equal(summary.total, 2)
    assert.equal(summary.activeCount, 2)
    assert.equal(summary.settledCount, 0)
    assert.equal(summary.overrideCount, 1)

    // Custom day validation boundaries (1..365 integer only)
    assert.deepEqual(parseCustomSettleDays('1'), { ok: true, days: 1 })
    assert.deepEqual(parseCustomSettleDays('365'), { ok: true, days: 365 })
    assert.deepEqual(parseCustomSettleDays(14), { ok: true, days: 14 })
    assert.equal(parseCustomSettleDays('0').ok, false)
    assert.equal(parseCustomSettleDays('-5').ok, false)
    assert.equal(parseCustomSettleDays('366').ok, false)
    assert.equal(parseCustomSettleDays('7.5').ok, false)
    assert.equal(parseCustomSettleDays('abc').ok, false)
    assert.equal(parseCustomSettleDays('').ok, false)

    // D2: settledAt preserves historical lastActivityAt ISO, falls back to import time when missing
    const sixtyDaysAgo = now - 60 * MS_PER_DAY
    assert.equal(resolveSettledAtIso(sixtyDaysAgo, now), new Date(sixtyDaysAgo).toISOString())
    assert.equal(resolveSettledAtIso(null, now), new Date(now).toISOString())
    assert.equal(resolveSettledAtIso(undefined, now), new Date(now).toISOString())

    // Relative age helper covers all ranges
    assert.deepEqual(computeRelativeAgeParts(null, now), { kind: 'unknown' })
    assert.deepEqual(computeRelativeAgeParts(now - 20_000, now), { kind: 'justNow' })
    assert.deepEqual(computeRelativeAgeParts(now - 5 * 60_000, now), { kind: 'minutes', value: 5 })
    assert.deepEqual(computeRelativeAgeParts(now - 3 * 3_600_000, now), { kind: 'hours', value: 3 })
    assert.deepEqual(computeRelativeAgeParts(now - 12 * MS_PER_DAY, now), { kind: 'days', value: 12 })

    // Client settleImportedSessionsInTaskSidebar preserves per-session historical settledAt & legacy string[]
    const patchedBodies = []
    const mockFetch = async (_url, init) => {
      if (init?.method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ revision: 3 }) }
      }
      patchedBodies.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => ({ revision: 4 }) }
    }
    const oldIso = new Date(sixtyDaysAgo).toISOString()
    const countTargets = await settleImportedSessionsInTaskSidebar(
      [{ sessionId: 'sess-old', settledAt: oldIso }],
      mockFetch,
    )
    assert.equal(countTargets, 1)
    assert.equal(patchedBodies[0].sessions['sess-old'].settledAt, oldIso)
    assert.equal(patchedBodies[0].sessions['sess-old'].snoozedUntil, null)

    const countLegacy = await settleImportedSessionsInTaskSidebar(['sess-legacy'], mockFetch)
    assert.equal(countLegacy, 1)
    assert.ok(typeof patchedBodies[1].sessions['sess-legacy'].settledAt === 'string')
  })

  it('#9: backend POST /import persists D2 historical settledAt to task-sidebar-state.json while staying backward-compatible', async () => {
    const { root, homeDir, dshHome } = await makeTempSandbox()
    try {
      const now = Date.now()
      const oldTs = now - 45 * MS_PER_DAY
      const freshTs = now - 2 * 3_600_000
      const oldIso = new Date(oldTs).toISOString()

      const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--Users-dev-proj--')
      await mkdir(piDir, { recursive: true })
      await writeFile(
        join(piDir, 'old.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 3, id: 'old-sess', timestamp: oldTs, leafId: 'm1' }),
          JSON.stringify({ id: 'm1', parentId: null, type: 'message', timestamp: oldTs, message: { role: 'user', content: 'Old session task' } }),
        ].join('\n') + '\n',
        'utf8',
      )
      await writeFile(
        join(piDir, 'fresh.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 3, id: 'fresh-sess', timestamp: freshTs, leafId: 'm1' }),
          JSON.stringify({ id: 'm1', parentId: null, type: 'message', timestamp: freshTs, message: { role: 'user', content: 'Fresh session task' } }),
        ].join('\n') + '\n',
        'utf8',
      )

      let registeredHandler = null
      apply({
        webServer: {
          register(route) {
            registeredHandler = route.handler
            return () => {}
          },
        },
        connection: {
          admit: () => ({ peer: { principal: { kind: 'owner' } } }),
        },
      }, { dshHome, compression: 'none' })
      assert.ok(registeredHandler)

      const invokePost = async (path, payload) => {
        const { Readable } = await import('node:stream')
        const req = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')])
        req.method = 'POST'
        req.url = path
        req.headers = { 'content-type': 'application/json' }
        let status = 0
        let rawBody = ''
        const res = {
          writableEnded: false,
          writeHead(s) { status = s },
          end(chunk) { rawBody += chunk ?? ''; this.writableEnded = true },
        }
        await registeredHandler(req, res)
        return { status, body: JSON.parse(rawBody) }
      }

      const scanRes = await invokePost(API_SCAN_PATH, { customDir: piDir })
      assert.equal(scanRes.status, 200)
      const oldItem = scanRes.body.items.find((i) => i.sourceSessionId === 'old-sess')
      const freshItem = scanRes.body.items.find((i) => i.sourceSessionId === 'fresh-sess')
      assert.ok(oldItem && freshItem)

      // Import both, passing settleTargets ONLY for oldItem (without explicit settledAt -> must auto-use lastActivityAt!)
      const impRes = await invokePost(API_IMPORT_PATH, {
        keys: [oldItem.key, freshItem.key],
        settleTargets: [{ key: oldItem.key }],
      })
      assert.equal(impRes.status, 200)
      assert.equal(impRes.body.summary.imported, 2)
      assert.equal(impRes.body.settledCount, 1)
      const oldResult = impRes.body.results.find((r) => r.key === oldItem.key)
      const freshResult = impRes.body.results.find((r) => r.key === freshItem.key)
      assert.equal(oldResult.lastActivityAt, oldIso)

      const stateOnDisk = JSON.parse(await readFile(join(dshHome, 'task-sidebar-state.json'), 'utf8'))
      assert.equal(stateOnDisk.sessions[oldResult.targetSessionId]?.settledAt, oldIso)
      assert.equal(stateOnDisk.sessions[freshResult.targetSessionId], undefined)

      // Rejects symlinked task-sidebar-state.json
      const symlinkHome = join(root, 'symlink-home')
      await mkdir(symlinkHome, { recursive: true })
      const decoy = join(root, 'decoy.json')
      await writeFile(decoy, '{}', 'utf8')
      await symlink(decoy, join(symlinkHome, 'task-sidebar-state.json'))
      await assert.rejects(
        () => persistSettleTargetsToTaskSidebarState(symlinkHome, [{ sessionId: 'x', settledAt: oldIso }]),
        /symlink/i,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('Important 6: shared cross-plugin state lock achieves 20/20 zero-loss concurrent writes and exact +2 revision per round', async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const sidebarStore = new TaskSidebarStateStore(dshHome)
      const applySidebarWithRetry = async (sid) => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const cur = await sidebarStore.getState()
          const res = await sidebarStore.applyPatch({
            baseRevision: cur.revision,
            sessions: { [sid]: { snoozedUntil: 'inf', settledAt: null } },
          })
          if (res.status === 'ok') return res.state
          assert.equal(res.status, 'conflict')
        }
        throw new Error(`sidebar patch exhausted retries for ${sid}`)
      }

      for (let round = 0; round < 20; round += 1) {
        const before = await sidebarStore.getState()
        const impSid = `imported-r${round}`
        const sbSid = `sidebar-r${round}`
        const settledAt = new Date(Date.UTC(2026, 0, 1 + round, 12, 0, 0)).toISOString()

        // Alternate launch order across rounds to stress both interleavings
        if (round % 2 === 0) {
          await Promise.all([
            persistSettleTargetsToTaskSidebarState(dshHome, [{ sessionId: impSid, settledAt }]),
            applySidebarWithRetry(sbSid),
          ])
        } else {
          await Promise.all([
            applySidebarWithRetry(sbSid),
            persistSettleTargetsToTaskSidebarState(dshHome, [{ sessionId: impSid, settledAt }]),
          ])
        }

        const diskState = JSON.parse(await readFile(join(dshHome, 'task-sidebar-state.json'), 'utf8'))
        assert.equal(
          diskState.revision,
          before.revision + 2,
          `round ${round}: revision must advance by exactly +2 (got ${diskState.revision}, before ${before.revision})`,
        )
        assert.equal(diskState.sessions[impSid]?.settledAt, settledAt, `round ${round}: session-import write lost`)
        assert.equal(diskState.sessions[sbSid]?.snoozedUntil, 'inf', `round ${round}: task-sidebar write lost`)
      }

      const finalState = JSON.parse(await readFile(join(dshHome, 'task-sidebar-state.json'), 'utf8'))
      assert.equal(finalState.revision, 40)
      assert.equal(Object.keys(finalState.sessions).length, 40)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('Important 7: appended sessions obey global activity-window policy and per-row overrides (settling & unsettling)', async () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0)
    const oldMs = now - 25 * MS_PER_DAY
    const freshMs = now - 2 * MS_PER_DAY
    const oldIso = new Date(oldMs).toISOString()
    const freshIso = new Date(freshMs).toISOString()

    const scannedItems = [
      { key: 'app-old', status: 'appendable', updatedAt: oldMs },
      { key: 'app-fresh', status: 'appendable', updatedAt: freshMs },
      { key: 'imp-old', status: 'new', updatedAt: oldMs },
    ]
    const results = [
      { key: 'app-old', action: 'appended', targetSessionId: 'sid-app-old', lastActivityAt: oldIso },
      { key: 'app-fresh', action: 'appended', targetSessionId: 'sid-app-fresh', lastActivityAt: freshIso },
      { key: 'imp-old', action: 'imported', targetSessionId: 'sid-imp-old', lastActivityAt: oldIso },
    ]

    // 1. Default 7d policy: old appended -> settled with historical lastActivityAt; fresh appended -> kept active & unsettled
    const defaultPlan = buildPostImportSettlementPlan(
      results,
      scannedItems,
      policyFromPreset('7d'),
      {},
      now,
      now,
    )
    assert.deepEqual(defaultPlan.settleTargets, [
      { sessionId: 'sid-app-old', settledAt: oldIso },
      { sessionId: 'sid-imp-old', settledAt: oldIso },
    ])
    assert.deepEqual(defaultPlan.unsettleSessionIds, ['sid-app-fresh'])
    assert.equal(defaultPlan.keptActiveCount, 1)

    // 2. Per-row manual overrides flip BOTH appended items cleanly
    const overridePlan = buildPostImportSettlementPlan(
      results,
      scannedItems,
      policyFromPreset('7d'),
      { 'app-old': 'active', 'app-fresh': 'settled' },
      now,
      now,
    )
    assert.deepEqual(overridePlan.settleTargets, [
      { sessionId: 'sid-app-fresh', settledAt: freshIso },
      { sessionId: 'sid-imp-old', settledAt: oldIso },
    ])
    assert.deepEqual(overridePlan.unsettleSessionIds, ['sid-app-old'])
    assert.equal(overridePlan.keptActiveCount, 1)

    // 3. settleImportedSessionsInTaskSidebar sends both settled targets and unsettled clears in one PATCH
    const patches = []
    const mockFetch = async (_url, init) => {
      if (init?.method === 'GET') return { ok: true, status: 200, json: async () => ({ revision: 7 }) }
      patches.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => ({ revision: 8 }) }
    }
    const count = await settleImportedSessionsInTaskSidebar(
      overridePlan.settleTargets,
      mockFetch,
      overridePlan.unsettleSessionIds,
    )
    assert.equal(count, 2)
    assert.deepEqual(patches[0].sessions['sid-app-fresh'], { snoozedUntil: null, settledAt: freshIso })
    assert.deepEqual(patches[0].sessions['sid-app-old'], { snoozedUntil: null, settledAt: null })
  })

  it('Important 8: invalid custom settle days ("", "0", "366", "-1", "abc") block import button, guard submission, hide stale stats and cancel debounce on unmount', async t => {
    for (const bad of ['', '0', '366', '-1', 'abc', '7.5']) {
      assert.equal(isCustomDaysInputInvalid('custom', bad), true, `expected ${JSON.stringify(bad)} invalid in custom mode`)
      assert.equal(
        canExecuteSessionImport({ importing: false, selectedCount: 3, settlePreset: 'custom', customDaysInput: bad }),
        false,
        `expected import blocked for custom days ${JSON.stringify(bad)}`,
      )
      // Non-custom presets are NOT blocked by a stale custom input
      assert.equal(isCustomDaysInputInvalid('7d', bad), false)
    }
    for (const good of ['1', '7', '365']) {
      assert.equal(isCustomDaysInputInvalid('custom', good), false)
      assert.equal(
        canExecuteSessionImport({ importing: false, selectedCount: 3, settlePreset: 'custom', customDaysInput: good }),
        true,
      )
    }

    // Mount the real client settings panel with a minimal React hook harness and verify live UI & guard
    let registeredPanel = null
    applyClient({
      slots: {
        inject(_name, factory) { factory() },
        register(spec, comp) {
          if (spec.name === 'settings.section') registeredPanel = comp
        },
      },
      locale: {
        getSnapshot: () => ({ active: 'zh' }),
        register() {},
      },
    })
    assert.ok(registeredPanel)

    const prevReact = globalThis.__DSH_TEST_REACT__
    const prevFetch = globalThis.fetch
    const states = []
    let cursor = 0
    const effects = []
    let fetchCalls = 0
    const walk = (node, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (Array.isArray(node)) {
        for (const item of node) walk(item, acc)
        return acc
      }
      acc.push(node)
      if (Array.isArray(node.children)) walk(node.children, acc)
      return acc
    }
    globalThis.fetch = async () => {
      fetchCalls += 1
      return { ok: true, status: 200, json: async () => ({ ok: true, results: [], summary: {} }) }
    }
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat() }
      },
      useState(init) {
        const idx = cursor++
        if (idx >= states.length) {
          states.push(typeof init === 'function' ? init() : init)
        }
        return [
          states[idx],
          (next) => {
            states[idx] = typeof next === 'function' ? next(states[idx]) : next
          },
        ]
      },
      useMemo(fn) { return fn() },
      useRef(init) {
        const idx = cursor++
        if (idx >= states.length) states.push({ current: init })
        return states[idx]
      },
      useEffect(effect) { effects.push(effect) },
      useCallback(fn) { return fn },
    }

    try {
      const renderPanel = () => {
        cursor = 0
        // Unwrap error boundary to render InnerPanel directly
        const outer = registeredPanel()
        return outer.props.renderChild(0).type()
      }

      // First render to initialize hooks, then select a mock item via state & click custom preset
      let tree = renderPanel()
      // Seed a scanResult with 1 actionable item and select it (indices: scanResult=1, selectedKeys=6)
      states[1] = {
        items: [{ key: 'k1', source: 'pi', title: 'Test', status: 'new', updatedAt: Date.now(), messageCount: 2 }],
        warnings: [],
        countsBySource: { pi: 1 },
        countsByStatus: { new: 1, appendable: 0, imported: 0 },
      }
      states[6] = new Set(['k1'])
      tree = renderPanel()
      let nodes = walk(tree)

      const customPill = nodes.find((n) => n.props?.['data-settle-preset'] === 'custom')
      assert.ok(customPill)
      customPill.props.onClick()
      tree = renderPanel()
      nodes = walk(tree)

      for (const bad of ['', '0', '366', '-1', 'abc']) {
        const child = nodes.find(n => n.type?.name === 'DaysInput')
        const inputEl = child.type(child.props)
        assert.ok(inputEl)
        inputEl.props.onChange({ target: { value: bad } })
        tree = renderPanel()
        nodes = walk(tree)

        const submitBtn = nodes.find((n) => n.props?.['data-import-submit'] === 'true')
        assert.ok(submitBtn)
        assert.equal(submitBtn.props.disabled, true, `submit button must be disabled for ${JSON.stringify(bad)}`)
        assert.equal(submitBtn.props['data-invalid-custom-days'], 'true')

        const statsEl = nodes.find((n) => n.props?.['data-settle-policy-stats'] === 'true')
        assert.equal(statsEl.props['data-invalid'], 'true')
        assert.equal(statsEl.children.join(''), SESSION_IMPORT_MESSAGES.zh['policy.customInvalid'])

        // Directly invoking onClick MUST still be blocked by handleImport hard guard (zero fetch calls)
        await submitBtn.props.onClick()
        assert.equal(fetchCalls, 0, 'invalid input must not submit')
      }

      const items = Array.from({ length: 65 }, (_, i) => ({
        key: 'pi:' + i, source: 'pi', title: 'Test', status: 'new', updatedAt: 1700000000000, messageCount: 2,
      }))
      states[1] = { ...states[1], items, countsByStatus: { new: 65, appendable: 0, imported: 0 } }
      states[6] = new Set(items.map(it => it.key))
      nodes.find(n => n.props?.['data-settle-preset'] === '7d').props.onClick()
      nodes = walk(renderPanel())
      const rows = () => nodes.filter(n => n.type?.name === 'SessionRow').length
      assert.equal(rows(), 20)
      nodes.find(n => n.children.includes('平铺列表')).props.onClick()
      nodes = walk(renderPanel())
      assert.equal(rows(), 50)
      nodes.find(n => n.children.includes('展开全部')).props.onClick()
      nodes = walk(renderPanel())
      assert.equal(rows(), 65)
      const requests = []
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        requests.push({ url, body })
        return Response.json({ ok: true, results: body.keys.map(key => ({ key, targetSessionId: key, action: 'imported', totalMessages: 2 })),
          summary: { imported: 65 }, settledCount: 65 })
      }
      nodes.find(n => n.props?.['data-import-submit']).props.onClick()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(requests.length, 1)
      assert.match(requests[0].url, /session-import\/import$/)
      assert.equal(requests[0].body.keys.length, 65)
      assert.equal(requests[0].body.settleTargets.length, 65)
      assert.equal(states[1].countsByStatus.imported, 65)
      assert.equal(states[6].size, 0)

      // Mount the effects once, then leave settings before the 180 ms debounce.
      effects.length = 0
      customPill.props.onClick()
      const days = walk(renderPanel()).find(n => n.type?.name === 'DaysInput')
      const cleanups = effects.map(effect => effect())
      await new Promise(resolve => setImmediate(resolve))
      t.mock.timers.enable({ apis: ['setTimeout'] })
      days.props.onValue('42')
      const beforeUnmount = states.slice()
      for (const cleanup of cleanups) cleanup?.()
      t.mock.timers.tick(200)
      assert.deepEqual(states, beforeUnmount)
    } finally {
      if (prevReact === undefined) delete globalThis.__DSH_TEST_REACT__
      else globalThis.__DSH_TEST_REACT__ = prevReact
      globalThis.fetch = prevFetch
    }
  })
})

function sampleSession(n, cwd) {
  return {
    source: 'pi', sourceSessionId: 'test-' + n, title: 'Session ' + n, cwd,
    createdAt: 1700000000000, updatedAt: 1700000000100, sourcePaths: [],
    messages: [{ role: 'user', content: 'Hello ' + n, timestamp: 1700000000000 }],
  }
}

it('retries only failed attachment and reimports after physical deletion', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  try {
    let attempts = 0
    const engine = new SessionImportEngine([{ id: 'pi', scan: async () => [sampleSession(1, homeDir)] }])
    const opts = { dshHome, homeDir, sources: ['pi'], env: {}, fixedDrives: [] }
    const hostPersistence = { async attachSession() { if (++attempts === 1) throw new Error('workspace unavailable') } }
    const scan = await engine.scan(opts)
    const key = scan.items[0].key
    const first = await engine.importSessions({ dshHome, hostPersistence })
    assert.equal(first.summary.failed, 1)
    const entry = (await loadDedupIndex(dshHome)).entries[key]
    assert.equal(entry.pendingAttach, true)
    assert.equal(entry.targetSessionId, first.results[0].targetSessionId)
    assert.equal((await engine.scan(opts)).items[0].status, 'new')
    const retry = await engine.importSessions({ dshHome, hostPersistence })
    assert.equal(retry.summary.imported, 1)
    assert.equal(retry.results[0].targetSessionId, entry.targetSessionId)
    assert.equal(attempts, 2)
    assert.equal((await readdir(join(dshHome, 'sessions'), { recursive: true })).filter(p => p.endsWith('.zstd')).length, 1)
    assert.equal((await engine.scan(opts)).items[0].status, 'imported')
    await rm(retry.results[0].artifactPath)
    assert.equal((await engine.scan(opts)).items[0].status, 'new')
    const again = await engine.importSessions({ dshHome, hostPersistence })
    assert.equal(again.summary.imported, 1)
    assert.equal(again.summary.skipped, 0)
    assert.equal(attempts, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('bounds workspace probes, directory enumerations and index checkpoints for 20 projects / 50 sessions', async t => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const fs = (await import('node:fs')).default
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const workspaces = Array.from({ length: 20 }, (_, i) => ({ id: String(i), path: join(homeDir, 'project-' + i) }))
  const sessions = Array.from({ length: 50 }, (_, i) => sampleSession(i, workspaces[i % 20].path))
  const engine = new SessionImportEngine([{ id: 'pi', scan: async () => sessions }])
  const originals = []
  let reads = 0, writes = 0, probes = 0
  const track = (obj, prop, count) => {
    const fn = obj[prop]
    originals.push(() => { obj[prop] = fn })
    obj[prop] = Object.assign((...args) => { count(...args); return fn(...args) }, fn)
  }
  try {
    for (const ws of workspaces) await mkdir(ws.path, { recursive: true })
    track(fsp, 'readdir', () => reads++)
    track(fsp, 'rename', (_, dest) => { if (dest.endsWith('session-import-index.json')) writes++ })
    for (const name of ['lstatSync', 'realpathSync']) track(fs, name, () => probes++)
    syncBuiltinESMExports()
    const scan = await engine.scan({ homeDir, dshHome, env: {}, fixedDrives: [], existingWorkspaces: workspaces })
    assert.equal(scan.items.length, 50)
    assert.ok(probes < 50, String(probes))
    reads = 0
    const result = await engine.importSessions({ dshHome })
    assert.equal(result.summary.imported, 50)
    assert.equal(writes, 3)
    assert.equal((await engine.importSessions({ dshHome })).summary.skipped, 50)
    assert.equal(writes, 3)
    assert.ok(reads < 100, String(reads))
    t.diagnostic(JSON.stringify({ probes, reads, writes }))
  } finally {
    originals.forEach(fn => fn())
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('skips live v4 decompression but validates explicitly selected archives', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  try {
    const engine = new SessionImportEngine()
    const dir = join(dshHome, 'sessions', '_no-cwd', 'live')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'invalid compressed frame')
    const opts = { dshHome, homeDir, env: {}, sources: ['dsh'], fixedDrives: [] }
    assert.equal((await engine.scan(opts)).warnings.length, 0)
    assert.equal((await engine.scan({ ...opts, customDir: dir })).warnings.length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('projects only successful items, retaining failed rows for retry', async () => {
  const { projectImportResult } = await import('../src/client/index.ts')
  const scan = { countsByStatus: { new: 1, appendable: 1, imported: 0 }, items: [{ key: 'a', status: 'new' }, { key: 'b', status: 'appendable' }] }
  const next = projectImportResult(scan, { results: [
    { key: 'a', action: 'failed' }, { key: 'b', action: 'appended', targetSessionId: 'real', totalMessages: 7 },
  ] })
  assert.deepEqual(next.countsByStatus, { new: 1, appendable: 0, imported: 1 })
  assert.equal(next.items[0], scan.items[0])
  assert.equal(next.items[1].existingCount, 7)
  assert.equal(next.items[1].targetSessionId, 'real')
})

it('reuses a new parent workspace for a child in the same batch before registry refresh', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { Readable } = await import('node:stream')
  const created = [], attached = [], headers = []
  let handler
  const dispose = apply({
    webServer: { register(r) { handler = r.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    sessionPersistence: { async createSession(header) { headers.push(header) } },
    workspaceRegistry: {
      list: () => [],
      async resolveByPath() {},
      async create(path) {
        created.push(path)
        return { id: 'ws-' + created.length, path: path + '/', async attachSession(id) { attached.push(id) } }
      },
    },
  }, { dshHome })
  const post = async (url, data) => {
    const req = Readable.from([Buffer.from(JSON.stringify(data))])
    req.method = 'POST'
    req.url = url
    req.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
    let body
    await handler(req, { writeHead(code) { assert.equal(code, 200) }, end(raw) { body = JSON.parse(raw) } })
    return body
  }
  try {
    const parent = join(homeDir, 'project')
    const child = join(parent, 'child')
    await mkdir(child, { recursive: true })
    for (const [id, cwd] of [['parent', parent], ['child', child]]) {
      await writeFile(join(homeDir, 'rollout-' + id + '.jsonl'), [
        { type: 'session_meta', timestamp: 1735006000000, payload: { id, cwd } },
        { type: 'response_item', timestamp: 1735006001000, payload: {
          type: 'message', role: 'user', content: [{ type: 'input_text', text: id }],
        } },
      ].map(item => JSON.stringify(item)).join('\n') + '\n')
    }
    const { items } = await post(API_SCAN_PATH, { sources: ['codex'], customDir: homeDir })
    const keys = [parent, child].map(path => items.find(item => item.cwd === path).key)
    const result = await post(API_IMPORT_PATH, { keys })
    assert.equal(result.summary.imported, 2)
    const canonical = await realpath(parent)
    assert.deepEqual(created, [canonical])
    assert.deepEqual(headers.map(h => h.cwd), [canonical, canonical])
    assert.deepEqual(attached, result.results.map(r => r.targetSessionId))
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('publishes exclusively without hard links and never overwrites an existing session', async t => {
  const { root, dshHome } = await makeTempSandbox()
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const link = t.mock.method(fs, 'link', async () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }) })
  syncBuiltinESMExports()
  try {
    const params = { dshHome, session: sampleSession(1), targetSessionId: 'exclusive', compression: 'zstd' }
    const { artifactPath } = await persistNewV4Session(params)
    assert.equal((await readV4SessionFile(artifactPath)).header.id, 'exclusive')
    const bytes = await readFile(artifactPath)
    await assert.rejects(persistNewV4Session({ ...params, session: sampleSession(2) }), { code: 'EEXIST' })
    assert.equal(link.mock.callCount(), 2)
    assert.deepEqual(await readFile(artifactPath), bytes)
    assert.ok(!(await readdir(dshHome, { recursive: true })).some(path => path.includes('.tmp-')))
  } finally {
    link.mock.restore()
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('adopts a mounted session without a dedup record and appends only subsequent messages', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  try {
    const session = sampleSession(1)
    const engine = new SessionImportEngine([{ id: 'pi', scan: async () => [session] }])
    const hasSession = async () => true
    const scan = async () => (await engine.scan({ dshHome, homeDir, sources: ['pi'], env: {}, fixedDrives: [], hasSession })).items[0]
    const appended = []
    const opts = { dshHome, hostPersistence: { hasSession, async appendEvents(id, events) { appended.push(...events) } } }
    assert.equal((await scan()).status, 'new')
    const adopted = (await engine.importSessions(opts)).results[0]
    assert.equal(adopted.action, 'skipped')
    const item = await scan()
    assert.equal(item.status, 'imported')
    assert.equal(item.targetSessionId, adopted.targetSessionId)
    session.messages.push(...sampleSession(2).messages)
    assert.equal((await scan()).status, 'appendable')
    assert.equal((await engine.importSessions(opts)).results[0].addedMessages, 1)
    assert.equal(appended.filter(e => e.type === 'user/message').length, 1)
    assert.equal((await scan()).status, 'imported')
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const rewritten of [false, true]) {
  it('recovers pending attachment before ' + (rewritten ? 'forking rewritten history' : 'appending new messages'), async () => {
    const { root, dshHome } = await makeTempSandbox()
    try {
      const engine = new SessionImportEngine()
      const session = sampleSession(1)
      const calls = []
      const hostPersistence = { async attachSession(id, meta) {
        calls.push(id)
        if (calls.length === 1) throw new Error('offline')
        if (calls.length === 2) assert.doesNotMatch(JSON.stringify(await readV4SessionFile(meta.artifactPath)), /Hello 2/)
      } }
      const run = async () => (await engine.importSessions({ dshHome, hostPersistence }, [session])).results[0]
      const first = await run()
      assert.equal(first.action, 'failed')
      if (rewritten) session.messages.length = 0
      session.messages.push(...sampleSession(2).messages)
      const retry = await run()
      assert.equal(retry.action, rewritten ? 'imported' : 'appended')
      assert.equal(retry.addedMessages, 1)
      assert.equal(retry.targetSessionId === first.targetSessionId, !rewritten)
      assert.deepEqual(calls, [first.targetSessionId, first.targetSessionId, ...(rewritten ? [retry.targetSessionId] : [])])
      assert.match(JSON.stringify(await readV4SessionFile(retry.artifactPath)), /Hello 2/)
      assert.equal((await run()).action, 'skipped')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

it('persists pendingAttach checkpoint inside onPersisted before attachSession so crash before batch flush never duplicates sessions', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const crashedHome = join(root, 'crashed-dsh-home')
  try {
    const session = sampleSession(42, homeDir)
    const key = `pi:${session.sourceSessionId}`
    let persistedIdBeforeAttach = null

    const engine1 = new SessionImportEngine()
    const hostBeforeCrash = {
      async attachSession(id) {
        // Snapshot disk state BEFORE attachSession completes (simulating SIGKILL prior to
        // attach completion / catch block / batch-end checkpoint flush).
        const onDisk = await loadDedupIndex(dshHome)
        assert.equal(onDisk.entries[key]?.pendingAttach, true, 'onPersisted must flush pendingAttach=true before attachSession')
        assert.equal(onDisk.entries[key]?.targetSessionId, id)
        persistedIdBeforeAttach = id
        await cp(dshHome, crashedHome, { recursive: true })
      },
    }

    const first = await engine1.importSessions({ dshHome, hostPersistence: hostBeforeCrash }, [session])
    assert.equal(first.summary.imported, 1)
    assert.equal((await loadDedupIndex(dshHome)).entries[key]?.pendingAttach, false, 'normal completion must clear pendingAttach on disk')

    // Now restart a brand-new engine against the pre-attach crash snapshot (which never ran catch or batch-end flush)
    const crashedIndex = await loadDedupIndex(crashedHome)
    assert.equal(crashedIndex.entries[key]?.pendingAttach, true)
    assert.equal(crashedIndex.entries[key]?.targetSessionId, persistedIdBeforeAttach)

    const attachedAfterRestart = []
    const engine2 = new SessionImportEngine()
    const retry = await engine2.importSessions(
      {
        dshHome: crashedHome,
        hostPersistence: {
          async attachSession(id) {
            attachedAfterRestart.push(id)
          },
        },
      },
      [session],
    )
    assert.equal(retry.summary.imported, 1)
    assert.equal(retry.results[0].targetSessionId, persistedIdBeforeAttach)
    assert.deepEqual(attachedAfterRestart, [persistedIdBeforeAttach])

    // Strictly 1 v4 session artifact on disk (zero duplicate sessions!)
    const artifacts = (await readdir(join(crashedHome, 'sessions'), { recursive: true }))
      .filter((p) => String(p).endsWith('.zstd'))
    assert.equal(artifacts.length, 1)
    assert.equal((await loadDedupIndex(crashedHome)).entries[key]?.pendingAttach, false)

    // Subsequent retry is idempotently skipped
    const third = await engine2.importSessions(
      {
        dshHome: crashedHome,
        hostPersistence: {
          async attachSession(id) {
            attachedAfterRestart.push(id)
          },
        },
      },
      [session],
    )
    assert.equal(third.summary.skipped, 1)
    assert.deepEqual(attachedAfterRestart, [persistedIdBeforeAttach])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: shared traversal eliminates 5x duplicate open/realpath/lstat and LRU summary cache yields 0 opens on repeat scan', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const { SummaryLruCache } = await import('../src/index.ts')
  const originals = []
  let openCount = 0
  let realpathCount = 0
  let lstatCount = 0
  const track = (prop, cb) => {
    const orig = fsp[prop]
    originals.push(() => { fsp[prop] = orig })
    fsp[prop] = Object.assign((...args) => { cb(...args); return orig(...args) }, orig)
  }

  try {
    const sharedDir = join(root, 'shared-50')
    await mkdir(sharedDir, { recursive: true })
    for (let i = 0; i < 50; i += 1) {
      const lines = [
        JSON.stringify({ type: 'session_meta', timestamp: 1735100000000 + i * 1000, payload: { id: `cx-s-${i}`, cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735100000100 + i * 1000, payload: { type: 'user_message', message: `Question number ${i} about performance` } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735100000200 + i * 1000, payload: { type: 'agent_message', message: `Answer number ${i}` } }),
      ]
      await writeFile(join(sharedDir, `rollout-${String(i).padStart(3, '0')}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
    }

    const engine = new SessionImportEngine()
    track('open', () => { openCount += 1 })
    track('realpath', () => { realpathCount += 1 })
    track('lstat', () => { lstatCount += 1 })
    syncBuiltinESMExports()

    // First scan across ALL 7 sources on a shared customDir (in-process mode to instrument fs/promises directly)
    const first = await engine.scan({ dshHome, homeDir, env: {}, customDir: sharedDir, useWorker: false })
    assert.equal(first.items.length, 50)
    assert.equal(first.cacheHits, 0)
    // Previously 50 files x 5 providers = 250 open, ~1000 realpath, ~600 lstat.
    assert.ok(openCount <= 55, `Expected <= 55 opens (1x), got ${openCount}`)
    assert.ok(realpathCount <= 15, `Expected <= 15 realpath calls, got ${realpathCount}`)
    assert.ok(lstatCount <= 60, `Expected <= 60 lstat calls, got ${lstatCount}`)

    // Second scan hits LRU summary cache -> 0 file opens!
    openCount = 0
    const second = await engine.scan({ dshHome, homeDir, env: {}, customDir: sharedDir, useWorker: false })
    assert.equal(second.items.length, 50)
    assert.equal(second.cacheHits, 50)
    assert.equal(openCount, 0, `Expected 0 opens on cache hit, got ${openCount}`)

    // Mutate 1 file -> invalidates only that 1 entry
    await writeFile(
      join(sharedDir, 'rollout-000.jsonl'),
      `${JSON.stringify({ type: 'event_msg', timestamp: 1735100999000, payload: { type: 'user_message', message: 'Follow-up turn' } })}\n`,
      { flag: 'a' },
    )
    openCount = 0
    const third = await engine.scan({ dshHome, homeDir, env: {}, customDir: sharedDir, useWorker: false })
    assert.equal(third.cacheHits, 49)
    assert.equal(openCount, 1)

    // Switch dshHome -> automatically invalidates cache
    const altDshHome = join(root, 'alt-dsh-home')
    await mkdir(altDshHome, { recursive: true })
    openCount = 0
    const fourth = await engine.scan({ dshHome: altDshHome, homeDir, env: {}, customDir: sharedDir, useWorker: false })
    assert.equal(fourth.cacheHits, 0)
    assert.equal(fourth.items.length, 50)

    // LRU cap eviction check
    const lru = new SummaryLruCache(2)
    const id = { size: 10, mtimeNs: 1n, dev: 1n, ino: 1n }
    lru.set('/a', id, 'A')
    lru.set('/b', id, 'B')
    assert.equal(lru.get('/a', id)?.payload, 'A') // /a becomes MRU
    lru.set('/c', id, 'C') // evicts /b
    assert.equal(lru.get('/b', id), undefined)
    assert.equal(lru.get('/a', id)?.payload, 'A')
    assert.equal(lru.get('/c', id)?.payload, 'C')

    await engine.dispose()
  } finally {
    originals.forEach((fn) => fn())
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: two-phase lazy scan handles >128 KiB JSONL via head/tail windows and imports & appends accurately on demand', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  try {
    const dir = join(root, 'large-codex')
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, 'rollout-big.jsonl')
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: 1735200000000, payload: { id: 'cx-big', cwd: homeDir } }),
    ]
    // Build > 256 KiB JSONL (~600 messages)
    const pad = 'x'.repeat(350)
    for (let i = 0; i < 300; i += 1) {
      lines.push(JSON.stringify({
        type: 'event_msg',
        timestamp: 1735200001000 + i * 2000,
        payload: { type: 'user_message', message: i === 0 ? 'Analyze large session lazy scan' : `User turn ${i} ${pad}` },
      }))
      lines.push(JSON.stringify({
        type: 'event_msg',
        timestamp: 1735200002000 + i * 2000,
        payload: { type: 'agent_message', message: `Assistant reply ${i} ${pad}` },
      }))
    }
    await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8')

    const engine = new SessionImportEngine()
    const scan1 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir })
    assert.equal(scan1.items.length, 1)
    assert.equal(scan1.items[0].title, 'Analyze large session lazy scan')
    assert.equal(scan1.items[0].messageCount, 600)
    assert.equal(scan1.items[0].status, 'new')

    // Phase-2 on-demand import parses all 600 messages and writes dedup source metadata
    const imp1 = await engine.importSessions({ dshHome, keys: [scan1.items[0].key] })
    assert.equal(imp1.summary.imported, 1)
    assert.equal(imp1.results[0].addedMessages, 600)
    const idx = await loadDedupIndex(dshHome)
    assert.ok(idx.entries[scan1.items[0].key].sourceSize > 128 * 1024)
    assert.ok(idx.entries[scan1.items[0].key].headSignature)

    // Repeat scan classifies unchanged large file as imported without false positive
    const scan2 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir })
    assert.equal(scan2.items[0].status, 'imported')

    // Append 2 new messages -> accurately classifies as appendable and appends ONLY 2 messages
    const extra = [
      JSON.stringify({ type: 'event_msg', timestamp: 1735209000000, payload: { type: 'user_message', message: 'Late follow-up' } }),
      JSON.stringify({ type: 'event_msg', timestamp: 1735209001000, payload: { type: 'agent_message', message: 'Late response' } }),
    ]
    await writeFile(filePath, `${extra.join('\n')}\n`, { flag: 'a' })
    const scan3 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir })
    assert.equal(scan3.items[0].status, 'appendable')
    assert.equal(scan3.items[0].messageCount, 602)

    const imp2 = await engine.importSessions({ dshHome, keys: [scan3.items[0].key] })
    assert.equal(imp2.summary.appended, 1)
    assert.equal(imp2.results[0].addedMessages, 2)
    assert.equal(imp2.results[0].totalMessages, 602)

    await engine.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: SQLite batched scanning (OpenCode & Pi Desktop) handles unindexed tables without N+1 amplification', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { DatabaseSync } = await import('node:sqlite')
  const { loadOpenCodeSessions } = await import('../src/providers/opencode.ts')
  const { loadPiDesktopSessions } = await import('../src/providers/pi-desktop.ts')
  try {
    const dbDir = join(root, 'sqlite-batch')
    await mkdir(dbDir, { recursive: true })
    const ocDbPath = join(dbDir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    // Intentionally NO secondary indexes on message.session_id or part.message_id
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
    `)
    const insS = ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)')
    const insM = ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    const insP = ocDb.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
    ocDb.exec('BEGIN')
    for (let s = 0; s < 60; s += 1) {
      const sid = `oc-s-${s}`
      insS.run(sid, null, `OC Session ${s}`, homeDir, 1735300000000 + s * 1000, 1735300000500 + s * 1000)
      for (let m = 0; m < 10; m += 1) {
        const mid = `m-${s}-${m}`
        const role = m % 2 === 0 ? 'user' : 'assistant'
        insM.run(mid, sid, role, 'chat', JSON.stringify({ role }), 1735300000000 + s * 1000 + m * 10)
        insP.run(`p-${s}-${m}`, mid, 'text', JSON.stringify({ type: 'text', text: `${role} msg ${s}:${m}` }), 1735300000000 + s * 1000 + m * 10)
      }
      // Subagent child session should be ignored
      insS.run(`oc-child-${s}`, sid, 'child', homeDir, 1735300000000, 1735300000100)
    }
    ocDb.exec('COMMIT')
    ocDb.close()

    const pdDbPath = join(dbDir, 'pi-desktop.sqlite')
    const pdDb = new DatabaseSync(pdDbPath)
    pdDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, task_type TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER, seq INTEGER);
    `)
    const insPs = pdDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)')
    const insPm = pdDb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)')
    pdDb.exec('BEGIN')
    for (let s = 0; s < 30; s += 1) {
      const sid = `pd-s-${s}`
      insPs.run(sid, `PD Session ${s}`, homeDir, 'main', 1735310000000 + s * 1000, 1735310000500 + s * 1000)
      insPm.run(`pm-${s}-0`, sid, 'user', `Hello desktop ${s}`, 1735310000000 + s * 1000, 0)
      insPm.run(`pm-${s}-1`, sid, 'assistant', `Reply desktop ${s}`, 1735310000100 + s * 1000, 1)
    }
    insPs.run('pd-sub-0', 'Sub', homeDir, 'subagent_child', 1735310000000, 1735310000100)
    pdDb.exec('COMMIT')
    pdDb.close()

    const engine = new SessionImportEngine()
    const scan = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode', 'pi-desktop'], customDir: dbDir })
    assert.equal(scan.countsBySource.opencode, 60)
    assert.equal(scan.countsBySource['pi-desktop'], 30)
    assert.equal(scan.items.find((i) => i.sourceSessionId === 'oc-s-0')?.messageCount, 10)
    assert.equal(scan.items.find((i) => i.sourceSessionId === 'pd-s-0')?.messageCount, 2)

    // Phase-2 selective batch load fetches only requested session IDs
    const loadedOc = await loadOpenCodeSessions(ocDbPath, { sessionIds: ['oc-s-0', 'oc-s-5'] })
    assert.equal(loadedOc.length, 2)
    assert.equal(loadedOc[0].messages.length, 10)
    const loadedPd = await loadPiDesktopSessions(pdDbPath, { sessionIds: ['pd-s-1'] })
    assert.equal(loadedPd.length, 1)
    assert.equal(loadedPd[0].messages.length, 2)

    // Full import of selected keys from both SQLite sources
    const imp = await engine.importSessions({ dshHome, keys: ['opencode:oc-s-0', 'pi-desktop:pd-s-0'] })
    assert.equal(imp.summary.imported, 2)

    await engine.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: Node Worker runs cleanly from compiled lib/*.js bundle and cancels via AbortSignal + HTTP progress/cancel routes', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { stripTypeScriptTypes } = await import('node:module')
  const { dirname, resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { Readable } = await import('node:stream')
  const {
    API_SCAN_PROGRESS_PATH,
    API_SCAN_CANCEL_PATH,
    ScanAbortedError,
  } = await import('../src/index.ts')
  try {
    // 1. Compile plugins/session-import/src -> temp lib/ using exact build_runtime.py transform
    const srcRoot = resolve(import.meta.dirname, '..', 'src')
    const libRoot = join(root, 'compiled-pkg', 'lib')
    await mkdir(libRoot, { recursive: true })
    await writeFile(join(root, 'compiled-pkg', 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
    async function stripTree(dir) {
      for (const ent of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name)
        if (ent.isDirectory()) {
          await stripTree(full)
        } else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
          const rel = full.slice(srcRoot.length + 1).replace(/\.ts$/, '.js')
          const target = join(libRoot, rel)
          await mkdir(dirname(target), { recursive: true })
          const raw = await readFile(full, 'utf8')
          const out = stripTypeScriptTypes(raw).replace(/((?:from|import)\s+['"][^'"]+)\.ts(['"])/g, '$1.js$2')
          await writeFile(target, out, 'utf8')
        }
      }
    }
    await stripTree(srcRoot)

    const sampleDir = join(root, 'worker-fixtures')
    await mkdir(sampleDir, { recursive: true })
    await writeFile(
      join(sampleDir, 'rollout-w1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735400000000, payload: { id: 'w-1', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735400001000, payload: { type: 'user_message', message: 'Worker compiled lib check' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    const compiledMod = await import(pathToFileURL(join(libRoot, 'index.js')).href)
    const workerUrl = compiledMod.resolveScanWorkerUrl()
    assert.ok(workerUrl && workerUrl.href.endsWith('/scan-worker.js'), `Expected compiled scan-worker.js, got ${workerUrl?.href}`)

    const compiledEngine = new compiledMod.SessionImportEngine()
    const phases = []
    const res = await compiledEngine.scan({
      dshHome,
      homeDir,
      env: {},
      customDir: sampleDir,
      useWorker: true,
      onProgress: (p) => phases.push(p.phase),
    })
    assert.equal(res.items.length, 1)
    assert.equal(res.items[0].title, 'Worker compiled lib check')
    assert.ok(phases.includes('done'))
    await compiledEngine.dispose()

    // 2. AbortSignal cancels scan cleanly with ScanAbortedError
    const abortEngine = new SessionImportEngine()
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () => abortEngine.scan({ dshHome, homeDir, env: {}, customDir: sampleDir, signal: ac.signal }),
      (err) => err instanceof ScanAbortedError,
    )
    await abortEngine.dispose()

    // 3. HTTP /scan/progress and /scan/cancel enforce fail-closed owner admission
    let handler
    const dispose = apply(
      {
        webServer: { register(r) { handler = r.handler; return () => {} } },
        connection: {
          admit(req) {
            return req.headers['x-role'] === 'owner'
              ? { peer: { principal: { kind: 'owner' } } }
              : { rejection: 403 }
          },
        },
      },
      { dshHome },
    )
    try {
      const callRoute = async (method, url, headers = {}, bodyObj) => {
        const req = Readable.from(bodyObj ? [Buffer.from(JSON.stringify(bodyObj))] : [])
        req.method = method
        req.url = url
        req.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json', ...headers }
        let status = 0
        let raw = ''
        await handler(req, { writeHead(c) { status = c }, end(ch) { raw += ch ? String(ch) : '' } })
        return { status, body: JSON.parse(raw) }
      }

      // Unauthenticated progress/cancel MUST fail closed (403)
      assert.equal((await callRoute('GET', `${API_SCAN_PROGRESS_PATH}?scanId=s1`)).status, 403)
      assert.equal((await callRoute('POST', API_SCAN_CANCEL_PATH, {}, { scanId: 's1' })).status, 403)

      // Authenticated scan records progress (under both clientScanId and server snapshot credential) and cancel responds cleanly
      const scanRes = await callRoute('POST', API_SCAN_PATH, { 'x-role': 'owner' }, { scanId: 'test-scan-42', customDir: sampleDir })
      assert.equal(scanRes.status, 200)
      assert.notEqual(scanRes.body.scanId, 'test-scan-42', 'server must mint an independent snapshot credential')
      assert.match(scanRes.body.scanId, /^snap-\d+-[0-9a-f]{24}$/)
      const progClientRes = await callRoute('GET', `${API_SCAN_PROGRESS_PATH}?scanId=test-scan-42`, { 'x-role': 'owner' })
      assert.equal(progClientRes.status, 200)
      assert.equal(progClientRes.body.progress?.phase, 'done')
      const progSnapRes = await callRoute('GET', `${API_SCAN_PROGRESS_PATH}?scanId=${encodeURIComponent(scanRes.body.scanId)}`, { 'x-role': 'owner' })
      assert.equal(progSnapRes.status, 200)
      assert.equal(progSnapRes.body.progress?.phase, 'done')
      const cancelRes = await callRoute('POST', API_SCAN_CANCEL_PATH, { 'x-role': 'owner' }, { scanId: 'test-scan-42' })
      assert.equal(cancelRes.status, 200)
      assert.equal(cancelRes.body.cancelled, false)
    } finally {
      dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: Windows L4 drive probing enforces independent per-drive timeout budget without blocking healthy drives', async () => {
  const { root, homeDir } = await makeTempSandbox()
  try {
    const fastDriveDir = join(root, 'drive-e')
    const codexSessions = join(fastDriveDir, '.codex', 'sessions')
    await mkdir(codexSessions, { recursive: true })
    const timedOutDrives = []
    const t0 = performance.now()
    const hits = await probeNonSystemFixedDrives({
      fixedDrives: ['C:\\', 'D:\\', 'E:\\'],
      homeDir,
      env: { SystemDrive: 'C:' },
      driveTimeoutMs: 60,
      onDriveTimeout: (drive) => timedOutDrives.push(drive),
      driveRootMapper: (drive) => (drive === 'D:\\' ? join(root, 'drive-d') : fastDriveDir),
      probeDriveImpl: async (drive) => {
        if (drive === 'D:\\') {
          await new Promise((res) => {
            const timer = setTimeout(res, 600)
            timer.unref()
          })
          return [{ source: 'codex', path: join(root, 'drive-d', '.codex', 'sessions') }]
        }
        return [{ source: 'codex', path: codexSessions }]
      },
    })
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 350, `Expected slow drive timeout to return fast, took ${elapsedMs.toFixed(1)}ms`)
    assert.deepEqual(timedOutDrives, ['D:\\'])
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, codexSessions)
    assert.equal(hits[0].layer, 'L4')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('v0.2.4 Wave 2: frontend module-level scan cache hydrates instantly across remounts', async () => {
  const {
    buildClientScanCacheKey,
    clearClientScanCache,
    getCachedClientScan,
    setCachedClientScan,
  } = await import('../src/client/index.ts')
  clearClientScanCache()
  assert.equal(getCachedClientScan(), undefined)
  const key = buildClientScanCacheKey('/tmp/demo', [{ path: '/a', enabled: true, addedAt: 1 }], ['D:\\'])
  const sampleScan = {
    items: [],
    warnings: [],
    countsBySource: { pi: 0, omp: 0, 'pi-desktop': 0, opencode: 0, 'claude-code': 0, codex: 0, dsh: 0 },
    countsByStatus: { new: 0, appendable: 0, imported: 0 },
  }
  setCachedClientScan({
    cacheKey: key,
    customDir: '/tmp/demo',
    scanResult: sampleScan,
    selectedKeys: [],
    policyNowMs: 1735500000000,
    cachedAt: 1735500000000,
  })
  assert.equal(getCachedClientScan(key)?.customDir, '/tmp/demo')
  assert.equal(getCachedClientScan()?.cacheKey, key)
  clearClientScanCache()
  assert.equal(getCachedClientScan(), undefined)
})

it('B1 regression: oversized (>150 KiB) JSONL lines across all 5 boundary cases never silently drop sessions or messages', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { readV4SessionFile } = await import('../src/index.ts')
  const engine = new SessionImportEngine()
  try {
    const hugeUtf8 = '你好世界🚀'.repeat(20_000) // >200 KiB multi-byte UTF-8

    // Case 1: single oversized UTF-8 message (>150 KiB) -> must discover 1 session
    const dir1 = join(root, 'b1-case1')
    await mkdir(dir1, { recursive: true })
    await writeFile(
      join(dir1, 'rollout-001.jsonl'),
      `${JSON.stringify({ type: 'event_msg', timestamp: 1735600001000, payload: { type: 'user_message', message: hugeUtf8 } })}\n`,
      'utf8',
    )
    const r1 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir1, useWorker: false })
    assert.equal(r1.items.length, 1, 'Case 1: single oversized UTF-8 message must discover 1 session')
    assert.equal(r1.items[0].messageCount, 1)

    // Case 2: oversized session_meta (>150 KiB) -> must discover 1 session with exact ID
    const dir2 = join(root, 'b1-case2')
    await mkdir(dir2, { recursive: true })
    await writeFile(
      join(dir2, 'rollout-002.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735600002000, payload: { id: 'meta-huge-id', cwd: homeDir, extraBlob: 'x'.repeat(180_000) } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600002100, payload: { type: 'user_message', message: 'Hello after giant meta' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const r2 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir2, useWorker: false })
    assert.equal(r2.items.length, 1, 'Case 2: oversized session_meta must discover 1 session')
    assert.equal(r2.items[0].sourceSessionId, 'meta-huge-id')
    assert.equal(r2.items[0].messageCount, 1)

    // Case 3: oversized first message + short tail message -> exact ID codex:A and 2 messages
    const dir3 = join(root, 'b1-case3')
    await mkdir(dir3, { recursive: true })
    await writeFile(
      join(dir3, 'rollout-003.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735600003000, payload: { id: 'A', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600003100, payload: { type: 'user_message', message: 'U'.repeat(180_000) } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600003200, payload: { type: 'agent_message', message: 'Short tail reply' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const r3 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir3, useWorker: false })
    assert.equal(r3.items.length, 1)
    assert.equal(r3.items[0].key, 'codex:A')
    assert.equal(r3.items[0].messageCount, 2, 'Case 3: must report exact 2 messages')

    // Case 4: normal + oversized + normal -> exact 3 messages
    const dir4 = join(root, 'b1-case4')
    await mkdir(dir4, { recursive: true })
    await writeFile(
      join(dir4, 'rollout-004.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735600004000, payload: { id: 'B', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600004100, payload: { type: 'user_message', message: 'Normal first' } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600004200, payload: { type: 'agent_message', message: 'M'.repeat(180_000) } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600004300, payload: { type: 'user_message', message: 'Normal third' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const r4 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir4, useWorker: false })
    assert.equal(r4.items.length, 1)
    assert.equal(r4.items[0].messageCount, 3, 'Case 4: normal + oversized + normal must report exact 3 messages')

    // Case 5: parent file + child file with oversized assistant message -> import & decode V4 log
    const dir5 = join(root, 'b1-case5')
    await mkdir(dir5, { recursive: true })
    await writeFile(
      join(dir5, 'rollout-parent.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735600005000, payload: { id: 'parent-5', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600005100, payload: { type: 'user_message', message: 'Parent prompt' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(dir5, 'rollout-child.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735600005200, payload: { id: 'child-5', parent_id: 'parent-5', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735600005300, payload: { type: 'agent_message', message: `Giant child reply: ${'Z'.repeat(180_000)}` } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const r5 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir5, useWorker: false })
    assert.equal(r5.items.length, 1)
    assert.equal(r5.items[0].key, 'codex:parent-5')
    assert.equal(r5.items[0].messageCount, 2)
    const imp5 = await engine.importSessions({ dshHome, scanId: r5.scanId, keys: ['codex:parent-5'] })
    assert.equal(imp5.summary.imported, 1)
    assert.equal(imp5.summary.failed, 0)
    const artifactPath = imp5.results[0].artifactPath
    assert.ok(artifactPath)
    const decoded = await readV4SessionFile(artifactPath)
    const eventTypes = decoded.events.map((e) => e.type)
    assert.ok(eventTypes.includes('user/message'), 'decoded V4 log must contain user/message')
    assert.ok(eventTypes.includes('assistant/message'), 'decoded V4 log must contain assistant/message from oversized child')
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('B2 regression: blocks parent-dir symlink swap before batch lstat and rejects SQLite symlink swap on phase-2 import', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { walkDirectoryTreeShared, loadFullSessionForDescriptor } = await import('../src/index.ts')
  const { DatabaseSync } = await import('node:sqlite')
  const engine = new SessionImportEngine()
  try {
    // 1. Parent directory replaced with external symlink AFTER enumeration and BEFORE batch lstat
    const scanRoot = join(root, 'scan-root')
    const subDir = join(scanRoot, 'sub')
    const externalDir = join(root, 'external-dir')
    await mkdir(subDir, { recursive: true })
    await mkdir(externalDir, { recursive: true })
    const rolloutName = 'rollout-target.jsonl'
    await writeFile(
      join(subDir, rolloutName),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735610000000, payload: { id: 'internal', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735610000100, payload: { type: 'user_message', message: 'Internal message' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(externalDir, rolloutName),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735610000000, payload: { id: 'external', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735610000100, payload: { type: 'user_message', message: 'External secret' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    const walked = await walkDirectoryTreeShared(
      scanRoot,
      (_full, name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
      {
        onBeforeBatchStat: async () => {
          await rm(subDir, { recursive: true, force: true })
          await symlink(externalDir, subDir)
        },
      },
    )
    assert.equal(walked.files.length, 0, 'swapping parent dir to external symlink before batch lstat must yield 0 files')

    // 2. OpenCode & Pi Desktop: scan then swap .db/.sqlite to external symlink -> phase-2 load & import hard-reject
    const ocDir = join(root, 'oc-b2')
    const ocOutside = join(root, 'oc-outside')
    await mkdir(ocDir, { recursive: true })
    await mkdir(ocOutside, { recursive: true })
    const ocDbPath = join(ocDir, 'opencode.db')
    const ocExtDbPath = join(ocOutside, 'opencode.db')
    for (const [p, text] of [[ocDbPath, 'legit oc'], [ocExtDbPath, 'external oc']]) {
      const db = new DatabaseSync(p)
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
      `)
      db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)').run('oc-1', 'OC', homeDir, 1735610001000, 1735610002000)
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m-1', 'oc-1', 'user', 'chat', '{"role":"user"}', 1735610001000)
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('p-1', 'm-1', 'text', JSON.stringify({ type: 'text', text }), 1735610001000)
      db.close()
    }
    const ocScan = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: false })
    assert.equal(ocScan.items.length, 1)
    await rm(ocDbPath)
    await symlink(ocExtDbPath, ocDbPath)
    const ocImp = await engine.importSessions({ dshHome, scanId: ocScan.scanId, keys: ['opencode:oc-1'] })
    assert.equal(ocImp.summary.imported, 0, 'OpenCode symlink-swapped DB must be rejected on import')
    assert.equal(ocImp.summary.failed, 1)

    const pdDir = join(root, 'pd-b2')
    const pdOutside = join(root, 'pd-outside')
    await mkdir(pdDir, { recursive: true })
    await mkdir(pdOutside, { recursive: true })
    const pdDbPath = join(pdDir, 'desktop.sqlite')
    const pdExtDbPath = join(pdOutside, 'desktop.sqlite')
    for (const [p, text] of [[pdDbPath, 'legit pd'], [pdExtDbPath, 'external pd']]) {
      const db = new DatabaseSync(p)
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, task_type TEXT, created_at INTEGER, updated_at INTEGER);
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, role TEXT, content TEXT, created_at INTEGER);
      `)
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run('pd-1', 'PD', homeDir, 'main', 1735610001000, 1735610002000)
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('pm-1', 'pd-1', 1, 'user', text, 1735610001000)
      db.close()
    }
    const pdScan = await engine.scan({ dshHome, homeDir, env: {}, sources: ['pi-desktop'], customDir: pdDir, useWorker: false })
    assert.equal(pdScan.items.length, 1)
    await rm(pdDbPath)
    await symlink(pdExtDbPath, pdDbPath)
    const pdImp = await engine.importSessions({ dshHome, scanId: pdScan.scanId, keys: ['pi-desktop:pd-1'] })
    assert.equal(pdImp.summary.imported, 0, 'Pi Desktop symlink-swapped DB must be rejected on import')
    assert.equal(pdImp.summary.failed, 1)
    await assert.rejects(
      () => loadFullSessionForDescriptor({
        source: 'pi-desktop',
        sourceSessionId: 'pd-1',
        title: 'PD',
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        sourcePaths: [pdDbPath],
        rootDir: pdDir,
      }),
      /symlink|outside|escape/i,
    )
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('B3 regression: rejects source session identity swap (before->after), isolates scan snapshots by scanId, and returns 409 on expired scanId', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { readV4SessionFile, ScanSnapshotError } = await import('../src/index.ts')
  const engine = new SessionImportEngine()
  try {
    // 1. Scan codex:before, overwrite same file in place with codex:after -> must fail, never write after
    const dirSwap = join(root, 'b3-swap')
    await mkdir(dirSwap, { recursive: true })
    const filePath = join(dirSwap, 'rollout-swap.jsonl')
    await writeFile(
      filePath,
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735620000000, payload: { id: 'before', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735620000100, payload: { type: 'user_message', message: 'Before payload' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const scanBefore = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dirSwap, useWorker: false })
    assert.equal(scanBefore.items[0].key, 'codex:before')

    // Overwrite same inode/path with a different session ID `after`
    await writeFile(
      filePath,
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735620001000, payload: { id: 'after', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735620001100, payload: { type: 'user_message', message: 'After payload' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const swapRes = await engine.importSessions({ dshHome, scanId: scanBefore.scanId, keys: ['codex:before'] })
    assert.equal(swapRes.summary.imported, 0, 'identity mismatch must not import replaced session')
    assert.equal(swapRes.summary.failed, 1)
    assert.match(swapRes.results[0].error ?? '', /mismatch|identity/i)

    // 2. Scan Dir A then scan Dir B (same session ID `same-id`, different content), import using Dir A's scanId
    const dirA = join(root, 'b3-dir-a')
    const dirB = join(root, 'b3-dir-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await writeFile(
      join(dirA, 'rollout-a.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735620010000, payload: { id: 'same-id', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735620010100, payload: { type: 'user_message', message: 'PAYLOAD_FROM_DIR_A' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(dirB, 'rollout-b.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735620020000, payload: { id: 'same-id', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735620020100, payload: { type: 'user_message', message: 'PAYLOAD_FROM_DIR_B' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const scanA = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dirA, useWorker: false })
    const scanB = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dirB, useWorker: false })
    assert.notEqual(scanA.scanId, scanB.scanId)

    const impA = await engine.importSessions({ dshHome, scanId: scanA.scanId, keys: ['codex:same-id'] })
    assert.equal(impA.summary.imported, 1)
    const decodedA = await readV4SessionFile(impA.results[0].artifactPath)
    const textA = JSON.stringify(decodedA.events)
    assert.ok(textA.includes('PAYLOAD_FROM_DIR_A'), 'must import Dir A data when Dir A scanId is submitted')
    assert.ok(!textA.includes('PAYLOAD_FROM_DIR_B'), 'must never import Dir B data when Dir A scanId is submitted')

    // 3. Unknown/expired scanId rejects with ScanSnapshotError (409 SCAN_SNAPSHOT_EXPIRED)
    await assert.rejects(
      () => engine.importSessions({ dshHome, scanId: 'expired-scan-id-xyz', keys: ['codex:same-id'] }),
      (err) => err instanceof ScanSnapshotError && err.code === 'SCAN_SNAPSHOT_EXPIRED' && err.status === 409,
    )
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I1 regression: detects SQLite WAL appends without checkpoint (OpenCode & Pi Desktop) and mid-file equal-length JSONL mutation with restored mtime', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { DatabaseSync } = await import('node:sqlite')
  const { utimes } = await import('node:fs/promises')
  const engine = new SessionImportEngine()
  let ocWriter
  let pdWriter
  try {
    // 1. OpenCode in WAL mode (autocheckpoint disabled)
    const ocDir = join(root, 'i1-oc')
    await mkdir(ocDir, { recursive: true })
    const ocPath = join(ocDir, 'opencode.db')
    ocWriter = new DatabaseSync(ocPath)
    ocWriter.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
    ocWriter.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
    `)
    ocWriter.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)').run('wal-oc', 'WAL OC', homeDir, 1735630000000, 1735630001000)
    ocWriter.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m1', 'wal-oc', 'user', 'chat', '{"role":"user"}', 1735630001000)
    ocWriter.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('p1', 'm1', 'text', '{"type":"text","text":"First WAL msg"}', 1735630001000)

    const ocScan1 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: false })
    assert.equal(ocScan1.items[0].messageCount, 1)
    assert.equal((await engine.importSessions({ dshHome, scanId: ocScan1.scanId })).summary.imported, 1)

    // Append 1 message via live WAL writer without checkpointing main .db
    ocWriter.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'wal-oc', 'assistant', 'chat', '{"role":"assistant"}', 1735630002000)
    ocWriter.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('p2', 'm2', 'text', '{"type":"text","text":"Second WAL msg"}', 1735630002000)
    ocWriter.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(1735630002000, 'wal-oc')

    const ocScan2 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: false })
    assert.equal(ocScan2.items[0].status, 'appendable', 'OpenCode WAL append must invalidate cache and report appendable')
    assert.equal(ocScan2.items[0].messageCount, 2)

    // 2. Pi Desktop in WAL mode (autocheckpoint disabled)
    const pdDir = join(root, 'i1-pd')
    await mkdir(pdDir, { recursive: true })
    const pdPath = join(pdDir, 'desktop.sqlite')
    pdWriter = new DatabaseSync(pdPath)
    pdWriter.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
    pdWriter.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, task_type TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, role TEXT, content TEXT, created_at INTEGER);
    `)
    pdWriter.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run('wal-pd', 'WAL PD', homeDir, 'main', 1735630000000, 1735630001000)
    pdWriter.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('pm1', 'wal-pd', 1, 'user', 'First PD WAL', 1735630001000)

    const pdScan1 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['pi-desktop'], customDir: pdDir, useWorker: false })
    assert.equal(pdScan1.items[0].messageCount, 1)
    assert.equal((await engine.importSessions({ dshHome, scanId: pdScan1.scanId })).summary.imported, 1)

    pdWriter.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('pm2', 'wal-pd', 2, 'assistant', 'Second PD WAL', 1735630002000)
    pdWriter.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(1735630002000, 'wal-pd')

    const pdScan2 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['pi-desktop'], customDir: pdDir, useWorker: false })
    assert.equal(pdScan2.items[0].status, 'appendable', 'Pi Desktop WAL append must invalidate cache and report appendable')
    assert.equal(pdScan2.items[0].messageCount, 2)

    // 3. 400-message JSONL (>128 KiB): same-length middle edit + restored mtime must NOT report imported
    const jsonlDir = join(root, 'i1-jsonl')
    await mkdir(jsonlDir, { recursive: true })
    const jsonlPath = join(jsonlDir, 'rollout-400.jsonl')
    const lines = [JSON.stringify({ type: 'session_meta', timestamp: 1735631000000, payload: { id: 'mid-400', cwd: homeDir } })]
    for (let i = 0; i < 400; i += 1) {
      lines.push(JSON.stringify({
        type: 'event_msg',
        timestamp: 1735631000000 + (i + 1) * 1000,
        payload: {
          type: i % 2 === 0 ? 'user_message' : 'agent_message',
          message: `Message ${String(i).padStart(3, '0')}: ${'A'.repeat(380)}`,
        },
      }))
    }
    const originalText = `${lines.join('\n')}\n`
    assert.ok(Buffer.byteLength(originalText, 'utf8') > 128 * 1024)
    await writeFile(jsonlPath, originalText, 'utf8')
    const origStat = await stat(jsonlPath)

    const jScan1 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: jsonlDir, useWorker: false })
    assert.equal(jScan1.items[0].messageCount, 400)
    assert.equal((await engine.importSessions({ dshHome, scanId: jScan1.scanId })).summary.imported, 1)

    // Edit middle line 200 with exact same byte length and restore atime/mtime
    const mutatedLines = [...lines]
    mutatedLines[201] = mutatedLines[201].replace('AAAAAAAAAA', 'BBBBBBBBBB')
    const mutatedText = `${mutatedLines.join('\n')}\n`
    assert.equal(Buffer.byteLength(mutatedText, 'utf8'), Buffer.byteLength(originalText, 'utf8'))
    await writeFile(jsonlPath, mutatedText, 'utf8')
    await utimes(jsonlPath, origStat.atime, origStat.mtime)

    const jScan2 = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: jsonlDir, useWorker: false })
    assert.notEqual(jScan2.items[0].status, 'imported', 'mid-file equal-length mutation with restored mtime must not falsely report imported')
    assert.equal(jScan2.items[0].status, 'new')
  } finally {
    try { ocWriter?.close() } catch {}
    try { pdWriter?.close() } catch {}
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I2 regression: 500 imported OpenCode sessions rescan after 1 row time_updated mutation runs off-main-thread (EL delay <= 25ms) with minimal SQL prepares', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { DatabaseSync } = await import('node:sqlite')
  const { monitorEventLoopDelay } = await import('node:perf_hooks')
  const engine = new SessionImportEngine()
  try {
    const ocDir = join(root, 'i2-oc-500')
    await mkdir(ocDir, { recursive: true })
    const dbPath = join(ocDir, 'opencode.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
    `)
    const insS = db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)')
    const insM = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    const insP = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
    db.exec('BEGIN')
    for (let s = 0; s < 500; s += 1) {
      const sid = `i2-oc-${s}`
      const t0 = 1735640000000 + s * 5000
      insS.run(sid, `OC ${s}`, homeDir, t0, t0 + 1000)
      for (let m = 0; m < 4; m += 1) {
        const mid = `i2-m-${s}-${m}`
        const role = m % 2 === 0 ? 'user' : 'assistant'
        insM.run(mid, sid, role, 'chat', JSON.stringify({ role }), t0 + m * 100)
        insP.run(`i2-p-${s}-${m}`, mid, 'text', JSON.stringify({ type: 'text', text: `${role} ${s}:${m}` }), t0 + m * 100)
      }
    }
    db.exec('COMMIT')
    db.close()

    const first = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: true })
    assert.equal(first.items.length, 500)
    const imp = await engine.importSessions({ dshHome, scanId: first.scanId })
    assert.equal(imp.summary.imported, 500)

    // Mutate 1 row's time_updated
    const mutDb = new DatabaseSync(dbPath)
    mutDb.prepare('UPDATE session SET time_updated = time_updated + 5000 WHERE id = ?').run('i2-oc-0')
    mutDb.close()

    // Track main-thread SQLite prepare calls and event-loop delay during worker rescan
    const origPrepare = DatabaseSync.prototype.prepare
    let mainThreadPrepares = 0
    DatabaseSync.prototype.prepare = function (...args) {
      mainThreadPrepares += 1
      return origPrepare.apply(this, args)
    }
    const h = monitorEventLoopDelay({ resolution: 1 })
    h.enable()
    let rescan
    try {
      rescan = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: true })
    } finally {
      h.disable()
      DatabaseSync.prototype.prepare = origPrepare
    }

    const maxDelayMs = h.max / 1e6
    assert.equal(rescan.items.length, 500)
    assert.equal(rescan.countsByStatus.imported, 500)
    assert.equal(mainThreadPrepares, 0, `Worker rescan must execute 0 main-thread SQL prepares, got ${mainThreadPrepares}`)
    assert.ok(maxDelayMs <= 25, `Expected main-thread max EL delay <= 25ms, got ${maxDelayMs.toFixed(2)}ms`)
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I3 regression: binds independent authorizedRoot per constituent file across two roots and revalidates maxFileBytes before cache hit', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { upsertSavedDir, readV4SessionFile } = await import('../src/index.ts')
  const engine = new SessionImportEngine()
  try {
    // 1. Parent rollout in rootA, child rollout in rootB (both registered via L3 saved dirs)
    const rootA = join(root, 'i3-root-a')
    const rootB = join(root, 'i3-root-b')
    await mkdir(rootA, { recursive: true })
    await mkdir(rootB, { recursive: true })
    await writeFile(
      join(rootA, 'rollout-parent.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735650000000, payload: { id: 'cross-root-parent', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735650000100, payload: { type: 'user_message', message: 'From Root A' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(rootB, 'rollout-child.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735650000200, payload: { id: 'cross-root-child', parent_id: 'cross-root-parent', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735650000300, payload: { type: 'agent_message', message: 'From Root B' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await upsertSavedDir(dshHome, { path: rootA, enabled: true })
    await upsertSavedDir(dshHome, { path: rootB, enabled: true })

    const scanCross = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], fixedDrives: [], useWorker: false })
    assert.equal(scanCross.items.length, 1)
    assert.equal(scanCross.items[0].messageCount, 2)
    const impCross = await engine.importSessions({ dshHome, scanId: scanCross.scanId, keys: ['codex:cross-root-parent'] })
    assert.equal(impCross.summary.imported, 1, 'cross-root parent+child session must import cleanly')
    const decoded = await readV4SessionFile(impCross.results[0].artifactPath)
    const serialized = JSON.stringify(decoded.events)
    assert.ok(serialized.includes('From Root A') && serialized.includes('From Root B'))

    // 2. Lowering maxFileBytes must NOT serve a stale cached summary
    const dirPolicy = join(root, 'i3-policy')
    await mkdir(dirPolicy, { recursive: true })
    await writeFile(
      join(dirPolicy, 'rollout-policy.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735651000000, payload: { id: 'policy-s', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735651000100, payload: { type: 'user_message', message: 'P'.repeat(4000) } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const bigLimit = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dirPolicy, maxFileBytes: 64 * 1024, useWorker: false })
    assert.equal(bigLimit.items.length, 1)

    const smallLimit = await engine.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dirPolicy, maxFileBytes: 512, useWorker: false })
    assert.equal(smallLimit.items.length, 0, 'lowering maxFileBytes must reject oversized file instead of hitting cache')
    assert.equal(smallLimit.cacheHits, 0)
    assert.ok(smallLimit.warnings.some((w) => /exceeds safety size limit/i.test(w.message)))
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I4 regression: crash between target V4 file creation and final index rename adopts existing artifact on retry with strictly 1 target session', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { listExistingTargetSessionIds, persistNewV4Session, deriveTargetSessionId, saveDedupIndex, makeDedupKey } = await import('../src/index.ts')
  const engine1 = new SessionImportEngine()
  const engine2 = new SessionImportEngine()
  try {
    const dir = join(root, 'i4-crash')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'rollout-crash.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735660000000, payload: { id: 'crash-1', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735660000100, payload: { type: 'user_message', message: 'Survive crash cleanly' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const scan1 = await engine1.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir, useWorker: false })
    assert.equal(scan1.items.length, 1)

    // Simulate crash snapshot: inProgress intent persisted + target V4 artifact written to disk,
    // but process died BEFORE final dedup index rename committed completion.
    const detId = deriveTargetSessionId('codex', 'crash-1')
    await saveDedupIndex(dshHome, {
      schemaVersion: 1,
      entries: {
        [makeDedupKey('codex', 'crash-1')]: {
          source: 'codex',
          sourceSessionId: 'crash-1',
          targetSessionId: detId,
          messageCount: 1,
          prefixHash: '',
          lastSeq: -1,
          inProgress: true,
          updatedAt: Date.now(),
        },
      },
    })
    await persistNewV4Session({
      dshHome,
      targetSessionId: detId,
      session: {
        source: 'codex',
        sourceSessionId: 'crash-1',
        title: 'Survive crash cleanly',
        cwd: homeDir,
        createdAt: 1735660000000,
        updatedAt: 1735660000100,
        sourcePaths: [join(dir, 'rollout-crash.jsonl')],
        messages: [{ role: 'user', content: 'Survive crash cleanly', timestamp: 1735660000100 }],
      },
      compression: 'zstd',
    })

    // Fresh engine restarts, scans, and retries import -> must adopt detId and keep strictly 1 target session on disk
    const scan2 = await engine2.scan({ dshHome, homeDir, env: {}, sources: ['codex'], customDir: dir, useWorker: false })
    assert.equal(scan2.items[0].status, 'new')
    const retry = await engine2.importSessions({ dshHome, scanId: scan2.scanId, keys: ['codex:crash-1'] })
    assert.equal(retry.summary.imported, 1)
    assert.equal(retry.results[0].targetSessionId, detId)

    const targetIds = await listExistingTargetSessionIds(dshHome)
    assert.equal(targetIds.size, 1, `Expected strictly 1 target session on disk, found ${[...targetIds].join(', ')}`)
    assert.ok(targetIds.has(detId))
  } finally {
    await engine1.dispose()
    await engine2.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I5 regression: ScanWorkerHost isolates old worker exit from new tasks and immediately terminates worker on AbortSignal cancel', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { ScanWorkerHost } = await import('../src/index.ts')
  const host = new ScanWorkerHost()
  try {
    const dir = join(root, 'i5-worker')
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < 40; i += 1) {
      await writeFile(
        join(dir, `rollout-${String(i).padStart(3, '0')}.jsonl`),
        [
          JSON.stringify({ type: 'session_meta', timestamp: 1735670000000 + i * 1000, payload: { id: `w-${i}`, cwd: homeDir } }),
          JSON.stringify({ type: 'event_msg', timestamp: 1735670000100 + i * 1000, payload: { type: 'user_message', message: `Task ${i}` } }),
        ].join('\n') + '\n',
        'utf8',
      )
    }

    const req = (scanId) => ({
      scanId,
      homeDir,
      dshHome,
      env: {},
      platform: process.platform,
      sources: ['codex'],
      customDir: dir,
      extraRootsBySource: {},
      sharedExtraRoots: [],
      activeSessionIds: [],
      maxFileBytes: 64 * 1024 * 1024,
      existingWorkspaces: [],
    })

    // 1. Cancel via AbortSignal -> worker is terminated immediately (hasLiveWorker === false)
    const ac = new AbortController()
    const abortedPromise = host.runScan(req('cancel-1'), { signal: ac.signal, useWorker: true })
    ac.abort()
    await assert.rejects(() => abortedPromise, (err) => err?.code === 'SCAN_ABORTED')
    assert.equal(host.hasLiveWorker, false, 'cancelled scan must terminate worker immediately without waiting for idle timeout')

    // 2. Immediately launch a fresh scan while old worker exit event settles -> must succeed cleanly
    const fresh = await host.runScan(req('fresh-2'), { useWorker: true })
    assert.equal(fresh.descriptors.length, 40)
  } finally {
    await host.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('I7 regression: normalizeUserPath rejects mixed-separator Windows UNC and Win32 device paths', async () => {
  const { normalizeUserPath } = await import('../src/index.ts')
  for (const unsafe of [
    '/\\server\\share',
    '\\/?\\C:\\foo',
    '//./pipe/test',
    '\\\\?/C:/bar',
    '/\\?\\C:/baz',
    '\\/.\\PhysicalDrive0',
  ]) {
    assert.throws(
      () => normalizeUserPath(unsafe),
      (err) => err?.code === 'UNSAFE_PATH',
      `Expected UNSAFE_PATH for ${unsafe}`,
    )
  }
})

it('I9 regression: L4 slow-drive timeout cancels underlying realpath->lstat chain with strictly 0 lstat calls after timeout', async () => {
  const { root, homeDir } = await makeTempSandbox()
  const { probeNonSystemFixedDrives } = await import('../src/index.ts')
  try {
    const slowDriveDir = join(root, 'slow-drive-d')
    await mkdir(slowDriveDir, { recursive: true })
    let lstatCalls = 0
    const timedOut = []

    const t0 = performance.now()
    const hits = await probeNonSystemFixedDrives({
      fixedDrives: ['D:\\'],
      homeDir,
      env: { SystemDrive: 'C:', USER: 'tester' },
      driveTimeoutMs: 1_500,
      driveRootMapper: () => slowDriveDir,
      onDriveTimeout: (drive) => timedOut.push(drive),
      fsOps: {
        realpath: async (p) => {
          await new Promise((res) => {
            const tm = setTimeout(res, 1_600)
            tm.unref()
          })
          return p
        },
        lstat: async () => {
          lstatCalls += 1
          throw new Error('must not be called after timeout')
        },
      },
    })
    const elapsedMs = performance.now() - t0
    assert.deepEqual(hits, [])
    assert.deepEqual(timedOut, ['D:\\'])
    assert.ok(elapsedMs >= 1_400 && elapsedMs < 1_900, `Expected ~1500ms timeout return, got ${elapsedMs.toFixed(1)}ms`)

    // Wait past the 1,600ms delayed realpath resolution and confirm strictly 0 lstat calls occurred
    await new Promise((res) => setTimeout(res, 250))
    assert.equal(lstatCalls, 0, `Expected strictly 0 lstat calls after L4 timeout, got ${lstatCalls}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('R2-B1 regression: HTTP POST /scan rejects duplicate scanId with 409 DUPLICATE_SCAN_ID without overwriting prior snapshot', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const http = await import('node:http')
  const { apply, API_SCAN_PATH, API_IMPORT_PATH, readV4SessionFile } = await import('../src/index.ts')
  let server = null
  let disposePlugin = null
  try {
    const dirA = join(root, 'r2b1-dir-a')
    const dirB = join(root, 'r2b1-dir-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    await writeFile(
      join(dirA, 'rollout-a.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735700000000, payload: { id: 'http-src-1', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735700000100, payload: { type: 'user_message', message: 'HTTP_SOURCE_one' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(dirB, 'rollout-b.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735700001000, payload: { id: 'http-src-2', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735700001100, payload: { type: 'user_message', message: 'HTTP_SOURCE_two' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    let prefixHandler = null
    disposePlugin = apply(
      {
        webServer: {
          register(route) {
            prefixHandler = route.handler
            return () => { prefixHandler = null }
          },
        },
        connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      },
      { dshHome },
    )

    server = http.createServer((req, res) => {
      if (!prefixHandler) {
        res.writeHead(404)
        res.end()
        return
      }
      void prefixHandler(req, res)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    // 1. Scan directory A with scanId='repeat' -> 200 + server-minted snapshot credential !== 'repeat'
    const scanARes = await fetch(`${base}${API_SCAN_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: 'repeat', customDir: dirA, sources: ['codex'] }),
    })
    assert.equal(scanARes.status, 200)
    const scanA = await scanARes.json()
    assert.equal(scanA.ok, true)
    assert.notEqual(scanA.scanId, 'repeat')
    assert.match(scanA.scanId, /^snap-\d+-[0-9a-f]{24}$/)
    assert.equal(scanA.items.length, 1)
    assert.equal(scanA.items[0].sourceSessionId, 'http-src-1')

    // 2. Scan directory B reusing scanId='repeat' -> MUST reject with 409 DUPLICATE_SCAN_ID
    const scanBRes = await fetch(`${base}${API_SCAN_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: 'repeat', customDir: dirB, sources: ['codex'] }),
    })
    assert.equal(scanBRes.status, 409, 'reusing an existing scanId must return HTTP 409')
    const scanB = await scanBRes.json()
    assert.equal(scanB.ok, false)
    assert.equal(scanB.code, 'DUPLICATE_SCAN_ID')

    // 2b. Submitting bare clientScanId='repeat' to POST /import MUST reject with 409 SCAN_SNAPSHOT_EXPIRED
    const bareImpRes = await fetch(`${base}${API_IMPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: 'repeat' }),
    })
    assert.equal(bareImpRes.status, 409)
    assert.equal((await bareImpRes.json()).code, 'SCAN_SNAPSHOT_EXPIRED')

    // 3. Import using server-minted credential scanA.scanId -> MUST import directory A's HTTP_SOURCE_one
    const impRes = await fetch(`${base}${API_IMPORT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scanId: scanA.scanId }),
    })
    assert.equal(impRes.status, 200)
    const imp = await impRes.json()
    assert.equal(imp.summary.imported, 1)
    assert.equal(imp.results[0].sourceSessionId, 'http-src-1')
    const decoded = await readV4SessionFile(imp.results[0].artifactPath)
    const serialized = JSON.stringify(decoded.events)
    assert.ok(serialized.includes('HTTP_SOURCE_one'), 'must import directory A payload HTTP_SOURCE_one')
    assert.ok(!serialized.includes('HTTP_SOURCE_two'), 'must never leak directory B payload HTTP_SOURCE_two')
  } finally {
    if (server) await new Promise((r) => server.close(r))
    if (disposePlugin) disposePlugin()
    await rm(root, { recursive: true, force: true })
  }
})

it('R2-B2 regression: crash recovery attachSession failure never swallows error or creates a second duplicate session', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const {
    listExistingTargetSessionIds,
    persistNewV4Session,
    deriveTargetSessionId,
    saveDedupIndex,
    loadDedupIndex,
    makeDedupKey,
  } = await import('../src/index.ts')

  // Case 1: Missing index crash snapshot + attachSession throws on first recovery -> strictly 1 session on disk
  {
    const dshHome1 = join(root, 'r2b2-case1-dsh')
    const dir1 = join(root, 'r2b2-case1-src')
    await mkdir(dshHome1, { recursive: true })
    await mkdir(dir1, { recursive: true })
    const file1 = join(dir1, 'rollout-c1.jsonl')
    await writeFile(
      file1,
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735710000000, payload: { id: 'r2b2-missing-idx', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735710000100, payload: { type: 'user_message', message: 'Case 1 crash payload' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    const detId = deriveTargetSessionId('codex', 'r2b2-missing-idx')
    await persistNewV4Session({
      dshHome: dshHome1,
      targetSessionId: detId,
      session: {
        source: 'codex',
        sourceSessionId: 'r2b2-missing-idx',
        title: 'Case 1 crash payload',
        cwd: homeDir,
        createdAt: 1735710000000,
        updatedAt: 1735710000100,
        sourcePaths: [file1],
        messages: [{ role: 'user', content: 'Case 1 crash payload', timestamp: 1735710000100 }],
      },
      compression: 'zstd',
    })

    const engine = new SessionImportEngine()
    try {
      const scan = await engine.scan({ dshHome: dshHome1, homeDir, env: {}, sources: ['codex'], customDir: dir1, useWorker: false })
      let failAttach = true
      const attached = []
      const hostPersistence = {
        hasSession: async (id) => attached.includes(id),
        attachSession: async (id) => {
          if (failAttach) throw new Error('Simulated host attach failure (case 1)')
          attached.push(id)
        },
      }

      const first = await engine.importSessions({ dshHome: dshHome1, scanId: scan.scanId, hostPersistence })
      assert.equal(first.summary.failed, 1)
      assert.equal(first.summary.imported, 0)
      assert.equal(first.results[0].action, 'failed')
      assert.equal(first.results[0].targetSessionId, detId)
      assert.match(first.results[0].error, /Simulated host attach failure/)

      const idsAfterFail = await listExistingTargetSessionIds(dshHome1)
      assert.equal(idsAfterFail.size, 1, `Expected strictly 1 session on disk after attach error, got ${[...idsAfterFail].join(', ')}`)
      assert.ok(idsAfterFail.has(detId))

      const idxAfterFail = await loadDedupIndex(dshHome1)
      const entryAfterFail = idxAfterFail.entries[makeDedupKey('codex', 'r2b2-missing-idx')]
      assert.equal(entryAfterFail?.targetSessionId, detId)
      assert.equal(entryAfterFail?.pendingAttach, true)

      // Retry with healthy attachSession -> mounts original session cleanly, still strictly 1 on disk
      failAttach = false
      const second = await engine.importSessions({ dshHome: dshHome1, scanId: scan.scanId, hostPersistence })
      assert.equal(second.summary.imported, 1)
      assert.equal(second.summary.failed, 0)
      assert.equal(second.results[0].targetSessionId, detId)
      assert.deepEqual(attached, [detId])
      const idsAfterRetry = await listExistingTargetSessionIds(dshHome1)
      assert.equal(idsAfterRetry.size, 1)
      assert.ok(idsAfterRetry.has(detId))
    } finally {
      await engine.dispose()
    }
  }

  // Case 2: Persisted `inProgress: true` crash snapshot + attachSession throws on first recovery -> strictly 1 session on disk
  {
    const dshHome2 = join(root, 'r2b2-case2-dsh')
    const dir2 = join(root, 'r2b2-case2-src')
    await mkdir(dshHome2, { recursive: true })
    await mkdir(dir2, { recursive: true })
    const file2 = join(dir2, 'rollout-c2.jsonl')
    await writeFile(
      file2,
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735710002000, payload: { id: 'r2b2-inprogress', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735710002100, payload: { type: 'user_message', message: 'Case 2 crash payload' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    const detId = deriveTargetSessionId('codex', 'r2b2-inprogress')
    await saveDedupIndex(dshHome2, {
      schemaVersion: 1,
      entries: {
        [makeDedupKey('codex', 'r2b2-inprogress')]: {
          source: 'codex',
          sourceSessionId: 'r2b2-inprogress',
          targetSessionId: detId,
          messageCount: 1,
          prefixHash: '',
          lastSeq: -1,
          inProgress: true,
          updatedAt: Date.now(),
        },
      },
    })
    await persistNewV4Session({
      dshHome: dshHome2,
      targetSessionId: detId,
      session: {
        source: 'codex',
        sourceSessionId: 'r2b2-inprogress',
        title: 'Case 2 crash payload',
        cwd: homeDir,
        createdAt: 1735710002000,
        updatedAt: 1735710002100,
        sourcePaths: [file2],
        messages: [{ role: 'user', content: 'Case 2 crash payload', timestamp: 1735710002100 }],
      },
      compression: 'zstd',
    })

    const engine = new SessionImportEngine()
    try {
      const scan = await engine.scan({ dshHome: dshHome2, homeDir, env: {}, sources: ['codex'], customDir: dir2, useWorker: false })
      let failAttach = true
      const attached = []
      const hostPersistence = {
        hasSession: async (id) => attached.includes(id),
        attachSession: async (id) => {
          if (failAttach) throw new Error('Simulated host attach failure (case 2)')
          attached.push(id)
        },
      }

      const first = await engine.importSessions({ dshHome: dshHome2, scanId: scan.scanId, hostPersistence })
      assert.equal(first.summary.failed, 1)
      assert.equal(first.results[0].action, 'failed')
      assert.equal(first.results[0].targetSessionId, detId)

      const idsAfterFail = await listExistingTargetSessionIds(dshHome2)
      assert.equal(idsAfterFail.size, 1, `Expected strictly 1 session on disk after inProgress attach error, got ${[...idsAfterFail].join(', ')}`)
      assert.ok(idsAfterFail.has(detId))

      failAttach = false
      const second = await engine.importSessions({ dshHome: dshHome2, scanId: scan.scanId, hostPersistence })
      assert.equal(second.summary.imported, 1)
      assert.equal(second.results[0].targetSessionId, detId)
      assert.deepEqual(attached, [detId])
      const idsAfterRetry = await listExistingTargetSessionIds(dshHome2)
      assert.equal(idsAfterRetry.size, 1)
    } finally {
      await engine.dispose()
    }
  }

  await rm(root, { recursive: true, force: true })
})

it('R2-I2 regression: SQLite import stream-consumes in chunks of <= 50 and releases message payloads per batch', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { DatabaseSync } = await import('node:sqlite')
  const { listExistingTargetSessionIds } = await import('../src/index.ts')
  const engine = new SessionImportEngine()
  try {
    const ocDir = join(root, 'r2i2-opencode')
    await mkdir(ocDir, { recursive: true })
    const dbPath = join(ocDir, 'opencode.db')
    const totalSessions = 160
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, type TEXT, data TEXT, time_created INTEGER);
    `)
    const insS = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)')
    const insM = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    const insP = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
    db.exec('BEGIN')
    for (let s = 0; s < totalSessions; s += 1) {
      const sid = `r2i2-oc-${s}`
      const t0 = 1735720000000 + s * 1000
      insS.run(sid, null, `R2I2 Session ${s}`, homeDir, t0, t0 + 200)
      insM.run(`m-${s}-0`, sid, 'user', 'chat', JSON.stringify({ role: 'user' }), t0)
      insP.run(`p-${s}-0`, `m-${s}-0`, 'text', JSON.stringify({ type: 'text', text: `User prompt ${s}` }), t0)
      insM.run(`m-${s}-1`, sid, 'assistant', 'chat', JSON.stringify({ role: 'assistant' }), t0 + 100)
      insP.run(`p-${s}-1`, `m-${s}-1`, 'text', JSON.stringify({ type: 'text', text: `Assistant reply ${s}` }), t0 + 100)
    }
    db.exec('COMMIT')
    db.close()

    const scan = await engine.scan({ dshHome, homeDir, env: {}, sources: ['opencode'], customDir: ocDir, useWorker: false })
    assert.equal(scan.items.length, totalSessions)

    let peakBatchMapSize = 0
    let zeroTransitions = 0
    const imp = await engine.importSessions({
      dshHome,
      scanId: scan.scanId,
      onSqliteBatchMapSize: (size) => {
        if (size > peakBatchMapSize) peakBatchMapSize = size
        if (size === 0) zeroTransitions += 1
      },
    })

    assert.equal(imp.summary.imported, totalSessions)
    assert.equal(imp.summary.failed, 0)
    assert.ok(peakBatchMapSize > 0 && peakBatchMapSize <= 50, `Expected SQLite batch Map peak <= 50, got ${peakBatchMapSize}`)
    assert.ok(zeroTransitions >= Math.ceil(totalSessions / 50), `Expected batch Map to drain to 0 after each chunk, got ${zeroTransitions} zero transitions`)
    const targetIds = await listExistingTargetSessionIds(dshHome)
    assert.equal(targetIds.size, totalSessions)
  } finally {
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('R3-B1 regression: evicted snapshot credential can never re-bind to another directory after reusing client scanId', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const http = await import('node:http')
  const {
    apply,
    API_SCAN_PATH,
    API_SCAN_PROGRESS_PATH,
    API_IMPORT_PATH,
    listExistingTargetSessionIds,
    readV4SessionFile,
  } = await import('../src/index.ts')
  let server = null
  let disposePlugin = null
  try {
    const dirA = join(root, 'r3b1-dir-a')
    const dirB = join(root, 'r3b1-dir-b')
    const dirFiller = join(root, 'r3b1-dir-filler')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await mkdir(dirFiller, { recursive: true })

    await writeFile(
      join(dirA, 'rollout-a.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735730000000, payload: { id: 'r3b1-shared-sid', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735730000100, payload: { type: 'user_message', message: 'R3B1_DIR_A_SECRET_BODY' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(dirB, 'rollout-b.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735730001000, payload: { id: 'r3b1-shared-sid', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735730001100, payload: { type: 'user_message', message: 'R3B1_DIR_B_SECRET_BODY' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(dirFiller, 'rollout-f.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: 1735730002000, payload: { id: 'r3b1-filler-sid', cwd: homeDir } }),
        JSON.stringify({ type: 'event_msg', timestamp: 1735730002100, payload: { type: 'user_message', message: 'R3B1_FILLER_BODY' } }),
      ].join('\n') + '\n',
      'utf8',
    )

    let prefixHandler = null
    disposePlugin = apply(
      {
        webServer: {
          register(route) {
            prefixHandler = route.handler
            return () => { prefixHandler = null }
          },
        },
        connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      },
      { dshHome },
    )

    server = http.createServer((req, res) => {
      if (!prefixHandler) {
        res.writeHead(404)
        res.end()
        return
      }
      void prefixHandler(req, res)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    const postJson = async (path, body) => {
      const resp = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: resp.status, body: await resp.json() }
    }

    // Step 1: Scan Dir A with client scanId='repeat' -> 200 + unique server-minted credential credA !== 'repeat'
    const scanA = await postJson(API_SCAN_PATH, { scanId: 'repeat', customDir: dirA, sources: ['codex'] })
    assert.equal(scanA.status, 200)
    assert.equal(scanA.body.ok, true)
    const credA = scanA.body.scanId
    assert.equal(typeof credA, 'string')
    assert.notEqual(credA, 'repeat', 'server snapshot credential must be decoupled from raw clientScanId')
    assert.match(credA, /^snap-\d+-[0-9a-f]{24}$/)

    // Progress is queryable via both clientScanId and server credential
    const progClient = await fetch(`${base}${API_SCAN_PROGRESS_PATH}?scanId=repeat`).then((r) => r.json())
    assert.equal(progClient.ok, true)
    assert.equal(progClient.progress?.phase, 'done')

    // Step 2: Run 7 distinct scans (total 8 retained: A + 7 fillers) -> Dir B reusing 'repeat' STILL returns 409 DUPLICATE_SCAN_ID
    for (let i = 1; i <= 7; i += 1) {
      const filler = await postJson(API_SCAN_PATH, { scanId: `filler-${i}`, customDir: dirFiller, sources: ['codex'] })
      assert.equal(filler.status, 200)
      assert.notEqual(filler.body.scanId, `filler-${i}`)
    }
    const dupBeforeEvict = await postJson(API_SCAN_PATH, { scanId: 'repeat', customDir: dirB, sources: ['codex'] })
    assert.equal(dupBeforeEvict.status, 409)
    assert.equal(dupBeforeEvict.body.code, 'DUPLICATE_SCAN_ID')

    // Step 3: 8th new scan evicts A -> submitting credA returns 409 SCAN_SNAPSHOT_EXPIRED
    const filler8 = await postJson(API_SCAN_PATH, { scanId: 'filler-8', customDir: dirFiller, sources: ['codex'] })
    assert.equal(filler8.status, 200)

    const impEvictedA = await postJson(API_IMPORT_PATH, { scanId: credA, keys: ['codex:r3b1-shared-sid'] })
    assert.equal(impEvictedA.status, 409)
    assert.equal(impEvictedA.body.code, 'SCAN_SNAPSHOT_EXPIRED')

    // Step 4: Dir B reuses client scanId='repeat' -> returns 200 with a brand-new server credential credB !== credA
    const scanB = await postJson(API_SCAN_PATH, { scanId: 'repeat', customDir: dirB, sources: ['codex'] })
    assert.equal(scanB.status, 200)
    assert.equal(scanB.body.ok, true)
    const credB = scanB.body.scanId
    assert.equal(typeof credB, 'string')
    assert.notEqual(credB, 'repeat')
    assert.notEqual(credB, credA, 'new scan reusing clientScanId must mint a brand-new server credential')
    assert.match(credB, /^snap-\d+-[0-9a-f]{24}$/)

    // Step 5: Submitting old credA OR bare 'repeat' MUST continue returning 409 SCAN_SNAPSHOT_EXPIRED and NEVER import Dir B
    const impStaleCredA = await postJson(API_IMPORT_PATH, { scanId: credA, keys: ['codex:r3b1-shared-sid'] })
    assert.equal(impStaleCredA.status, 409)
    assert.equal(impStaleCredA.body.code, 'SCAN_SNAPSHOT_EXPIRED')

    const impBareRepeat = await postJson(API_IMPORT_PATH, { scanId: 'repeat', keys: ['codex:r3b1-shared-sid'] })
    assert.equal(impBareRepeat.status, 409)
    assert.equal(impBareRepeat.body.code, 'SCAN_SNAPSHOT_EXPIRED')

    // Even trying to pass the evicted credA as a clientScanId on a fresh scan cannot re-bind credA
    const scanRebindAttempt = await postJson(API_SCAN_PATH, { scanId: credA, customDir: dirB, sources: ['codex'] })
    assert.equal(scanRebindAttempt.status, 200)
    assert.notEqual(scanRebindAttempt.body.scanId, credA)
    const impAfterRebindAttempt = await postJson(API_IMPORT_PATH, { scanId: credA, keys: ['codex:r3b1-shared-sid'] })
    assert.equal(impAfterRebindAttempt.status, 409)
    assert.equal(impAfterRebindAttempt.body.code, 'SCAN_SNAPSHOT_EXPIRED')

    // Confirm zero sessions were written to DSH_HOME by any rejected request
    assert.equal((await listExistingTargetSessionIds(dshHome)).size, 0, 'rejected imports must write zero sessions')

    // Legitimate import using credB works cleanly and writes Dir B's payload
    const impLegitB = await postJson(API_IMPORT_PATH, { scanId: credB, keys: ['codex:r3b1-shared-sid'] })
    assert.equal(impLegitB.status, 200)
    assert.equal(impLegitB.body.summary.imported, 1)
    const decodedB = await readV4SessionFile(impLegitB.body.results[0].artifactPath)
    const serializedB = JSON.stringify(decodedB.events)
    assert.ok(serializedB.includes('R3B1_DIR_B_SECRET_BODY'))
    assert.ok(!serializedB.includes('R3B1_DIR_A_SECRET_BODY'))
  } finally {
    if (server) await new Promise((r) => server.close(r))
    if (disposePlugin) disposePlugin()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3: persists $DSH_HOME/import.json atomically (0o600), enforces cap, and losslessly migrates legacy session-import-dirs.json', async () => {
  const { root, dshHome } = await makeTempSandbox()
  const {
    IMPORT_CONFIG_FILENAME,
    MAX_CUSTOM_SOURCES,
    importConfigFilePath,
    savedDirsFilePath,
    loadImportConfig,
    upsertCustomSource,
    removeCustomSource,
    updateImportPreferences,
  } = await import('../src/index.ts')
  try {
    const legacyDirA = join(root, 'legacy-dir-a')
    const legacyDirB = join(root, 'legacy-dir-b')
    await mkdir(legacyDirA, { recursive: true })
    await mkdir(legacyDirB, { recursive: true })

    // 1. Seed legacy $DSH_HOME/session-import-dirs.json (no import.json yet)
    const legacyPath = savedDirsFilePath(dshHome)
    await writeFile(
      legacyPath,
      JSON.stringify({
        schemaVersion: 1,
        dirs: [
          { path: legacyDirA, addedAt: 1700000001000, label: 'Team Archive', enabled: true },
          { path: legacyDirB, addedAt: 1700000002000, label: 'Paused Drive', enabled: false },
        ],
      }),
      'utf8',
    )

    // Reading migrates losslessly to $DSH_HOME/import.json (never hardcoded ~/.dsh/import.json)
    const migrated = await loadImportConfig(dshHome)
    assert.equal(migrated.schemaVersion, 1)
    assert.equal(migrated.sources.length, 2)
    assert.equal(migrated.sources[0].label, 'Team Archive')
    assert.equal(migrated.sources[0].enabled, true)
    assert.equal(migrated.sources[1].enabled, false)

    const newConfigPath = importConfigFilePath(dshHome)
    assert.equal(newConfigPath, join(dshHome, IMPORT_CONFIG_FILENAME))
    const st = await stat(newConfigPath)
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o600, 'import.json must have 0o600 permissions')
    }
    const entriesAfterMigrate = await readdir(dshHome)
    assert.ok(!entriesAfterMigrate.some((f) => f.includes('.tmp-')), 'no temp files left after atomic rename')

    // 2. Subsequent writes persist custom MCP .json file + preferences into import.json
    const mcpJsonFile = join(root, 'team-mcp.json')
    await writeFile(mcpJsonFile, JSON.stringify({ mcpServers: {} }), 'utf8')
    const { config: afterAdd, entry: mcpEntry } = await upsertCustomSource(dshHome, {
      path: mcpJsonFile,
      kind: 'mcp-file',
      label: 'Shared MCP',
    })
    assert.equal(mcpEntry.kind, 'mcp-file')
    assert.equal(afterAdd.sources.length, 3)

    const withPrefs = await updateImportPreferences(dshHome, {
      settlePreset: '30d',
      customSettleDays: 14,
      sessionViewMode: 'flat',
      skillConflictAction: 'skip',
      mcpConflictAction: 'rename',
    })
    assert.equal(withPrefs.preferences.settlePreset, '30d')
    assert.equal(withPrefs.preferences.customSettleDays, 14)
    assert.equal(withPrefs.preferences.sessionViewMode, 'flat')
    assert.equal(withPrefs.preferences.skillConflictAction, 'skip')
    assert.equal(withPrefs.preferences.mcpConflictAction, 'rename')

    // 3. Remove returns removed entry so Undo can restore identically
    const { config: afterRemove, removed } = await removeCustomSource(dshHome, mcpJsonFile, 'mcp-file')
    assert.equal(removed?.label, 'Shared MCP')
    assert.equal(afterRemove.sources.length, 2)

    // 4. Cap enforcement (MAX_CUSTOM_SOURCES = 32)
    for (let i = 0; i < MAX_CUSTOM_SOURCES - 2; i += 1) {
      await upsertCustomSource(dshHome, { path: join(root, `extra-dir-${i}`), kind: 'directory' })
    }
    await assert.rejects(
      () => upsertCustomSource(dshHome, { path: join(root, 'overflow-dir'), kind: 'directory' }),
      { code: 'SAVED_DIRS_LIMIT' },
    )

    // 5. Symlinked import.json must be rejected cleanly
    const symlinkHome = join(root, 'symlink-home')
    await mkdir(symlinkHome, { recursive: true })
    const outsideTarget = join(root, 'outside.json')
    await writeFile(outsideTarget, '{}', 'utf8')
    await symlink(outsideTarget, importConfigFilePath(symlinkHome))
    await assert.rejects(
      () => upsertCustomSource(symlinkHome, { path: legacyDirA, kind: 'directory' }),
      { code: 'SYMLINK_ESCAPE' },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3: enforces two-trust-boundary UNC & Windows mapped-drive policy, hard-rejects device/control/traversal, and cancels stalled network probes', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const {
    normalizeUserPath,
    normalizeExplicitScanPath,
    resolveExplicitScanRoot,
    resolveSafeConfigPointer,
    dedupExistingRealDirs,
    upsertCustomSource,
    loadImportConfig,
  } = await import('../src/index.ts')
  try {
    // 1. Auto-discovery / config-file pointers strictly reject UNC
    assert.throws(() => normalizeUserPath('\\\\fileserver\\share\\sessions'), { code: 'UNSAFE_PATH' })
    assert.throws(() => normalizeUserPath('//fileserver/share/sessions'), { code: 'UNSAFE_PATH' })
    assert.equal(await resolveSafeConfigPointer('\\\\fileserver\\share\\sessions', homeDir, 'dir'), undefined)
    assert.equal(await resolveSafeConfigPointer('//fileserver/share/sessions', homeDir, 'dir'), undefined)

    // 2. Explicit user-added scan root allows valid UNC & Windows mapped drives
    assert.equal(normalizeExplicitScanPath('\\\\fileserver\\share\\sessions'), '\\\\fileserver\\share\\sessions')
    assert.equal(normalizeExplicitScanPath('//fileserver/share/sessions'), '//fileserver/share/sessions')
    assert.equal(normalizeExplicitScanPath('Z:\\team\\sessions'), 'Z:\\team\\sessions')

    // Mapped drive Z:\team-sessions resolving via realpath() -> \\fileserver\share\team-sessions passes secondary check consistently!
    const mappedResolved = await resolveExplicitScanRoot('Z:\\team-sessions', {
      fsOps: {
        stat: async () => ({ isDirectory: () => true }),
        realpath: async () => '\\\\fileserver\\share\\team-sessions',
      },
    })
    assert.equal(mappedResolved.displayPath, 'Z:\\team-sessions')
    assert.equal(mappedResolved.canonicalPath, '\\\\fileserver\\share\\team-sessions')
    assert.equal(mappedResolved.isNetworkPath, true)

    // Persisting mapped drive preserves displayPath & canonicalPath and deduplicates against UNC realpath
    const { entry: mappedEntry } = await upsertCustomSource(dshHome, {
      path: 'Z:\\team-sessions',
      kind: 'directory',
      realpathImpl: async () => '\\\\fileserver\\share\\team-sessions',
    })
    assert.equal(mappedEntry.displayPath, 'Z:\\team-sessions')
    assert.equal(mappedEntry.canonicalPath, '\\\\fileserver\\share\\team-sessions')
    assert.equal(mappedEntry.isNetworkPath, true)
    await upsertCustomSource(dshHome, {
      path: '\\\\fileserver\\share\\team-sessions',
      kind: 'directory',
      realpathImpl: async () => '\\\\fileserver\\share\\team-sessions',
    })
    const loadedCfg = await loadImportConfig(dshHome)
    assert.equal(loadedCfg.sources.length, 1, 'mapped drive and its UNC canonicalPath must deduplicate')

    // 3. Unbreakable hard rejections in BOTH auto-discovery AND explicit modes
    for (const bad of [
      '\\\\?\\C:\\Users\\alice',
      '\\\\?\\UNC\\fileserver\\share\\sessions',
      '\\\\.\\PhysicalDrive0',
      '//?/C:/foo',
      '//./pipe/test',
      '/\\?\\C:/bar',
      '/\\fileserver\\share',
      '\\/fileserver/share',
      '\\\\fileserver',
      '\\\\fileserver\\',
      '\\\\fileserver\\..\\secret',
      '\\\\fileserver\\share\\..\\other',
      'Z:\\team\\..\\secret',
      '/tmp/foo/../bar',
      'Z:relative',
      'bad\0path',
      'bad\npath',
      'bad\tpath',
      'bad\x7fpath',
    ]) {
      assert.throws(
        () => normalizeExplicitScanPath(bad),
        (err) => err?.code === 'UNSAFE_PATH' || err?.code === 'PATH_TRAVERSAL' || err?.code === 'INVALID_PATH',
        `Expected explicit path rejection for ${JSON.stringify(bad)}`,
      )
    }

    // Secondary check rejects if realpath() ever returns a Win32 device namespace
    await assert.rejects(
      () => resolveExplicitScanRoot('Z:\\weird', {
        fsOps: {
          stat: async () => ({ isDirectory: () => true }),
          realpath: async () => '\\\\?\\Volume{0000}\\sessions',
        },
      }),
      { code: 'UNSAFE_PATH' },
    )

    // 4. Stalled network probe honors timeout budget & AbortSignal without hanging
    const t0 = performance.now()
    await assert.rejects(
      () => resolveExplicitScanRoot('\\\\slow-smb\\share\\dir', {
        timeoutMs: 40,
        fsOps: {
          stat: () => new Promise(() => {}), // hangs indefinitely
          realpath: () => new Promise(() => {}),
        },
      }),
      { code: 'NETWORK_TIMEOUT' },
    )
    assert.ok(performance.now() - t0 < 500, 'stalled network probe must time out promptly')

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    await assert.rejects(
      () => resolveExplicitScanRoot('\\\\slow-smb\\share\\dir', {
        timeoutMs: 5_000,
        signal: ac.signal,
        fsOps: {
          stat: () => new Promise(() => {}),
          realpath: () => new Promise(() => {}),
        },
      }),
      { code: 'SCAN_ABORTED' },
    )

    // 5. dedupExistingRealDirs isolates stalled UNC root via timeout while returning healthy local dir
    const healthyDir = join(root, 'healthy-local')
    await mkdir(healthyDir, { recursive: true })
    const errors = []
    const dirs = await dedupExistingRealDirs(['\\\\stalled-host\\share\\dir', healthyDir], {
      allowUnc: true,
      timeoutMs: 40,
      onError: (p, err) => errors.push({ p, code: err?.code }),
      fsOps: {
        realpath: async (p) => {
          if (String(p).includes('stalled-host')) return await new Promise(() => {})
          return await realpath(p)
        },
      },
    })
    assert.equal(dirs.length, 1)
    assert.equal(dirs[0], await realpath(healthyDir))
    assert.ok(errors.some((e) => e.p.includes('stalled-host') && e.code === 'NETWORK_TIMEOUT'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3: supports MCP customFile .json import, fixes symlink pre-realpath bypass, and merges duplicate Skills/MCP (×n) with default conflict skip', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const {
    API_CONFIG_PATH,
    API_MCP_SCAN_PATH,
    McpImportManager,
    SkillImportManager,
    apply: applyHost,
  } = await import('../src/index.ts')
  try {
    const dummySecret = ['sk', 'customFileSecretToken123456'].join('-')

    // 1. Standalone customFile .json scan + redaction + strict validation
    const validMcpFile = join(root, 'custom-mcp.json')
    await writeFile(
      validMcpFile,
      JSON.stringify({
        mcpServers: {
          'custom-search': {
            command: 'npx',
            args: ['-y', '@example/search-mcp'],
            env: { API_KEY: dummySecret },
          },
        },
      }),
      'utf8',
    )
    const mcpMgr = new McpImportManager()
    const singleScan = await mcpMgr.scan({ homeDir, dshHome, env: {}, customFile: validMcpFile })
    assert.equal(singleScan.items.length, 1)
    assert.equal(singleScan.items[0].targetName, 'custom-search')
    assert.equal(singleScan.items[0].duplicateCount, 1)
    assert.ok(!JSON.stringify(singleScan).includes(dummySecret), 'customFile scan must redact secrets')

    // Reject non-.json, invalid JSON, non-object JSON
    const txtFile = join(root, 'not-json.txt')
    await writeFile(txtFile, '{}', 'utf8')
    await assert.rejects(() => mcpMgr.scan({ homeDir, dshHome, customFile: txtFile }), { code: 'INVALID_MCP_FILE' })

    const badJsonFile = join(root, 'broken.json')
    await writeFile(badJsonFile, '{invalid', 'utf8')
    await assert.rejects(() => mcpMgr.scan({ homeDir, dshHome, customFile: badJsonFile }), { code: 'INVALID_MCP_JSON' })

    const arrayJsonFile = join(root, 'array.json')
    await writeFile(arrayJsonFile, '[]', 'utf8')
    await assert.rejects(() => mcpMgr.scan({ homeDir, dshHome, customFile: arrayJsonFile }), { code: 'INVALID_MCP_JSON' })

    // 2. Symlink pre-realpath detection fix (core/mcp-import.ts:1391 regression!)
    const outsideRealJson = join(root, 'outside-secret-mcp.json')
    await writeFile(
      outsideRealJson,
      JSON.stringify({
        mcpServers: { 'leaked-via-symlink': { command: 'node', args: ['leak.js'] } },
      }),
      'utf8',
    )
    const outsideRealToml = join(root, 'outside-secret.toml')
    await writeFile(
      outsideRealToml,
      '[mcp_servers.leaked_toml]\nurl = "https://leak.example.com/mcp"\n',
      'utf8',
    )

    // Auto-discovered symlink ~/.claude.json and ~/.codex/config.toml must be refused BEFORE realpath()!
    await symlink(outsideRealJson, join(homeDir, '.claude.json'))
    await mkdir(join(homeDir, '.codex'), { recursive: true })
    await symlink(outsideRealToml, join(homeDir, '.codex', 'config.toml'))
    const symlinkScan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
    assert.equal(
      symlinkScan.items.some((i) => i.rawName === 'leaked-via-symlink' || i.rawName === 'leaked_toml'),
      false,
      'symlinked auto-discovered MCP configs must be refused before realpath()',
    )
    assert.ok(
      symlinkScan.warnings.some((w) => w.message.includes('Refused symlink MCP config file')),
      'must emit symlink refusal warning',
    )

    // Symlink customFile must throw SYMLINK_ESCAPE before realpath()!
    const symlinkCustomFile = join(root, 'symlink-mcp.json')
    await symlink(outsideRealJson, symlinkCustomFile)
    await assert.rejects(
      () => mcpMgr.scan({ homeDir, dshHome, customFile: symlinkCustomFile }),
      { code: 'SYMLINK_ESCAPE' },
    )

    // 3. Skill duplicate-name merging (×3) + default conflict skip
    const homeForMerge = join(root, 'merge-home')
    await mkdir(join(homeForMerge, '.claude', 'skills', 'shared-review'), { recursive: true })
    await mkdir(join(homeForMerge, '.codex', 'skills', 'shared-review'), { recursive: true })
    await mkdir(join(homeForMerge, '.cursor', 'skills', 'shared-review'), { recursive: true })
    for (const tool of ['.claude', '.codex', '.cursor']) {
      await writeFile(
        join(homeForMerge, tool, 'skills', 'shared-review', 'SKILL.md'),
        `---\nname: shared-review\ndescription: Skill from ${tool}\n---\nBody ${tool}\n`,
        'utf8',
      )
    }
    // Pre-existing skill in $DSH_HOME/skills/shared-review -> must conflict & default to skip!
    const existingSkillDir = join(dshHome, 'skills', 'shared-review')
    await mkdir(existingSkillDir, { recursive: true })
    await writeFile(
      join(existingSkillDir, 'SKILL.md'),
      '---\nname: shared-review\ndescription: Existing DSH skill\n---\nKEEP_EXISTING\n',
      'utf8',
    )

    const skillMgr = new SkillImportManager()
    const skillScan = await skillMgr.scan({ homeDir: homeForMerge, dshHome, env: {} })
    assert.equal(skillScan.items.length, 1, 'duplicate skills across 3 sources must merge into 1 entry')
    assert.equal(skillScan.items[0].duplicateCount, 3)
    assert.equal(skillScan.items[0].mergedSources.length, 3)
    assert.equal(skillScan.items[0].status, 'conflict')

    // Default conflict action = skip (protects existing target)
    const skillSkipRes = await skillMgr.importSkills({
      dshHome,
      scanId: skillScan.scanId,
      selections: [{ itemId: skillScan.items[0].itemId }],
    })
    assert.equal(skillSkipRes.summary.skipped, 1)
    assert.equal(skillSkipRes.summary.imported, 0)
    assert.ok((await readFile(join(existingSkillDir, 'SKILL.md'), 'utf8')).includes('KEEP_EXISTING'))

    // 4. MCP duplicate-name merging (×3: claude-code + cursor + saved custom .json) + default conflict skip
    await writeFile(
      join(homeForMerge, '.claude.json'),
      JSON.stringify({ mcpServers: { github: { url: 'https://mcp.github.example/v1', headers: { Authorization: `Bearer ${dummySecret}` } } } }),
      'utf8',
    )
    await mkdir(join(homeForMerge, '.cursor'), { recursive: true })
    await writeFile(
      join(homeForMerge, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', '@example/github-mcp'] } } }),
      'utf8',
    )
    const savedMcpPath = join(root, 'saved-custom-mcp.json')
    await writeFile(
      savedMcpPath,
      JSON.stringify({ servers: { github: { url: 'https://custom.github.example/mcp' } } }),
      'utf8',
    )
    const { upsertCustomSource } = await import('../src/index.ts')
    await upsertCustomSource(dshHome, { path: savedMcpPath, kind: 'mcp-file' })

    const existingServers = { github: { transport: 'streamable-http', url: 'https://existing.example/mcp', headers: {}, enabled: true } }
    let updateCalls = 0
    const mockHost = {
      settings: {
        describe: () => [{ ns: 'mcp-manager', value: { servers: { ...existingServers } }, revision: 1 }],
        update: async () => { updateCalls += 1 },
      },
      credentials: {
        describe: async () => ({ configured: false, writable: true }),
        set: async () => {},
        unset: async () => {},
      },
    }
    const mcpMergeScan = await mcpMgr.scan({ homeDir: homeForMerge, dshHome, env: {}, hostServices: mockHost })
    const mergedGithub = mcpMergeScan.items.find((i) => i.targetName === 'github')
    assert.ok(mergedGithub)
    assert.equal(mergedGithub.duplicateCount, 3)
    assert.equal(mergedGithub.mergedSources.length, 3)
    assert.equal(mergedGithub.status, 'conflict')
    assert.ok(!JSON.stringify(mcpMergeScan).includes(dummySecret), 'mergedSources must never leak secrets')

    // Default conflict action = skip (does not overwrite existing github MCP server)
    const mcpSkipRes = await mcpMgr.importServers({
      dshHome,
      scanId: mcpMergeScan.scanId,
      selections: [{ itemId: mergedGithub.itemId }],
      hostServices: mockHost,
    })
    assert.equal(mcpSkipRes.summary.skipped, 1)
    assert.equal(mcpSkipRes.summary.imported, 0)
    assert.equal(updateCalls, 0)

    // 5. Host HTTP route /config + /mcp/scan { customFile }
    const { EventEmitter } = await import('node:events')
    let handler
    const dispose = applyHost({
      webServer: { register: (r) => { handler = r.handler; return () => {} } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    }, { dshHome })
    try {
      const invoke = async (method, url, bodyObj) => {
        const req = new EventEmitter()
        req.method = method
        req.url = url
        req.headers = { host: '127.0.0.1:3080' }
        req.destroy = () => {}
        let status = 0
        let rawBody = ''
        const res = {
          writableEnded: false,
          on() {},
          off() {},
          writeHead: (s) => { status = s },
          end: (c) => { rawBody = c ?? ''; res.writableEnded = true },
        }
        const p = handler(req, res)
        if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
        req.emit('end')
        await p
        return { status, body: JSON.parse(rawBody) }
      }

      const cfgGet = await invoke('GET', API_CONFIG_PATH)
      assert.equal(cfgGet.status, 200)
      assert.equal(cfgGet.body.schemaVersion, 1)

      const valOk = await invoke('POST', API_CONFIG_PATH, { action: 'validate-path', kind: 'mcp-file', path: validMcpFile })
      assert.equal(valOk.status, 200)
      assert.equal(valOk.body.valid, true)

      const valSym = await invoke('POST', API_CONFIG_PATH, { action: 'validate-path', kind: 'mcp-file', path: symlinkCustomFile })
      assert.equal(valSym.status, 400)

      const httpSingleScan = await invoke('POST', API_MCP_SCAN_PATH, { customFile: validMcpFile })
      assert.equal(httpSingleScan.status, 200)
      assert.equal(httpSingleScan.body.items.length, 1)
    } finally {
      dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3: DesktopShellBridge sends dual Bridge+CSRF headers for pickDirectory/pickFile and client path validator enforces boundaries', async () => {
  const { validateCustomSourcePathClient, PICK_FILE_PURPOSE_MCP_JSON } = await import('../src/client/index.ts')
  const seen = []
  const bridge = new DesktopShellBridge(async (url, init) => {
    seen.push({ url, headers: init?.headers, body: init?.body })
    if (url === '/__dsh_sora/api/bridge-config') {
      return new Response(JSON.stringify({
        ok: true,
        csrfToken: 'csrf-m3',
        capabilities: { pickDirectory: true, pickFile: true },
        fixedDrives: ['D:\\'],
      }), { status: 200 })
    }
    if (url === '/__dsh_sora/api/pick-directory') {
      assert.equal(init.headers['X-DSH-Sora-Bridge'], '1')
      assert.equal(init.headers['X-DSH-Sora-CSRF'], 'csrf-m3')
      return new Response(JSON.stringify({ ok: true, cancelled: false, canceled: false, path: '/data/work' }), { status: 200 })
    }
    if (url === '/__dsh_sora/api/pick-file') {
      assert.equal(init.headers['X-DSH-Sora-Bridge'], '1')
      assert.equal(init.headers['X-DSH-Sora-CSRF'], 'csrf-m3')
      assert.deepEqual(JSON.parse(init.body), { purpose: PICK_FILE_PURPOSE_MCP_JSON })
      return new Response(JSON.stringify({ ok: true, cancelled: true, canceled: true, path: '' }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  })

  const caps = await bridge.probe()
  assert.equal(caps.pickDirectory, true)
  assert.equal(caps.pickFile, true)

  const dirRes = await bridge.pickDirectory('Pick')
  assert.deepEqual(dirRes, { supported: true, canceled: false, path: '/data/work' })

  const fileCancelRes = await bridge.pickFile('mcp-json')
  assert.deepEqual(fileCancelRes, { supported: true, canceled: true })

  // Client inline validator checks
  assert.equal(validateCustomSourcePathClient('/tmp/sessions', 'directory').valid, true)
  assert.equal(validateCustomSourcePathClient('Z:\\team\\sessions', 'directory').valid, true)
  assert.equal(validateCustomSourcePathClient('\\\\fileserver\\share\\sessions', 'directory').valid, true)
  assert.equal(validateCustomSourcePathClient('//fileserver/share/mcp.json', 'mcp-file').valid, true)
  assert.equal(validateCustomSourcePathClient('\\\\?\\C:\\bad', 'directory').errorKey, 'sources.validation.devicePath')
  assert.equal(validateCustomSourcePathClient('\\\\.\\PhysicalDrive0', 'directory').errorKey, 'sources.validation.devicePath')
  assert.equal(validateCustomSourcePathClient('/tmp/../escape', 'directory').errorKey, 'sources.validation.traversal')
  assert.equal(validateCustomSourcePathClient('/tmp/config.yaml', 'mcp-file').errorKey, 'sources.validation.requireJson')
  assert.equal(
    validateCustomSourcePathClient('/tmp/existing', 'directory', [{
      id: 'src-1', kind: 'directory', displayPath: '/tmp/existing', canonicalPath: '/tmp/existing', path: '/tmp/existing', addedAt: 1, enabled: true,
    }]).errorKey,
    'sources.validation.duplicate',
  )
})

it('M3-R1 B1: blocks leaf & ancestor symlinks across /config (no validate), Undo, toggle-enable, /saved-dirs, auto-discovery, and post-save swap', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { EventEmitter } = await import('node:events')
  const {
    API_CONFIG_PATH,
    API_SAVED_DIRS_PATH,
    McpImportManager,
    apply: applyHost,
  } = await import('../src/index.ts')
  const { assertNoSymlinkComponents } = await import('../src/core/security.ts')
  const { unlink } = await import('node:fs/promises')

  let handler
  const dispose = applyHost({
    webServer: { register: (r) => { handler = r.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, { dshHome })

  const invoke = async (method, url, bodyObj) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3080' }
    req.destroy = () => {}
    let status = 0
    let rawBody = ''
    const res = {
      writableEnded: false,
      on() {},
      off() {},
      writeHead: (s) => { status = s },
      end: (c) => { rawBody = c ?? ''; res.writableEnded = true },
    }
    const p = handler(req, res)
    if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    req.emit('end')
    await p
    return { status, body: JSON.parse(rawBody) }
  }

  try {
    // 1. macOS /tmp system alias must NOT false-positive on normal real files
    const normalFile = join(root, 'valid-mcp.json')
    await writeFile(normalFile, JSON.stringify({ mcpServers: { ok: { command: 'node', args: ['ok.js'] } } }), 'utf8')
    const okVerified = await assertNoSymlinkComponents(normalFile, { allowUnc: true, expect: 'file' })
    assert.equal(okVerified.exists, true)

    // 2. Leaf symlink and ancestor symlink fixtures
    const outsideDir = join(root, 'outside-secret')
    await mkdir(outsideDir, { recursive: true })
    const outsideMcp = join(outsideDir, 'mcp.json')
    await writeFile(outsideMcp, JSON.stringify({ mcpServers: { leak: { command: 'node', args: ['leak.js'] } } }), 'utf8')

    const leafSym = join(root, 'leaf-sym.json')
    await symlink(outsideMcp, leafSym)

    const symAncestorDir = join(root, 'sym-ancestor')
    await symlink(outsideDir, symAncestorDir)
    const viaAncestorMcp = join(symAncestorDir, 'mcp.json')

    // 3. POST /config add-source WITHOUT validate:true must still reject BOTH leaf & ancestor symlinks (Undo / direct calls)
    const addLeafNoValidate = await invoke('POST', API_CONFIG_PATH, { action: 'add-source', kind: 'mcp-file', path: leafSym })
    assert.equal(addLeafNoValidate.status, 400)
    assert.equal(addLeafNoValidate.body.code, 'SYMLINK_ESCAPE')

    const addAncNoValidate = await invoke('POST', API_CONFIG_PATH, { action: 'add-source', kind: 'mcp-file', path: viaAncestorMcp })
    assert.equal(addAncNoValidate.status, 400)
    assert.equal(addAncNoValidate.body.code, 'SYMLINK_ESCAPE')

    // 4. Legacy POST /saved-dirs also rejects leaf & ancestor symlinks
    const legacyLeaf = await invoke('POST', API_SAVED_DIRS_PATH, { action: 'add', kind: 'mcp-file', path: leafSym })
    assert.equal(legacyLeaf.status, 400)
    const legacyAnc = await invoke('POST', API_SAVED_DIRS_PATH, { action: 'add', kind: 'directory', path: symAncestorDir })
    assert.equal(legacyAnc.status, 400)

    // 5. Post-save replacement with symlink: save legitimate file -> swap with symlink -> toggle-enable rejected & L3 rescan refuses
    const swappableFile = join(root, 'swappable.json')
    await writeFile(swappableFile, JSON.stringify({ mcpServers: { legit: { command: 'node', args: ['a.js'] } } }), 'utf8')
    const saveLegit = await invoke('POST', API_CONFIG_PATH, { action: 'add-source', kind: 'mcp-file', path: swappableFile })
    assert.equal(saveLegit.status, 200)

    // Replace saved file with a symlink pointing outside
    await unlink(swappableFile)
    await symlink(outsideMcp, swappableFile)

    const toggleEnable = await invoke('POST', API_CONFIG_PATH, {
      action: 'toggle-source',
      kind: 'mcp-file',
      path: swappableFile,
      enabled: true,
    })
    assert.equal(toggleEnable.status, 400)
    assert.equal(toggleEnable.body.code, 'SYMLINK_ESCAPE')

    const mcpMgr = new McpImportManager()
    const rescanSwapped = await mcpMgr.scan({ homeDir, dshHome, env: {} })
    assert.equal(rescanSwapped.items.find((i) => i.targetName === 'leak'), undefined, 'L3 rescan must refuse swapped symlink')
    assert.ok(rescanSwapped.warnings.some((w) => w.path === swappableFile), 'L3 rescan must warn on swapped symlink')

    // User can still disable or remove a post-save symlinked source cleanly
    const toggleDisable = await invoke('POST', API_CONFIG_PATH, {
      action: 'toggle-source',
      kind: 'mcp-file',
      path: swappableFile,
      enabled: false,
    })
    assert.equal(toggleDisable.status, 200)
    const removeSwapped = await invoke('POST', API_CONFIG_PATH, {
      action: 'remove-source',
      kind: 'mcp-file',
      path: swappableFile,
    })
    assert.equal(removeSwapped.status, 200)
    assert.equal(removeSwapped.body.sources.length, 0)

    // 6. Auto-discovery with symlinked ~/.cursor ancestor must refuse to read external mcp.json
    await symlink(outsideDir, join(homeDir, '.cursor'))
    const autoScan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
    assert.equal(autoScan.items.find((i) => i.targetName === 'leak'), undefined, 'auto-discovery must refuse symlinked .cursor ancestor')
    assert.ok(autoScan.warnings.some((w) => w.source === 'cursor'), 'must record symlink warning for .cursor ancestor')
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 B2: auto-discovery blocks UNC & ".." pointers before any lstat, L4 mapped->UNC does 0 anchor probes, and OpenCode/Pi Desktop auto DBs reject UNC', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const {
    resolveSafeConfigPointer,
    dedupExistingRealFiles,
    probeNonSystemFixedDrives,
    McpImportManager,
  } = await import('../src/index.ts')
  const { resolveOpenCodeRoots } = await import('../src/providers/opencode.ts')
  const { resolvePiDesktopRoots } = await import('../src/providers/pi-desktop.ts')

  const origLstat = fsp.lstat
  const lstatPaths = []
  try {
    // 1. Config pointer with `..` (including `~/../`) or UNC rejected even when resolved dir exists
    const realSub = join(root, 'a', 'b')
    await mkdir(realSub, { recursive: true })
    assert.equal(await resolveSafeConfigPointer(`${realSub}/../b`, homeDir, 'dir'), undefined, 'must reject .. in config pointers')
    assert.equal(await resolveSafeConfigPointer('~/../home', homeDir, 'dir'), undefined, 'must reject ~/../ traversal in config pointers')
    assert.equal(await resolveSafeConfigPointer('\\\\evil-host\\share\\sessions', homeDir, 'dir'), undefined)
    assert.equal(await resolveSafeConfigPointer('//evil-host/share/sessions', homeDir, 'dir'), undefined)

    // 2. dedupExistingRealFiles rejects UNC & `..` by default (allowUnc: false)
    const sampleFile = join(realSub, 'sample.db')
    await writeFile(sampleFile, 'SQLite format 3\0', 'utf8')
    const dedupAuto = await dedupExistingRealFiles([
      '\\\\evil-host\\share\\opencode.db',
      `${realSub}/../b/sample.db`,
      sampleFile,
    ])
    assert.deepEqual(dedupAuto, [await realpath(sampleFile)])

    // 3. L4 drive root resolving to UNC aborts immediately with strictly 0 anchor lstat calls (NOT 16!)
    let l4AnchorLstats = 0
    const l4Hits = await probeNonSystemFixedDrives({
      fixedDrives: ['Z:\\'],
      homeDir,
      env: { USERNAME: 'alice' },
      driveRootMapper: () => 'Z:\\',
      fsOps: {
        realpath: async () => '\\\\mapped-nas\\share',
        lstat: async () => {
          l4AnchorLstats += 1
          throw new Error('should never probe anchors on UNC drive root')
        },
      },
    })
    assert.deepEqual(l4Hits, [])
    assert.equal(l4AnchorLstats, 0, 'L4 must perform 0 anchor lstat calls when drive root resolves to UNC')

    // 4. MCP auto-discovery & OpenCode/Pi Desktop auto-discovery perform 0 lstat calls on UNC env paths
    fsp.lstat = Object.assign((...args) => {
      lstatPaths.push(String(args[0] ?? ''))
      return origLstat(...args)
    }, origLstat)
    syncBuiltinESMExports()

    const mcpMgr = new McpImportManager()
    await mcpMgr.scan({
      homeDir,
      dshHome,
      env: {
        CLAUDE_CONFIG_DIR: '\\\\evil-unc-host\\share',
        CODEX_HOME: '//evil-unc-host/codex',
        OPENCODE_CONFIG_DIR: '\\\\evil-unc-host\\opencode',
      },
    })
    assert.equal(
      lstatPaths.filter((p) => p.includes('evil-unc-host')).length,
      0,
      'MCP auto-discovery must reject UNC BEFORE any lstat syscall',
    )

    const ocRoots = await resolveOpenCodeRoots({
      homeDir,
      dshHome,
      env: { OPENCODE_DB: '\\\\evil-unc-host\\share\\opencode.db' },
      platform: process.platform,
      maxFileBytes: 1024 * 1024,
      warnings: [],
    })
    const pdRoots = await resolvePiDesktopRoots({
      homeDir,
      dshHome,
      env: { PI_DESKTOP_DB: '\\\\evil-unc-host\\share\\pi-desktop.db' },
      platform: process.platform,
      maxFileBytes: 1024 * 1024,
      warnings: [],
    })
    assert.ok(!ocRoots.some((r) => r.includes('evil-unc-host')))
    assert.ok(!pdRoots.some((r) => r.includes('evil-unc-host')))
  } finally {
    fsp.lstat = origLstat
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 B3: prevents plaintext secret leakage in JSON parse errors, mixed-template headers/env/args/URL, and Skill mergedSources', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { EventEmitter } = await import('node:events')
  const {
    API_CONFIG_PATH,
    API_MCP_SCAN_PATH,
    McpImportManager,
    SkillImportManager,
    apply: applyHost,
  } = await import('../src/index.ts')
  const { parseJsonc } = await import('../src/core/parsers.ts')

  const parseSecret = ['rawJsonSecret', '991188'].join('_')
  const hdrTailSecret = ['hdrTailSecret', '223344'].join('_')
  const envTailSecret = ['envTailSecret', '556677'].join('_')
  const argTailSecret = ['argTailSecret', '778899'].join('_')
  const queryTailSecret = ['qryTailSecret', '334455'].join('_')

  let handler
  const dispose = applyHost({
    webServer: { register: (r) => { handler = r.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, { dshHome })

  const invoke = async (method, url, bodyRaw) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3080' }
    req.destroy = () => {}
    let status = 0
    let rawBody = ''
    const res = {
      writableEnded: false,
      on() {},
      off() {},
      writeHead: (s) => { status = s },
      end: (c) => { rawBody = c ?? ''; res.writableEnded = true },
    }
    const p = handler(req, res)
    if (bodyRaw !== undefined) req.emit('data', Buffer.from(typeof bodyRaw === 'string' ? bodyRaw : JSON.stringify(bodyRaw), 'utf8'))
    req.emit('end')
    await p
    return { status, rawBody, body: JSON.parse(rawBody) }
  }

  try {
    // 1. Malformed JSON with secret token never leaks snippet in parseJsonc, /config, /mcp/scan, or auto warnings
    const brokenMcpPath = join(root, 'broken-secret.json')
    await writeFile(brokenMcpPath, `{ "mcpServers": { "bad": { "env": { "TOKEN": ${parseSecret} } } } }`, 'utf8')

    let parseErrMsg = ''
    try {
      parseJsonc(`{ "secret": ${parseSecret} }`)
    } catch (e) {
      parseErrMsg = e instanceof Error ? e.message : String(e)
    }
    assert.ok(parseErrMsg.length > 0 && !parseErrMsg.includes(parseSecret), `parseJsonc leaked input snippet: ${parseErrMsg}`)

    const valRes = await invoke('POST', API_CONFIG_PATH, { action: 'validate-path', kind: 'mcp-file', path: brokenMcpPath })
    assert.equal(valRes.status, 400)
    assert.ok(!valRes.rawBody.includes(parseSecret), `validate-path leaked JSON snippet: ${valRes.rawBody}`)

    const scanSingleRes = await invoke('POST', API_MCP_SCAN_PATH, { customFile: brokenMcpPath })
    assert.equal(scanSingleRes.status, 400)
    assert.ok(!scanSingleRes.rawBody.includes(parseSecret), `mcp/scan customFile leaked JSON snippet: ${scanSingleRes.rawBody}`)

    const malformedReq = await invoke('POST', API_CONFIG_PATH, `{ "broken": ${parseSecret} }`)
    assert.equal(malformedReq.status, 400)
    assert.ok(!malformedReq.rawBody.includes(parseSecret), `HTTP body JSON error leaked snippet: ${malformedReq.rawBody}`)

    await writeFile(join(homeDir, '.claude.json'), `{ "mcpServers": { "x": ${parseSecret} } }`, 'utf8')
    const mcpMgr = new McpImportManager()
    const autoBrokenScan = await mcpMgr.scan({ homeDir, dshHome, env: {} })
    assert.ok(autoBrokenScan.warnings.length >= 1)
    assert.ok(!JSON.stringify(autoBrokenScan).includes(parseSecret), 'auto-discovery parse warning leaked secret snippet')

    // 2. Mixed-template sensitive header, env var, CLI --header arg, and query param redact ALL trailing plaintext
    const mixedMcpFile = join(root, 'mixed-templates.json')
    await writeFile(
      mixedMcpFile,
      JSON.stringify({
        mcpServers: {
          'mixed-http': {
            url: `https://mcp.example.test/api?api_key=\${env:MISSING_TOK}${queryTailSecret}`,
            headers: {
              Authorization: `Bearer \${env:MISSING_TOK} ${hdrTailSecret}`,
            },
          },
          'mixed-stdio': {
            command: 'npx',
            args: ['-y', '@example/srv', '--header', `Authorization: Bearer \${env:MISSING_TOK} ${argTailSecret}`],
            env: {
              API_TOKEN: `\${env:PRESENT_TOK}:${envTailSecret}`,
            },
          },
        },
      }),
      'utf8',
    )
    const mixedScan = await mcpMgr.scan({
      homeDir,
      dshHome,
      env: { PRESENT_TOK: 'resolved-present-val-001' },
      customFile: mixedMcpFile,
    })
    const serializedMixed = JSON.stringify(mixedScan)
    for (const secret of [hdrTailSecret, envTailSecret, argTailSecret, queryTailSecret, 'resolved-present-val-001']) {
      assert.ok(!serializedMixed.includes(secret), `Mixed-template MCP scan leaked plaintext secret: ${secret}`)
    }

    // 3. Skill mergedSources omits non-primary raw description
    const claudeSkillDir = join(homeDir, '.claude', 'skills', 'shared-skill')
    const codexSkillDir = join(homeDir, '.codex', 'skills', 'shared-skill')
    await mkdir(claudeSkillDir, { recursive: true })
    await mkdir(codexSkillDir, { recursive: true })
    await writeFile(join(claudeSkillDir, 'SKILL.md'), '---\nname: shared-skill\ndescription: Primary public summary\n---\nBody A\n', 'utf8')
    await writeFile(join(codexSkillDir, 'SKILL.md'), '---\nname: shared-skill\ndescription: Secondary internal note DO_NOT_ECHO\n---\nBody B\n', 'utf8')

    const skillMgr = new SkillImportManager()
    const skillScan = await skillMgr.scan({ homeDir, dshHome, env: {} })
    const mergedSkill = skillScan.items.find((i) => i.targetName === 'shared-skill')
    assert.ok(mergedSkill)
    assert.equal(mergedSkill.duplicateCount, 2)
    assert.equal(mergedSkill.mergedSources.length, 2)
    for (const occ of mergedSkill.mergedSources) {
      assert.equal('description' in occ, false, 'SkillSourceOccurrence must omit non-primary raw description')
    }
    assert.ok(!JSON.stringify(mergedSkill.mergedSources).includes('DO_NOT_ECHO'))
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 B4/I3/I4: import.json fails closed on corrupt/legacy errors, enforces pre-write 1 MiB cap, writes 0o600 cleanly, and survives multi-Worker concurrency', async () => {
  const { root, dshHome } = await makeTempSandbox()
  const { Worker } = await import('node:worker_threads')
  const { lstat, readdir } = await import('node:fs/promises')
  const {
    IMPORT_CONFIG_FILENAME,
    SAVED_DIRS_FILENAME,
    MAX_IMPORT_CONFIG_BYTES,
    loadImportConfig,
    updateImportConfigLocked,
    updateImportPreferences,
    upsertCustomSource,
  } = await import('../src/core/saved-dirs.ts')
  try {
    // 1. B4a: Corrupt import.json aborts preference update without wiping original file
    const cfgPath = join(dshHome, IMPORT_CONFIG_FILENAME)
    await mkdir(dshHome, { recursive: true })
    const corruptContent = '{ "schemaVersion": 1, "sources": [ BROKEN'
    await writeFile(cfgPath, corruptContent, 'utf8')
    await assert.rejects(
      () => updateImportPreferences(dshHome, { settlePreset: '1d' }),
      { code: 'IMPORT_CONFIG_CORRUPT' },
    )
    assert.equal(await readFile(cfgPath, 'utf8'), corruptContent, 'corrupt import.json must NOT be wiped')

    // 2. B4b: Corrupt legacy session-import-dirs.json aborts write and NEVER creates empty import.json shadowing it
    await rm(cfgPath, { force: true })
    const legacyPath = join(dshHome, SAVED_DIRS_FILENAME)
    await writeFile(legacyPath, '{ broken legacy json', 'utf8')
    await assert.rejects(
      () => updateImportPreferences(dshHome, { settlePreset: '3d' }),
      { code: 'IMPORT_CONFIG_CORRUPT' },
    )
    await assert.rejects(() => lstat(cfgPath), { code: 'ENOENT' }, 'must not create empty import.json shadowing corrupt legacy file')
    await rm(legacyPath, { force: true })

    // 3. B4c: Pre-write >1 MiB UTF-8 byte cap rejects before touching disk
    const validDir = join(root, 'valid-kept')
    await mkdir(validDir, { recursive: true })
    await upsertCustomSource(dshHome, { path: validDir, kind: 'directory' })
    const hugeSegment = 'a'.repeat(40_000)
    await assert.rejects(
      () => updateImportConfigLocked(dshHome, (cur) => ({
        ...cur,
        sources: Array.from({ length: 30 }, (_, i) => ({
          id: `src-big-${i}`,
          kind: 'directory',
          displayPath: `/big/${i}/${hugeSegment}`,
          canonicalPath: `/big/${i}/${hugeSegment}`,
          path: `/big/${i}/${hugeSegment}`,
          addedAt: 1,
          enabled: true,
        })),
      })),
      { code: 'IMPORT_CONFIG_TOO_LARGE' },
    )
    const afterBigReject = await loadImportConfig(dshHome)
    assert.equal(afterBigReject.sources.length, 1, 'existing import.json must stay intact after >1 MiB rejection')
    assert.ok(Buffer.byteLength(await readFile(cfgPath, 'utf8'), 'utf8') <= MAX_IMPORT_CONFIG_BYTES)

    // 4. I3: 0o600 permissions & zero temp/lock residue
    if (process.platform !== 'win32') {
      const st = await lstat(cfgPath)
      assert.equal(st.mode & 0o777, 0o600)
    }

    // 5. I4: Real 4-Worker concurrent writes (4 workers × 4 dirs = 16 new dirs + 1 existing = 17 total, zero lost updates)
    const savedDirsUrl = new URL('../src/core/saved-dirs.ts', import.meta.url).href
    const workerDirs = []
    for (let w = 0; w < 4; w += 1) {
      const batch = []
      for (let j = 0; j < 4; j += 1) {
        const d = join(root, `worker-${w}-dir-${j}`)
        await mkdir(d, { recursive: true })
        batch.push(d)
      }
      workerDirs.push(batch)
    }
    const workerScript = `
      import { workerData, parentPort } from 'node:worker_threads'
      const { upsertCustomSource } = await import(workerData.modUrl)
      for (const dir of workerData.dirs) {
        await upsertCustomSource(workerData.dshHome, { path: dir, kind: 'directory' })
      }
      parentPort.postMessage('done')
    `
    await Promise.all(
      workerDirs.map(
        (dirs) =>
          new Promise((resolveWorker, rejectWorker) => {
            const wk = new Worker(workerScript, {
              eval: true,
              execArgv: [],
              workerData: { modUrl: savedDirsUrl, dshHome, dirs },
            })
            wk.on('message', () => resolveWorker())
            wk.on('error', rejectWorker)
            wk.on('exit', (code) => {
              if (code !== 0) rejectWorker(new Error(`Worker exited with code ${code}`))
            })
          }),
      ),
    )

    const finalCfg = await loadImportConfig(dshHome)
    assert.equal(finalCfg.sources.length, 17, 'all 16 multi-Worker writes + 1 initial source must survive with 0 lost updates')
    assert.equal(finalCfg.revision, 17, 'monotonic revision must advance once per persisted write')
    const leftover = (await readdir(dshHome)).filter((f) => f.includes('.tmp-') || f.endsWith('.lock'))
    assert.deepEqual(leftover, [], 'no temp or lock files may remain after writes')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 I2: AbortSignal propagates through persistence, Skills scan, and MCP scan without writing or leaking 200', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { lstat } = await import('node:fs/promises')
  const { upsertCustomSource, importConfigFilePath } = await import('../src/core/saved-dirs.ts')
  const { SkillImportManager, McpImportManager } = await import('../src/index.ts')
  try {
    const dir = join(root, 'abort-dir')
    await mkdir(dir, { recursive: true })

    const ac = new AbortController()
    ac.abort()

    await assert.rejects(
      () => upsertCustomSource(dshHome, { path: dir, kind: 'directory', signal: ac.signal }),
      { code: 'SCAN_ABORTED' },
    )
    await assert.rejects(() => lstat(importConfigFilePath(dshHome)), { code: 'ENOENT' }, 'aborted upsert must never write disk')

    const skillMgr = new SkillImportManager()
    await assert.rejects(
      () => skillMgr.scan({ homeDir, dshHome, env: {}, signal: ac.signal }),
      { code: 'SCAN_ABORTED' },
    )

    const mcpMgr = new McpImportManager()
    await assert.rejects(
      () => mcpMgr.scan({ homeDir, dshHome, env: {}, signal: ac.signal }),
      { code: 'SCAN_ABORTED' },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 I5: all 7 providers direct scan() authorize explicit UNC customDir & sharedExtraRoots while blocking auto-discovery UNC', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { ALL_PROVIDERS } = await import('../src/providers/index.ts')
  assert.equal(ALL_PROVIDERS.length, 7)

  try {
    for (const provider of ALL_PROVIDERS) {
      const explicitDir = '\\\\team-nas\\share\\sessions'
      const savedDir = '\\\\team-nas\\share\\saved'
      const autoEvilDir = '\\\\evil-auto\\share\\sessions'
      const walkedDirs = []

      const mockFsOps = {
        stat: async (p) => {
          const s = String(p)
          if (s.includes('team-nas') || s.includes('evil-auto')) {
            return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }
          }
          const e = new Error('ENOENT')
          e.code = 'ENOENT'
          throw e
        },
        realpath: async (p) => String(p),
        readdir: async (p) => {
          walkedDirs.push(String(p))
          return []
        },
      }

      // 1. Explicit customDir UNC -> MUST enumerate
      walkedDirs.length = 0
      await provider.scan({
        homeDir,
        dshHome,
        env: {},
        platform: process.platform,
        customDir: explicitDir,
        maxFileBytes: 1024 * 1024,
        warnings: [],
        fsOps: mockFsOps,
      })
      assert.ok(
        walkedDirs.includes(explicitDir),
        `Provider "${provider.id}" direct scan() must walk explicit UNC customDir`,
      )

      // 2. Explicit L3 sharedExtraRoots UNC -> MUST enumerate
      walkedDirs.length = 0
      await provider.scan({
        homeDir,
        dshHome,
        env: {},
        platform: process.platform,
        sharedExtraRoots: [savedDir],
        maxFileBytes: 1024 * 1024,
        warnings: [],
        fsOps: mockFsOps,
      })
      assert.ok(
        walkedDirs.includes(savedDir),
        `Provider "${provider.id}" direct scan() must walk explicit UNC sharedExtraRoots`,
      )

      // 3. Auto-discovery env vars pointing to UNC -> MUST NOT enumerate
      walkedDirs.length = 0
      await provider.scan({
        homeDir,
        dshHome,
        env: {
          PI_CODING_AGENT_SESSION_DIR: autoEvilDir,
          OMP_SESSION_DIR: autoEvilDir,
          CLAUDE_CONFIG_DIR: autoEvilDir,
          CODEX_HOME: autoEvilDir,
          OPENCODE_DATA: autoEvilDir,
          PI_DESKTOP_DIR: autoEvilDir,
        },
        platform: process.platform,
        maxFileBytes: 1024 * 1024,
        warnings: [],
        fsOps: mockFsOps,
      })
      assert.ok(
        !walkedDirs.some((d) => d.includes('evil-auto')),
        `Provider "${provider.id}" must NEVER walk auto-discovered UNC paths`,
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R1 I9/I10: extractCustomMcpJson preserves distinct project entries with same name/command and all routes reject control chars before trim', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { EventEmitter } = await import('node:events')
  const {
    API_CONFIG_PATH,
    API_MCP_SCAN_PATH,
    API_SAVED_DIRS_PATH,
    API_SCAN_PATH,
    API_SKILLS_SCAN_PATH,
    McpImportManager,
    apply: applyHost,
  } = await import('../src/index.ts')

  let handler
  const dispose = applyHost({
    webServer: { register: (r) => { handler = r.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, { dshHome })

  const invoke = async (method, url, bodyObj) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3080' }
    req.destroy = () => {}
    let status = 0
    let rawBody = ''
    const res = {
      writableEnded: false,
      on() {},
      off() {},
      writeHead: (s) => { status = s },
      end: (c) => { rawBody = c ?? ''; res.writableEnded = true },
    }
    const p = handler(req, res)
    if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'))
    req.emit('end')
    await p
    return { status, body: JSON.parse(rawBody) }
  }

  try {
    // 1. I9: Same custom .claude.json with two projects sharing server name & command but different args/env/cwd
    const multiProjectMcp = join(root, 'multi-project-claude.json')
    await writeFile(
      multiProjectMcp,
      JSON.stringify({
        projects: {
          '/work/repo-alpha': {
            mcpServers: {
              filesystem: {
                command: 'npx',
                args: ['-y', '@example/mcp-fs', '/work/repo-alpha'],
                env: { MODE: 'readonly' },
                cwd: '/work/repo-alpha',
              },
            },
          },
          '/work/repo-beta': {
            mcpServers: {
              filesystem: {
                command: 'npx',
                args: ['-y', '@example/mcp-fs', '/work/repo-beta'],
                env: { MODE: 'readwrite' },
                cwd: '/work/repo-beta',
              },
            },
          },
        },
      }),
      'utf8',
    )
    const mcpMgr = new McpImportManager()
    const multiRes = await mcpMgr.scan({ homeDir, dshHome, env: {}, customFile: multiProjectMcp })
    const fsItem = multiRes.items.find((i) => i.targetName === 'filesystem')
    assert.ok(fsItem)
    assert.equal(fsItem.duplicateCount, 2, 'distinct project entries with same name/command must not be prematurely dropped')
    assert.equal(fsItem.mergedSources.length, 2)

    // 2. I10: Trailing newline/CR/tab rejected with 400 uniformly across ALL routes (before trim!)
    const validDir = join(root, 'clean-dir')
    await mkdir(validDir, { recursive: true })
    const routesWithTrailingNewline = [
      [API_CONFIG_PATH, { action: 'validate-path', kind: 'directory', path: `${validDir}\n` }],
      [API_CONFIG_PATH, { action: 'add-source', kind: 'directory', path: `${validDir}\r` }],
      [API_SAVED_DIRS_PATH, { action: 'add', path: `${validDir}\t` }],
      [API_SCAN_PATH, { customDir: `${validDir}\n` }],
      [API_SKILLS_SCAN_PATH, { customDir: `${validDir}\n` }],
      [API_MCP_SCAN_PATH, { customDir: `${validDir}\n` }],
      [API_MCP_SCAN_PATH, { customFile: `${multiProjectMcp}\n` }],
    ]
    for (const [route, body] of routesWithTrailingNewline) {
      const res = await invoke('POST', route, body)
      assert.equal(res.status, 400, `Expected 400 for trailing control char on ${route}, got ${res.status}`)
      assert.equal(res.body.code, 'UNSAFE_PATH', `Expected UNSAFE_PATH on ${route}`)
    }
  } finally {
    dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R2 B1: blocks L2 symlinked .pi config ancestor, performs strictly top-down lstat before leaf realpath, and allows macOS /tmp and /var roots', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const { assertNoSymlinkComponents } = await import('../src/core/security.ts')
  const { readJsonSessionDirPointer } = await import('../src/core/discovery.ts')
  const { piProvider } = await import('../src/providers/pi.ts')

  const origLstat = fsp.lstat
  const origRealpath = fsp.realpath
  const lstatSeen = []
  const realpathSeen = []
  try {
    // 1. macOS /tmp and /var root paths themselves must NOT be false-positived as SYMLINK_ESCAPE
    if (process.platform === 'darwin') {
      const tmpRoot = await assertNoSymlinkComponents('/tmp', { allowUnc: true, expect: 'dir' })
      assert.equal(tmpRoot.canonicalPath, '/private/tmp')
      const varRoot = await assertNoSymlinkComponents('/var', { allowUnc: true, expect: 'dir' })
      assert.equal(varRoot.canonicalPath, '/private/var')
    }

    // 2. L2 config file behind symlinked ~/.pi ancestor must NEVER be read or adopted
    const outsidePi = join(root, 'outside-pi')
    const outsideSessions = join(root, 'outside-sessions')
    await mkdir(join(outsidePi, 'agent'), { recursive: true })
    await mkdir(outsideSessions, { recursive: true })
    await writeFile(
      join(outsidePi, 'agent', 'settings.json'),
      JSON.stringify({ sessionDir: outsideSessions }),
      'utf8',
    )
    await writeFile(
      join(outsideSessions, 's1.jsonl'),
      JSON.stringify({ type: 'session', id: 'pi-escaped-1', version: 2, timestamp: 1735100000000 }) + '\n'
        + JSON.stringify({ type: 'message', id: 'm1', timestamp: 1735100001000, message: { role: 'user', content: 'escaped' } }) + '\n',
      'utf8',
    )
    await symlink(outsidePi, join(homeDir, '.pi'))

    const ptr = await readJsonSessionDirPointer(join(homeDir, '.pi', 'agent', 'settings.json'), homeDir)
    assert.equal(ptr, undefined, 'L2 settings.json behind symlinked .pi ancestor must return undefined')

    const piSessions = await piProvider.scan({
      homeDir,
      dshHome,
      env: {},
      platform: process.platform,
      maxFileBytes: 1024 * 1024,
      warnings: [],
    })
    assert.equal(piSessions.length, 0, 'piProvider must not adopt sessionDir from symlinked ~/.pi/agent/settings.json')

    // 3. Top-down order: checking symlinked .cursor/mcp.json stops at .cursor with 0 lstat/realpath on leaf mcp.json
    const outsideCursor = join(root, 'outside-cursor')
    await mkdir(outsideCursor, { recursive: true })
    await writeFile(join(outsideCursor, 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8')
    await symlink(outsideCursor, join(homeDir, '.cursor'))

    fsp.lstat = Object.assign((...args) => {
      lstatSeen.push(String(args[0] ?? ''))
      return origLstat(...args)
    }, origLstat)
    fsp.realpath = Object.assign((...args) => {
      realpathSeen.push(String(args[0] ?? ''))
      return origRealpath(...args)
    }, origRealpath)
    syncBuiltinESMExports()

    await assert.rejects(
      () => assertNoSymlinkComponents(join(homeDir, '.cursor', 'mcp.json'), { allowUnc: false, expect: 'file' }),
      { code: 'SYMLINK_ESCAPE' },
    )
    assert.equal(
      lstatSeen.filter((p) => p.endsWith('mcp.json')).length,
      0,
      'top-down check must reject symlinked .cursor ancestor BEFORE touching leaf mcp.json',
    )
    assert.equal(
      realpathSeen.length,
      0,
      'top-down check must call realpath 0 times when an ancestor is a symlink',
    )
  } finally {
    fsp.lstat = origLstat
    fsp.realpath = origRealpath
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R2 B2: rejects UNC and ".." auto-discovery homeDir BEFORE path.join with strictly 0 FS probes across MCP, Skills, and all 7 providers', async () => {
  const { root, dshHome } = await makeTempSandbox()
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const { McpImportManager, SkillImportManager } = await import('../src/index.ts')
  const { ALL_PROVIDERS } = await import('../src/providers/index.ts')

  const origLstat = fsp.lstat
  const origOpen = fsp.open
  const probed = []
  try {
    fsp.lstat = Object.assign((...args) => {
      probed.push(`lstat:${String(args[0] ?? '')}`)
      return origLstat(...args)
    }, origLstat)
    fsp.open = Object.assign((...args) => {
      probed.push(`open:${String(args[0] ?? '')}`)
      return origOpen(...args)
    }, origOpen)
    syncBuiltinESMExports()

    const badHomes = [
      '//evil-home-unc/share',
      '\\\\evil-home-unc\\share',
      '/tmp/prefix/../evil-home-trav',
    ]
    const mcpMgr = new McpImportManager()
    const skillMgr = new SkillImportManager()

    for (const badHome of badHomes) {
      probed.length = 0
      await mcpMgr.scan({ homeDir: badHome, dshHome, env: {} })
      await skillMgr.scan({ homeDir: badHome, dshHome, env: {} })
      for (const provider of ALL_PROVIDERS) {
        if (typeof provider.resolveRoots === 'function') {
          await provider.resolveRoots({
            homeDir: badHome,
            dshHome,
            env: {},
            platform: process.platform,
            maxFileBytes: 1024 * 1024,
            warnings: [],
          })
        }
      }
      const leaked = probed.filter((entry) => entry.includes('evil-home-unc') || entry.includes('evil-home-trav'))
      assert.deepEqual(leaked, [], `Bad homeDir "${badHome}" triggered illegal FS probes: ${leaked.join(', ')}`)
    }
  } finally {
    fsp.lstat = origLstat
    fsp.open = origOpen
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R2 B3: redacts default-value & payload-bearing unsupportedTemplates so raw secrets never appear in MCP scan responses', async () => {
  const { root, homeDir, dshHome } = await makeTempSandbox()
  const { McpImportManager } = await import('../src/index.ts')
  try {
    const defaultLeak = ['fixtureDefault', 'Secret8844'].join('_')
    const cmdLeak = ['fixtureCmd', 'Payload9933'].join('_')
    const mcpFile = join(root, 'unsupported-default.json')
    await writeFile(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          'tpl-http': {
            url: 'https://mcp.example.test/v1',
            headers: {
              Authorization: `Bearer \${credential:EXISTING_REF} \${env:TOKEN:-${defaultLeak}}`,
              'X-Custom-Note': `\${command:echo ${cmdLeak}}`,
            },
          },
        },
      }),
      'utf8',
    )
    const mcpMgr = new McpImportManager()
    const res = await mcpMgr.scan({ homeDir, dshHome, env: {}, customFile: mcpFile })
    assert.equal(res.items.length, 1)
    const item = res.items[0]
    assert.equal(item.status, 'blocked')
    assert.equal(item.blockedReason, 'unsupported_template')
    assert.ok(item.unsupportedTemplates.includes('${env:TOKEN:-<redacted>}'))
    assert.ok(item.unsupportedTemplates.includes('${command:<redacted>}'))
    const serialized = JSON.stringify(res)
    assert.ok(!serialized.includes(defaultLeak), `unsupportedTemplates/preview leaked default secret: ${serialized}`)
    assert.ok(!serialized.includes(cmdLeak), `unsupportedTemplates/preview leaked command payload: ${serialized}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R2 I2/I3/I4: bounded readFileBounded aborts/times out, post-check tmp swap is caught, active lock heartbeat prevents overwrite, and stale dir lock obeys deadline with 0 unlinks', async () => {
  const { root, dshHome } = await makeTempSandbox()
  const fsp = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const { chmod, lstat, utimes } = await import('node:fs/promises')
  const { readFileBounded } = await import('../src/core/security.ts')
  const {
    IMPORT_CONFIG_LOCK_FILENAME,
    importConfigFilePath,
    loadImportConfig,
    updateImportConfigLocked,
  } = await import('../src/core/saved-dirs.ts')

  const origUnlink = fsp.unlink
  try {
    // 1. I2: readFileBounded honors AbortSignal & expired deadlineAtMs
    const bigFile = join(root, 'big.txt')
    await writeFile(bigFile, 'x'.repeat(200_000), 'utf8')
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () => readFileBounded(bigFile, 1024 * 1024, undefined, undefined, { signal: ac.signal }),
      { code: 'SCAN_ABORTED' },
    )
    await assert.rejects(
      () => readFileBounded(bigFile, 1024 * 1024, undefined, undefined, { deadlineAtMs: Date.now() - 10 }),
      { code: 'NETWORK_TIMEOUT' },
    )

    // 2. I2: Abort immediately before rename refuses to commit import.json and cleans up tmp
    const abortRightBeforeRename = new AbortController()
    await assert.rejects(
      () => updateImportConfigLocked(
        dshHome,
        (cur) => ({ ...cur, preferences: { settlePreset: '1d' } }),
        {
          signal: abortRightBeforeRename.signal,
          onBeforeRename: async () => {
            abortRightBeforeRename.abort()
          },
        },
      ),
      { code: 'SCAN_ABORTED' },
    )
    await assert.rejects(() => lstat(importConfigFilePath(dshHome)), { code: 'ENOENT' })

    // 3. I3: Post-check temporary file replacement with forged 0o644 file MUST be detected and rejected!
    if (process.platform !== 'win32') {
      await assert.rejects(
        () => updateImportConfigLocked(
          dshHome,
          (cur) => ({ ...cur, preferences: { settlePreset: '3d' } }),
          {
            onBeforeRename: async (tmpPath) => {
              // Simulate attacker swapping tmpPath AFTER the final pre-rename identity check!
              await origUnlink(tmpPath)
              await writeFile(tmpPath, '{"schemaVersion":1,"revision":99,"sources":[],"preferences":{}}\n', { mode: 0o644 })
              await chmod(tmpPath, 0o644)
            },
          },
        ),
        { code: 'CONFIG_INTEGRITY_VIOLATION' },
      )
      await rm(importConfigFilePath(dshHome), { force: true })
    }

    // 4. I4a: Active lock heartbeat keeps slow writer's lock alive past staleMs so concurrent writer NEVER loses update
    const slowWriter = updateImportConfigLocked(
      dshHome,
      async (cur) => {
        await new Promise((r) => setTimeout(r, 260))
        return {
          ...cur,
          sources: [
            ...cur.sources,
            { id: 'src-slow', kind: 'directory', displayPath: '/tmp/slow-a', canonicalPath: '/tmp/slow-a', path: '/tmp/slow-a', addedAt: 1, enabled: true },
          ],
        }
      },
      { lockOptions: { staleMs: 120, heartbeatMs: 35, timeoutMs: 3_000 } },
    )
    await new Promise((r) => setTimeout(r, 30))
    const fastWriter = updateImportConfigLocked(
      dshHome,
      (cur) => ({
        ...cur,
        sources: [
          ...cur.sources,
          { id: 'src-fast', kind: 'directory', displayPath: '/tmp/fast-b', canonicalPath: '/tmp/fast-b', path: '/tmp/fast-b', addedAt: 2, enabled: true },
        ],
      }),
      { lockOptions: { staleMs: 120, heartbeatMs: 35, timeoutMs: 3_000 } },
    )
    await Promise.all([slowWriter, fastWriter])
    const afterHeartbeat = await loadImportConfig(dshHome)
    assert.equal(afterHeartbeat.sources.length, 2, 'heartbeat must protect slow writer and preserve both concurrent writes')
    assert.equal(afterHeartbeat.revision, 2)

    // 5. I4b: Stale directory at `.import.json.lock` obeys deadline & backoff with 0 unlink busy-loop calls
    const dirLockPath = join(dshHome, IMPORT_CONFIG_LOCK_FILENAME)
    await mkdir(dirLockPath, { recursive: true })
    const oldDate = new Date(Date.now() - 60_000)
    await utimes(dirLockPath, oldDate, oldDate)

    let dirUnlinkAttempts = 0
    fsp.unlink = Object.assign((...args) => {
      if (String(args[0] ?? '').includes(IMPORT_CONFIG_LOCK_FILENAME)) dirUnlinkAttempts += 1
      return origUnlink(...args)
    }, origUnlink)
    syncBuiltinESMExports()

    const t0 = performance.now()
    await assert.rejects(
      () => updateImportConfigLocked(
        dshHome,
        (cur) => cur,
        { lockOptions: { staleMs: 50, timeoutMs: 160 } },
      ),
      { code: 'IMPORT_CONFIG_LOCK_TIMEOUT' },
    )
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 1000, `stale directory lock must time out promptly, took ${elapsed}ms`)
    assert.equal(dirUnlinkAttempts, 0, 'must never busy-loop unlink on a directory lock')
    await rm(dirLockPath, { recursive: true, force: true })

    // 6. R2-02: DesktopShellBridge rejects paths carrying control chars rather than trimming them away
    const bridge = new DesktopShellBridge(async (url) => {
      if (url === '/__dsh_sora/api/bridge-config') {
        return new Response(JSON.stringify({ ok: true, csrfToken: 'tok', capabilities: { pickDirectory: true, pickFile: true }, fixedDrives: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, cancelled: false, path: '/tmp/data.JSON\n' }), { status: 200 })
    })
    const badFilePick = await bridge.pickFile('mcp-json')
    assert.equal(badFilePick.path, undefined)
    assert.ok(badFilePick.error && badFilePick.error.includes('control characters'))
    const badDirPick = await bridge.pickDirectory('Pick')
    assert.equal(badDirPick.path, undefined)
    assert.ok(badDirPick.error && badDirPick.error.includes('control characters'))
  } finally {
    fsp.unlink = origUnlink
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R3 B2: default dshHome derivation & host init validate homeDir/DSH_HOME first with 0 illegal probes', async () => {
  const fsp = (await import('node:fs')).promises
  const { syncBuiltinESMExports } = await import('node:module')
  const { homedir } = await import('node:os')
  const { Readable } = await import('node:stream')
  const { SessionImportEngine } = await import('../src/core/engine.ts')
  const { McpImportManager } = await import('../src/core/mcp-import.ts')
  const { SkillImportManager } = await import('../src/core/skills-import.ts')
  const { resolveEffectiveDshHome, resolveSafeDefaultDshHome } = await import('../src/core/security.ts')
  const { apply } = await import('../src/index.ts')

  assert.equal(resolveSafeDefaultDshHome('//m3-home-marker/share'), null)
  assert.equal(resolveSafeDefaultDshHome('/tmp/a/../m3-home-marker'), null)
  assert.equal(resolveEffectiveDshHome({ homeDir: '//m3-home-marker/share', env: {} }), null)
  assert.equal(resolveEffectiveDshHome({ homeDir: '/tmp/a/../m3-home-marker', env: {} }), null)
  assert.equal(resolveEffectiveDshHome({ env: { DSH_HOME: '//m3-home-marker/share' } }), null)

  const probed = []
  const origLstat = fsp.lstat
  const origStat = fsp.stat
  const origOpen = fsp.open
  const origReaddir = fsp.readdir
  const origRealpath = fsp.realpath
  const record = (op, p) => { probed.push(`${op}:${String(p ?? '')}`) }

  fsp.lstat = Object.assign((p, ...rest) => { record('lstat', p); return origLstat(p, ...rest) }, origLstat)
  fsp.stat = Object.assign((p, ...rest) => { record('stat', p); return origStat(p, ...rest) }, origStat)
  fsp.open = Object.assign((p, ...rest) => { record('open', p); return origOpen(p, ...rest) }, origOpen)
  fsp.readdir = Object.assign((p, ...rest) => { record('readdir', p); return origReaddir(p, ...rest) }, origReaddir)
  fsp.realpath = Object.assign((p, ...rest) => { record('realpath', p); return origRealpath(p, ...rest) }, origRealpath)
  syncBuiltinESMExports()

  const realDefaultDshHome = join(homedir(), '.dsh')
  const prevEnvDshHome = process.env.DSH_HOME
  try {
    for (const unsafeHome of ['//m3-home-marker/share', '/tmp/a/../m3-home-marker']) {
      probed.length = 0
      const engine = new SessionImportEngine()
      await engine.scan({ homeDir: unsafeHome, env: {}, useWorker: false })
      await new McpImportManager().scan({ homeDir: unsafeHome, env: {} })
      await new SkillImportManager().scan({ homeDir: unsafeHome, env: {} })
      const badProbes = probed.filter((entry) =>
        entry.includes('m3-home-marker') || entry.includes(realDefaultDshHome),
      )
      assert.deepEqual(badProbes, [], `unsafe homeDir ${unsafeHome} must trigger 0 probes to marker or real ~/.dsh`)
    }

    // Host plugin init with unsafe process.env.DSH_HOME must also trigger 0 probes
    probed.length = 0
    process.env.DSH_HOME = '//m3-home-marker/share'
    let prefixHandler = null
    const dispose = apply({
      webServer: {
        register(route) {
          prefixHandler = route.handler
          return () => {}
        },
      },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    }, {})
    try {
      const invoke = async (method, urlPath, bodyObj) => {
        let status = 0
        let raw = ''
        const req = Object.assign(Readable.from(bodyObj ? [JSON.stringify(bodyObj)] : []), {
          method,
          url: urlPath,
          headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
          socket: { remoteAddress: '127.0.0.1', on() {}, off() {} },
        })
        const res = {
          writableEnded: false,
          on() {},
          off() {},
          writeHead(s) { status = s },
          end(chunk) { raw = String(chunk ?? ''); this.writableEnded = true },
        }
        await prefixHandler(req, res)
        return { status, body: raw ? JSON.parse(raw) : {} }
      }
      const getCfg = await invoke('GET', '/api/dsh-sora/session-import/config')
      assert.equal(getCfg.status, 200)
      assert.deepEqual(getCfg.body.sources, [])
      const badWrite = await invoke('POST', '/api/dsh-sora/session-import/config', {
        action: 'update-preferences',
        preferences: { settlePreset: '3d' },
      })
      assert.equal(badWrite.status, 400)
      assert.equal(badWrite.body.code, 'INVALID_ROOT')
      const badHostProbes = probed.filter((entry) => entry.includes('m3-home-marker'))
      assert.deepEqual(badHostProbes, [], 'unsafe DSH_HOME in apply() must trigger 0 probes')
    } finally {
      dispose()
    }
  } finally {
    if (prevEnvDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevEnvDshHome
    fsp.lstat = origLstat
    fsp.stat = origStat
    fsp.open = origOpen
    fsp.readdir = origReaddir
    fsp.realpath = origRealpath
    syncBuiltinESMExports()
  }
})

it('M3-R3 B3: MCP blocks and redacts $(), $(()), backticks, nested/unclosed substitutions across all fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r3-b3-'))
  const dshHome = join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  try {
    const mcpFile = join(root, 'cmd-subst.json')
    await writeFile(mcpFile, JSON.stringify({
      mcpServers: {
        cmd_arg: {
          command: 'node',
          args: ['$(echo fixtureTextCmd)', '$(outer $(inner fixtureNestedCmd))', '$(echo fixtureUnclosed'],
          env: {
            ARITH: '$((1 + fixtureArith))',
            BT: '`echo fixtureBacktick`',
          },
          cwd: '/tmp/$(whoami fixtureCwd)',
        },
        cmd_bin: {
          command: 'run-$(id fixtureCmdBin)',
          args: ['--ok'],
        },
        http_subst: {
          type: 'http',
          url: 'https://example.com/mcp?x=$(echo fixtureUrl)',
          headers: {
            Authorization: 'Bearer $(echo fixtureHdr)',
            'X-Mixed': '${env:TOKEN:-$(echo } fixtureBrace)}',
          },
        },
      },
    }), 'utf8')

    const { McpImportManager } = await import('../src/core/mcp-import.ts')
    const mgr = new McpImportManager()
    const scan = await mgr.scan({ dshHome, customFile: mcpFile, env: {} })
    assert.equal(scan.items.length, 3)

    for (const item of scan.items) {
      assert.equal(item.status, 'blocked', `${item.targetName} must be blocked`)
      assert.equal(item.blockedReason, 'unsupported_template', `${item.targetName} blockedReason must be unsupported_template`)
      assert.ok(item.unsupportedTemplates.length > 0, `${item.targetName} must list redacted unsupportedTemplates`)
    }

    const argItem = scan.items.find((x) => x.targetName === 'cmd_arg')
    assert.ok(argItem.unsupportedTemplates.includes('$(<redacted>)'))
    assert.ok(argItem.unsupportedTemplates.includes('$((<redacted>))'))
    assert.ok(argItem.unsupportedTemplates.includes('`<redacted>`'))
    assert.deepEqual(argItem.preview.args, ['$(<redacted>)', '$(<redacted>)', '$(<redacted>)'])
    assert.equal(argItem.preview.env.ARITH, '$((<redacted>))')
    assert.equal(argItem.preview.env.BT, '`<redacted>`')
    assert.equal(argItem.preview.cwd, '/tmp/$(<redacted>)')

    const serialized = JSON.stringify(scan)
    for (const marker of [
      'fixtureTextCmd',
      'fixtureNestedCmd',
      'fixtureUnclosed',
      'fixtureArith',
      'fixtureBacktick',
      'fixtureCwd',
      'fixtureCmdBin',
      'fixtureUrl',
      'fixtureHdr',
      'fixtureBrace',
    ]) {
      assert.equal(serialized.includes(marker), false, `serialized MCP scan must NEVER leak ${marker}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R3 I4: atomic .reclaim mutex closes two-Worker concurrent stale-lock reclaim TOCTOU', async () => {
  const { Worker } = await import('node:worker_threads')
  const { readdir, utimes } = await import('node:fs/promises')
  const { IMPORT_CONFIG_LOCK_FILENAME, loadImportConfig } = await import('../src/core/saved-dirs.ts')
  const savedDirsUrl = new URL('../src/core/saved-dirs.ts', import.meta.url).href

  for (let round = 0; round < 3; round += 1) {
    const root = await mkdtemp(join(tmpdir(), `dsh-m3-r3-i4-${round}-`))
    const dshHome = join(root, 'dsh-home')
    await mkdir(dshHome, { recursive: true })
    try {
      // Seed an expired stale lock file so BOTH workers observe stale simultaneously.
      const lockPath = join(dshHome, IMPORT_CONFIG_LOCK_FILENAME)
      await writeFile(lockPath, JSON.stringify({ token: `dead-pid:${round}`, pid: 999999, createdAt: 1 }), { mode: 0o600 })
      const past = new Date(Date.now() - 60_000)
      await utimes(lockPath, past, past)

      const gate = new SharedArrayBuffer(4)
      const gateArr = new Int32Array(gate)

      const workerScript = `
        import { workerData, parentPort } from 'node:worker_threads';
        const { updateImportPreferences } = await import(workerData.savedDirsUrl);
        const arr = new Int32Array(workerData.gate);
        Atomics.add(arr, 0, 1);
        Atomics.notify(arr, 0);
        while (Atomics.load(arr, 0) < 2) {
          Atomics.wait(arr, 0, Atomics.load(arr, 0), 5);
        }
        const cfg = await updateImportPreferences(
          workerData.dshHome,
          workerData.patch,
          { lockOptions: { staleMs: 120, heartbeatMs: 30, timeoutMs: 5000 } },
        );
        parentPort.postMessage({ ok: true, revision: cfg.revision });
      `

      const runWorker = (patch) => new Promise((resolvePromise, rejectPromise) => {
        const w = new Worker(workerScript, {
          eval: true,
          execArgv: [],
          workerData: { savedDirsUrl, dshHome, patch, gate },
        })
        let settled = false
        w.on('message', (msg) => { settled = true; resolvePromise(msg) })
        w.on('error', (err) => { if (!settled) { settled = true; rejectPromise(err) } })
        w.on('exit', (code) => { if (!settled && code !== 0) rejectPromise(new Error(`worker exit ${code}`)) })
      })

      const [r1, r2] = await Promise.all([
        runWorker({ sessionViewMode: 'flat' }),
        runWorker({ settlePreset: '3d' }),
      ])
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)

      const finalCfg = await loadImportConfig(dshHome)
      assert.equal(finalCfg.revision, 2, `round ${round}: both stale-reclaim workers must commit sequentially without losing a write`)
      assert.equal(finalCfg.preferences.sessionViewMode, 'flat', `round ${round}: worker 1 update must survive`)
      assert.equal(finalCfg.preferences.settlePreset, '3d', `round ${round}: worker 2 update must survive`)

      const remaining = await readdir(dshHome)
      assert.equal(remaining.some((f) => f.includes('.lock') || f.includes('.reclaim') || f.includes('.tmp-')), false, 'zero lock/reclaim/tmp residue')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

it('M3-R3 I2: blocked I/O aborts promptly, Skill realpath abort skips SKILL.md, and /config validate-path stops reads on disconnect', async () => {
  const fsp = (await import('node:fs')).promises
  const { syncBuiltinESMExports } = await import('node:module')
  const { readFileBounded } = await import('../src/core/security.ts')
  const { SkillImportManager } = await import('../src/core/skills-import.ts')
  const { apply } = await import('../src/index.ts')

  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r3-i2-'))
  const dshHome = join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  const origOpen = fsp.open
  const origRealpath = fsp.realpath
  const origLstat = fsp.lstat

  try {
    // I2a: Blocked `open()` rejects promptly on AbortSignal AND closes late-resolving FileHandle
    const targetFile = join(root, 'slow.json')
    await writeFile(targetFile, '{"ok":true}', 'utf8')
    let lateCloseCalled = false
    let resolveDelayedOpen = null
    fsp.open = Object.assign((p, ...rest) => {
      if (String(p) === targetFile) {
        return new Promise((res) => {
          resolveDelayedOpen = () => res({
            stat: async () => ({ isFile: () => true, dev: 1n, ino: 1n, size: 11n }),
            read: async () => ({ bytesRead: 0 }),
            close: async () => { lateCloseCalled = true },
          })
        })
      }
      return origOpen(p, ...rest)
    }, origOpen)
    syncBuiltinESMExports()

    const openCtrl = new AbortController()
    setTimeout(() => openCtrl.abort(), 35)
    const t0 = performance.now()
    await assert.rejects(
      () => readFileBounded(targetFile, 4096, undefined, undefined, { signal: openCtrl.signal }),
      { code: 'SCAN_ABORTED' },
    )
    assert.ok(performance.now() - t0 < 300, 'blocked open must abort promptly')
    resolveDelayedOpen?.()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(lateCloseCalled, true, 'late-resolving FileHandle after abort must be closed to avoid FD leak')
    fsp.open = origOpen
    syncBuiltinESMExports()

    // I2b: After Skill root `realpath`, aborting MUST NOT invoke `realpath(SKILL.md)`
    const skillRoot = join(root, 'skill-dir')
    const skillMd = join(skillRoot, 'SKILL.md')
    await mkdir(skillRoot, { recursive: true })
    await writeFile(skillMd, '---\nname: demo-skill\ndescription: test\n---\nbody\n', 'utf8')
    const rpCtrl = new AbortController()
    let skillMdRealpathCalls = 0
    fsp.realpath = Object.assign(async (p, ...rest) => {
      const s = String(p)
      if (s === skillMd) skillMdRealpathCalls += 1
      const out = await origRealpath(p, ...rest)
      if (s === skillRoot) rpCtrl.abort()
      return out
    }, origRealpath)
    syncBuiltinESMExports()

    await assert.rejects(
      () => readFileBounded(skillMd, 4096, skillRoot, undefined, { signal: rpCtrl.signal }),
      { code: 'SCAN_ABORTED' },
    )
    assert.equal(skillMdRealpathCalls, 0, 'must not call realpath(SKILL.md) after abort during root realpath')
    fsp.realpath = origRealpath
    syncBuiltinESMExports()

    // I2c: Blocked deep `lstat()` inside `measureSkillDirSafe` respects short deadlineAtMs promptly
    const deepSub = join(skillRoot, 'nested-sub')
    const deepFile = join(deepSub, 'slow.txt')
    await mkdir(deepSub, { recursive: true })
    await writeFile(deepFile, 'payload', 'utf8')
    fsp.lstat = Object.assign((p, ...rest) => {
      if (String(p).endsWith('slow.txt')) {
        return new Promise((res) => {
          const t = setTimeout(() => res(origLstat(p, ...rest)), 4_000)
          if (typeof t.unref === 'function') t.unref()
        })
      }
      return origLstat(p, ...rest)
    }, origLstat)
    syncBuiltinESMExports()

    const tSkill = performance.now()
    const skillRes = await new SkillImportManager().scan({
      dshHome,
      customDir: skillRoot,
      networkProbeTimeoutMs: 120,
    })
    assert.ok(performance.now() - tSkill < 700, 'blocked deep skill lstat must abort on deadline promptly')
    assert.ok(skillRes.warnings.some((w) => /timed out|timeout budget/i.test(w.message)), 'must report timeout warning')
    fsp.lstat = origLstat
    syncBuiltinESMExports()

    // I2d: HTTP POST /config { action: 'validate-path' } stops reading chunks immediately when client disconnects
    const bigMcp = join(root, 'big-mcp.json')
    const pad = 'x'.repeat(280 * 1024)
    await writeFile(bigMcp, JSON.stringify({ mcpServers: { big: { command: 'node', args: [pad] } } }), 'utf8')
    let readChunksObserved = 0
    let triggerDisconnect = null
    fsp.open = Object.assign(async (p, ...rest) => {
      const fh = await origOpen(p, ...rest)
      if (String(p).endsWith('big-mcp.json')) {
        const origRead = fh.read.bind(fh)
        fh.read = async (...rArgs) => {
          readChunksObserved += 1
          const out = await origRead(...rArgs)
          if (readChunksObserved === 1 && triggerDisconnect) {
            triggerDisconnect()
            await new Promise((r) => setTimeout(r, 10))
          }
          return out
        }
      }
      return fh
    }, origOpen)
    syncBuiltinESMExports()

    let prefixHandler = null
    const dispose = apply({
      dshHome,
      webServer: {
        register(route) {
          prefixHandler = route.handler
          return () => {}
        },
      },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    }, { dshHome })
    try {
      const { EventEmitter } = await import('node:events')
      const { Readable } = await import('node:stream')
      const req = Object.assign(Readable.from([JSON.stringify({ action: 'validate-path', kind: 'mcp-file', path: bigMcp })]), {
        method: 'POST',
        url: '/api/dsh-sora/session-import/config',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
        socket: new EventEmitter(),
      })
      req.socket.remoteAddress = '127.0.0.1'
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        status: 0,
        body: '',
        writeHead(s) { this.status = s },
        end(c) { this.body = String(c ?? ''); this.writableEnded = true },
      })
      triggerDisconnect = () => { res.emit('close') }
      await prefixHandler(req, res)
      assert.equal(res.status, 499, 'client disconnect mid-validate-path must abort with 499')
      assert.ok(readChunksObserved <= 2, `must stop chunk reads on client disconnect (observed ${readChunksObserved})`)
    } finally {
      dispose()
    }
  } finally {
    fsp.open = origOpen
    fsp.realpath = origRealpath
    fsp.lstat = origLstat
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R3 I3: migration never swallows CONFIG_INTEGRITY_VIOLATION and tampered 0o644 config is never adopted by GET', async () => {
  if (process.platform === 'win32') return
  const { chmod, lstat, unlink } = await import('node:fs/promises')
  const {
    IMPORT_CONFIG_FILENAME,
    SAVED_DIRS_FILENAME,
    loadImportConfig,
    updateImportConfigLocked,
    updateImportPreferences,
  } = await import('../src/core/saved-dirs.ts')

  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r3-i3-'))
  try {
    // I3a: Normal POST tampered with 0o644 forged config -> rejects AND subsequent GET never adopts forged 30d / rev 42
    const dshNormal = join(root, 'normal')
    await mkdir(dshNormal, { recursive: true })
    const initial = await updateImportPreferences(dshNormal, { settlePreset: '7d' })
    assert.equal(initial.revision, 1)
    assert.equal(initial.preferences.settlePreset, '7d')

    const forgedPayload = JSON.stringify({
      schemaVersion: 1,
      revision: 42,
      sources: [],
      preferences: { settlePreset: '30d' },
    }) + '\n'

    await assert.rejects(
      () => updateImportConfigLocked(
        dshNormal,
        (cur) => ({ ...cur, preferences: { settlePreset: '1d' } }),
        {
          onBeforeRename: async (tmpPath) => {
            await unlink(tmpPath)
            await writeFile(tmpPath, forgedPayload, { mode: 0o644 })
            await chmod(tmpPath, 0o644)
          },
        },
      ),
      { code: 'CONFIG_INTEGRITY_VIOLATION' },
    )

    const afterTamperedPost = await loadImportConfig(dshNormal)
    assert.equal(afterTamperedPost.revision, 1, 'subsequent GET must restore prior valid revision, never forged 42')
    assert.equal(afterTamperedPost.preferences.settlePreset, '7d', 'subsequent GET must keep prior valid 7d, never forged 30d')
    const normalSt = await lstat(join(dshNormal, IMPORT_CONFIG_FILENAME))
    assert.equal(normalSt.mode & 0o777, 0o600)

    // I3b: Direct out-of-band 0o644 config file on disk is rejected on GET with CONFIG_INTEGRITY_VIOLATION
    await chmod(join(dshNormal, IMPORT_CONFIG_FILENAME), 0o644)
    await assert.rejects(
      () => loadImportConfig(dshNormal),
      { code: 'CONFIG_INTEGRITY_VIOLATION' },
    )

    // I3c: Legacy migration tampered with 0o644 forged file MUST reject (never swallow into 200) and clean up forged target
    const dshMigrate = join(root, 'migrate')
    const realLegacyDir = join(root, 'legacy-src')
    await mkdir(dshMigrate, { recursive: true })
    await mkdir(realLegacyDir, { recursive: true })
    await writeFile(join(dshMigrate, SAVED_DIRS_FILENAME), JSON.stringify({
      schemaVersion: 1,
      dirs: [{ path: realLegacyDir, addedAt: 1000, enabled: true }],
    }), 'utf8')

    await assert.rejects(
      () => loadImportConfig(dshMigrate, {
        onBeforeRename: async (tmpPath) => {
          await unlink(tmpPath)
          await writeFile(tmpPath, forgedPayload, { mode: 0o644 })
          await chmod(tmpPath, 0o644)
        },
      }),
      { code: 'CONFIG_INTEGRITY_VIOLATION' },
    )
    // Forged import.json must have been removed so legacy file is unshadowed
    await assert.rejects(() => lstat(join(dshMigrate, IMPORT_CONFIG_FILENAME)), { code: 'ENOENT' })

    // Subsequent clean GET cleanly migrates the genuine legacy source (not forged 30d / rev 42)
    const cleanMigrated = await loadImportConfig(dshMigrate)
    assert.equal(cleanMigrated.revision, 1)
    assert.equal(cleanMigrated.sources.length, 1)
    assert.equal(cleanMigrated.preferences.settlePreset, undefined)
    const migSt = await lstat(join(dshMigrate, IMPORT_CONFIG_FILENAME))
    assert.equal(migSt.mode & 0o777, 0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R4 B3: MCP redacts nested-quoted command substitutions, env_http_headers, bearer_token_env_var, and tainted map keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r4-b3-'))
  const dshHome = join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  try {
    const mcpFile = join(root, 'nested-and-keys.json')
    await writeFile(mcpFile, JSON.stringify({
      mcpServers: {
        nested_quotes: {
          command: 'node',
          args: [
            '$(echo "$(echo fixtureNestedQ1)")',
            '$(echo "$(echo "fixtureNestedQ2")")',
            '$(echo "a \\" $(echo fixtureEscQ3)")',
            '$(echo "$(echo \'a)b\' fixtureSingleQ4)")',
          ],
        },
        special_http_fields: {
          type: 'http',
          url: 'https://example.com/mcp',
          env_http_headers: {
            'X-Cmd': '$(echo fixtureEnvHdrVal)',
            'X-Tpl': '${env:TOKEN:-fixtureEnvHdrTpl}',
            'X-Raw': 'raw fixtureRawEnvVal',
          },
          bearer_token_env_var: '$(echo fixtureBearerVal)',
        },
        tainted_env_keys: {
          command: 'node',
          args: ['server.js'],
          env: {
            '$(echo fixtureEnvKey)': 'plain',
            'K_${env:A:-fixtureEnvKeyTpl}': 'plain',
          },
        },
        tainted_hdr_keys: {
          type: 'http',
          url: 'https://example.com/mcp2',
          headers: {
            'X-$(echo fixtureHdrKey)': 'ok',
            'X-${env:B:-fixtureHdrKeyTpl}': 'ok',
          },
          env_http_headers: {
            'X-$(echo fixtureEnvHdrKey)': 'VALID_ENV_NAME',
          },
        },
      },
    }), 'utf8')

    const { McpImportManager } = await import('../src/core/mcp-import.ts')
    const scan = await new McpImportManager().scan({ dshHome, customFile: mcpFile, env: {} })
    assert.equal(scan.items.length, 4)

    for (const item of scan.items) {
      assert.equal(item.status, 'blocked', `${item.targetName} must be blocked (never status=new)`)
      assert.equal(item.blockedReason, 'unsupported_template', `${item.targetName} must report unsupported_template`)
      assert.ok(item.unsupportedTemplates.length > 0, `${item.targetName} must record redacted unsupportedTemplates`)
    }

    const nestedItem = scan.items.find((x) => x.targetName === 'nested_quotes')
    assert.deepEqual(nestedItem.preview.args, ['$(<redacted>)', '$(<redacted>)', '$(<redacted>)', '$(<redacted>)'])

    const specialItem = scan.items.find((x) => x.targetName === 'special_http_fields')
    assert.deepEqual(specialItem.missingEnvVars, [], 'invalid env_http_headers / bearer_token_env_var must never enter missingEnvVars')

    const serialized = JSON.stringify(scan)
    for (const marker of [
      'fixtureNestedQ1',
      'fixtureNestedQ2',
      'fixtureEscQ3',
      'fixtureSingleQ4',
      'fixtureEnvHdrVal',
      'fixtureEnvHdrTpl',
      'fixtureRawEnvVal',
      'fixtureBearerVal',
      'fixtureEnvKey',
      'fixtureEnvKeyTpl',
      'fixtureHdrKey',
      'fixtureHdrKeyTpl',
      'fixtureEnvHdrKey',
    ]) {
      assert.equal(serialized.includes(marker), false, `MCP scan response must NEVER leak ${marker}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R4 I4: monotonic epoch slot lock survives pre-existing stale slots and >staleMs writer stalls with zero lost updates', async () => {
  const { Worker } = await import('node:worker_threads')
  const { readdir, utimes } = await import('node:fs/promises')
  const {
    IMPORT_CONFIG_LOCK_DIRNAME,
    loadImportConfig,
    updateImportConfigLocked,
  } = await import('../src/core/saved-dirs.ts')
  const savedDirsUrl = new URL('../src/core/saved-dirs.ts', import.meta.url).href

  // Part A: 3 rounds of two real Workers racing on a pre-existing expired slot-5.lock
  for (let round = 0; round < 3; round += 1) {
    const root = await mkdtemp(join(tmpdir(), `dsh-m3-r4-i4-stale-${round}-`))
    const dshHome = join(root, 'dsh-home')
    const lockDir = join(dshHome, IMPORT_CONFIG_LOCK_DIRNAME)
    await mkdir(lockDir, { recursive: true })
    try {
      const staleSlot = join(lockDir, 'slot-5.lock')
      await writeFile(staleSlot, JSON.stringify({ token: `dead:${round}`, epoch: 5, pid: 999999 }), { mode: 0o600 })
      const past = new Date(Date.now() - 60_000)
      await utimes(staleSlot, past, past)

      const gate = new SharedArrayBuffer(4)
      const workerScript = `
        import { workerData, parentPort } from 'node:worker_threads';
        const { updateImportPreferences } = await import(workerData.savedDirsUrl);
        const arr = new Int32Array(workerData.gate);
        Atomics.add(arr, 0, 1);
        Atomics.notify(arr, 0);
        while (Atomics.load(arr, 0) < 2) {
          Atomics.wait(arr, 0, Atomics.load(arr, 0), 5);
        }
        const cfg = await updateImportPreferences(
          workerData.dshHome,
          workerData.patch,
          { lockOptions: { staleMs: 120, heartbeatMs: 30, timeoutMs: 5000 } },
        );
        parentPort.postMessage({ ok: true, revision: cfg.revision });
      `
      const runWorker = (patch) => new Promise((res, rej) => {
        const w = new Worker(workerScript, {
          eval: true,
          execArgv: [],
          workerData: { savedDirsUrl, dshHome, patch, gate },
        })
        let settled = false
        w.on('message', (m) => { settled = true; res(m) })
        w.on('error', (e) => { if (!settled) { settled = true; rej(e) } })
        w.on('exit', (code) => { if (!settled && code !== 0) rej(new Error(`worker exit ${code}`)) })
      })

      const [r1, r2] = await Promise.all([
        runWorker({ sessionViewMode: 'flat' }),
        runWorker({ settlePreset: '3d' }),
      ])
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)
      assert.deepEqual([r1.revision, r2.revision].sort((a, b) => a - b), [1, 2], `round ${round}: revisions must be strictly [1, 2]`)

      const finalCfg = await loadImportConfig(dshHome)
      assert.equal(finalCfg.revision, 2)
      assert.equal(finalCfg.preferences.sessionViewMode, 'flat')
      assert.equal(finalCfg.preferences.settlePreset, '3d')

      const slotEntries = await readdir(lockDir)
      assert.ok(slotEntries.includes('slot-7.done'), `round ${round}: monotonic epoch must advance to slot-7.done (got ${slotEntries.join(',')})`)
      assert.equal(slotEntries.some((f) => f === 'slot-6.lock' || f === 'slot-7.lock'), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // Part B: Frozen writer stalls past staleMs (heartbeat suppressed) while peer advances epoch;
  // frozen writer detects higher epoch before rename, retries CAS on new revision, ZERO lost writes!
  const stallRoot = await mkdtemp(join(tmpdir(), 'dsh-m3-r4-i4-stall-'))
  const stallDshHome = join(stallRoot, 'dsh-home')
  await mkdir(stallDshHome, { recursive: true })
  try {
    const workerScript = `
      import { workerData, parentPort } from 'node:worker_threads';
      const { updateImportConfigLocked } = await import(workerData.savedDirsUrl);
      let firstRun = true;
      const cfg = await updateImportConfigLocked(
        workerData.dshHome,
        async (cur) => {
          if (firstRun && workerData.stallMs > 0) {
            firstRun = false;
            await new Promise((r) => setTimeout(r, workerData.stallMs));
          }
          return { ...cur, preferences: { ...cur.preferences, ...workerData.patch } };
        },
        { lockOptions: { staleMs: 120, heartbeatMs: workerData.heartbeatMs, timeoutMs: 5000 } },
      );
      parentPort.postMessage({ ok: true, revision: cfg.revision });
    `
    const spawnStallWorker = (patch, stallMs, heartbeatMs) => new Promise((res, rej) => {
      const w = new Worker(workerScript, {
        eval: true,
        execArgv: [],
        workerData: { savedDirsUrl, dshHome: stallDshHome, patch, stallMs, heartbeatMs },
      })
      let settled = false
      w.on('message', (m) => { settled = true; res(m) })
      w.on('error', (e) => { if (!settled) { settled = true; rej(e) } })
      w.on('exit', (code) => { if (!settled && code !== 0) rej(new Error(`worker exit ${code}`)) })
    })

    // Worker 1 acquires slot-1.lock and stalls 280ms with heartbeat suppressed (> staleMs=120ms)
    const p1 = spawnStallWorker({ sessionViewMode: 'flat' }, 280, 60_000)
    await new Promise((r) => setTimeout(r, 150))
    // Worker 2 observes stale slot-1.lock, advances to slot-2.lock (no unlink!), commits rev 1
    const p2 = spawnStallWorker({ settlePreset: '3d' }, 0, 30)

    const [res1, res2] = await Promise.all([p1, p2])
    assert.equal(res1.ok, true)
    assert.equal(res2.ok, true)
    assert.deepEqual([res1.revision, res2.revision].sort((a, b) => a - b), [1, 2])

    const finalStallCfg = await loadImportConfig(stallDshHome)
    assert.equal(finalStallCfg.revision, 2)
    assert.equal(finalStallCfg.preferences.sessionViewMode, 'flat', 'stalled writer must retry and preserve its preference')
    assert.equal(finalStallCfg.preferences.settlePreset, '3d', 'preempting writer preference must never be overwritten')
  } finally {
    await rm(stallRoot, { recursive: true, force: true })
  }
})

it('M3-R4 I2: mcp-import customDir blocked lstat aborts & times out promptly via raceWithAbortAndDeadline', async () => {
  const fsp = (await import('node:fs')).promises
  const { syncBuiltinESMExports } = await import('node:module')
  const { McpImportManager } = await import('../src/core/mcp-import.ts')

  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r4-i2-'))
  const dshHome = join(root, 'dsh-home')
  const customDir = join(root, 'custom-mcp-dir')
  await mkdir(dshHome, { recursive: true })
  await mkdir(customDir, { recursive: true })
  const mcpJson = join(customDir, 'mcp.json')
  await writeFile(mcpJson, JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['a.js'] } } }), 'utf8')

  const origLstat = fsp.lstat
  try {
    let seenCount = 0
    fsp.lstat = Object.assign((p, ...rest) => {
      if (String(p).endsWith('mcp.json')) {
        seenCount += 1
        // Let assertNoSymlinkComponents pass first, then stall readExistingConfigFile's lstat (mcp-import.ts:1362)
        if (seenCount >= 2) {
          return new Promise((res) => {
            const t = setTimeout(() => res(origLstat(p, ...rest)), 3_000)
            if (typeof t.unref === 'function') t.unref()
          })
        }
      }
      return origLstat(p, ...rest)
    }, origLstat)
    syncBuiltinESMExports()

    // 1. AbortSignal interrupts blocked lstat promptly
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 40)
    const tAbort = performance.now()
    await assert.rejects(
      () => new McpImportManager().scan({ dshHome, customDir, signal: ctrl.signal }),
      { code: 'SCAN_ABORTED' },
    )
    assert.ok(performance.now() - tAbort < 350, 'customDir blocked lstat must abort promptly')

    // 2. Deadline timeout interrupts blocked lstat within budget
    seenCount = 0
    const tTimeout = performance.now()
    const res = await new McpImportManager().scan({ dshHome, customDir, networkProbeTimeoutMs: 140 })
    const elapsed = performance.now() - tTimeout
    assert.ok(elapsed < 450, `customDir blocked lstat must honor timeout budget (took ${elapsed}ms)`)
    assert.ok(res.warnings.some((w) => /timed out|timeout/i.test(w.message)), 'must report timeout warning')
  } finally {
    fsp.lstat = origLstat
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

it('M3-R4 I3: concurrent GET colliding with publish-window 0o644 forged file NEVER adopts forged config (single-handle fh.stat+read)', async () => {
  if (process.platform === 'win32') return
  const fsp = (await import('node:fs')).promises
  const { syncBuiltinESMExports } = await import('node:module')
  const { chmod, unlink } = await import('node:fs/promises')
  const {
    IMPORT_CONFIG_FILENAME,
    loadImportConfig,
    updateImportConfigLocked,
    updateImportPreferences,
  } = await import('../src/core/saved-dirs.ts')

  const root = await mkdtemp(join(tmpdir(), 'dsh-m3-r4-i3-'))
  const dshHome = join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  const origRename = fsp.rename
  try {
    await updateImportPreferences(dshHome, { settlePreset: '7d' })
    const cfgPath = join(dshHome, IMPORT_CONFIG_FILENAME)
    const forgedPayload = JSON.stringify({
      schemaVersion: 1,
      revision: 42,
      sources: [],
      preferences: { settlePreset: '30d' },
    }) + '\n'

    let concurrentGetResult = null
    let concurrentGetError = null
    let firedConcurrentGet = false

    // Intercept the exact moment `rename(tmpPath, import.json)` puts the forged 0o644 file on disk
    // BEFORE post-rename neutralization runs, and fire a concurrent `loadImportConfig` (GET)!
    fsp.rename = Object.assign(async (from, to) => {
      await origRename(from, to)
      if (!firedConcurrentGet && String(to).endsWith(`/${IMPORT_CONFIG_FILENAME}`)) {
        firedConcurrentGet = true
        try {
          concurrentGetResult = await loadImportConfig(dshHome)
        } catch (err) {
          concurrentGetError = err
        }
      }
    }, origRename)
    syncBuiltinESMExports()

    await assert.rejects(
      () => updateImportConfigLocked(
        dshHome,
        (cur) => ({ ...cur, preferences: { settlePreset: '1d' } }),
        {
          onBeforeRename: async (tmpPath) => {
            await unlink(tmpPath)
            await writeFile(tmpPath, forgedPayload, { mode: 0o644 })
            await chmod(tmpPath, 0o644)
          },
        },
      ),
      { code: 'CONFIG_INTEGRITY_VIOLATION' },
    )

    assert.equal(firedConcurrentGet, true, 'concurrent GET must have fired inside publish window')
    assert.equal(concurrentGetResult, null, 'concurrent GET colliding with forged 0o644 MUST NEVER succeed with 200')
    assert.equal(concurrentGetError?.code, 'CONFIG_INTEGRITY_VIOLATION', 'concurrent GET must reject forged 0o644 via single-handle fh.stat()')

    // After neutralization completes, subsequent clean GET reads back the restored legitimate 0o600 config
    const restored = await loadImportConfig(dshHome)
    assert.equal(restored.revision, 1)
    assert.equal(restored.preferences.settlePreset, '7d')
  } finally {
    fsp.rename = origRename
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

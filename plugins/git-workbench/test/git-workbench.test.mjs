import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  API_PREFIX_PATH,
  apply as applyHost,
  createGitWorkbenchHttpHandler,
  createGitWorkbenchService,
  GIT_WORKBENCH_CSRF_HEADER,
  GIT_WORKBENCH_CUSTOM_HEADER,
  GitWorkbenchCsrfStore,
  parseSafeGateCommand,
  validateGitRefName,
  validateRepoRelativePath,
} from '../src/index.ts'

import {
  apply as applyClient,
  COMPOSER_OVERLAY_ID,
  COMPOSER_OVERLAY_SLOT,
  GIT_TAB_ID,
  GIT_TAB_KIND,
  GIT_WORKBENCH_CSS,
  HEADER_BRANCH_PILL_ID,
  HEADER_BRANCH_PILL_ORDER,
  HEADER_UTILITIES_SLOT,
  RIGHTBAR_TAB_SLOT,
  RIGHTBAR_TAB_TITLE_SLOT,
} from '../src/client/index.ts'

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Test Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Test Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  }).trim()
}

function createTempRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-gw-test-')))
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test Dev')
  git(dir, 'config', 'user.email', 'dev@example.com')
  writeFileSync(join(dir, 'README.md'), '# Demo Repo\nline 1\n', 'utf8')
  writeFileSync(join(dir, 'app.txt'), 'alpha\nbeta\ngamma\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', 'chore: initial commit')
  return dir
}

async function invokeHttp(handler, { method = 'GET', url, headers = {}, body = null }) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {}
  for (const [k, v] of Object.entries(headers)) {
    req.headers[k.toLowerCase()] = v
  }

  let statusCode = 200
  const respHeaders = {}
  let respBody = ''
  const res = {
    writableEnded: false,
    writeHead(code, hdrs = {}) {
      statusCode = code
      for (const [k, v] of Object.entries(hdrs)) {
        respHeaders[k.toLowerCase()] = String(v)
      }
    },
    end(chunk = '') {
      respBody += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      res.writableEnded = true
    },
  }

  const p = handler(req, res)
  if (body !== null) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'))
      req.emit('end')
    })
  } else {
    queueMicrotask(() => req.emit('end'))
  }
  await p

  let json = null
  try {
    json = JSON.parse(respBody)
  } catch { /* ignore */ }
  return { status: statusCode, headers: respHeaders, text: respBody, json }
}

describe('@dsh-sora/dsh-git-workbench: real Git repo operations, merges, conflicts & worktrees', () => {
  it('inspects non-Git vs Git repos, stages/unstages/discards, diffs with truncation, commits & amends, and generates AI commit messages', async () => {
    const nonGit = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-gw-nongit-')))
    const repo = createTempRepo()
    try {
      const llmMock = {
        listProviders: () => [{ id: 'local-llm', models: ['mock-model'] }],
        async *stream() {
          yield { text: 'feat: update app content' }
        },
      }
      const svc = createGitWorkbenchService({
        getLlm: () => llmMock,
        probeGh: async () => false,
      })

      // Non-Git directory degrades cleanly without throwing
      const nonGitInfo = await svc.inspect(nonGit)
      assert.equal(nonGitInfo.isGitRepo, false)
      assert.equal(nonGitInfo.conflictKind, 'none')
      assert.equal(nonGitInfo.remoteType, 'local')

      // Git inspect
      const info = await svc.inspect(repo)
      assert.equal(info.isGitRepo, true)
      assert.equal(info.currentBranch, 'main')
      assert.equal(info.baseBranch, 'main')
      assert.equal(info.isClean, true)
      assert.equal(info.remoteType, 'local')
      assert.equal(info.ghAvailable, false)

      // Modify tracked file + add untracked file
      writeFileSync(join(repo, 'app.txt'), 'alpha\nbeta-edited\ngamma\n', 'utf8')
      writeFileSync(join(repo, 'notes.txt'), 'lineA\nlineB\nlineC\n', 'utf8')

      const st1 = await svc.status(repo)
      assert.equal(st1.isClean, false)
      assert.equal(st1.unstaged.length, 1)
      assert.equal(st1.untracked.length, 1)

      // Diff tracked & untracked + truncation guard
      const dTracked = await svc.diff(repo, 'app.txt', { staged: false })
      assert.match(dTracked.diff, /-beta/)
      assert.match(dTracked.diff, /\+beta-edited/)

      const dUntracked = await svc.diff(repo, 'notes.txt', { staged: false, maxLines: 4 })
      assert.equal(dUntracked.truncated, true)
      assert.match(dUntracked.diff, /\+lineA/)

      // Discard untracked file
      const stAfterDiscardUntracked = await svc.discard(repo, ['notes.txt'])
      assert.equal(stAfterDiscardUntracked.untracked.length, 0)
      assert.equal(existsSync(join(repo, 'notes.txt')), false)

      // Stage -> unstage -> discard tracked -> re-edit & stage
      const stStaged = await svc.stage(repo, ['app.txt'])
      assert.equal(stStaged.staged.length, 1)
      assert.equal(stStaged.unstaged.length, 0)

      const dStaged = await svc.diff(repo, 'app.txt', { staged: true })
      assert.match(dStaged.diff, /\+beta-edited/)

      const stUnstaged = await svc.unstage(repo, ['app.txt'])
      assert.equal(stUnstaged.staged.length, 0)
      assert.equal(stUnstaged.unstaged.length, 1)

      const stDiscarded = await svc.discard(repo, ['app.txt'])
      assert.equal(stDiscarded.isClean, true)
      assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'alpha\nbeta\ngamma\n')

      // Stage new change, AI commit message generation, commit, then amend
      writeFileSync(join(repo, 'app.txt'), 'alpha\nbeta-v2\ngamma\n', 'utf8')
      await svc.stage(repo, 'all')

      const aiMsg = await svc.generateCommitMessage(repo)
      assert.equal(aiMsg.ok, true)
      assert.equal(aiMsg.message, 'feat: update app content')

      // Missing LLM returns friendly Chinese error without throwing
      const svcNoLlm = createGitWorkbenchService({ probeGh: async () => false })
      const noLlmRes = await svcNoLlm.generateCommitMessage(repo)
      assert.equal(noLlmRes.ok, false)
      assert.match(noLlmRes.error ?? '', /模型/)

      const c1 = await svc.commit(repo, { message: aiMsg.message })
      assert.ok(c1.sha.length >= 7)

      writeFileSync(join(repo, 'app.txt'), 'alpha\nbeta-v2-amended\ngamma\n', 'utf8')
      await svc.stage(repo, ['app.txt'])
      const c2 = await svc.commit(repo, { message: 'feat: update app content (amended)', amend: true })
      assert.notEqual(c2.sha, c1.sha)
      assert.equal(git(repo, 'log', '-1', '--pretty=%s'), 'feat: update app content (amended)')
    } finally {
      rmSync(nonGit, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('switches branches safely and rejects switch when worktree is dirty', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })
      git(repo, 'branch', 'feat/clean-switch')

      // Dirty worktree -> rejected with DIRTY_WORKTREE
      writeFileSync(join(repo, 'app.txt'), 'dirty edit\n', 'utf8')
      await assert.rejects(
        () => svc.switchBranch(repo, 'feat/clean-switch'),
        (err) => err && err.code === 'DIRTY_WORKTREE',
      )

      // Clean worktree -> succeeds
      await svc.discard(repo, ['app.txt'])
      const switched = await svc.switchBranch(repo, 'feat/clean-switch')
      assert.equal(switched.branch, 'feat/clean-switch')
      const br = await svc.listBranches(repo)
      assert.equal(br.currentBranch, 'feat/clean-switch')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('executes squash, ff-only, rebase-ff merges, blocks on failing gateCmd, handles real conflicts + abortOperation, and cleans up safely with -d', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })

      // 1. FF-only merge from isolated worktree + auto cleanup (worktree removed + branch -d deleted)
      const wtFf = await svc.createWorktree(repo, { branch: 'feat/ff-task', baseBranch: 'main' })
      assert.ok(wtFf.path.includes(join('.agents', 'worktrees', 'feat-ff-task')))
      writeFileSync(join(wtFf.path, 'ff.txt'), 'fast-forward change\n', 'utf8')
      await svc.stage(wtFf.path, ['ff.txt'])
      await svc.commit(wtFf.path, { message: 'feat: add ff.txt' })

      // Gate failure must block merge and leave main untouched
      const gateBlocked = await svc.mergeLocal(wtFf.path, {
        sourceBranch: 'feat/ff-task',
        targetBranch: 'main',
        strategy: 'ff-only',
        gateCmd: 'node --invalid-flag-that-fails',
        cleanupAfterMerge: true,
      })
      assert.equal(gateBlocked.ok, false)
      assert.equal(gateBlocked.stage, 'gate')
      assert.equal(gateBlocked.code, 'GATE_FAILED')
      assert.equal(existsSync(join(repo, 'ff.txt')), false)

      // Passing gate + ff-only merge + auto cleanup
      const ffMerged = await svc.mergeLocal(wtFf.path, {
        sourceBranch: 'feat/ff-task',
        targetBranch: 'main',
        strategy: 'ff-only',
        gateCmd: 'node --version',
        cleanupAfterMerge: true,
      })
      assert.equal(ffMerged.ok, true)
      assert.equal(ffMerged.worktreeRemoved, true)
      assert.equal(ffMerged.branchDeleted, true)
      assert.equal(existsSync(join(repo, 'ff.txt')), true)
      assert.equal(existsSync(wtFf.path), false)

      // 2. Rebase-ff merge when main has moved ahead (non-conflicting) + auto cleanup (-d)
      const wtRb = await svc.createWorktree(repo, { branch: 'feat/rebase-task', baseBranch: 'main' })
      writeFileSync(join(wtRb.path, 'rb.txt'), 'rebased feature\n', 'utf8')
      await svc.stage(wtRb.path, ['rb.txt'])
      await svc.commit(wtRb.path, { message: 'feat: add rb.txt' })

      // Advance main on a different file
      writeFileSync(join(repo, 'main-only.txt'), 'main moved\n', 'utf8')
      await svc.stage(repo, ['main-only.txt'])
      await svc.commit(repo, { message: 'chore: main moved ahead' })

      const rbMerged = await svc.mergeLocal(wtRb.path, {
        sourceBranch: 'feat/rebase-task',
        targetBranch: 'main',
        strategy: 'rebase-ff',
        cleanupAfterMerge: true,
      })
      assert.equal(rbMerged.ok, true)
      assert.equal(rbMerged.worktreeRemoved, true)
      assert.equal(rbMerged.branchDeleted, true)
      assert.equal(existsSync(join(repo, 'rb.txt')), true)

      // 3. Squash merge (2 commits compressed into 1 on main; strict -d preserves unmerged-ancestry branch!)
      const wtSq = await svc.createWorktree(repo, { branch: 'feat/squash-task', baseBranch: 'main' })
      writeFileSync(join(wtSq.path, 'sq.txt'), 'step1\n', 'utf8')
      await svc.stage(wtSq.path, ['sq.txt'])
      await svc.commit(wtSq.path, { message: 'wip: step 1' })
      writeFileSync(join(wtSq.path, 'sq.txt'), 'step1\nstep2\n', 'utf8')
      await svc.stage(wtSq.path, ['sq.txt'])
      await svc.commit(wtSq.path, { message: 'wip: step 2' })

      const sqMerged = await svc.mergeLocal(wtSq.path, {
        sourceBranch: 'feat/squash-task',
        targetBranch: 'main',
        strategy: 'squash',
        cleanupAfterMerge: true,
      })
      assert.equal(sqMerged.ok, true)
      assert.equal(sqMerged.worktreeRemoved, true)
      assert.equal(sqMerged.branchDeleted, false, 'strict lowercase -d must NEVER force-delete squash branch')
      assert.equal(readFileSync(join(repo, 'sq.txt'), 'utf8'), 'step1\nstep2\n')

      // 4. Real conflict detection + lossless abortOperation (both squash merge conflict & rebase conflict)
      const wtConf = await svc.createWorktree(repo, { branch: 'feat/conflict-branch', baseBranch: 'main' })
      writeFileSync(join(wtConf.path, 'app.txt'), 'from feature branch\n', 'utf8')
      await svc.stage(wtConf.path, ['app.txt'])
      await svc.commit(wtConf.path, { message: 'feat: conflicting edit' })

      writeFileSync(join(repo, 'app.txt'), 'from main branch\n', 'utf8')
      await svc.stage(repo, ['app.txt'])
      await svc.commit(repo, { message: 'chore: main conflicting edit' })

      // 4a. Squash conflict -> structured ConflictState -> abortOperation restores main cleanly
      const sqConf = await svc.mergeLocal(repo, {
        sourceBranch: 'feat/conflict-branch',
        targetBranch: 'main',
        strategy: 'squash',
      })
      assert.equal(sqConf.ok, false)
      assert.equal(sqConf.code, 'MERGE_CONFLICT')
      assert.ok(sqConf.conflict)
      assert.deepEqual(sqConf.conflict.files, ['app.txt'])
      assert.match(sqConf.conflict.aiPrompt, /app\.txt/)

      const abSq = await svc.abortOperation(repo)
      assert.equal(abSq.aborted, true)
      assert.equal((await svc.status(repo)).isClean, true)
      assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'from main branch\n')

      // 4b. Rebase conflict -> structured ConflictState -> abortOperation restores worktree cleanly
      const rbConf = await svc.mergeLocal(wtConf.path, {
        sourceBranch: 'feat/conflict-branch',
        targetBranch: 'main',
        strategy: 'rebase-ff',
      })
      assert.equal(rbConf.ok, false)
      assert.equal(rbConf.code, 'REBASE_CONFLICT')
      assert.ok(rbConf.conflict)
      assert.equal(rbConf.conflict.kind, 'rebasing')
      assert.deepEqual(rbConf.conflict.files, ['app.txt'])

      const abRb = await svc.abortOperation(rbConf.conflict.cwd)
      assert.equal(abRb.aborted, true)
      assert.equal((await svc.status(wtConf.path)).isClean, true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('classifies worktrees (main/merged/orphan/dirty), prunes only safe ones, and gates dirty removal behind force:true', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })

      // Create merged worktree (points at same HEAD as main, clean)
      const wtMerged = await svc.createWorktree(repo, { branch: 'feat/already-merged', baseBranch: 'main' })
      // Create dirty worktree (uncommitted file)
      const wtDirty = await svc.createWorktree(repo, { branch: 'feat/dirty-wt', baseBranch: 'main' })
      writeFileSync(join(wtDirty.path, 'uncommitted.txt'), 'do not lose me\n', 'utf8')
      // Create orphan worktree (directory deleted externally)
      const wtOrphan = await svc.createWorktree(repo, { branch: 'feat/orphan-wt', baseBranch: 'main' })
      rmSync(wtOrphan.path, { recursive: true, force: true })

      const listed = await svc.listWorktrees(repo)
      const byPath = new Map(listed.items.map((w) => [w.path, w]))
      assert.equal(byPath.get(repo)?.state, 'main')
      assert.equal(byPath.get(wtMerged.path)?.state, 'merged')
      assert.equal(byPath.get(wtDirty.path)?.state, 'dirty')
      assert.equal(byPath.get(wtDirty.path)?.dirtyCount, 1)
      assert.ok(listed.safeReclaimableCount >= 2)

      // Safe prune removes merged & orphan, keeps dirty intact!
      const pruned = await svc.pruneSafeWorktrees(repo)
      assert.ok(pruned.removed.includes(wtMerged.path))
      assert.equal(existsSync(wtMerged.path), false)
      assert.equal(existsSync(wtDirty.path), true)

      // Removing dirty worktree without force -> rejected (409 WORKTREE_DIRTY)
      await assert.rejects(
        () => svc.removeWorktree(repo, { worktreePath: wtDirty.path, force: false }),
        (err) => err && err.code === 'WORKTREE_DIRTY',
      )

      // Removing main worktree -> always forbidden
      await assert.rejects(
        () => svc.removeWorktree(repo, { worktreePath: repo, force: true }),
        (err) => err && err.code === 'CANNOT_REMOVE_MAIN',
      )

      // Removing dirty worktree with explicit force:true -> succeeds
      const removedDirty = await svc.removeWorktree(repo, { worktreePath: wtDirty.path, force: true })
      assert.equal(removedDirty.removed, true)
      assert.equal(existsSync(wtDirty.path), false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('@dsh-sora/dsh-git-workbench: fail-closed HTTP auth, CSRF, path/option/gate injection defense', () => {
  it('enforces fail-closed admission, same-origin, custom header, peer-bound CSRF, and rejects all injection vectors', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })
      const csrf = new GitWorkbenchCsrfStore()
      const ownerAc = new AbortController()
      const ownerPeer = { id: 'peer-owner-1', principal: { kind: 'owner' }, signal: ownerAc.signal }

      let connMode = 'missing'
      const getConnection = () => {
        if (connMode === 'missing') return undefined
        if (connMode === 'throw') return { admit() { throw new Error('boom') } }
        if (connMode === 'reject401') return { admit() { return { rejection: 401 } } }
        if (connMode === 'guest') return { admit() { return { peer: { id: 'p2', principal: { kind: 'guest' } } } } }
        return { admit() { return { peer: ownerPeer } } }
      }

      const handler = createGitWorkbenchHttpHandler({ service: svc, csrf, getConnection })
      const baseHeaders = {
        host: '127.0.0.1:41234',
        [GIT_WORKBENCH_CUSTOM_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      }

      // 1. Missing / throwing connection -> 503
      connMode = 'missing'
      assert.equal((await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status, 503)
      connMode = 'throw'
      assert.equal((await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status, 503)

      // 2. Rejected admission / non-owner -> 401 / 403
      connMode = 'reject401'
      assert.equal((await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status, 401)
      connMode = 'guest'
      assert.equal((await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status, 403)

      // 3. Owner admitted: missing custom header / cross-site -> 403
      connMode = 'owner'
      assert.equal(
        (await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: { host: '127.0.0.1:41234' } })).status,
        403,
      )
      assert.equal(
        (await invokeHttp(handler, {
          url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`,
          headers: { ...baseHeaders, 'sec-fetch-site': 'cross-site' },
        })).status,
        403,
      )

      // 4. Valid GET /inspect issues CSRF token + Cache-Control: no-store
      const okInspect = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`,
        headers: baseHeaders,
      })
      assert.equal(okInspect.status, 200)
      assert.equal(okInspect.headers['cache-control'], 'no-store')
      assert.equal(okInspect.headers['x-content-type-options'], 'nosniff')
      const token = okInspect.headers[GIT_WORKBENCH_CSRF_HEADER]
      assert.ok(token && token.length >= 20)

      // 5. POST without Origin / cross-origin Origin / missing CSRF / wrong CSRF -> 403
      const writeUrl = `${API_PREFIX_PATH}/stage`
      assert.equal(
        (await invokeHttp(handler, {
          method: 'POST',
          url: writeUrl,
          headers: { ...baseHeaders, 'content-type': 'application/json', [GIT_WORKBENCH_CSRF_HEADER]: token },
          body: { cwd: repo, files: ['app.txt'] },
        })).status,
        403,
      )
      assert.equal(
        (await invokeHttp(handler, {
          method: 'POST',
          url: writeUrl,
          headers: {
            ...baseHeaders,
            origin: 'https://attacker.example',
            'content-type': 'application/json',
            [GIT_WORKBENCH_CSRF_HEADER]: token,
          },
          body: { cwd: repo, files: ['app.txt'] },
        })).status,
        403,
      )
      assert.equal(
        (await invokeHttp(handler, {
          method: 'POST',
          url: writeUrl,
          headers: {
            ...baseHeaders,
            origin: 'http://127.0.0.1:41234',
            'content-type': 'application/json',
            [GIT_WORKBENCH_CSRF_HEADER]: 'invalid-csrf-token',
          },
          body: { cwd: repo, files: ['app.txt'] },
        })).status,
        403,
      )

      // 6. Path traversal, option injection (`-`), and shell metacharacter gateCmd all rejected
      const validWriteHeaders = {
        ...baseHeaders,
        origin: 'http://127.0.0.1:41234',
        'content-type': 'application/json',
        [GIT_WORKBENCH_CSRF_HEADER]: token,
      }
      for (const badFile of ['../etc/passwd', '/etc/passwd', '-rf', '.git/config', 'a/../b']) {
        assert.throws(() => validateRepoRelativePath(badFile))
        const r = await invokeHttp(handler, {
          method: 'POST',
          url: `${API_PREFIX_PATH}/stage`,
          headers: validWriteHeaders,
          body: { cwd: repo, files: [badFile] },
        })
        assert.equal(r.status, 400, `expected 400 for bad file ${badFile}`)
      }

      for (const badRef of ['-D', '--upload-pack=evil', 'a..b', 'bad branch', 'foo.lock', '../hack']) {
        assert.throws(() => validateGitRefName(badRef))
        const r = await invokeHttp(handler, {
          method: 'POST',
          url: `${API_PREFIX_PATH}/switch-branch`,
          headers: validWriteHeaders,
          body: { cwd: repo, branch: badRef },
        })
        assert.equal(r.status, 400, `expected 400 for bad ref ${badRef}`)
      }

      for (const badGate of [
        'npm test; rm -rf /',
        'go test ./... | cat',
        'npm test && echo pwned',
        'npm test $(whoami)',
        'npm test `id`',
        'node -e "process.exit(0)"',
        'python3 -c "import os"',
        '/bin/sh -c true',
        'bash -c true',
      ]) {
        assert.throws(() => parseSafeGateCommand(badGate), `expected gate rejection for: ${badGate}`)
      }

      // Safe gate command passes parser
      const parsedOk = parseSafeGateCommand('go test ./internal/...')
      assert.equal(parsedOk.bin, 'go')
      assert.deepEqual(parsedOk.args, ['test', './internal/...'])

      // Disposed peer -> 401
      ownerAc.abort()
      assert.equal(
        (await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status,
        401,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('host plugin exposes ctx.gitWorkbench service and registers prefix route via ctx.inject(["webServer"])', () => {
    let providedName = ''
    let providedService = null
    let injectedDeps = null
    let registeredRoute = null

    const ctx = {
      provide(name, svc) {
        providedName = name
        providedService = svc
        return () => {}
      },
      inject(deps, cb) {
        injectedDeps = deps
        cb({
          webServer: {
            protocol: 'http:',
            register(route) {
              registeredRoute = route
              return () => {}
            },
          },
        })
      },
    }

    const dispose = applyHost(ctx)
    assert.equal(providedName, 'gitWorkbench')
    assert.ok(providedService && typeof providedService.mergeLocal === 'function')
    assert.deepEqual(injectedDeps, ['webServer'])
    assert.equal(registeredRoute?.kind, 'prefix')
    assert.equal(registeredRoute?.path, API_PREFIX_PATH)
    dispose()
  })
})

describe('@dsh-sora/dsh-git-workbench: client UI slots, Chinese UX copy & VDI CSS guardrails', () => {
  it('registers rightbar tab, header branch pill, and composer bridge; renders 3 Chinese tabs & merge strategies; zero backdrop-filter/data-platform/node imports', () => {
    // 1. VDI CSS & browser-safety static guardrails
    assert.equal(GIT_WORKBENCH_CSS.includes('backdrop-filter'), false, 'CSS must not use backdrop-filter')
    assert.equal(GIT_WORKBENCH_CSS.includes('data-platform'), false, 'CSS must not touch data-platform')

    const clientDir = new URL('../src/client/', import.meta.url)
    for (const file of readdirSync(clientDir)) {
      if (!file.endsWith('.ts')) continue
      const src = readFileSync(new URL(file, clientDir), 'utf8')
      assert.equal(/(?:from|require\s*\()\s*['"]node:/.test(src), false, `client/${file} must not import node:*`)
      assert.equal(src.includes('dataset.platform'), false, `client/${file} must not touch dataset.platform`)
    }

    // 2. Client slot registration
    const registeredSlots = []
    const registeredTabs = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: {
        get: () => undefined,
        register: (spec) => {
          registeredTabs.push(spec)
          return () => {}
        },
      },
      sidebarRight: {
        isExpanded: () => false,
        active: () => undefined,
        openTab: () => {},
        toggleExpanded: () => {},
      },
      slots: {
        inject(_slot, fn) {
          return fn()
        },
        register(spec, component) {
          registeredSlots.push({ spec, component })
          return () => {}
        },
      },
    }

    let stateValues = []
    let stateIdx = 0
    globalThis.__DSH_TEST_REACT__ = {
      createElement(type, props, ...children) {
        return { type, props, children }
      },
      useState(init) {
        const idx = stateIdx++
        const v = idx < stateValues.length ? stateValues[idx] : (typeof init === 'function' ? init() : init)
        return [v, () => {}]
      },
      useEffect() {},
      useCallback(fn) {
        return fn
      },
      useRef(init) {
        return { current: init }
      },
    }

    try {
      const dispose = applyClient(ctx)

      assert.ok(registeredTabs.some((t) => t.id === GIT_TAB_ID && t.kind === GIT_TAB_KIND))
      assert.ok(registeredSlots.some((s) => s.spec.name === RIGHTBAR_TAB_SLOT && s.spec.key === GIT_TAB_ID))
      assert.ok(registeredSlots.some((s) => s.spec.name === RIGHTBAR_TAB_TITLE_SLOT && s.spec.key === GIT_TAB_ID))
      assert.ok(
        registeredSlots.some(
          (s) =>
            s.spec.name === HEADER_UTILITIES_SLOT &&
            s.spec.id === HEADER_BRANCH_PILL_ID &&
            s.spec.order === HEADER_BRANCH_PILL_ORDER,
        ),
      )
      assert.ok(
        registeredSlots.some((s) => s.spec.name === COMPOSER_OVERLAY_SLOT && s.spec.id === COMPOSER_OVERLAY_ID),
      )

      const paneEntry = registeredSlots.find((s) => s.spec.name === RIGHTBAR_TAB_SLOT && s.spec.key === GIT_TAB_ID)
      assert.ok(paneEntry)

      // Render Merge sub-tab with conflict card + local repo (GitHub PR hidden)
      stateValues = [
        'zh', // locale
        '/tmp/demo-repo', // cwd
        'merge', // subTab
        false, // loading
        {
          isGitRepo: true,
          cwd: '/tmp/demo-repo',
          currentBranch: 'feat/demo',
          baseBranch: 'main',
          conflictKind: 'merging',
          conflictFiles: ['app.txt'],
          remoteType: 'local',
          ghAvailable: false,
          totalChanged: 1,
          isClean: false,
        }, // inspect
        { repoRoot: '/tmp/demo-repo', staged: [], unstaged: [], untracked: [], conflicts: [], totalChanged: 1, isClean: false }, // status
        [{ name: 'main', current: false, headSha: '111', subject: 'init' }, { name: 'feat/demo', current: true, headSha: '222', subject: 'feat' }], // branches
        [{ sha: '2222222', shortSha: '2222222', subject: 'feat: demo', author: 'Dev', relativeTime: '1m ago' }], // commits
        null, // worktrees
        null, // prState
        null, // expandedDiffKey
        {}, // diffMap
        null, // confirmDiscard
        '', // commitMsg
        false, // amend
        false, // aiGenerating
        false, // committing
        'feat/demo', // mergeSource
        'main', // mergeTarget
        'squash', // mergeStrategy
        true, // useGate
        'go test ./...', // gateCmd
        true, // cleanupAfterMerge
        false, // merging
        { kind: 'merging', files: ['app.txt'], cwd: '/tmp/demo-repo', aiPrompt: 'resolve app.txt' }, // conflictState
      ]
      stateIdx = 0
      const mergeTree = JSON.stringify(paneEntry.component())
      assert.ok(mergeTree.includes('变更'))
      assert.ok(mergeTree.includes('提交与合入'))
      assert.ok(mergeTree.includes('工作树'))
      assert.ok(mergeTree.includes('压缩合入'))
      assert.ok(mergeTree.includes('Squash'))
      assert.ok(mergeTree.includes('快进合入'))
      assert.ok(mergeTree.includes('Fast-Forward'))
      assert.ok(mergeTree.includes('变基合入'))
      assert.ok(mergeTree.includes('Rebase'))
      assert.ok(mergeTree.includes('把当前分支多次改动压成 1 条干净提交合入目标分支'))
      assert.ok(mergeTree.includes('交给 AI 辅助解冲突'))
      assert.ok(mergeTree.includes('中止合并并还原到合并前状态'))
      assert.equal(mergeTree.includes('data-gw-github-pr'), false, 'GitHub PR card must stay hidden for local repos')

      // Render Changes sub-tab -> Amend checkbox with Chinese description
      stateValues[2] = 'changes'
      stateIdx = 0
      const changesTree = JSON.stringify(paneEntry.component())
      assert.ok(changesTree.includes('追加到上一条提交（Amend）'))
      assert.ok(changesTree.includes('AI 生成'))
      assert.ok(changesTree.includes('提交暂存区'))

      // Render Non-Git directory -> clean empty state
      stateValues[4] = { isGitRepo: false, cwd: '/tmp/plain', conflictKind: 'none', conflictFiles: [], remoteType: 'local', ghAvailable: false, totalChanged: 0, isClean: true }
      stateIdx = 0
      const nonGitTree = JSON.stringify(paneEntry.component())
      assert.ok(nonGitTree.includes('当前目录不是 Git 仓库'))

      dispose()
    } finally {
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

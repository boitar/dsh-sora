import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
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
        gateCmd: 'node --test nonexistent-test-file.test.mjs',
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

  it('unlinks untracked symlink itself during discard without deleting tracked target file (Finding #4)', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })
      const targetPath = join(repo, 'app.txt')
      const linkPath = join(repo, 'untracked-link.txt')
      symlinkSync(targetPath, linkPath)

      const stBefore = await svc.status(repo)
      assert.ok(stBefore.untracked.some((u) => u.path === 'untracked-link.txt'))

      await svc.discard(repo, ['untracked-link.txt'])

      // The symlink itself MUST be deleted while tracked app.txt stays intact!
      assert.throws(() => lstatSync(linkPath), /ENOENT/)
      assert.equal(existsSync(targetPath), true)
      assert.equal(readFileSync(targetPath, 'utf8'), 'alpha\nbeta\ngamma\n')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('protects detached worktree with unique unmerged commits from pruneSafeWorktrees while pruning merged detached ones (Finding #5)', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })

      // 1. Create a detached worktree and add a unique commit NOT reachable from any branch
      const wtDetachedUnmerged = join(repo, '.agents', 'worktrees', 'detached-unique')
      git(repo, 'worktree', 'add', '--detach', wtDetachedUnmerged, 'main')
      writeFileSync(join(wtDetachedUnmerged, 'unique.txt'), 'precious detached commit\n', 'utf8')
      git(wtDetachedUnmerged, 'add', 'unique.txt')
      git(wtDetachedUnmerged, 'commit', '-m', 'wip: unique detached commit')

      // 2. Create another detached worktree sitting cleanly on main HEAD (already reachable)
      const wtDetachedMerged = join(repo, '.agents', 'worktrees', 'detached-merged')
      git(repo, 'worktree', 'add', '--detach', wtDetachedMerged, 'main')

      const realUnmergedPath = realpathSync(wtDetachedUnmerged)
      const realMergedPath = realpathSync(wtDetachedMerged)

      const listed = await svc.listWorktrees(repo)
      const byPath = new Map(listed.items.map((w) => [w.path, w]))
      assert.equal(byPath.get(realUnmergedPath)?.state, 'detached_unmerged')
      assert.equal(byPath.get(realMergedPath)?.state, 'orphan')
      assert.equal(listed.safeReclaimableCount, 1)

      // pruneSafeWorktrees MUST skip detached_unmerged and only remove detached_merged!
      const pruned = await svc.pruneSafeWorktrees(repo)
      assert.ok(pruned.removed.includes(realMergedPath))
      assert.equal(existsSync(wtDetachedMerged), false)
      assert.equal(existsSync(wtDetachedUnmerged), true)
      assert.equal(readFileSync(join(wtDetachedUnmerged, 'unique.txt'), 'utf8'), 'precious detached commit\n')

      // Non-force removeWorktree MUST refuse detached_unmerged with WORKTREE_DETACHED_UNMERGED
      await assert.rejects(
        () => svc.removeWorktree(repo, { worktreePath: wtDetachedUnmerged, force: false }),
        (err) => err && err.code === 'WORKTREE_DETACHED_UNMERGED',
      )

      // Explicit force:true removes detached_unmerged cleanly
      const removed = await svc.removeWorktree(repo, { worktreePath: wtDetachedUnmerged, force: true })
      assert.equal(removed.removed, true)
      assert.equal(existsSync(wtDetachedUnmerged), false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('blocks Git magic pathspec :(top)** in validation and keeps literal-pathspecs non-expanding (Finding #3)', async () => {
    const repo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })
      writeFileSync(join(repo, 'app.txt'), 'unsaved-work\n', 'utf8')
      writeFileSync(join(repo, 'README.md'), 'unsaved-readme\n', 'utf8')

      for (const magic of [':(top)**', ':/', ':!app.txt', ':(glob)*.txt']) {
        assert.throws(
          () => validateRepoRelativePath(magic),
          (err) => err && err.code === 'MAGIC_PATHSPEC',
        )
        await assert.rejects(
          () => svc.discard(repo, [magic]),
          (err) => err && err.code === 'MAGIC_PATHSPEC',
        )
      }

      // Neither tracked file was reverted!
      assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'unsaved-work\n')
      assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'unsaved-readme\n')

      // Even direct low-level git invocation with --literal-pathspecs never expands :(top)**
      assert.throws(() => git(repo, '--literal-pathspecs', 'checkout', '--', ':(top)**'))
      assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'unsaved-work\n')
      assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'unsaved-readme\n')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('@dsh-sora/dsh-git-workbench: fail-closed HTTP auth, trustedRoots boundary, CSRF, path/option/gate injection defense', () => {
  it('enforces fail-closed admission, trustedRoots cwd containment (incl. linked worktrees), same-origin, CSRF, and strict per-binary gateCmd allowlist', async () => {
    const repo = createTempRepo()
    const outsideRepo = createTempRepo()
    try {
      const svc = createGitWorkbenchService({ probeGh: async () => false })
      const wtInside = await svc.createWorktree(repo, { branch: 'feat/allowed-wt', baseBranch: 'main' })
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

      const handler = createGitWorkbenchHttpHandler({
        service: svc,
        csrf,
        getConnection,
        getTrustedRoots: () => [repo],
      })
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

      // 4. Valid GET /inspect on trusted repo AND its linked worktree -> 200; external repo -> 403! (Finding #2)
      const okInspect = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`,
        headers: baseHeaders,
      })
      assert.equal(okInspect.status, 200)
      assert.equal(okInspect.headers['cache-control'], 'no-store')
      assert.equal(okInspect.headers['x-content-type-options'], 'nosniff')
      const token = okInspect.headers[GIT_WORKBENCH_CSRF_HEADER]
      assert.ok(token && token.length >= 20)

      const okWtInspect = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(wtInside.path)}`,
        headers: baseHeaders,
      })
      assert.equal(okWtInspect.status, 200)
      assert.equal(okWtInspect.json?.currentBranch, 'feat/allowed-wt')

      // External repo outside trustedRoots MUST be rejected with 403 on both GET and POST!
      const outsideGet = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(outsideRepo)}`,
        headers: baseHeaders,
      })
      assert.equal(outsideGet.status, 403)
      assert.equal(outsideGet.json?.code, 'UNTRUSTED_CWD')

      const validWriteHeaders = {
        ...baseHeaders,
        origin: 'http://127.0.0.1:41234',
        'content-type': 'application/json',
        [GIT_WORKBENCH_CSRF_HEADER]: token,
      }
      const outsidePost = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/stage`,
        headers: validWriteHeaders,
        body: { cwd: outsideRepo, files: ['app.txt'] },
      })
      assert.equal(outsidePost.status, 403)
      assert.equal(outsidePost.json?.code, 'UNTRUSTED_CWD')

      // Fail-closed 403 when getTrustedRoots is omitted / empty
      const noRootsHandler = createGitWorkbenchHttpHandler({ service: svc, csrf, getConnection })
      assert.equal(
        (await invokeHttp(noRootsHandler, {
          url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`,
          headers: baseHeaders,
        })).status,
        403,
      )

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

      // 6. Path traversal, magic pathspec :(top)**, option injection (`-`), and strict per-binary gateCmd bypass attempts ALL rejected! (Findings #1 & #3)
      for (const badFile of ['../etc/passwd', '/etc/passwd', '-rf', '.git/config', 'a/../b', ':(top)**', ':/']) {
        assert.throws(() => validateRepoRelativePath(badFile))
        const r = await invokeHttp(handler, {
          method: 'POST',
          url: `${API_PREFIX_PATH}/discard`,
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
        'python3 -c"assert False"',
        'python3 -c "import os"',
        'python -c"print(1)"',
        'python3 evil.py',
        'npm exec sh',
        'npx sh',
        'pnpm exec sh',
        'yarn dlx sh',
        'go test -exec=sh ./...',
        'go test -exec sh ./...',
        'go test -toolexec=sh ./...',
        'go run evil.go',
        'node -e"process.exit(0)"',
        'node -e "process.exit(0)"',
        'node -p"1+1"',
        'node -r./evil.js --test',
        'node --test -r./evil.js',
        'node --run test',
        'node --require=./evil.js --test',
        'node --test --test-reporter=./evil-reporter.mjs',
        'node --test --test-reporter ./evil-reporter.mjs',
        'node --test --test-global-setup=./evil.mjs',
        'node evil.js',
        'npm test -- --require=./evil.js',
        'npm run test -- --import=./evil.mjs',
        'npm test -- -r ./evil.js',
        'npm test -- -r./evil.js',
        'pnpm test -- --loader=./evil.mjs',
        'yarn test -- --preload=./evil.mjs',
        'vitest run --config=./evil.js',
        'vitest run -c./evil.js',
        'pytest -c./evil.ini',
        'jest --setupFiles=./evil.js',
        'eslint --rulesdir ./evil',
        '/bin/sh -c true',
        'bash -c true',
      ]) {
        assert.throws(() => parseSafeGateCommand(badGate), `expected gate rejection for: ${badGate}`)
      }

      // Safe per-binary allowlisted gate commands & safe `--` passthrough filters pass cleanly
      assert.deepEqual(parseSafeGateCommand('go test ./internal/...').args, ['test', './internal/...'])
      assert.deepEqual(parseSafeGateCommand('go test -race -run TestFoo ./...').args, [
        'test',
        '-race',
        '-run',
        'TestFoo',
        './...',
      ])
      assert.deepEqual(parseSafeGateCommand('go test -count=1 ./...').args, ['test', '-count=1', './...'])
      assert.deepEqual(parseSafeGateCommand('go test -cover -covermode=atomic -p 2 ./...').args, [
        'test',
        '-cover',
        '-covermode=atomic',
        '-p',
        '2',
        './...',
      ])
      assert.deepEqual(parseSafeGateCommand('go vet ./...').args, ['vet', './...'])
      assert.deepEqual(parseSafeGateCommand('npm test').args, ['test'])
      assert.deepEqual(parseSafeGateCommand('npm run lint').args, ['run', 'lint'])
      assert.deepEqual(parseSafeGateCommand('npm test -- --bail --watch=false --run').args, [
        'test',
        '--',
        '--bail',
        '--watch=false',
        '--run',
      ])
      assert.deepEqual(parseSafeGateCommand('npm run test -- --grep=tray').args, [
        'run',
        'test',
        '--',
        '--grep=tray',
      ])
      assert.deepEqual(parseSafeGateCommand('vitest --run').args, ['--run'])
      assert.deepEqual(parseSafeGateCommand('tsc --noEmit -p tsconfig.json').args, ['--noEmit', '-p', 'tsconfig.json'])
      assert.deepEqual(parseSafeGateCommand('cargo test -p mypkg').args, ['test', '-p', 'mypkg'])
      assert.deepEqual(parseSafeGateCommand('node --test --test-concurrency=1 plugins/brand/test/brand.test.mjs').args, [
        '--test',
        '--test-concurrency=1',
        'plugins/brand/test/brand.test.mjs',
      ])
      assert.deepEqual(parseSafeGateCommand('python3 -m unittest discover -s scripts -p test_build_runtime.py').args, [
        '-m',
        'unittest',
        'discover',
        '-s',
        'scripts',
        '-p',
        'test_build_runtime.py',
      ])

      // Disposed peer -> 401
      ownerAc.abort()
      assert.equal(
        (await invokeHttp(handler, { url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(repo)}`, headers: baseHeaders })).status,
        401,
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(outsideRepo, { recursive: true, force: true })
    }
  })

  it('host plugin exposes ctx.gitWorkbench service, registers prefix route via ctx.inject(["webServer"]), and enforces workspaceRegistry/sessions trustedRoots', async () => {
    const trustedRepo = createTempRepo()
    const untrustedRepo = createTempRepo()
    try {
      let providedName = ''
      let providedService = null
      let injectedDeps = null
      let registeredRoute = null
      const ownerPeer = { id: 'host-peer', principal: { kind: 'owner' } }

      const ctx = {
        connection: { admit: () => ({ peer: ownerPeer }) },
        workspaceRegistry: { list: () => [{ id: 'ws-1', path: trustedRepo }] },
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

      const headers = {
        host: '127.0.0.1:41234',
        [GIT_WORKBENCH_CUSTOM_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      }
      const okRes = await invokeHttp(registeredRoute.handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(trustedRepo)}`,
        headers,
      })
      assert.equal(okRes.status, 200)

      const blockedRes = await invokeHttp(registeredRoute.handler, {
        url: `${API_PREFIX_PATH}/inspect?cwd=${encodeURIComponent(untrustedRepo)}`,
        headers,
      })
      assert.equal(blockedRes.status, 403)
      assert.equal(blockedRes.json?.code, 'UNTRUSTED_CWD')
      dispose()
    } finally {
      rmSync(trustedRepo, { recursive: true, force: true })
      rmSync(untrustedRepo, { recursive: true, force: true })
    }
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
      stateValues[1] = '/tmp/plain'
      stateValues[4] = { isGitRepo: false, cwd: '/tmp/plain', conflictKind: 'none', conflictFiles: [], remoteType: 'local', ghAvailable: false, totalChanged: 0, isClean: true }
      stateIdx = 0
      const nonGitTree = JSON.stringify(paneEntry.component())
      assert.ok(nonGitTree.includes('当前目录不是 Git 仓库'))

      dispose()
    } finally {
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('resolves real DSH v0.2.2-rc.5 sessionId via slot inject and cwd via useSessions/useWorkspaces when SessionSnapshot lacks cwd', async () => {
    const registeredSlots = []
    const openedTabs = []
    const inspectCalls = []

    const origFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      const u = new URL(String(url), 'http://127.0.0.1:41234')
      const cwd = u.searchParams.get('cwd') || ''
      if (u.pathname.endsWith('/inspect')) {
        inspectCalls.push(cwd)
        return new Response(
          JSON.stringify({
            isGitRepo: true,
            cwd,
            repoRoot: cwd,
            mainRepoRoot: cwd,
            currentBranch: cwd.includes('worktrees') ? 'feat/wt-switched' : 'feat/live-wt',
            detached: false,
            baseBranch: 'main',
            ahead: 1,
            behind: 0,
            isWorktree: true,
            conflictKind: 'none',
            conflictFiles: [],
            remoteType: 'local',
            ghAvailable: false,
            totalChanged: 3,
            isClean: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (u.pathname.endsWith('/status')) {
        return new Response(
          JSON.stringify({ repoRoot: cwd, staged: [], unstaged: [], untracked: [], conflicts: [], totalChanged: 3, isClean: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (u.pathname.endsWith('/branches')) {
        return new Response(
          JSON.stringify({ currentBranch: 'feat/live-wt', branches: [{ name: 'feat/live-wt', current: true, headSha: 'abc', subject: 's' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (u.pathname.endsWith('/commits')) {
        return new Response(JSON.stringify({ baseBranch: 'main', commits: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (u.pathname.endsWith('/worktrees')) {
        return new Response(
          JSON.stringify({ mainRepoRoot: cwd, baseBranch: 'main', items: [], totalCount: 1, totalEstimatedBytes: 0, safeReclaimableCount: 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    // Minimal stateful React hook harness supporting multi-component renders + effect flushing
    function createHookHarness() {
      const states = []
      const refs = []
      const effects = []
      let stateIdx = 0
      let refIdx = 0
      let effectIdx = 0

      const react = {
        createElement(type, props, ...children) {
          return { type, props, children }
        },
        useState(init) {
          const idx = stateIdx++
          if (!(idx in states)) {
            states[idx] = typeof init === 'function' ? init() : init
          }
          const setter = (next) => {
            states[idx] = typeof next === 'function' ? next(states[idx]) : next
          }
          return [states[idx], setter]
        },
        useEffect(fn, deps) {
          const idx = effectIdx++
          const prev = effects[idx]
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]))
          effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: changed }
        },
        useCallback(fn) {
          return fn
        },
        useRef(init) {
          const idx = refIdx++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
      }

      return {
        render(component, props) {
          globalThis.__DSH_TEST_REACT__ = react
          stateIdx = 0
          refIdx = 0
          effectIdx = 0
          const tree = component(props)
          for (const eff of effects) {
            if (eff && eff.pending) {
              eff.pending = false
              if (typeof eff.cleanup === 'function') eff.cleanup()
              eff.cleanup = eff.fn()
            }
          }
          return tree
        },
        unmount() {
          for (const eff of effects) {
            if (eff && typeof eff.cleanup === 'function') eff.cleanup()
          }
        },
      }
    }

    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: { get: () => undefined, register: () => () => {} },
      sidebarRight: {
        isExpanded: () => false,
        active: () => undefined,
        openTab: (kind) => {
          openedTabs.push(kind)
        },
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

    const pillHarness = createHookHarness()
    const paneHarness = createHookHarness()
    let dispose
    try {
      dispose = applyClient(ctx)

      const pillEntry = registeredSlots.find(
        (s) => s.spec.name === HEADER_UTILITIES_SLOT && s.spec.id === HEADER_BRANCH_PILL_ID,
      )
      const overlayEntry = registeredSlots.find(
        (s) => s.spec.name === COMPOSER_OVERLAY_SLOT && s.spec.id === COMPOSER_OVERLAY_ID,
      )
      const paneEntry = registeredSlots.find(
        (s) => s.spec.name === RIGHTBAR_TAB_SLOT && s.spec.key === GIT_TAB_ID,
      )
      assert.ok(pillEntry && typeof pillEntry.spec.inject === 'function', 'header.utilities slot must declare inject(sessionId)')
      assert.ok(overlayEntry && typeof overlayEntry.spec.inject === 'function', 'input.overlay slot must declare inject(sessionId)')
      assert.ok(paneEntry && typeof paneEntry.spec.inject === 'function', 'sidebar.right.pane.tab slot must declare inject(sessionId)')

      // Scenario A: Real DSH v0.2.2-rc.5 header.utilities receives `{}` ownerProps + inject(sessionId),
      // SessionSnapshot intentionally has NO `.cwd`; `cwd` lives only in `useSessions(s => s.byId)`
      const injectedPillProps = pillEntry.spec.inject('sess-live-1')
      assert.equal(injectedPillProps.sessionId, 'sess-live-1')

      const realPillProps = {
        ...injectedPillProps,
        usePanelInfo: (sel) => sel({ activePanelId: null }),
        useSession: (sel) => sel({ sessionId: 'sess-live-1', blank: false, running: false }), // NO cwd!
        useSessions: (sel) =>
          sel({
            ids: ['sess-live-1'],
            byId: {
              'sess-live-1': { id: 'sess-live-1', cwd: '/tmp/real-git-repo', blank: false, retainedBy: { mainView: 1 } },
            },
          }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }

      pillHarness.render(pillEntry.component, realPillProps)
      await new Promise((r) => setTimeout(r, 10))
      assert.ok(inspectCalls.includes('/tmp/real-git-repo'), 'header pill must trigger inspect for session cwd from useSessions')

      const pillTree = pillHarness.render(pillEntry.component, realPillProps)
      assert.ok(pillTree !== null, 'header branch pill must render instead of returning null')
      const pillJson = JSON.stringify(pillTree)
      assert.ok(pillJson.includes('feat/live-wt'), 'header pill must display branch name')
      assert.ok(pillJson.includes('data-gw-header-pill-wt'), 'header pill must display worktree badge')
      assert.ok(pillJson.includes('工作树'), 'header pill worktree badge must use Chinese copy')
      assert.ok(pillJson.includes('data-gw-header-pill-count') && pillJson.includes('"3"'), 'header pill must show change count')

      // Clicking header pill focuses/opens the Git Workbench rightbar tab
      pillTree.props.onClick()
      assert.deepEqual(openedTabs, [GIT_TAB_KIND])

      // Scenario B: Rightbar Git Workbench pane resolves cwd via `useWorkspaces(w => w.items)` when neither
      // SessionSnapshot nor SessionListEntry has `cwd`
      const injectedPaneProps = paneEntry.spec.inject('sess-ws-only')
      const wsOnlyPaneProps = {
        ...injectedPaneProps,
        useSession: (sel) => sel({ sessionId: 'sess-ws-only', blank: false }), // NO cwd!
        useSessions: (sel) => sel({ ids: ['sess-ws-only'], byId: { 'sess-ws-only': { id: 'sess-ws-only', blank: false } } }), // NO cwd!
        useWorkspaces: (sel) =>
          sel({
            items: [{ workspaceId: 'ws-2', path: '/tmp/ws-git-repo', sessionIds: ['sess-ws-only'] }],
          }),
      }

      paneHarness.render(paneEntry.component, wsOnlyPaneProps)
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(
        inspectCalls.includes('/tmp/ws-git-repo'),
        'rightbar Git Workbench pane must trigger inspect using WorkspaceView.path fallback',
      )
      const paneTree = paneHarness.render(paneEntry.component, wsOnlyPaneProps)
      const paneJson = JSON.stringify(paneTree)
      assert.equal(paneJson.includes('暂未关联工作目录'), false, 'pane must NOT stay on no-cwd empty state')
      assert.ok(paneJson.includes('feat/live-wt'), 'pane must render inspected Git branch')

      // Scenario C: Switching session to a linked worktree (`useSessions.items` shape) auto-refreshes inspect
      const wtSwitchedProps = {
        ...paneEntry.spec.inject('sess-wt-2'),
        useSession: (sel) => sel({ sessionId: 'sess-wt-2', blank: false }),
        useSessions: (sel) =>
          sel({
            items: [{ id: 'sess-wt-2', cwd: '/tmp/ws-git-repo/.agents/worktrees/feat-wt', blank: false }],
          }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      paneHarness.render(paneEntry.component, wtSwitchedProps)
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(
        inspectCalls.includes('/tmp/ws-git-repo/.agents/worktrees/feat-wt'),
        'switching to worktree session must automatically re-inspect new worktree cwd',
      )
    } finally {
      pillHarness.unmount()
      paneHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('invokes browser Window.fetch without Illegal invocation this-binding errors in GitWorkbenchClientHub', async () => {
    const { createGitWorkbenchClientHub } = await import('../src/client/api.ts')
    const seen = []
    function strictWindowFetch(input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      seen.push({ url: String(input), method: init?.method ?? 'GET' })
      if (String(input).endsWith('/csrf')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, csrfToken: 'tok-strict-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            isGitRepo: true,
            cwd: '/tmp/strict-repo',
            currentBranch: 'main',
            conflictKind: 'none',
            conflictFiles: [],
            remoteType: 'local',
            ghAvailable: false,
            totalChanged: 0,
            isClean: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    }

    const origFetch = globalThis.fetch
    try {
      // 1. Default constructor reading globalThis.fetch (matches real Chromium / WKWebView / WebView2)
      globalThis.fetch = strictWindowFetch
      const defaultHub = createGitWorkbenchClientHub()
      const info1 = await defaultHub.inspect('/tmp/strict-repo')
      assert.equal(info1.currentBranch, 'main')
      await defaultHub.stage('/tmp/strict-repo', ['a.txt'])

      // 2. Explicit fetchImpl constructor also invokes as free function, never with hub as `this`
      const explicitHub = createGitWorkbenchClientHub(strictWindowFetch)
      const info2 = await explicitHub.inspect('/tmp/strict-repo')
      assert.equal(info2.currentBranch, 'main')

      assert.equal(seen.filter((c) => c.url.includes('/inspect')).length, 2)
      assert.equal(seen.filter((c) => c.url.includes('/stage')).length, 1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('mounts T3 Code-style persistent Composer Environment & Branch Pill (incl. 0-turn blank Hero), Portaled quick switcher, and worktree finish actions', async () => {
    const {
      apply: applyClient,
      COMPOSER_BRANCH_PILL_ID,
      COMPOSER_LEFT_SLOT,
      computeGitPopoverBox,
      GIT_TAB_KIND,
      GIT_WORKBENCH_CSS,
    } = await import('../src/client/index.ts')

    // Verify CSS compliance: zero backdrop-filter, zero data-platform, opaque popover in light & dark
    assert.equal(GIT_WORKBENCH_CSS.includes('backdrop-filter'), false)
    assert.equal(GIT_WORKBENCH_CSS.includes('data-platform'), false)
    assert.ok(GIT_WORKBENCH_CSS.includes('.dsh-gw-composer-pill'))
    assert.ok(GIT_WORKBENCH_CSS.includes('body[data-ds-dark-theme] .dsh-gw-popover'))

    // Viewport-clamped auto-flip geometry (Hero 1280x800 flips below with dynamic maxHeight; bottom chat flips above)
    const heroBox = computeGitPopoverBox(
      { left: 420, top: 449, bottom: 477, width: 156, height: 28 },
      { width: 1280, height: 800 },
      { preferBelow: true },
    )
    assert.equal(heroBox.placement, 'bottom')
    assert.equal(heroBox.top, 485)
    assert.equal(heroBox.maxHeight, 303)
    assert.ok(
      heroBox.top + heroBox.maxHeight <= 800 - 12,
      '1280x800 Hero popover MUST clamp top + maxHeight <= 800 - 12 so footer actions never overflow',
    )
    const chatBox = computeGitPopoverBox(
      { left: 920, top: 730, bottom: 758, width: 140, height: 28 },
      { width: 1280, height: 800 },
      { preferBelow: false },
    )
    assert.equal(chatBox.placement, 'top')
    assert.ok(chatBox.left + chatBox.width <= 1280 - 12)
    assert.ok(chatBox.bottom + chatBox.maxHeight <= 800 - 12)

    const findNode = (node, predicate) => {
      if (!node || typeof node !== 'object') return null
      if (predicate(node)) return node
      if (Array.isArray(node.children)) {
        for (const c of node.children) {
          const hit = findNode(c, predicate)
          if (hit) return hit
        }
      }
      return null
    }

    const makeHarness = () => {
      const states = []
      const refs = []
      const effects = []
      let si = 0
      let ri = 0
      let ei = 0
      const react = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (init) => {
          const idx = si++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [states[idx], (n) => { states[idx] = typeof n === 'function' ? n(states[idx]) : n }]
        },
        useEffect: (fn, deps) => {
          const idx = ei++
          const prev = effects[idx]
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
          if (changed) effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
        },
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useRef: (init) => {
          const idx = ri++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
      }
      return {
        render(comp, props) {
          globalThis.__DSH_TEST_REACT__ = react
          si = 0; ri = 0; ei = 0
          const tree = comp(props)
          for (const eff of effects) {
            if (eff?.pending) {
              eff.pending = false
              if (typeof eff.cleanup === 'function') eff.cleanup()
              eff.cleanup = eff.fn()
            }
          }
          return tree
        },
        unmount() {
          for (const eff of effects) if (typeof eff?.cleanup === 'function') eff.cleanup()
        },
      }
    }

    let inspectMode = 'local'
    const calls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = function strictGitFetch(input, init) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, url, body })
      if (url.includes('/csrf')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, csrfToken: 'gw-t3-tok' }), { status: 200 }))
      }
      if (url.includes('/inspect')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              isGitRepo: true,
              cwd: inspectMode === 'worktree' ? '/repo/.agents/worktrees/wf-task-1' : '/repo',
              repoRoot: inspectMode === 'worktree' ? '/repo/.agents/worktrees/wf-task-1' : '/repo',
              mainRepoRoot: '/repo',
              currentBranch: inspectMode === 'worktree' ? 'wf/task-1' : 'main',
              baseBranch: 'main',
              ahead: inspectMode === 'worktree' ? 2 : 0,
              behind: 0,
              isWorktree: inspectMode === 'worktree',
              conflictKind: 'none',
              conflictFiles: [],
              remoteType: 'local',
              ghAvailable: false,
              totalChanged: inspectMode === 'worktree' ? 3 : 2,
              isClean: false,
            }),
            { status: 200 },
          ),
        )
      }
      if (url.includes('/branches')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              currentBranch: inspectMode === 'worktree' ? 'wf/task-1' : 'main',
              branches: [
                { name: 'main', current: inspectMode !== 'worktree', headSha: 'abc1234', subject: 'init' },
                { name: 'feat/payments', current: false, headSha: 'def5678', subject: 'pay' },
              ],
            }),
            { status: 200 },
          ),
        )
      }
      if (url.includes('/switch-branch')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, branch: body.branch }), { status: 200 }))
      }
      if (url.includes('/create-worktree')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, path: '/repo/.agents/worktrees/feat-new-wt', branch: body.branch }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }

    const slots = []
    const openedTabs = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: (k) => openedTabs.push(k) },
      slots: {
        inject: (_s, fn) => fn(),
        register: (spec, component) => {
          slots.push({ spec, component })
          return () => {}
        },
      },
    }

    const pillHarness = makeHarness()
    const wtHarness = makeHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      const entry = slots.find((s) => s.spec.name === COMPOSER_LEFT_SLOT && s.spec.id === COMPOSER_BRANCH_PILL_ID)
      assert.ok(entry && typeof entry.spec.inject === 'function', 'Composer Branch/Worktree pill must mount on conversation.input.left')

      // 1. Blank 0-turn Hero session on Local Main Repo -> STILL renders visible「本地目录 · main +2」!
      const heroProps = {
        ...entry.spec.inject('sess-hero-git'),
        useSession: (sel) => sel({ sessionId: 'sess-hero-git', blank: true }),
        useSessions: (sel) => sel({ byId: { 'sess-hero-git': { id: 'sess-hero-git', cwd: '/repo', blank: true } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      pillHarness.render(entry.component, heroProps)
      await new Promise((r) => setTimeout(r, 15))
      const heroTree = pillHarness.render(entry.component, heroProps)
      const heroJson = JSON.stringify(heroTree)
      assert.ok(heroJson.includes('本地目录'), 'Hero session in main repo MUST display 本地目录 badge')
      assert.ok(heroJson.includes('"main"'), 'Hero session MUST display current branch')
      assert.ok(heroJson.includes('"+2"'), 'Hero session MUST display dirty change count')

      // 2. Click pill -> opens Portaled quick menu, switch branch + create worktree
      const pillBtn = findNode(heroTree, (n) => n.props?.['data-gw-composer-pill'] === 'true')
      pillBtn.props.onClick()
      pillHarness.render(entry.component, heroProps)
      await new Promise((r) => setTimeout(r, 15))
      const openTree = pillHarness.render(entry.component, heroProps)
      assert.ok(JSON.stringify(openTree).includes('data-gw-composer-popover'))

      const switchBtn = findNode(openTree, (n) => n.props?.['data-gw-switch-branch'] === 'feat/payments')
      assert.ok(switchBtn)
      switchBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(calls.some((c) => c.url.includes('/switch-branch') && c.body?.branch === 'feat/payments'))

      // Re-open & create isolated worktree
      pillBtn.props.onClick()
      const openForWt = pillHarness.render(entry.component, heroProps)
      const createWtBtn = findNode(openForWt, (n) => n.props?.['data-gw-create-wt-btn'] === 'true')
      assert.ok(createWtBtn)
      createWtBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(calls.some((c) => c.url.includes('/create-worktree')))

      // 3. Isolated worktree session -> shows highlighted「隔离工作树」+ branch + quick finish buttons!
      inspectMode = 'worktree'
      const wtProps = {
        ...entry.spec.inject('sess-wt-active'),
        useSession: (sel) => sel({ sessionId: 'sess-wt-active', blank: false }),
        useSessions: (sel) =>
          sel({ byId: { 'sess-wt-active': { id: 'sess-wt-active', cwd: '/repo/.agents/worktrees/wf-task-1', blank: false } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      wtHarness.render(entry.component, wtProps)
      await new Promise((r) => setTimeout(r, 15))
      const wtTree = wtHarness.render(entry.component, wtProps)
      const wtJson = JSON.stringify(wtTree)
      assert.ok(wtJson.includes('隔离工作树'), 'worktree session MUST display highlighted 隔离工作树 badge')
      assert.ok(wtJson.includes('wf/task-1'))

      const wtBtn = findNode(wtTree, (n) => n.props?.['data-gw-composer-pill'] === 'true')
      wtBtn.props.onClick()
      const wtOpenTree = wtHarness.render(entry.component, wtProps)
      const wtOpenJson = JSON.stringify(wtOpenTree)
      assert.ok(wtOpenJson.includes('data-gw-pop-finish-actions'), 'worktree popover MUST show quick finish actions')
      const mergeCleanBtn = findNode(wtOpenTree, (n) => n.props?.['data-gw-quick-action'] === 'merge-clean')
      assert.ok(mergeCleanBtn)
      mergeCleanBtn.props.onClick()
      assert.ok(openedTabs.includes(GIT_TAB_KIND), 'clicking Merge & Clean MUST open rightbar Git Workbench')
    } finally {
      pillHarness.unmount()
      wtHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('drops stale out-of-order workspace/session responses in GitWorkbenchPane and GitComposerBranchPill', async () => {
    const {
      apply: applyClient,
      COMPOSER_BRANCH_PILL_ID,
      COMPOSER_LEFT_SLOT,
      GIT_TAB_ID,
      RIGHTBAR_TAB_SLOT,
    } = await import('../src/client/index.ts')

    const makeHarness = () => {
      const states = []
      const refs = []
      const effects = []
      let si = 0
      let ri = 0
      let ei = 0
      const react = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (init) => {
          const idx = si++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [states[idx], (n) => { states[idx] = typeof n === 'function' ? n(states[idx]) : n }]
        },
        useEffect: (fn, deps) => {
          const idx = ei++
          const prev = effects[idx]
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]))
          if (changed) effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
        },
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useRef: (init) => {
          const idx = ri++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
      }
      return {
        render(comp, props) {
          globalThis.__DSH_TEST_REACT__ = react
          si = 0; ri = 0; ei = 0
          const tree = comp(props)
          for (const eff of effects) {
            if (eff?.pending) {
              eff.pending = false
              if (typeof eff.cleanup === 'function') eff.cleanup()
              eff.cleanup = eff.fn()
            }
          }
          return tree
        },
        unmount() {
          for (const eff of effects) if (typeof eff?.cleanup === 'function') eff.cleanup()
        },
      }
    }

    const slowRepoADeferreds = []
    const makeInspectPayload = (cwd, branch) => ({
      ok: true,
      isGitRepo: true,
      cwd,
      repoRoot: cwd,
      mainRepoRoot: cwd,
      currentBranch: branch,
      detached: false,
      baseBranch: 'main',
      ahead: 0,
      behind: 0,
      isWorktree: false,
      conflictKind: 'none',
      conflictFiles: [],
      remoteType: 'local',
      ghAvailable: false,
      totalChanged: 0,
      isClean: true,
    })

    const origFetch = globalThis.fetch
    globalThis.fetch = function outOfOrderFetch(input) {
      const u = new URL(String(input), 'http://127.0.0.1:41234')
      const cwd = u.searchParams.get('cwd') || ''
      const isRepoA = cwd === '/repo-a'
      const buildResponse = () => {
        const branch = isRepoA ? 'feat/stale-repo-a' : 'feat/fresh-repo-b'
        if (u.pathname.endsWith('/inspect')) {
          return new Response(JSON.stringify(makeInspectPayload(cwd, branch)), { status: 200 })
        }
        if (u.pathname.endsWith('/status')) {
          return new Response(
            JSON.stringify({ repoRoot: cwd, staged: [], unstaged: [], untracked: [], conflicts: [], totalChanged: 0, isClean: true }),
            { status: 200 },
          )
        }
        if (u.pathname.endsWith('/branches')) {
          return new Response(
            JSON.stringify({
              currentBranch: branch,
              branches: [{ name: branch, current: true, headSha: isRepoA ? 'aaa' : 'bbb', subject: branch }],
            }),
            { status: 200 },
          )
        }
        if (u.pathname.endsWith('/commits')) {
          return new Response(JSON.stringify({ baseBranch: 'main', commits: [] }), { status: 200 })
        }
        if (u.pathname.endsWith('/worktrees')) {
          return new Response(
            JSON.stringify({ mainRepoRoot: cwd, baseBranch: 'main', items: [], totalCount: 1, totalEstimatedBytes: 0, safeReclaimableCount: 0 }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }

      if (isRepoA) {
        return new Promise((resolve) => {
          slowRepoADeferreds.push(() => resolve(buildResponse()))
        })
      }
      return Promise.resolve(buildResponse())
    }

    const slots = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => {} },
      slots: {
        inject: (_s, fn) => fn(),
        register: (spec, component) => {
          slots.push({ spec, component })
          return () => {}
        },
      },
    }

    const paneHarness = makeHarness()
    const pillHarness = makeHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      const paneEntry = slots.find((s) => s.spec.name === RIGHTBAR_TAB_SLOT && s.spec.key === GIT_TAB_ID)
      const pillEntry = slots.find((s) => s.spec.name === COMPOSER_LEFT_SLOT && s.spec.id === COMPOSER_BRANCH_PILL_ID)
      assert.ok(paneEntry && pillEntry)

      const propsA = {
        ...paneEntry.spec.inject('sess-a'),
        useSession: (sel) => sel({ sessionId: 'sess-a', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-a': { id: 'sess-a', cwd: '/repo-a' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      const propsB = {
        ...paneEntry.spec.inject('sess-b'),
        useSession: (sel) => sel({ sessionId: 'sess-b', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-b': { id: 'sess-b', cwd: '/repo-b' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }

      // 1. Mount on /repo-a (slow responses stay pending)
      paneHarness.render(paneEntry.component, propsA)
      pillHarness.render(pillEntry.component, propsA)
      assert.ok(slowRepoADeferreds.length >= 1, 'slow /repo-a requests must be in flight')

      // 2. Switch rapidly to /repo-b (fast responses resolve immediately)
      paneHarness.render(paneEntry.component, propsB)
      pillHarness.render(pillEntry.component, propsB)
      await new Promise((r) => setTimeout(r, 20))

      let paneJson = JSON.stringify(paneHarness.render(paneEntry.component, propsB))
      let pillJson = JSON.stringify(pillHarness.render(pillEntry.component, propsB))
      assert.ok(paneJson.includes('feat/fresh-repo-b'))
      assert.ok(pillJson.includes('feat/fresh-repo-b'))

      // 3. Now resolve the delayed /repo-a responses out of order!
      while (slowRepoADeferreds.length > 0) {
        slowRepoADeferreds.shift()()
      }
      await new Promise((r) => setTimeout(r, 20))

      // 4. Both GitWorkbenchPane and GitComposerBranchPill MUST ignore stale /repo-a data!
      paneJson = JSON.stringify(paneHarness.render(paneEntry.component, propsB))
      pillJson = JSON.stringify(pillHarness.render(pillEntry.component, propsB))
      assert.ok(paneJson.includes('feat/fresh-repo-b'), 'pane must keep /repo-b branch')
      assert.equal(paneJson.includes('feat/stale-repo-a'), false, 'stale /repo-a response must NOT overwrite pane')
      assert.ok(pillJson.includes('feat/fresh-repo-b'), 'composer pill must keep /repo-b branch')
      assert.equal(pillJson.includes('feat/stale-repo-a'), false, 'stale /repo-a response must NOT overwrite composer pill')
    } finally {
      paneHarness.unmount()
      pillHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('clears stale cwd-bound snapshots immediately on cwd switch and blocks stale callbacks before new inspect resolves', async () => {
    const {
      apply: applyClient,
      COMPOSER_BRANCH_PILL_ID,
      COMPOSER_LEFT_SLOT,
      GIT_TAB_ID,
      RIGHTBAR_TAB_SLOT,
    } = await import('../src/client/index.ts')

    const findNode = (node, predicate) => {
      if (!node || typeof node !== 'object') return null
      if (predicate(node)) return node
      if (Array.isArray(node.children)) {
        for (const c of node.children) {
          const hit = findNode(c, predicate)
          if (hit) return hit
        }
      }
      return null
    }

    const makeHarness = () => {
      const states = []
      const refs = []
      const effects = []
      let si = 0
      let ri = 0
      let ei = 0
      const react = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (init) => {
          const idx = si++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [states[idx], (n) => { states[idx] = typeof n === 'function' ? n(states[idx]) : n }]
        },
        useEffect: (fn, deps) => {
          const idx = ei++
          const prev = effects[idx]
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]))
          if (changed) effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
        },
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useRef: (init) => {
          const idx = ri++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
      }
      return {
        render(comp, props) {
          globalThis.__DSH_TEST_REACT__ = react
          si = 0; ri = 0; ei = 0
          const tree = comp(props)
          for (const eff of effects) {
            if (eff?.pending) {
              eff.pending = false
              if (typeof eff.cleanup === 'function') eff.cleanup()
              eff.cleanup = eff.fn()
            }
          }
          return tree
        },
        unmount() {
          for (const eff of effects) if (typeof eff?.cleanup === 'function') eff.cleanup()
        },
      }
    }

    const pendingRepoB = []
    const mutationCalls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = function gatedSwitchFetch(input, init) {
      const u = new URL(String(input), 'http://127.0.0.1:41234')
      const method = (init?.method ?? 'GET').toUpperCase()
      const cwd = u.searchParams.get('cwd') || ''
      if (method !== 'GET') {
        mutationCalls.push({ method, url: u.pathname, body: init?.body ? JSON.parse(String(init.body)) : null })
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      }
      if (cwd === '/repo-pending-b') {
        return new Promise((resolve) => {
          pendingRepoB.push(() =>
            resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  isGitRepo: true,
                  cwd: '/repo-pending-b',
                  repoRoot: '/repo-pending-b',
                  mainRepoRoot: '/repo-pending-b',
                  currentBranch: 'main-b',
                  detached: false,
                  baseBranch: 'main-b',
                  ahead: 0,
                  behind: 0,
                  isWorktree: false,
                  conflictKind: 'none',
                  conflictFiles: [],
                  remoteType: 'local',
                  ghAvailable: false,
                  totalChanged: 0,
                  isClean: true,
                }),
                { status: 200 },
              ),
            ),
          )
        })
      }
      if (u.pathname.endsWith('/inspect')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              isGitRepo: true,
              cwd: '/repo-old-a',
              repoRoot: '/repo-old-a',
              mainRepoRoot: '/repo-old-a',
              currentBranch: 'feat/old-a',
              detached: false,
              baseBranch: 'main',
              ahead: 0,
              behind: 0,
              isWorktree: false,
              conflictKind: 'none',
              conflictFiles: [],
              remoteType: 'local',
              ghAvailable: false,
              totalChanged: 1,
              isClean: false,
            }),
            { status: 200 },
          ),
        )
      }
      if (u.pathname.endsWith('/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              repoRoot: '/repo-old-a',
              staged: [],
              unstaged: [{ path: 'old-a-file.ts', code: ' M', indexStatus: ' ', worktreeStatus: 'M' }],
              untracked: [],
              conflicts: [],
              totalChanged: 1,
              isClean: false,
            }),
            { status: 200 },
          ),
        )
      }
      if (u.pathname.endsWith('/branches')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              currentBranch: 'feat/old-a',
              branches: [
                { name: 'feat/old-a', current: true, headSha: '111', subject: 'a' },
                { name: 'main', current: false, headSha: '000', subject: 'init' },
              ],
            }),
            { status: 200 },
          ),
        )
      }
      if (u.pathname.endsWith('/commits')) {
        return Promise.resolve(JSON.stringify({ baseBranch: 'main', commits: [] }))
          .then((body) => new Response(body, { status: 200 }))
      }
      if (u.pathname.endsWith('/worktrees')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ mainRepoRoot: '/repo-old-a', baseBranch: 'main', items: [], totalCount: 1, totalEstimatedBytes: 0, safeReclaimableCount: 0 }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }

    const slots = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => {} },
      slots: {
        inject: (_s, fn) => fn(),
        register: (spec, component) => {
          slots.push({ spec, component })
          return () => {}
        },
      },
    }

    const paneHarness = makeHarness()
    const pillHarness = makeHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      const paneEntry = slots.find((s) => s.spec.name === RIGHTBAR_TAB_SLOT && s.spec.key === GIT_TAB_ID)
      const pillEntry = slots.find((s) => s.spec.name === COMPOSER_LEFT_SLOT && s.spec.id === COMPOSER_BRANCH_PILL_ID)

      const propsOldA = {
        ...paneEntry.spec.inject('sess-old-a'),
        useSession: (sel) => sel({ sessionId: 'sess-old-a', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-old-a': { id: 'sess-old-a', cwd: '/repo-old-a' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      const propsPendingB = {
        ...paneEntry.spec.inject('sess-pending-b'),
        useSession: (sel) => sel({ sessionId: 'sess-pending-b', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-pending-b': { id: 'sess-pending-b', cwd: '/repo-pending-b' } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }

      // 1. Load /repo-old-a completely and open the composer branch popover
      paneHarness.render(paneEntry.component, propsOldA)
      pillHarness.render(pillEntry.component, propsOldA)
      await new Promise((r) => setTimeout(r, 20))
      const oldPaneTree = paneHarness.render(paneEntry.component, propsOldA)
      const oldPillTree = pillHarness.render(pillEntry.component, propsOldA)
      assert.ok(JSON.stringify(oldPaneTree).includes('old-a-file.ts'))
      const oldPillBtn = findNode(oldPillTree, (n) => n.props?.['data-gw-composer-pill'] === 'true')
      assert.ok(oldPillBtn)
      oldPillBtn.props.onClick()
      pillHarness.render(pillEntry.component, propsOldA)
      await new Promise((r) => setTimeout(r, 20))
      const oldOpenPillTree = pillHarness.render(pillEntry.component, propsOldA)
      const oldSwitchMainBtn = findNode(oldOpenPillTree, (n) => n.props?.['data-gw-switch-branch'] === 'main')
      const oldStageAllBtn = findNode(oldPaneTree, (n) => n.type === 'button' && JSON.stringify(n.children).includes('全部暂存'))
      assert.ok(oldSwitchMainBtn, 'old-a popover switch-branch button captured')
      assert.ok(oldStageAllBtn, 'old-a pane stage-all button captured')

      // 2. Switch to /repo-pending-b while /repo-pending-b inspect has NOT resolved yet!
      const switchingPaneTree1 = paneHarness.render(paneEntry.component, propsPendingB)
      const switchingPillTree1 = pillHarness.render(pillEntry.component, propsPendingB)
      // Even on the transition frame (before effect clears), stale old-a controls MUST NOT render!
      assert.equal(JSON.stringify(switchingPaneTree1).includes('old-a-file.ts'), false)
      assert.equal(switchingPillTree1, null)

      // After effect flushed (still pending /repo-pending-b inspect):
      const switchingPaneTree2 = paneHarness.render(paneEntry.component, propsPendingB)
      const switchingPillTree2 = pillHarness.render(pillEntry.component, propsPendingB)
      assert.equal(switchingPaneTree2.props?.['data-git-workbench-pane'], 'loading')
      assert.equal(JSON.stringify(switchingPaneTree2).includes('old-a-file.ts'), false)
      assert.equal(JSON.stringify(switchingPaneTree2).includes('feat/old-a'), false)
      assert.equal(switchingPillTree2, null, 'composer pill & popover must clear immediately while switching cwd')

      // 3. Even if a fast click fires a captured callback from /repo-old-a after switching, it MUST be blocked!
      oldSwitchMainBtn.props.onClick()
      oldStageAllBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(mutationCalls.length, 0, 'stale /repo-old-a callbacks MUST NOT fire any mutations after cwd switch')
      assert.ok(pendingRepoB.length >= 1, '/repo-pending-b inspect should remain in-flight')
    } finally {
      paneHarness.unmount()
      pillHarness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      delete globalThis.__DSH_TEST_REACT__
    }
  })
})

describe('@dsh-sora/dsh-git-workbench v0.3.3: 0-git pure FS fast path, bidirectional boundary security, batch resolve-heads & SWR UI', () => {
  it('inspectHeadFast parses main repo, linked worktree (abs & relative gitdir), detached HEAD short SHA, empty init repo, conflict markers, non-Git dirs, and trustedRoot boundary with 0 git subprocesses', () => {
    const repo = createTempRepo()
    const emptyRepo = mkdtempSync(join(tmpdir(), 'dsh-gw-empty-'))
    const nonGit = mkdtempSync(join(tmpdir(), 'dsh-gw-nongit-'))
    const extWtBase = mkdtempSync(join(tmpdir(), 'dsh-gw-extwt-'))
    const nestedTrustedSub = join(repo, 'trusted-non-git-child')
    const gitCalls = []
    try {
      git(emptyRepo, 'init', '-b', 'develop')
      mkdirSync(join(repo, 'packages', 'sub'), { recursive: true })

      // Linked worktree with absolute gitdir (default git worktree add)
      const wtAbs = join(extWtBase, 'wt-abs')
      git(repo, 'worktree', 'add', '-b', 'feat/fast-abs', wtAbs, 'main')

      // Linked worktree with RELATIVE gitdir (manual relative rewrite of `.git` file)
      const wtRel = join(repo, '.agents', 'worktrees', 'wt-rel')
      mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true })
      git(repo, 'worktree', 'add', '-b', 'feat/fast-rel', wtRel, 'main')
      const origDotGit = readFileSync(join(wtRel, '.git'), 'utf8').trim()
      const absTargetGitDir = origDotGit.replace(/^gitdir:\s*/i, '').trim()
      const relGitDir = relative(realpathSync(wtRel), realpathSync(absTargetGitDir)).replaceAll('\\', '/')
      writeFileSync(join(wtRel, '.git'), `gitdir: ${relGitDir}\n`, 'utf8')

      // Detached HEAD worktree
      const wtDetached = join(extWtBase, 'wt-detached')
      git(repo, 'worktree', 'add', '--detach', wtDetached, 'main')
      const headShortSha = git(repo, 'rev-parse', '--short=7', 'HEAD')

      const svc = createGitWorkbenchService({
        probeGh: async () => false,
        onGitExec: (cwd, args) => gitCalls.push({ cwd, args }),
      })

      // 1. Main repo & nested subdirectory
      const fastMain = svc.inspectHeadFast(repo)
      assert.equal(fastMain.isGitRepo, true)
      assert.equal(fastMain.partial, true)
      assert.equal(fastMain.currentBranch, 'main')
      assert.equal(fastMain.detached, false)
      assert.equal(fastMain.isWorktree, false)
      assert.equal(fastMain.conflictKind, 'none')
      assert.equal(fastMain.repoRoot, realpathSync(repo))
      assert.equal(fastMain.mainRepoRoot, realpathSync(repo))

      const fastSub = svc.inspectHeadFast(join(repo, 'packages', 'sub'))
      assert.equal(fastSub.isGitRepo, true)
      assert.equal(fastSub.repoRoot, realpathSync(repo))
      assert.equal(fastSub.currentBranch, 'main')

      // 2. Linked worktree (absolute gitdir)
      const fastWtAbs = svc.inspectHeadFast(wtAbs)
      assert.equal(fastWtAbs.isGitRepo, true)
      assert.equal(fastWtAbs.isWorktree, true)
      assert.equal(fastWtAbs.currentBranch, 'feat/fast-abs')
      assert.equal(fastWtAbs.worktreeName, 'wt-abs')
      assert.equal(fastWtAbs.mainRepoRoot, realpathSync(repo))

      // 3. Linked worktree (relative gitdir)
      const fastWtRel = svc.inspectHeadFast(wtRel)
      assert.equal(fastWtRel.isGitRepo, true)
      assert.equal(fastWtRel.isWorktree, true)
      assert.equal(fastWtRel.currentBranch, 'feat/fast-rel')
      assert.equal(fastWtRel.mainRepoRoot, realpathSync(repo))

      // 4. Detached HEAD -> 7-char short SHA
      const fastDetached = svc.inspectHeadFast(wtDetached)
      assert.equal(fastDetached.isGitRepo, true)
      assert.equal(fastDetached.detached, true)
      assert.equal(fastDetached.currentBranch, headShortSha)
      assert.equal(fastDetached.isWorktree, true)

      // 5. Empty newly initialized repo (0 commits)
      const fastEmpty = svc.inspectHeadFast(emptyRepo)
      assert.equal(fastEmpty.isGitRepo, true)
      assert.equal(fastEmpty.currentBranch, 'develop')
      assert.equal(fastEmpty.detached, false)

      // 6. Conflict state detection via MERGE_HEAD / CHERRY_PICK_HEAD / REBASE_HEAD
      writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${headShortSha}000000000000000000000000000000000\n`, 'utf8')
      assert.equal(svc.inspectHeadFast(repo).conflictKind, 'merging')
      rmSync(join(repo, '.git', 'MERGE_HEAD'))

      writeFileSync(join(repo, '.git', 'CHERRY_PICK_HEAD'), `${headShortSha}000000000000000000000000000000000\n`, 'utf8')
      assert.equal(svc.inspectHeadFast(repo).conflictKind, 'cherry-picking')
      rmSync(join(repo, '.git', 'CHERRY_PICK_HEAD'))

      writeFileSync(join(repo, '.git', 'REBASE_HEAD'), `${headShortSha}000000000000000000000000000000000\n`, 'utf8')
      assert.equal(svc.inspectHeadFast(repo).conflictKind, 'rebasing')
      rmSync(join(repo, '.git', 'REBASE_HEAD'))

      // 7. Non-Git directory
      const fastNonGit = svc.inspectHeadFast(nonGit)
      assert.equal(fastNonGit.isGitRepo, false)
      assert.equal(fastNonGit.conflictKind, 'none')
      assert.equal(fastNonGit.partial, true)

      // 8. Trusted root boundary: walking stops strictly at trustedRoot and does NOT leak parent `.git`
      mkdirSync(join(nestedTrustedSub, 'deep'), { recursive: true })
      const bounded = svc.inspectHeadFast(join(nestedTrustedSub, 'deep'), [nestedTrustedSub])
      assert.equal(bounded.isGitRepo, false)

      // Strictly 0 git subprocesses spawned across ALL checks!
      assert.equal(gitCalls.length, 0, `inspectHeadFast MUST spawn 0 git processes, got ${gitCalls.length}`)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(emptyRepo, { recursive: true, force: true })
      rmSync(nonGit, { recursive: true, force: true })
      rmSync(extWtBase, { recursive: true, force: true })
    }
  })

  it('assertTrustedCwd fast paths spawn 0 git subprocesses and reject forged one-way / symlink .git escapes', async () => {
    const repo = createTempRepo()
    const extWtBase = mkdtempSync(join(tmpdir(), 'dsh-gw-extwt-sec-'))
    const forgedDir = mkdtempSync(join(tmpdir(), 'dsh-gw-forged-'))
    const symlinkForgeDir = mkdtempSync(join(tmpdir(), 'dsh-gw-symforge-'))
    const gitCalls = []
    try {
      const realRepo = realpathSync(repo)
      const subDir = join(repo, 'src', 'nested')
      mkdirSync(subDir, { recursive: true })

      // Legitimate external linked worktree
      const extWt = join(extWtBase, 'legit-ext-wt')
      git(repo, 'worktree', 'add', '-b', 'feat/legit-ext', extWt, 'main')

      // Attack 1: Forged one-way `.git` file pointing at the real worktree admin dir
      writeFileSync(join(forgedDir, '.git'), `gitdir: ${join(realRepo, '.git', 'worktrees', 'legit-ext-wt')}\n`, 'utf8')

      // Attack 2: Symlink `.git` pointing at the real worktree's `.git` file
      symlinkSync(join(realpathSync(extWt), '.git'), join(symlinkForgeDir, '.git'))

      const svc = createGitWorkbenchService({
        probeGh: async () => false,
        onGitExec: (cwd, args) => gitCalls.push({ cwd, args }),
      })

      // Fast Path 1: direct trusted root & nested subfolder -> 0 git subprocesses!
      assert.equal(await svc.assertTrustedCwd(repo, [repo]), realRepo)
      assert.equal(await svc.assertTrustedCwd(subDir, [repo]), realpathSync(subDir))
      assert.equal(gitCalls.length, 0, 'Fast Path 1 (direct trusted root/subfolder) MUST spawn 0 git processes')

      // Fast Path 2: legitimate external linked worktree -> bidirectional FS check -> 0 git subprocesses!
      assert.equal(await svc.assertTrustedCwd(extWt, [repo]), realpathSync(extWt))
      assert.equal(gitCalls.length, 0, 'Fast Path 2 (bidirectional external worktree) MUST spawn 0 git processes')

      // Attack 1: Forged one-way `.git` MUST be rejected with 403 UNTRUSTED_CWD!
      await assert.rejects(
        () => svc.assertTrustedCwd(forgedDir, [repo]),
        (err) => err && err.status === 403 && err.code === 'UNTRUSTED_CWD',
      )

      // Attack 2: Symlink `.git` MUST be rejected with 403 UNTRUSTED_CWD!
      await assert.rejects(
        () => svc.assertTrustedCwd(symlinkForgeDir, [repo]),
        (err) => err && err.status === 403 && err.code === 'UNTRUSTED_CWD',
      )

      // Attack 3: Untrusted parent repo when only nested subfolder is in trustedRoots -> 403 UNTRUSTED_REPO_ROOT!
      await assert.rejects(
        () => svc.assertTrustedCwd(subDir, [subDir]),
        (err) => err && err.status === 403 && err.code === 'UNTRUSTED_REPO_ROOT',
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(extWtBase, { recursive: true, force: true })
      rmSync(forgedDir, { recursive: true, force: true })
      rmSync(symlinkForgeDir, { recursive: true, force: true })
    }
  })

  it('defers gh probe out of inspect(), coalesces concurrent inspect() with 3s TTL cache, and invalidates on writes', async () => {
    const repo = createTempRepo()
    let ghProbeCalls = 0
    const gitCalls = []
    try {
      git(repo, 'remote', 'add', 'origin', 'https://github.com/example/dsh-sora.git')
      const svc = createGitWorkbenchService({
        probeGh: async () => {
          ghProbeCalls += 1
          return false
        },
        onGitExec: (cwd, args) => gitCalls.push({ cwd, args }),
      })

      // 1. Concurrent inspect() calls coalesce via in-flight dedup and NEVER invoke gh probe
      const [i1, i2] = await Promise.all([svc.inspect(repo), svc.inspect(repo)])
      assert.equal(i1.remoteType, 'github')
      assert.equal(i2.remoteType, 'github')
      assert.equal(ghProbeCalls, 0, 'inspect() hot path MUST NOT probe gh --version')
      const callsAfterFirst = gitCalls.length
      assert.ok(callsAfterFirst > 0)

      // 2. Immediate subsequent inspect() hits 3s TTL cache with 0 extra git subprocesses
      const i3 = await svc.inspect(repo)
      assert.equal(i3.currentBranch, 'main')
      assert.equal(gitCalls.length, callsAfterFirst, 'cached inspect() MUST spawn 0 extra git processes')

      // 3. Write operation immediately invalidates cache
      writeFileSync(join(repo, 'app.txt'), 'alpha\nbeta-mod\ngamma\n', 'utf8')
      await svc.stage(repo, ['app.txt'])
      const i4 = await svc.inspect(repo)
      assert.equal(i4.totalChanged, 1)
      assert.equal(i4.isClean, false)

      // 4. getPrStatus() probes gh on demand
      const pr = await svc.getPrStatus(repo)
      assert.equal(pr.available, false)
      assert.equal(ghProbeCalls, 1, 'getPrStatus() MUST probe gh on demand')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('HTTP GET /inspect-fast & POST /resolve-heads enforce fail-closed auth, CSRF, batch 100-cap, and silent untrusted omission', async () => {
    const trustedRepo = createTempRepo()
    const untrustedRepo = createTempRepo()
    const nonGitTrusted = mkdtempSync(join(tmpdir(), 'dsh-gw-nongit-trusted-'))
    const forgedUntrusted = mkdtempSync(join(tmpdir(), 'dsh-gw-forged-http-'))
    const gitCalls = []
    try {
      const wtResPath = join(trustedRepo, '.agents', 'worktrees', 'wt-http')
      mkdirSync(join(trustedRepo, '.agents', 'worktrees'), { recursive: true })
      git(trustedRepo, 'worktree', 'add', '-b', 'feat/http-batch', wtResPath, 'main')
      writeFileSync(
        join(forgedUntrusted, '.git'),
        `gitdir: ${join(realpathSync(trustedRepo), '.git', 'worktrees', 'wt-http')}\n`,
        'utf8',
      )

      const svc = createGitWorkbenchService({
        probeGh: async () => false,
        onGitExec: (cwd, args) => gitCalls.push({ cwd, args }),
      })
      const csrf = new GitWorkbenchCsrfStore()
      const ownerPeer = { id: 'peer-fast', principal: { kind: 'owner' }, signal: new AbortController().signal }
      const handler = createGitWorkbenchHttpHandler({
        service: svc,
        csrf,
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
        getTrustedRoots: () => [trustedRepo, nonGitTrusted],
      })

      const baseGetHeaders = {
        host: '127.0.0.1:41234',
        [GIT_WORKBENCH_CUSTOM_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      }

      // 1. GET /inspect-fast returns fast metadata + csrfToken with 0 git subprocesses
      const fastRes = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect-fast?cwd=${encodeURIComponent(wtResPath)}`,
        headers: baseGetHeaders,
      })
      assert.equal(fastRes.status, 200)
      assert.equal(fastRes.json?.ok, true)
      assert.equal(fastRes.json?.partial, true)
      assert.equal(fastRes.json?.isWorktree, true)
      assert.equal(fastRes.json?.currentBranch, 'feat/http-batch')
      assert.ok(typeof fastRes.json?.csrfToken === 'string' && fastRes.json.csrfToken.length > 0)
      assert.equal(gitCalls.length, 0, 'GET /inspect-fast on trusted worktree MUST spawn 0 git processes')

      // 2. GET /inspect-fast rejects untrusted cwd with 403
      const fastBlocked = await invokeHttp(handler, {
        url: `${API_PREFIX_PATH}/inspect-fast?cwd=${encodeURIComponent(untrustedRepo)}`,
        headers: baseGetHeaders,
      })
      assert.equal(fastBlocked.status, 403)

      const csrfToken = fastRes.json.csrfToken
      const postHeaders = {
        ...baseGetHeaders,
        origin: 'http://127.0.0.1:41234',
        'content-type': 'application/json',
        [GIT_WORKBENCH_CSRF_HEADER]: csrfToken,
      }

      // 3. POST /resolve-heads resolves valid dirs & SILENTLY omits untrusted / forged / nonexistent paths
      const batchRes = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: postHeaders,
        body: {
          cwds: [
            trustedRepo,
            wtResPath,
            wtResPath, // duplicate
            nonGitTrusted,
            untrustedRepo,
            forgedUntrusted,
            '/nonexistent/secret-path-xyz',
          ],
        },
      })
      assert.equal(batchRes.status, 200)
      assert.equal(batchRes.json?.ok, true)
      const heads = batchRes.json?.heads ?? {}
      assert.equal(heads[trustedRepo]?.isGitRepo, true)
      assert.equal(heads[trustedRepo]?.currentBranch, 'main')
      assert.equal(heads[trustedRepo]?.isWorktree, false)
      assert.equal(heads[wtResPath]?.isGitRepo, true)
      assert.equal(heads[wtResPath]?.isWorktree, true)
      assert.equal(heads[wtResPath]?.currentBranch, 'feat/http-batch')
      assert.equal(heads[nonGitTrusted]?.isGitRepo, false)
      assert.equal(Object.prototype.hasOwnProperty.call(heads, untrustedRepo), false, 'untrusted repo MUST be silently omitted')
      assert.equal(Object.prototype.hasOwnProperty.call(heads, forgedUntrusted), false, 'forged .git dir MUST be silently omitted')
      assert.equal(Object.prototype.hasOwnProperty.call(heads, '/nonexistent/secret-path-xyz'), false, 'nonexistent dir MUST be silently omitted')

      // 4. Batch > 100 entries -> 400 TOO_MANY_CWDS; non-array -> 400 INVALID_CWDS
      const tooMany = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: postHeaders,
        body: { cwds: Array.from({ length: 101 }, (_, i) => `/tmp/dir-${i}`) },
      })
      assert.equal(tooMany.status, 400)
      assert.equal(tooMany.json?.code, 'TOO_MANY_CWDS')

      const badShape = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: postHeaders,
        body: { cwds: 'not-an-array' },
      })
      assert.equal(badShape.status, 400)
      assert.equal(badShape.json?.code, 'INVALID_CWDS')

      // 5. Missing CSRF / Cross-origin / Missing Origin -> 403
      const noCsrf = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: { ...baseGetHeaders, origin: 'http://127.0.0.1:41234', 'content-type': 'application/json' },
        body: { cwds: [trustedRepo] },
      })
      assert.equal(noCsrf.status, 403)
      assert.equal(noCsrf.json?.error, 'invalid_csrf_token')

      const crossOrigin = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: { ...postHeaders, origin: 'https://evil.example.com' },
        body: { cwds: [trustedRepo] },
      })
      assert.equal(crossOrigin.status, 403)
      assert.equal(crossOrigin.json?.error, 'origin_protocol_mismatch')

      const noOrigin = await invokeHttp(handler, {
        method: 'POST',
        url: `${API_PREFIX_PATH}/resolve-heads`,
        headers: { ...baseGetHeaders, 'content-type': 'application/json', [GIT_WORKBENCH_CSRF_HEADER]: csrfToken },
        body: { cwds: [trustedRepo] },
      })
      assert.equal(noOrigin.status, 403)
      assert.equal(noOrigin.json?.error, 'origin_required')
    } finally {
      rmSync(trustedRepo, { recursive: true, force: true })
      rmSync(untrustedRepo, { recursive: true, force: true })
      rmSync(nonGitTrusted, { recursive: true, force: true })
      rmSync(forgedUntrusted, { recursive: true, force: true })
    }
  })

  it('frontend SWR renders cached cwd in 0 ms on switch-back without leaking old cwd, stages <50ms inspect-fast, copies full path, and enforces strict this-checking fetch', async () => {
    const {
      apply: applyClient,
      COMPOSER_BRANCH_PILL_ID,
      COMPOSER_LEFT_SLOT,
    } = await import('../src/client/index.ts')

    const findNode = (node, predicate) => {
      if (!node || typeof node !== 'object') return null
      if (predicate(node)) return node
      if (Array.isArray(node.children)) {
        for (const c of node.children) {
          const hit = findNode(c, predicate)
          if (hit) return hit
        }
      }
      return null
    }

    const makeHarness = () => {
      const states = []
      const refs = []
      const effects = []
      let si = 0
      let ri = 0
      let ei = 0
      const react = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (init) => {
          const idx = si++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [states[idx], (n) => { states[idx] = typeof n === 'function' ? n(states[idx]) : n }]
        },
        useEffect: (fn, deps) => {
          const idx = ei++
          const prev = effects[idx]
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, i) => !Object.is(d, prev.deps[i]))
          if (changed) effects[idx] = { fn, deps, pending: true, cleanup: prev?.cleanup }
        },
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useRef: (init) => {
          const idx = ri++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
      }
      return {
        render(comp, props) {
          globalThis.__DSH_TEST_REACT__ = react
          si = 0; ri = 0; ei = 0
          const tree = comp(props)
          for (const eff of effects) {
            if (eff?.pending) {
              eff.pending = false
              if (typeof eff.cleanup === 'function') eff.cleanup()
              eff.cleanup = eff.fn()
            }
          }
          return tree
        },
        unmount() {
          for (const eff of effects) if (typeof eff?.cleanup === 'function') eff.cleanup()
        },
      }
    }

    const pendingFullBeta = []
    const pendingFullAlphaRefresh = []
    let alphaFullCalls = 0
    const copiedTexts = []

    const origFetch = globalThis.fetch
    const origNavigator = globalThis.navigator
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'zh-CN',
        clipboard: {
          writeText: async (text) => { copiedTexts.push(text) },
        },
      },
    })

    globalThis.fetch = function strictSwrFetch(input) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation")
      }
      const u = new URL(String(input), 'http://127.0.0.1:41234')
      const cwd = u.searchParams.get('cwd') || ''
      if (u.pathname.endsWith('/inspect-fast')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              isGitRepo: true,
              cwd,
              repoRoot: cwd,
              mainRepoRoot: '/repo',
              currentBranch: cwd.includes('beta') ? 'feat/wt-beta' : 'main-alpha',
              detached: false,
              isWorktree: cwd.includes('beta'),
              worktreeName: cwd.includes('beta') ? 'wt-beta' : undefined,
              conflictKind: 'none',
              partial: true,
            }),
            { status: 200 },
          ),
        )
      }
      if (u.pathname.endsWith('/inspect')) {
        if (cwd.includes('beta')) {
          return new Promise((resolve) => {
            pendingFullBeta.push(() =>
              resolve(
                new Response(
                  JSON.stringify({
                    ok: true,
                    isGitRepo: true,
                    cwd,
                    repoRoot: cwd,
                    mainRepoRoot: '/repo',
                    currentBranch: 'feat/wt-beta',
                    detached: false,
                    baseBranch: 'main',
                    ahead: 3,
                    behind: 0,
                    isWorktree: true,
                    conflictKind: 'none',
                    conflictFiles: [],
                    remoteType: 'local',
                    ghAvailable: false,
                    totalChanged: 5,
                    isClean: false,
                  }),
                  { status: 200 },
                ),
              ),
            )
          })
        }
        alphaFullCalls += 1
        const payload = {
          ok: true,
          isGitRepo: true,
          cwd,
          repoRoot: cwd,
          mainRepoRoot: cwd,
          currentBranch: 'main-alpha',
          detached: false,
          baseBranch: 'main-alpha',
          ahead: 0,
          behind: 0,
          isWorktree: false,
          conflictKind: 'none',
          conflictFiles: [],
          remoteType: 'local',
          ghAvailable: false,
          totalChanged: 2,
          isClean: false,
        }
        if (alphaFullCalls === 1) {
          return Promise.resolve(new Response(JSON.stringify(payload), { status: 200 }))
        }
        return new Promise((resolve) => {
          pendingFullAlphaRefresh.push(() => resolve(new Response(JSON.stringify(payload), { status: 200 })))
        })
      }
      if (u.pathname.endsWith('/branches')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              currentBranch: cwd.includes('beta') ? 'feat/wt-beta' : 'main-alpha',
              branches: [{ name: cwd.includes('beta') ? 'feat/wt-beta' : 'main-alpha', current: true, headSha: 'abc', subject: 'init' }],
            }),
            { status: 200 },
          ),
        )
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }

    const slots = []
    const ctx = {
      locale: { getSnapshot: () => ({ active: 'zh' }), register: () => () => {} },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => {} },
      slots: {
        inject: (_s, fn) => fn(),
        register: (spec, component) => {
          slots.push({ spec, component })
          return () => {}
        },
      },
    }

    const harness = makeHarness()
    let dispose
    try {
      dispose = applyClient(ctx)
      const entry = slots.find((s) => s.spec.name === COMPOSER_LEFT_SLOT && s.spec.id === COMPOSER_BRANCH_PILL_ID)
      assert.ok(entry)

      const alphaCwd = '/workspace/alpha'
      const betaCwd = '/workspace/alpha/.agents/worktrees/wt-beta'
      const propsAlpha = {
        ...entry.spec.inject('sess-alpha'),
        useSession: (sel) => sel({ sessionId: 'sess-alpha', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-alpha': { id: 'sess-alpha', cwd: alphaCwd } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }
      const propsBeta = {
        ...entry.spec.inject('sess-beta'),
        useSession: (sel) => sel({ sessionId: 'sess-beta', blank: false }),
        useSessions: (sel) => sel({ byId: { 'sess-beta': { id: 'sess-beta', cwd: betaCwd } } }),
        useWorkspaces: (sel) => sel({ items: [] }),
      }

      // 1. Load alpha completely -> caches alpha
      harness.render(entry.component, propsAlpha)
      await new Promise((r) => setTimeout(r, 15))
      const alphaTree = harness.render(entry.component, propsAlpha)
      assert.ok(JSON.stringify(alphaTree).includes('main-alpha'))
      assert.ok(JSON.stringify(alphaTree).includes('+2'))

      // 2. Switch to uncached beta -> immediately drops alpha (0 leak), then Stage 1 inspect-fast shows 隔离工作树 + feat/wt-beta BEFORE slow full inspect finishes!
      const betaTransitionTree = harness.render(entry.component, propsBeta)
      assert.equal(betaTransitionTree, null, 'uncached beta MUST NOT render stale alpha snapshot')
      await new Promise((r) => setTimeout(r, 15))
      const betaStage1Tree = harness.render(entry.component, propsBeta)
      const betaStage1Json = JSON.stringify(betaStage1Tree)
      assert.ok(betaStage1Json.includes('隔离工作树'), 'Stage 1 fast inspect must immediately render 隔离工作树 badge')
      assert.ok(betaStage1Json.includes('feat/wt-beta'), 'Stage 1 fast inspect must immediately render branch name')
      assert.equal(betaStage1Json.includes('+5'), false, 'full inspect has not resolved yet')
      assert.equal(betaStage1Json.includes('main-alpha'), false, 'must never leak alpha branch')

      // Resolve Stage 2 full inspect for beta -> +5 appears
      while (pendingFullBeta.length > 0) pendingFullBeta.shift()()
      await new Promise((r) => setTimeout(r, 15))
      const betaStage2Tree = harness.render(entry.component, propsBeta)
      assert.ok(JSON.stringify(betaStage2Tree).includes('+5'), 'Stage 2 full inspect fills dirty count +5')

      // Open beta popover -> verify full worktree path & one-click Copy Path button
      const betaBtn = findNode(betaStage2Tree, (n) => n.props?.['data-gw-composer-pill'] === 'true')
      betaBtn.props.onClick()
      const betaOpenTree = harness.render(entry.component, propsBeta)
      const pathNode = findNode(betaOpenTree, (n) => n.props?.['data-gw-pop-full-path'] === betaCwd)
      assert.ok(pathNode, 'popover header MUST display full effectiveCwd path')
      assert.equal(pathNode.props.title, betaCwd)
      const copyBtn = findNode(betaOpenTree, (n) => n.props?.['data-gw-copy-current-path'] === 'true')
      assert.ok(copyBtn, 'popover header MUST provide Copy Path button')
      copyBtn.props.onClick()
      assert.deepEqual(copiedTexts, [betaCwd])
      const betaAfterCopyTree = harness.render(entry.component, propsBeta)
      assert.ok(JSON.stringify(betaAfterCopyTree).includes('已复制'))

      // 3. Switch BACK to previously cached alpha while background refresh is STILL pending -> 0 ms instant render of alpha (and NEVER beta)!
      const alphaInstantTree = harness.render(entry.component, propsAlpha)
      const alphaInstantJson = JSON.stringify(alphaInstantTree)
      assert.ok(alphaInstantTree !== null, 'switching back to cached alpha MUST render in 0 ms without waiting for network')
      assert.ok(alphaInstantJson.includes('main-alpha'), '0 ms SWR frame must show alpha branch')
      assert.ok(alphaInstantJson.includes('+2'), '0 ms SWR frame must show alpha cached count')
      assert.equal(alphaInstantJson.includes('feat/wt-beta'), false, '0 ms SWR frame must NEVER show beta branch')
      assert.equal(alphaInstantJson.includes('data-gw-composer-popover'), false, 'beta popover must NOT stay open on alpha transition')
      assert.ok(pendingFullAlphaRefresh.length >= 1, 'background full inspect refresh should be in flight')
    } finally {
      harness.unmount()
      if (dispose) dispose()
      globalThis.fetch = origFetch
      if (origNavigator === undefined) {
        delete globalThis.navigator
      } else {
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator })
      }
      delete globalThis.__DSH_TEST_REACT__
    }
  })

  it('prevents slow in-flight inspect() or worktreeRoots queries from overwriting fresher cache after write invalidation or force refresh (Codex cache-gen guard)', async () => {
    const repo = createTempRepo()
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-gw-race-outside-'))
    try {
      // Deterministic pause latch on `git status` and `git worktree list`
      let pauseNextStatus = false
      let releaseSlowStatus = null
      let slowStatusPausedResolve = null
      let slowStatusPaused = new Promise((r) => { slowStatusPausedResolve = r })

      let pauseNextWorktreeList = false
      let releaseSlowWorktreeList = null
      let slowWtPausedResolve = null
      const slowWtPaused = new Promise((r) => { slowWtPausedResolve = r })

      let statusExecCount = 0
      let wtListExecCount = 0
      const svc = createGitWorkbenchService({
        probeGh: async () => false,
        beforeGitExec: async (_cwd, args) => {
          if (args[0] === 'status') {
            statusExecCount += 1
            if (pauseNextStatus) {
              pauseNextStatus = false
              slowStatusPausedResolve()
              await new Promise((resolve) => { releaseSlowStatus = resolve })
            }
          }
          if (args[0] === 'worktree' && args[1] === 'list') {
            wtListExecCount += 1
            if (pauseNextWorktreeList) {
              pauseNextWorktreeList = false
              slowWtPausedResolve()
              await new Promise((resolve) => { releaseSlowWorktreeList = resolve })
            }
          }
        },
      })

      // ── Case A: slow inspect(repo) paused BEFORE write -> write + invalidate + fast inspect -> slow inspect finishes last ──
      // First run status BEFORE pausing? No: pause right inside `status`, wait until paused, THEN write file & stage!
      // Wait: if we pause BEFORE `git status` runs, it would see the new file when released.
      // Instead: pause on `remote get-url` (which runs in parallel with `git status`, so `git status` ALREADY captured clean=true / totalChanged=0!)
      const svcRace = createGitWorkbenchService({
        probeGh: async () => false,
        beforeGitExec: async (_cwd, args) => {
          if (args[0] === 'remote' && pauseNextStatus) {
            pauseNextStatus = false
            // Give parallel `git status` a moment to finish reading the pre-write clean state
            await new Promise((r) => setTimeout(r, 40))
            slowStatusPausedResolve()
            await new Promise((resolve) => { releaseSlowStatus = resolve })
          }
        },
      })

      pauseNextStatus = true
      const slowInspectP = svcRace.inspect(repo)
      await slowStatusPaused

      // Repo is mutated while slowInspectP is still in flight (having already read totalChanged=0)!
      writeFileSync(join(repo, 'race-a.txt'), 'first mutation\n', 'utf8')
      await svcRace.stage(repo, ['race-a.txt']) // calls invalidateInspectCache(cwd, mainRepoRoot)

      // Fresh inspect runs and populates cache with totalChanged=1
      const freshAfterStage = await svcRace.inspect(repo)
      assert.equal(freshAfterStage.totalChanged, 1)
      assert.equal(freshAfterStage.isClean, false)

      // Now let the older slow inspect resolve AFTER stage + fresh inspect!
      releaseSlowStatus()
      const slowResultA = await slowInspectP
      assert.equal(slowResultA.totalChanged, 0, 'slow inspect must genuinely carry stale pre-write snapshot (no fake green)')

      // Subsequent cached inspect MUST still return totalChanged=1 (stale slow inspect did NOT overwrite cache!)
      const cachedAfterRaceA = await svcRace.inspect(repo)
      assert.equal(cachedAfterRaceA.totalChanged, 1, 'stale slow inspect MUST NOT overwrite newer post-write inspectCache')
      assert.equal(cachedAfterRaceA.isClean, false)

      // ── Case B: slow inspect(repo) paused -> faster inspect(repo, { force: true }) finishes first -> slow resolves last ──
      svcRace.invalidateInspectCache()
      slowStatusPaused = new Promise((r) => { slowStatusPausedResolve = r })
      pauseNextStatus = true
      const slowInspectB = svcRace.inspect(repo)
      await slowStatusPaused

      // Add a second untracked file on disk (without calling a service write method!) and trigger force refresh
      writeFileSync(join(repo, 'race-b.txt'), 'second untracked\n', 'utf8')
      const forcedFresh = await svcRace.inspect(repo, { force: true })
      assert.equal(forcedFresh.totalChanged, 2)

      // Release slowInspectB (which captured totalChanged=1)
      releaseSlowStatus()
      const slowResultB = await slowInspectB
      assert.equal(slowResultB.totalChanged, 1, 'slow inspect B must genuinely carry older totalChanged=1 snapshot')

      // Cached inspect MUST still return totalChanged=2!
      const cachedAfterRaceB = await svcRace.inspect(repo)
      assert.equal(cachedAfterRaceB.totalChanged, 2, 'stale slow inspect MUST NOT overwrite newer force:true inspectCache')

      // ── Case C: worktreeCacheGen invalidation prevents slow fallback worktree list from poisoning cache ──
      pauseNextWorktreeList = true
      const slowUntrustedP = svc.assertTrustedCwd(outsideDir, [repo]).catch((err) => err)
      await slowWtPaused
      // Invalidate worktreeRootsCache while slow worktree list is in flight
      svc.invalidateWorktreeRootsCache()
      releaseSlowWorktreeList()
      const errC = await slowUntrustedP
      assert.equal(errC?.code, 'UNTRUSTED_CWD')
      const countBeforeNextFallback = wtListExecCount
      // Next fallback call MUST NOT hit a poisoned stale cache entry from the pre-invalidation query!
      await assert.rejects(() => svc.assertTrustedCwd(outsideDir, [repo]), (e) => e?.code === 'UNTRUSTED_CWD')
      assert.equal(
        wtListExecCount,
        countBeforeNextFallback + 1,
        'invalidated in-flight worktree list MUST NOT populate worktreeRootsCache',
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})

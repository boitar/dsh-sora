/**
 * Core unit test suite for `@dsh-sora/dsh-session-grants` (M4.1 baseline;
 * expanded in M4.4 with full real-upstream integration & RFC §12 matrix).
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  API_CLEAR_PATH,
  API_GRANTS_PATH,
  API_REVOKE_PATH,
  GRANTS_CSRF_HEADER,
  GRANTS_CUSTOM_HEADER,
  SESSION_GRANTS_CHANGED_EVENT,
  SessionGrantEngine,
  apply as applyHost,
  encodeGrantKey,
  isAllowSessionWirePayload,
  isStrictDirectChildPath,
  parseSafeShellCommand,
  parseStrictJsonNoDuplicateKeys,
  parseStrictSessionIdQuery,
  resolveDirectParentScope,
  tokenizeSafeBashCommand,
  tokenizeSafePwshCommand,
} from '../src/index.ts'

function makeMockReq({
  method = 'GET',
  url = '/',
  headers = {},
  body = '',
} = {}) {
  const ee = new EventEmitter()
  const req = Object.assign(ee, {
    method,
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    pause() {},
    destroy() {},
    socket: { destroy() {} },
  })
  if (method === 'POST' && body !== null) {
    queueMicrotask(() => {
      if (body.length > 0) req.emit('data', Buffer.from(body, 'utf8'))
      req.emit('end')
    })
  }
  return req
}

function makeMockRes() {
  let status = 200
  let headers = {}
  let body = ''
  let ended = false
  const res = {
    get status() { return status },
    get headers() { return headers },
    get body() { return body },
    get json() { return body ? JSON.parse(body) : null },
    get writableEnded() { return ended },
    writeHead(s, h = {}) {
      status = s
      headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))
    },
    end(b, cb) {
      if (b !== undefined) body += String(b)
      ended = true
      if (typeof cb === 'function') cb()
    },
  }
  return res
}

describe('@dsh-sora/dsh-session-grants core (M4.1)', () => {
  it('encodes injective grant keys and validates exact wire payload', () => {
    const p1 = {}
    const p2 = {}
    const k1 = encodeGrantKey({
      kind: 'edit',
      source: 'pre-execute',
      toolName: 'write',
      providerIdentity: p1,
      effectiveMode: 'workspace-write',
      requestedMode: 'workspace-write',
      workspaceKey: '/ws',
      cwdKey: '/ws',
      network: false,
      scopeKey: 'edit:/ws/src',
    })
    const k2 = encodeGrantKey({
      kind: 'edit',
      source: 'pre-execute',
      toolName: 'write',
      providerIdentity: p2,
      effectiveMode: 'workspace-write',
      requestedMode: 'workspace-write',
      workspaceKey: '/ws',
      cwdKey: '/ws',
      network: false,
      scopeKey: 'edit:/ws/src',
    })
    assert.notEqual(k1.grantKey, k2.grantKey, 'distinct provider identities must never collide')

    // Source separation
    const kEsc = encodeGrantKey({
      kind: 'edit',
      source: 'sandbox-escalation',
      toolName: 'write',
      providerIdentity: p1,
      effectiveMode: 'workspace-write',
      requestedMode: 'danger-full-access',
      workspaceKey: '/ws',
      cwdKey: '/ws',
      network: false,
      scopeKey: 'edit:/ws/src',
    })
    assert.notEqual(k1.grantKey, kEsc.grantKey)

    // Strict wire payload validation
    assert.equal(isAllowSessionWirePayload({ decision: 'allow_session' }), true)
    assert.equal(isAllowSessionWirePayload(Object.assign(Object.create(null), { decision: 'allow_session' })), true)
    assert.equal(isAllowSessionWirePayload({ decision: 'allow_session', extra: 1 }), false)
    assert.equal(isAllowSessionWirePayload({ decision: 'allowed-once' }), false)
    assert.equal(isAllowSessionWirePayload('allow_session'), false)
    assert.equal(isAllowSessionWirePayload(null), false)
    assert.equal(isAllowSessionWirePayload(['allow_session']), false)
  })

  it('enforces direct-parent directory boundaries and blocks subdirs, src2 prefixes, and symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sg-fs-'))
    try {
      const srcDir = join(root, 'src')
      const subDir = join(srcDir, 'sub')
      const src2Dir = join(root, 'src2')
      const outsideDir = join(root, 'outside')
      await mkdir(subDir, { recursive: true })
      await mkdir(src2Dir, { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      await writeFile(join(srcDir, 'a.txt'), 'a')
      await writeFile(join(outsideDir, 'secret.txt'), 's')
      await symlink(join(outsideDir, 'secret.txt'), join(srcDir, 'link.txt'))
      await symlink(outsideDir, join(srcDir, 'linkdir'))

      const realSrcDir = await realpath(srcDir)
      const realOutsideDir = await realpath(outsideDir)
      const scopeA = await resolveDirectParentScope({
        displayPath: join(srcDir, 'a.txt'),
        targetKey: join(realSrcDir, 'a.txt'),
      })
      assert.ok(scopeA)
      assert.equal(isStrictDirectChildPath(join(scopeA.pinnedDir.parentDir, 'b.txt'), scopeA.pinnedDir.parentDir), true)
      assert.equal(isStrictDirectChildPath(join(scopeA.pinnedDir.parentDir, 'sub', 'c.txt'), scopeA.pinnedDir.parentDir), false)
      assert.equal(isStrictDirectChildPath(join(scopeA.pinnedDir.parentDir + '2', 'a.txt'), scopeA.pinnedDir.parentDir), false)

      // Final symlink target MUST be rejected
      const scopeLink = await resolveDirectParentScope({
        displayPath: join(srcDir, 'link.txt'),
        targetKey: join(realOutsideDir, 'secret.txt'),
      })
      assert.equal(scopeLink, null)

      // Dangling symlink target MUST be rejected
      await symlink(join(outsideDir, 'nonexistent.txt'), join(srcDir, 'dangling.txt'))
      const scopeDangling = await resolveDirectParentScope({
        displayPath: join(srcDir, 'dangling.txt'),
        targetKey: join(realOutsideDir, 'nonexistent.txt'),
      })
      assert.equal(scopeDangling, null)

      // Symlink parent directory MUST be rejected
      const scopeLinkDir = await resolveDirectParentScope({
        displayPath: join(srcDir, 'linkdir', 'x.txt'),
        targetKey: join(srcDir, 'linkdir', 'x.txt'),
      })
      assert.equal(scopeLinkDir, null)

      // Missing parent directory fails closed (cannot pin non-existent dir)
      const scopeMissingParent = await resolveDirectParentScope({
        displayPath: join(root, 'missing-dir', 'file.txt'),
        targetKey: join(root, 'missing-dir', 'file.txt'),
      })
      assert.equal(scopeMissingParent, null)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('parses conservative v1 Bash and PowerShell allowlists and rejects all unsafe forms', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'sg-shell-'))
    try {
      await mkdir(join(repoDir, '.git'), { recursive: true })
      await writeFile(join(repoDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
      await writeFile(join(repoDir, 'readme.txt'), 'hello\n')

      // Allowed conservative v1 commands
      const okBash = [
        'pwd',
        'git --version',
        'go version',
        'node --version',
        'git status --short',
        'git diff --stat',
        'git log --oneline -n 5',
        'ls -la',
        'cat readme.txt',
        'rg -n hello readme.txt',
      ]
      for (const cmd of okBash) {
        const res = await parseSafeShellCommand('bash', cmd, { cwd: repoDir, programHint: '/bin/bash' })
        assert.ok(res, `expected bash allowlist to accept: ${cmd}`)
      }

      const okPwsh = [
        'Get-Location',
        'git --version',
        'go version',
        'node --version',
        'git status',
        'Get-ChildItem -File',
        'Get-Content -LiteralPath readme.txt -TotalCount 10',
      ]
      for (const cmd of okPwsh) {
        const res = await parseSafeShellCommand('pwsh', cmd, { cwd: repoDir, programHint: '/usr/local/bin/pwsh' })
        assert.ok(res, `expected pwsh allowlist to accept: ${cmd}`)
      }

      // Disallowed / injection / compound / code-exec commands
      const badBash = [
        'pwd && id',
        'pwd || id',
        'pwd; id',
        'ls | cat',
        'ls &',
        'ls $(whoami)',
        'ls `whoami`',
        'echo $HOME',
        'cat "foo$BAR"',
        'ls > out.txt',
        'ls\npwd',
        'bash -c pwd',
        'sh -c ls',
        'eval pwd',
        'exec pwd',
        'env ls',
        'sudo ls',
        'xargs ls',
        'find . -exec rm {} +',
        'rg --pre evil foo',
        'git -c core.pager=evil status',
        'git --config-env=core.pager=X status',
        'git diff --no-index /etc/hosts readme.txt',
        'git diff --ext-diff',
        'git diff --output=out.txt',
        'npm test',
        'go test ./...',
        'make',
        'python3 -c "print(1)"',
        'node -e "console.log(1)"',
        'GIT_PAGER=evil git status',
        'cat /etc/hosts',
        'cat ../escape.txt',
      ]
      for (const cmd of badBash) {
        const res = await parseSafeShellCommand('bash', cmd, { cwd: repoDir, programHint: '/bin/bash' })
        assert.equal(res, null, `expected bash parser to reject: ${cmd}`)
      }

      const badPwsh = [
        'Get-Location; whoami',
        'Get-ChildItem | Out-File x',
        'pwsh -Command Get-Location',
        'pwsh -EncodedCommand QQ==',
        'cmd /c dir',
        'Invoke-Expression "Get-Location"',
        'iex "pwd"',
        '. ./script.ps1',
        'Get-Content $env:PATH',
        'Get-Content "`nfoo"',
        'Get-Content /etc/hosts',
      ]
      for (const cmd of badPwsh) {
        const res = await parseSafeShellCommand('pwsh', cmd, { cwd: repoDir, programHint: '/usr/local/bin/pwsh' })
        assert.equal(res, null, `expected pwsh parser to reject: ${cmd}`)
      }

      // Background & network & dangerous env & unsafe .git/config MUST be rejected
      assert.equal(
        await parseSafeShellCommand('bash', 'pwd', { cwd: repoDir, runInBackground: true, programHint: '/bin/bash' }),
        null,
      )
      assert.equal(
        await parseSafeShellCommand('bash', 'pwd', { cwd: repoDir, networkAllowed: true, programHint: '/bin/bash' }),
        null,
      )
      assert.equal(
        await parseSafeShellCommand('bash', 'git status', {
          cwd: repoDir,
          dshEnv: { GIT_EXTERNAL_DIFF: '/tmp/evil' },
          programHint: '/bin/bash',
        }),
        null,
      )

      // Unsafe .git/config with fsmonitor rejects git status
      await writeFile(join(repoDir, '.git', 'config'), '[core]\n\tfsmonitor = /tmp/evil.sh\n')
      assert.equal(
        await parseSafeShellCommand('bash', 'git status', { cwd: repoDir, programHint: '/bin/bash' }),
        null,
      )

      // Tokenizer sanity checks
      assert.equal(tokenizeSafeBashCommand(''), null)
      assert.equal(tokenizeSafeBashCommand('ls "unterminated'), null)
      assert.equal(tokenizeSafePwshCommand('Get-Location # comment'), null)
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })

  it('enforces full HTTP security contract (owner auth, CSRF, CAS, duplicate keys/query, 404/409/413/415/503)', async () => {
    const routes = new Map()
    const emitted = []
    const session1 = { id: 'sess-1', header: { cwd: '/tmp' } }
    const sessionsMap = new Map([['sess-1', session1]])
    let archived = []
    const peer1 = { id: 'peer-1', principal: { kind: 'owner' }, signal: new AbortController().signal }
    let admitImpl = () => ({ peer: peer1 })

    const ctx = {
      webServer: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
      get(name) {
        if (name === 'connection') return { admit: (req) => admitImpl(req) }
        if (name === 'sessions') return { get: (id) => sessionsMap.get(id) }
        if (name === 'workspaceRegistry') return { get archivedSessionIds() { return archived } }
        if (name === 'permissionPresets') return { current: () => 'workspace-write' }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
        if (name === 'approval') return { effectivePolicy: () => 'ask' }
        return undefined
      },
      provide(name, val) {
        this._provided = { name, val }
      },
      on() { return () => {} },
      emit(ev, payload) { emitted.push({ ev, payload }) },
    }

    const dispose = applyHost(ctx)
    assert.equal(ctx._provided.name, 'sessionGrants')
    assert.ok(routes.has(API_GRANTS_PATH))
    assert.ok(routes.has(API_REVOKE_PATH))
    assert.ok(routes.has(API_CLEAR_PATH))

    const listHandler = routes.get(API_GRANTS_PATH).handler
    const revokeHandler = routes.get(API_REVOKE_PATH).handler
    const clearHandler = routes.get(API_CLEAR_PATH).handler

    // Duplicate query rejected with 400
    assert.equal(parseStrictSessionIdQuery('/api/dsh-sora/session-grants?sessionId=a&sessionId=b'), null)
    assert.equal(parseStrictSessionIdQuery('/api/dsh-sora/session-grants?sessionId=a&extra=1'), null)
    assert.throws(() => parseStrictJsonNoDuplicateKeys('{"a":1,"a":2}'))

    // GET happy path returns csrfToken and Cache-Control: no-store
    const r1 = makeMockRes()
    await listHandler(makeMockReq({
      method: 'GET',
      url: `${API_GRANTS_PATH}?sessionId=sess-1`,
      headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
    }), r1)
    assert.equal(r1.status, 200)
    assert.equal(r1.headers['cache-control'], 'no-store')
    assert.equal(r1.json.ok, true)
    assert.equal(r1.json.epoch, 1)
    assert.equal(r1.json.revision, 0)
    assert.ok(typeof r1.json.csrfToken === 'string' && r1.json.csrfToken.length > 10)
    const { instanceId, epoch, revision, csrfToken } = r1.json

    // Empty CLEAR still bumps epoch+1 and revision+1!
    const rClear = makeMockRes()
    await clearHandler(makeMockReq({
      method: 'POST',
      url: API_CLEAR_PATH,
      headers: {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        'content-type': 'application/json',
        [GRANTS_CUSTOM_HEADER]: '1',
        [GRANTS_CSRF_HEADER]: csrfToken,
      },
      body: JSON.stringify({ sessionId: 'sess-1', instanceId, epoch, revision }),
    }), rClear)
    assert.equal(rClear.status, 200)
    assert.equal(rClear.json.epoch, 2)
    assert.equal(rClear.json.revision, 1)
    assert.equal(emitted.at(-1).ev, SESSION_GRANTS_CHANGED_EVENT)

    // Reusing old epoch/revision returns 409 Conflict
    const rConflict = makeMockRes()
    await clearHandler(makeMockReq({
      method: 'POST',
      url: API_CLEAR_PATH,
      headers: {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        'content-type': 'application/json',
        [GRANTS_CUSTOM_HEADER]: '1',
        [GRANTS_CSRF_HEADER]: csrfToken,
      },
      body: JSON.stringify({ sessionId: 'sess-1', instanceId, epoch, revision }),
    }), rConflict)
    assert.equal(rConflict.status, 409)

    // Non-JSON POST -> 415
    const r415 = makeMockRes()
    await clearHandler(makeMockReq({
      method: 'POST',
      url: API_CLEAR_PATH,
      headers: {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        'content-type': 'text/plain',
        [GRANTS_CUSTOM_HEADER]: '1',
        [GRANTS_CSRF_HEADER]: csrfToken,
      },
      body: '{}',
    }), r415)
    assert.equal(r415.status, 415)

    // Payload > 4 KiB -> 413
    const r413 = makeMockRes()
    await clearHandler(makeMockReq({
      method: 'POST',
      url: API_CLEAR_PATH,
      headers: {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        'content-type': 'application/json',
        [GRANTS_CUSTOM_HEADER]: '1',
        [GRANTS_CSRF_HEADER]: csrfToken,
      },
      body: JSON.stringify({ pad: 'x'.repeat(5000) }),
    }), r413)
    assert.equal(r413.status, 413)

    // Wrong method -> 405
    const r405 = makeMockRes()
    await revokeHandler(makeMockReq({ method: 'GET', url: API_REVOKE_PATH }), r405)
    assert.equal(r405.status, 405)

    // Archived session -> 404
    archived = ['sess-1']
    const rArch = makeMockRes()
    await listHandler(makeMockReq({
      method: 'GET',
      url: `${API_GRANTS_PATH}?sessionId=sess-1`,
      headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
    }), rArch)
    assert.equal(rArch.status, 404)
    archived = []

    // Non-owner -> 403
    admitImpl = () => ({ peer: { id: 'guest', principal: { kind: 'guest' } } })
    const r403 = makeMockRes()
    await listHandler(makeMockReq({
      method: 'GET',
      url: `${API_GRANTS_PATH}?sessionId=sess-1`,
      headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
    }), r403)
    assert.equal(r403.status, 403)

    // Throwing admit -> 503
    admitImpl = () => { throw new Error('boom') }
    const r503 = makeMockRes()
    await listHandler(makeMockReq({
      method: 'GET',
      url: `${API_GRANTS_PATH}?sessionId=sess-1`,
      headers: { host: '127.0.0.1:3080', [GRANTS_CUSTOM_HEADER]: '1' },
    }), r503)
    assert.equal(r503.status, 503)

    dispose()
    assert.ok(SessionGrantEngine)
  })
})

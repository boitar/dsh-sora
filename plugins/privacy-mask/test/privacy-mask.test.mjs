import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  apply as applyHostPlugin,
  buildHelperConfigurePayload,
  buildShapedMatcher,
  computeConfigFingerprint,
  createDefaultConfig,
  createLlmStreamInterceptor,
  createPrivacyMaskHttpHandler,
  exportPortableConfig,
  isValidChineseIdCard,
  isValidIban,
  isValidLuhn,
  isValidUscc,
  LocalSecretKeyStore,
  previewText,
  previewTextAsync,
  PRIVACY_MASK_BLOCKED_CODE,
  PRIVACY_MASK_CSRF_HEADER,
  PRIVACY_MASK_CUSTOM_HEADER,
  PrivacyMaskConfigStore,
  PrivacyMaskCsrfStore,
  RedactHelperClient,
  restoreToolCallArgumentsJson,
  scanText,
  SessionVault,
  splitSafeStreamingPrefix,
  validateLinearRegex,
  validateSafeLinearRegex,
  wrapRestoringStream,
} from '../src/index.ts'
import {
  apply as applyClientPlugin,
  AUDIT_TAB_ID,
  COMPOSER_LEFT_SLOT,
  COMPOSER_PILL_ORDER,
  COMPOSER_PILL_SLOT_ID,
  computeAnchoredBox,
  PRIVACY_MASK_CSS,
  PRIVACY_MASK_MESSAGES,
  renderHighlightedTokens,
  RIGHTBAR_TAB_SLOT,
  RIGHTBAR_TAB_TITLE_SLOT,
  SETTINGS_SECTION_ID,
  SETTINGS_SECTION_ORDER,
  t,
} from '../src/client/index.ts'

// Build secret-like test fixtures dynamically so repository hygiene scanners never misflag them.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-')
const FAKE_ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'XyZ9876543210abcdefABCDEF012345'].join('-')
const FAKE_PEM_KEY = [
  '-----' + 'BEGIN RSA PRIVATE KEY' + '-----',
  'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M',
  'K7h9lA2xP9qW8vR5tY6uI1oP3aS4dF7gH8jK9lZ0xC1vB2nM3',
  '-----' + 'END RSA PRIVATE KEY' + '-----',
].join('\n')
const FAKE_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ1c2VyXzEyMyIsImV4cCI6MTk5OTk5OTk5OX0',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.')

function makeTempHome() {
  return mkdtempSync(join(tmpdir(), 'dsh-sora-privacy-mask-test-'))
}

/** Deterministic PRNG for reproducible 1-3 byte chunking tests. */
function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function sliceRandomSmallChunks(str, seed) {
  const rand = makeRng(seed)
  const out = []
  let i = 0
  while (i < str.length) {
    const step = 1 + Math.floor(rand() * 3) // 1..3 UTF-16 units
    out.push(str.slice(i, i + step))
    i += step
  }
  return out
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (const val of Object.values(obj)) {
    deepFreeze(val)
  }
  return obj
}

/** Generate a valid GB 32100 18-char USCC dynamically. */
function buildValidUscc(prefix17) {
  const charset = '0123456789ABCDEFGHJKLMNPQRTUWXY'
  const weights = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28]
  let sum = 0
  for (let i = 0; i < 17; i += 1) {
    sum += charset.indexOf(prefix17[i]) * weights[i]
  }
  const c18 = (31 - (sum % 31)) % 31
  return prefix17 + charset[c18]
}

/** Generate a valid Luhn check digit for a numeric prefix. */
function buildValidLuhn(prefix) {
  let sum = 0
  let doubleNext = true
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    let d = prefix.charCodeAt(i) - 48
    if (doubleNext) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    doubleNext = !doubleNext
  }
  const check = (10 - (sum % 10)) % 10
  return prefix + String(check)
}

/** Generate a valid Chinese 18-digit Resident ID dynamically. */
function buildValidChineseId(prefix17) {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
  const table = '10X98765432'
  let sum = 0
  for (let i = 0; i < 17; i += 1) {
    sum += (prefix17.charCodeAt(i) - 48) * weights[i]
  }
  return prefix17 + table[sum % 11]
}

async function invokeHttp(handler, reqSpec) {
  const req = new EventEmitter()
  req.method = reqSpec.method ?? 'GET'
  req.url = reqSpec.url
  req.headers = {
    host: '127.0.0.1:3080',
    ...(reqSpec.headers ?? {}),
  }
  req.pause = () => {}
  req.destroy = () => {}

  let statusCode = 200
  const headers = {}
  let body = ''
  const res = {
    writableEnded: false,
    writeHead(status, hdrs = {}) {
      statusCode = status
      for (const [k, v] of Object.entries(hdrs)) {
        headers[k.toLowerCase()] = v
      }
    },
    end(chunk = '', cb) {
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      res.writableEnded = true
      if (typeof cb === 'function') cb()
    },
  }

  const p = handler(req, res)
  if (reqSpec.body !== undefined) {
    const raw = typeof reqSpec.body === 'string' ? reqSpec.body : JSON.stringify(reqSpec.body)
    queueMicrotask(() => {
      req.emit('data', Buffer.from(raw, 'utf8'))
      req.emit('end')
    })
  } else if (req.method !== 'GET' && req.method !== 'DELETE') {
    queueMicrotask(() => req.emit('end'))
  }
  await p
  return {
    status: statusCode,
    headers,
    text: body,
    json: body ? JSON.parse(body) : null,
  }
}

describe('@dsh-sora/dsh-privacy-mask: detectors & mathematical validators', () => {
  it('validates Chinese ID_CARD (MOD 11-2 + valid date), BANK_CARD (Luhn), IBAN (MOD-97), and USCC (GB 32100) with zero false positives', () => {
    const validIdNum = buildValidChineseId('11010519900307123')
    const validIdX = buildValidChineseId('11010519900307121')
    const badChecksumId = validIdNum.slice(0, 17) + (validIdNum[17] === '0' ? '1' : '0')
    const badDateId = buildValidChineseId('11010520200230123') // Feb 30 invalid

    assert.equal(isValidChineseIdCard(validIdNum), true)
    assert.equal(isValidChineseIdCard(badChecksumId), false)
    assert.equal(isValidChineseIdCard(badDateId), false)

    // Valid Visa (Luhn), valid UnionPay (Luhn), invalid Luhn, all-zeros, 13-digit Unix timestamp
    const validUnionPay = buildValidLuhn('622202020001234567')
    assert.equal(isValidLuhn('4532015112830366'), true)
    assert.equal(isValidLuhn(validUnionPay), true)
    assert.equal(isValidLuhn('4532015112830367'), false)
    assert.equal(isValidLuhn('0000000000000000'), false)

    // Valid & invalid IBAN
    assert.equal(isValidIban('DE89 3704 0044 0532 0130 00'), true)
    assert.equal(isValidIban('GB82 WEST 1234 5698 7654 32'), true)
    assert.equal(isValidIban('DE89 3704 0044 0532 0130 01'), false)

    // Valid & invalid USCC
    const validUscc = buildValidUscc('91310000MA1FL3XQ3')
    const badUscc = validUscc.slice(0, 17) + (validUscc[17] === '0' ? '1' : '0')
    assert.equal(isValidUscc(validUscc), true)
    assert.equal(isValidUscc(badUscc), false)

    const cfg = {
      ...createDefaultConfig(true),
      maskPersonal: true,
      kinds: { ...createDefaultConfig(true).kinds, USCC: true },
    }
    const sample = [
      `id=${validIdNum} id2=${validIdX} badId=${badChecksumId} badDate=${badDateId}`,
      'card=4532-0151-1283-0366 badCard=4532-0151-1283-0367 zeros=0000000000000000 ts=1735112345678',
      'iban=DE89 3704 0044 0532 0130 00 badIban=DE89 3704 0044 0532 0130 01',
      `uscc=${validUscc} badUscc=${badUscc}`,
    ].join('\n')

    const hits = scanText(sample, cfg)
    const pairs = hits.map((h) => `${h.kind}:${h.raw}`)
    assert.ok(pairs.includes(`ID_CARD:${validIdNum}`))
    assert.ok(pairs.includes(`ID_CARD:${validIdX}`))
    assert.ok(pairs.includes('BANK_CARD:4532-0151-1283-0366'))
    assert.ok(pairs.includes('IBAN:DE89 3704 0044 0532 0130 00'))
    assert.ok(pairs.includes(`USCC:${validUscc}`))

    assert.ok(!pairs.some((p) => p.includes(badChecksumId)))
    assert.ok(!pairs.some((p) => p.includes(badDateId)))
    assert.ok(!pairs.some((p) => p.includes('4532-0151-1283-0367')))
    assert.ok(!pairs.some((p) => p.includes('0000000000000000')))
    assert.ok(!pairs.some((p) => p.includes('1735112345678')))
    assert.ok(!pairs.some((p) => p.includes('0130 01')))
    assert.ok(!pairs.some((p) => p.includes(badUscc)))
  })

  it('strictly separates PRIVATE_IP, public IP, and exempt loopback/RFC doc IPs', () => {
    const base = createDefaultConfig(true)
    const sample = 'priv1=10.12.34.56 priv2=172.16.0.9 priv3=172.31.255.1 priv4=192.168.1.25 pub1=8.8.8.8 pub2=172.32.0.1 loop=127.0.0.1 doc1=192.0.2.1 doc2=198.51.100.5 doc3=203.0.113.9 link=169.254.1.2'

    // PRIVATE_IP only
    const privOnlyCfg = { ...base, maskPersonal: true, kinds: { ...base.kinds, PRIVATE_IP: true, IP: false } }
    const privHits = scanText(sample, privOnlyCfg)
    assert.deepEqual(
      privHits.map((h) => [h.kind, h.raw]),
      [
        ['PRIVATE_IP', '10.12.34.56'],
        ['PRIVATE_IP', '172.16.0.9'],
        ['PRIVATE_IP', '172.31.255.1'],
        ['PRIVATE_IP', '192.168.1.25'],
      ],
    )

    // Public IP only
    const pubOnlyCfg = { ...base, maskPersonal: true, kinds: { ...base.kinds, PRIVATE_IP: false, IP: true } }
    const pubHits = scanText(sample, pubOnlyCfg)
    assert.deepEqual(
      pubHits.map((h) => [h.kind, h.raw]),
      [
        ['IP', '8.8.8.8'],
        ['IP', '172.32.0.1'],
      ],
    )
  })

  it('detects secrets, HOME, BUCKET, USERHOST, anchored PASSPORT/BIRTHDAY/SERIAL while ignoring dummy values & exemptions', () => {
    const base = createDefaultConfig(true)
    const cfg = {
      ...base,
      maskSecrets: true,
      maskPersonal: true,
      kinds: { ...base.kinds, HOME: true, BUCKET: true, USERHOST: true },
    }
    const text = [
      `openai=${FAKE_OPENAI_KEY} anthropic=${FAKE_ANTHROPIC_KEY}`,
      `jwt=${FAKE_JWT}`,
      'Authorization: Bearer liveTokenValue_9988776655443322',
      'db_url=postgres://admin:SuperPass99!@db.service:5432/app',
      'password=RealSecret9876 dummy1=changeme dummy2=<password> dummy3=****',
      'client_secret=cs_live_secret_value_12345',
      'path1=/Users/alice/workspace/app.ts path2=C:\\Users\\bob_dev\\proj\\index.ts',
      'bucket=s3://prod-ledger-archive/2026/q4.parquet',
      'ssh deploy@prod-node-01',
      'email=user@acme-labs.io safe=user@example.com',
      'passport: E12345678 birthday: 1992-08-15 serial: SN-9988776655',
      'plain date 2026-12-25 without anchor should not match',
      FAKE_PEM_KEY,
    ].join('\n')

    const hits = scanText(text, cfg)
    const byKind = (k) => hits.filter((h) => h.kind === k).map((h) => h.raw)

    assert.deepEqual(byKind('PRIVATE_KEY'), [FAKE_PEM_KEY])
    assert.deepEqual(byKind('API_KEY'), [FAKE_OPENAI_KEY, FAKE_ANTHROPIC_KEY])
    assert.ok(byKind('TOKEN').includes(FAKE_JWT))
    assert.ok(byKind('TOKEN').includes('liveTokenValue_9988776655443322'))
    assert.ok(byKind('TOKEN').includes('admin:SuperPass99!'))
    assert.deepEqual(byKind('SECRET'), ['cs_live_secret_value_12345'])
    assert.deepEqual(byKind('PASSWORD'), ['RealSecret9876'])
    assert.deepEqual(byKind('HOME'), ['alice', 'bob_dev'])
    assert.deepEqual(byKind('BUCKET'), ['prod-ledger-archive'])
    assert.deepEqual(byKind('USERHOST'), ['deploy@prod-node-01'])
    assert.deepEqual(byKind('EMAIL'), ['user@acme-labs.io'])
    assert.deepEqual(byKind('PASSPORT'), ['E12345678'])
    assert.deepEqual(byKind('BIRTHDAY'), ['1992-08-15'])
    assert.deepEqual(byKind('SERIAL'), ['SN-9988776655'])

    // Fullwidth CJK punctuation (，。；、！？（）【】) MUST NOT be swallowed into password/secret values
    const cjkPwText = 'DB_PASS=LiveSecret#2026，请原样复述确认。'
    const cjkPwHits = scanText(cjkPwText, cfg)
    assert.deepEqual(
      cjkPwHits.map((h) => [h.kind, h.raw]),
      [['PASSWORD', 'LiveSecret#2026']],
    )
  })

  it('rejects ReDoS & unsafe regexes (including adjacent/overlapping unbounded quantifiers) while allowing safe linear patterns', () => {
    const unsafeCases = [
      '(a+)+$',
      '([a-z]+)*b',
      '(a|aa)+',
      '(a?)+',
      'a++',
      '(?<=secret=)[a-z]+',
      '(?!foo)bar',
      '([a-z]+)\\1',
      'a{1,500}',
      '.*',
      'a*',
      '[unclosed',
      'a'.repeat(260),
      // Consecutive / overlapping unbounded quantifiers (ReDoS bypass regression)
      'a*a*a*a*a*a*a*a*b',
      '\\w+\\w+\\w+!',
      '.*.*z',
      '.*.*.*z',
      'a+b?a+',
      '[a-z]+[a-z0-9]+',
      '\\w+_\\w+',
      '.*-.*',
      'a+-b+-c+-d+',
    ]
    for (const pat of unsafeCases) {
      const check = validateLinearRegex(pat)
      assert.equal(check.ok, false, `Expected unsafe regex to be rejected: ${pat}`)
      assert.equal(validateSafeLinearRegex(pat).ok, false)
    }

    const safeCases = [
      'ACCT-[0-9]{8}',
      'tf_live_[A-Za-z0-9]{16,32}',
      '[A-Z]{2,4}-[0-9]{4,8}',
      'EMP-[0-9]{6}',
      'PROJ_[A-Z0-9]{4,12}',
      'ALPHA|BETA',
      'tok_[a-z0-9_-]{8,32}',
      '[a-z]+-[0-9]+',
      '\\w+-\\w+',
    ]
    for (const pat of safeCases) {
      const check = validateLinearRegex(pat)
      assert.equal(check.ok, true, `Expected safe linear regex to pass: ${pat} (${check.ok ? '' : check.error})`)
    }
  })
})

describe('@dsh-sora/dsh-privacy-mask: vault, zero-plaintext disk & streaming restoration', () => {
  it('derives deterministic per-session HMAC placeholders, isolates sessions, and writes ZERO plaintext to disk', () => {
    const home = makeTempHome()
    try {
      const store = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      const vault = new SessionVault({ dshHome: home })

      // Same value in same session -> deterministic
      const p1 = vault.intern('sess-A', 'API_KEY', FAKE_OPENAI_KEY)
      const p2 = vault.intern('sess-A', 'API_KEY', FAKE_OPENAI_KEY)
      assert.equal(p1, p2)
      assert.match(p1, /^\{\{API_KEY_[0-9a-f]{8}\}\}$/)

      // Same value in different session -> different placeholder
      const pOther = vault.intern('sess-B', 'API_KEY', FAKE_OPENAI_KEY)
      assert.notEqual(p1, pOther)

      // Persist config & audit metadata
      const upd = store.updateCas({ enabled: true, words: ['ProjectPhoenix'] }, 0)
      assert.equal(upd.ok, true)

      vault.recordRequest({
        sessionId: 'sess-A',
        provider: 'openai',
        model: 'gpt-4o',
        purpose: 'chat',
        blocked: false,
        maskedCount: 1,
        warnCount: 0,
        hits: [
          {
            kind: 'API_KEY',
            placeholder: p1,
            headPreview: 'sk-p…89 (44)',
            length: FAKE_OPENAI_KEY.length,
            count: 1,
            by: 'secret',
            action: 'mask',
          },
        ],
        originalPreview: `Bearer ${FAKE_OPENAI_KEY}`,
        maskedPreview: `Bearer ${p1}`,
        rawByPlaceholder: { [p1]: FAKE_OPENAI_KEY },
      })

      // Verify files on disk contain ZERO raw secrets and have 0600 permissions
      const cfgRaw = readFileSync(store.getPath(), 'utf8')
      const auditRaw = readFileSync(vault.getAuditPath(), 'utf8')
      assert.equal(cfgRaw.includes(FAKE_OPENAI_KEY), false)
      assert.equal(auditRaw.includes(FAKE_OPENAI_KEY), false)
      assert.equal(auditRaw.includes('originalPreview'), false)
      assert.equal(auditRaw.includes('rawByPlaceholder'), false)
      assert.equal(auditRaw.includes(p1), true)

      if (process.platform !== 'win32') {
        assert.equal(statSync(store.getPath()).mode & 0o777, 0o600)
        assert.equal(statSync(vault.getAuditPath()).mode & 0o777, 0o600)
      }

      // Simulate restart: new SessionVault cannot reveal old raw values (`inMemory: false`)
      vault.dispose()
      const restartedVault = new SessionVault({ dshHome: home })
      const list = restartedVault.listRecords({ mode: 'req' })
      assert.equal(list.records.length, 1)
      assert.equal(list.records[0].inMemory, false)
      const detail = restartedVault.getRecordDetail(list.records[0].id)
      assert.equal(detail.inMemory, false)
      assert.equal(detail.originalPreview, undefined)
      assert.equal(restartedVault.revealPlaceholder(p1, 'sess-A'), undefined)
      restartedVault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('restores extreme 1-3 byte chunked text, reasoning, tool-call JSON (quotes/backslashes/newlines/PEM/Chinese), and finish failure', async () => {
    const home = makeTempHome()
    try {
      const vault = new SessionVault({ dshHome: home })
      const sid = 'sess-stream-stress'

      const rawTricky = '中文机密"引号\\反斜杠\n换行{大括号{{双括号'
      const rawKey = FAKE_OPENAI_KEY
      const rawPem = FAKE_PEM_KEY

      const phTricky = vault.intern(sid, 'PASSWORD', rawTricky)
      const phKey = vault.intern(sid, 'API_KEY', rawKey)
      const phPem = vault.intern(sid, 'PRIVATE_KEY', rawPem)
      const phUnknown = '{{API_KEY_deadbeef}}'

      const fullReasoning = `Checking ${phKey} and ${phTricky} before tool call.`
      const fullText = `Result: ${phKey} | ${phTricky} | ${phUnknown} | trailing brace {`
      const toolArgsObj = {
        secret: phTricky,
        nested: { key: phKey, pem: phPem },
        list: ['prefix-' + phTricky + '-suffix'],
      }
      const fullToolArgs = JSON.stringify(toolArgsObj)
      const failureMsg = `Upstream rejected token ${phKey}`

      async function* mockModelStream() {
        yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        for (const piece of sliceRandomSmallChunks(fullReasoning, 101)) {
          yield { type: 'reasoning-delta', index: 0, text: piece }
        }
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: fullReasoning } }

        yield { type: 'block-start', index: 1, blockType: 'text' }
        for (const piece of sliceRandomSmallChunks(fullText, 202)) {
          yield { type: 'text-delta', index: 1, text: piece }
        }
        yield { type: 'block-end', index: 1, block: { type: 'text', text: fullText } }

        yield { type: 'block-start', index: 2, blockType: 'tool-call' }
        for (const piece of sliceRandomSmallChunks(fullToolArgs, 303)) {
          yield { type: 'tool-call-delta', index: 2, id: 'call_1', name: 'write_config', argumentsDelta: piece }
        }
        yield {
          type: 'block-end',
          index: 2,
          block: { type: 'tool-call', id: 'call_1', name: 'write_config', arguments: fullToolArgs },
        }

        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'SERVER', message: failureMsg } },
        }
      }

      let finalStats = null
      const outChunks = []
      for await (const chunk of wrapRestoringStream(mockModelStream(), vault, sid, (st) => {
        finalStats = st
      })) {
        outChunks.push(chunk)
      }

      const assembledReasoning = outChunks
        .filter((c) => c.type === 'reasoning-delta')
        .map((c) => c.text)
        .join('')
      const blockEndReasoning = outChunks.find((c) => c.type === 'block-end' && c.index === 0).block.text
      const expectedReasoning = `Checking ${rawKey} and ${rawTricky} before tool call.`
      assert.equal(assembledReasoning, expectedReasoning)
      assert.equal(blockEndReasoning, expectedReasoning)

      const assembledText = outChunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.text)
        .join('')
      const blockEndText = outChunks.find((c) => c.type === 'block-end' && c.index === 1).block.text
      const expectedText = `Result: ${rawKey} | ${rawTricky} | ${phUnknown} | trailing brace {`
      assert.equal(assembledText, expectedText)
      assert.equal(blockEndText, expectedText)

      const assembledToolArgs = outChunks
        .filter((c) => c.type === 'tool-call-delta')
        .map((c) => c.argumentsDelta)
        .join('')
      const blockEndToolArgs = outChunks.find((c) => c.type === 'block-end' && c.index === 2).block.arguments
      const expectedToolObj = {
        secret: rawTricky,
        nested: { key: rawKey, pem: rawPem },
        list: ['prefix-' + rawTricky + '-suffix'],
      }
      assert.deepEqual(JSON.parse(assembledToolArgs), expectedToolObj)
      assert.deepEqual(JSON.parse(blockEndToolArgs), expectedToolObj)

      const finishChunk = outChunks.find((c) => c.type === 'finish')
      assert.equal(finishChunk.reason.failure.message, `Upstream rejected token ${rawKey}`)

      assert.ok(finalStats)
      // 2 (reasoning) + 2 (text) + 4 (tool-call) + 1 (finish) = 9 putBack, 1 unresolved
      assert.equal(finalStats.putBackCount, 9)
      assert.equal(finalStats.unresolvedCount, 1)

      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('@dsh-sora/dsh-privacy-mask: interceptor policy, actions & frozen options', () => {
  it('handles block (zero network), warn, allowList, provider exemption, session override, and deep-frozen GenerateOptions', async () => {
    const home = makeTempHome()
    try {
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      assert.equal(configStore.getConfig().enabled, false)

      const vault = new SessionVault({ dshHome: home })
      const interceptor = createLlmStreamInterceptor({ configStore, vault })

      // 1. Default disabled -> passes through untouched
      let calledNext = 0
      let receivedOverride
      const frozenReq = deepFreeze({
        provider: 'openai',
        model: 'gpt-4o',
        sessionId: 'sess-1',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: `Use key ${FAKE_OPENAI_KEY}` },
              { type: 'image', attachment: { attachmentId: 'sha256:abc', width: 100, height: 100 } },
              { type: 'file', path: '/Users/alice/secret.env', attachment: { attachmentId: 'sha256:def', name: '/Users/alice/secret.env', bytes: 12 } },
            ],
          },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                id: 'tc-1',
                name: 'save_key',
                arguments: JSON.stringify({ api_key: FAKE_OPENAI_KEY }),
              },
            ],
          },
        ],
      })

      const passStream = interceptor(frozenReq, (override) => {
        calledNext += 1
        receivedOverride = override
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
      for await (const _c of passStream) { /* drain */ }
      assert.equal(calledNext, 1)
      assert.equal(receivedOverride, undefined)

      // 2. Session override 'on' overrides global disabled AND unmaskedProviders
      configStore.updateCas({
        enabled: false,
        maskSecrets: true,
        maskPersonal: true,
        kinds: { ...configStore.getConfig().kinds, HOME: true },
        unmaskedProviders: ['openai'],
        actions: { API_KEY: 'warn' },
        allowList: ['alice'],
      }, 0)
      vault.setSessionOverride('sess-1', 'on')

      let sentToUpstream = null
      const maskedStream = interceptor(frozenReq, (override) => {
        sentToUpstream = override
        return (async function* () {
          const ph = override.messages[0].content[0].text.match(/\{\{API_KEY_[0-9a-f]{8}\}\}/)[0]
          yield { type: 'text-delta', index: 0, text: `Got ${ph}` }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: `Got ${ph}` } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
      const chunks = []
      for await (const c of maskedStream) chunks.push(c)

      // Frozen input untouched, override cloned and redacted
      assert.ok(sentToUpstream)
      assert.equal(frozenReq.messages[0].content[0].text, `Use key ${FAKE_OPENAI_KEY}`)
      assert.equal(sentToUpstream.messages[0].content[0].text.includes(FAKE_OPENAI_KEY), false)
      // Image untouched by reference
      assert.equal(sentToUpstream.messages[0].content[1], frozenReq.messages[0].content[1])
      // AllowList exempted 'alice'
      assert.equal(sentToUpstream.messages[0].content[2].path, '/Users/alice/secret.env')
      // Tool call key preserved, value masked
      const sentToolArgs = JSON.parse(sentToUpstream.messages[1].content[0].arguments)
      assert.equal(sentToUpstream.messages[1].content[0].name, 'save_key')
      assert.match(sentToolArgs.api_key, /^\{\{API_KEY_[0-9a-f]{8}\}\}$/)
      // Response restored back to plaintext
      assert.equal(chunks.find((c) => c.type === 'block-end').block.text, `Got ${FAKE_OPENAI_KEY}`)

      // Warn count & putBack count recorded
      const sum = vault.getSummary(7, 'sess-1')
      assert.ok(sum.session.warnCount >= 2)
      assert.equal(sum.session.putBackCount, 1)

      // 3. Provider exemption respected when session override is inherit
      vault.setSessionOverride('sess-1', 'inherit')
      configStore.updateCas({ enabled: true, unmaskedProviders: ['openai'] }, configStore.getConfig().revision)
      let exemptOverride = 'sentinel'
      for await (const _c of interceptor(frozenReq, (override) => {
        exemptOverride = override
        return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
      })) { /* drain */ }
      assert.equal(exemptOverride, undefined)

      // 4. Block action short-circuits with ZERO network calls
      configStore.updateCas({
        enabled: true,
        unmaskedProviders: [],
        actions: { API_KEY: 'block' },
      }, configStore.getConfig().revision)
      let blockedNextCalls = 0
      const blockedChunks = []
      for await (const c of interceptor(frozenReq, () => {
        blockedNextCalls += 1
        return (async function* () {})()
      })) {
        blockedChunks.push(c)
      }
      assert.equal(blockedNextCalls, 0)
      assert.equal(blockedChunks.length, 1)
      assert.equal(blockedChunks[0].type, 'finish')
      assert.equal(blockedChunks[0].reason.kind, 'error')
      assert.equal(blockedChunks[0].reason.failure.code, PRIVACY_MASK_BLOCKED_CODE)

      // 5. Preview is pure in-memory with zero side-effects
      const beforeRecs = vault.listRecords({ mode: 'req' }).records.length
      const prev = previewText(`Key ${FAKE_OPENAI_KEY}`, configStore.getConfig())
      assert.equal(prev.blocked, true)
      assert.equal(prev.blockCount, 1)
      assert.equal(vault.listRecords({ mode: 'req' }).records.length, beforeRecs)

      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('respects defaultEnabled: true before first user save and persists user override afterward', () => {
    const home = makeTempHome()
    try {
      const store1 = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      assert.equal(store1.getConfig().enabled, true)
      assert.equal(store1.isPersisted(), false)

      // User explicitly disables it -> persisted choice overrides defaultEnabled: true on reload
      const res = store1.updateCas({ enabled: false }, 0)
      assert.equal(res.ok, true)

      const store2 = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      assert.equal(store2.getConfig().enabled, false)
      assert.equal(store2.isPersisted(), true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('@dsh-sora/dsh-privacy-mask: Fail-Closed HTTP API & CAS/CSRF contract', () => {
  it('enforces 503/401/403 auth, same-origin, custom header, CSRF timingSafeEqual, CAS 409, and full API round-trip', async () => {
    const home = makeTempHome()
    try {
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      const vault = new SessionVault({ dshHome: home })
      const csrf = new PrivacyMaskCsrfStore()

      const ownerPeer = { id: 'owner-1', principal: { kind: 'owner' } }
      const guestPeer = { id: 'guest-1', principal: { kind: 'guest' } }
      let connImpl = undefined

      const handler = createPrivacyMaskHttpHandler({
        configStore,
        vault,
        csrf,
        getConnection: () => connImpl,
        listProviders: () => [{ id: 'openai', name: 'OpenAI' }, { id: 'local', name: 'Local Ollama' }],
      })

      const baseHeaders = {
        [PRIVACY_MASK_CUSTOM_HEADER]: '1',
        origin: 'http://127.0.0.1:3080',
        'sec-fetch-site': 'same-origin',
      }

      // 1. Missing connection -> 503
      const r503a = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      assert.equal(r503a.status, 503)
      assert.equal(r503a.headers['cache-control'], 'no-store')
      assert.equal(r503a.headers['x-content-type-options'], 'nosniff')

      // 2. Throwing admit -> 503
      connImpl = { admit() { throw new Error('boom') } }
      const r503b = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      assert.equal(r503b.status, 503)

      // 3. Rejection 401 & 403
      connImpl = { admit: () => ({ rejection: 401 }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })).status, 401)
      connImpl = { admit: () => ({ rejection: 403 }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })).status, 403)

      // 4. Non-owner -> 403
      connImpl = { admit: () => ({ peer: guestPeer }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })).status, 403)

      // 5. Valid owner, missing custom header or cross-site -> 403
      connImpl = { admit: () => ({ peer: ownerPeer }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: {} })).status, 403)
      assert.equal(
        (await invokeHttp(handler, {
          url: '/api/dsh-sora/privacy-mask/config',
          headers: { ...baseHeaders, 'sec-fetch-site': 'cross-site' },
        })).status,
        403,
      )

      // 6. GET /config succeeds and mints CSRF token + providers + 8-char fingerprint
      const rCfg = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      assert.equal(rCfg.status, 200)
      assert.equal(rCfg.json.ok, true)
      assert.equal(rCfg.json.fingerprint.length, 8)
      assert.equal(rCfg.json.providers.length, 2)
      const token = rCfg.json.csrfToken
      assert.ok(typeof token === 'string' && token.length > 10)

      // 7. PUT /config without CSRF or forged CSRF -> 403
      const rNoCsrf = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: { expectedRevision: 0, config: { enabled: true } },
      })
      assert.equal(rNoCsrf.status, 403)

      const rBadCsrf = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: { ...baseHeaders, 'content-type': 'application/json', [PRIVACY_MASK_CSRF_HEADER]: 'forged' },
        body: { expectedRevision: 0, config: { enabled: true } },
      })
      assert.equal(rBadCsrf.status, 403)

      const writeHeaders = {
        ...baseHeaders,
        'content-type': 'application/json',
        [PRIVACY_MASK_CSRF_HEADER]: token,
      }

      // 8. PUT /config with ReDoS regex -> 400 atomic reject
      const rRedos = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: 0,
          config: { rules: [{ kind: 'BAD', mode: 'regex', pattern: '(a+)+$' }] },
        },
      })
      assert.equal(rRedos.status, 400)
      assert.equal(configStore.getConfig().revision, 0)

      // 9. PUT /config succeeds, then stale revision -> 409 { current }
      const rPut = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: { expectedRevision: 0, config: { enabled: true, maskPersonal: true } },
      })
      assert.equal(rPut.status, 200)
      assert.equal(rPut.json.config.revision, 1)

      const rConflict = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: { expectedRevision: 0, config: { enabled: false } },
      })
      assert.equal(rConflict.status, 409)
      assert.equal(rConflict.json.current.revision, 1)

      // 10. POST /onboard-dismiss & POST /preview & POST /config/import
      const rDismiss = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/onboard-dismiss',
        headers: writeHeaders,
        body: { version: 'v1' },
      })
      assert.equal(rDismiss.status, 200)
      assert.equal(rDismiss.json.config.onboardDismissedVersion, 'v1')

      const rPrev = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/preview',
        headers: writeHeaders,
        body: { text: `token=${FAKE_OPENAI_KEY}` },
      })
      assert.equal(rPrev.status, 200)
      assert.equal(rPrev.json.preview.maskedCount, 1)

      const portable = exportPortableConfig(configStore.getConfig())
      assert.equal(computeConfigFingerprint(configStore.getConfig()), rDismiss.json.fingerprint)
      const rImport = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/config/import',
        headers: writeHeaders,
        body: { config: { ...portable, words: ['ApolloSecret'] } },
      })
      assert.equal(rImport.status, 200)
      assert.deepEqual(rImport.json.config.words, ['ApolloSecret'])

      // 11. Seed an audit record, query records/detail, reveal raw value, allowlist by placeholder, override session, delete records
      const ph = vault.intern('s-http', 'API_KEY', FAKE_OPENAI_KEY)
      const rec = vault.recordRequest({
        sessionId: 's-http',
        provider: 'openai',
        model: 'gpt-4o',
        blocked: false,
        maskedCount: 1,
        warnCount: 0,
        hits: [{ kind: 'API_KEY', placeholder: ph, headPreview: 'sk-p…89 (44)', length: 44, count: 1, by: 'secret', action: 'mask' }],
        originalPreview: `key ${FAKE_OPENAI_KEY}`,
        maskedPreview: `key ${ph}`,
        rawByPlaceholder: { [ph]: FAKE_OPENAI_KEY },
      })

      const rRecs = await invokeHttp(handler, {
        url: `/api/dsh-sora/privacy-mask/records?mode=req&q=${encodeURIComponent(FAKE_OPENAI_KEY.slice(0, 14))}`,
        headers: baseHeaders,
      })
      assert.equal(rRecs.status, 200)
      assert.equal(rRecs.json.records.length, 1)
      // Raw value NOT returned in list response
      assert.equal(rRecs.text.includes(FAKE_OPENAI_KEY), false)

      const rDet = await invokeHttp(handler, {
        url: `/api/dsh-sora/privacy-mask/record/${encodeURIComponent(rec.id)}`,
        headers: baseHeaders,
      })
      assert.equal(rDet.status, 200)
      assert.equal(rDet.json.record.inMemory, true)

      const rRev = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/reveal',
        headers: writeHeaders,
        body: { placeholder: ph, sessionId: 's-http' },
      })
      assert.equal(rRev.status, 200)
      assert.equal(rRev.json.inMemory, true)
      assert.equal(rRev.json.raw, FAKE_OPENAI_KEY)

      const rAllow = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/allow',
        headers: writeHeaders,
        body: { placeholder: ph, sessionId: 's-http' },
      })
      assert.equal(rAllow.status, 200)
      assert.equal(rAllow.json.added, true)
      // Raw value MUST NOT enter allowList or disk; stored as one-way HMAC hash in allowHashes
      assert.equal(configStore.getConfig().allowList.includes(FAKE_OPENAI_KEY), false)
      assert.equal(configStore.getConfig().allowHashes.length, 1)
      assert.match(configStore.getConfig().allowHashes[0].hash, /^[0-9a-f]{64}$/)
      assert.equal(configStore.getConfig().allowHashes[0].kind, 'API_KEY')
      const diskAfterAllow = readFileSync(configStore.getPath(), 'utf8')
      assert.equal(diskAfterAllow.includes(FAKE_OPENAI_KEY), false)

      // Reloading config after simulated restart still exempts the hashed secret in L0 while masking other secrets
      const reloadedStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      const hitsAfterRestart = scanText(
        `exempt=${FAKE_OPENAI_KEY} other=${FAKE_ANTHROPIC_KEY}`,
        reloadedStore.getConfig(),
        { computeAllowHash: (raw) => reloadedStore.computeAllowHash(raw) },
      )
      assert.deepEqual(
        hitsAfterRestart.map((h) => [h.kind, h.raw]),
        [['API_KEY', FAKE_ANTHROPIC_KEY]],
      )

      const rOv = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/session-override',
        headers: writeHeaders,
        body: { sessionId: 's-http', mode: 'off' },
      })
      assert.equal(rOv.status, 200)
      assert.equal(vault.getSessionOverride('s-http'), 'off')

      const rDel = await invokeHttp(handler, {
        method: 'DELETE',
        url: '/api/dsh-sora/privacy-mask/records',
        headers: { ...baseHeaders, [PRIVACY_MASK_CSRF_HEADER]: token },
      })
      assert.equal(rDel.status, 200)
      assert.equal(rDel.json.clearedRecords, 1)

      csrf.dispose()
      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('host plugin apply() injects only webServer (never connection) and hooks llm/stream', () => {
    const home = makeTempHome()
    try {
      const injectedDeps = []
      const registeredRoutes = []
      const hookedEvents = []
      const mockCtx = {
        inject(deps, cb) {
          injectedDeps.push([...deps])
          cb({
            webServer: {
              register(route) {
                registeredRoutes.push(route)
                return () => {}
              },
            },
          })
        },
        on(ev, fn) {
          hookedEvents.push(ev)
          return () => {}
        },
        provide() { return () => {} },
      }
      const dispose = applyHostPlugin(mockCtx, { dshHome: home, defaultEnabled: false })
      assert.deepEqual(injectedDeps, [['webServer']])
      assert.ok(!injectedDeps.flat().includes('connection'))
      assert.ok(hookedEvents.includes('llm/stream'))
      assert.equal(registeredRoutes.length, 1)
      assert.equal(registeredRoutes[0].kind, 'prefix')
      assert.equal(registeredRoutes[0].path, '/api/dsh-sora/privacy-mask')
      dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('encrypts words and allowList with AES-256-GCM on disk across PUT /config, POST /config/import, legacy migration, and restart', async () => {
    const home = makeTempHome()
    try {
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      const vault = new SessionVault({ dshHome: home })
      const csrf = new PrivacyMaskCsrfStore()
      const ownerPeer = { id: 'owner-enc', principal: { kind: 'owner' } }
      const handler = createPrivacyMaskHttpHandler({
        configStore,
        vault,
        csrf,
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
      })

      const baseHeaders = {
        [PRIVACY_MASK_CUSTOM_HEADER]: '1',
        origin: 'http://127.0.0.1:3080',
        'sec-fetch-site': 'same-origin',
      }
      const cfgRes = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      const writeHeaders = {
        ...baseHeaders,
        'content-type': 'application/json',
        [PRIVACY_MASK_CSRF_HEADER]: cfgRes.json.csrfToken,
      }

      const secretWord1 = 'ProjectAuroraCodename'
      const secretWord2 = 'InternalLedgerSecret'
      const allowVal1 = 'safe-vendor-token.local'
      const allowVal2 = 'demo-non-sensitive-ref'

      // 1. PUT /config saves words + allowList encrypted on disk
      const rPut = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: 0,
          config: { enabled: true, words: [secretWord1], allowList: [allowVal1] },
        },
      })
      assert.equal(rPut.status, 200)
      assert.deepEqual(rPut.json.config.words, [secretWord1])
      assert.deepEqual(rPut.json.config.allowList, [allowVal1])

      const diskAfterPut = readFileSync(configStore.getPath(), 'utf8')
      const diskObjPut = JSON.parse(diskAfterPut)
      assert.equal(diskAfterPut.includes(secretWord1), false)
      assert.equal(diskAfterPut.includes(allowVal1), false)
      assert.equal('words' in diskObjPut, false)
      assert.equal('allowList' in diskObjPut, false)
      assert.equal(diskObjPut.sensitiveEncrypted.alg, 'aes-256-gcm')

      // 2. POST /config/import also writes zero plaintext words / allowList to disk
      const portable = exportPortableConfig(configStore.getConfig())
      const rImp = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/config/import',
        headers: writeHeaders,
        body: {
          config: {
            ...portable,
            words: [secretWord1, secretWord2],
            allowList: [allowVal1, allowVal2],
          },
        },
      })
      assert.equal(rImp.status, 200)

      const diskAfterImport = readFileSync(configStore.getPath(), 'utf8')
      assert.equal(diskAfterImport.includes(secretWord1), false)
      assert.equal(diskAfterImport.includes(secretWord2), false)
      assert.equal(diskAfterImport.includes(allowVal1), false)
      assert.equal(diskAfterImport.includes(allowVal2), false)

      // 3. Simulated restart: new PrivacyMaskConfigStore decrypts words & allowList 100% faithfully
      const restarted = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      assert.deepEqual(restarted.getConfig().words, [secretWord1, secretWord2])
      assert.deepEqual(restarted.getConfig().allowList, [allowVal1, allowVal2])
      const hits = scanText(
        `Discuss ${secretWord2} with ${allowVal1}`,
        restarted.getConfig(),
        { computeAllowHash: (raw) => restarted.computeAllowHash(raw) },
      )
      assert.deepEqual(hits.map((h) => [h.kind, h.raw]), [['CUSTOM_WORD', secretWord2]])

      // 4. Legacy plaintext config on disk auto-migrates to encrypted format on load
      const legacyHome = makeTempHome()
      try {
        const legacyWord = 'LegacyPlaintextSecretWord'
        const legacyAllow = 'legacy-allow-entry'
        const legacyPath = join(legacyHome, 'privacy-mask-config.json')
        writeFileSync(
          legacyPath,
          JSON.stringify({ version: 1, revision: 3, enabled: true, words: [legacyWord], allowList: [legacyAllow] }, null, 2),
          'utf8',
        )
        const migrated = new PrivacyMaskConfigStore({ dshHome: legacyHome })
        assert.deepEqual(migrated.getConfig().words, [legacyWord])
        assert.deepEqual(migrated.getConfig().allowList, [legacyAllow])
        const migratedDisk = readFileSync(legacyPath, 'utf8')
        assert.equal(migratedDisk.includes(legacyWord), false)
        assert.equal(migratedDisk.includes(legacyAllow), false)
        assert.equal(JSON.parse(migratedDisk).sensitiveEncrypted.alg, 'aes-256-gcm')
      } finally {
        rmSync(legacyHome, { recursive: true, force: true })
      }

      // 5. Keychain hook backend stores/reads key without touching host keychain or creating key file
      const hookHome = makeTempHome()
      try {
        const memKeychain = new Map()
        const keyStore = new LocalSecretKeyStore({
          dshHome: hookHome,
          keyBackend: 'auto',
          macKeychainHook: {
            get: (svc, acct) => memKeychain.get(`${svc}:${acct}`) ?? null,
            set: (svc, acct, val) => { memKeychain.set(`${svc}:${acct}`, val); return true },
          },
        })
        assert.equal(keyStore.getActiveBackend(), 'keychain')
        const blob = keyStore.encryptSensitive({ words: ['kc-secret'], allowList: ['kc-allow'] })
        const dec = keyStore.decryptSensitive(blob)
        assert.deepEqual(dec, { words: ['kc-secret'], allowList: ['kc-allow'] })
      } finally {
        rmSync(hookHome, { recursive: true, force: true })
      }

      csrf.dispose()
      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('@dsh-sora/dsh-privacy-mask: client UI, i18n, VDI CSS & slot registration contracts', () => {
  it('maintains 100% zh/en locale parity and strict VDI CSS guardrails (zero backdrop-filter, zero keyframes, zero data-platform)', () => {
    const zhKeys = Object.keys(PRIVACY_MASK_MESSAGES.zh).sort()
    const enKeys = Object.keys(PRIVACY_MASK_MESSAGES.en).sort()
    assert.deepEqual(zhKeys, enKeys)
    for (const k of zhKeys) {
      assert.ok(t('zh', k).length > 0, `empty zh key ${k}`)
      assert.ok(t('en', k).length > 0, `empty en key ${k}`)
    }

    assert.equal(/backdrop-filter/i.test(PRIVACY_MASK_CSS), false)
    assert.equal(/@keyframes/i.test(PRIVACY_MASK_CSS), false)
    assert.equal(/data-platform/i.test(PRIVACY_MASK_CSS), false)
    assert.ok(PRIVACY_MASK_CSS.includes('html[data-motion="off"]'))
    assert.ok(PRIVACY_MASK_CSS.includes('body[data-ds-dark-theme]'))
    assert.ok(PRIVACY_MASK_CSS.includes('-webkit-text-security:disc'))
    assert.ok(PRIVACY_MASK_CSS.includes('max-height:220px;overflow-y:auto'))
    assert.ok(PRIVACY_MASK_CSS.includes('.dsh-pm-glance{z-index:120;'))
    assert.equal(t('zh', 'audit.tabShortTitle'), '脱敏')
    assert.equal(t('en', 'audit.tabShortTitle'), 'Mask')

    // Anchored portal box guards against zero pre-layout rect and centers arrow on shield pill
    assert.equal(computeAnchoredBox({ left: 0, top: 0, width: 0, height: 0 }, { width: 1280, height: 800 }, 296), null)
    const box = computeAnchoredBox({ left: 320, top: 720, width: 72, height: 28 }, { width: 1280, height: 800 }, 296)
    assert.ok(box)
    assert.equal(box.placement, 'top')
    assert.equal(box.left, 320)
    assert.equal(box.bottom, 90) // 800 - 720 + 10
    assert.equal(Math.abs((box.left + box.arrowOffset) - (320 + 36)), 0)
    // Clamps horizontally near right edge without overflowing viewport
    const clamped = computeAnchoredBox({ left: 1180, top: 720, width: 72, height: 28 }, { width: 1280, height: 800 }, 296)
    assert.ok(clamped)
    assert.ok(clamped.left + clamped.width <= 1280 - 12)

    // Auto vertical placement for first-run onboarding bubble:
    // 1) Centered welcome Hero screen (rect.bottom = 520, innerHeight = 900 -> spaceBelow = 380 >= 180) flips DOWN
    const heroOnboard = computeAnchoredBox(
      { left: 380, top: 492, bottom: 520, width: 76, height: 28 },
      { width: 1280, height: 900 },
      296,
      { preferBelow: true, estimatedHeight: 164 },
    )
    assert.ok(heroOnboard)
    assert.equal(heroOnboard.placement, 'bottom')
    assert.equal(heroOnboard.top, 530) // 520 + 10px gap below shield pill
    assert.ok(heroOnboard.top > 520)
    assert.equal(heroOnboard.bottom, undefined)
    assert.equal(Math.abs((heroOnboard.left + heroOnboard.arrowOffset) - (380 + 38)), 0)

    // 2) Bottom-docked conversation composer (rect.bottom = 860, innerHeight = 900 -> spaceBelow = 40 < 180) stays UP
    const chatOnboard = computeAnchoredBox(
      { left: 380, top: 832, bottom: 860, width: 76, height: 28 },
      { width: 1280, height: 900 },
      296,
      { preferBelow: true, estimatedHeight: 164 },
    )
    assert.ok(chatOnboard)
    assert.equal(chatOnboard.placement, 'top')
    assert.equal(chatOnboard.bottom, 78) // 900 - 832 + 10px gap above shield pill
    assert.equal(chatOnboard.top, undefined)
    assert.ok(PRIVACY_MASK_CSS.includes('.dsh-pm-onboard[data-placement="bottom"] .dsh-pm-onboard-arrow'))
  })

  it('registers all 3 frontend surfaces (settings.section 215, conversation.input.left 55, rightbar audit tab)', () => {
    const registeredSlots = []
    const registeredTabs = []
    const slots = {
      inject(_name, factory) { return factory() },
      register(spec, comp) {
        registeredSlots.push({ spec, comp })
        return () => {}
      },
    }
    const clientCtx = {
      slots,
      locale: {
        register() { return () => {} },
        getSnapshot: () => ({ active: 'zh' }),
      },
      sidebarRightTabs: {
        get: () => undefined,
        register(spec) {
          registeredTabs.push(spec)
          return () => {}
        },
      },
      sidebarRight: {
        openTab() {},
      },
    }

    const dispose = applyClientPlugin(clientCtx)
    const section = registeredSlots.find((s) => s.spec.name === 'settings.section')
    const sectionIcon = registeredSlots.find((s) => s.spec.name === 'settings.section.icon')
    const composerPill = registeredSlots.find((s) => s.spec.name === COMPOSER_LEFT_SLOT)
    const rightBody = registeredSlots.find((s) => s.spec.name === RIGHTBAR_TAB_SLOT)
    const rightTitle = registeredSlots.find((s) => s.spec.name === RIGHTBAR_TAB_TITLE_SLOT)

    assert.ok(section && section.spec.id === SETTINGS_SECTION_ID && section.spec.order === SETTINGS_SECTION_ORDER)
    assert.ok(sectionIcon && sectionIcon.spec.id === SETTINGS_SECTION_ID)
    assert.ok(composerPill && composerPill.spec.id === COMPOSER_PILL_SLOT_ID && composerPill.spec.order === COMPOSER_PILL_ORDER)
    assert.ok(rightBody && rightBody.spec.key === AUDIT_TAB_ID)
    assert.ok(rightTitle && rightTitle.spec.key === AUDIT_TAB_ID)
    assert.equal(registeredTabs.length, 1)
    assert.equal(registeredTabs[0].id, AUDIT_TAB_ID)
    dispose()

    // Cordis Proxy regression: reading uninjected properties directly throws; apply() must never fail
    const throwingProxyCtx = new Proxy(
      {
        slots,
        locale: { register() { return () => {} }, getSnapshot: () => ({ active: 'zh' }) },
        get: () => undefined,
        reflect: { get: () => undefined },
        inject(_deps, cb) {
          cb({ slots, get: () => undefined, reflect: { get: () => undefined } })
        },
      },
      {
        get(target, prop, receiver) {
          if (prop === 'sidebarRight' || prop === 'sidebarRightTabs' || prop === 'remote') {
            throw new Error(`cannot get property "${String(prop)}" without inject`)
          }
          return Reflect.get(target, prop, receiver)
        },
      },
    )
    const disposeProxy = applyClientPlugin(throwingProxyCtx)
    disposeProxy()
  })

  it('highlights both brace placeholders and keepKeyForm shaped placeholders in UI token renderer', () => {
    const shaped = ['sk', 'proj', 'ZzYyXxWwVvUuTtSsRrQqPpOo998877665544'].join('-')
    const brace = '{{PRIVATE_IP_abcd2345}}'
    const text = `key=${shaped} host=${brace} tail`
    const nodes = renderHighlightedTokens(
      text,
      { [shaped]: 'warn', [brace]: 'mask' },
      (kind, content, action) => ({ kind, content, action }),
    )
    assert.deepEqual(nodes, [
      { kind: 'text', content: 'key=', action: undefined },
      { kind: 'token', content: shaped, action: 'warn' },
      { kind: 'text', content: ' host=', action: undefined },
      { kind: 'token', content: brace, action: 'mask' },
      { kind: 'text', content: ' tail', action: undefined },
    ])
  })
})

/** Build a minimal uncompressed (stored) ZIP archive buffer with arbitrary entry names (for Zip Slip tests). */
function buildStoredZipBuffer(entries) {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  const localParts = []
  const centralParts = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const crc = crc32(dataBuf)

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6)
    lh.writeUInt16LE(0, 8)
    lh.writeUInt16LE(0, 10)
    lh.writeUInt16LE(0, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(dataBuf.length, 18)
    lh.writeUInt32LE(dataBuf.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    localParts.push(lh, nameBuf, dataBuf)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(0, 10)
    ch.writeUInt16LE(0, 12)
    ch.writeUInt16LE(0, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(dataBuf.length, 20)
    ch.writeUInt32LE(dataBuf.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt16LE(0, 30)
    ch.writeUInt16LE(0, 32)
    ch.writeUInt16LE(0, 34)
    ch.writeUInt16LE(0, 36)
    ch.writeUInt32LE(0, 38)
    ch.writeUInt32LE(offset, 42)
    centralParts.push(ch, nameBuf)

    offset += lh.length + nameBuf.length + dataBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

describe('@dsh-sora/dsh-privacy-mask: Step 2 shaped restorer, /model/* fail-closed HTTP, and live Go helper E2E', () => {
  it('restores keepKeyForm shaped placeholders across 1-2 byte chunks and ToolCall JSON AST with zero latency on normal text', async () => {
    const home = makeTempHome()
    try {
      const vault = new SessionVault({ dshHome: home })
      const shapedKey = ['sk', 'proj', 'ZzYyXxWwVvUuTtSsRrQqPpOo998877665544'].join('-')
      const bracePh = '{{PRIVATE_IP_ab23cd45}}'
      const rawIp = '10.88.12.34'
      vault.registerPlaceholders('s-shape', {
        [shapedKey]: FAKE_OPENAI_KEY,
        [bracePh]: rawIp,
      })

      const { list } = vault.getShapedPlaceholders('s-shape')
      const matcher = buildShapedMatcher(list)
      assert.ok(matcher)

      // Zero extra latency for normal text without any active placeholder prefix
      const normalSplit = splitSafeStreamingPrefix('Hello world, normal streaming tokens!', matcher)
      assert.equal(normalSplit.safePrefix, 'Hello world, normal streaming tokens!')
      assert.equal(normalSplit.pendingTail, '')

      // Holds minimal prefix when trailing bytes could complete the shaped key
      const partialSplit = splitSafeStreamingPrefix('use key sk-pro', matcher)
      assert.equal(partialSplit.safePrefix, 'use key ')
      assert.equal(partialSplit.pendingTail, 'sk-pro')

      // ToolCall JSON AST restores ONLY string leaf values, never object keys
      const rawToolJson = JSON.stringify({ [shapedKey]: `Bearer ${shapedKey}`, host: bracePh })
      const astRes = restoreToolCallArgumentsJson(rawToolJson, (ph) => vault.lookup('s-shape', ph), { matcher })
      const parsedAst = JSON.parse(astRes.arguments)
      assert.equal(Object.keys(parsedAst)[0], shapedKey)
      assert.equal(parsedAst[shapedKey], `Bearer ${FAKE_OPENAI_KEY}`)
      assert.equal(parsedAst.host, rawIp)
      assert.equal(astRes.putBackCount, 2)

      // Extreme 2-byte chunked SSE stream restores shaped key + brace tag cleanly
      const fullText = `Export ${shapedKey} on ${bracePh} done.`
      const chunks = []
      for (let i = 0; i < fullText.length; i += 2) {
        chunks.push({ type: 'text-delta', index: 0, text: fullText.slice(i, i + 2) })
      }
      chunks.push({ type: 'block-end', index: 0, block: { type: 'text', text: fullText } })
      chunks.push({
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'tc1', name: 'curl', arguments: JSON.stringify({ token: shapedKey, ip: bracePh }) },
      })
      chunks.push({ type: 'finish', reason: { kind: 'stop' } })

      async function* gen() {
        for (const c of chunks) yield c
      }
      let stats = null
      let deltaAcc = ''
      let endText = ''
      let endToolArgs = ''
      for await (const out of wrapRestoringStream(gen(), vault, 's-shape', (s) => { stats = s })) {
        if (out.type === 'text-delta') deltaAcc += out.text
        if (out.type === 'block-end' && out.block?.type === 'text') endText = out.block.text
        if (out.type === 'block-end' && out.block?.type === 'tool-call') endToolArgs = out.block.arguments
      }
      assert.equal(deltaAcc, `Export ${FAKE_OPENAI_KEY} on ${rawIp} done.`)
      assert.equal(endText, `Export ${FAKE_OPENAI_KEY} on ${rawIp} done.`)
      assert.deepEqual(JSON.parse(endToolArgs), { token: FAKE_OPENAI_KEY, ip: rawIp })
      assert.equal(stats.putBackCount, 4)
      assert.equal(stats.unresolvedCount, 0)

      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('enforces Fail-Closed auth, CSRF, URL scheme, and score/timeout bounds on /model/* and localModel config', async () => {
    const home = makeTempHome()
    try {
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: false })
      const vault = new SessionVault({ dshHome: home })
      const csrf = new PrivacyMaskCsrfStore()
      const ownerPeer = { id: 'owner-m', principal: { kind: 'owner' } }
      const guestPeer = { id: 'guest-m', principal: { kind: 'guest' } }
      let activeConn = undefined

      const handler = createPrivacyMaskHttpHandler({
        configStore,
        vault,
        csrf,
        getConnection: () => activeConn,
      })

      const baseHeaders = {
        [PRIVACY_MASK_CUSTOM_HEADER]: '1',
        origin: 'http://127.0.0.1:3080',
        'sec-fetch-site': 'same-origin',
      }

      // 1. Missing connection -> 503
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/model/status', headers: baseHeaders })).status, 503)

      // 2. Non-owner -> 403
      activeConn = { admit: () => ({ peer: guestPeer }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/model/status', headers: baseHeaders })).status, 403)

      // 3. Owner without custom header -> 403
      activeConn = { admit: () => ({ peer: ownerPeer }) }
      assert.equal((await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/model/status', headers: {} })).status, 403)

      // 4. Owner gets CSRF token via GET /config
      const cfgRes = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      assert.equal(cfgRes.status, 200)
      assert.equal(cfgRes.json.helperAvailable, false)
      const token = cfgRes.json.csrfToken
      const writeHeaders = { ...baseHeaders, 'content-type': 'application/json', [PRIVACY_MASK_CSRF_HEADER]: token }

      // 5. POST /model/* without CSRF -> 403
      for (const ep of ['/model/download', '/model/cancel', '/model/import', '/model/delete']) {
        const r = await invokeHttp(handler, {
          method: 'POST',
          url: `/api/dsh-sora/privacy-mask${ep}`,
          headers: { ...baseHeaders, 'content-type': 'application/json' },
          body: {},
        })
        assert.equal(r.status, 403, `expected 403 without CSRF on ${ep}`)
      }

      // 6. Without helperClient configured -> 503 HELPER_UNAVAILABLE on all /model/* endpoints
      const rNoHelper = await invokeHttp(handler, {
        url: '/api/dsh-sora/privacy-mask/model/status',
        headers: baseHeaders,
      })
      assert.equal(rNoHelper.status, 503)
      assert.equal(rNoHelper.json.code, 'HELPER_UNAVAILABLE')

      // 7. PUT /config rejects unsafe URL schemes (file://, javascript:, ftp://) and out-of-range score/timeout
      for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/model.zip', 'not-a-url']) {
        const rBad = await invokeHttp(handler, {
          method: 'PUT',
          url: '/api/dsh-sora/privacy-mask/config',
          headers: writeHeaders,
          body: {
            expectedRevision: 0,
            config: { localModel: { sourceMode: 'custom_url', customBaseUrl: badUrl } },
          },
        })
        assert.equal(rBad.status, 400, `expected 400 for bad URL ${badUrl}`)
      }

      const rBadScore = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: { expectedRevision: 0, config: { localModel: { minScore: 0.2 } } },
      })
      assert.equal(rBadScore.status, 400)

      const rBadTimeout = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: { expectedRevision: 0, config: { localModel: { timeoutMs: 99_000 } } },
      })
      assert.equal(rBadTimeout.status, 400)

      // 8. Valid keepKeyForm + localModel saves cleanly
      const rValid = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: 0,
          config: {
            keepKeyForm: true,
            localModel: {
              enabled: false,
              sourceMode: 'custom_url',
              customBaseUrl: 'https://hf-mirror.com/QuantumNous/astrlink-guard/resolve/main/int8',
              minScore: 0.85,
              timeoutMs: 3000,
            },
          },
        },
      })
      assert.equal(rValid.status, 200)
      assert.equal(rValid.json.config.keepKeyForm, true)
      assert.equal(rValid.json.config.localModel.minScore, 0.85)
      assert.equal(rValid.json.config.localModel.timeoutMs, 3000)

      csrf.dispose()
      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('runs real Go --internal-redact-helper end-to-end (PRIVATE_IP, known, keepKeyForm streaming + ToolCall AST, allowHashes, mock HTTP download/cancel/tamper, dir/zip import & delete)', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const home = makeTempHome()
    const binName = process.platform === 'win32' ? 'dsh-sora-redact-e2e.exe' : 'dsh-sora-redact-e2e'
    const tmpBin = join(home, binName)
    const modelDir = join(home, 'models', 'astrlink-guard')

    // Build real CGO_ENABLED=0 Go binary to temp dir (cleaned up in finally)
    execFileSync('go', ['build', '-o', tmpBin, './cmd/dsh-sora'], {
      cwd: repoRoot,
      env: { ...process.env, CGO_ENABLED: '0' },
      stdio: 'pipe',
    })

    // Local Mock HTTP server for download cancel & tampered-payload rejection tests
    let slowStreamRes = null
    const mockServer = createServer((req, res) => {
      if (req.url?.startsWith('/slow/')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.write(Buffer.alloc(1024, 0x41))
        slowStreamRes = res
        return
      }
      if (req.url?.startsWith('/tampered/')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.from('corrupted-model-bytes'))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise((res) => mockServer.listen(0, '127.0.0.1', res))
    const mockPort = mockServer.address().port
    const mockBase = `http://127.0.0.1:${mockPort}`

    const prevAllowLoopback = process.env.DSH_SORA_REDACT_HELPER_TEST_ALLOW_LOOPBACK
    process.env.DSH_SORA_REDACT_HELPER_TEST_ALLOW_LOOPBACK = '1'
    const helperClient = new RedactHelperClient({
      helperBin: tmpBin,
      defaultModelDir: modelDir,
    })

    try {
      // 1. Ping live Go helper
      const pong = await helperClient.ping()
      assert.equal(pong.pong, true)
      assert.equal(pong.version, '1.0.0')

      // 2. Wire configStore, vault, HTTP handler & llm/stream interceptor with real Go helper
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      const vault = new SessionVault({ dshHome: home })
      const csrf = new PrivacyMaskCsrfStore()
      const ownerPeer = { id: 'owner-e2e', principal: { kind: 'owner' } }
      const syncToHelper = () => {
        helperClient.setDesiredConfig(
          buildHelperConfigurePayload(
            configStore.getConfig(),
            configStore.getAllowHmacKeyHex(),
            configStore.getResolvedModelDir(),
          ),
        )
      }
      const handler = createPrivacyMaskHttpHandler({
        configStore,
        vault,
        csrf,
        helperClient,
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
        onConfigSynced: () => { syncToHelper(); void helperClient.syncConfig().catch(() => {}) },
      })

      const baseHeaders = {
        [PRIVACY_MASK_CUSTOM_HEADER]: '1',
        origin: 'http://127.0.0.1:3080',
        'sec-fetch-site': 'same-origin',
      }
      const cfgRes = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      assert.equal(cfgRes.status, 200)
      assert.equal(cfgRes.json.helperAvailable, true)
      const writeHeaders = {
        ...baseHeaders,
        'content-type': 'application/json',
        [PRIVACY_MASK_CSRF_HEADER]: cfgRes.json.csrfToken,
      }

      // Enable keepKeyForm + maskPersonal + PRIVATE_IP
      const upd = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: 0,
          config: {
            enabled: true,
            maskSecrets: true,
            maskPersonal: true,
            keepKeyForm: true,
            kinds: { ...configStore.getConfig().kinds, PRIVATE_IP: true },
          },
        },
      })
      assert.equal(upd.status, 200)
      syncToHelper()
      await helperClient.syncConfig()

      // 3. E2E llm/stream: Turn 1 masks PRIVATE_IP + keepKeyForm key; SSE chunked + ToolCall AST restores 100%
      const interceptor = createLlmStreamInterceptor({ configStore, vault, helperClient })
      const privateIp = '10.66.77.88'
      let capturedTurn1 = null
      const stream1 = interceptor(
        {
          provider: 'openai',
          model: 'gpt-4o',
          sessionId: 'sess-e2e-1',
          messages: [
            { role: 'user', content: [{ type: 'text', text: `Connect ${privateIp} with key=${FAKE_OPENAI_KEY}` }] },
          ],
        },
        (override) => {
          capturedTurn1 = override
          const maskedLine = override.messages[0].content[0].text
          // Extract masked shaped key and masked IP placeholder from model-visible prompt
          const mKey = /sk-proj-[A-Za-z0-9_-]+/.exec(maskedLine)?.[0]
          const mIp = /\{\{PRIVATE_IP_[0-9a-z]{8}\}\}/.exec(maskedLine)?.[0]
          assert.ok(mKey && mKey !== FAKE_OPENAI_KEY, `expected keepKeyForm shaped key, got: ${maskedLine}`)
          assert.ok(mIp, `expected PRIVATE_IP placeholder, got: ${maskedLine}`)

          const replyText = `Using ${mKey} against ${mIp}.`
          const toolArgs = JSON.stringify({ apiKey: mKey, host: mIp })
          return (async function* () {
            for (let i = 0; i < replyText.length; i += 2) {
              yield { type: 'text-delta', index: 0, text: replyText.slice(i, i + 2) }
            }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
            yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'tc-e2e', name: 'deploy', arguments: toolArgs } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      )

      let restoredText = ''
      let restoredTool = null
      for await (const chunk of stream1) {
        if (chunk.type === 'text-delta') restoredText += chunk.text
        if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
          restoredTool = JSON.parse(chunk.block.arguments)
        }
      }
      assert.ok(capturedTurn1)
      assert.equal(capturedTurn1.messages[0].content[0].text.includes(FAKE_OPENAI_KEY), false)
      assert.equal(capturedTurn1.messages[0].content[0].text.includes(privateIp), false)
      assert.equal(restoredText, `Using ${FAKE_OPENAI_KEY} against ${privateIp}.`)
      assert.deepEqual(restoredTool, { apiKey: FAKE_OPENAI_KEY, host: privateIp })

      // 4. Turn 2 tests Go `known` session memory: raw secret re-caught even without prefix/label
      const customSecret = 'Zx9Qp4Lm7Vn2Kr8Ws1Ty'
      const scanSeed = await helperClient.scanMask({
        sessionId: 'sess-e2e-known',
        items: [{ id: '0', text: `DB_PASSWORD=${customSecret}` }],
      })
      assert.equal(scanSeed.items[0].text.includes(customSecret), false)
      const scanKnown = await helperClient.scanMask({
        sessionId: 'sess-e2e-known',
        items: [{ id: '0', text: `echo ${customSecret} again` }],
      })
      assert.equal(scanKnown.items[0].text.includes(customSecret), false)
      assert.ok(scanKnown.hits.some((h) => h.by === 'known'), `expected by="known", got ${JSON.stringify(scanKnown.hits)}`)

      // 5. POST /allow stores one-way allowHash and syncs hmacKeyHex + allowHashes to Go helper
      const maskedText1 = capturedTurn1.messages[0].content[0].text
      const ipPlaceholder = /\{\{PRIVATE_IP_[0-9a-z]{8}\}\}/.exec(maskedText1)[0]
      const rAllow = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/allow',
        headers: writeHeaders,
        body: { placeholder: ipPlaceholder, sessionId: 'sess-e2e-1' },
      })
      assert.equal(rAllow.status, 200)
      assert.equal(rAllow.json.added, true)
      syncToHelper()
      await helperClient.syncConfig()

      const scanAfterAllow = await helperClient.scanMask({
        sessionId: 'sess-e2e-allow-check',
        items: [{ id: '0', text: `Allow ${privateIp} but mask 10.66.77.99` }],
      })
      assert.equal(scanAfterAllow.items[0].text.includes(privateIp), true, 'allowHash must exempt 10.66.77.88 in Go helper')
      assert.equal(scanAfterAllow.items[0].text.includes('10.66.77.99'), false, 'non-exempt private IP must still mask')

      // 5b. Go helper CJK fullwidth punctuation boundary: MUST NOT swallow ，请原样复述确认。
      const cjkScan = await helperClient.scanMask({
        sessionId: 'sess-e2e-cjk-punct',
        items: [{ id: '0', text: 'DB_PASS=LiveSecret#2026，请原样复述确认。' }],
      })
      assert.equal(cjkScan.items[0].text.includes('LiveSecret#2026'), false)
      assert.ok(cjkScan.items[0].text.endsWith('，请原样复述确认。'), `CJK suffix must remain intact, got: ${cjkScan.items[0].text}`)
      assert.ok(Object.values(cjkScan.phToRaw).includes('LiveSecret#2026'))

      // 6. Preview via Go helper reflects keepKeyForm
      const prev = await previewTextAsync(`token=${FAKE_OPENAI_KEY}`, configStore.getConfig(), {
        configStore,
        helperClient,
      })
      assert.equal(prev.masked.includes(FAKE_OPENAI_KEY), false)
      assert.ok(/sk-proj-[A-Za-z0-9_-]+/.test(prev.masked), `preview should keep key form: ${prev.masked}`)

      // 7. Model lifecycle via HTTP API: status -> mock HTTP download cancel -> tampered reject -> dir/zip import reject -> whitelist delete
      const rSt0 = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/model/status', headers: baseHeaders })
      assert.equal(rSt0.status, 200)
      assert.equal(rSt0.json.status.installed, false)
      assert.equal(rSt0.json.status.verified, false)

      // 7a. Reject non-http(s) URL in POST /model/download
      const rBadProto = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/download',
        headers: writeHeaders,
        body: { sourceMode: 'custom_url', customBaseUrl: 'file:///tmp/evil' },
      })
      assert.equal(rBadProto.status, 400)

      // 7b. Start slow mock download, then cancel immediately and verify .part cleanup
      const rStartSlow = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/download',
        headers: writeHeaders,
        body: { sourceMode: 'custom_url', customBaseUrl: `${mockBase}/slow`, async: true },
      })
      assert.equal(rStartSlow.status, 200)
      assert.equal(rStartSlow.json.started, true)
      await new Promise((r) => setTimeout(r, 120))
      const rCancel = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/cancel',
        headers: writeHeaders,
        body: {},
      })
      assert.equal(rCancel.status, 200)
      if (slowStreamRes) {
        try { slowStreamRes.destroy() } catch { /* ignore */ }
      }
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(existsSync(join(modelDir, '.model_int8.onnx.part')), false)

      // 7c. Tampered mock HTTP download rejected by SHA-256 verification
      const rTamper = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/download',
        headers: writeHeaders,
        body: { sourceMode: 'custom_url', customBaseUrl: `${mockBase}/tampered`, async: false },
      })
      assert.equal(rTamper.status, 422)
      assert.equal(existsSync(join(modelDir, 'model_int8.onnx')), false)

      // 7d. Offline directory import with tampered files rejected
      const badImportDir = join(home, 'bad-import-dir')
      mkdirSync(badImportDir, { recursive: true })
      writeFileSync(join(badImportDir, 'model_int8.onnx'), 'bad1')
      writeFileSync(join(badImportDir, 'model_int8.onnx_data'), 'bad2')
      writeFileSync(join(badImportDir, 'tokenizer.json'), 'bad3')
      const rBadDirImp = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/import',
        headers: writeHeaders,
        body: { sourcePath: badImportDir },
      })
      assert.equal(rBadDirImp.status, 422)

      // 7e. Offline .zip import with Zip Slip traversal rejected
      const evilZipPath = join(home, 'evil.zip')
      writeFileSync(
        evilZipPath,
        buildStoredZipBuffer([
          { name: '../escape.txt', data: 'pwned' },
          { name: 'model_int8.onnx', data: 'bad' },
        ]),
      )
      const rZipSlip = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/import',
        headers: writeHeaders,
        body: { sourcePath: evilZipPath },
      })
      assert.equal(rZipSlip.status, 422)
      assert.equal(existsSync(join(home, 'models', 'escape.txt')), false)

      // 7f. Regression [B5]: model/delete MUST refuse to delete unrecognized foreign tokenizer.json
      mkdirSync(modelDir, { recursive: true })
      writeFileSync(join(modelDir, 'tokenizer.json'), '{"foreign":"other-model"}')
      writeFileSync(join(modelDir, 'keep-me.txt'), 'user-file')
      const rDelForeign = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/model/delete',
        headers: writeHeaders,
        body: {},
      })
      assert.equal(rDelForeign.status, 400)
      assert.equal(readFileSync(join(modelDir, 'tokenizer.json'), 'utf8'), '{"foreign":"other-model"}')
      assert.equal(readFileSync(join(modelDir, 'keep-me.txt'), 'utf8'), 'user-file')
      rmSync(join(modelDir, 'tokenizer.json'), { force: true })

      // 7g. Regression [B1/B2/B3]: live Go helper enforces warn=still-masked, CUSTOM_WORD=block, and 1-2 byte short custom words
      const rB123Cfg = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: configStore.getConfig().revision,
          config: {
            words: ['XY', 'Z'],
            wordsAnyCase: false,
            wordsWhole: true,
            actions: { API_KEY: 'warn', CUSTOM_WORD: 'block' },
          },
        },
      })
      assert.equal(rB123Cfg.status, 200)
      syncToHelper()
      await helperClient.syncConfig()

      // B1: warn action still masks secret (zero raw leak) and restores cleanly
      const warnScan = await helperClient.scanMask({
        sessionId: 'sess-e2e-warn',
        items: [{ id: '0', text: `warnKey=${FAKE_ANTHROPIC_KEY}` }],
      })
      assert.equal(warnScan.items[0].text.includes(FAKE_ANTHROPIC_KEY), false, 'warn must still mask raw secret')
      assert.equal(warnScan.hits.length, 1)
      assert.equal(warnScan.hits[0].action, 'warn')
      assert.ok(Object.values(warnScan.phToRaw).includes(FAKE_ANTHROPIC_KEY))

      // B2 & B3: short custom words "XY" and "Z" sent alone MUST trigger CUSTOM_WORD block (zero network)
      for (const sw of ['XY', 'Z']) {
        let upstreamHit = false
        const blockedStream = interceptor(
          {
            provider: 'openai',
            model: 'gpt-4o',
            sessionId: 'sess-e2e-cw-block',
            messages: [{ role: 'user', content: [{ type: 'text', text: sw }] }],
          },
          () => {
            upstreamHit = true
            return (async function* () {})()
          },
        )
        const chunks = []
        for await (const c of blockedStream) chunks.push(c)
        assert.equal(upstreamHit, false, `CUSTOM_WORD block for "${sw}" must short-circuit with zero network`)
        assert.equal(chunks[0]?.reason?.failure?.code, PRIVACY_MASK_BLOCKED_CODE)
        assert.ok(chunks[0]?.reason?.failure?.message.includes('CUSTOM_WORD'))
      }

      // Restore clean actions for remaining E2E assertions
      const rResetAct = await invokeHttp(handler, {
        method: 'PUT',
        url: '/api/dsh-sora/privacy-mask/config',
        headers: writeHeaders,
        body: {
          expectedRevision: configStore.getConfig().revision,
          config: { words: [], actions: {} },
        },
      })
      assert.equal(rResetAct.status, 200)
      syncToHelper()
      await helperClient.syncConfig()

      // 8. Regression [B2]: keepKeyForm shaped key mixed with similar-prefix plain text across 1-2 char chunks + block-end flush
      const shapedMixed = ['sk', 'proj', 'ZzYyXxWwVvUuTtSsRrQqPpOo998877665544'].join('-')
      const similarPlain = ['sk', 'proj', 'normal-text-not-a-placeholder'].join('-')
      vault.registerPlaceholders('sess-prefix-mix', { [shapedMixed]: FAKE_OPENAI_KEY })
      const mixedLine = `plain=${similarPlain} real=${shapedMixed} tail=${similarPlain.slice(0, 10)}`
      const mixedChunks = []
      for (let i = 0; i < mixedLine.length; i += 2) {
        mixedChunks.push({ type: 'text-delta', index: 0, text: mixedLine.slice(i, i + 2) })
      }
      // Deliberately end with a partial prefix ("sk-proj-no") and verify block-end flushes it intact!
      mixedChunks.push({ type: 'block-end', index: 0, block: { type: 'text', text: mixedLine } })
      mixedChunks.push({ type: 'finish', reason: { kind: 'stop' } })

      let mixedDelta = ''
      let mixedEnd = ''
      for await (const c of wrapRestoringStream((async function* () { for (const x of mixedChunks) yield x })(), vault, 'sess-prefix-mix')) {
        if (c.type === 'text-delta') mixedDelta += c.text
        if (c.type === 'block-end' && c.block?.type === 'text') mixedEnd = c.block.text
      }
      const expectedMixed = `plain=${similarPlain} real=${FAKE_OPENAI_KEY} tail=${similarPlain.slice(0, 10)}`
      assert.equal(mixedDelta, expectedMixed)
      assert.equal(mixedEnd, expectedMixed)

      // 9. Regression [B2]: known 2nd-turn reuse exports phToRaw into a fresh vault and restores 100% in stream
      const knownRaw = 'Km7Vx2Qp9Lr4Wn8Tz3By'
      await helperClient.scanMask({
        sessionId: 'sess-known-restore',
        items: [{ id: '0', text: `DB_PASSWORD=${knownRaw}` }],
      })
      const knownTurn2 = await helperClient.scanMask({
        sessionId: 'sess-known-restore',
        items: [{ id: '0', text: `reused ${knownRaw} bare` }],
      })
      assert.ok(knownTurn2.hits.some((h) => h.by === 'known'))
      assert.ok(Object.values(knownTurn2.phToRaw).includes(knownRaw), 'known turn must export raw in phToRaw')
      const freshVault = new SessionVault({ dshHome: home })
      freshVault.registerPlaceholders('sess-known-restore', knownTurn2.phToRaw)
      const knownReply = knownTurn2.items[0].text
      let restoredKnown = ''
      for await (const c of wrapRestoringStream(
        (async function* () {
          for (let i = 0; i < knownReply.length; i += 2) {
            yield { type: 'text-delta', index: 0, text: knownReply.slice(i, i + 2) }
          }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: knownReply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
        freshVault,
        'sess-known-restore',
      )) {
        if (c.type === 'text-delta') restoredKnown += c.text
      }
      assert.equal(restoredKnown, `reused ${knownRaw} bare`)
      freshVault.dispose()

      // 10. Regression [B1]: Sensitive system dir rejected by GET /model/status -> 400
      const rSysDir = await invokeHttp(handler, {
        url: '/api/dsh-sora/privacy-mask/model/status?modelDir=%2Fetc',
        headers: baseHeaders,
      })
      assert.equal(rSysDir.status, 400)

      // 11. Regression [I5]: Kill live Go helper process -> auto-restart MUST replay configure (hmacKey + allowHashes)
      const oldPid = helperClient.pid
      assert.ok(typeof oldPid === 'number' && oldPid > 0)
      process.kill(oldPid, 'SIGKILL')
      await new Promise((r) => setTimeout(r, 150))

      const scanPostCrash = await helperClient.scanMask({
        sessionId: 'sess-post-crash',
        items: [{ id: '0', text: `Still allow ${privateIp} and mask 10.66.77.55` }],
      })
      assert.ok(helperClient.pid !== null && helperClient.pid !== oldPid, 'helper should respawn with a new PID')
      assert.equal(scanPostCrash.items[0].text.includes(privateIp), true, 'auto-replayed configure must preserve allowHashes + hmacKeyHex')
      assert.equal(scanPostCrash.items[0].text.includes('10.66.77.55'), false)

      // 12. Regression [I6]: Child SIGKILL while request is inflight MUST reject immediately (< 1000ms), NOT hang until timeout
      const slowCallPromise = helperClient.modelDownload(
        { sourceMode: 'custom_url', customBaseUrl: `${mockBase}/slow`, async: false },
        { timeoutMs: 15_000 },
      )
      await new Promise((r) => setTimeout(r, 120))
      const tKill = Date.now()
      const inflightPid = helperClient.pid
      assert.ok(typeof inflightPid === 'number' && inflightPid > 0)
      process.kill(inflightPid, 'SIGKILL')
      await assert.rejects(slowCallPromise, /exited|closed|transport/i)
      const rejectElapsed = Date.now() - tKill
      assert.ok(rejectElapsed < 1000, `expected immediate rejection on child SIGKILL (<1000ms), took ${rejectElapsed}ms`)

      csrf.dispose()
      vault.dispose()
    } finally {
      if (prevAllowLoopback === undefined) {
        delete process.env.DSH_SORA_REDACT_HELPER_TEST_ALLOW_LOOPBACK
      } else {
        process.env.DSH_SORA_REDACT_HELPER_TEST_ALLOW_LOOPBACK = prevAllowLoopback
      }
      await helperClient.close()
      await new Promise((r) => mockServer.close(() => r()))
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('enforces I9 session isolation, I10 StreamRestorer boundaries (abcdefga & {{...}}{), I11 JSON bigint/unicode token replacer, and I12 encrypted allowHashes preview', async () => {
    const home = makeTempHome()
    try {
      // ── I9: Strict per-session Vault isolation in reveal & allow ──────────
      const configStore = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      const vault = new SessionVault({ dshHome: home })
      const csrf = new PrivacyMaskCsrfStore()
      const ownerPeer = { id: 'owner-iso', principal: { kind: 'owner' } }
      const handler = createPrivacyMaskHttpHandler({
        configStore,
        vault,
        csrf,
        getConnection: () => ({ admit: () => ({ peer: ownerPeer }) }),
      })
      const baseHeaders = {
        [PRIVACY_MASK_CUSTOM_HEADER]: '1',
        origin: 'http://127.0.0.1:3080',
        'sec-fetch-site': 'same-origin',
      }
      const cfgRes = await invokeHttp(handler, { url: '/api/dsh-sora/privacy-mask/config', headers: baseHeaders })
      const writeHeaders = {
        ...baseHeaders,
        'content-type': 'application/json',
        [PRIVACY_MASK_CSRF_HEADER]: cfgRes.json.csrfToken,
      }

      const phSessB = vault.intern('sess-B', 'API_KEY', FAKE_OPENAI_KEY)
      vault.recordRequest({
        sessionId: 'sess-B',
        provider: 'openai',
        model: 'gpt-4o',
        blocked: false,
        maskedCount: 1,
        warnCount: 0,
        hits: [{ kind: 'API_KEY', placeholder: phSessB, headPreview: 'sk-p…89 (44)', length: 44, count: 1, by: 'secret', action: 'mask' }],
        originalPreview: `key=${FAKE_OPENAI_KEY}`,
        maskedPreview: `key=${phSessB}`,
        rawByPlaceholder: { [phSessB]: FAKE_OPENAI_KEY },
      })

      // Requesting sess-B's placeholder with sessionId="sess-A" MUST NOT leak raw value or allowlist it!
      const rCrossReveal = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/reveal',
        headers: writeHeaders,
        body: { placeholder: phSessB, sessionId: 'sess-A' },
      })
      assert.equal(rCrossReveal.status, 200)
      assert.equal(rCrossReveal.json.inMemory, false)
      assert.equal(rCrossReveal.json.raw, undefined)

      const rCrossAllow = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/allow',
        headers: writeHeaders,
        body: { placeholder: phSessB, sessionId: 'sess-A' },
      })
      assert.equal(rCrossAllow.status, 404)
      assert.equal(rCrossAllow.json.code, 'NOT_IN_MEMORY')

      // Same sessionId="sess-B" succeeds cleanly
      const rOwnReveal = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/reveal',
        headers: writeHeaders,
        body: { placeholder: phSessB, sessionId: 'sess-B' },
      })
      assert.equal(rOwnReveal.status, 200)
      assert.equal(rOwnReveal.json.inMemory, true)
      assert.equal(rOwnReveal.json.raw, FAKE_OPENAI_KEY)

      // ── I10: StreamRestorer boundaries (self-overlapping "abcdefga" & "{{...}}{") ──
      vault.registerPlaceholders('sess-i10', {
        abcdefga: 'RAW_SELF_OVERLAP_SECRET',
        '{{API_KEY_11111111}}': 'RAW_FIRST_KEY',
        '{{API_KEY_22222222}}': 'RAW_SECOND_KEY',
      })

      // Case 10a: 1-char-at-a-time streaming of self-overlapping shaped placeholder "abcdefga"
      const inputA = 'xabcdefgay'
      let outA = ''
      for await (const c of wrapRestoringStream(
        (async function* () {
          for (let i = 0; i < inputA.length; i += 1) {
            yield { type: 'text-delta', index: 0, text: inputA[i] }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
        vault,
        'sess-i10',
      )) {
        if (c.type === 'text-delta') outA += c.text
      }
      assert.equal(outA, 'xRAW_SELF_OVERLAP_SECRETy')

      // Case 10b: "{{API_KEY_11111111}}{" immediately followed by "{API_KEY_22222222}}"
      let outB = ''
      for await (const c of wrapRestoringStream(
        (async function* () {
          yield { type: 'text-delta', index: 0, text: '{{API_KEY_11111111}}{' }
          yield { type: 'text-delta', index: 0, text: '{API_KEY_22222222}}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
        vault,
        'sess-i10',
      )) {
        if (c.type === 'text-delta') outB += c.text
      }
      assert.equal(outB, 'RAW_FIRST_KEYRAW_SECOND_KEY')

      // ── I11: ToolCall JSON bigint precision & Unicode-escaped placeholder ──
      const unicodeEscapedJson = '{"id":9007199254740993,"token":"\\u007b\\u007bAPI_KEY_11111111\\u007d\\u007d"}'
      const restoredJson = restoreToolCallArgumentsJson(unicodeEscapedJson, (ph) => vault.lookup('sess-i10', ph))
      assert.equal(restoredJson.putBackCount, 1)
      assert.ok(restoredJson.arguments.includes('"id":9007199254740993'), `bigint precision lost: ${restoredJson.arguments}`)
      assert.ok(restoredJson.arguments.includes('"token":"RAW_FIRST_KEY"'), `unicode placeholder not restored: ${restoredJson.arguments}`)

      // Outbound interceptor tool-call JSON also preserves >53-bit integer and decodes unicode-escaped secret
      const unicodeSecret = `\\u0073k-proj-${FAKE_OPENAI_KEY.slice('sk-proj-'.length)}`
      const outboundArgs = `{"orderId":9007199254740993,"apiKey":"${unicodeSecret}"}`
      let outboundCaptured = null
      const tsInterceptor = createLlmStreamInterceptor({ configStore, vault })
      const tsStream = tsInterceptor(
        {
          provider: 'openai',
          model: 'gpt-4o',
          sessionId: 'sess-i11-out',
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool-call', id: 'tc-big', name: 'submit', arguments: outboundArgs }],
            },
          ],
        },
        (override) => {
          outboundCaptured = override
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      )
      for await (const _ of tsStream) { /* drain */ }
      const maskedToolArgs = outboundCaptured.messages[0].content[0].arguments
      assert.ok(maskedToolArgs.includes('"orderId":9007199254740993'), `outbound bigint precision lost: ${maskedToolArgs}`)
      assert.equal(maskedToolArgs.includes(FAKE_OPENAI_KEY), false)
      assert.match(maskedToolArgs, /\{\{API_KEY_[0-9a-z]{8}\}\}/)

      // ── I12: Imported allowHashes[].preview MUST NEVER be written in plaintext to disk ──
      const sensitivePreview = 'SUPER_SECRET_IMPORTED_PREVIEW_XYZ'
      const fakeHash64 = 'a'.repeat(64)
      const rImp = await invokeHttp(handler, {
        method: 'POST',
        url: '/api/dsh-sora/privacy-mask/config/import',
        headers: writeHeaders,
        body: {
          config: {
            ...exportPortableConfig(configStore.getConfig()),
            allowHashes: [{ hash: fakeHash64, preview: sensitivePreview, kind: 'API_KEY' }],
          },
        },
      })
      assert.equal(rImp.status, 200)
      const diskRaw = readFileSync(configStore.getPath(), 'utf8')
      assert.equal(diskRaw.includes(sensitivePreview), false, 'allowHashes[].preview MUST NOT appear in plaintext on disk')
      const diskObj = JSON.parse(diskRaw)
      assert.equal('preview' in diskObj.allowHashes[0], false)

      // Reload from disk recovers encrypted preview cleanly in RAM
      const reloaded = new PrivacyMaskConfigStore({ dshHome: home, defaultEnabled: true })
      assert.equal(reloaded.getConfig().allowHashes.length, 1)
      assert.equal(reloaded.getConfig().allowHashes[0].preview, sensitivePreview)

      csrf.dispose()
      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('Round 2 regressions: B2 decrypt failure preserves ciphertext, I5 prefix-overlapping shaped placeholders, and I6 stateful JSON tool-call streaming lexer', async () => {
    const home = makeTempHome()
    try {
      // ── Round 2 B2: Decryption failure on legacy+encrypted config MUST NOT overwrite on-disk ciphertext ──
      const store1 = new PrivacyMaskConfigStore({
        dshHome: home,
        defaultEnabled: true,
        secretStoreOptions: { masterKey: Buffer.alloc(32, 0x11) },
      })
      const up = store1.updateCas(
        {
          ...store1.getConfig(),
          words: ['TOP_SECRET_WORD_MUST_SURVIVE'],
          allowList: ['safe.keep.example'],
        },
        store1.getConfig().revision,
      )
      assert.equal(up.ok, true)

      // Inject legacy plaintext allowHashes[].preview alongside valid sensitiveEncrypted,
      // then reload with a mismatched masterKey so decryptSensitive() fails cleanly.
      const cfgPath = store1.getPath()
      const diskObj = JSON.parse(readFileSync(cfgPath, 'utf8'))
      assert.ok(diskObj.sensitiveEncrypted, 'sensitiveEncrypted must exist')
      diskObj.allowHashes = [{ hash: 'b'.repeat(64), preview: 'legacy-plaintext-preview', kind: 'API_KEY' }]
      const craftedDiskRaw = `${JSON.stringify(diskObj, null, 2)}\n`
      writeFileSync(cfgPath, craftedDiskRaw, 'utf8')

      const storeAfterKeyLoss = new PrivacyMaskConfigStore({
        dshHome: home,
        defaultEnabled: true,
        secretStoreOptions: { masterKey: Buffer.alloc(32, 0x5a) },
      })
      assert.equal(storeAfterKeyLoss.isSensitiveDecryptionFailed(), true)
      assert.deepEqual(storeAfterKeyLoss.getConfig().words, [])

      // Even after subsequent normal setting edits, onboarding dismissal, allow-hash, or import,
      // ALL disk write paths MUST refuse to clobber the unreadable sensitiveEncrypted file!
      const badUpdate = storeAfterKeyLoss.updateCas(
        { maskPersonal: true },
        storeAfterKeyLoss.getConfig().revision,
      )
      assert.equal(badUpdate.ok, false)
      assert.equal(badUpdate.code, 'SENSITIVE_DECRYPTION_FAILED')

      storeAfterKeyLoss.dismissOnboard('v2-dismissed')

      const badAllow = storeAfterKeyLoss.addAllowHash('secret-to-allow', 'sec…low')
      assert.equal(badAllow.ok, false)
      assert.equal(badAllow.code, 'SENSITIVE_DECRYPTION_FAILED')

      const badImport = storeAfterKeyLoss.importConfig(
        exportPortableConfig(storeAfterKeyLoss.getConfig()),
        storeAfterKeyLoss.getConfig().revision,
      )
      assert.equal(badImport.ok, false)
      assert.equal(badImport.code, 'SENSITIVE_DECRYPTION_FAILED')

      const diskAfterReload = readFileSync(cfgPath, 'utf8')
      assert.equal(
        diskAfterReload,
        craftedDiskRaw,
        'Round2-B2 failed: decryption failure MUST block ALL disk writes and preserve original sensitiveEncrypted bytes verbatim',
      )
      // Also verify the original key still recovers TOP_SECRET_WORD_MUST_SURVIVE untouched!
      const storeRecovered = new PrivacyMaskConfigStore({
        dshHome: home,
        defaultEnabled: true,
        secretStoreOptions: { masterKey: Buffer.alloc(32, 0x11) },
      })
      assert.equal(storeRecovered.isSensitiveDecryptionFailed(), false)
      assert.deepEqual(storeRecovered.getConfig().words, ['TOP_SECRET_WORD_MUST_SURVIVE'])

      // ── Round 2 I5: Ambiguous shorter/longer overlapping shaped placeholders defer disambiguation ──
      const vault = new SessionVault({ dshHome: home })
      vault.registerPlaceholders('sess-r2-i5', {
        abcdefga: 'RAW_SHORT_VAL',
        abcdefgabc: 'RAW_LONG_VAL',
        ab: 'RAW_AB',
        abcd: 'RAW_ABCD',
      })

      const runStreamText = async (chunks) => {
        let out = ''
        for await (const c of wrapRestoringStream(
          (async function* () {
            for (const text of chunks) {
              yield { type: 'text-delta', index: 0, text }
            }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: chunks.join('') } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })(),
          vault,
          'sess-r2-i5',
        )) {
          if (c.type === 'text-delta') out += c.text
        }
        return out
      }

      // Exact case: "abcdefga" + "bc" MUST resolve to RAW_LONG_VAL (not RAW_SHORT_VAL + "bc")
      assert.equal(await runStreamText(['abcdefga', 'bc']), 'RAW_LONG_VAL')
      // Disambiguated to shorter by non-matching continuation
      assert.equal(await runStreamText(['abcdefga', '!']), 'RAW_SHORT_VAL!')
      // Standalone shorter flushed at block-end
      assert.equal(await runStreamText(['abcdefga']), 'RAW_SHORT_VAL')
      // Generalized prefix overlap: "abc" + "d" when both "ab" and "abcd" are active
      assert.equal(await runStreamText(['abc', 'd']), 'RAW_ABCD')
      assert.equal(await runStreamText(['prefix ', 'abcdefga', 'bc', ' suffix']), 'prefix RAW_LONG_VAL suffix')

      // ── Round 2 I6: Stateful JSON string-value lexer for tool-call-delta matches block-end byte-for-byte ──
      const shapedKeyPh = ['sk', 'shaped', '99887766aabb'].join('-')
      const rawBraceSecret = 'raw"quote\\slash\nline2'
      const rawShapedSecret = ['sk', 'live', 'realSecretValue99'].join('-')
      vault.registerPlaceholders('sess-r2-i6', {
        '{{API_KEY_11111111}}': rawBraceSecret,
        [shapedKeyPh]: rawShapedSecret,
      })

      // Construct JSON with:
      // 1) Object keys that literally match active placeholders (MUST NOT be replaced!)
      // 2) String values using \uXXXX Unicode escapes encoding both {{...}} and shaped placeholders
      // 3) Untouched Unicode escape "\u0041\u0042\/" (no placeholder -> MUST preserve exact raw escapes!)
      // 4) Mixed untouched "\u0041" + placeholder "\u007b\u007b...\u007d\u007d" in same string value
      // 5) >53-bit integer bigId that MUST preserve exact digits
      // 6) Nested arrays/objects + escaped characters
      const shapedUnicode = `\\u0073${shapedKeyPh.slice(1)}`
      const fullArgs =
        `{"{{API_KEY_11111111}}":"\\u007b\\u007bAPI_KEY_11111111\\u007d\\u007d",` +
        `"${shapedKeyPh}":"tok=${shapedUnicode}",` +
        `"plainEsc":"\\u0041\\u0042\\/",` +
        `"mixed":"\\u0041 \\u007b\\u007bAPI_KEY_11111111\\u007d\\u007d",` +
        `"bigId":9007199254740993,` +
        `"nested":[{"v":"pre \\u007b\\u007bAPI_KEY_11111111\\u007d\\u007d post","ok":true,"n":null}]}`

      // Feed 1-character deltas (maximally splitting \u0041, \u007b, {{...}}, shaped keys, object keys, and bigint)
      let streamedArgs = ''
      let blockEndArgs = ''
      for await (const c of wrapRestoringStream(
        (async function* () {
          for (let i = 0; i < fullArgs.length; i += 1) {
            yield {
              type: 'tool-call-delta',
              index: 0,
              id: 'tc-r2-i6',
              name: 'deploy',
              argumentsDelta: fullArgs[i],
            }
          }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id: 'tc-r2-i6', name: 'deploy', arguments: fullArgs },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
        vault,
        'sess-r2-i6',
      )) {
        if (c.type === 'tool-call-delta') streamedArgs += c.argumentsDelta
        if (c.type === 'block-end' && c.block?.type === 'tool-call') blockEndArgs = c.block.arguments
      }

      // 1. Streaming deltas concatenation MUST match authoritative block-end byte-for-byte
      assert.equal(streamedArgs, blockEndArgs)
      // 2. Untouched escapes (\u0041\u0042\/ and \u0041 in mixed) MUST be preserved verbatim as raw JSON escapes
      assert.ok(streamedArgs.includes('"plainEsc":"\\u0041\\u0042\\/"'), `untouched escapes were rewritten: ${streamedArgs}`)
      assert.ok(streamedArgs.includes('"mixed":"\\u0041 '), `untouched prefix escape in mixed value was rewritten: ${streamedArgs}`)
      // 3. >53-bit integer precision MUST be preserved verbatim
      assert.ok(streamedArgs.includes('"bigId":9007199254740993'), `bigint lost in streamed tool-call: ${streamedArgs}`)
      // 4. Parsed JSON must be valid, with object keys untouched and string values restored
      const parsed = JSON.parse(streamedArgs)
      assert.equal(parsed['{{API_KEY_11111111}}'], rawBraceSecret)
      assert.equal(parsed[shapedKeyPh], `tok=${rawShapedSecret}`)
      assert.equal(parsed.plainEsc, 'AB/')
      assert.equal(parsed.mixed, `A ${rawBraceSecret}`)
      assert.equal(parsed.nested[0].v, `pre ${rawBraceSecret} post`)
      assert.equal(parsed.nested[0].ok, true)
      assert.equal(parsed.nested[0].n, null)

      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('marks ONLY system prompts with skipModel: true while keeping user/assistant/tool/preview on local model', async () => {
    const home = makeTempHome()
    try {
      const configStore = new PrivacyMaskConfigStore({
        dshHome: home,
        defaultEnabled: true,
        secretStoreOptions: { masterKey: Buffer.alloc(32, 0x33) },
      })
      const up = configStore.updateCas(
        {
          enabled: true,
          maskSecrets: true,
          maskPersonal: true,
          kinds: { ...configStore.getConfig().kinds, PRIVATE_IP: true },
          words: ['ProjectNebula'],
          localModel: { enabled: true },
        },
        configStore.getConfig().revision,
      )
      assert.equal(up.ok, true)

      const vault = new SessionVault({ dshHome: home })
      const capturedBatches = []
      const fakeHelperClient = {
        isConfigured: true,
        isClosed: false,
        setDesiredConfig() {},
        async scanMask(payload) {
          capturedBatches.push(payload)
          return {
            items: payload.items.map((item) => ({
              id: item.id,
              text: item.text
                .replace(FAKE_OPENAI_KEY, '{{API_KEY_a1b2c3d4}}')
                .replace('10.88.99.77', '{{PRIVATE_IP_11223344}}')
                .replace('ProjectNebula', '{{CUSTOM_WORD_55667788}}')
                .replace('张明远', '{{NAME_99aabbcc}}'),
            })),
            hits: [
              { itemId: 's0', kind: 'API_KEY', placeholder: '{{API_KEY_a1b2c3d4}}', shape: false, by: 'secret', action: 'mask', head: 'sk-p…cd', len: FAKE_OPENAI_KEY.length },
              { itemId: 's2', kind: 'NAME', placeholder: '{{NAME_99aabbcc}}', shape: false, by: 'model', action: 'mask', head: '张…远', len: 3 },
            ],
            blockedKinds: [],
            rulesOnly: false,
            phToRaw: {
              '{{API_KEY_a1b2c3d4}}': FAKE_OPENAI_KEY,
              '{{PRIVATE_IP_11223344}}': '10.88.99.77',
              '{{CUSTOM_WORD_55667788}}': 'ProjectNebula',
              '{{NAME_99aabbcc}}': '张明远',
            },
          }
        },
      }

      const interceptor = createLlmStreamInterceptor({
        configStore,
        vault,
        helperClient: fakeHelperClient,
      })

      const largeSys = `${'System instruction line.\n'.repeat(1050)}host=10.88.99.77 key=${FAKE_OPENAI_KEY} word=ProjectNebula`
      let capturedNext = null
      const stream = interceptor(
        {
          provider: 'openai',
          model: 'gpt-4o',
          sessionId: 'sess-skip-node',
          system: largeSys,
          messages: [
            { role: 'system', content: 'Extra system prompt block' },
            { role: 'user', content: '我叫张明远' },
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'Checking config' },
                { type: 'tool-call', id: 'tc1', name: 'lookup', arguments: '{"q":"张明远"}' },
              ],
            },
            { role: 'tool-result', content: 'Result for 张明远' },
          ],
        },
        (override) => {
          capturedNext = override
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      )
      for await (const _ of stream) { /* drain */ }

      assert.equal(capturedBatches.length, 1)
      const items = capturedBatches[0].items
      // Top-level system & role=system message MUST set skipModel: true
      assert.equal(items[0].skipModel, true, 'top-level options.system must have skipModel: true')
      assert.equal(items[1].skipModel, true, 'role=system message must have skipModel: true')
      // user, assistant text, tool-call arg, and tool-result MUST NOT set skipModel
      for (let i = 2; i < items.length; i += 1) {
        assert.notEqual(items[i].skipModel, true, `non-system item #${i} (${items[i].text}) must NOT skip model`)
      }

      // System prompt secrets/IP/custom words are still masked in forwarded options
      assert.ok(capturedNext)
      assert.equal(capturedNext.system.includes(FAKE_OPENAI_KEY), false)
      assert.equal(capturedNext.system.includes('10.88.99.77'), false)
      assert.equal(capturedNext.system.includes('ProjectNebula'), false)
      // Audit record must NOT mark rulesOnly when model ran cleanly on non-skipped items
      const listed = vault.listRecords({ sessionId: 'sess-skip-node', limit: 5 })
      assert.equal(listed.records.length, 1)
      assert.notEqual(listed.records[0].rulesOnly, true)

      // Preview sandbox MUST NEVER set skipModel: true
      const prev = await previewTextAsync('我叫张明远', configStore.getConfig(), {
        configStore,
        helperClient: fakeHelperClient,
      })
      assert.equal(prev.rulesOnly, false)
      assert.equal(capturedBatches.length, 2)
      assert.notEqual(capturedBatches[1].items[0].skipModel, true, 'preview sandbox must NOT set skipModel: true')

      vault.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

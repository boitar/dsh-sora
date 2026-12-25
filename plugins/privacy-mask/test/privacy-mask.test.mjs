import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { writeFileSync } from 'node:fs'
import {
  apply as applyHostPlugin,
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
  PRIVACY_MASK_BLOCKED_CODE,
  PRIVACY_MASK_CSRF_HEADER,
  PRIVACY_MASK_CUSTOM_HEADER,
  PrivacyMaskConfigStore,
  PrivacyMaskCsrfStore,
  scanText,
  SessionVault,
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

    // Anchored portal box guards against zero pre-layout rect and centers arrow on shield pill
    assert.equal(computeAnchoredBox({ left: 0, top: 0, width: 0, height: 0 }, { width: 1280, height: 800 }, 296), null)
    const box = computeAnchoredBox({ left: 320, top: 720, width: 72, height: 28 }, { width: 1280, height: 800 }, 296)
    assert.ok(box)
    assert.equal(box.left, 320)
    assert.equal(box.bottom, 90) // 800 - 720 + 10
    assert.equal(Math.abs((box.left + box.arrowOffset) - (320 + 36)), 0)
    // Clamps horizontally near right edge without overflowing viewport
    const clamped = computeAnchoredBox({ left: 1180, top: 720, width: 72, height: 28 }, { width: 1280, height: 800 }, 296)
    assert.ok(clamped)
    assert.ok(clamped.left + clamped.width <= 1280 - 12)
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
})

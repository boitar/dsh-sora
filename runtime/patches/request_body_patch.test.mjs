import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const PATCH_PATH = join(__dirname, '0001-llm-pi-ai-request-body-patch.patch')
const GATEWAYS_PATH = join(__dirname, '..', 'presets', 'gateways.json')
const LOCK_PATH = join(REPO_ROOT, 'runtime', 'upstream.lock.json')

/**
 * Extract the pure requestBodyPatch + sessionIdHeaders helper implementation
 * directly from the unified diff so tests exercise the exact code shipped inside the patch.
 */
function loadPatchedRuntime() {
  const patchText = readFileSync(PATCH_PATH, 'utf8')
  const catalogSection = patchText.split('diff --git a/packages/llm/llm-pi-ai/src/config.ts')[0]
  assert.ok(catalogSection.includes('export function applyRequestBodyPatch'), 'patch must export applyRequestBodyPatch')
  assert.ok(catalogSection.includes('export function injectSessionIdHeaders'), 'patch must export injectSessionIdHeaders')

  // Collect added lines from the first hunk in catalog.ts (types + pure helpers up to validateRequestBodyPatchRules).
  const lines = catalogSection.split('\n')
  const extracted = []
  let capturing = false
  for (const line of lines) {
    if (line.startsWith('+//') || line.startsWith('+/*') || line.startsWith('+/**') || line.startsWith('+export type PiAiRequestBodyPatchWhenThinking')) {
      if (line.includes('PiAiRequestBodyPatchWhenThinking')) capturing = true
    }
    if (!capturing) continue
    if (line.startsWith('+/** Validate a configured `requestBodyPatch`')) break
    if (line.startsWith('+') && !line.startsWith('+++')) {
      extracted.push(line.slice(1))
    }
  }
  const tsSource = extracted.join('\n')
  assert.ok(tsSource.includes('applyRequestBodyPatch'), 'failed to extract applyRequestBodyPatch from patch')
  assert.ok(tsSource.includes('injectSessionIdHeaders'), 'failed to extract injectSessionIdHeaders from patch')

  // Convert to executable JS by stripping TS types and exporting via Function return.
  const jsSource = stripTypeScriptTypes(tsSource, { mode: 'strip' })
    .replace(/\bexport\s+/g, '')
  const factory = new Function(
    `"use strict";\n${jsSource}\nreturn { parseRequestBodyPatchPath, applyRequestBodyPatch, DEFAULT_SESSION_ID_HEADERS, COMPACTION_HEADER_NAME, validateSessionIdHeaderName, sanitizeSessionIdHeaderValue, injectSessionIdHeaders };`,
  )
  return factory()
}

/**
 * Provision (and cache under ~/.cache/dsh-sora/test-pi-ai-harness) a pristine
 * `@deepseek-ai/dsh-llm-pi-ai` + `@earendil-works/pi-ai` install from the local
 * npm cache, copy it into a disposable temp sandbox, and apply the current
 * `scripts/build_common.py::patch_llm_pi_ai_package` so the wire-level HTTP
 * test always exercises the exact live patch code.
 */
function preparePatchedLivePiAiSandbox() {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
  const rawTag = lock.upstream?.deepseekHarness?.tag ?? 'dsh-v0.2.2-rc.5'
  const dshVersion = rawTag.replace(/^dsh-v/, '')
  const cacheRoot = join(homedir(), '.cache', 'dsh-sora')
  const npmCache = join(cacheRoot, 'npm')
  const harnessDir = join(cacheRoot, `test-pi-ai-harness-${dshVersion}`)
  const harnessNm = join(harnessDir, 'node_modules')
  const pristinePkg = join(harnessNm, '@deepseek-ai', 'dsh-llm-pi-ai')

  if (!existsSync(join(pristinePkg, 'lib', 'index.js'))) {
    mkdirSync(harnessDir, { recursive: true })
    const pkgJson = {
      name: 'dsh-sora-pi-ai-wire-test',
      private: true,
      type: 'module',
      dependencies: {
        '@deepseek-ai/dsh-llm-pi-ai': dshVersion,
        '@deepseek-ai/dsh-llm': dshVersion,
        '@deepseek-ai/dsh-timeout': dshVersion,
      },
    }
    writeFileSync(join(harnessDir, 'package.json'), JSON.stringify(pkgJson, null, 2))
    const npmBin = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')
    execFileSync(
      npmBin,
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
        '--registry=https://registry.npmjs.org/',
        '--cache',
        npmCache,
      ],
      { cwd: harnessDir, stdio: 'pipe' },
    )
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), 'dsh-sora-pi-ai-wire-'))
  const sandboxNm = join(sandboxDir, 'node_modules')
  const sandboxDeepseek = join(sandboxNm, '@deepseek-ai')
  mkdirSync(sandboxDeepseek, { recursive: true })

  // Copy dsh-llm-pi-ai so patching never mutates the cached pristine copy; symlink sibling scopes/deps.
  const sandboxPkg = join(sandboxDeepseek, 'dsh-llm-pi-ai')
  cpSync(pristinePkg, sandboxPkg, { recursive: true })

  // Link all peer/runtime dependencies from harnessNm into sandboxNm.
  const entries = execFileSync(
    process.execPath,
    ['-e', `import('node:fs').then(fs => console.log(JSON.stringify(fs.readdirSync(${JSON.stringify(harnessNm)}))))`],
    { encoding: 'utf8' },
  )
  for (const entry of JSON.parse(entries)) {
    if (entry === '@deepseek-ai') {
      const dsEntries = execFileSync(
        process.execPath,
        ['-e', `import('node:fs').then(fs => console.log(JSON.stringify(fs.readdirSync(${JSON.stringify(join(harnessNm, '@deepseek-ai'))}))))`],
        { encoding: 'utf8' },
      )
      for (const dsEntry of JSON.parse(dsEntries)) {
        if (dsEntry === 'dsh-llm-pi-ai') continue
        symlinkSync(join(harnessNm, '@deepseek-ai', dsEntry), join(sandboxDeepseek, dsEntry))
      }
      continue
    }
    symlinkSync(join(harnessNm, entry), join(sandboxNm, entry))
  }

  // Apply the current build_common.py patch_llm_pi_ai_package to the sandbox copy.
  const pyPatch = [
    'import json, sys',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'scripts'))})`,
    'from build_common import patch_llm_pi_ai_package',
    `res = patch_llm_pi_ai_package(Path(${JSON.stringify(sandboxPkg)}), Path(${JSON.stringify(PATCH_PATH)}))`,
    'print(json.dumps(res))',
  ].join('\n')
  const patchOut = execFileSync('python3', ['-c', pyPatch], { encoding: 'utf8' })
  const patchRes = JSON.parse(patchOut.trim())
  assert.equal(patchRes.libJsPatched, true, 'sandbox lib/index.js must be freshly patched')

  return {
    sandboxDir,
    moduleUrl: pathToFileURL(join(sandboxPkg, 'lib', 'index.js')).href,
    cleanup() {
      rmSync(sandboxDir, { recursive: true, force: true })
    },
  }
}

const {
  parseRequestBodyPatchPath,
  applyRequestBodyPatch,
  DEFAULT_SESSION_ID_HEADERS,
  COMPACTION_HEADER_NAME,
  validateSessionIdHeaderName,
  sanitizeSessionIdHeaderValue,
  injectSessionIdHeaders,
} = loadPatchedRuntime()
const gatewaysCatalog = JSON.parse(readFileSync(GATEWAYS_PATH, 'utf8'))

describe('0001-llm-pi-ai-request-body-patch.patch structure', () => {
  it('patches catalog.ts, config.ts, and adapter.ts cleanly with requestBodyPatch and sessionIdHeaders', () => {
    const patchText = readFileSync(PATCH_PATH, 'utf8')
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/catalog.ts b/packages/llm/llm-pi-ai/src/catalog.ts'))
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/config.ts b/packages/llm/llm-pi-ai/src/config.ts'))
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/adapter.ts b/packages/llm/llm-pi-ai/src/adapter.ts'))
    assert.ok(patchText.includes('onPayload: (payload: unknown) => applyRequestBodyPatch'))
    assert.ok(patchText.includes('export function injectSessionIdHeaders'))
    assert.ok(patchText.includes('export function buildPiOptions'))
    assert.ok(patchText.includes('sessionIdHeaders: z.union([z.array(z.string())])'))
    assert.equal(patchText.includes('.optional()'), false, 'Schemastery has no .optional() method')
  })
})

describe('applyRequestBodyPatch behavior', () => {
  it('injects top-level think: true / false for Ollama preset without mutating input', () => {
    const ollama = gatewaysCatalog.presets.find((p) => p.id === 'ollama-thinking')
    assert.ok(ollama, 'ollama-thinking preset must exist')
    const rules = ollama.compat.requestBodyPatch

    const original = {
      model: 'qwen3:32b',
      messages: [{ role: 'user', content: 'hi' }],
    }
    const snapshot = structuredClone(original)

    const withThinking = applyRequestBodyPatch(original, rules, { enabled: true, effort: 'high' })
    assert.equal(withThinking.think, true)
    assert.deepEqual(original, snapshot, 'original payload must not be mutated')

    const withoutThinking = applyRequestBodyPatch(original, rules, { enabled: false })
    assert.equal(withoutThinking.think, false)
    assert.deepEqual(original, snapshot, 'original payload must not be mutated')
  })

  it('strips prompt_cache_key, stream_options, and off-mode reasoning_effort for relay gateways', () => {
    const relay = gatewaysCatalog.presets.find((p) => p.id === 'oneapi-litellm')
    assert.ok(relay, 'oneapi-litellm preset must exist')
    const rules = relay.compat.requestBodyPatch

    const payload = {
      model: 'gpt-4.1',
      reasoning_effort: 'medium',
      stream_options: { include_usage: true },
      prompt_cache_key: 'session-123',
      max_tokens: 4096,
    }

    const offResult = applyRequestBodyPatch(payload, rules, { enabled: false })
    assert.equal('reasoning_effort' in offResult, false)
    assert.equal('stream_options' in offResult, false)
    assert.equal('prompt_cache_key' in offResult, false)
    assert.equal(offResult.max_tokens, 4096)

    const onResult = applyRequestBodyPatch(payload, rules, { enabled: true, effort: 'high' })
    assert.equal(onResult.reasoning_effort, 'medium', 'reasoning_effort should remain when thinking is on')
    assert.equal('stream_options' in onResult, false)
    assert.equal('prompt_cache_key' in onResult, false)
  })

  it('supports conditional Qwen4 dot-path overrides, $var substitution, omitWhenOff, and nested deletes', () => {
    const rules = [
      {
        whenThinking: 'always',
        set: {
          'chat_template_kwargs.enable_thinking': { $var: 'thinking.enabled' },
          'chat_template_kwargs.reasoning_effort': { $var: 'thinking.effort', omitWhenOff: true },
          'chat_template_kwargs.thinking_budget': { $var: 'thinking.budget', omitWhenOff: true },
        },
        delete: ['chat_template_kwargs.legacy_flag'],
      },
      {
        whenThinking: 'on',
        set: {
          'chat_template_kwargs.qwen4_mode': 'deep',
        },
      },
      {
        whenThinking: 'off',
        delete: ['reasoning_effort'],
      },
    ]

    const basePayload = {
      model: 'qwen4-35b',
      reasoning_effort: 'medium',
      chat_template_kwargs: {
        legacy_flag: true,
        preserved: 'yes',
      },
    }

    const onResult = applyRequestBodyPatch(basePayload, rules, {
      enabled: true,
      effort: 'xhigh',
      budget: 16000,
    })
    assert.deepEqual(onResult.chat_template_kwargs, {
      preserved: 'yes',
      enable_thinking: true,
      reasoning_effort: 'xhigh',
      thinking_budget: 16000,
      qwen4_mode: 'deep',
    })
    assert.equal(onResult.reasoning_effort, 'medium')

    const offResult = applyRequestBodyPatch(basePayload, rules, {
      enabled: false,
      effort: 'low',
      budget: 4000,
    })
    assert.deepEqual(offResult.chat_template_kwargs, {
      preserved: 'yes',
      enable_thinking: false,
    })
    assert.equal('reasoning_effort' in offResult, false)
  })

  it('blocks prototype pollution attempts in both set and delete paths', () => {
    const dangerousPaths = [
      '__proto__.polluted',
      'constructor.prototype.polluted',
      'prototype.polluted',
      'chat_template_kwargs.__proto__.evil',
      'chat_template_kwargs.constructor.evil',
      'a..b',
      '',
    ]

    for (const badPath of dangerousPaths) {
      assert.throws(() => parseRequestBodyPatchPath(badPath), /forbidden prototype segment|non-empty|empty segment/)
      assert.throws(() => applyRequestBodyPatch({ model: 'm' }, [{ set: { [badPath]: true } }], { enabled: true }))
      assert.throws(() => applyRequestBodyPatch({ model: 'm' }, [{ delete: [badPath] }], { enabled: true }))
    }

    // Even when a $var rule would be omitted at runtime, forbidden paths must still throw.
    assert.throws(() =>
      applyRequestBodyPatch(
        { model: 'm' },
        [{ set: { '__proto__.sneaky': { $var: 'thinking.effort', omitWhenOff: true } } }],
        { enabled: false },
      ),
    )

    assert.equal(({}).polluted, undefined, 'Object.prototype must remain clean')
    assert.equal(({}).evil, undefined, 'Object.prototype must remain clean')
  })

  it('returns undefined for empty rules or non-object payloads', () => {
    assert.equal(applyRequestBodyPatch({ model: 'm' }, [], { enabled: true }), undefined)
    assert.equal(applyRequestBodyPatch(null, [{ set: { a: 1 } }], { enabled: true }), undefined)
    assert.equal(applyRequestBodyPatch([1, 2, 3], [{ set: { a: 1 } }], { enabled: true }), undefined)
  })
})

describe('sessionIdHeaders injection behavior & security', () => {
  it('injects default x-session-id and x-deepseek-harness-session-id headers without mutating inputs', () => {
    assert.deepEqual([...DEFAULT_SESSION_ID_HEADERS], ['x-session-id', 'x-deepseek-harness-session-id'])
    assert.equal(COMPACTION_HEADER_NAME, 'x-deepseek-harness-compact')

    const existingHeaders = { 'x-trace-id': 'trace-1' }
    const modelHeaders = { 'x-model-tag': 'v1' }
    const out = injectSessionIdHeaders({
      sessionId: 'sess-abc-123',
      existingHeaders,
      modelHeaders,
    })

    assert.deepEqual(out, {
      'x-trace-id': 'trace-1',
      'x-session-id': 'sess-abc-123',
      'x-deepseek-harness-session-id': 'sess-abc-123',
    })
    assert.notEqual(out, existingHeaders)
    assert.deepEqual(existingHeaders, { 'x-trace-id': 'trace-1' })
    assert.deepEqual(modelHeaders, { 'x-model-tag': 'v1' })
  })

  it('supports custom compat.sessionIdHeaders and explicit disable via []', () => {
    const custom = injectSessionIdHeaders({
      sessionId: 'sess-custom-1',
      sessionIdHeaders: ['x-custom-session'],
      existingHeaders: { 'x-app': 'ok' },
    })
    assert.deepEqual(custom, {
      'x-app': 'ok',
      'x-custom-session': 'sess-custom-1',
    })

    const disabled = injectSessionIdHeaders({
      sessionId: 'sess-disabled-1',
      purpose: 'compaction',
      sessionIdHeaders: [],
      existingHeaders: { 'x-app': 'ok' },
    })
    assert.deepEqual(disabled, { 'x-app': 'ok' })
  })

  it('preserves explicit headers case-insensitively across model.headers and existingHeaders without mutating', () => {
    const modelHeaders = Object.freeze({ 'X-Session-ID': 'manual' })
    const existingHeaders = Object.freeze({ 'X-Custom-Keep': 'yes' })

    const out = injectSessionIdHeaders({
      sessionId: 'sess-runtime-999',
      modelHeaders,
      existingHeaders,
    })

    assert.equal('x-session-id' in out, false, 'must not duplicate or override model.headers X-Session-ID')
    assert.equal('X-Session-ID' in out, false, 'model.headers stays on model.headers without duplication')
    assert.equal(out['x-deepseek-harness-session-id'], 'sess-runtime-999')
    assert.equal(out['X-Custom-Keep'], 'yes')
    assert.deepEqual(modelHeaders, { 'X-Session-ID': 'manual' })

    const existingOverride = injectSessionIdHeaders({
      sessionId: 'sess-runtime-999',
      existingHeaders: { 'X-Session-ID': 'manual-opt', 'X-DeepSeek-Harness-Session-ID': 'manual-dsh' },
    })
    assert.deepEqual(existingOverride, {
      'X-Session-ID': 'manual-opt',
      'X-DeepSeek-Harness-Session-ID': 'manual-dsh',
    })
  })

  it('adds x-deepseek-harness-compact=1 for compaction requests unless disabled or explicitly set', () => {
    const out = injectSessionIdHeaders({
      sessionId: 'sess-compact-1',
      purpose: 'compaction',
    })
    assert.equal(out['x-session-id'], 'sess-compact-1')
    assert.equal(out['x-deepseek-harness-session-id'], 'sess-compact-1')
    assert.equal(out['x-deepseek-harness-compact'], '1')

    const explicitCompact = injectSessionIdHeaders({
      sessionId: 'sess-compact-1',
      purpose: 'compaction',
      modelHeaders: { 'X-DeepSeek-Harness-Compact': '0' },
    })
    assert.equal('x-deepseek-harness-compact' in explicitCompact, false)
  })

  it('rejects control characters / CRLF / NUL / blank sessionId values and invalid header names', () => {
    for (const badSessionId of [
      undefined,
      null,
      '',
      '   ',
      'sess-1\r\nX-Injected: evil',
      'sess-1\nX-Injected: evil',
      'sess-1\rX-Injected: evil',
      'sess-1\x00tail',
      'sess-1\ttab',
      'sess-1\x1fctrl',
      'sess-1\x7fdel',
      12345,
    ]) {
      assert.equal(sanitizeSessionIdHeaderValue(badSessionId), undefined)
      const out = injectSessionIdHeaders({ sessionId: badSessionId })
      assert.deepEqual(out, {})
    }

    const badHeaderNames = [
      '',
      '-leading-dash',
      'x bad space',
      'x-bad:colon',
      'x-bad\r\nline',
      'x_underscore',
      'x-' + 'a'.repeat(64),
      123,
      null,
    ]
    for (const badName of badHeaderNames) {
      assert.throws(() => validateSessionIdHeaderName(badName), /must match/)
      assert.throws(
        () => injectSessionIdHeaders({ sessionId: 'sess-ok', sessionIdHeaders: [badName] }),
        /must match/,
      )
    }
  })
})

describe('live HTTP wire-level integration with patched dsh-llm-pi-ai + @earendil-works/pi-ai', () => {
  it('sends identical x-session-id and x-deepseek-harness-session-id across 2 turns, respects overrides/disable/compaction/onPayload', async () => {
    const sandbox = preparePatchedLivePiAiSandbox()
    const captured = []
    let server

    try {
      server = http.createServer(async (req, res) => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const rawBody = Buffer.concat(chunks).toString('utf8')
        captured.push({
          url: req.url,
          headers: { ...req.headers },
          body: rawBody ? JSON.parse(rawBody) : null,
        })

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        })
        const sse = [
          `data: ${JSON.stringify({
            id: `chatcmpl-test-${captured.length}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'test-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-test-${captured.length}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'test-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        res.end(sse)
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()
      const baseURL = `http://127.0.0.1:${port}/v1`

      const mod = await import(sandbox.moduleUrl)
      assert.equal(typeof mod.PiAiAdapter, 'function')
      assert.equal(typeof mod.Config, 'function')
      assert.equal(typeof mod.resolveProfiles, 'function')
      assert.equal(typeof mod.buildPiOptions, 'function')

      // Validate through Schemastery Config first to guarantee omitted sessionIdHeaders is NOT materialized to [].
      const parsedConfig = mod.Config({
        providers: {
          'default-gw': {
            api: 'openai-completions',
            baseURL,
            compat: {
              supportsDeveloperRole: false,
              requestBodyPatch: [
                { whenThinking: 'always', set: { 'extra_meta.from_patch': true } },
              ],
            },
            models: [{ id: 'test-model', contextWindow: 32768, maxTokens: 4096 }],
          },
          'custom-gw': {
            api: 'openai-completions',
            baseURL,
            compat: {
              sessionIdHeaders: ['x-custom-session'],
            },
            models: [{ id: 'test-model', contextWindow: 32768, maxTokens: 4096 }],
          },
          'disabled-gw': {
            api: 'openai-completions',
            baseURL,
            compat: {
              sessionIdHeaders: [],
            },
            models: [{ id: 'test-model', contextWindow: 32768, maxTokens: 4096 }],
          },
          'manual-hdr-gw': {
            api: 'openai-completions',
            baseURL,
            headers: {
              'X-Session-ID': 'manual-fixed-id',
            },
            models: [{ id: 'test-model', contextWindow: 32768, maxTokens: 4096 }],
          },
        },
      })

      const resolvedProfiles = mod.resolveProfiles(structuredClone(parsedConfig.providers.get()), 'strict')
      assert.equal(resolvedProfiles.get('default-gw').sessionIdHeaders.has('test-model'), false, 'omitted sessionIdHeaders must stay absent so defaults apply')
      assert.deepEqual(resolvedProfiles.get('custom-gw').sessionIdHeaders.get('test-model'), ['x-custom-session'])
      assert.deepEqual(resolvedProfiles.get('disabled-gw').sessionIdHeaders.get('test-model'), [])

      // Invalid compat.sessionIdHeaders must be rejected during strict profile resolution.
      assert.throws(() => mod.resolveProfiles({
        'bad-gw': {
          api: 'openai-completions',
          baseURL,
          compat: { sessionIdHeaders: ['bad header:name'] },
          models: [{ id: 'test-model', contextWindow: 32768, maxTokens: 4096 }],
        },
      }, 'strict'), /must match/)

      const adapter = new mod.PiAiAdapter({
        profiles: () => resolvedProfiles,
        resolveApiKey: async () => 'test-key-local',
        auth: {
          credentials: {
            get: async () => undefined,
            set: async () => {},
            delete: async () => {},
            list: async () => [],
          },
          authContext: {
            env: {},
            fetch: globalThis.fetch,
          },
        },
      })

      async function runTurn(provider, sessionId, extra = {}) {
        const chunks = []
        for await (const chunk of adapter.stream({
          provider,
          model: 'test-model',
          sessionId,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          ...extra,
        })) {
          chunks.push(chunk)
        }
        return chunks
      }

      // 1. Two consecutive turns with the SAME sessionId on default-gw (+ onPayload coexistence).
      const stickySessionId = 'sess-wire-sticky-20261211'
      await runTurn('default-gw', stickySessionId)
      await runTurn('default-gw', stickySessionId)

      assert.equal(captured.length, 2)
      assert.equal(captured[0].headers['x-session-id'], stickySessionId)
      assert.equal(captured[0].headers['x-deepseek-harness-session-id'], stickySessionId)
      assert.equal(captured[1].headers['x-session-id'], stickySessionId)
      assert.equal(captured[1].headers['x-deepseek-harness-session-id'], stickySessionId)
      assert.equal(captured[0].headers['x-session-id'], captured[1].headers['x-session-id'])
      assert.equal(captured[0].headers['x-deepseek-harness-session-id'], captured[1].headers['x-deepseek-harness-session-id'])
      assert.equal(captured[0].body?.extra_meta?.from_patch, true, 'requestBodyPatch onPayload must coexist cleanly')
      assert.equal(captured[1].body?.extra_meta?.from_patch, true)

      // 2. Custom sessionIdHeaders + compaction header.
      await runTurn('custom-gw', stickySessionId, { purpose: 'compaction' })
      assert.equal(captured[2].headers['x-custom-session'], stickySessionId)
      assert.equal(captured[2].headers['x-session-id'], undefined)
      assert.equal(captured[2].headers['x-deepseek-harness-session-id'], undefined)
      assert.equal(captured[2].headers['x-deepseek-harness-compact'], '1')

      // 3. Disabled via sessionIdHeaders: [].
      await runTurn('disabled-gw', stickySessionId, { purpose: 'compaction' })
      assert.equal(captured[3].headers['x-session-id'], undefined)
      assert.equal(captured[3].headers['x-deepseek-harness-session-id'], undefined)
      assert.equal(captured[3].headers['x-deepseek-harness-compact'], undefined)

      // 4. Case-insensitive preservation of manually configured X-Session-ID header.
      await runTurn('manual-hdr-gw', stickySessionId)
      assert.equal(captured[4].headers['x-session-id'], 'manual-fixed-id')
      assert.equal(captured[4].headers['x-deepseek-harness-session-id'], stickySessionId)

      // 5. Control-character sessionId must never be emitted in HTTP headers.
      await runTurn('default-gw', 'bad\r\nX-Injected: yes')
      assert.equal(captured[5].headers['x-session-id'], undefined)
      assert.equal(captured[5].headers['x-deepseek-harness-session-id'], undefined)
      assert.equal(captured[5].headers['x-injected'], undefined)

      // 6. Direct buildPiOptions check: model.headers case-insensitive preservation + non-mutation + onPayload coexistence.
      const frozenModelHeaders = Object.freeze({ 'X-Session-ID': 'manual-model-hdr' })
      const piOpts = mod.buildPiOptions(
        {
          provider: 'default-gw',
          model: 'test-model',
          sessionId: stickySessionId,
        },
        resolvedProfiles.get('default-gw'),
        {
          id: 'test-model',
          baseUrl: baseURL,
          headers: frozenModelHeaders,
        },
        'off',
        'test-key-local',
        undefined,
        undefined,
      )
      assert.equal('x-session-id' in piOpts.headers, false, 'buildPiOptions must not overwrite or duplicate model.headers X-Session-ID')
      assert.equal(piOpts.headers['x-deepseek-harness-session-id'], stickySessionId)
      assert.equal(typeof piOpts.onPayload, 'function', 'buildPiOptions must preserve onPayload alongside session headers')
      assert.deepEqual(frozenModelHeaders, { 'X-Session-ID': 'manual-model-hdr' })
    } finally {
      if (server) {
        await new Promise((resolveClose) => server.close(resolveClose))
      }
      sandbox.cleanup()
    }
  })

  it('supports per-model defaultReasoning priority chain, validation, and wire dispatch', async () => {
    const sandbox = preparePatchedLivePiAiSandbox()
    let server
    const captured = []
    try {
      server = http.createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk) => { raw += chunk })
        req.on('end', () => {
          let parsedBody = null
          try { parsedBody = JSON.parse(raw) } catch {}
          captured.push({ url: req.url, headers: { ...req.headers }, body: parsedBody })
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'close',
          })
          res.end([
            'data: {"id":"chatcmpl-dr","object":"chat.completion.chunk","created":1700000000,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
            'data: {"id":"chatcmpl-dr","object":"chat.completion.chunk","created":1700000000,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ].join(''))
        })
      })
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const { port } = server.address()
      const baseURL = `http://127.0.0.1:${port}/v1`

      const mod = await import(sandbox.moduleUrl)

      // 1. Schemastery Config preserves omitted defaultReasoning as undefined and accepts valid levels.
      const parsedCfg = mod.Config({
        providers: {
          'reasoning-gw': {
            api: 'openai-completions',
            baseURL,
            reasoning: 'high',
            compat: {
              supportsDeveloperRole: false,
              maxTokensField: 'max_tokens',
              thinkingFormat: 'chat-template',
              chatTemplateKwargs: {
                enable_thinking: { $var: 'thinking.enabled' },
                reasoning_effort: { $var: 'thinking.effort', omitWhenOff: true },
              },
            },
            models: [
              {
                id: 'model-with-default',
                contextWindow: 32768,
                maxTokens: 4096,
                reasoningEfforts: { off: null, low: 'low', high: 'high' },
                defaultReasoning: 'low',
              },
              {
                id: 'model-fallback-provider',
                contextWindow: 32768,
                maxTokens: 4096,
                reasoningEfforts: { off: null, low: 'low', high: 'high' },
              },
              {
                id: 'model-non-reasoning',
                contextWindow: 32768,
                maxTokens: 4096,
                reasoningEfforts: false,
              },
            ],
          },
        },
      })
      const parsedProviders = parsedCfg.providers.get()
      assert.equal(parsedProviders['reasoning-gw'].models[0].defaultReasoning, 'low')
      assert.equal(parsedProviders['reasoning-gw'].models[1].defaultReasoning, undefined, 'omitted defaultReasoning must stay undefined')

      const resolvedProfiles = mod.resolveProfiles(parsedProviders, 'strict')
      const profile = resolvedProfiles.get('reasoning-gw')
      assert.equal(profile.modelDefaultReasonings.get('model-with-default'), 'low')
      assert.equal(profile.modelDefaultReasonings.has('model-fallback-provider'), false)

      // 2. Strict validation rejects unsupported defaultReasoning or defaultReasoning on non-reasoning models.
      assert.throws(() => mod.resolveProfiles({
        'bad-default-gw': {
          api: 'openai-completions',
          baseURL,
          models: [
            {
              id: 'm-limited',
              contextWindow: 32768,
              maxTokens: 4096,
              reasoningEfforts: { off: null, low: 'low' },
              defaultReasoning: 'xhigh',
            },
          ],
        },
      }, 'strict'), /defaultReasoning "xhigh" is not supported/)

      assert.throws(() => mod.resolveProfiles({
        'bad-non-reasoning-gw': {
          api: 'openai-completions',
          baseURL,
          models: [
            {
              id: 'm-off',
              contextWindow: 32768,
              maxTokens: 4096,
              reasoningEfforts: false,
              defaultReasoning: 'low',
            },
          ],
        },
      }, 'strict'), /reasoning disabled/)

      // Deferred validation safely ignores unsupported defaultReasoning instead of silently dispatching it.
      const deferredProfiles = mod.resolveProfiles({
        'deferred-gw': {
          api: 'openai-completions',
          baseURL,
          models: [
            {
              id: 'm-limited',
              contextWindow: 32768,
              maxTokens: 4096,
              reasoningEfforts: { off: null, low: 'low' },
              defaultReasoning: 'xhigh',
            },
          ],
        },
      }, 'deferred')
      assert.equal(deferredProfiles.get('deferred-gw').modelDefaultReasonings.has('m-limited'), false)

      // 3. Adapter.resolveModel exposes model defaultReasoning over provider default, falling back to provider default.
      const adapter = new mod.PiAiAdapter({
        profiles: () => resolvedProfiles,
        resolveApiKey: async () => 'test-key-local',
        auth: {
          credentials: {
            get: async () => undefined,
            set: async () => {},
            delete: async () => {},
            list: async () => [],
          },
          authContext: { env: {}, fetch: globalThis.fetch },
        },
      })

      const infoWithDefault = await adapter.resolveModel('reasoning-gw', 'model-with-default')
      assert.equal(infoWithDefault.reasoning?.defaultEffort, 'low')

      const infoFallback = await adapter.resolveModel('reasoning-gw', 'model-fallback-provider')
      assert.equal(infoFallback.reasoning?.defaultEffort, 'high')

      const infoNonReasoning = await adapter.resolveModel('reasoning-gw', 'model-non-reasoning')
      assert.equal(infoNonReasoning.reasoning, undefined)

      // 4. buildPiOptions priority chain: explicit > modelDefaultReasoning > provider.reasoning.
      const piOptsModelDefault = mod.buildPiOptions(
        { provider: 'reasoning-gw', model: 'model-with-default' },
        profile,
        { id: 'model-with-default', baseUrl: baseURL },
        undefined,
        'test-key-local',
        undefined,
        undefined,
      )
      assert.equal(piOptsModelDefault.reasoning, 'low')

      const piOptsExplicit = mod.buildPiOptions(
        { provider: 'reasoning-gw', model: 'model-with-default', reasoningEffort: 'high' },
        profile,
        { id: 'model-with-default', baseUrl: baseURL },
        undefined,
        'test-key-local',
        undefined,
        undefined,
      )
      assert.equal(piOptsExplicit.reasoning, 'high')

      const piOptsFallback = mod.buildPiOptions(
        { provider: 'reasoning-gw', model: 'model-fallback-provider' },
        profile,
        { id: 'model-fallback-provider', baseUrl: baseURL },
        undefined,
        'test-key-local',
        undefined,
        undefined,
      )
      assert.equal(piOptsFallback.reasoning, 'high')

      // 5. Wire-level HTTP stream verifies model default, explicit override (including 'off'), and provider fallback.
      async function runStream(model, reasoningEffort) {
        for await (const _chunk of adapter.stream({
          provider: 'reasoning-gw',
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) {}
      }

      await runStream('model-with-default', undefined)
      await runStream('model-with-default', 'high')
      await runStream('model-with-default', 'off')
      await runStream('model-fallback-provider', undefined)

      assert.equal(captured.length, 4)
      assert.equal(captured[0].body?.chat_template_kwargs?.enable_thinking, true)
      assert.equal(captured[0].body?.chat_template_kwargs?.reasoning_effort, 'low')
      assert.equal(captured[1].body?.chat_template_kwargs?.enable_thinking, true)
      assert.equal(captured[1].body?.chat_template_kwargs?.reasoning_effort, 'high')
      assert.equal(captured[2].body?.chat_template_kwargs?.enable_thinking, false)
      assert.equal('reasoning_effort' in (captured[2].body?.chat_template_kwargs ?? {}), false)
      assert.equal(captured[3].body?.chat_template_kwargs?.enable_thinking, true)
      assert.equal(captured[3].body?.chat_template_kwargs?.reasoning_effort, 'high')
    } finally {
      if (server) {
        await new Promise((resolveClose) => server.close(resolveClose))
      }
      sandbox.cleanup()
    }
  })
})

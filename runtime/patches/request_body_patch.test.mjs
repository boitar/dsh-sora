import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { stripTypeScriptTypes } from 'node:module'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PATCH_PATH = join(__dirname, '0001-llm-pi-ai-request-body-patch.patch')
const GATEWAYS_PATH = join(__dirname, '..', 'presets', 'gateways.json')

/**
 * Extract the pure requestBodyPatch helper implementation directly from the
 * unified diff so tests exercise the exact code shipped inside the patch.
 */
function loadPatchedRuntime() {
  const patchText = readFileSync(PATCH_PATH, 'utf8')
  const catalogSection = patchText.split('diff --git a/packages/llm/llm-pi-ai/src/config.ts')[0]
  assert.ok(catalogSection.includes('export function applyRequestBodyPatch'), 'patch must export applyRequestBodyPatch')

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
  assert.ok(tsSource.includes('applyRequestBodyPatch'), 'failed to extract helper source from patch')

  // Convert to executable JS by stripping TS types and exporting via Function return.
  const jsSource = stripTypeScriptTypes(tsSource, { mode: 'strip' })
    .replace(/\bexport\s+/g, '')
  const factory = new Function(`"use strict";\n${jsSource}\nreturn { parseRequestBodyPatchPath, applyRequestBodyPatch };`)
  return factory()
}

const { parseRequestBodyPatchPath, applyRequestBodyPatch } = loadPatchedRuntime()
const gatewaysCatalog = JSON.parse(readFileSync(GATEWAYS_PATH, 'utf8'))

describe('0001-llm-pi-ai-request-body-patch.patch structure', () => {
  it('patches catalog.ts, config.ts, and adapter.ts cleanly', () => {
    const patchText = readFileSync(PATCH_PATH, 'utf8')
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/catalog.ts b/packages/llm/llm-pi-ai/src/catalog.ts'))
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/config.ts b/packages/llm/llm-pi-ai/src/config.ts'))
    assert.ok(patchText.includes('diff --git a/packages/llm/llm-pi-ai/src/adapter.ts b/packages/llm/llm-pi-ai/src/adapter.ts'))
    assert.ok(patchText.includes('onPayload: (payload: unknown) => applyRequestBodyPatch'))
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

/**
 * `llm/stream` waterfall interceptor, deep frozen-request cloner, JSON-leaf
 * tool-argument redactor, block short-circuit stream, Go redact-helper IPC
 * integration with graceful pure-TS fallback, and zero-side-effect preview
 * engine for `@dsh-sora/dsh-privacy-mask`.
 *
 * @module @dsh-sora/dsh-privacy-mask/interceptor
 */

import { createHmac, randomBytes } from 'node:crypto'
import type { MaskAction, PrivacyMaskConfig, PrivacyMaskConfigStore } from './config.ts'
import { scanText, type DetectionMatch, type DetectionSource, type ScanTextOptions } from './detector.ts'
import {
  buildHelperConfigurePayload,
  type RedactHelperClient,
  type RedactHelperScanItem,
  type RedactHelperScanMaskResult,
} from './helper-client.ts'
import { escapeJsonStringContent, wrapRestoringStream, type StreamChunkLike } from './stream-restorer.ts'
import {
  buildSafeHeadPreview,
  MAX_SNIPPET_CHARS,
  normalizeSessionKey,
  type AuditHitMetadata,
  type SessionVault,
} from './vault.ts'

export const PRIVACY_MASK_BLOCKED_CODE = 'PRIVACY_MASK_BLOCKED'
export const PRIVACY_MASK_CHANGED_EVENT = 'dsh-sora/privacy-mask-changed'

export interface GenerateOptionsLike {
  readonly provider: string
  readonly model: string
  readonly messages: readonly RequestMessageLike[]
  readonly system?: string
  readonly sessionId?: string
  readonly purpose?: string
  readonly [key: string]: unknown
}

export interface RequestMessageLike {
  readonly role: string
  readonly content: readonly ContentBlockLike[] | string
  readonly [key: string]: unknown
}

export interface ContentBlockLike {
  readonly type: string
  readonly text?: string
  readonly arguments?: string
  readonly name?: string
  readonly path?: string
  readonly content?: string | readonly ContentBlockLike[]
  readonly attachment?: Readonly<Record<string, unknown>>
  readonly [key: string]: unknown
}

export interface PreviewHitItem {
  readonly start: number
  readonly end: number
  readonly kind: string
  readonly placeholder: string
  readonly shape?: boolean
  readonly headPreview: string
  readonly length: number
  readonly by: DetectionSource
  readonly action: MaskAction
}

export interface PreviewResult {
  readonly original: string
  readonly masked: string
  readonly blocked: boolean
  readonly rulesOnly?: boolean
  readonly maskedCount: number
  readonly warnCount: number
  readonly blockCount: number
  readonly hits: readonly PreviewHitItem[]
}

interface HitAccumulatorEntry {
  readonly kind: string
  readonly placeholder: string
  readonly shape?: boolean
  readonly headPreview: string
  readonly length: number
  count: number
  readonly by: DetectionSource
  action: MaskAction
}

interface RedactionContext {
  readonly config: PrivacyMaskConfig
  readonly scanOptions?: ScanTextOptions
  readonly intern: (kind: string, raw: string) => string
  readonly hitMap: Map<string, HitAccumulatorEntry>
  readonly rawByPlaceholder: Record<string, string>
  readonly originalSnippets: string[]
  readonly maskedSnippets: string[]
  maskedCount: number
  warnCount: number
  blockedKinds: Set<string>
}

function actionSeverity(a: MaskAction): number {
  if (a === 'block') return 3
  if (a === 'warn') return 2
  return 1
}

function redactPlainText(text: string, rctx: RedactionContext, captureSnippet: boolean = true): string {
  if (!text) return text
  const matches = scanText(text, rctx.config, rctx.scanOptions)
  if (matches.length === 0) return text

  let cursor = 0
  let out = ''
  for (const m of matches) {
    out += text.slice(cursor, m.start)
    const placeholder = rctx.intern(m.kind, m.raw)
    out += placeholder
    cursor = m.end

    if (m.action === 'block') {
      rctx.blockedKinds.add(m.kind)
    } else if (m.action === 'warn') {
      rctx.warnCount += 1
      rctx.maskedCount += 1
    } else {
      rctx.maskedCount += 1
    }

    rctx.rawByPlaceholder[placeholder] = m.raw
    const existing = rctx.hitMap.get(placeholder)
    if (existing) {
      existing.count += 1
      if (actionSeverity(m.action) > actionSeverity(existing.action)) {
        existing.action = m.action
      }
    } else {
      rctx.hitMap.set(placeholder, {
        kind: m.kind,
        placeholder,
        headPreview: buildSafeHeadPreview(m.raw),
        length: m.raw.length,
        count: 1,
        by: m.by,
        action: m.action,
      })
    }
  }
  out += text.slice(cursor)

  if (captureSnippet && rctx.originalSnippets.join('\n').length < MAX_SNIPPET_CHARS) {
    const { origSnippet, maskedSnippet } = extractHitContextWindow(text, out)
    rctx.originalSnippets.push(origSnippet)
    rctx.maskedSnippets.push(maskedSnippet)
  }
  return out
}

const CONTEXT_WINDOW_RADIUS = 120

/**
 * Extract a concise context window around the first differing region so long
 * system prompts never bury the matched hits in the Audit Detail diff preview.
 */
function extractHitContextWindow(
  original: string,
  masked: string,
): { readonly origSnippet: string; readonly maskedSnippet: string } {
  if (original.length <= 420 && masked.length <= 420) {
    return { origSnippet: original, maskedSnippet: masked }
  }
  // Find first and last diff offset between original and masked
  let prefix = 0
  const minLen = Math.min(original.length, masked.length)
  while (prefix < minLen && original.charCodeAt(prefix) === masked.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    original.charCodeAt(original.length - 1 - suffix) === masked.charCodeAt(masked.length - 1 - suffix)
  ) {
    suffix += 1
  }
  const origStart = Math.max(0, prefix - CONTEXT_WINDOW_RADIUS)
  const origEnd = Math.min(original.length, Math.max(prefix, original.length - suffix) + CONTEXT_WINDOW_RADIUS)
  const maskStart = Math.max(0, prefix - CONTEXT_WINDOW_RADIUS)
  const maskEnd = Math.min(masked.length, Math.max(prefix, masked.length - suffix) + CONTEXT_WINDOW_RADIUS)

  const lead = origStart > 0 ? '…' : ''
  const origTrail = origEnd < original.length ? '…' : ''
  const maskTrail = maskEnd < masked.length ? '…' : ''
  return {
    origSnippet: `${lead}${original.slice(origStart, origEnd)}${origTrail}`.slice(0, MAX_SNIPPET_CHARS),
    maskedSnippet: `${lead}${masked.slice(maskStart, maskEnd)}${maskTrail}`.slice(0, MAX_SNIPPET_CHARS),
  }
}

/**
 * Recursively scan and mask ONLY JSON string leaf values (never object keys).
 */
function redactJsonLeaves(value: unknown, rctx: RedactionContext): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === 'string') {
    const next = redactPlainText(value, rctx)
    return { value: next, changed: next !== value }
  }
  if (Array.isArray(value)) {
    let changed = false
    const nextArr = value.map((item) => {
      const res = redactJsonLeaves(item, rctx)
      if (res.changed) changed = true
      return res.value
    })
    return { value: changed ? nextArr : value, changed }
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    let changed = false
    const nextObj: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      const res = redactJsonLeaves(v, rctx)
      if (res.changed) changed = true
      nextObj[k] = res.value
    }
    return { value: changed ? nextObj : value, changed }
  }
  return { value, changed: false }
}

function redactToolCallArguments(rawArgs: string, rctx: RedactionContext): string {
  if (!rawArgs) return rawArgs
  try {
    const parsed = JSON.parse(rawArgs) as unknown
    const res = redactJsonLeaves(parsed, rctx)
    return res.changed ? JSON.stringify(res.value) : rawArgs
  } catch {
    // Malformed JSON fallback: escape placeholders safely
    const matches = scanText(rawArgs, rctx.config, rctx.scanOptions)
    if (matches.length === 0) return rawArgs
    let cursor = 0
    let out = ''
    for (const m of matches) {
      out += rawArgs.slice(cursor, m.start)
      const placeholder = rctx.intern(m.kind, m.raw)
      out += escapeJsonStringContent(placeholder)
      cursor = m.end
      if (m.action === 'block') rctx.blockedKinds.add(m.kind)
      else if (m.action === 'warn') { rctx.warnCount += 1; rctx.maskedCount += 1 }
      else rctx.maskedCount += 1
      rctx.rawByPlaceholder[placeholder] = m.raw
      const existing = rctx.hitMap.get(placeholder)
      if (existing) existing.count += 1
      else {
        rctx.hitMap.set(placeholder, {
          kind: m.kind,
          placeholder,
          headPreview: buildSafeHeadPreview(m.raw),
          length: m.raw.length,
          count: 1,
          by: m.by,
          action: m.action,
        })
      }
    }
    out += rawArgs.slice(cursor)
    return out
  }
}

function redactContentBlock(block: ContentBlockLike, rctx: RedactionContext): ContentBlockLike {
  if (!block || typeof block !== 'object') return block

  // Never touch image binary or ImageAttachmentRef
  if (block.type === 'image') {
    return block
  }

  if (block.type === 'text' || block.type === 'reasoning') {
    if (typeof block.text !== 'string') return block
    const nextText = redactPlainText(block.text, rctx)
    return nextText === block.text ? block : { ...block, text: nextText }
  }

  if (block.type === 'tool-call') {
    if (typeof block.arguments !== 'string') return block
    const nextArgs = redactToolCallArguments(block.arguments, rctx)
    return nextArgs === block.arguments ? block : { ...block, arguments: nextArgs }
  }

  if (block.type === 'tool-result') {
    let changed = false
    let nextContent = block.content
    if (typeof block.content === 'string') {
      const masked = redactPlainText(block.content, rctx)
      if (masked !== block.content) {
        nextContent = masked
        changed = true
      }
    } else if (Array.isArray(block.content)) {
      const mapped = block.content.map((inner) => {
        const res = redactContentBlock(inner, rctx)
        if (res !== inner) changed = true
        return res
      })
      if (changed) nextContent = mapped
    }
    let nextText = block.text
    if (typeof block.text === 'string') {
      const masked = redactPlainText(block.text, rctx)
      if (masked !== block.text) {
        nextText = masked
        changed = true
      }
    }
    if (!changed) return block
    return {
      ...block,
      ...(nextContent !== undefined ? { content: nextContent } : {}),
      ...(nextText !== undefined ? { text: nextText } : {}),
    }
  }

  if (block.type === 'file') {
    let changed = false
    let nextPath = block.path
    if (typeof block.path === 'string') {
      const masked = redactPlainText(block.path, rctx)
      if (masked !== block.path) {
        nextPath = masked
        changed = true
      }
    }
    let nextText = block.text
    if (typeof block.text === 'string') {
      const masked = redactPlainText(block.text, rctx)
      if (masked !== block.text) {
        nextText = masked
        changed = true
      }
    }
    let nextAttachment = block.attachment
    if (block.attachment && typeof block.attachment === 'object') {
      let attChanged = false
      const clonedAtt: Record<string, unknown> = { ...block.attachment }
      if (typeof clonedAtt.name === 'string') {
        const maskedName = redactPlainText(clonedAtt.name, rctx)
        if (maskedName !== clonedAtt.name) {
          clonedAtt.name = maskedName
          attChanged = true
        }
      }
      if (typeof clonedAtt.path === 'string') {
        const maskedAttPath = redactPlainText(clonedAtt.path, rctx)
        if (maskedAttPath !== clonedAtt.path) {
          clonedAtt.path = maskedAttPath
          attChanged = true
        }
      }
      if (attChanged) {
        nextAttachment = clonedAtt
        changed = true
      }
    }
    if (!changed) return block
    return {
      ...block,
      ...(nextPath !== undefined ? { path: nextPath } : {}),
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(nextAttachment !== undefined ? { attachment: nextAttachment } : {}),
    }
  }

  return block
}

function redactMessage(msg: RequestMessageLike, rctx: RedactionContext): RequestMessageLike {
  if (!msg || typeof msg !== 'object') return msg
  if (typeof msg.content === 'string') {
    const next = redactPlainText(msg.content, rctx)
    return next === msg.content ? msg : { ...msg, content: next }
  }
  if (!Array.isArray(msg.content)) return msg
  let changed = false
  const nextBlocks = msg.content.map((block) => {
    const next = redactContentBlock(block, rctx)
    if (next !== block) changed = true
    return next
  })
  return changed ? { ...msg, content: nextBlocks } : msg
}

// ── Two-phase Collect / Apply Helpers for Single-RPC Go Helper Batching ──────

interface CollectedTextSlot {
  readonly id: string
  readonly original: string
}

function collectAndApplyOptions(
  options: GenerateOptionsLike,
  replacements: ReadonlyMap<string, string> | null,
): {
  readonly items: RedactHelperScanItem[]
  readonly nextOptions: GenerateOptionsLike
  readonly changed: boolean
  readonly originalSnippets: string[]
  readonly maskedSnippets: string[]
} {
  let seq = 0
  const items: RedactHelperScanItem[] = []
  const originalSnippets: string[] = []
  const maskedSnippets: string[] = []
  let snippetLen = 0
  let anyChanged = false

  const visitText = (text: string): string => {
    if (!text) return text
    const id = `s${seq++}`
    if (!replacements) {
      items.push({ id, text })
      return text
    }
    const next = replacements.get(id)
    if (next !== undefined && next !== text) {
      anyChanged = true
      if (snippetLen < MAX_SNIPPET_CHARS) {
        const { origSnippet, maskedSnippet } = extractHitContextWindow(text, next)
        originalSnippets.push(origSnippet)
        maskedSnippets.push(maskedSnippet)
        snippetLen += origSnippet.length
      }
      return next
    }
    return text
  }

  const visitJsonLeaves = (value: unknown): { readonly value: unknown; readonly changed: boolean } => {
    if (typeof value === 'string') {
      const next = visitText(value)
      return { value: next, changed: next !== value }
    }
    if (Array.isArray(value)) {
      let c = false
      const out = value.map((item) => {
        const res = visitJsonLeaves(item)
        if (res.changed) c = true
        return res.value
      })
      return { value: c ? out : value, changed: c }
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      let c = false
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj)) {
        const res = visitJsonLeaves(v)
        if (res.changed) c = true
        out[k] = res.value
      }
      return { value: c ? out : value, changed: c }
    }
    return { value, changed: false }
  }

  const visitToolArgs = (rawArgs: string): string => {
    if (!rawArgs) return rawArgs
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      const res = visitJsonLeaves(parsed)
      return res.changed ? JSON.stringify(res.value) : rawArgs
    } catch {
      return visitText(rawArgs)
    }
  }

  const visitBlock = (block: ContentBlockLike): ContentBlockLike => {
    if (!block || typeof block !== 'object') return block
    if (block.type === 'image') return block

    if (block.type === 'text' || block.type === 'reasoning') {
      if (typeof block.text !== 'string') return block
      const nextText = visitText(block.text)
      return nextText === block.text ? block : { ...block, text: nextText }
    }

    if (block.type === 'tool-call') {
      if (typeof block.arguments !== 'string') return block
      const nextArgs = visitToolArgs(block.arguments)
      return nextArgs === block.arguments ? block : { ...block, arguments: nextArgs }
    }

    if (block.type === 'tool-result') {
      let c = false
      let nextContent = block.content
      if (typeof block.content === 'string') {
        const m = visitText(block.content)
        if (m !== block.content) {
          nextContent = m
          c = true
        }
      } else if (Array.isArray(block.content)) {
        const mapped = block.content.map((inner) => {
          const r = visitBlock(inner)
          if (r !== inner) c = true
          return r
        })
        if (c) nextContent = mapped
      }
      let nextText = block.text
      if (typeof block.text === 'string') {
        const m = visitText(block.text)
        if (m !== block.text) {
          nextText = m
          c = true
        }
      }
      if (!c) return block
      return {
        ...block,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
        ...(nextText !== undefined ? { text: nextText } : {}),
      }
    }

    if (block.type === 'file') {
      let c = false
      let nextPath = block.path
      if (typeof block.path === 'string') {
        const m = visitText(block.path)
        if (m !== block.path) {
          nextPath = m
          c = true
        }
      }
      let nextText = block.text
      if (typeof block.text === 'string') {
        const m = visitText(block.text)
        if (m !== block.text) {
          nextText = m
          c = true
        }
      }
      let nextAttachment = block.attachment
      if (block.attachment && typeof block.attachment === 'object') {
        let attChanged = false
        const clonedAtt: Record<string, unknown> = { ...block.attachment }
        if (typeof clonedAtt.name === 'string') {
          const m = visitText(clonedAtt.name)
          if (m !== clonedAtt.name) {
            clonedAtt.name = m
            attChanged = true
          }
        }
        if (typeof clonedAtt.path === 'string') {
          const m = visitText(clonedAtt.path)
          if (m !== clonedAtt.path) {
            clonedAtt.path = m
            attChanged = true
          }
        }
        if (attChanged) {
          nextAttachment = clonedAtt
          c = true
        }
      }
      if (!c) return block
      return {
        ...block,
        ...(nextPath !== undefined ? { path: nextPath } : {}),
        ...(nextText !== undefined ? { text: nextText } : {}),
        ...(nextAttachment !== undefined ? { attachment: nextAttachment } : {}),
      }
    }

    return block
  }

  let nextSystem = options.system
  if (typeof options.system === 'string') {
    nextSystem = visitText(options.system)
  }

  const origMessages = Array.isArray(options.messages) ? options.messages : []
  const nextMessages = origMessages.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg
    if (typeof msg.content === 'string') {
      const next = visitText(msg.content)
      return next === msg.content ? msg : { ...msg, content: next }
    }
    if (!Array.isArray(msg.content)) return msg
    let c = false
    const nextBlocks = msg.content.map((b: ContentBlockLike) => {
      const next = visitBlock(b)
      if (next !== b) c = true
      return next
    })
    return c ? { ...msg, content: nextBlocks } : msg
  })

  const nextOptions: GenerateOptionsLike = anyChanged
    ? {
        ...options,
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
        messages: nextMessages,
      }
    : options

  return { items, nextOptions, changed: anyChanged, originalSnippets, maskedSnippets }
}

/**
 * Resolve whether masking is active for a specific LLM call.
 * Precedence: per-session override (`on`/`off`) > provider exemption (`unmaskedProviders`) > global `config.enabled`.
 */
export function isMaskingEffective(
  config: PrivacyMaskConfig,
  vault: SessionVault,
  provider: string,
  sessionId?: string,
): { readonly active: boolean; readonly reason: 'session-on' | 'session-off' | 'provider-exempt' | 'global-on' | 'global-off' } {
  const override = vault.getSessionOverride(sessionId)
  if (override === 'off') return { active: false, reason: 'session-off' }
  if (override === 'on') return { active: true, reason: 'session-on' }
  if (provider && config.unmaskedProviders.includes(provider)) {
    return { active: false, reason: 'provider-exempt' }
  }
  return config.enabled
    ? { active: true, reason: 'global-on' }
    : { active: false, reason: 'global-off' }
}

/**
 * Pure in-memory synchronous preview calculation (fallback when Go helper is unavailable).
 * Zero mutation to `SessionVault`, zero disk writes, zero side effects.
 */
export function previewText(
  text: string,
  config: PrivacyMaskConfig,
  options?: ScanTextOptions,
): PreviewResult {
  const matches: DetectionMatch[] = scanText(text, config, options)
  if (matches.length === 0) {
    return {
      original: text,
      masked: text,
      blocked: false,
      rulesOnly: true,
      maskedCount: 0,
      warnCount: 0,
      blockCount: 0,
      hits: [],
    }
  }
  const ephemeralSalt = randomBytes(32)
  const cache = new Map<string, string>()
  const internLocal = (kind: string, raw: string): string => {
    const key = `${kind}\u0000${raw}`
    const existing = cache.get(key)
    if (existing) return existing
    const hex8 = createHmac('sha256', ephemeralSalt)
      .update(kind)
      .update('\u0000')
      .update(raw)
      .digest('hex')
      .slice(0, 8)
    const ph = `{{${kind}_${hex8}}}`
    cache.set(key, ph)
    return ph
  }

  let cursor = 0
  let masked = ''
  let maskedCount = 0
  let warnCount = 0
  let blockCount = 0
  const hits: PreviewHitItem[] = []

  for (const m of matches) {
    masked += text.slice(cursor, m.start)
    const placeholder = internLocal(m.kind, m.raw)
    masked += placeholder
    cursor = m.end
    if (m.action === 'block') blockCount += 1
    else if (m.action === 'warn') { warnCount += 1; maskedCount += 1 }
    else maskedCount += 1
    hits.push({
      start: m.start,
      end: m.end,
      kind: m.kind,
      placeholder,
      headPreview: buildSafeHeadPreview(m.raw),
      length: m.raw.length,
      by: m.by,
      action: m.action,
    })
  }
  masked += text.slice(cursor)

  return {
    original: text,
    masked,
    blocked: blockCount > 0,
    rulesOnly: true,
    maskedCount,
    warnCount,
    blockCount,
    hits,
  }
}

/**
 * Preview text using the Go redact helper when available (so `keepKeyForm`,
 * Magpie rules, and optional AstrLink Guard model are reflected accurately),
 * gracefully falling back to pure-TS `previewText` when unavailable.
 */
export async function previewTextAsync(
  text: string,
  config: PrivacyMaskConfig,
  options: {
    readonly configStore: PrivacyMaskConfigStore
    readonly helperClient?: RedactHelperClient
  },
): Promise<PreviewResult> {
  const { configStore, helperClient } = options
  if (helperClient && helperClient.isConfigured && !helperClient.isClosed) {
    try {
      const resolvedModelDir = configStore.getResolvedModelDir(config.localModel.modelDir)
      const configOverride = buildHelperConfigurePayload(
        config,
        configStore.getAllowHmacKeyHex(),
        resolvedModelDir,
      )
      const res = await helperClient.scanMask({
        sessionId: '__preview__',
        items: [{ id: '0', text }],
        preview: true,
        configOverride,
      })
      const masked = res.items[0]?.text ?? text
      let maskedCount = 0
      let warnCount = 0
      let blockCount = 0
      const hits: PreviewHitItem[] = res.hits.map((h) => {
        const action: MaskAction = h.action === 'block' || h.action === 'warn' ? h.action : 'mask'
        if (action === 'block') blockCount += 1
        else if (action === 'warn') { warnCount += 1; maskedCount += 1 }
        else maskedCount += 1
        const headPreview = h.head ? `${h.head} (${h.len})` : `*** (${h.len})`
        return {
          start: 0,
          end: 0,
          kind: h.kind,
          placeholder: h.placeholder,
          ...(h.shape ? { shape: true } : {}),
          headPreview,
          length: h.len,
          by: h.by || 'rule',
          action,
        }
      })
      return {
        original: text,
        masked,
        blocked: res.blockedKinds.length > 0 || blockCount > 0,
        rulesOnly: res.rulesOnly,
        maskedCount,
        warnCount,
        blockCount,
        hits,
      }
    } catch {
      // Graceful fallback to pure-TS preview engine
    }
  }
  return previewText(text, config, {
    computeAllowHash: (raw) => configStore.computeAllowHash(raw),
  })
}

async function* createBlockedErrorStream<TChunk extends StreamChunkLike>(
  kinds: readonly string[],
): AsyncGenerator<TChunk> {
  const kindList = kinds.join(', ')
  yield {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: PRIVACY_MASK_BLOCKED_CODE,
        message: `隐私脱敏已拦截本次请求：检测到禁止发送的敏感类别（${kindList}）。请在「设置 › 隐私脱敏」调整处置策略或移除敏感内容后重试。 / Privacy Mask blocked this request: detected blocked sensitive category (${kindList}).`,
      },
    },
  } as unknown as TChunk
}

export interface PrivacyMaskInterceptorOptions {
  readonly configStore: PrivacyMaskConfigStore
  readonly vault: SessionVault
  readonly helperClient?: RedactHelperClient
  readonly onAuditChanged?: (sessionId: string) => void
}

export type LlmStreamListener = (
  options: GenerateOptionsLike,
  next: (overrideOptions?: GenerateOptionsLike) => AsyncIterable<StreamChunkLike>,
) => AsyncIterable<StreamChunkLike>

function runSyncTsFallback(
  options: GenerateOptionsLike,
  next: (overrideOptions?: GenerateOptionsLike) => AsyncIterable<StreamChunkLike>,
  config: PrivacyMaskConfig,
  configStore: PrivacyMaskConfigStore,
  vault: SessionVault,
  onAuditChanged: ((sessionId: string) => void) | undefined,
): AsyncIterable<StreamChunkLike> {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
  const provider = typeof options.provider === 'string' ? options.provider : ''
  const model = typeof options.model === 'string' ? options.model : ''
  const purpose = typeof options.purpose === 'string' && options.purpose.length > 0 ? options.purpose : 'chat'

  const rctx: RedactionContext = {
    config,
    scanOptions: { computeAllowHash: (raw) => configStore.computeAllowHash(raw) },
    intern: (kind, raw) => vault.intern(sessionId, kind, raw),
    hitMap: new Map<string, HitAccumulatorEntry>(),
    rawByPlaceholder: Object.create(null) as Record<string, string>,
    originalSnippets: [],
    maskedSnippets: [],
    maskedCount: 0,
    warnCount: 0,
    blockedKinds: new Set<string>(),
  }

  let changed = false
  let nextSystem = options.system
  if (typeof options.system === 'string') {
    const maskedSys = redactPlainText(options.system, rctx)
    if (maskedSys !== options.system) {
      nextSystem = maskedSys
      changed = true
    }
  }

  const origMessages = Array.isArray(options.messages) ? options.messages : []
  const nextMessages = origMessages.map((msg) => {
    const redacted = redactMessage(msg, rctx)
    if (redacted !== msg) changed = true
    return redacted
  })

  const hits: AuditHitMetadata[] = [...rctx.hitMap.values()].map((h) => ({
    kind: h.kind,
    placeholder: h.placeholder,
    headPreview: h.headPreview,
    length: h.length,
    count: h.count,
    by: h.by,
    action: h.action,
  }))

  const rulesOnlyFlag = config.localModel.enabled ? true : undefined

  if (rctx.blockedKinds.size > 0) {
    const blockedList = [...rctx.blockedKinds].sort()
    vault.recordRequest({
      sessionId,
      provider,
      model,
      purpose,
      blocked: true,
      blockReason: blockedList.join(', '),
      rulesOnly: rulesOnlyFlag,
      maskedCount: rctx.maskedCount,
      warnCount: rctx.warnCount,
      hits,
      originalPreview: rctx.originalSnippets.join('\n---\n'),
      maskedPreview: rctx.maskedSnippets.join('\n---\n'),
      rawByPlaceholder: rctx.rawByPlaceholder,
    })
    onAuditChanged?.(normalizeSessionKey(sessionId))
    return createBlockedErrorStream(blockedList)
  }

  let recordId: string | null = null
  if (hits.length > 0) {
    const rec = vault.recordRequest({
      sessionId,
      provider,
      model,
      purpose,
      blocked: false,
      rulesOnly: rulesOnlyFlag,
      maskedCount: rctx.maskedCount,
      warnCount: rctx.warnCount,
      hits,
      originalPreview: rctx.originalSnippets.join('\n---\n'),
      maskedPreview: rctx.maskedSnippets.join('\n---\n'),
      rawByPlaceholder: rctx.rawByPlaceholder,
    })
    recordId = rec.id
    onAuditChanged?.(normalizeSessionKey(sessionId))
  }

  const upstreamStream = changed
    ? next({
        ...options,
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
        messages: nextMessages,
      })
    : next()

  if (hits.length === 0 && vault.sessionEntryCount(sessionId) === 0) {
    return upstreamStream
  }

  return wrapRestoringStream(upstreamStream, vault, sessionId, (stats) => {
    if (recordId) {
      if (stats.putBackCount > 0 || stats.unresolvedCount > 0) {
        vault.updateStreamStats(recordId, stats.putBackCount, stats.unresolvedCount)
      }
      onAuditChanged?.(normalizeSessionKey(sessionId))
    } else if (stats.putBackCount > 0 || stats.unresolvedCount > 0) {
      const rec = vault.recordRequest({
        sessionId,
        provider,
        model,
        purpose,
        blocked: false,
        maskedCount: 0,
        warnCount: 0,
        hits: [],
        originalPreview: '',
        maskedPreview: '',
        rawByPlaceholder: {},
      })
      vault.updateStreamStats(rec.id, stats.putBackCount, stats.unresolvedCount)
      onAuditChanged?.(normalizeSessionKey(sessionId))
    }
  })
}

function summarizeHelperHits(
  res: RedactHelperScanMaskResult,
): {
  readonly hits: AuditHitMetadata[]
  readonly maskedCount: number
  readonly warnCount: number
} {
  const hitMap = new Map<string, HitAccumulatorEntry>()
  let maskedCount = 0
  let warnCount = 0

  for (const h of res.hits) {
    const action: MaskAction = h.action === 'block' || h.action === 'warn' ? h.action : 'mask'
    if (action === 'warn') {
      warnCount += 1
      maskedCount += 1
    } else if (action === 'mask') {
      maskedCount += 1
    }
    const rawVal = res.phToRaw[h.placeholder]
    const headPreview = rawVal
      ? buildSafeHeadPreview(rawVal)
      : (h.head ? `${h.head} (${h.len})` : `*** (${h.len})`)

    const existing = hitMap.get(h.placeholder)
    if (existing) {
      existing.count += 1
      if (actionSeverity(action) > actionSeverity(existing.action)) {
        existing.action = action
      }
    } else {
      hitMap.set(h.placeholder, {
        kind: h.kind,
        placeholder: h.placeholder,
        ...(h.shape ? { shape: true } : {}),
        headPreview,
        length: h.len,
        count: 1,
        by: h.by || 'rule',
        action,
      })
    }
  }

  const hits: AuditHitMetadata[] = [...hitMap.values()].map((h) => ({
    kind: h.kind,
    placeholder: h.placeholder,
    ...(h.shape ? { shape: true } : {}),
    headPreview: h.headPreview,
    length: h.length,
    count: h.count,
    by: h.by,
    action: h.action,
  }))

  return { hits, maskedCount, warnCount }
}

/**
 * Create the `llm/stream` waterfall listener that performs:
 * 1. Effective policy evaluation (session override > provider exemption > global toggle)
 * 2. Single-RPC Go Helper batch redaction (with automatic pure-TS fallback when helper is unavailable)
 * 3. Deep-cloned request redaction (safe on deep-frozen `GenerateOptions`)
 * 4. Zero-network short-circuit when any hit has `action === 'block'`
 * 5. Forwarding `next(redactedOptions)` and zero-IPC streaming bidirectional restoration
 */
export function createLlmStreamInterceptor(opts: PrivacyMaskInterceptorOptions): LlmStreamListener {
  const { configStore, vault, helperClient, onAuditChanged } = opts

  return (options, next) => {
    const config = configStore.getConfig()
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
    const provider = typeof options.provider === 'string' ? options.provider : ''
    const model = typeof options.model === 'string' ? options.model : ''
    const purpose = typeof options.purpose === 'string' && options.purpose.length > 0 ? options.purpose : 'chat'

    const eff = isMaskingEffective(config, vault, provider, sessionId)
    if (!eff.active) {
      return next()
    }

    // Pure-TS fast path when Go redact helper is not configured
    if (!helperClient || !helperClient.isConfigured || helperClient.isClosed) {
      return runSyncTsFallback(options, next, config, configStore, vault, onAuditChanged)
    }

    // Async generator path backed by persistent Go redact helper (single RPC per request)
    return (async function* helperBackedStream(): AsyncGenerator<StreamChunkLike> {
      const collected = collectAndApplyOptions(options, null)
      let helperRes: RedactHelperScanMaskResult | null = null
      try {
        const resolvedModelDir = configStore.getResolvedModelDir()
        helperClient.setDesiredConfig(
          buildHelperConfigurePayload(config, configStore.getAllowHmacKeyHex(), resolvedModelDir),
        )
        helperRes = await helperClient.scanMask({
          sessionId: normalizeSessionKey(sessionId),
          items: collected.items,
          override: vault.getSessionOverride(sessionId),
        })
      } catch {
        // Graceful fallback to pure-TS engine if helper fails transiently
        yield* runSyncTsFallback(options, next, config, configStore, vault, onAuditChanged)
        return
      }

      if (helperRes.phToRaw && Object.keys(helperRes.phToRaw).length > 0) {
        vault.registerPlaceholders(sessionId, helperRes.phToRaw)
      }

      const replMap = new Map<string, string>()
      for (const item of helperRes.items) {
        replMap.set(item.id, item.text)
      }
      const applied = collectAndApplyOptions(options, replMap)
      const { hits, maskedCount, warnCount } = summarizeHelperHits(helperRes)
      const rulesOnlyFlag = config.localModel.enabled && helperRes.rulesOnly ? true : undefined

      if (helperRes.blockedKinds.length > 0) {
        const blockedList = [...helperRes.blockedKinds].sort()
        vault.recordRequest({
          sessionId,
          provider,
          model,
          purpose,
          blocked: true,
          blockReason: blockedList.join(', '),
          rulesOnly: rulesOnlyFlag,
          maskedCount,
          warnCount,
          hits,
          originalPreview: applied.originalSnippets.join('\n---\n'),
          maskedPreview: applied.maskedSnippets.join('\n---\n'),
          rawByPlaceholder: helperRes.phToRaw ?? {},
        })
        onAuditChanged?.(normalizeSessionKey(sessionId))
        yield* createBlockedErrorStream(blockedList)
        return
      }

      let recordId: string | null = null
      if (hits.length > 0) {
        const rec = vault.recordRequest({
          sessionId,
          provider,
          model,
          purpose,
          blocked: false,
          rulesOnly: rulesOnlyFlag,
          maskedCount,
          warnCount,
          hits,
          originalPreview: applied.originalSnippets.join('\n---\n'),
          maskedPreview: applied.maskedSnippets.join('\n---\n'),
          rawByPlaceholder: helperRes.phToRaw ?? {},
        })
        recordId = rec.id
        onAuditChanged?.(normalizeSessionKey(sessionId))
      }

      const upstreamStream = applied.changed ? next(applied.nextOptions) : next()
      if (hits.length === 0 && vault.sessionEntryCount(sessionId) === 0) {
        yield* upstreamStream
        return
      }

      yield* wrapRestoringStream(upstreamStream, vault, sessionId, (stats) => {
        if (recordId) {
          if (stats.putBackCount > 0 || stats.unresolvedCount > 0) {
            vault.updateStreamStats(recordId, stats.putBackCount, stats.unresolvedCount)
          }
          onAuditChanged?.(normalizeSessionKey(sessionId))
        } else if (stats.putBackCount > 0 || stats.unresolvedCount > 0) {
          const rec = vault.recordRequest({
            sessionId,
            provider,
            model,
            purpose,
            blocked: false,
            maskedCount: 0,
            warnCount: 0,
            hits: [],
            originalPreview: '',
            maskedPreview: '',
            rawByPlaceholder: {},
          })
          vault.updateStreamStats(rec.id, stats.putBackCount, stats.unresolvedCount)
          onAuditChanged?.(normalizeSessionKey(sessionId))
        }
      })
    })()
  }
}

/**
 * Local cryptographic key protector for `@dsh-sora/dsh-privacy-mask`.
 *
 * Protects sensitive local policy data at rest so `$DSH_HOME/privacy-mask-config.json`
 * NEVER contains plaintext custom sensitive words (`words`), allowlist entries
 * (`allowList`), or allow-listed raw secrets (`POST /allow` -> `allowHashes`):
 * - AES-256-GCM authenticated encryption for `words` + `allowList`
 * - Separate HMAC-SHA256 subkey for one-way irreversible `allowHashes`
 *
 * Key backend resolution order:
 * 1. Explicit injected `masterKey` (for deterministic unit tests)
 * 2. Native OS credential store when available and not in test/file-forced mode:
 *    - macOS: `security` Keychain generic password (non-interactive, 2s timeout)
 *    - Windows: DPAPI `CurrentUser` via PowerShell (`ProtectedData`, 3s timeout)
 * 3. Graceful fallback: `$DSH_HOME/.privacy-mask.key` (`0600` atomic write)
 *
 * @module @dsh-sora/dsh-privacy-mask/secret-store
 */

import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const KEY_FILENAME = '.privacy-mask.key'
export const DPAPI_KEY_FILENAME = '.privacy-mask.key.dpapi'
export const SENSITIVE_CIPHER_ALG = 'aes-256-gcm' as const

export interface EncryptedSensitiveBlob {
  readonly alg: 'aes-256-gcm'
  readonly iv: string
  readonly tag: string
  readonly ct: string
}

export interface SensitivePolicyPayload {
  readonly words: readonly string[]
  readonly allowList: readonly string[]
  readonly allowHashPreviews?: Readonly<Record<string, string>>
}

export interface SecretKeyStoreOptions {
  readonly dshHome: string
  readonly masterKey?: Buffer
  readonly keyBackend?: 'auto' | 'file'
  readonly macKeychainHook?: {
    readonly get: (service: string, account: string) => string | null
    readonly set: (service: string, account: string, value: string) => boolean
  }
}

function atomicWriteKeyFile0600(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmpPath, 0o600) } catch { /* ignore on non-POSIX */ }
    renameSync(tmpPath, filePath)
    try { chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

function parseHexKey32(raw: string | null | undefined): Buffer | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null
  return Buffer.from(trimmed, 'hex')
}

function defaultMacKeychainGet(service: string, account: string): string | null {
  try {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return out.trim() || null
  } catch {
    return null
  }
}

function defaultMacKeychainSet(service: string, account: string, value: string): boolean {
  try {
    execFileSync(
      'security',
      ['add-generic-password', '-U', '-s', service, '-a', account, '-w', value],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'ignore', 'ignore'] },
    )
    return true
  } catch {
    return false
  }
}

function tryWindowsDpapiLoad(dpapiPath: string): Buffer | null {
  if (!existsSync(dpapiPath)) return null
  try {
    const b64 = readFileSync(dpapiPath, 'utf8').trim()
    if (!/^[A-Za-z0-9+/=]{16,4096}$/.test(b64)) return null
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [Convert]::FromBase64String($env:DSH_PM_DPAPI_IN); ' +
      '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($p))'
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, DSH_PM_DPAPI_IN: b64 },
      },
    )
    return parseHexKey32(out)
  } catch {
    return null
  }
}

function tryWindowsDpapiSave(dpapiPath: string, hexKey: string): boolean {
  try {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [System.Text.Encoding]::UTF8.GetBytes($env:DSH_PM_DPAPI_RAW); ' +
      '$c = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Console]::Out.Write([Convert]::ToBase64String($c))'
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, DSH_PM_DPAPI_RAW: hexKey },
      },
    )
    const b64 = out.trim()
    if (!b64) return false
    atomicWriteKeyFile0600(dpapiPath, `${b64}\n`)
    return true
  } catch {
    return false
  }
}

export class LocalSecretKeyStore {
  private readonly dshHome: string
  private readonly keyFilePath: string
  private readonly dpapiFilePath: string
  private readonly keyBackend: 'auto' | 'file'
  private readonly macKeychainHook?: SecretKeyStoreOptions['macKeychainHook']
  private masterKey: Buffer | null
  private allowHmacKey: Buffer | null = null
  private activeBackend: 'injected' | 'keychain' | 'dpapi' | 'file' = 'file'

  constructor(options: SecretKeyStoreOptions) {
    this.dshHome = resolve(options.dshHome)
    this.keyFilePath = join(this.dshHome, KEY_FILENAME)
    this.dpapiFilePath = join(this.dshHome, DPAPI_KEY_FILENAME)
    const envBackend = (process.env.DSH_SORA_PRIVACY_MASK_KEY_BACKEND ?? '').trim().toLowerCase()
    const inNodeTest = Boolean(process.env.NODE_TEST_CONTEXT)
    this.keyBackend =
      options.keyBackend === 'file' || envBackend === 'file' || (inNodeTest && !options.macKeychainHook)
        ? 'file'
        : 'auto'
    this.macKeychainHook = options.macKeychainHook
    if (options.masterKey) {
      if (options.masterKey.length !== 32) {
        throw new Error('LocalSecretKeyStore masterKey must be exactly 32 bytes')
      }
      this.masterKey = Buffer.from(options.masterKey)
      this.activeBackend = 'injected'
    } else {
      this.masterKey = null
    }
  }

  getKeyFilePath(): string {
    return this.keyFilePath
  }

  getActiveBackend(): 'injected' | 'keychain' | 'dpapi' | 'file' {
    this.ensureMasterKey()
    return this.activeBackend
  }

  private keychainServiceName(): string {
    const scope = createHash('sha256').update(this.dshHome, 'utf8').digest('hex').slice(0, 12)
    return `dsh-sora.privacy-mask.${scope}`
  }

  private ensureMasterKey(): Buffer {
    if (this.masterKey) return this.masterKey

    // 1. Try existing key from native OS store (if auto mode)
    if (this.keyBackend === 'auto') {
      if (process.platform === 'darwin' || this.macKeychainHook) {
        const svc = this.keychainServiceName()
        const getter = this.macKeychainHook?.get ?? defaultMacKeychainGet
        const existing = parseHexKey32(getter(svc, 'master-key'))
        if (existing) {
          this.masterKey = existing
          this.activeBackend = 'keychain'
          return existing
        }
      } else if (process.platform === 'win32') {
        const existing = tryWindowsDpapiLoad(this.dpapiFilePath)
        if (existing) {
          this.masterKey = existing
          this.activeBackend = 'dpapi'
          return existing
        }
      }
    }

    // 2. Try existing 0600 key file under $DSH_HOME
    if (existsSync(this.keyFilePath)) {
      try {
        const loaded = parseHexKey32(readFileSync(this.keyFilePath, 'utf8'))
        if (loaded) {
          this.masterKey = loaded
          this.activeBackend = 'file'
          return loaded
        }
      } catch {
        // fall through to regenerate
      }
    }

    // 3. Mint a fresh 32-byte key and persist to native store first, else 0600 file fallback
    const fresh = randomBytes(32)
    const hex = fresh.toString('hex')
    if (this.keyBackend === 'auto') {
      if (process.platform === 'darwin' || this.macKeychainHook) {
        const svc = this.keychainServiceName()
        const setter = this.macKeychainHook?.set ?? defaultMacKeychainSet
        if (setter(svc, 'master-key', hex)) {
          this.masterKey = fresh
          this.activeBackend = 'keychain'
          return fresh
        }
      } else if (process.platform === 'win32') {
        if (tryWindowsDpapiSave(this.dpapiFilePath, hex)) {
          this.masterKey = fresh
          this.activeBackend = 'dpapi'
          return fresh
        }
      }
    }

    atomicWriteKeyFile0600(this.keyFilePath, `${hex}\n`)
    this.masterKey = fresh
    this.activeBackend = 'file'
    return fresh
  }

  private getAllowHmacKey(): Buffer {
    if (!this.allowHmacKey) {
      const master = this.ensureMasterKey()
      this.allowHmacKey = createHmac('sha256', master)
        .update('dsh-sora:privacy-mask:allow-hash-v1')
        .digest()
    }
    return this.allowHmacKey
  }

  /**
   * Return the derived HMAC-SHA256 subkey as lowercase hex for in-memory
   * IPC synchronization with the Go redact helper (NEVER written to disk
   * or returned over HTTP).
   */
  getAllowHmacKeyHex(): string {
    return this.getAllowHmacKey().toString('hex')
  }

  /**
   * Compute deterministic, one-way irreversible HMAC-SHA256 hex digest for an
   * allow-listed sensitive value (case-insensitive trimmed).
   */
  computeAllowHash(rawValue: string): string {
    const normalized = rawValue.trim().toLowerCase()
    return createHmac('sha256', this.getAllowHmacKey())
      .update(normalized, 'utf8')
      .digest('hex')
  }

  /**
   * Encrypt `words` and `allowList` with AES-256-GCM using a fresh 96-bit IV.
   */
  encryptSensitive(payload: SensitivePolicyPayload): EncryptedSensitiveBlob {
    const key = this.ensureMasterKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv(SENSITIVE_CIPHER_ALG, key, iv)
    const plaintext = Buffer.from(
      JSON.stringify({
        words: [...payload.words],
        allowList: [...payload.allowList],
        ...(payload.allowHashPreviews && Object.keys(payload.allowHashPreviews).length > 0
          ? { allowHashPreviews: { ...payload.allowHashPreviews } }
          : {}),
      }),
      'utf8',
    )
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      alg: SENSITIVE_CIPHER_ALG,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: encrypted.toString('base64url'),
    }
  }

  /**
   * Decrypt an AES-256-GCM `sensitiveEncrypted` blob back into `{ words, allowList }`.
   * Returns `null` if malformed or authentication tag fails.
   */
  decryptSensitive(blob: unknown): SensitivePolicyPayload | null {
    if (!blob || typeof blob !== 'object' || Array.isArray(blob)) return null
    const rec = blob as Record<string, unknown>
    if (
      rec.alg !== SENSITIVE_CIPHER_ALG ||
      typeof rec.iv !== 'string' ||
      typeof rec.tag !== 'string' ||
      typeof rec.ct !== 'string'
    ) {
      return null
    }
    try {
      const key = this.ensureMasterKey()
      const iv = Buffer.from(rec.iv, 'base64url')
      const tag = Buffer.from(rec.tag, 'base64url')
      const ct = Buffer.from(rec.ct, 'base64url')
      if (iv.length !== 12 || tag.length !== 16) return null
      const decipher = createDecipheriv(SENSITIVE_CIPHER_ALG, key, iv)
      decipher.setAuthTag(tag)
      const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
      const parsed = JSON.parse(decrypted) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const words = Array.isArray(parsed.words) ? parsed.words.filter((v): v is string => typeof v === 'string') : []
      const allowList = Array.isArray(parsed.allowList)
        ? parsed.allowList.filter((v): v is string => typeof v === 'string')
        : []
      let allowHashPreviews: Record<string, string> | undefined
      if (
        parsed.allowHashPreviews &&
        typeof parsed.allowHashPreviews === 'object' &&
        !Array.isArray(parsed.allowHashPreviews)
      ) {
        const clean: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed.allowHashPreviews as Record<string, unknown>)) {
          if (typeof v === 'string' && v.trim().length > 0) {
            clean[k.toLowerCase()] = v.trim().slice(0, 64)
          }
        }
        if (Object.keys(clean).length > 0) allowHashPreviews = clean
      }
      return allowHashPreviews ? { words, allowList, allowHashPreviews } : { words, allowList }
    } catch {
      return null
    }
  }
}

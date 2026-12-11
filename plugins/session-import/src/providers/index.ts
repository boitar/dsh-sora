/**
 * Registry of all 7 built-in read-only session import providers.
 * @module @dsh-sora/dsh-session-import/providers
 */

import type { ImportSourceId, SessionProvider } from '../core/types.ts'
import { claudeCodeProvider } from './claude-code.ts'
import { codexProvider } from './codex.ts'
import { dshProvider } from './dsh.ts'
import { ompProvider } from './omp.ts'
import { opencodeProvider } from './opencode.ts'
import { piDesktopProvider } from './pi-desktop.ts'
import { piProvider } from './pi.ts'

export {
  piProvider,
  ompProvider,
  piDesktopProvider,
  opencodeProvider,
  claudeCodeProvider,
  codexProvider,
  dshProvider,
}

export const ALL_SOURCES: readonly ImportSourceId[] = [
  'pi',
  'omp',
  'pi-desktop',
  'opencode',
  'claude-code',
  'codex',
  'dsh',
] as const

export const ALL_PROVIDERS: readonly SessionProvider[] = [
  piProvider,
  ompProvider,
  piDesktopProvider,
  opencodeProvider,
  claudeCodeProvider,
  codexProvider,
  dshProvider,
] as const

export function getProvider(id: ImportSourceId): SessionProvider | undefined {
  return ALL_PROVIDERS.find((p) => p.id === id)
}

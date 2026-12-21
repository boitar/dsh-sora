/**
 * Client entrypoint stub for `@dsh-sora/dsh-session-grants` (fleshed out in M4.3).
 * @module @dsh-sora/dsh-session-grants/client
 */

import { SESSION_GRANTS_MESSAGES } from './locales.ts'

export * from './locales.ts'

export const inject = ['slots', 'locale', 'remote'] as const
export const NS = 'dsh-sora-session-grants'

export function apply(ctx: {
  readonly locale?: {
    register?: (ns: string, dict: unknown) => (() => void) | void
  }
}): void {
  ctx.locale?.register?.(NS, SESSION_GRANTS_MESSAGES)
}

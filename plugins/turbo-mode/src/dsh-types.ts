/**
 * Lightweight, zero-dependency TypeScript interfaces aligned with
 * DeepSeek Harness (DSH v0.2.2-rc.5) Host & Cordis contracts.
 *
 * Kept strictly local so `scripts/typecheck_plugins.py` (`tsc --noEmit`)
 * passes cleanly in bare checkouts without `node_modules`.
 *
 * @module @dsh-sora/dsh-turbo-mode/dsh-types
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

export interface VolatileLike<T> {
  get(): T
}

export type MaybeVolatile<T> = T | VolatileLike<T>

export interface ContentTextBlock {
  readonly type: 'text'
  readonly text: string
}

export type ContentBlock = ContentTextBlock

export interface ToolErrorInfo {
  readonly name: string
  readonly code: string
  readonly reason?: string
}

export interface ToolGuardDenial {
  readonly reason: string
  readonly info?: ToolErrorInfo
}

export interface SessionLike {
  readonly id?: string
  readonly header?: {
    readonly cwd?: string
  }
}

export interface AgentLike {
  readonly session?: SessionLike
}

export interface ResolvedToolSetLike {
  view?(scope: unknown): ReadonlyMap<string, ToolDefinitionLike>
}

export interface ToolActivationContextLike {
  readonly agent?: AgentLike
  readonly signal?: AbortSignal
}

export interface ToolExecutionLike {
  readonly callId?: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: AgentLike
  readonly toolSet?: ResolvedToolSetLike
  readonly signal?: AbortSignal
}

export interface ToolRunContextLike extends ToolExecutionLike {
  readonly signal: AbortSignal
  deferContext?(context: unknown): void
  concludeTurn?(): void
}

export interface ToolOutputDefinitionLike {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: JsonValue): ContentBlock[]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
}

export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: ToolOutputDefinitionLike
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
}

export interface ToolRegistrationOptionsLike {
  readonly when?: (context: ToolActivationContextLike) => boolean | Promise<boolean>
}

export type ToolGuardFn = (execution: Readonly<ToolExecutionLike>) => string | ToolGuardDenial | undefined

export interface ToolsServiceLike {
  register(definition: ToolDefinitionLike, options?: ToolRegistrationOptionsLike): () => void
  guard?(guard: ToolGuardFn): () => void
  get?(name: string, scope?: unknown, toolSet?: ResolvedToolSetLike): ToolDefinitionLike | undefined
}

export interface AssembleContextLike {
  readonly scope?: unknown
  readonly agent?: AgentLike
  readonly toolSet?: ResolvedToolSetLike
  readonly signal?: AbortSignal
}

export interface PromptSectionLike {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContextLike) => string)
  readonly interpolate?: boolean
}

export interface PromptContextLike {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContextLike) => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

export interface SystemPromptServiceLike {
  section(section: PromptSectionLike): () => void
  context(context: PromptContextLike): () => void
}

export type SandboxModeLike = 'read-only' | 'workspace-write' | 'danger-full-access' | (string & {})
export type ApprovalPolicyLike = 'ask' | 'never' | (string & {})

export interface SandboxExecutionPolicyLike {
  readonly mode?: SandboxModeLike
  readonly workspaceRoot?: string
  readonly additionalWritableRoots?: readonly string[]
  readonly sessionId?: string
}

export interface PermissionPresetsServiceLike {
  current?(session: SessionLike): string
}

export interface SandboxPolicyServiceLike {
  resolve?(request?: { readonly session?: SessionLike }): SandboxExecutionPolicyLike | undefined
}

export interface ApprovalServiceLike {
  readonly config?: { readonly policy?: ApprovalPolicyLike }
  overrideOf?(session: SessionLike): ApprovalPolicyLike | undefined
}

export interface WorkingDirectoryServiceLike {
  get?(session: SessionLike): string | undefined
}

export interface SettingsServiceLike {
  configure?(options: { readonly auto?: boolean }, fiber?: unknown): (() => void) | void
}

export interface AdmittedPeerLike {
  readonly id?: string
  readonly principal?: {
    readonly kind?: string
  }
  readonly signal?: AbortSignal
}

export interface ConnectionAdmissionResult {
  readonly rejection?: 401 | 403 | number
  readonly peer?: AdmittedPeerLike
}

export interface ConnectionServiceLike {
  admit?(req: IncomingMessage): ConnectionAdmissionResult
}

export type HostHttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

export interface WebServerLike {
  readonly protocol?: string
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    readonly handler: HostHttpHandler
  }): () => void
}

export interface TurboHostContext {
  readonly tools?: ToolsServiceLike
  readonly systemPrompt?: SystemPromptServiceLike
  readonly permissionPresets?: PermissionPresetsServiceLike
  readonly sandboxPolicy?: SandboxPolicyServiceLike
  readonly approval?: ApprovalServiceLike
  readonly workingDirectory?: WorkingDirectoryServiceLike
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly settings?: SettingsServiceLike
  readonly fiber?: unknown
  readonly get?: (serviceName: string) => unknown
  readonly reflect?: {
    get?(serviceName: string): unknown
  }
  readonly inject?: (deps: readonly string[], callback: (child: TurboHostContext) => void) => unknown
  readonly effect?: (cb: () => (() => void) | void, label?: string) => unknown
  readonly on?: (event: string, listener: () => void) => unknown
}

/**
 * Safely resolve an optional service on a Cordis 4.1 strict-proxied Context
 * (or plain unit-test mock object) without reading uninjected properties.
 */
export function resolveService<T>(ctx: TurboHostContext | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const v = ctx.get(name) as T | undefined
      if (v !== undefined) return v
    }
    if (typeof ctx.reflect?.get === 'function') {
      const v = ctx.reflect.get(name) as T | undefined
      if (v !== undefined) return v
    }
    if (typeof ctx.get !== 'function' && typeof ctx.reflect?.get !== 'function') {
      return (ctx as Record<string, unknown>)[name] as T | undefined
    }
  } catch {
    return undefined
  }
  return undefined
}

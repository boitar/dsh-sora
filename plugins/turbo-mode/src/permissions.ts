/**
 * Real-time permission gate and optional read-only shell guidance for
 * `@dsh-sora/dsh-turbo-mode`.
 *
 * Security invariants (strictly fail-closed):
 * - NEVER passes a `mode` override into `ctx.sandboxPolicy.resolve({ session })`.
 * - NEVER mutates valid trailing whitespace in `workspaceRoot` (B05).
 * - Denies `exec` under `read-only`, `workspace-write`, `sandboxed-auto`,
 *   `custom`, `auto`, or any missing/unknown preset or sandbox policy.
 * - Allows direct `exec` ONLY when ALL four hold simultaneously:
 *     1. `liveConfig.enabled === true`
 *     2. `liveConfig.allowDirectExec === true`
 *     3. `preset === 'danger-full-access'`
 *     4. `sandboxMode === 'danger-full-access'`
 * - Enforced in `ctx.tools.guard`, in `execute()`, AND re-evaluated live right
 *   before each individual `exec` job dispatches in the DAG (B03).
 *
 * @module @dsh-sora/dsh-turbo-mode/permissions
 */

import { isAbsolute } from 'node:path'
import type { TurboModeConfigValues } from './config.ts'
import {
  resolveService,
  type ApprovalPolicyLike,
  type ApprovalServiceLike,
  type PermissionPresetsServiceLike,
  type SandboxModeLike,
  type SandboxPolicyServiceLike,
  type SessionLike,
  type ToolGuardDenial,
  type TurboHostContext,
  type WorkingDirectoryServiceLike,
} from './dsh-types.ts'

export interface SessionPermissionSnapshot {
  readonly enabled: boolean
  readonly allowDirectExec: boolean
  readonly allowWebDigest: boolean
  readonly preset: string
  readonly sandboxMode: SandboxModeLike | 'unknown'
  readonly approvalPolicy: ApprovalPolicyLike
  readonly workspaceRoot: string
  readonly directExecAllowed: boolean
  readonly directExecDenyReason: string | null
}

function preserveValidAbsolutePath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  if (raw.trim().length === 0) return ''
  if (raw.includes('\0')) return ''
  if (!isAbsolute(raw)) return ''
  return raw
}

/**
 * Resolve real-time permission preset, sandbox execution policy, approval
 * policy, and workspace root for a session without overriding `mode` and
 * without stripping legitimate trailing whitespace from paths.
 */
export function resolveSessionPermissions(
  ctx: TurboHostContext,
  session: SessionLike | undefined,
  liveConfig: TurboModeConfigValues,
): SessionPermissionSnapshot {
  const presetSvc = resolveService<PermissionPresetsServiceLike>(ctx, 'permissionPresets')
  const sandboxSvc = resolveService<SandboxPolicyServiceLike>(ctx, 'sandboxPolicy')
  const approvalSvc = resolveService<ApprovalServiceLike>(ctx, 'approval')
  const workdirSvc = resolveService<WorkingDirectoryServiceLike>(ctx, 'workingDirectory')

  let preset = 'unknown'
  if (session && typeof presetSvc?.current === 'function') {
    try {
      const cur = presetSvc.current(session)
      if (typeof cur === 'string' && cur.trim()) {
        preset = cur.trim()
      }
    } catch {
      preset = 'unknown'
    }
  }

  // Strictly NEVER pass `mode` to sandboxPolicy.resolve().
  let sandboxMode: SandboxModeLike | 'unknown' = 'unknown'
  let policyWorkspaceRoot = ''
  if (typeof sandboxSvc?.resolve === 'function') {
    try {
      const policy = sandboxSvc.resolve(session ? { session } : {})
      if (policy && typeof policy === 'object') {
        if (typeof policy.mode === 'string' && policy.mode.trim()) {
          sandboxMode = policy.mode.trim()
        }
        policyWorkspaceRoot = preserveValidAbsolutePath(policy.workspaceRoot)
      }
    } catch {
      sandboxMode = 'unknown'
    }
  }

  let approvalPolicy: ApprovalPolicyLike = 'ask'
  try {
    const override = session && typeof approvalSvc?.overrideOf === 'function'
      ? approvalSvc.overrideOf(session)
      : undefined
    const configured = approvalSvc?.config?.policy
    if (typeof override === 'string' && override.trim()) {
      approvalPolicy = override.trim()
    } else if (typeof configured === 'string' && configured.trim()) {
      approvalPolicy = configured.trim()
    }
  } catch {
    approvalPolicy = 'ask'
  }

  let workdirRoot = ''
  if (session && typeof workdirSvc?.get === 'function') {
    try {
      workdirRoot = preserveValidAbsolutePath(workdirSvc.get(session))
    } catch {
      workdirRoot = ''
    }
  }

  const headerCwd = preserveValidAbsolutePath(session?.header?.cwd)
  const workspaceRoot = policyWorkspaceRoot || workdirRoot || headerCwd

  let directExecDenyReason: string | null = null
  if (!liveConfig.enabled) {
    directExecDenyReason = 'Turbo Mode is disabled.'
  } else if (!liveConfig.allowDirectExec) {
    directExecDenyReason = 'Direct command execution is disabled (enable allowDirectExec in Turbo Mode settings).'
  } else if (preset !== 'danger-full-access') {
    directExecDenyReason = `Direct exec denied under permission preset "${preset}" (requires "danger-full-access").`
  } else if (sandboxMode !== 'danger-full-access') {
    directExecDenyReason = `Direct exec denied under sandbox mode "${sandboxMode}" (requires "danger-full-access").`
  }

  return {
    enabled: liveConfig.enabled,
    allowDirectExec: liveConfig.allowDirectExec,
    allowWebDigest: liveConfig.allowWebDigest,
    preset,
    sandboxMode,
    approvalPolicy,
    workspaceRoot,
    directExecAllowed: directExecDenyReason === null,
    directExecDenyReason,
  }
}

export function batchContainsExecJob(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const jobs = (args as { jobs?: unknown }).jobs
  if (!Array.isArray(jobs)) return false
  for (const job of jobs) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) continue
    const rec = job as { op?: unknown; type?: unknown }
    const op = typeof rec.op === 'string' ? rec.op : typeof rec.type === 'string' ? rec.type : ''
    if (op === 'exec') return true
  }
  return false
}

/**
 * Evaluate whether a `sora_turbo_batch` invocation is permitted under the
 * session's live permission snapshot. Returns a denial object or `null`.
 */
export function checkTurboBatchPermission(
  perms: SessionPermissionSnapshot,
  args: unknown,
): ToolGuardDenial | null {
  if (!perms.enabled) {
    return {
      reason: 'Turbo Mode is currently disabled. Enable Turbo Mode in Settings to use sora_turbo_batch.',
      info: { name: 'TurboPermissionDenied', code: 'TURBO_DISABLED' },
    }
  }
  if (batchContainsExecJob(args) && !perms.directExecAllowed) {
    return {
      reason:
        perms.directExecDenyReason
        ?? 'Direct exec job denied: requires danger-full-access permission preset, danger-full-access sandbox mode, and allowDirectExec=true.',
      info: { name: 'TurboPermissionDenied', code: 'TURBO_EXEC_DENIED' },
    }
  }
  if (!perms.workspaceRoot) {
    return {
      reason: 'Cannot resolve a valid absolute workspaceRoot for this session.',
      info: { name: 'TurboPermissionDenied', code: 'WORKSPACE_ROOT_UNAVAILABLE' },
    }
  }
  return null
}

/**
 * Evaluate whether a `sora_turbo_fetch` invocation is permitted.
 */
export function checkTurboFetchPermission(perms: SessionPermissionSnapshot): ToolGuardDenial | null {
  if (!perms.enabled) {
    return {
      reason: 'Turbo Mode is currently disabled.',
      info: { name: 'TurboPermissionDenied', code: 'TURBO_DISABLED' },
    }
  }
  if (!perms.allowWebDigest) {
    return {
      reason: 'Web digest (sora_turbo_fetch) is disabled in Turbo Mode settings.',
      info: { name: 'TurboPermissionDenied', code: 'TURBO_WEB_DIGEST_DISABLED' },
    }
  }
  return null
}

// ── Optional light guidance for obvious read-only bulk shell exploration ─────

const ALLOW_SHELL_MARKER_RE = /#\s*allow-shell\b/i
const REDIRECT_OR_WRITE_RE =
  /(?:>>?|<<?|\bsed\s+-i\b|\bgit\s+(?:add|commit|push|pull|fetch|checkout|switch|reset|rebase|merge|cherry-pick|stash|clean|tag|branch\s+-[dDmM])\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item|Clear-Content|Start-Process|Invoke-WebRequest|Invoke-RestMethod)\b)/i
const COMMAND_EXEC_OR_MUTATION_RE =
  /(?:^|[;&|]\s*|\$\(\s*)(?:tee|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|npm|pnpm|yarn|bun|pip|pip3|uv|cargo|go|make|cmake|mvn|gradle|dotnet|pytest|jest|vitest|node|python|python3|ruby|perl|curl|wget|ssh|scp|rsync|docker|kubectl)\b/i

const READONLY_BULK_EXPLORATION_RE =
  /^\s*(?:find\s+|rg\s+|ripgrep\s+|grep\s+(?:-[a-zA-Z]*[rR]|--recursive)|git\s+grep\s+|Get-ChildItem\b[^\n]*-Recurse\b|gci\b[^\n]*-Recurse\b|Select-String\b|sls\b)/i

const MULTI_READONLY_CHAIN_RE =
  /^\s*(?:ls|cat|head|tail|wc|tree|stat|file|Get-Content|Get-ChildItem)\b[^\n]*(?:&&|;|\|)[^\n]*\b(?:ls|cat|head|tail|wc|grep|rg|find|Select-String|Get-Content|Get-ChildItem)\b/i

/**
 * Light-touch optional guard for `bash`/`pwsh` when `guardReadonlyShell` is enabled.
 * Always passes `# allow-shell` and `run_in_background: true`, and never blocks
 * write, build, test, or VCS-mutation commands.
 */
export function evaluateReadonlyShellGuard(
  toolName: string,
  args: unknown,
  liveConfig: TurboModeConfigValues,
): ToolGuardDenial | null {
  if (!liveConfig.enabled || !liveConfig.guardReadonlyShell) return null
  if (toolName !== 'bash' && toolName !== 'pwsh') return null
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null

  const rec = args as { command?: unknown; run_in_background?: unknown }
  if (rec.run_in_background === true) return null
  if (typeof rec.command !== 'string') return null

  const command = rec.command.trim()
  if (!command) return null
  if (ALLOW_SHELL_MARKER_RE.test(command)) return null
  if (REDIRECT_OR_WRITE_RE.test(command) || COMMAND_EXEC_OR_MUTATION_RE.test(command)) return null

  if (READONLY_BULK_EXPLORATION_RE.test(command) || MULTI_READONLY_CHAIN_RE.test(command)) {
    return {
      reason:
        'Turbo Mode tip: use `sora_turbo_batch` (scan / search / read / outline) for faster, low-IOPS read-only workspace exploration. Append `# allow-shell` to the command if you specifically need raw shell behavior.',
      info: { name: 'TurboReadonlyShellGuidance', code: 'TURBO_PREFER_BATCH' },
    }
  }
  return null
}

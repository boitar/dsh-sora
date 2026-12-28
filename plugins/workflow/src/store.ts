/**
 * Durable atomic storage layer for `@dsh-sora/dsh-workflow`.
 *
 * Persists `workflow_templates`, `workflow_runs`, `workflow_suggestions`,
 * and `workflow_settings` via atomic temp-file + rename under
 * `$DSH_HOME/storages/dsh-sora-workflow/` (and mirrors into an optional
 * upstream `ctx.storageDomain` handle when supplied).
 *
 * @module @dsh-sora/dsh-workflow/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowDefinition,
  type WorkflowRun,
  type WorkflowSettings,
  type WorkflowSuggestion,
} from './schema.ts'
import { BUILTIN_WORKFLOW_TEMPLATES, cloneWorkflowDefinition } from './templates.ts'
import { validateWorkflowDefinition } from './validator.ts'

export interface WorkflowPersistedState {
  readonly schemaVersion: 1
  readonly templates: Record<string, WorkflowDefinition>
  readonly runs: Record<string, WorkflowRun>
  readonly suggestions: Record<string, WorkflowSuggestion>
  readonly settings: WorkflowSettings
}

export interface StorageDomainKvTableLike {
  get?(key: string): unknown
  set?(key: string, value: unknown): Promise<void> | void
  delete?(key: string): Promise<void> | void
  entries?(): Iterable<[string, unknown]>
}

export interface StorageDomainHandleLike {
  readonly tables?: Readonly<Record<string, StorageDomainKvTableLike>>
  close?(): Promise<void>
}

export interface WorkflowStoreOptions {
  readonly storageDir?: string
  readonly memoryOnly?: boolean
}

export function resolveDefaultWorkflowStorageDir(): string {
  const dshHome = process.env.DSH_HOME?.trim()
  const base = dshHome ? resolve(dshHome) : join(homedir(), '.dsh')
  return join(base, 'storages', 'dsh-sora-workflow')
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = resolve(filePath, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, filePath)
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    // Backup corrupted state file aside rather than crashing startup
    try {
      renameSync(filePath, `${filePath}.corrupt-${Date.now()}`)
    } catch { /* ignore */ }
    return null
  }
}

export class WorkflowStore {
  private readonly dir: string
  private readonly memoryOnly: boolean
  private readonly templates = new Map<string, WorkflowDefinition>()
  private readonly runs = new Map<string, WorkflowRun>()
  private readonly suggestions = new Map<string, WorkflowSuggestion>()
  private settings: WorkflowSettings = { ...DEFAULT_WORKFLOW_SETTINGS }

  constructor(options: WorkflowStoreOptions = {}) {
    this.memoryOnly = options.memoryOnly === true
    this.dir = options.storageDir ? resolve(options.storageDir) : resolveDefaultWorkflowStorageDir()
    this.loadFromDisk()
  }

  private get templatesFile(): string {
    return join(this.dir, 'workflow_templates.json')
  }

  private get runsFile(): string {
    return join(this.dir, 'workflow_runs.json')
  }

  private get suggestionsFile(): string {
    return join(this.dir, 'workflow_suggestions.json')
  }

  private get settingsFile(): string {
    return join(this.dir, 'workflow_settings.json')
  }

  private loadFromDisk(): void {
    if (this.memoryOnly) return

    const savedTemplates = safeReadJson<Record<string, WorkflowDefinition>>(this.templatesFile)
    if (savedTemplates && typeof savedTemplates === 'object') {
      for (const [id, def] of Object.entries(savedTemplates)) {
        const check = validateWorkflowDefinition(def)
        if (check.ok && check.normalized) {
          this.templates.set(id, check.normalized)
        }
      }
    }

    const savedRuns = safeReadJson<Record<string, WorkflowRun>>(this.runsFile)
    if (savedRuns && typeof savedRuns === 'object') {
      for (const [id, run] of Object.entries(savedRuns)) {
        if (run && typeof run === 'object' && typeof run.id === 'string') {
          this.runs.set(id, run)
        }
      }
    }

    const savedSuggestions = safeReadJson<Record<string, WorkflowSuggestion>>(this.suggestionsFile)
    if (savedSuggestions && typeof savedSuggestions === 'object') {
      for (const [id, sug] of Object.entries(savedSuggestions)) {
        if (sug && typeof sug === 'object' && typeof sug.id === 'string') {
          this.suggestions.set(id, sug)
        }
      }
    }

    const savedSettings = safeReadJson<Partial<WorkflowSettings>>(this.settingsFile)
    if (savedSettings && typeof savedSettings === 'object') {
      this.settings = {
        autoSuggestInChat:
          typeof savedSettings.autoSuggestInChat === 'boolean'
            ? savedSettings.autoSuggestInChat
            : DEFAULT_WORKFLOW_SETTINGS.autoSuggestInChat,
      }
    }
  }

  private persistTemplates(): void {
    if (this.memoryOnly) return
    const obj: Record<string, WorkflowDefinition> = {}
    for (const [id, def] of this.templates.entries()) obj[id] = def
    atomicWriteJson(this.templatesFile, obj)
  }

  private persistRuns(): void {
    if (this.memoryOnly) return
    const obj: Record<string, WorkflowRun> = {}
    // Keep at most 200 most recent runs on disk to avoid unbounded growth
    const sorted = [...this.runs.values()]
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .slice(0, 200)
    for (const run of sorted) obj[run.id] = run
    atomicWriteJson(this.runsFile, obj)
  }

  private persistSuggestions(): void {
    if (this.memoryOnly) return
    const obj: Record<string, WorkflowSuggestion> = {}
    const sorted = [...this.suggestions.values()]
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .slice(0, 200)
    for (const sug of sorted) obj[sug.id] = sug
    atomicWriteJson(this.suggestionsFile, obj)
  }

  private persistSettings(): void {
    if (this.memoryOnly) return
    atomicWriteJson(this.settingsFile, this.settings)
  }

  // ── Templates ───────────────────────────────────────────────────────────────

  listTemplates(): readonly WorkflowDefinition[] {
    const merged = new Map<string, WorkflowDefinition>()
    for (const builtin of BUILTIN_WORKFLOW_TEMPLATES) {
      merged.set(builtin.id, cloneWorkflowDefinition(builtin))
    }
    for (const [id, custom] of this.templates.entries()) {
      merged.set(id, cloneWorkflowDefinition(custom))
    }
    return [...merged.values()]
  }

  getTemplate(id: string): WorkflowDefinition | undefined {
    const custom = this.templates.get(id)
    if (custom) return cloneWorkflowDefinition(custom)
    const builtin = BUILTIN_WORKFLOW_TEMPLATES.find((t) => t.id === id)
    return builtin ? cloneWorkflowDefinition(builtin) : undefined
  }

  saveTemplate(def: WorkflowDefinition): WorkflowDefinition {
    const stamped: WorkflowDefinition = {
      ...cloneWorkflowDefinition(def),
      updatedAt: new Date().toISOString(),
    }
    this.templates.set(stamped.id, stamped)
    this.persistTemplates()
    return cloneWorkflowDefinition(stamped)
  }

  deleteTemplate(id: string): boolean {
    const deleted = this.templates.delete(id)
    if (deleted) this.persistTemplates()
    return deleted
  }

  // ── Runs ────────────────────────────────────────────────────────────────────

  listRuns(filter?: { readonly sourceSessionId?: string }): readonly WorkflowRun[] {
    let items = [...this.runs.values()]
    if (filter?.sourceSessionId) {
      items = items.filter((r) => r.sourceSessionId === filter.sourceSessionId)
    }
    return items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
  }

  getRun(id: string): WorkflowRun | undefined {
    return this.runs.get(id)
  }

  saveRun(run: WorkflowRun): WorkflowRun {
    this.runs.set(run.id, run)
    this.persistRuns()
    return run
  }

  // ── Suggestions ─────────────────────────────────────────────────────────────

  listSuggestions(filter?: { readonly sessionId?: string }): readonly WorkflowSuggestion[] {
    let items = [...this.suggestions.values()]
    if (filter?.sessionId) {
      items = items.filter((s) => s.sessionId === filter.sessionId)
    }
    return items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
  }

  getSuggestion(id: string): WorkflowSuggestion | undefined {
    return this.suggestions.get(id)
  }

  saveSuggestion(sug: WorkflowSuggestion): WorkflowSuggestion {
    this.suggestions.set(sug.id, sug)
    this.persistSuggestions()
    return sug
  }

  revokePendingSuggestionsForSession(sessionId: string, exceptId?: string): number {
    const now = new Date().toISOString()
    let count = 0
    for (const [id, sug] of this.suggestions.entries()) {
      if (sug.sessionId === sessionId && sug.status === 'pending' && id !== exceptId) {
        this.suggestions.set(id, {
          ...sug,
          status: 'revoked',
          updatedAt: now,
        })
        count += 1
      }
    }
    if (count > 0) this.persistSuggestions()
    return count
  }

  // ── Settings ────────────────────────────────────────────────────────────────

  getSettings(): WorkflowSettings {
    return { ...this.settings }
  }

  updateSettings(patch: Partial<WorkflowSettings>): WorkflowSettings {
    this.settings = {
      autoSuggestInChat:
        typeof patch.autoSuggestInChat === 'boolean'
          ? patch.autoSuggestInChat
          : this.settings.autoSuggestInChat,
    }
    this.persistSettings()
    return { ...this.settings }
  }
}

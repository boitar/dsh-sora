/**
 * Bilingual locale strings (zh / en) for `@dsh-sora/dsh-turbo-mode/client`.
 *
 * @module @dsh-sora/dsh-turbo-mode/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const TURBO_MODE_MESSAGES = {
  zh: {
    'section.title': '狂暴模式',
    'section.subtitle': '低 IOPS 多核并发工作区批处理、智能输出折叠与受控网页结构化蒸馏',
    'status.cardTitle': '执行引擎状态（只读）',
    'status.refresh': '刷新状态',
    'status.checking': '检测中…',
    'status.online': 'Go 高速引擎在线',
    'status.fallback': 'Go 高速引擎离线（Node 回退需显式开启）',
    'status.version': '版本',
    'status.platform': '平台 / CPU',
    'status.latency': '延迟',
    'status.cache': '内存缓存',
    'status.cacheDisabled': '已禁用 (0 MiB)',
    'status.error': '状态说明',
    'form.loading': '正在加载配置…',
    'form.unavailable': '未检测到 dsh-sora-turbo-mode 配置命名空间（只读预览）',
    'form.readonly': '当前配置文档为只读状态',
    'form.saving': '保存中…',
    'form.saved': '已热更新生效',
    'form.saveError': '保存失败，已回滚最新配置',
    'field.enabled.title': '启用狂暴模式（Turbo Mode）',
    'field.enabled.desc': '向 Agent 暴露 sora_turbo_batch 与 sora_turbo_status 工具，并启用动态批处理指引；关闭时零上下文开销。',
    'field.maxParallel.title': '并发档位（VDI 友好限流）',
    'field.maxParallel.desc': '控制单次批处理与目录扫描的最大并发 Worker 数（推荐 4，避免虚拟桌面磁盘/CPU 争抢）。',
    'field.cacheMaxMb.title': '文件内容内存缓存上限',
    'field.cacheMaxMb.desc': 'Go 引擎小内存 LRU 缓存，按文件大小与 mtime 即时失效（零系统 Watcher）；选 0 禁用。',
    'field.maxOutputBytes.title': '单次内联输出预算',
    'field.maxOutputBytes.desc': '超出预算时自动折叠重复行并溢写至系统本地临时目录（绝不写漫游配置目录），1 小时后自动清理。',
    'field.allowDirectExec.title': '允许高权限直调命令（exec）',
    'field.allowDirectExec.desc': '允许 sora_turbo_batch 不经 Shell 直接调用可执行文件，并自动防孤儿管道卡死与脱敏环境变量。',
    'field.allowDirectExec.warning': '安全红线：即使开启此开关，仅当当前会话权限预设与沙箱策略同时为 danger-full-access 时才会放行 exec；在只读、workspace-write、sandboxed-auto 或 custom 模式下始终硬拒绝。',
    'field.allowWebDigest.title': '启用网页结构化蒸馏（sora_turbo_fetch）',
    'field.allowWebDigest.desc': '将 HTTP(S) 页面转换为带行号大纲的 Markdown 并本地缓存 1 小时；离线/内网环境建议保持关闭。',
    'field.webAllowedCidrs.title': '允许访问的网段或域名后缀',
    'field.webAllowedCidrs.desc': '逗号分隔（如 10.20.0.0/16, .docs.example.org）。留空时严格拦截私网、回环及云元数据地址。',
    'field.webAllowedCidrs.placeholder': '留空表示仅允许公网地址',
    'field.webAllowedCidrs.apply': '应用',
    'field.guardReadonlyShell.title': '只读 Shell 批处理轻引导',
    'field.guardReadonlyShell.desc': '开启后对 bash/pwsh 中的明显纯只读批量探查提示改用 sora_turbo_batch（始终放行 # allow-shell 与后台任务）。',
    'opt.on': '开启',
    'opt.off': '关闭',
    'opt.tier2': '2 并发（低负载）',
    'opt.tier4': '4 并发（推荐）',
    'opt.tier8': '8 并发（高吞吐）',
    'opt.cache0': '0 MB（关闭）',
    'opt.cache16': '16 MB（默认）',
    'opt.cache32': '32 MB（上限）',
  },
  en: {
    'section.title': 'Turbo Mode',
    'section.subtitle': 'Low-IOPS multi-core workspace batching, smart output compaction, and guarded web digest',
    'status.cardTitle': 'Engine Status (Read-Only)',
    'status.refresh': 'Refresh',
    'status.checking': 'Checking…',
    'status.online': 'Go Turbo Engine Online',
    'status.fallback': 'Go Turbo Engine Offline (Node fallback requires explicit opt-in)',
    'status.version': 'Version',
    'status.platform': 'Platform / CPU',
    'status.latency': 'Latency',
    'status.cache': 'Memory Cache',
    'status.cacheDisabled': 'Disabled (0 MiB)',
    'status.error': 'Details',
    'form.loading': 'Loading configuration…',
    'form.unavailable': 'Configuration namespace dsh-sora-turbo-mode is unavailable (read-only preview)',
    'form.readonly': 'Configuration document is read-only',
    'form.saving': 'Saving…',
    'form.saved': 'Live updated',
    'form.saveError': 'Save refused; reverted to latest host values',
    'field.enabled.title': 'Enable Turbo Mode',
    'field.enabled.desc': 'Expose sora_turbo_batch and sora_turbo_status with dynamic batch guidance; zero prompt overhead when disabled.',
    'field.maxParallel.title': 'Concurrency Tier (VDI-Friendly)',
    'field.maxParallel.desc': 'Maximum concurrent workers per batch/scan (4 is recommended for VDI environments).',
    'field.cacheMaxMb.title': 'Memory LRU Cache Ceiling',
    'field.cacheMaxMb.desc': 'Go helper file cache validated by size + mtime (zero OS watchers). Set to 0 to disable.',
    'field.maxOutputBytes.title': 'Inline Output Byte Budget',
    'field.maxOutputBytes.desc': 'Auto-folds repetitive lines and spills overflow to local temp dir (never roaming profile) with 1h TTL.',
    'field.allowDirectExec.title': 'Allow High-Privilege Direct Exec',
    'field.allowDirectExec.desc': 'Allow sora_turbo_batch to spawn executables directly (shell: false) with orphan-pipe reaping and scrubbed env.',
    'field.allowDirectExec.warning': 'Security boundary: even when enabled, exec is ONLY permitted when BOTH session preset and sandbox mode are danger-full-access. Always denied under read-only, workspace-write, sandboxed-auto, or custom.',
    'field.allowWebDigest.title': 'Enable Structured Web Digest (sora_turbo_fetch)',
    'field.allowWebDigest.desc': 'Convert HTTP(S) pages into line-numbered Markdown outlines with 1h local cache. Disabled by default for offline/intranet setups.',
    'field.webAllowedCidrs.title': 'Allowed CIDRs / Domain Suffixes',
    'field.webAllowedCidrs.desc': 'Comma-separated (e.g. 10.20.0.0/16, .docs.example.org). Empty strictly blocks private, loopback, and IMDS addresses.',
    'field.webAllowedCidrs.placeholder': 'Leave empty for public endpoints only',
    'field.webAllowedCidrs.apply': 'Apply',
    'field.guardReadonlyShell.title': 'Read-Only Shell Batch Guidance',
    'field.guardReadonlyShell.desc': 'Steer obvious read-only bulk bash/pwsh exploration toward sora_turbo_batch (always allows # allow-shell and run_in_background).',
    'opt.on': 'On',
    'opt.off': 'Off',
    'opt.tier2': '2 Workers (Light)',
    'opt.tier4': '4 Workers (Recommended)',
    'opt.tier8': '8 Workers (Max)',
    'opt.cache0': '0 MB (Off)',
    'opt.cache16': '16 MB (Default)',
    'opt.cache32': '32 MB (Max)',
  },
} as const

export type TurboModeLocaleKey = keyof typeof TURBO_MODE_MESSAGES.zh

export function resolveLocale(raw?: string | null): SupportedLocale {
  if (typeof raw === 'string' && raw.toLowerCase().startsWith('en')) return 'en'
  return 'zh'
}

export function t(locale: SupportedLocale, key: TurboModeLocaleKey): string {
  return TURBO_MODE_MESSAGES[locale][key] ?? TURBO_MODE_MESSAGES.zh[key] ?? key
}

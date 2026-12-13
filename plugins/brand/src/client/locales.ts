/**
 * Bilingual (zh / en) UI copy for `@dsh-sora/dsh-brand` About settings page.
 * Strictly zero bare text literals allowed.
 * @module @dsh-sora/dsh-brand/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const BRAND_ABOUT_MESSAGES = {
  zh: {
    'about.nav': '关于',
    'about.subtitle': '零遥测、纯本地环回的跨平台 AI 编程工作台桌面发行版',
    'about.versionLabel': '发行版本',
    'about.versionValue': 'v0.2.4',
    'about.upstreamLabel': '上游基线',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行时',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.authorLabel': '作者',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': '问题反馈',
    'about.highlightsTitle': 'v0.2.4 主要特性与更新亮点',
    'about.highlight.1': '会话导入全面重构：共享目录遍历、两阶段惰性解析、LRU 摘要缓存与 OpenCode/Pi Desktop 批量 SQLite 读取，扫描提速超 10 倍。',
    'about.highlight.2': '会话导入接入独立 Node Worker 后台线程、实时进度/取消（AbortController）与 Windows L4 1.5s 单盘超时预算，主线程零卡顿。',
    'about.highlight.3': '提示词暂存改用 Buffer[] 分片组装大附件帧（零二次拷贝），收窄右侧栏 DOM 监听，并在导入落盘前即时持久化挂起挂载检查点。',
    'about.highlight.4': '离线背景图在 HEAD / 304 ETag 命中时零文件读取；任务侧栏隔离运行中计时器刷新，避免全列表重渲染。',
    'about.highlight.5': 'Windows 升级加固遗留单实例互斥锁与配置迁移备份轮转，兼顾长久运行的稳定性与低磁盘占用。',
    'about.highlight.6': '全量保留零遥测、O_NOFOLLOW 与 (dev, ino) 安全防线、fail-closed 鉴权、MCP 零明文脱敏及 Skill 覆盖备份。',
    'dataDir.title': '数据与配置目录 (.dsh)',
    'dataDir.description': '存储会话历史、模型配置、凭证与长期记忆的本地目录。更改后可自动迁移数据并重启。',
    'dataDir.source.default': '默认',
    'dataDir.source.shell-config': '自定义',
    'dataDir.source.env': '环境变量（只读）',
    'dataDir.source.cli': '命令行参数（只读）',
    'dataDir.lockedHint.env': '当前路径由环境变量 DSH_HOME 指定，如需更改请先移除该环境变量并重启应用。',
    'dataDir.lockedHint.cli': '当前路径由启动参数 --dsh-home 指定，如需更改请不带该参数重启应用。',
    'dataDir.changeButton': '更改位置…',
    'dataDir.picking': '正在打开目录选择器…',
    'dataDir.pickerTitle': '选择新的数据与配置目录',
    'dataDir.inspecting': '正在校验目标目录与磁盘空间…',
    'dataDir.targetLabel': '目标目录',
    'dataDir.sourceSize': '当前数据体积',
    'dataDir.freeSpace': '目标卷可用空间',
    'dataDir.targetEmpty': '目标目录为空或尚不存在，可直接安全迁移。',
    'dataDir.targetNonEmpty': '目标目录已存在文件，为防覆盖仅支持「仅切换目录」模式。',
    'dataDir.mode.migrate': '迁移当前数据到新目录并重启（保留原目录备份，推荐）',
    'dataDir.mode.switch': '仅切换目录（使用目标目录已有数据或重新初始化）',
    'dataDir.confirm': '确认并重启',
    'dataDir.cancel': '取消',
    'dataDir.overlay.reconnecting': '已请求重启，正在等待重新连接…',
    'dataDir.overlay.title': '正在安全停止本地服务并迁移数据…',
    'dataDir.overlay.switchTitle': '正在安全切换数据目录并重启…',
    'dataDir.overlay.subtitle': '完成后将自动重启，请勿关闭窗口。原目录将完整保留作为只读备份。',
    'dataDir.error.generic': '操作失败，请检查目录权限或稍后重试。',
    'dataDir.error.pickFailed': '打开目录选择器失败。',
  },
  en: {
    'about.nav': 'About',
    'about.subtitle': 'Zero-telemetry, loopback-only cross-platform AI coding workspace desktop distribution',
    'about.versionLabel': 'Release Version',
    'about.versionValue': 'v0.2.4',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.authorLabel': 'Author',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': 'Feedback',
    'about.highlightsTitle': 'v0.2.4 Highlights & Release Notes',
    'about.highlight.1': 'Session Import architecture overhaul: shared traversal, two-phase lazy parsing, LRU summary cache, and batched SQLite scans deliver >10x faster discovery.',
    'about.highlight.2': 'Session Import runs in an isolated Node Worker thread with live progress, AbortController cancellation, and 1.5s per-drive Windows L4 timeouts.',
    'about.highlight.3': 'Prompt Stash streams large attachments via Buffer[] framing with narrowed rightbar observation; session import checkpoints pending attachments immediately on persist.',
    'about.highlight.4': 'Offline Skins skips disk reads on HEAD / 304 ETag hits; Task Sidebar isolates active elapsed timers to avoid full-list re-renders.',
    'about.highlight.5': 'Windows upgrades harden legacy single-instance mutex guards and rotate profile migration backups cleanly.',
    'about.highlight.6': 'Zero regression across all security guardrails: O_NOFOLLOW + bigint (dev, ino), fail-closed owner admission, MCP zero-plaintext redaction, and Skill overwrite backups.',
    'dataDir.title': 'Data Directory (.dsh)',
    'dataDir.description': 'Local folder storing sessions, model settings, credentials, and long-term memory. Changing it can safely migrate data and restart.',
    'dataDir.source.default': 'Default',
    'dataDir.source.shell-config': 'Custom',
    'dataDir.source.env': 'Environment Variable (Read-only)',
    'dataDir.source.cli': 'CLI Flag (Read-only)',
    'dataDir.lockedHint.env': 'Controlled by the DSH_HOME environment variable. Unset it and restart to change the directory here.',
    'dataDir.lockedHint.cli': 'Controlled by the --dsh-home CLI flag. Restart without that flag to change the directory here.',
    'dataDir.changeButton': 'Change Location...',
    'dataDir.picking': 'Opening folder picker...',
    'dataDir.pickerTitle': 'Choose a new Data Directory',
    'dataDir.inspecting': 'Inspecting target folder and disk space...',
    'dataDir.targetLabel': 'Target Directory',
    'dataDir.sourceSize': 'Current Data Size',
    'dataDir.freeSpace': 'Target Volume Free Space',
    'dataDir.targetEmpty': 'Target folder is empty or new and ready for safe migration.',
    'dataDir.targetNonEmpty': 'Target folder already contains files. To prevent overwriting, only Switch mode is available.',
    'dataDir.mode.migrate': 'Migrate current data to the new folder and restart (keeps original folder as backup, recommended)',
    'dataDir.mode.switch': 'Switch directory only (use existing data in target folder or initialize fresh)',
    'dataDir.confirm': 'Apply & Restart',
    'dataDir.cancel': 'Cancel',
    'dataDir.overlay.reconnecting': 'Restart requested. Waiting to reconnect…',
    'dataDir.overlay.title': 'Safely stopping local service and migrating data...',
    'dataDir.overlay.switchTitle': 'Safely switching data directory and restarting...',
    'dataDir.overlay.subtitle': 'The app will restart automatically once complete. Please do not close the window. Your original folder is kept intact as a backup.',
    'dataDir.error.generic': 'Operation failed. Please check directory permissions and try again.',
    'dataDir.error.pickFailed': 'Failed to open directory picker.',
  },
} as const

export type BrandAboutLocaleKey = keyof typeof BRAND_ABOUT_MESSAGES.en

export function resolveLocale(raw?: string): SupportedLocale {
  if (!raw) return 'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function t(locale: SupportedLocale, key: BrandAboutLocaleKey): string {
  const dict = BRAND_ABOUT_MESSAGES[locale] ?? BRAND_ABOUT_MESSAGES.en
  return dict[key] ?? BRAND_ABOUT_MESSAGES.en[key] ?? key
}

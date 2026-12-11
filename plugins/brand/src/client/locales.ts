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
    'about.versionValue': 'v0.2.2',
    'about.upstreamLabel': '上游基线',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行时',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.authorLabel': '作者',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': '问题反馈',
    'about.highlightsTitle': 'v0.2.2 主要特性与更新亮点',
    'about.highlight.1': '全新内置「提示词暂存草稿箱」插件：Kettu 风格贴边耳朵与 344px 滑出抽屉（与右侧栏平滑共存），支持文本、@引用、图片与文件附件全量无损暂存落盘及一键回填。',
    'about.highlight.2': 'T3 任务侧栏彻底重构与 P0 折叠修复：修复收起再展开左侧栏退回默认样式问题，新增正序/倒序切换（待审批/报错始终置顶）、右侧单槽静默退后视觉、纵扫批量动作与聚合撤销。',
    'about.highlight.3': '会话导入按活跃时间智能收尾：默认「近 7 天保持活跃、超期自动收尾」，提供 1/3/7/30 天及自定义天数预设、单条去向覆写，并保留历史原活跃时间自然沉底。',
    'about.highlight.4': '自定义 .dsh 数据目录与安全迁移：通用设置支持查看当前数据目录、选择新位置一键停机迁移（保留原目录只读备份）并自动重启，同步适配记忆目录路径。',
    'about.highlight.5': '模型默认思考等级与上下文剩余视图：支持按模型独立配置默认思考等级、新建会话默认模型与分叉继承；底栏上下文计量器支持实时切换「已用 / 剩余」显示模式。',
    'about.highlight.6': '桌面级交互打磨与外观防溢出：全局界面禁用误选并保留对话/代码块/输入区复制白名单，修复 OKLab 调色板滑块溢出，升级内置社区生态至最新稳定基线。',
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
    'about.versionValue': 'v0.2.2',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.authorLabel': 'Author',
    'about.authorValue': 'Gemini 4 Neon',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.feedbackLabel': 'Feedback',
    'about.highlightsTitle': 'v0.2.2 Highlights & Release Notes',
    'about.highlight.1': 'New built-in Prompt Stash drawer plugin: Kettu-style edge ear tab and 344px slide-out drawer (coexisting smoothly with the right sidebar) for lossless stashing and restoring of text, @references, images, and file attachments.',
    'about.highlight.2': 'T3 Task Sidebar refactor & P0 collapse fix: preserves task sidebar across collapse/expand round-trips, adds newest/oldest sort toggle (keeping pending/error pinned at top), quiet-recede visual polish, Action Sweep, and aggregated undo.',
    'about.highlight.3': 'Activity-window Session Import settlement: defaults to keeping sessions active within 7 days and auto-settling older ones with presets (1/3/7/30d, custom), per-row overrides, and preserved historical activity timestamps.',
    'about.highlight.4': 'Custom .dsh Data Directory & safe migration: inspect, relocate, and safely migrate your data directory (keeping a read-only backup of the original folder) with automatic restart and synced memory paths.',
    'about.highlight.5': 'Per-model default reasoning & Context Remaining view: configure default reasoning effort per model, set default new-session model/effort with fork inheritance, and switch footer ContextMeter between Used and Remaining modes live.',
    'about.highlight.6': 'Desktop-grade polish & zero-overflow appearance: disables accidental UI chrome text selection with a copyable whitelist, fixes OKLab slider overflow, and updates bundled community plugins to the latest verified baseline.',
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

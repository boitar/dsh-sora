/**
 * Bilingual (zh / en) UI copy for `@dsh-sora/dsh-brand` About settings page
 * and Data Directory bridge settings row.
 * Strictly zero bare text literals allowed.
 * @module @dsh-sora/dsh-brand/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const BRAND_ABOUT_MESSAGES = {
  zh: {
    'about.nav': '关于',
    'about.subtitle': '零遥测、纯本地环回的跨平台 AI 编程工作台',
    'about.versionLabel': '发行版本',
    'about.versionValue': 'v0.2.9',
    'about.feedbackLabel': '问题反馈',
    'about.copyButton': '复制版本信息',
    'about.copiedButton': '已复制',
    'about.copyFeedbackPrefix': '问题反馈',
    'about.upstreamLabel': '上游基座版本',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': '桌面运行环境',
    'about.shellValue': 'egoist/mygo (纯 Go 零 CGO 系统 WebView) + Node 24',
    'about.dataDirLabel': '数据目录',
    'about.dataDirFallback': '~/.dsh',
    'about.licenseLabel': '开源许可',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': 'v0.2.9 主要特性与更新亮点',
    'about.highlight.1': '双向透明隐私脱敏与实时审计：发往模型前在本地自动占位替换密钥、私钥、密码、个人敏感信息、内网 IP 与自定义词/正则，支持「保留密钥格式」与流式回复/工具参数实时无损还原；提供右侧栏「脱敏」对照审计、一键加白名单、静态加密存储及可选按需加载的纯 Go 本地中文模型 AstrLink Guard。',
    'about.highlight.2': '全局视觉体系与双端顶栏统一精修：全面统一色彩、圆角、字号与交互控件，左侧栏视觉更安静聚焦；Windows 与 macOS 一体化顶栏及右侧栏横线精准对齐，欢迎页侧栏切换动画顺滑同步。',
    'about.highlight.3': '合一模型 · 刻度尺思考强度 · 狂暴加速面板：在输入框一站式切换模型、拖滑精密刻度尺调节思考强度，并一键开启纯 Go 并发加速引擎（支持多路并发与严格权限门控，与「设置 › 狂暴模式」双向同步）。',
    'about.highlight.4': '输入框提示词一键暂存与阅读列边缘拖拽调宽：模型左侧内置收件箱暂存按钮，支持一键存入草稿与无损取回；对话区左右边缘隐形拖拽调宽并与「设置 › 外观」三档双向同步。',
    'about.highlight.5': '工作区项目模式升级与宽表格阅读增强：支持项目置顶、多维排序与附加文件夹权限管理，Markdown 宽表格自动居中外扩并提供吸顶放大看表弹窗与一键复制 TSV。',
    'about.highlight.6': '显式「本次会话允许」权限引擎、离线迁移与零遥测架构：支持会话级授权一键撤回、10 套离线主题、全局命令搜索（⌘/Ctrl+K）、会话/技能/MCP 离线导入及本地数据目录（.dsh）无损迁移。',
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
    'about.subtitle': 'Zero-telemetry, loopback-only cross-platform AI coding workspace',
    'about.versionLabel': 'Release Version',
    'about.versionValue': 'v0.2.9',
    'about.feedbackLabel': 'Feedback',
    'about.copyButton': 'Copy version info',
    'about.copiedButton': 'Copied',
    'about.copyFeedbackPrefix': 'Feedback',
    'about.upstreamLabel': 'Upstream Baseline',
    'about.upstreamValue': 'deepseek-harness dsh-v0.2.2-rc.5',
    'about.shellLabel': 'Desktop Runtime',
    'about.shellValue': 'egoist/mygo (Pure-Go Zero-CGO System WebView) + Node 24',
    'about.dataDirLabel': 'Data Directory',
    'about.dataDirFallback': '~/.dsh',
    'about.licenseLabel': 'License',
    'about.licenseValue': 'MIT License',
    'about.highlightsTitle': 'v0.2.9 Key Features & Highlights',
    'about.highlight.1': 'Bidirectional Transparent Privacy Mask & Live Audit: masks keys, private keys, passwords, PII, private IPs, and custom words/regex locally before model calls with optional format-preserving fake keys and lossless streaming/tool-arg restoration; includes rightbar Mask Audit, one-click allowlist, encrypted-at-rest rules, and optional on-demand pure-Go AstrLink Guard.',
    'about.highlight.2': 'Unified visual craft & cross-platform chrome alignment: cohesive tokens, radii, typography, and controls with a calmer sidebar hierarchy, aligned Windows/macOS frameless titlebar & rightbar dividers, and synced Hero panel transitions.',
    'about.highlight.3': 'Unified Model · Precision Ruler Effort · Turbo Mode Popover: switch models, drag the precision vernier ruler for reasoning effort, and toggle the built-in pure-Go concurrent engine with live two-way sync to Settings › Turbo Mode.',
    'about.highlight.4': 'Composer Prompt Stash quick button & invisible edge reading-width drag rails: one-click stash and quick-restore beside the model selector, plus symmetric edge drag-to-resize synced live with Standard / Wide / Full presets.',
    'about.highlight.5': 'Workspace Project Mode enhancements & wide Markdown table reading: workspace pinning, multi-criteria sorting, additional folders access control, centered wide-table breakout, and full-table expand modal with sticky headers & TSV copy.',
    'about.highlight.6': 'Explicit "Allow for this session" grants, offline migration & loopback-only architecture: one-click grant revocation, 10 offline themes, Global Command Search (⌘/Ctrl+K), Session / Skills / MCP import, and guided .dsh migration.',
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

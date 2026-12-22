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
    'about.versionValue': 'v0.2.6',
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
    'about.highlightsTitle': 'v0.2.6 主要特性与更新亮点',
    'about.highlight.1': '工作区项目模式 6 项升级：支持项目置顶、按最近会话/名称/创建时间多维排序、一键全部展开/折叠及附加文件夹授权管理。',
    'about.highlight.2': '宽表格阅读优化与三档阅读宽度：表格默认自然换行并突破 760px 居中外扩，内置一键放大看全表弹窗（表头吸顶/复制 TSV）及「标准 / 宽屏 / 铺满」切换。',
    'about.highlight.3': '10 套离线高质感主题与双端无边框顶栏：macOS 与 Windows 原生融合标题栏、VDI 零模糊护栏与一键关闭动效，远程桌面同样流畅清晰。',
    'about.highlight.4': '三栏 360px 工作台、全局命令搜索（⌘/Ctrl+K）与数据导入 v3：支持右栏/底栏双模式、2×2 导航胶囊、任务状态流及本地历史会话全文检索迁移。',
    'about.highlight.5': '显式「本次会话允许」权限与一键撤销：工具调用授权范围清晰可控，支持随时查看并即时撤回当前会话临时权限。',
    'about.highlight.6': '纯本地零遥测架构：仅监听本机环回地址，支持界面化自定义与无损迁移数据目录（.dsh），工作区数据完全由你掌控。',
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
    'about.versionValue': 'v0.2.6',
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
    'about.highlightsTitle': 'v0.2.6 Key Features & Highlights',
    'about.highlight.1': 'Workspace project mode enhancements: workspace pinning, multi-criteria sorting (recent activity / name / created), one-click expand/collapse all, and additional folders access control.',
    'about.highlight.2': 'Wide table reading & 3-tier reading width: natural cell wrapping, centered wide-table breakout beyond 760px, full-table modal with sticky headers & TSV copy, and Standard / Wide / Full width switching.',
    'about.highlight.3': '10 offline curated themes & unified frameless titlebars on macOS and Windows with VDI zero-blur guardrails and motion-off support.',
    'about.highlight.4': 'Three-column 360px workbench, Global Command Search (⌘/Ctrl+K), and Session Import v3 with dual right-sidebar/bottom-bar modes and local full-text search.',
    'about.highlight.5': 'Explicit session-scoped permission grants with transparent preview and one-click revocation.',
    'about.highlight.6': 'Pure loopback-only, zero-telemetry architecture with guided .dsh data directory migration and backup.',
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
